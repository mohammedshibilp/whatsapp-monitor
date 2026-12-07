-- 011: optimized direct text-message persistence (Phase 14, checkpoint C).
--
-- Additive only: creates one function. No table, column, index or data change.
-- A single call runs in one implicit transaction: advisory locks, identity checks, customer upsert,
-- conversation upsert (monotonic preview) and message insert. Each statement inside the function takes its
-- own snapshot under READ COMMITTED, so identity lookups see rows committed by concurrent writers after the lock.
--
-- Returns jsonb with status:
--   'ok'        customer, conversation and new message written
--   'duplicate' customer and conversation written; message already existed (ON CONFLICT DO NOTHING)
--   'fallback'  NOTHING written. Identity is ambiguous or keyed elsewhere: caller must use the existing
--               transactional path (CustomerModel identity resolution, adoption, merges)
--   'stale'     NOTHING written. Writer epoch is older than the account epoch (epoch fence)
--
-- Security: SECURITY INVOKER (runs with the caller's privileges; no elevation). Fixed search_path.
-- Inputs are bound parameters only; no dynamic SQL.
-- Rollback: DROP FUNCTION wa_persist_direct_message(...). The application falls back automatically when the
-- function is missing (SQLSTATE 42883), so dropping it is safe.

CREATE OR REPLACE FUNCTION wa_persist_direct_message(
  p_salesperson_id      uuid,
  p_remote_jid          varchar,
  p_lid_jid             varchar,
  p_phone               varchar,
  p_display_name        varchar,
  p_display_name_source varchar,
  p_lock_keys           text[],
  p_account_epoch       bigint,
  p_message_id          varchar,
  p_direction           varchar,
  p_message_type        varchar,
  p_message_text        text,
  p_participant_jid     varchar,
  p_participant_name    varchar,
  p_message_timestamp   timestamptz,
  p_preview             varchar
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $wa_fn$
DECLARE
  v_epoch       bigint;
  v_lid         varchar;
  v_match_count integer;
  v_match_jid   varchar;
  v_customer    customers%ROWTYPE;
  v_conv        conversations%ROWTYPE;
  v_msg         messages%ROWTYPE;
BEGIN
  IF p_salesperson_id IS NULL OR p_remote_jid IS NULL OR p_message_id IS NULL OR p_message_timestamp IS NULL THEN
    RAISE EXCEPTION 'wa_persist_direct_message: required argument is null' USING ERRCODE = '22004';
  END IF;

  -- Epoch fence: a writer from an older account epoch never writes.
  IF p_account_epoch IS NOT NULL THEN
    SELECT COALESCE(ws.account_epoch, 1) INTO v_epoch
    FROM whatsapp_sessions ws
    WHERE ws.salesperson_id = p_salesperson_id;
    IF FOUND AND v_epoch > p_account_epoch THEN
      RETURN jsonb_build_object('status', 'stale', 'activeEpoch', v_epoch);
    END IF;
  END IF;

  -- Deterministic advisory locks: caller-supplied order (the same order as CustomerModel.acquireIdentityLocks).
  IF p_lock_keys IS NOT NULL AND cardinality(p_lock_keys) > 0 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(k.v, 0))
    FROM (SELECT u.v FROM unnest(p_lock_keys) WITH ORDINALITY AS u(v, ord) ORDER BY u.ord) k;
  END IF;

  -- Verified PN -> LID mapping (same table and rule as CustomerModel.findLidJidByPhoneJid).
  v_lid := p_lid_jid;
  IF v_lid IS NULL AND p_remote_jid LIKE '%@s.whatsapp.net' THEN
    SELECT lm.lid_jid INTO v_lid
    FROM lid_mappings lm
    WHERE lm.salesperson_id = p_salesperson_id AND lm.phone_jid = p_remote_jid
    LIMIT 1;
  END IF;

  -- Identity candidates: any row sharing the exact JID, the LID, or the verified phone.
  SELECT COUNT(*), MIN(c.whatsapp_id)
    INTO v_match_count, v_match_jid
  FROM customers c
  WHERE c.salesperson_id = p_salesperson_id
    AND (
      c.whatsapp_id = p_remote_jid
      OR (v_lid IS NOT NULL AND (c.whatsapp_id = v_lid OR c.lid_jid = v_lid))
      OR (p_lid_jid IS NOT NULL AND (c.whatsapp_id = p_lid_jid OR c.lid_jid = p_lid_jid))
      OR (p_phone IS NOT NULL AND c.phone_number = p_phone)
    );

  -- Only the unambiguous cases are handled here. Anything else goes to the existing path, untouched.
  IF v_match_count > 1 THEN
    RETURN jsonb_build_object('status', 'fallback', 'reason', 'ambiguous');
  END IF;
  IF v_match_count = 1 AND v_match_jid IS DISTINCT FROM p_remote_jid THEN
    RETURN jsonb_build_object('status', 'fallback', 'reason', 'keyed_elsewhere');
  END IF;

  -- Customer upsert: same name-priority and phone/LID rules as CustomerModel.upsert (individual contacts).
  INSERT INTO customers (
    salesperson_id, whatsapp_id, phone_number, display_name,
    contact_type, group_subject, lid_jid, profile_picture_url,
    display_name_source, last_contact_update
  )
  VALUES (
    p_salesperson_id, p_remote_jid, p_phone, p_display_name,
    'individual', NULL, p_lid_jid, NULL,
    CASE WHEN p_display_name IS NULL OR TRIM(p_display_name) = '' THEN NULL ELSE p_display_name_source END,
    CURRENT_TIMESTAMP
  )
  ON CONFLICT (salesperson_id, whatsapp_id) DO UPDATE SET
    display_name = CASE
      WHEN p_display_name IS NULL OR TRIM(p_display_name) = '' THEN customers.display_name
      WHEN p_display_name LIKE '%@%' OR p_display_name = customers.phone_number THEN customers.display_name
      WHEN (
        customers.display_name IS NULL
        OR TRIM(customers.display_name) = ''
        OR customers.display_name = customers.phone_number
        OR customers.display_name LIKE '%@%'
        OR p_display_name_source = 'contact'
        OR (p_display_name_source = 'profile' AND customers.display_name_source = 'profile')
      ) THEN p_display_name
      ELSE customers.display_name
    END,
    display_name_source = CASE
      WHEN p_display_name IS NULL OR TRIM(p_display_name) = '' OR p_display_name LIKE '%@%' OR p_display_name = customers.phone_number THEN customers.display_name_source
      WHEN (
        customers.display_name IS NULL
        OR TRIM(customers.display_name) = ''
        OR customers.display_name = customers.phone_number
        OR customers.display_name LIKE '%@%'
        OR p_display_name_source = 'contact'
        OR (p_display_name_source = 'profile' AND customers.display_name_source = 'profile')
      ) THEN p_display_name_source
      ELSE customers.display_name_source
    END,
    phone_number = CASE
      WHEN customers.contact_type = 'group' THEN NULL
      ELSE COALESCE(p_phone, customers.phone_number)
    END,
    contact_type = COALESCE('individual', customers.contact_type),
    lid_jid = COALESCE(p_lid_jid, customers.lid_jid),
    last_contact_update = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
  RETURNING * INTO v_customer;

  -- Conversation upsert with a monotonic preview guard (same rule as MessageModel.insertWithConversation).
  INSERT INTO conversations (salesperson_id, customer_id, last_message_at, last_message_preview)
  VALUES (p_salesperson_id, v_customer.id, p_message_timestamp, p_preview)
  ON CONFLICT (salesperson_id, customer_id) DO UPDATE SET
    last_message_at = CASE
      WHEN conversations.last_message_at IS NULL OR conversations.last_message_at <= EXCLUDED.last_message_at
      THEN EXCLUDED.last_message_at ELSE conversations.last_message_at END,
    last_message_preview = CASE
      WHEN conversations.last_message_at IS NULL OR conversations.last_message_at <= EXCLUDED.last_message_at
      THEN EXCLUDED.last_message_preview ELSE conversations.last_message_preview END,
    updated_at = CURRENT_TIMESTAMP
  RETURNING * INTO v_conv;

  -- Message insert: duplicates are ignored (idempotent replay).
  INSERT INTO messages (
    conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type,
    message_text, media_id, participant_jid, participant_name, message_timestamp
  )
  VALUES (
    v_conv.id, p_salesperson_id, v_customer.id, p_message_id, p_direction, p_message_type,
    NULLIF(p_message_text, ''), NULL, NULLIF(p_participant_jid, ''), NULLIF(p_participant_name, ''), p_message_timestamp
  )
  ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
  RETURNING * INTO v_msg;

  IF v_msg.id IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'duplicate',
      'customer', to_jsonb(v_customer),
      'conversation', to_jsonb(v_conv),
      'message', NULL
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'customer', to_jsonb(v_customer),
    'conversation', to_jsonb(v_conv),
    'message', to_jsonb(v_msg)
  );
END;
$wa_fn$;

COMMENT ON FUNCTION wa_persist_direct_message(uuid, varchar, varchar, varchar, varchar, varchar, text[], bigint, varchar, varchar, varchar, text, varchar, varchar, timestamptz, varchar)
  IS 'Phase 14 checkpoint C: one-round-trip direct text persistence with identity fallback. See migration 011.';
