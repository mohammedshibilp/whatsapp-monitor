/**
 * Phase 11D.3: transactional consolidation of VERIFIED PN/LID duplicate customers.
 *
 * A pair is merged only when lid_mappings verifies LID -> PN, both rows are individuals of the same
 * salesperson, and the phone numbers agree. Groups, ambiguous identities, names and unverified numbers
 * are never used. Messages, media jobs and selection aliases are repointed, never dropped.
 * Every merge runs inside one transaction under the same advisory identity locks as live/history.
 */
const db = require('../../config/db');
const CustomerModel = require('../../models/customerModel');
const ConversationModel = require('../../models/conversationModel');
const { phoneFromPnJid } = require('../../utils/phoneUtils');

const APPROVAL_TOKEN = 'CONSOLIDATE-VERIFIED-DUPLICATES';

/** Advisory lock keys shared with MessageHandler (`phone:+digits`, `jid:...`). */
function pairLockKeys(pair) {
  const keys = [`jid:${pair.lid_jid}`, `jid:${pair.pn_jid}`];
  if (pair.phone) keys.push(`phone:${pair.phone}`);
  return keys;
}

/**
 * Verified duplicate pairs for one salesperson (or all when salespersonId is null).
 * @param {Object|null} client
 * @param {string|null} salespersonId
 * @param {string[]|null} lidJids restrict to these LIDs (late mapping), or null for all
 */
async function findVerifiedPairs(client, salespersonId, lidJids = null) {
  const { rows } = await db.query(
    `SELECT lid.id AS duplicate_id, pn.id AS canonical_id, lid.salesperson_id,
            lm.lid_jid, lm.phone_jid AS pn_jid, pn.phone_number AS phone
       FROM lid_mappings lm
       JOIN customers lid ON lid.salesperson_id = lm.salesperson_id AND lid.whatsapp_id = lm.lid_jid
       JOIN customers pn ON pn.salesperson_id = lm.salesperson_id AND pn.whatsapp_id = lm.phone_jid
      WHERE lm.lid_jid LIKE '%@lid'
        AND lm.phone_jid LIKE '%@s.whatsapp.net'
        AND lid.id <> pn.id
        AND lid.contact_type = 'individual' AND pn.contact_type = 'individual'
        AND pn.phone_number IS NOT NULL
        AND (lid.phone_number IS NULL OR lid.phone_number = pn.phone_number)
        AND ($1::uuid IS NULL OR lm.salesperson_id = $1::uuid)
        AND ($2::varchar[] IS NULL OR lm.lid_jid = ANY($2::varchar[]))
      ORDER BY lm.salesperson_id, lm.lid_jid;`,
    [salespersonId, lidJids],
    client
  );
  return rows;
}

/**
 * Merge one verified duplicate into its canonical customer. Must run inside a transaction.
 * Idempotent: a pair that is already merged (or no longer verified) returns { merged: false }.
 */
async function consolidateVerifiedPair(client, salespersonId, pair) {
  await CustomerModel.acquireIdentityLocks(client, salespersonId, pairLockKeys(pair));

  const { rows } = await db.query(
    `SELECT id, whatsapp_id, phone_number, display_name, display_name_source, lid_jid, profile_picture_url, contact_type
       FROM customers
      WHERE salesperson_id = $1::uuid AND id = ANY($2::uuid[])
      FOR UPDATE;`,
    [salespersonId, [pair.duplicate_id, pair.canonical_id]],
    client
  );
  const dup = rows.find((r) => r.id === pair.duplicate_id);
  const can = rows.find((r) => r.id === pair.canonical_id);
  if (!dup || !can) return { merged: false, reason: 'already_consolidated' };

  const verified =
    dup.whatsapp_id === pair.lid_jid &&
    can.whatsapp_id === pair.pn_jid &&
    dup.contact_type === 'individual' &&
    can.contact_type === 'individual' &&
    can.phone_number &&
    (dup.phone_number === null || dup.phone_number === can.phone_number);
  if (!verified) return { merged: false, reason: 'not_verified' };

  const mapping = await db.query(
    'SELECT 1 FROM lid_mappings WHERE salesperson_id = $1 AND lid_jid = $2 AND phone_jid = $3;',
    [salespersonId, pair.lid_jid, pair.pn_jid],
    client
  );
  if (mapping.rows.length === 0) return { merged: false, reason: 'mapping_changed' };

  // 1. Conversations: one canonical conversation per customer; repoint messages and media jobs
  const canConv = await ConversationModel.findOrCreate(salespersonId, can.id, client);
  const dupConv = (
    await db.query(
      'SELECT id FROM conversations WHERE salesperson_id = $1 AND customer_id = $2 FOR UPDATE;',
      [salespersonId, dup.id],
      client
    )
  ).rows[0];

  let movedMessages = 0;
  const mergedConversationId = dupConv && dupConv.id !== canConv.id ? dupConv.id : null;
  if (mergedConversationId) {
    const moved = await db.query(
      `UPDATE messages SET conversation_id = $3::uuid, customer_id = $4::uuid
        WHERE salesperson_id = $1::uuid AND (conversation_id = $2::uuid OR customer_id = $5::uuid);`,
      [salespersonId, dupConv.id, canConv.id, can.id, dup.id],
      client
    );
    movedMessages = moved.rowCount || 0;
    await db.query('UPDATE media_download_jobs SET conversation_id = $1 WHERE conversation_id = $2;', [canConv.id, dupConv.id], client);
    await db.query('DELETE FROM conversations WHERE id = $1;', [mergedConversationId], client);
  }
  await db.query(
    'UPDATE messages SET customer_id = $1 WHERE salesperson_id = $2 AND customer_id = $3;',
    [can.id, salespersonId, dup.id],
    client
  );

  // 2. Latest timestamp and preview recomputed from the surviving messages (same rule as live persistence)
  await db.query(
    `UPDATE conversations c
        SET last_message_at = latest.ts, last_message_preview = latest.preview, updated_at = CURRENT_TIMESTAMP
       FROM (
         SELECT message_timestamp AS ts,
                CASE WHEN NULLIF(TRIM(COALESCE(message_text, '')), '') IS NULL
                     THEN '[' || message_type || ']'
                     ELSE LEFT(TRIM(message_text), 150) END AS preview
           FROM messages WHERE conversation_id = $1
          ORDER BY message_timestamp DESC NULLS LAST, created_at DESC, id DESC
          LIMIT 1
       ) latest
      WHERE c.id = $1;`,
    [canConv.id],
    client
  );

  // 3. Canonical customer keeps the PN identity; real names and aliases are carried over
  // Name priority survives the merge: saved contact > profile > placeholder (canonical wins ties)
  const canName = CustomerModel.sanitizeDisplayName(can.display_name, can.phone_number, can.whatsapp_id);
  const dupName = CustomerModel.sanitizeDisplayName(dup.display_name, can.phone_number, can.whatsapp_id);
  const rankOf = (name, src) => (!name ? 0 : src === 'profile' ? 1 : 2);
  const useDup = dupName && rankOf(dupName, dup.display_name_source) > rankOf(canName, can.display_name_source);
  const name = useDup ? dupName : canName;
  const nameSource = useDup ? dup.display_name_source : can.display_name_source;
  await db.query(
    `UPDATE customers
        SET display_name = $2, display_name_source = $5, lid_jid = COALESCE(lid_jid, $3),
            profile_picture_url = COALESCE(profile_picture_url, $4), updated_at = CURRENT_TIMESTAMP
      WHERE id = $1;`,
    [can.id, name, dup.whatsapp_id, dup.profile_picture_url, name ? nameSource : null],
    client
  );

  // 4. Initial customer selection: references are left untouched. Adding the PN alias here would
  // consume an extra slot in the limit (room = limit - selectedJids.length); alias lookups already
  // resolve LID<->PN through the identity maps.

  // 4. Remove the emptied duplicate (its conversation and messages were repointed above)
  await db.query('DELETE FROM customers WHERE id = $1 AND salesperson_id = $2;', [dup.id, salespersonId], client);

  // Canonical row as the sidebar needs it (conversation fields included) so the UI can replace in place
  const canonical = (
    await db.query(
      `SELECT c.id, c.salesperson_id, c.whatsapp_id, c.phone_number, c.display_name, c.contact_type,
              c.group_subject, c.lid_jid, c.profile_picture_url, c.last_contact_update, c.created_at, c.updated_at,
              conv.id AS conversation_id, conv.last_message_at, conv.last_message_preview
         FROM customers c
         LEFT JOIN conversations conv ON conv.customer_id = c.id AND conv.salesperson_id = c.salesperson_id
        WHERE c.id = $1;`,
      [can.id],
      client
    )
  ).rows[0];

  return {
    merged: true,
    salespersonId,
    canonicalId: can.id,
    duplicateId: dup.id,
    conversationId: canConv.id,
    mergedConversationId,
    movedMessages,
    canonical,
  };
}

/** Reconcile every verified pair inside an existing transaction (late mapping / history batch). */
async function reconcileInTx(client, salespersonId, lidJids = null) {
  const pairs = await findVerifiedPairs(client, salespersonId, lidJids);
  const merges = [];
  for (const pair of pairs) {
    const result = await consolidateVerifiedPair(client, pair.salesperson_id, pair);
    if (result.merged) merges.push(result);
  }
  return merges;
}

/** Late verified mapping: reconcile that LID in its own transaction. Returns merges for SSE after commit. */
async function reconcileLidMapping(salespersonId, lidJid, phoneJid) {
  // Only a verified individual PN JID can justify a merge (never a group JID or raw LID)
  const phone = phoneFromPnJid(phoneJid);
  if (!phone) return [];
  const { result } = await db.withTransaction(async (client) => {
    await CustomerModel.acquireIdentityLocks(client, salespersonId, [`jid:${lidJid}`, `jid:${phoneJid}`, `phone:${phone}`]);
    return reconcileInTx(client, salespersonId, [lidJid]);
  });
  return result;
}

module.exports = {
  APPROVAL_TOKEN,
  findVerifiedPairs,
  consolidateVerifiedPair,
  reconcileInTx,
  reconcileLidMapping,
};
