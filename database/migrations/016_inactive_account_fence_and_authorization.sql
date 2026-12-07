-- 016: database-boundary fence for inactive salespersons, monitoring authorization record, and media revocation flag.
-- Additive only. No existing rows are modified except via the defaults below (all NULL = no change in behaviour).

-- 1. Persistence fence. Every write that carries a salesperson_id checks the owning salesperson under a SHARE lock.
--    A deactivation UPDATE takes the row lock, so it waits for in-flight writes to commit; any write that starts
--    after deactivation sees is_active = false (or deleted_at set) and is rejected with SQLSTATE 'WM001'.
CREATE OR REPLACE FUNCTION wa_fence_inactive_salesperson() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_active BOOLEAN;
  v_deleted TIMESTAMPTZ;
BEGIN
  SELECT is_active, deleted_at INTO v_active, v_deleted
  FROM salespersons
  WHERE id = NEW.salesperson_id
  FOR SHARE;

  -- Missing row: the foreign key already rejects the write, so nothing extra to decide here.
  IF FOUND AND (v_active IS NOT TRUE OR v_deleted IS NOT NULL) THEN
    RAISE EXCEPTION 'salesperson % is inactive; write rejected', NEW.salesperson_id
      USING ERRCODE = 'WM001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_fence_inactive_messages ON messages;
CREATE TRIGGER trg_fence_inactive_messages
  BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION wa_fence_inactive_salesperson();

DROP TRIGGER IF EXISTS trg_fence_inactive_customers ON customers;
CREATE TRIGGER trg_fence_inactive_customers
  BEFORE INSERT OR UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION wa_fence_inactive_salesperson();

DROP TRIGGER IF EXISTS trg_fence_inactive_conversations ON conversations;
CREATE TRIGGER trg_fence_inactive_conversations
  BEFORE INSERT OR UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION wa_fence_inactive_salesperson();

DROP TRIGGER IF EXISTS trg_fence_inactive_auth_keys ON whatsapp_auth_keys;
CREATE TRIGGER trg_fence_inactive_auth_keys
  BEFORE INSERT OR UPDATE ON whatsapp_auth_keys
  FOR EACH ROW EXECUTE FUNCTION wa_fence_inactive_salesperson();

-- 2. Monitoring authorization record. NULL for every existing salesperson: no consent is assumed for accounts
--    created before this migration. Connect and recovery require monitoring_authorized_at IS NOT NULL.
ALTER TABLE salespersons ADD COLUMN IF NOT EXISTS monitoring_authorized_at TIMESTAMPTZ;
ALTER TABLE salespersons ADD COLUMN IF NOT EXISTS monitoring_authorized_by VARCHAR(255);
ALTER TABLE salespersons ADD COLUMN IF NOT EXISTS monitoring_authorization_basis VARCHAR(500);

-- 3. Media revocation. A revoked attachment gets no new URLs and cannot be restored by a queued download.
--    Files are retained (not deleted) pending an approved deletion policy.
ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
