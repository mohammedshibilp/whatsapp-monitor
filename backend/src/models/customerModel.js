const db = require('../config/db');
const { phoneFromPnJid } = require('../utils/phoneUtils');

/**
 * Validates and sanitizes a potential display name.
 * Strictly prevents raw WhatsApp JIDs or bare phone numbers from being saved as display names.
 * @param {string|null} rawName
 * @param {string|null} phoneNumber
 * @param {string} whatsappId
 * @returns {string|null}
 */
function sanitizeDisplayName(rawName, phoneNumber = null, whatsappId = '') {
  if (!rawName || typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;

  // Reject raw JIDs
  if (
    trimmed.includes('@s.whatsapp.net') ||
    trimmed.includes('@g.us') ||
    trimmed.includes('@lid') ||
    trimmed.includes('@c.us') ||
    trimmed.includes('@broadcast') ||
    trimmed.startsWith('status@')
  ) {
    return null;
  }

  // Reject exact match with whatsappId or phoneNumber
  if (trimmed === whatsappId || (phoneNumber && trimmed === phoneNumber)) {
    return null;
  }

  // Reject pure phone number strings (e.g. +917736916485 or 917736916485)
  const digitsOnly = trimmed.replace(/[\s\+\-\(\)]/g, '');
  if (/^\d{7,16}$/.test(digitsOnly) && (trimmed.startsWith('+') || /^\d+$/.test(trimmed))) {
    return null;
  }

  return trimmed;
}

/**
 * SQL predicate: may an incoming name from `srcExpr` replace the stored display name?
 * - a placeholder (empty, phone, JID) is always replaceable
 * - a saved contact name is always replaceable (legitimate contact renames)
 * - a profile name NEVER replaces a stored name (approved policy: meaningful existing profile names are preserved;
 *   PUSH_NAME and ordinary incoming messages only fill a missing or placeholder name)
 */
function nameReplaceableSql(table, srcExpr) {
  return `(
    ${table}.display_name IS NULL
    OR TRIM(${table}.display_name) = ''
    OR ${table}.display_name = ${table}.phone_number
    OR ${table}.display_name LIKE '%@%'
    OR ${srcExpr} = 'contact'
  )`;
}

const NAME_SOURCES = new Set(['contact', 'profile']);
function normalizeNameSource(source) {
  return NAME_SOURCES.has(source) ? source : 'profile';
}

class CustomerModel {
  static sanitizeDisplayName(rawName, phoneNumber = null, whatsappId = '') {
    return sanitizeDisplayName(rawName, phoneNumber, whatsappId);
  }

  /**
   * Upsert a customer record for a salesperson with group & LID support
   * @param {Object} data
   * @param {string} data.salespersonId
   * @param {string} data.whatsappId
   * @param {string} [data.phoneNumber]
   * @param {string} [data.displayName]
   * @param {'individual'|'group'} [data.contactType='individual']
   * @param {string} [data.groupSubject]
   * @param {string} [data.lidJid]
   * @param {string} [data.profilePictureUrl]
   * @returns {Promise<Object>}
   */
  static async upsert({
    salespersonId,
    whatsappId,
    phoneNumber = null,
    displayName = null,
    contactType = 'individual',
    groupSubject = null,
    lidJid = null,
    profilePictureUrl = null,
    displayNameSource = 'profile',
  }, client = null) {
    const isGroup = whatsappId.endsWith('@g.us') || contactType === 'group';
    const resolvedContactType = isGroup ? 'group' : 'individual';
    const cleanPhone = isGroup ? null : (phoneNumber || null);

    // Sanitize display name so raw JIDs and bare phone numbers are never stored
    let cleanDisplayName = sanitizeDisplayName(displayName, cleanPhone, whatsappId);
    let cleanGroupSubject = groupSubject ? groupSubject.trim() : null;

    if (isGroup) {
      if (cleanGroupSubject && !cleanDisplayName) {
        cleanDisplayName = cleanGroupSubject;
      } else if (cleanDisplayName && !cleanGroupSubject) {
        cleanGroupSubject = cleanDisplayName;
      }
    }

    const queryText = `
      INSERT INTO customers (
        salesperson_id, whatsapp_id, phone_number, display_name,
        contact_type, group_subject, lid_jid, profile_picture_url,
        display_name_source, last_contact_update
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::varchar, CURRENT_TIMESTAMP)
      ON CONFLICT (salesperson_id, whatsapp_id) DO UPDATE SET
        display_name = CASE
          -- If existing record already has a real name and new name is null/empty, keep existing
          WHEN $4 IS NULL OR TRIM($4) = '' THEN customers.display_name
          -- If new name is a raw JID or phone number, reject it and keep existing
          WHEN $4 LIKE '%@%' OR $4 = customers.phone_number THEN customers.display_name
          -- Saved contact names replace; profile names never overwrite a saved name
          WHEN ${nameReplaceableSql('customers', '$9::varchar')} THEN $4
          ELSE customers.display_name
        END,
        display_name_source = CASE
          WHEN $4 IS NULL OR TRIM($4) = '' OR $4 LIKE '%@%' OR $4 = customers.phone_number THEN customers.display_name_source
          WHEN ${nameReplaceableSql('customers', '$9::varchar')} THEN $9::varchar
          ELSE customers.display_name_source
        END,
        group_subject = COALESCE($6, customers.group_subject),
        phone_number = CASE
          WHEN customers.contact_type = 'group' THEN NULL
          ELSE COALESCE($3, customers.phone_number)
        END,
        contact_type = COALESCE($5, customers.contact_type),
        lid_jid = COALESCE($7, customers.lid_jid),
        profile_picture_url = COALESCE($8, customers.profile_picture_url),
        last_contact_update = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      RETURNING 
        id, salesperson_id, whatsapp_id, phone_number, display_name,
        contact_type, group_subject, lid_jid, profile_picture_url,
        last_contact_update, created_at, updated_at;
    `;

    const params = [
      salespersonId,
      whatsappId,
      cleanPhone,
      cleanDisplayName,
      resolvedContactType,
      cleanGroupSubject,
      lidJid || null,
      profilePictureUrl || null,
      cleanDisplayName ? normalizeNameSource(displayNameSource) : null,
    ];

    const result = await db.query(queryText, params, client);
    return result.rows[0];
  }

  /**
   * Take transaction-scoped advisory locks for canonical identity keys (`phone:+91...`, `jid:...`).
   * Keys are sorted so every path acquires them in the same order (no deadlocks). Must run inside a
   * transaction. PN and LID chats that share a verified phone share the `phone:` lock.
   */
  static async acquireIdentityLocks(client, salespersonId, keys = []) {
    if (!client) throw new Error('acquireIdentityLocks requires a transaction client');
    const unique = [...new Set(keys.filter(Boolean))].sort();
    if (unique.length === 0) return 0;
    // One round trip. Keys are sorted and the subquery's ORDER BY fixes the lock acquisition order.
    await db.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(k.v, 0))
         FROM (SELECT v FROM unnest($1::text[]) WITH ORDINALITY AS u(v, ord) ORDER BY ord) k;`,
      [unique.map((key) => `${salespersonId}|${key}`)],
      client
    );
    return unique.length;
  }

  /**
   * Late verified LID->PN mapping: attach the phone to a phone-less LID row, but only when no other row
   * already owns that phone. Never merges rows; ambiguous cases are left for later consolidation.
   */
  static async attachLateLidMapping(salespersonId, lidJid, phoneJid, client = null) {
    const phone = phoneFromPnJid(phoneJid);
    if (!phone) return 0;
    const result = await db.query(
      `UPDATE customers c
          SET phone_number = $3::varchar, updated_at = CURRENT_TIMESTAMP
        WHERE c.salesperson_id = $1::uuid AND c.lid_jid = $2::varchar
          AND c.contact_type = 'individual' AND c.phone_number IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM customers o
            WHERE o.salesperson_id = $1::uuid AND o.phone_number = $3::varchar AND o.id <> c.id
          );`,
      [salespersonId, lidJid, phone],
      client
    );
    return result.rowCount || 0;
  }

  /**
   * Reverse lookup: the verified LID mapped to a phone JID (used so a PN chat finds a LID-keyed row).
   */
  static async findLidJidByPhoneJid(salespersonId, phoneJid, client = null) {
    if (!salespersonId || !phoneJid) return null;
    const result = await db.query(
      'SELECT lid_jid FROM lid_mappings WHERE salesperson_id = $1 AND phone_jid = $2 LIMIT 1;',
      [salespersonId, phoneJid],
      client
    );
    return result.rows[0]?.lid_jid || null;
  }

  /**
   * Bulk look up existing customer records by whatsapp_id, lid_jid, or phone_number within a salesperson tenant.
   * Preserves parameterized query safety using PostgreSQL ANY($n).
   * @param {string} salespersonId
   * @param {Object} identities
   * @param {Object|null} [client]
   */
  static async findByIdentitiesBatch(salespersonId, { whatsappIds = [], lidJids = [], phoneNumbers = [] } = {}, client = null) {
    const uniqueWaIds = [...new Set(whatsappIds.filter(Boolean))];
    const uniqueLids = [...new Set(lidJids.filter(Boolean))];
    const uniquePhones = [...new Set(phoneNumbers.filter(Boolean))];

    const byWhatsappId = new Map();
    const byLidJid = new Map();
    const byPhone = new Map();

    if (uniqueWaIds.length === 0 && uniqueLids.length === 0 && uniquePhones.length === 0) {
      return { rows: [], byWhatsappId, byLidJid, byPhone };
    }

    const queryText = `
      SELECT id, salesperson_id, whatsapp_id, phone_number, display_name,
             contact_type, group_subject, lid_jid, profile_picture_url,
             last_contact_update, created_at, updated_at
      FROM customers
      WHERE salesperson_id = $1
        AND (
          whatsapp_id = ANY($2::varchar[])
          OR lid_jid = ANY($3::varchar[])
          OR phone_number = ANY($4::varchar[])
        );
    `;

    const result = await db.query(queryText, [salespersonId, uniqueWaIds, uniqueLids, uniquePhones], client);
    for (const row of result.rows) {
      if (row.whatsapp_id) byWhatsappId.set(row.whatsapp_id, row);
      if (row.lid_jid) byLidJid.set(row.lid_jid, row);
      if (row.phone_number) byPhone.set(row.phone_number, row);
    }
    return { rows: result.rows, byWhatsappId, byLidJid, byPhone };
  }

  /**
   * Bulk upsert customers using parameterized PostgreSQL UNNEST with deduplication before SQL execution.
   * Preserves real display names, group semantics, LID mappings, and strict tenant isolation.
   * @param {string} salespersonId
   * @param {Array<Object>} entries
   * @param {Object|null} [client]
   * @returns {Promise<Array<Object>>}
   */
  static async upsertBatch(salespersonId, entries = [], client = null) {
    if (!salespersonId || !Array.isArray(entries) || entries.length === 0) {
      return [];
    }

    // Deduplicate by (salespersonId, whatsappId) before ON CONFLICT DO UPDATE (prevents PostgreSQL 21000 error)
    const dedupMap = new Map();
    for (const raw of entries) {
      if (!raw || !raw.whatsappId) continue;
      const waId = String(raw.whatsappId).slice(0, 100);
      const isGroup = waId.endsWith('@g.us') || raw.contactType === 'group';
      const resolvedContactType = isGroup ? 'group' : 'individual';
      const cleanPhone = isGroup ? null : (raw.phoneNumber ? String(raw.phoneNumber).slice(0, 30) : null);

      let cleanDisplayName = sanitizeDisplayName(raw.displayName, cleanPhone, waId);
      let cleanGroupSubject = raw.groupSubject ? String(raw.groupSubject).trim().slice(0, 255) : null;

      if (isGroup) {
        if (cleanGroupSubject && !cleanDisplayName) cleanDisplayName = cleanGroupSubject;
        else if (cleanDisplayName && !cleanGroupSubject) cleanGroupSubject = cleanDisplayName;
      }
      if (cleanDisplayName) cleanDisplayName = cleanDisplayName.slice(0, 255);

      const cleanLid = raw.lidJid ? String(raw.lidJid).slice(0, 100) : null;
      const cleanPic = raw.profilePictureUrl ? String(raw.profilePictureUrl) : null;
      const cleanSource = cleanDisplayName ? normalizeNameSource(raw.displayNameSource) : null;

      const prev = dedupMap.get(waId);
      if (!prev) {
        dedupMap.set(waId, {
          whatsappId: waId,
          phoneNumber: cleanPhone,
          displayName: cleanDisplayName,
          displayNameSource: cleanSource,
          contactType: resolvedContactType,
          groupSubject: cleanGroupSubject,
          lidJid: cleanLid,
          profilePictureUrl: cleanPic,
        });
      } else {
        // Within one batch the strongest name wins: a saved contact beats a profile name
        const keepNew = cleanDisplayName && (!prev.displayName || cleanSource === 'contact' || prev.displayNameSource !== 'contact');
        dedupMap.set(waId, {
          whatsappId: waId,
          phoneNumber: prev.phoneNumber || cleanPhone,
          displayName: keepNew ? cleanDisplayName || prev.displayName : prev.displayName,
          displayNameSource: keepNew && cleanDisplayName ? cleanSource : prev.displayNameSource,
          contactType: resolvedContactType,
          groupSubject: cleanGroupSubject || prev.groupSubject,
          lidJid: cleanLid || prev.lidJid,
          profilePictureUrl: cleanPic || prev.profilePictureUrl,
        });
      }
    }

    const deduped = Array.from(dedupMap.values());
    if (deduped.length === 0) return [];

    const whatsappIds = [];
    const phoneNumbers = [];
    const displayNames = [];
    const contactTypes = [];
    const groupSubjects = [];
    const lidJids = [];
    const profilePictureUrls = [];
    const displayNameSources = [];

    for (const item of deduped) {
      displayNameSources.push(item.displayNameSource || null);
      whatsappIds.push(item.whatsappId);
      phoneNumbers.push(item.phoneNumber || null);
      displayNames.push(item.displayName || null);
      contactTypes.push(item.contactType);
      groupSubjects.push(item.groupSubject || null);
      lidJids.push(item.lidJid || null);
      profilePictureUrls.push(item.profilePictureUrl || null);
    }

    const queryText = `
      INSERT INTO customers (
        salesperson_id, whatsapp_id, phone_number, display_name,
        contact_type, group_subject, lid_jid, profile_picture_url,
        display_name_source, last_contact_update
      )
      SELECT
        $1::uuid,
        v.whatsapp_id,
        v.phone_number,
        v.display_name,
        v.contact_type,
        v.group_subject,
        v.lid_jid,
        v.profile_picture_url,
        v.display_name_source,
        CURRENT_TIMESTAMP
      FROM UNNEST(
        $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[], $6::varchar[], $7::varchar[], $8::text[], $9::varchar[]
      ) AS v(whatsapp_id, phone_number, display_name, contact_type, group_subject, lid_jid, profile_picture_url, display_name_source)
      ON CONFLICT (salesperson_id, whatsapp_id) DO UPDATE SET
        display_name = CASE
          WHEN EXCLUDED.display_name IS NULL OR TRIM(EXCLUDED.display_name) = '' THEN customers.display_name
          WHEN EXCLUDED.display_name LIKE '%@%' OR EXCLUDED.display_name = customers.phone_number THEN customers.display_name
          WHEN ${nameReplaceableSql('customers', 'EXCLUDED.display_name_source')} THEN EXCLUDED.display_name
          ELSE customers.display_name
        END,
        display_name_source = CASE
          WHEN EXCLUDED.display_name IS NULL OR TRIM(EXCLUDED.display_name) = '' OR EXCLUDED.display_name LIKE '%@%' OR EXCLUDED.display_name = customers.phone_number THEN customers.display_name_source
          WHEN ${nameReplaceableSql('customers', 'EXCLUDED.display_name_source')} THEN EXCLUDED.display_name_source
          ELSE customers.display_name_source
        END,
        group_subject = COALESCE(EXCLUDED.group_subject, customers.group_subject),
        phone_number = CASE
          WHEN customers.contact_type = 'group' THEN NULL
          ELSE COALESCE(EXCLUDED.phone_number, customers.phone_number)
        END,
        contact_type = COALESCE(EXCLUDED.contact_type, customers.contact_type),
        lid_jid = COALESCE(EXCLUDED.lid_jid, customers.lid_jid),
        profile_picture_url = COALESCE(EXCLUDED.profile_picture_url, customers.profile_picture_url),
        last_contact_update = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      RETURNING
        id, salesperson_id, whatsapp_id, phone_number, display_name,
        contact_type, group_subject, lid_jid, profile_picture_url,
        last_contact_update, created_at, updated_at;
    `;

    const result = await db.query(
      queryText,
      [salespersonId, whatsappIds, phoneNumbers, displayNames, contactTypes, groupSubjects, lidJids, profilePictureUrls, displayNameSources],
      client
    );
    return result.rows;
  }

  /**
   * Bulk look up phone JIDs for a list of LID JIDs
   * @param {string} salespersonId
   * @param {Array<string>} lidJids
   * @param {Object|null} [client]
   * @returns {Promise<Map<string, string>>}
   */
  static async findPhoneJidsByLidsBatch(salespersonId, lidJids = [], client = null) {
    const uniqueLids = [...new Set(lidJids.filter(Boolean))];
    const map = new Map();
    if (!salespersonId || uniqueLids.length === 0) return map;

    const queryText = `
      SELECT lid_jid, phone_jid
      FROM lid_mappings
      WHERE salesperson_id = $1 AND lid_jid = ANY($2::varchar[]);
    `;
    const result = await db.query(queryText, [salespersonId, uniqueLids], client);
    for (const row of result.rows) {
      map.set(row.lid_jid, row.phone_jid);
    }
    return map;
  }

  /**
   * Bulk upsert WhatsApp LID -> Phone JID mappings
   * @param {string} salespersonId
   * @param {Array<{ lid: string, pn: string }>} mappings
   * @param {Object|null} [client]
   */
  static async storeLidMappingsBatch(salespersonId, mappings = [], client = null) {
    if (!salespersonId || !Array.isArray(mappings) || mappings.length === 0) return 0;

    const dedup = new Map();
    for (const m of mappings) {
      if (!m || !m.lid || !m.pn) continue;
      dedup.set(String(m.lid).slice(0, 100), String(m.pn).slice(0, 100));
    }
    if (dedup.size === 0) return 0;

    const lids = Array.from(dedup.keys());
    const pns = Array.from(dedup.values());

    const queryText = `
      INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid, updated_at)
      SELECT $1::uuid, v.lid_jid, v.phone_jid, CURRENT_TIMESTAMP
      FROM UNNEST($2::varchar[], $3::varchar[]) AS v(lid_jid, phone_jid)
      ON CONFLICT (salesperson_id, lid_jid) DO UPDATE SET
        phone_jid = EXCLUDED.phone_jid,
        updated_at = CURRENT_TIMESTAMP;
    `;
    await db.query(queryText, [salespersonId, lids, pns], client);
    return dedup.size;
  }

  /**
   * Update group subject and display name when group metadata changes
   * @param {string} salespersonId
   * @param {string} whatsappId
   * @param {string} groupSubject
   */
  static async updateGroupSubject(salespersonId, whatsappId, groupSubject) {
    if (!groupSubject || !whatsappId || !whatsappId.endsWith('@g.us')) return null;
    const cleanSubject = groupSubject.trim();
    if (!cleanSubject) return null;

    const queryText = `
      UPDATE customers
      SET group_subject = $1,
          display_name = $1,
          contact_type = 'group',
          last_contact_update = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE salesperson_id = $2 AND whatsapp_id = $3
      RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name, contact_type, group_subject;
    `;
    const result = await db.query(queryText, [cleanSubject, salespersonId, whatsappId]);
    return result.rows[0] || null;
  }

  /**
   * Update customer display name by phone number if current name is missing or invalid
   * @param {string} salespersonId
   * @param {string} phoneNumber
   * @param {string} displayName
   */
  static async updateDisplayNameByPhone(salespersonId, phoneNumber, displayName) {
    const cleanName = sanitizeDisplayName(displayName, phoneNumber);
    if (!cleanName || !phoneNumber) return null;

    const queryText = `
      UPDATE customers
      SET display_name = $1,
          last_contact_update = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE salesperson_id = $2 
        AND phone_number = $3
        AND (
          display_name IS NULL 
          OR display_name = '' 
          OR display_name = phone_number 
          OR display_name LIKE '%@%'
        )
      RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name;
    `;
    const result = await db.query(queryText, [cleanName, salespersonId, phoneNumber]);
    return result.rows[0] || null;
  }

  /**
   * Find existing individual customer rows matching any VERIFIED identifier (WhatsApp JID, LID, phone).
   * Display names are never used for matching.
   */
  static async findIdentityMatches(salespersonId, { whatsappId = null, lidJid = null, phoneNumber = null } = {}, client = null) {
    const { rows } = await this.findByIdentitiesBatch(
      salespersonId,
      {
        whatsappIds: whatsappId ? [whatsappId] : [],
        lidJids: lidJid ? [lidJid] : [],
        phoneNumbers: phoneNumber ? [phoneNumber] : [],
      },
      client
    );
    return rows.filter((r) => r.contact_type !== 'group');
  }

  /**
   * Adopt a verified WhatsApp JID onto an existing customer row (same row id, so conversations and
   * messages stay linked). Refuses when another row already owns this JID or when a verified
   * LID/phone on the row conflicts with the incoming identifiers.
   */
  static async adoptWhatsAppId(salespersonId, customerId, whatsappId, { phoneNumber = null, lidJid = null } = {}, client = null) {
    const { rows } = await db.query(
      `UPDATE customers
         SET whatsapp_id = $3::varchar,
             phone_number = COALESCE($4::varchar, phone_number),
             lid_jid = COALESCE($5::varchar, lid_jid),
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1::uuid AND salesperson_id = $2::uuid
         AND contact_type = 'individual'
         AND (phone_number IS NULL OR $4::varchar IS NULL OR phone_number = $4::varchar)
         AND (lid_jid IS NULL OR $5::varchar IS NULL OR lid_jid = $5::varchar)
         AND NOT EXISTS (
           SELECT 1 FROM customers c2
           WHERE c2.salesperson_id = $2::uuid AND c2.whatsapp_id = $3::varchar
         )
       RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name,
                 contact_type, group_subject, lid_jid, profile_picture_url,
                 last_contact_update, created_at, updated_at;`,
      [customerId, salespersonId, whatsappId, phoneNumber, lidJid],
      client
    );
    return rows[0] || null;
  }

  /**
   * Ranked name update for an existing row: placeholders are always replaced, saved contact names
   * replace, and profile names replace only profile names. Never downgrades a saved name.
   */
  /** Same sanitizing rules as applyDisplayName, without a query. Null when there is no usable name. */
  static prepareDisplayNameUpdate(displayName, source, phoneNumber = null) {
    const cleanName = sanitizeDisplayName(displayName, phoneNumber);
    if (!cleanName) return null;
    return { name: cleanName.slice(0, 255), source: normalizeNameSource(source) };
  }

  /** Name and source as CustomerModel.upsert stores them for an individual contact (no query). */
  static directNameInput(displayName, source, phoneNumber = null, whatsappId = '') {
    const clean = sanitizeDisplayName(displayName, phoneNumber || null, whatsappId);
    return { name: clean || null, source: clean ? normalizeNameSource(source) : null };
  }

  static async applyDisplayName(salespersonId, customerId, displayName, source, phoneNumber = null, client = null) {
    const cleanName = sanitizeDisplayName(displayName, phoneNumber);
    if (!cleanName) return null;
    const src = normalizeNameSource(source);
    const { rows } = await db.query(
      `UPDATE customers AS customers
         SET display_name = $3::varchar,
             display_name_source = $4::varchar,
             last_contact_update = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1::uuid AND salesperson_id = $2::uuid
         AND customers.contact_type <> 'group'
         AND ${nameReplaceableSql('customers', '$4::varchar')}
       RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name, display_name_source,
                 contact_type, group_subject, lid_jid, profile_picture_url,
                 last_contact_update, created_at, updated_at;`,
      [customerId, salespersonId, cleanName.slice(0, 255), src],
      client
    );
    return rows[0] || null;
  }

  /**
   * Fill a display name ONLY when the row has no real name (empty, phone-number or JID placeholder).
   * Existing real names are never overwritten here.
   */
  static async fillMissingDisplayName(salespersonId, customerId, displayName, phoneNumber = null, client = null, source = 'profile') {
    const cleanName = sanitizeDisplayName(displayName, phoneNumber);
    if (!cleanName) return null;
    const { rows } = await db.query(
      `UPDATE customers
         SET display_name = $3::varchar,
             display_name_source = $4::varchar,
             last_contact_update = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1::uuid AND salesperson_id = $2::uuid
         AND (
           display_name IS NULL
           OR TRIM(display_name) = ''
           OR display_name = phone_number
           OR display_name LIKE '%@%'
         )
       RETURNING id, salesperson_id, whatsapp_id, phone_number, display_name,
                 contact_type, group_subject, lid_jid, profile_picture_url,
                 last_contact_update, created_at, updated_at;`,
      [customerId, salespersonId, cleanName, normalizeNameSource(source)],
      client
    );
    return rows[0] || null;
  }

  /**
   * True when the salesperson already has at least one individual customer (used to detect a first connection).
   */
  static async hasIndividualCustomers(salespersonId) {
    const { rows } = await db.query(
      `SELECT EXISTS (
         SELECT 1 FROM customers WHERE salesperson_id = $1 AND contact_type = 'individual'
       ) AS has_customers;`,
      [salespersonId]
    );
    return Boolean(rows[0]?.has_customers);
  }

  /**
   * Bulk fill MISSING display names (one UPDATE, no inserts). Only rows whose name is NULL, blank,
   * equal to the phone number, or a raw JID are touched; valid existing names are never replaced.
   * @param {string} salespersonId
   * @param {Array<{customerId: string, displayName: string, phoneNumber?: string}>} entries
   * @param {Object|null} [client]
   * @returns {Promise<Array<Object>>} updated rows
   */
  static async fillMissingDisplayNamesBatch(salespersonId, entries = [], client = null) {
    const ids = [];
    const names = [];
    const sources = [];
    const seen = new Set();
    for (const e of entries) {
      const cleanName = sanitizeDisplayName(e?.displayName, e?.phoneNumber || null);
      if (!e?.customerId || !cleanName || seen.has(e.customerId)) continue;
      seen.add(e.customerId);
      ids.push(e.customerId);
      names.push(cleanName.slice(0, 255));
      sources.push(normalizeNameSource(e.displayNameSource));
    }
    if (ids.length === 0) return [];

    const { rows } = await db.query(
      `UPDATE customers AS c
         SET display_name = v.display_name,
             display_name_source = v.display_name_source,
             last_contact_update = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         FROM UNNEST($2::uuid[], $3::varchar[], $4::varchar[]) AS v(id, display_name, display_name_source)
       WHERE c.id = v.id
         AND c.salesperson_id = $1::uuid
         AND c.contact_type <> 'group'
         AND (
           c.display_name IS NULL
           OR TRIM(c.display_name) = ''
           OR c.display_name = c.phone_number
           OR c.display_name LIKE '%@%'
         )
       RETURNING c.id, c.salesperson_id, c.whatsapp_id, c.phone_number, c.display_name,
                 c.contact_type, c.group_subject, c.lid_jid, c.profile_picture_url,
                 c.last_contact_update, c.created_at, c.updated_at;`,
      [salespersonId, ids, names, sources],
      client
    );
    return rows;
  }

  /**
   * Store or update a WhatsApp LID to Phone JID mapping
   * @param {string} salespersonId
   * @param {string} lidJid
   * @param {string} phoneJid
   */
  static async storeLidMapping(salespersonId, lidJid, phoneJid) {
    if (!salespersonId || !lidJid || !phoneJid) return;
    try {
      const phone = phoneFromPnJid(phoneJid);
      // Only verified individual PN JIDs may be stored as an LID->phone mapping (never groups, never raw LIDs)
      if (!phone) return;
      await db.withTransaction(async (client) => {
        await this.acquireIdentityLocks(client, salespersonId, [`jid:${lidJid}`, phone ? `phone:${phone}` : null]);
        const queryText = `
          INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid, updated_at)
          VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
          ON CONFLICT (salesperson_id, lid_jid) DO UPDATE SET
            phone_jid = EXCLUDED.phone_jid,
            updated_at = CURRENT_TIMESTAMP;
        `;
        await db.query(queryText, [salespersonId, lidJid, phoneJid], client);
        await this.attachLateLidMapping(salespersonId, lidJid, phoneJid, client);
      });
    } catch (err) {
      // Log only the error class, never the JIDs embedded in pg error details
      console.warn('[CustomerModel] storeLidMapping failed:', err.code || 'unknown_error');
    }
  }

  /**
   * Look up a phone JID for a given LID
   * @param {string} salespersonId
   * @param {string} lidJid
   * @returns {Promise<string|null>}
   */
  static async findPhoneJidByLid(salespersonId, lidJid, client = null) {
    if (!salespersonId || !lidJid) return null;
    try {
      const queryText = `
        SELECT phone_jid FROM lid_mappings
        WHERE salesperson_id = $1 AND lid_jid = $2
        LIMIT 1;
      `;
      const result = await db.query(queryText, [salespersonId, lidJid], client);
      return result.rows[0]?.phone_jid || null;
    } catch {
      return null;
    }
  }

  /**
   * Find a customer by salesperson ID and WhatsApp identifier (remoteJid or LID)
   * @param {string} salespersonId
   * @param {string} whatsappId
   * @returns {Promise<Object|null>}
   */
  static async findBySalespersonAndWhatsAppId(salespersonId, whatsappId) {
    const queryText = `
      SELECT id, salesperson_id, whatsapp_id, phone_number, display_name, display_name_source,
             contact_type, group_subject, lid_jid, profile_picture_url,
             last_contact_update, created_at, updated_at
      FROM customers
      WHERE salesperson_id = $1 AND (whatsapp_id = $2 OR lid_jid = $2)
      LIMIT 1;
    `;
    const result = await db.query(queryText, [salespersonId, whatsappId]);
    return result.rows[0] || null;
  }

  /**
   * Find a customer by UUID with salesperson metadata
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(id) {
    const queryText = `
      SELECT c.id, c.salesperson_id, c.whatsapp_id, c.phone_number, c.display_name,
             c.contact_type, c.group_subject, c.lid_jid, c.profile_picture_url,
             c.last_contact_update, c.created_at, c.updated_at,
             s.name AS salesperson_name, s.phone_number AS salesperson_phone
      FROM customers c
      JOIN salespersons s ON s.id = c.salesperson_id
      WHERE c.id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [id]);
    return result.rows[0] || null;
  }

  /**
   * List paginated customers for a specific salesperson with search support
   * @param {string} salespersonId
   * @param {Object} options
   * @param {string} [options.search]
   * @param {number} [options.limit=20]
   * @param {number} [options.offset=0]
   * @returns {Promise<Array<Object>>}
   */
  static async findBySalespersonId(salespersonId, { search, limit = 20, offset = 0 } = {}) {
    const conditions = ['c.salesperson_id = $1'];
    const params = [salespersonId];

    if (search && search.trim() !== '') {
      params.push(`%${search.trim().toLowerCase()}%`);
      const idx = params.length;
      conditions.push(
        `(LOWER(COALESCE(c.display_name, '')) LIKE $${idx} OR LOWER(COALESCE(c.group_subject, '')) LIKE $${idx} OR c.phone_number LIKE $${idx} OR c.whatsapp_id LIKE $${idx})`
      );
    }

    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    const queryText = `
      SELECT c.id, c.salesperson_id, c.whatsapp_id, c.phone_number, c.display_name,
             c.contact_type, c.group_subject, c.lid_jid, c.profile_picture_url,
             c.last_contact_update, c.created_at, c.updated_at,
             conv.id AS conversation_id, conv.last_message_at, conv.last_message_preview
      FROM customers c
      LEFT JOIN conversations conv ON conv.customer_id = c.id AND conv.salesperson_id = c.salesperson_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY conv.last_message_at DESC NULLS LAST, c.created_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx};
    `;

    const result = await db.query(queryText, params);
    return result.rows;
  }

  /**
   * Count total customers for a salesperson with optional search
   * @param {string} salespersonId
   * @param {Object} options
   * @param {string} [options.search]
   * @returns {Promise<number>}
   */
  static async countBySalespersonId(salespersonId, { search } = {}) {
    const conditions = ['salesperson_id = $1'];
    const params = [salespersonId];

    if (search && search.trim() !== '') {
      params.push(`%${search.trim().toLowerCase()}%`);
      const idx = params.length;
      conditions.push(
        `(LOWER(COALESCE(display_name, '')) LIKE $${idx} OR LOWER(COALESCE(group_subject, '')) LIKE $${idx} OR phone_number LIKE $${idx} OR whatsapp_id LIKE $${idx})`
      );
    }

    const queryText = `
      SELECT COUNT(*) AS total
      FROM customers
      WHERE ${conditions.join(' AND ')};
    `;

    const result = await db.query(queryText, params);
    return parseInt(result.rows[0]?.total || '0', 10);
  }
}

CustomerModel.nameReplaceableSql = nameReplaceableSql;

module.exports = CustomerModel;
