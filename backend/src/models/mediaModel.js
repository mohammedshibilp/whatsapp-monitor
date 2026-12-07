const db = require('../config/db');

class MediaModel {
  /**
   * Register a private media attachment
   * @param {Object} data
   * @param {string} data.fileName
   * @param {string} data.filePath
   * @param {string} data.mimeType
   * @param {number} [data.fileSizeBytes=0]
   * @param {string} [data.checksum]
   * @returns {Promise<Object>}
   */
  static async create({ fileName, filePath, mimeType, fileSizeBytes = 0, checksum = null }, client = null) {
    const queryText = `
      INSERT INTO media_attachments (file_name, file_path, mime_type, file_size_bytes, checksum)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at;
    `;

    const result = await db.query(queryText, [fileName, filePath, mimeType, fileSizeBytes, checksum], client);
    return result.rows[0];
  }

  /**
   * Bulk look up existing media records matching SHA-256 checksums
   * @param {Array<string>} checksums
   * @param {Object|null} [client]
   * @returns {Promise<Map<string, Object>>}
   */
  static async findByChecksumsBatch(checksums = [], client = null) {
    const map = new Map();
    const uniqueChecksums = [...new Set(checksums.filter(Boolean))];
    if (uniqueChecksums.length === 0) return map;

    const queryText = `
      SELECT id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at
      FROM media_attachments
      WHERE checksum = ANY($1::varchar[]);
    `;
    const result = await db.query(queryText, [uniqueChecksums], client);
    for (const row of result.rows) {
      if (row.checksum) map.set(row.checksum, row);
    }
    return map;
  }

  /**
   * Bulk insert media attachment metadata records using parameterized UNNEST SQL.
   * Deduplicates repeated checksums in the same batch and reuses existing checksum matches.
   * @param {Array<Object>} items
   * @param {Object|null} [client]
   * @returns {Promise<Array<Object>>} Ordered 1:1 with input items
   */
  static async createBatch(items = [], client = null) {
    if (!Array.isArray(items) || items.length === 0) return [];

    const checksums = items.map((it) => it.checksum).filter(Boolean);
    const existingByChecksum = checksums.length > 0 ? await this.findByChecksumsBatch(checksums, client) : new Map();

    const toInsert = [];
    const seenBatchChecksums = new Map();
    const targetSlots = new Array(items.length).fill(null);

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it) continue;

      if (it.checksum && existingByChecksum.has(it.checksum)) {
        targetSlots[i] = { existing: existingByChecksum.get(it.checksum) };
        continue;
      }
      if (it.checksum && seenBatchChecksums.has(it.checksum)) {
        targetSlots[i] = { insertIdx: seenBatchChecksums.get(it.checksum) };
        continue;
      }

      const insertIdx = toInsert.length;
      if (it.checksum) seenBatchChecksums.set(it.checksum, insertIdx);
      toInsert.push({
        fileName: String(it.fileName || 'attachment').slice(0, 255),
        filePath: String(it.filePath || '').slice(0, 500),
        mimeType: String(it.mimeType || 'application/octet-stream').slice(0, 100),
        fileSizeBytes: Number(it.fileSizeBytes || 0),
        checksum: it.checksum ? String(it.checksum).slice(0, 64) : null,
      });
      targetSlots[i] = { insertIdx };
    }

    let insertedRows = [];
    if (toInsert.length > 0) {
      const fileNames = toInsert.map((x) => x.fileName);
      const filePaths = toInsert.map((x) => x.filePath);
      const mimeTypes = toInsert.map((x) => x.mimeType);
      const sizes = toInsert.map((x) => x.fileSizeBytes);
      const sums = toInsert.map((x) => x.checksum);

      const queryText = `
        INSERT INTO media_attachments (file_name, file_path, mime_type, file_size_bytes, checksum)
        SELECT v.file_name, v.file_path, v.mime_type, v.file_size_bytes, v.checksum
        FROM UNNEST($1::varchar[], $2::varchar[], $3::varchar[], $4::bigint[], $5::varchar[])
          AS v(file_name, file_path, mime_type, file_size_bytes, checksum)
        RETURNING id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at;
      `;
      const result = await db.query(queryText, [fileNames, filePaths, mimeTypes, sizes, sums], client);
      insertedRows = result.rows;
    }

    return targetSlots.map((slot) => {
      if (!slot) return null;
      if (slot.existing) return slot.existing;
      return insertedRows[slot.insertIdx] || null;
    });
  }

  /**
   * Find a media attachment by SHA-256 checksum (deduplication)
   * @param {string} checksum
   * @returns {Promise<Object|null>}
   */
  static async findByChecksum(checksum) {
    if (!checksum) return null;
    const queryText = `
      SELECT id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at
      FROM media_attachments
      WHERE checksum = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [checksum]);
    return result.rows[0] || null;
  }

  /**
   * Find a media attachment by UUID
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(id) {
    const queryText = `
      SELECT id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at, storage_provider, storage_key, revoked_at
      FROM media_attachments
      WHERE id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [id]);
    return result.rows[0] || null;
  }

  /**
   * Update an existing pending media record once background download completes
   * @param {string} id
   * @param {Object} data
   * @returns {Promise<Object|null>}
   */
  static async updateDownloadedFile(id, { fileName, filePath, mimeType, fileSizeBytes, checksum, storageProvider = null, storageKey = null }) {
    const queryText = `
      UPDATE media_attachments
      SET file_name = COALESCE($1, file_name),
          file_path = $2,
          mime_type = COALESCE($3, mime_type),
          file_size_bytes = COALESCE($4, file_size_bytes),
          checksum = COALESCE($5, checksum),
          storage_provider = COALESCE($7, storage_provider),
          storage_key = COALESCE($8, storage_key)
      WHERE id = $6 AND revoked_at IS NULL
      RETURNING id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at, storage_provider, storage_key;
    `;
    const result = await db.query(queryText, [fileName, filePath, mimeType, fileSizeBytes, checksum, id, storageProvider, storageKey]);
    return result.rows[0] || null;
  }
}

module.exports = MediaModel;

