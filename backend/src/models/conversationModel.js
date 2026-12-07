const db = require('../config/db');

class ConversationModel {
  /**
   * Find or create conversation for a salesperson and customer pairing
   * @param {string} salespersonId
   * @param {string} customerId
   * @returns {Promise<Object>}
   */
  static async findOrCreate(salespersonId, customerId, client = null) {
    const queryText = `
      INSERT INTO conversations (salesperson_id, customer_id)
      VALUES ($1, $2)
      ON CONFLICT (salesperson_id, customer_id) DO UPDATE SET
        updated_at = CURRENT_TIMESTAMP
      RETURNING id, salesperson_id, customer_id, last_message_at, last_message_preview, created_at, updated_at;
    `;

    const result = await db.query(queryText, [salespersonId, customerId], client);
    return result.rows[0];
  }

  /**
   * Bulk find or create conversations for unique customer IDs under one salesperson.
   * Deduplicates customerIds before executing parameterized UNNEST SQL.
   * @param {string} salespersonId
   * @param {Array<string>} customerIds
   * @param {Object|null} [client]
   * @returns {Promise<Map<string, Object>>} Map of customerId -> conversation record
   */
  static async findOrCreateBatch(salespersonId, customerIds = [], client = null) {
    const convMap = new Map();
    const uniqueCustomerIds = [...new Set(customerIds.filter(Boolean))];
    if (!salespersonId || uniqueCustomerIds.length === 0) return convMap;

    const queryText = `
      INSERT INTO conversations (salesperson_id, customer_id)
      SELECT $1::uuid, v.customer_id
      FROM UNNEST($2::uuid[]) AS v(customer_id)
      ON CONFLICT (salesperson_id, customer_id) DO UPDATE SET
        updated_at = CURRENT_TIMESTAMP
      RETURNING id, salesperson_id, customer_id, last_message_at, last_message_preview, created_at, updated_at;
    `;

    const result = await db.query(queryText, [salespersonId, uniqueCustomerIds], client);
    for (const row of result.rows) {
      convMap.set(row.customer_id, row);
    }
    return convMap;
  }

  /**
   * Bulk conditionally update last_message_at and last_message_preview for conversations.
   * Only updates when candidate timestamp is >= currently stored last_message_at.
   * Deduplicates multiple updates for the same conversation cleanly keeping newest message.
   * @param {Array<{ conversationId: string, lastMessageAt: string|Date, lastMessagePreview: string }>} updates
   * @param {Object|null} [client]
   * @returns {Promise<Array<Object>>}
   */
  static async updateLastMessageBatch(updates = [], client = null) {
    if (!Array.isArray(updates) || updates.length === 0) return [];

    // Keep strictly the newest message per conversationId (tie-break deterministically by first sorted newest item)
    const newestByConv = new Map();
    for (const upd of updates) {
      if (!upd || !upd.conversationId || !upd.lastMessageAt) continue;
      const incomingMs = new Date(upd.lastMessageAt).getTime();
      if (!Number.isFinite(incomingMs)) continue;

      const existing = newestByConv.get(upd.conversationId);
      if (!existing || incomingMs > existing.tsMs) {
        newestByConv.set(upd.conversationId, {
          conversationId: upd.conversationId,
          lastMessageAt: typeof upd.lastMessageAt === 'string' ? upd.lastMessageAt : new Date(upd.lastMessageAt).toISOString(),
          lastMessagePreview: upd.lastMessagePreview || '',
          tsMs: incomingMs,
        });
      }
    }

    const deduped = Array.from(newestByConv.values());
    if (deduped.length === 0) return [];

    const convIds = [];
    const timestamps = [];
    const previews = [];
    for (const item of deduped) {
      convIds.push(item.conversationId);
      timestamps.push(item.lastMessageAt);
      previews.push(item.lastMessagePreview);
    }

    const queryText = `
      UPDATE conversations AS conv
      SET last_message_at = v.last_message_at,
          last_message_preview = v.last_message_preview,
          updated_at = CURRENT_TIMESTAMP
      FROM UNNEST($1::uuid[], $2::timestamptz[], $3::text[]) AS v(id, last_message_at, last_message_preview)
      WHERE conv.id = v.id
        AND (conv.last_message_at IS NULL OR conv.last_message_at <= v.last_message_at)
      RETURNING conv.id, conv.salesperson_id, conv.customer_id, conv.last_message_at, conv.last_message_preview, conv.updated_at;
    `;

    const result = await db.query(queryText, [convIds, timestamps, previews], client);
    return result.rows;
  }

  /**
   * Find conversation by UUID with customer and salesperson metadata
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(id) {
    const queryText = `
      SELECT conv.id, conv.salesperson_id, conv.customer_id, conv.last_message_at, conv.last_message_preview, conv.created_at, conv.updated_at,
             c.display_name AS customer_name, c.phone_number AS customer_phone, c.whatsapp_id,
             c.contact_type, c.group_subject, c.lid_jid,
             s.name AS salesperson_name, s.phone_number AS salesperson_phone
      FROM conversations conv
      JOIN customers c ON c.id = conv.customer_id
      JOIN salespersons s ON s.id = conv.salesperson_id
      WHERE conv.id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [id]);
    return result.rows[0] || null;
  }

  /**
   * Find conversations for a specific customer
   * @param {string} customerId
   * @returns {Promise<Array<Object>>}
   */
  static async findByCustomerId(customerId) {
    const queryText = `
      SELECT conv.id, conv.salesperson_id, conv.customer_id, conv.last_message_at, conv.last_message_preview, conv.created_at, conv.updated_at,
             s.name AS salesperson_name, s.phone_number AS salesperson_phone
      FROM conversations conv
      JOIN salespersons s ON s.id = conv.salesperson_id
      WHERE conv.customer_id = $1
      ORDER BY conv.last_message_at DESC NULLS LAST;
    `;
    const result = await db.query(queryText, [customerId]);
    return result.rows;
  }

  /**
   * Update the latest message timestamp and preview text for a conversation
   * @param {string} id
   * @param {Object} data
   * @param {string|Date} data.lastMessageAt
   * @param {string} data.lastMessagePreview
   * @returns {Promise<Object>}
   */
  static async updateLastMessage(id, { lastMessageAt, lastMessagePreview }) {
    const queryText = `
      UPDATE conversations
      SET last_message_at = $1,
          last_message_preview = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $3 AND (last_message_at IS NULL OR last_message_at <= $1)
      RETURNING id, salesperson_id, customer_id, last_message_at, last_message_preview, updated_at;
    `;

    const result = await db.query(queryText, [lastMessageAt, lastMessagePreview, id]);
    return result.rows[0] || null;
  }
}

module.exports = ConversationModel;

