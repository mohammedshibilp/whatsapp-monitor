-- 012: message write fencing and approved name policy for wa_persist_direct_message (Phase 14, checkpoint 2).
--
-- No table, column, index or data change. Replaces the migration 011 function (16 arguments) with a version
-- that takes two more arguments (18): p_owner_instance_id and p_paired_jid. The old signature is dropped
-- so only one definition exists.
--
-- Writer fence (same rule as src/services/whatsapp/messageWriterFence.js):
--   The whatsapp_sessions row is read FOR SHARE first. Ownership transfer, lease revocation and epoch bumps
--   update that row, so they wait for this statement to finish. No write can straddle a transfer.
--   Checks, in order:
--     1. Epoch older than the account epoch            -> stale (permanent)
--     2. Epoch newer than the durable epoch             -> uncertain (retry)
--     3. Paired JID differs from the durable pairing    -> stale (permanent); unknown -> uncertain (retry)
--     4. Another live owner, including admin_revoked    -> stale (permanent)
--     5. This owner's lease lapsed or not held          -> uncertain (retry)
--   No session row means a non-lease-managed account, so there is nothing to fence against.
--
-- Name policy (approved): saved contact names have highest priority. A profile name fills only a missing or
-- placeholder name, and never replaces any stored name. Migration 011 also let a profile name replace a stored
-- profile name. That rule is removed here.
--
-- Returns jsonb with status:
--   'ok'        customer, conversation and new message written
--   'duplicate' customer and conversation written; message already existed (ON CONFLICT DO NOTHING)
--   'fallback'  NOTHING written. Identity ambiguous or keyed elsewhere: use the transactional path
--   'stale'     NOTHING written. Permanent fence (reason: stale_epoch, paired_jid_mismatch, lease_held_elsewhere)
--   'uncertain' NOTHING written. Retryable ownership uncertainty (reason: lease_not_held, epoch_unknown, ...)
--
-- Security: SECURITY INVOKER, fixed search_path, bound parameters only, no dynamic SQL.
-- Rollback: DROP FUNCTION wa_persist_direct_message(<18 args>) and re-apply migration 011's CREATE statement.
-- The application falls back to the transactional path when the function is missing (SQLSTATE 42883).

DROP FUNCTION IF EXISTS wa_persist_direct_message(uuid, varchar, varchar, varchar, varchar, varchar, text[], bigint, varchar, varchar, varchar, text, varchar, varchar, timestamptz, varchar);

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
  p_preview             varchar,
  p_owner_instance_id   varchar,
  p_paired_jid          varchar
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $wa_fn$
DECLARE
  v_sess        record;
  v_sess_found  boolean;
  v_durable     bigint;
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

  -- Writer fence. Taken before the identity locks (same order everywhere: session row, identity locks, customers).
  SELECT COALESCE(ws.account_epoch, 1) AS account_epoch, ws.paired_jid, ws.owner_instance_id,
         (ws.owner_lease_expires_at IS NOT NULL AND ws.owner_lease_expires_at > CURRENT_TIMESTAMP) AS owner_live
    INTO v_sess
  FROM whatsapp_sessions ws
  WHERE ws.salesperson_id = p_salesperson_id
  FOR SHARE;
  v_sess_found := FOUND;

  IF v_sess_found THEN
    v_durable := v_sess.account_epoch;
    IF p_account_epoch IS NULL THEN
      RETURN jsonb_build_object('status', 'uncertain', 'reason', 'epoch_unknown');
    END IF;
    IF v_durable > p_account_epoch THEN
      RETURN jsonb_build_object('status', 'stale', 'reason', 'stale_epoch', 'activeEpoch', v_durable);
    END IF;
    IF p_account_epoch > v_durable THEN
      RETURN jsonb_build_object('status', 'uncertain', 'reason', 'epoch_ahead_of_durable');
    END IF;
    IF v_sess.paired_jid IS NOT NULL THEN
      IF p_paired_jid IS NULL THEN
        RETURN jsonb_build_object('status', 'uncertain', 'reason', 'paired_jid_unknown');
      END IF;
      IF p_paired_jid <> v_sess.paired_jid THEN
        RETURN jsonb_build_object('status', 'stale', 'reason', 'paired_jid_mismatch');
      END IF;
    END IF;
    IF v_sess.owner_live AND v_sess.owner_instance_id IS DISTINCT FROM p_owner_instance_id THEN
      RETURN jsonb_build_object('status', 'stale', 'reason', 'lease_held_elsewhere');
    END IF;
    IF NOT (v_sess.owner_live AND v_sess.owner_instance_id = p_owner_instance_id) THEN
      RETURN jsonb_build_object('status', 'uncertain', 'reason', 'lease_not_held');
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
  -- Name rule (approved): a saved contact name replaces; a profile name fills only a missing/placeholder name.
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

  -- Message insert: duplicates are ignored (idempotent replay by the current owner).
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

COMMENT ON FUNCTION wa_persist_direct_message(uuid, varchar, varchar, varchar, varchar, varchar, text[], bigint, varchar, varchar, varchar, text, varchar, varchar, timestamptz, varchar, varchar, varchar)
  IS 'Phase 14 checkpoint 2: direct text persistence with epoch, paired-JID and lease-owner fencing. See migration 012.';
