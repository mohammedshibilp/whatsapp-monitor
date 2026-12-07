-- 013: single-round-trip strict-revision Signal/creds key batch (Phase 16B.2).
--
-- No table, column or index change. Adds whatsapp_apply_auth_key_mutations(), which performs the same checks and
-- writes that the four-statement transaction in WhatsAppAuthModel.applyKeyMutationsBatch performed:
--   1. whatsapp_sessions row FOR SHARE (lease transfer, revocation and epoch bumps wait for this call)
--   2. session epoch fence:            session epoch > attempted epoch            -> AW401 (stale, permanent)
--   3. owner fence (assertOwnedByWriter): live foreign owner                     -> AW401 (stale, permanent)
--                                        own lease lapsed or not held            -> AW402 (deferred, retry)
--      A missing session row is a non-lease-managed account: no owner fence.
--   4. key rows named in p_lock_keys locked FOR UPDATE; the newest committed (epoch, revision) among them must be
--      strictly older than the attempted write                                    -> AW401 (stale, permanent)
--   5. upserts: ON CONFLICT DO UPDATE only when strictly newer; every upsert must be written -> else AW401
--   6. deletes: only rows strictly older than the attempted write
--
-- Atomicity: a plpgsql function runs inside one implicit transaction. Any RAISE rolls back every write in the batch,
-- and a single SELECT is one round trip (no BEGIN/COMMIT round trips). Encryption stays in the application: the
-- function receives encrypted payloads only and never sees key material in clear text.
--
-- SQLSTATE mapping for the application (WhatsAppAuthModel):
--   AW401 -> STALE_AUTH_WRITE            (never retried)
--   AW402 -> AUTH_OWNERSHIP_UNVERIFIED   (deferred and retried by AuthPersistenceCoordinator)
--   42883 -> function missing: the application uses the legacy transactional path (rollback safety)
--
-- Security: SECURITY INVOKER (caller's privileges, no elevation), fixed search_path, bound parameters only, no
-- dynamic SQL.
-- Rollback: DROP FUNCTION whatsapp_apply_auth_key_mutations(uuid, varchar, bigint, bigint, varchar[], varchar[], bytea[], varchar[]);
-- The application then falls back to the transactional path automatically (SQLSTATE 42883).

CREATE OR REPLACE FUNCTION whatsapp_apply_auth_key_mutations(
  p_salesperson_id  uuid,
  p_writer_id       varchar,
  p_account_epoch   bigint,
  p_revision        bigint,
  p_lock_keys       varchar[],
  p_upsert_names    varchar[],
  p_upsert_payloads bytea[],
  p_delete_names    varchar[]
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $wa_auth_fn$
DECLARE
  v_has_session     boolean := false;
  v_session_epoch   bigint := 1;
  v_owner_id        varchar;
  v_owner_live      boolean := false;
  v_existing_epoch  bigint := 0;
  v_existing_rev    bigint := 0;
  v_expected        integer := 0;
  v_upserted        integer := 0;
  v_deleted         integer := 0;
BEGIN
  IF p_salesperson_id IS NULL OR p_writer_id IS NULL OR p_account_epoch IS NULL OR p_revision IS NULL THEN
    RAISE EXCEPTION 'whatsapp_apply_auth_key_mutations: required argument is null' USING ERRCODE = '22004';
  END IF;
  v_expected := COALESCE(array_length(p_upsert_names, 1), 0);
  IF COALESCE(array_length(p_upsert_payloads, 1), 0) <> v_expected THEN
    RAISE EXCEPTION 'whatsapp_apply_auth_key_mutations: upsert names and payloads differ in length' USING ERRCODE = '22023';
  END IF;

  -- 1-3. Session row and owner fence
  SELECT COALESCE(s.account_epoch, 1),
         s.owner_instance_id,
         (s.owner_lease_expires_at IS NOT NULL AND s.owner_lease_expires_at > CURRENT_TIMESTAMP)
    INTO v_session_epoch, v_owner_id, v_owner_live
    FROM whatsapp_sessions s
   WHERE s.salesperson_id = p_salesperson_id
   LIMIT 1
     FOR SHARE;
  v_has_session := FOUND;

  IF v_has_session THEN
    IF v_session_epoch > p_account_epoch THEN
      RAISE EXCEPTION 'Stale Signal key batch rejected by session epoch fence (attempted epoch=%, active session epoch=%).',
        p_account_epoch, v_session_epoch USING ERRCODE = 'AW401';
    END IF;
    IF NOT (v_owner_live AND v_owner_id = p_writer_id) THEN
      IF v_owner_live AND v_owner_id IS NOT NULL THEN
        RAISE EXCEPTION 'Stale auth write rejected for Signal key batch: account lease is held by another worker.'
          USING ERRCODE = 'AW401';
      END IF;
      RAISE EXCEPTION 'Auth write deferred for Signal key batch: this worker does not hold a live account lease.'
        USING ERRCODE = 'AW402';
    END IF;
  END IF;

  -- 4. Lock every named key row, then fence on the newest committed (epoch, revision) among them
  PERFORM 1
    FROM whatsapp_auth_keys k
   WHERE k.salesperson_id = p_salesperson_id AND k.key_name = ANY(p_lock_keys)
     FOR UPDATE;

  SELECT COALESCE(k.account_epoch, 1), COALESCE(k.revision, 1)
    INTO v_existing_epoch, v_existing_rev
    FROM whatsapp_auth_keys k
   WHERE k.salesperson_id = p_salesperson_id AND k.key_name = ANY(p_lock_keys)
   ORDER BY COALESCE(k.account_epoch, 1) DESC, COALESCE(k.revision, 1) DESC
   LIMIT 1;
  v_existing_epoch := COALESCE(v_existing_epoch, 0);
  v_existing_rev := COALESCE(v_existing_rev, 0);

  IF v_existing_epoch > p_account_epoch
     OR (v_existing_epoch = p_account_epoch AND v_existing_rev >= p_revision) THEN
    RAISE EXCEPTION 'Stale Signal key batch rejected (attempted epoch=%, rev=% vs existing epoch=%, rev=%).',
      p_account_epoch, p_revision, v_existing_epoch, v_existing_rev USING ERRCODE = 'AW401';
  END IF;

  -- 5. Upserts: only strictly newer rows are replaced. Every upsert must land or the whole batch is rejected.
  IF v_expected > 0 THEN
    WITH up AS (
      INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, account_epoch, revision, writer_id, updated_at)
      SELECT p_salesperson_id, v.key_name, v.encrypted_payload, p_account_epoch, p_revision, p_writer_id, CURRENT_TIMESTAMP
        FROM unnest(p_upsert_names, p_upsert_payloads) AS v(key_name, encrypted_payload)
      ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
        encrypted_payload = EXCLUDED.encrypted_payload,
        account_epoch = EXCLUDED.account_epoch,
        revision = EXCLUDED.revision,
        writer_id = EXCLUDED.writer_id,
        updated_at = CURRENT_TIMESTAMP
      WHERE whatsapp_auth_keys.account_epoch < EXCLUDED.account_epoch
         OR (whatsapp_auth_keys.account_epoch = EXCLUDED.account_epoch AND whatsapp_auth_keys.revision < EXCLUDED.revision)
      RETURNING key_name
    )
    SELECT count(*) INTO v_upserted FROM up;

    IF v_upserted <> v_expected THEN
      RAISE EXCEPTION 'Concurrent newer key revision rejected Signal batch upsert.' USING ERRCODE = 'AW401';
    END IF;
  END IF;

  -- 6. Deletes: only rows strictly older than the attempted write
  IF COALESCE(array_length(p_delete_names, 1), 0) > 0 THEN
    WITH del AS (
      DELETE FROM whatsapp_auth_keys k
       WHERE k.salesperson_id = p_salesperson_id
         AND k.key_name = ANY(p_delete_names)
         AND (k.account_epoch < p_account_epoch OR (k.account_epoch = p_account_epoch AND k.revision < p_revision))
      RETURNING 1
    )
    SELECT count(*) INTO v_deleted FROM del;
  END IF;

  RETURN jsonb_build_object(
    'upserted', v_upserted,
    'deleted', v_deleted,
    'accountEpoch', p_account_epoch,
    'revision', p_revision
  );
END;
$wa_auth_fn$;
