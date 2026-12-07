const db = require('../config/db');
const CustomerModel = require('./customerModel');

class MessageModel {
  /**
   * Insert a new message record with idempotent conflict handling
   * @param {Object} data
   * @param {string} data.conversationId
   * @param {string} data.salespersonId
   * @param {string} data.customerId
   * @param {string} data.whatsappMessageId
   * @param {'incoming'|'outgoing'} data.direction
   * @param {string} [data.messageType='text']
   * @param {string} [data.messageText]
   * @param {string} [data.mediaId]
   * @param {string} [data.participantJid]
   * @param {string} [data.participantName]
   * @param {string|Date} data.messageTimestamp
   * @returns {Promise<Object|null>} Returns inserted message or null if duplicate
   */
  static async create({
    conversationId,
    salespersonId,
    customerId,
    whatsappMessageId,
    direction,
    messageType = 'text',
    messageText = '',
    mediaId = null,
    participantJid = null,
    participantName = null,
    messageTimestamp,
  }) {
    const queryText = `
      INSERT INTO messages (
        conversation_id,
        salesperson_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
      RETURNING 
        id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
        direction, message_type, message_text, media_id, participant_jid, participant_name,
        message_timestamp, created_at;
    `;

    const params = [
      conversationId,
      salespersonId,
      customerId,
      whatsappMessageId,
      direction,
      messageType,
      messageText || null,
      mediaId || null,
      participantJid || null,
      participantName || null,
      messageTimestamp,
    ];

    const result = await db.query(queryText, params);
    return result.rows[0] || null;
  }

  /**
   * Bulk check which whatsapp_message_id values already exist for a salesperson.
   * Avoids creating unnecessary media rows or re-inserting duplicates.
   * @param {string} salespersonId
   * @param {Array<string>} whatsappMessageIds
   * @param {Object|null} [client]
   * @returns {Promise<Set<string>>}
   */
  static async findExistingWhatsAppIdsBatch(salespersonId, whatsappMessageIds = [], client = null) {
    const existingSet = new Set();
    const uniqueIds = [...new Set(whatsappMessageIds.filter(Boolean))];
    if (!salespersonId || uniqueIds.length === 0) return existingSet;

    const queryText = `
      SELECT whatsapp_message_id
      FROM messages
      WHERE salesperson_id = $1 AND whatsapp_message_id = ANY($2::varchar[]);
    `;
    const result = await db.query(queryText, [salespersonId, uniqueIds], client);
    for (const row of result.rows) {
      if (row.whatsapp_message_id) existingSet.add(row.whatsapp_message_id);
    }
    return existingSet;
  }

  /**
   * Bulk insert messages using parameterized PostgreSQL UNNEST + ON CONFLICT DO NOTHING.
   * Deduplicates conflicting input rows cleanly before executing SQL.
   * Returns only newly inserted rows (never counting ignored DB duplicates).
   *
   * @param {string} salespersonId
   * @param {Array<Object>} items
   * @param {Object|null} [client]
   * @returns {Promise<{ insertedRows: Array<Object>, insertedCount: number, duplicatesSkipped: number }>}
   */
  static async createBatch(salespersonId, items = [], client = null) {
    if (!salespersonId || !Array.isArray(items) || items.length === 0) {
      return { insertedRows: [], insertedCount: 0, duplicatesSkipped: 0 };
    }

    const dedupMap = new Map();
    let batchInputDuplicates = 0;

    for (const raw of items) {
      if (!raw || !raw.whatsappMessageId) continue;
      const waMsgId = String(raw.whatsappMessageId).slice(0, 255);
      if (dedupMap.has(waMsgId)) {
        batchInputDuplicates++;
        continue;
      }
      dedupMap.set(waMsgId, {
        conversationId: raw.conversationId,
        customerId: raw.customerId,
        whatsappMessageId: waMsgId,
        direction: raw.direction === 'outgoing' ? 'outgoing' : 'incoming',
        messageType: String(raw.messageType || 'text').slice(0, 50),
        messageText: raw.messageText || null,
        mediaId: raw.mediaId || null,
        participantJid: raw.participantJid ? String(raw.participantJid).slice(0, 100) : null,
        participantName: raw.participantName ? String(raw.participantName).slice(0, 100) : null,
        messageTimestamp: raw.messageTimestamp,
      });
    }

    const uniqueItems = Array.from(dedupMap.values());
    if (uniqueItems.length === 0) {
      return { insertedRows: [], insertedCount: 0, duplicatesSkipped: batchInputDuplicates };
    }

    const conversationIds = [];
    const customerIds = [];
    const whatsappMessageIds = [];
    const directions = [];
    const messageTypes = [];
    const messageTexts = [];
    const mediaIds = [];
    const participantJids = [];
    const participantNames = [];
    const messageTimestamps = [];

    for (const item of uniqueItems) {
      conversationIds.push(item.conversationId);
      customerIds.push(item.customerId);
      whatsappMessageIds.push(item.whatsappMessageId);
      directions.push(item.direction);
      messageTypes.push(item.messageType);
      messageTexts.push(item.messageText);
      mediaIds.push(item.mediaId);
      participantJids.push(item.participantJid);
      participantNames.push(item.participantName);
      messageTimestamps.push(item.messageTimestamp);
    }

    const queryText = `
      INSERT INTO messages (
        conversation_id,
        salesperson_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      SELECT
        v.conversation_id,
        $1::uuid,
        v.customer_id,
        v.whatsapp_message_id,
        v.direction,
        v.message_type,
        v.message_text,
        v.media_id,
        v.participant_jid,
        v.participant_name,
        v.message_timestamp
      FROM UNNEST(
        $2::uuid[],
        $3::uuid[],
        $4::varchar[],
        $5::varchar[],
        $6::varchar[],
        $7::text[],
        $8::uuid[],
        $9::varchar[],
        $10::varchar[],
        $11::timestamptz[]
      ) AS v(
        conversation_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
      RETURNING
        id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
        direction, message_type, message_text, media_id, participant_jid, participant_name,
        message_timestamp, created_at;
    `;

    const result = await db.query(
      queryText,
      [
        salespersonId,
        conversationIds,
        customerIds,
        whatsappMessageIds,
        directions,
        messageTypes,
        messageTexts,
        mediaIds,
        participantJids,
        participantNames,
        messageTimestamps,
      ],
      client
    );

    const insertedRows = result.rows || [];
    const dbConflictDuplicates = Math.max(0, uniqueItems.length - insertedRows.length);

    return {
      insertedRows,
      insertedCount: insertedRows.length,
      duplicatesSkipped: batchInputDuplicates + dbConflictDuplicates,
    };
  }

  /**
   * Find message by salesperson ID and WhatsApp message ID
   * @param {string} salespersonId
   * @param {string} whatsappMessageId
   * @returns {Promise<Object|null>}
   */
  static async findBySalespersonAndWhatsAppMessageId(salespersonId, whatsappMessageId) {
    const queryText = `
      SELECT id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
             direction, message_type, message_text, media_id, participant_jid, participant_name,
             message_timestamp, created_at
      FROM messages
      WHERE salesperson_id = $1 AND whatsapp_message_id = $2
      LIMIT 1;
    `;
    const result = await db.query(queryText, [salespersonId, whatsappMessageId]);
    return result.rows[0] || null;
  }

  /**
   * List paginated messages for a conversation.
   * Retrieves the most recent messages for the conversation and orders them chronologically.
   * @param {string} conversationId
   * @param {Object} options
   * @param {number} [options.limit=20]
   * @param {number} [options.offset=0]
   * @returns {Promise<Array<Object>>}
   */
  static async findByConversationId(conversationId, { limit = 20, offset = 0 } = {}) {
    const queryText = `
      SELECT * FROM (
        SELECT m.id, m.conversation_id, m.salesperson_id, m.customer_id, m.whatsapp_message_id,
               m.direction, m.message_type, m.message_text, m.media_id, m.participant_jid, m.participant_name,
               m.message_timestamp, m.created_at,
               med.file_name AS media_file_name, med.mime_type AS media_mime_type, med.file_size_bytes AS media_file_size,
               CASE
                 WHEN m.media_id IS NULL THEN NULL
                 WHEN med.id IS NULL OR med.file_path IS NULL THEN 'unavailable'
                 WHEN med.file_path NOT LIKE 'pending!_%' ESCAPE '!' THEN 'available'
                 WHEN EXISTS (SELECT 1 FROM media_download_jobs j WHERE j.media_id = m.media_id AND j.status = 'failed') THEN 'failed'
                 WHEN EXISTS (SELECT 1 FROM media_download_jobs j WHERE j.media_id = m.media_id AND j.status IN ('expired', 'quarantined')) THEN 'unavailable'
                 ELSE 'pending'
               END AS media_state
        FROM messages m
        LEFT JOIN media_attachments med ON med.id = m.media_id
        WHERE m.conversation_id = $1
        ORDER BY m.message_timestamp DESC, m.created_at DESC, m.id DESC
        LIMIT $2 OFFSET $3
      ) sub
      ORDER BY sub.message_timestamp ASC, sub.created_at ASC, sub.id ASC;
    `;
    const result = await db.query(queryText, [conversationId, limit, offset]);
    return result.rows;
  }

  /**
   * Count total messages in a conversation
   * @param {string} conversationId
   * @returns {Promise<number>}
   */
  /**
   * Revoke (delete for everyone): keep the row for ordering, remove the content and the attachment reference.
   * Scoped to the owning salesperson so one account can never change another account's message.
   */
  /**
   * Revoke (protocol REVOKE), one statement so every change is atomic:
   *  - the message becomes a tombstone and loses its media link;
   *  - the attachment is marked revoked_at (no new URLs; queued downloads cannot restore it; file retained pending approval);
   *  - the conversation preview is replaced when this message is the latest in its conversation.
   */
  static async applyRevoke(salespersonId, whatsappMessageId, client = null) {
    const TOMBSTONE = '[Message deleted by sender]';
    const { rows } = await db.query(
      `WITH prior AS (
         SELECT id, conversation_id, whatsapp_message_id, media_id
           FROM messages
          WHERE salesperson_id = $1::uuid AND whatsapp_message_id = $2::varchar
          FOR UPDATE
       ),
       target AS (
         UPDATE messages m
            SET message_text = $3::text, media_id = NULL
           FROM prior p
          WHERE m.id = p.id
          RETURNING m.id, m.conversation_id, m.whatsapp_message_id
       ),
       revoked_media AS (
         UPDATE media_attachments ma
            SET revoked_at = COALESCE(ma.revoked_at, NOW())
           FROM prior p
          WHERE p.media_id IS NOT NULL AND ma.id = p.media_id
          RETURNING ma.id
       ),
       preview AS (
         UPDATE conversations c
            SET last_message_preview = $3::text
           FROM target t
          WHERE c.id = t.conversation_id
            AND (SELECT m2.id FROM messages m2 WHERE m2.conversation_id = c.id
                  ORDER BY m2.message_timestamp DESC, m2.id DESC LIMIT 1) = t.id
          RETURNING c.id
       )
       SELECT id, conversation_id, whatsapp_message_id FROM target;`,
      [salespersonId, whatsappMessageId, TOMBSTONE],
      client
    );
    return rows[0] || null;
  }

  /**
   * Edit (protocol MESSAGE_EDIT): replaces the text and, when this message is the latest in its conversation,
   * the conversation preview, in one statement.
   */
  static async applyEdit(salespersonId, whatsappMessageId, newText, client = null) {
    const { rows } = await db.query(
      `WITH target AS (
         UPDATE messages SET message_text = $3::text
          WHERE salesperson_id = $1::uuid AND whatsapp_message_id = $2::varchar
          RETURNING id, conversation_id, whatsapp_message_id
       ),
       preview AS (
         UPDATE conversations c
            SET last_message_preview = $3::text
           FROM target t
          WHERE c.id = t.conversation_id
            AND (SELECT m2.id FROM messages m2 WHERE m2.conversation_id = c.id
                  ORDER BY m2.message_timestamp DESC, m2.id DESC LIMIT 1) = t.id
          RETURNING c.id
       )
       SELECT id, conversation_id, whatsapp_message_id FROM target;`,
      [salespersonId, whatsappMessageId, newText],
      client
    );
    return rows[0] || null;
  }
  static async countByConversationId(conversationId) {
    const queryText = `
      SELECT COUNT(*) AS total
      FROM messages
      WHERE conversation_id = $1;
    `;
    const result = await db.query(queryText, [conversationId]);
    return parseInt(result.rows[0]?.total || '0', 10);
  }
}

/**
 * Atomic live persistence: upserts the conversation (monotonic preview guard), inserts the message and
 * returns both from ONE statement (one round trip, one checkout). A duplicate message returns message: null.
 * @param {Object|null} client  transaction client, or null for an autocommit single statement
 */
MessageModel.insertWithConversation = async function insertWithConversation(client, data) {
  const {
    salespersonId, customerId, whatsappMessageId, direction, messageType = 'text', messageText = '',
    mediaId = null, participantJid = null, participantName = null, messageTimestamp, preview,
    nameUpdate = null,
  } = data;
  const newer = 'conversations.last_message_at IS NULL OR conversations.last_message_at <= EXCLUDED.last_message_at';
  // Optional display-name update folded into this statement: same WHERE guard as CustomerModel.applyDisplayName,
  // so one round trip replaces two. Absent when nameUpdate is null (statement text unchanged).
  const nameCte = nameUpdate
    ? `,
    nm AS (
      UPDATE customers AS customers
         SET display_name = $12::varchar,
             display_name_source = $13::varchar,
             last_contact_update = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
       WHERE customers.id = $2::uuid AND customers.salesperson_id = $1::uuid
         AND customers.contact_type <> 'group'
         AND ${CustomerModel.nameReplaceableSql('customers', '$13::varchar')}
      RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name, display_name_source,
                contact_type, group_subject, lid_jid, profile_picture_url, last_contact_update, created_at, updated_at
    )`
    : '';
  const nameSelect = nameUpdate
    ? `,
           nm.id AS u_id, nm.salesperson_id AS u_salesperson_id, nm.whatsapp_id AS u_whatsapp_id,
           nm.phone_number AS u_phone_number, nm.display_name AS u_display_name,
           nm.display_name_source AS u_display_name_source, nm.contact_type AS u_contact_type,
           nm.group_subject AS u_group_subject, nm.lid_jid AS u_lid_jid,
           nm.profile_picture_url AS u_profile_picture_url, nm.last_contact_update AS u_last_contact_update,
           nm.created_at AS u_created_at, nm.updated_at AS u_updated_at`
    : '';
  const nameJoin = nameUpdate ? ' LEFT JOIN nm ON TRUE' : '';
  const queryText = `
    WITH conv AS (
      INSERT INTO conversations (salesperson_id, customer_id, last_message_at, last_message_preview)
      VALUES ($1::uuid, $2::uuid, $3::timestamptz, $4::varchar)
      ON CONFLICT (salesperson_id, customer_id) DO UPDATE SET
        last_message_at = CASE WHEN ${newer} THEN EXCLUDED.last_message_at ELSE conversations.last_message_at END,
        last_message_preview = CASE WHEN ${newer} THEN EXCLUDED.last_message_preview ELSE conversations.last_message_preview END,
        updated_at = CURRENT_TIMESTAMP
      RETURNING id, salesperson_id, customer_id, last_message_at, last_message_preview, created_at, updated_at
    ),
    msg AS (
      INSERT INTO messages (
        conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type,
        message_text, media_id, participant_jid, participant_name, message_timestamp
      )
      SELECT conv.id, $1::uuid, $2::uuid, $5::varchar, $6::varchar, $7::varchar,
             $8::text, $9::uuid, $10::varchar, $11::varchar, $3::timestamptz
      FROM conv
      ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
      RETURNING id, conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction,
                message_type, message_text, media_id, participant_jid, participant_name, message_timestamp, created_at
    )${nameCte}
    SELECT conv.id AS c_id, conv.salesperson_id AS c_salesperson_id, conv.customer_id AS c_customer_id,
           conv.last_message_at AS c_last_message_at, conv.last_message_preview AS c_last_message_preview,
           conv.created_at AS c_created_at, conv.updated_at AS c_updated_at,
           msg.id AS m_id, msg.conversation_id AS m_conversation_id, msg.salesperson_id AS m_salesperson_id,
           msg.customer_id AS m_customer_id, msg.whatsapp_message_id AS m_whatsapp_message_id,
           msg.direction AS m_direction, msg.message_type AS m_message_type, msg.message_text AS m_message_text,
           msg.media_id AS m_media_id, msg.participant_jid AS m_participant_jid,
           msg.participant_name AS m_participant_name, msg.message_timestamp AS m_message_timestamp,
           msg.created_at AS m_created_at${nameSelect}
    FROM conv LEFT JOIN msg ON TRUE${nameJoin};`;
  const params = [
    salespersonId, customerId, messageTimestamp, preview, whatsappMessageId, direction, messageType,
    messageText || null, mediaId || null, participantJid || null, participantName || null,
    ...(nameUpdate ? [nameUpdate.name, nameUpdate.source] : []),
  ];
  const { rows } = await db.query(queryText, params, client);
  const r = rows[0];
  const conversation = {
    id: r.c_id, salesperson_id: r.c_salesperson_id, customer_id: r.c_customer_id,
    last_message_at: r.c_last_message_at, last_message_preview: r.c_last_message_preview,
    created_at: r.c_created_at, updated_at: r.c_updated_at,
  };
  const message = r.m_id ? {
    id: r.m_id, conversation_id: r.m_conversation_id, salesperson_id: r.m_salesperson_id,
    customer_id: r.m_customer_id, whatsapp_message_id: r.m_whatsapp_message_id, direction: r.m_direction,
    message_type: r.m_message_type, message_text: r.m_message_text, media_id: r.m_media_id,
    participant_jid: r.m_participant_jid, participant_name: r.m_participant_name,
    message_timestamp: r.m_message_timestamp, created_at: r.m_created_at,
  } : null;
  const customerUpdated = nameUpdate && r.u_id ? {
    id: r.u_id, salesperson_id: r.u_salesperson_id, whatsapp_id: r.u_whatsapp_id,
    phone_number: r.u_phone_number, display_name: r.u_display_name, display_name_source: r.u_display_name_source,
    contact_type: r.u_contact_type, group_subject: r.u_group_subject, lid_jid: r.u_lid_jid,
    profile_picture_url: r.u_profile_picture_url, last_contact_update: r.u_last_contact_update,
    created_at: r.u_created_at, updated_at: r.u_updated_at,
  } : null;
  return { conversation, message, customerUpdated };
};

/**
 * Phase 14 (C): one-round-trip direct text persistence (migration 011). Returns the function's document
 * with timestamps revived to Date objects, matching insertWithConversation. Status 'fallback' and 'stale'
 * mean nothing was written.
 */
const FN_DATE_FIELDS = {
  customer: ['last_contact_update', 'created_at', 'updated_at'],
  conversation: ['last_message_at', 'created_at', 'updated_at'],
  message: ['message_timestamp', 'created_at'],
};
/**
 * Session row for the writer fence, read FOR SHARE inside the caller's transaction (legacy path). The function
 * (migration 012) takes the same lock on its own statement. Null when the account has no session row.
 */
MessageModel.lockWriterSession = async function lockWriterSession(client, salespersonId) {
  const { rows } = await db.query(
    `SELECT COALESCE(account_epoch, 1) AS account_epoch, paired_jid, owner_instance_id,
            (owner_lease_expires_at IS NOT NULL AND owner_lease_expires_at > CURRENT_TIMESTAMP) AS owner_live
       FROM whatsapp_sessions
      WHERE salesperson_id = $1::uuid
      LIMIT 1
      FOR SHARE;`,
    [salespersonId],
    client
  );
  return rows[0] || null;
};

MessageModel.persistDirectViaFunction = async function persistDirectViaFunction(p, client = null) {
  const { rows } = await db.query(
    'SELECT wa_persist_direct_message($1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::varchar, $7::text[], $8::bigint, $9::varchar, $10::varchar, $11::varchar, $12::text, $13::varchar, $14::varchar, $15::timestamptz, $16::varchar, $17::varchar, $18::varchar) AS result;',
    [
      p.salespersonId, p.remoteJid, p.lidJid || null, p.phone || null, p.displayName || null,
      p.displayNameSource || null, p.lockKeys, p.accountEpoch, p.messageId, p.direction, p.messageType,
      p.messageText || null, p.participantJid || null, p.participantName || null, p.messageTimestamp, p.preview,
      p.ownerInstanceId || null, p.pairedJid || null,
    ],
    client
  );
  const r = rows[0].result;
  for (const key of Object.keys(FN_DATE_FIELDS)) {
    if (!r[key]) continue;
    for (const f of FN_DATE_FIELDS[key]) {
      if (r[key][f]) r[key][f] = new Date(r[key][f]);
    }
  }
  return r;
};

module.exports = MessageModel;
