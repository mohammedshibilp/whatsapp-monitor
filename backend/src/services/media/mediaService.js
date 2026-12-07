const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const MediaModel = require('../../models/mediaModel');
const { getMediaStorageProvider } = require('./mediaStorageProvider');

// Bounded upload attempts to object storage per download (the download queue adds its own bounded retries)
const UPLOAD_ATTEMPTS = 2;

const MEDIA_STORAGE_DIR = process.env.WA_MEDIA_STORAGE_DIR
  ? path.resolve(process.env.WA_MEDIA_STORAGE_DIR)
  : path.resolve(__dirname, '../../../storage/media');
const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB max file size

// Ensure private media storage directory exists
if (!fs.existsSync(MEDIA_STORAGE_DIR)) {
  fs.mkdirSync(MEDIA_STORAGE_DIR, { recursive: true });
}

// Comprehensive allowlist of verified WhatsApp media MIME types
const ALLOWED_MIME_TYPES = new Set([
  // Images
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  // Videos
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/3gpp',
  'video/mpeg',
  // Audio & Voice Notes
  'audio/ogg',
  'audio/opus',
  'audio/ogg; codecs=opus',
  'audio/mp4',
  'audio/mpeg',
  'audio/aac',
  'audio/wav',
  'audio/amr',
  // Documents
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/octet-stream', // Generic fallback binary
]);

class MediaService {
  /**
   * Get the private disk path for a media file with strict path-traversal prevention
   * @param {string} fileName
   * @returns {string}
   */
  static getStoragePath(fileName) {
    if (!fileName || typeof fileName !== 'string') {
      throw new Error('Invalid media file name');
    }

    // Strict path traversal mitigation: disallow directory navigation sequences
    if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
      throw new Error('Path traversal attempt detected');
    }

    const safeBase = path.basename(fileName);
    const resolved = path.resolve(MEDIA_STORAGE_DIR, safeBase);

    // Enforce that resolved path resides strictly within MEDIA_STORAGE_DIR
    if (!resolved.startsWith(MEDIA_STORAGE_DIR + path.sep) && resolved !== MEDIA_STORAGE_DIR) {
      throw new Error('Path traversal attempt detected');
    }

    return resolved;
  }

  /**
   * Validate MIME type against allowed list
   * @param {string} mimeType
   */
  static isAllowedMimeType(mimeType) {
    if (!mimeType || typeof mimeType !== 'string') return false;
    const clean = mimeType.split(';')[0].trim().toLowerCase();
    return ALLOWED_MIME_TYPES.has(clean) || ALLOWED_MIME_TYPES.has(mimeType.toLowerCase());
  }

  /**
   * Save media buffer to private storage with a unique randomized filename and deduplication
   * @param {Buffer} buffer
   * @param {string} originalName
   * @param {string} mimeType
   * @returns {Promise<Object>}
   */
  static async savePrivateMedia(buffer, originalName, mimeType) {
    if (!Buffer.isBuffer(buffer)) {
      throw new Error('Invalid media buffer: expected Buffer instance.');
    }

    // 1. File Size Validation (100MB limit)
    if (buffer.length > MAX_FILE_SIZE_BYTES) {
      const err = new Error(`File exceeds maximum permitted size of 100MB (received ${buffer.length} bytes).`);
      err.code = 'FILE_TOO_LARGE';
      throw err;
    }

    if (buffer.length === 0) {
      const err = new Error('Cannot store empty media file (0 bytes).');
      err.code = 'FILE_EMPTY';
      throw err;
    }

    // 2. MIME Type Validation
    const cleanMime = mimeType ? mimeType.trim().toLowerCase() : 'application/octet-stream';
    if (!this.isAllowedMimeType(cleanMime)) {
      const err = new Error(`Unsupported or disallowed media MIME type: ${mimeType}`);
      err.code = 'INVALID_MIME_TYPE';
      throw err;
    }

    // 3. Deduplication via SHA-256 Checksum
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    const existing = await MediaModel.findByChecksum(checksum);
    if (existing) {
      const existingFullPath = this.getStoragePath(existing.file_path);
      if (fs.existsSync(existingFullPath)) {
        // Return existing record to avoid redundant disk writes and duplicate storage
        return existing;
      }
    }

    // 4. Randomized Safe Filename Generation
    const ext = path.extname(originalName || '').toLowerCase() || '';
    const safeName = `media_${Date.now()}_${crypto.randomUUID()}${ext}`;
    const filePath = this.getStoragePath(safeName);

    await fs.promises.writeFile(filePath, buffer);

    // 5. Database Record Creation
    const mediaRecord = await MediaModel.create({
      fileName: path.basename(originalName || safeName),
      filePath: safeName, // relative filename
      mimeType: cleanMime,
      fileSizeBytes: buffer.length,
      checksum,
    });

    return mediaRecord;
  }

  /**
   * Persist downloaded buffer for an already-registered pending media_attachments row
   * @param {string} mediaId
   * @param {Buffer} buffer
   * @param {string} originalName
   * @param {string} mimeType
   * @returns {Promise<Object|null>}
   */
  static async saveBufferForExistingRecord(mediaId, buffer, originalName, mimeType) {
    // Queued downloads cannot restore a revoked attachment: no upload, no record update
    if (mediaId) {
      const current = await MediaModel.findById(mediaId);
      if (current && current.revoked_at) return null;
    }
    if (!mediaId || !Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_FILE_SIZE_BYTES) {
      return null;
    }

    const cleanMime = mimeType ? mimeType.trim().toLowerCase() : 'application/octet-stream';
    if (!this.isAllowedMimeType(cleanMime)) {
      return null;
    }

    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    // Object storage (R2): never falls back to local disk. Throws if the provider is misconfigured or unreachable.
    const objectStorage = getMediaStorageProvider();
    if (objectStorage) {
      return this._saveToObjectStorage(objectStorage, mediaId, buffer, originalName, cleanMime, checksum);
    }

    const existing = await MediaModel.findByChecksum(checksum);
    if (existing && existing.file_path && !existing.file_path.startsWith('pending_')) {
      const existingFullPath = this.getStoragePath(existing.file_path);
      if (fs.existsSync(existingFullPath)) {
        return MediaModel.updateDownloadedFile(mediaId, {
          fileName: path.basename(originalName || existing.file_name),
          filePath: existing.file_path,
          mimeType: cleanMime,
          fileSizeBytes: buffer.length,
          checksum,
        });
      }
    }

    const ext = path.extname(originalName || '').toLowerCase() || '';
    const safeName = `media_${Date.now()}_${crypto.randomUUID()}${ext}`;
    const filePath = this.getStoragePath(safeName);
    await fs.promises.writeFile(filePath, buffer);

    return MediaModel.updateDownloadedFile(mediaId, {
      fileName: path.basename(originalName || safeName),
      filePath: safeName,
      mimeType: cleanMime,
      fileSizeBytes: buffer.length,
      checksum,
    });
  }

  /**
   * Retrieve media record and file stream for an authenticated request
   * @param {string} mediaId
   * @returns {Promise<{ record: Object, fullPath: string }|null>}
   */
  /**
   * Upload to the private R2 bucket. The key is deterministic per attachment, so a retry overwrites the same
   * object instead of creating a duplicate. On failure nothing is written locally.
   */
  static async _saveToObjectStorage(storage, mediaId, buffer, originalName, cleanMime, checksum) {
    const key = `media/${mediaId}`;
    let uploaded = false;
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS && !uploaded; attempt++) {
      try {
        await storage.putObject(key, buffer, cleanMime);
        uploaded = true;
      } catch (err) {
        if (attempt < UPLOAD_ATTEMPTS) await new Promise((r) => setTimeout(r, 300 * attempt));
        else console.warn(`[MediaService] Object upload failed after ${attempt} attempts (code=${err?.name || 'error'})`);
      }
    }
    if (!uploaded) {
      const err = new Error('Media upload to object storage failed; the download will be retried.');
      err.code = 'OBJECT_UPLOAD_FAILED';
      throw err;
    }
    return MediaModel.updateDownloadedFile(mediaId, {
      fileName: path.basename(originalName || `media_${mediaId}`),
      filePath: key,
      mimeType: cleanMime,
      fileSizeBytes: buffer.length,
      checksum,
      storageProvider: 'r2',
      storageKey: key,
    });
  }

  /** Short-lived signed URL for an R2-stored attachment. Callers must authorize the request first. */
  static async signedUrlFor(media) {
    const storage = getMediaStorageProvider();
    if (!storage || !media?.storageKey) {
      const err = new Error('Object storage is not configured for this attachment.');
      err.code = 'MEDIA_STORAGE_MISCONFIGURED';
      throw err;
    }
    return storage.signedGetUrl(media.storageKey, {
      contentType: media.record.mime_type,
      fileName: media.record.file_name,
    });
  }

  /** Short-lived signed URL for an object key that is not the attachment itself (for example an AAC variant). */
  static async signedUrlForKey(key, { contentType, fileName }) {
    const storage = getMediaStorageProvider();
    if (!storage) {
      const err = new Error('Object storage is not configured.');
      err.code = 'MEDIA_STORAGE_MISCONFIGURED';
      throw err;
    }
    return storage.signedGetUrl(key, { contentType, fileName });
  }

  /** Remove the stored object for an attachment (used by salesperson purge). Returns true when an object was deleted. */
  static async deleteStoredObject(record) {
    if (!record || record.storage_provider !== 'r2' || !record.storage_key) return false;
    const storage = getMediaStorageProvider();
    if (!storage) return false;
    await storage.deleteObject(record.storage_key);
    return true;
  }

  static async getMediaForStreaming(mediaId) {
    const record = await MediaModel.findById(mediaId);
    if (!record || record.revoked_at) return null;

    // R2-stored attachment: the controller issues a short-lived signed URL after authorization
    if (record.storage_provider === 'r2') {
      return record.storage_key ? { record, provider: 'r2', storageKey: record.storage_key } : null;
    }

    try {
      const fullPath = this.getStoragePath(record.file_path);
      if (!fs.existsSync(fullPath)) {
        return null;
      }
      return { record, fullPath };
    } catch {
      return null;
    }
  }

  /**
   * Helper to download media message from Baileys if needed
   * @param {Object} rawMsg
   * @param {Object} [socket]
   * @returns {Promise<Buffer|null>}
   */
  static async downloadBaileysMedia(rawMsg, socket = null) {
    const detailed = await this.downloadBaileysMediaDetailed(rawMsg, socket);
    return detailed.buffer;
  }

  static async downloadBaileysMediaDetailed(rawMsg, socket = null) {
    try {
      const baileys = require('@whiskeysockets/baileys');
      const downloadMedia = baileys.downloadMediaMessage;
      if (typeof downloadMedia === 'function') {
        const buffer = await downloadMedia(
          rawMsg,
          'buffer',
          {},
          {
            reuploadRequest: socket?.updateMediaMessage,
          }
        );
        return { buffer: Buffer.isBuffer(buffer) ? buffer : null, expired: false, error: null };
      }
      return { buffer: null, expired: false, error: 'downloadMediaMessage_unavailable' };
    } catch (err) {
      const msg = String(err?.message || 'download_failed');
      const status = err?.output?.statusCode || err?.statusCode || err?.response?.status || null;
      const expired = status === 403 || status === 404 || status === 410 || /403|404|410|expired|gone/i.test(msg);
      console.warn('[MediaService] Baileys download media message notice:', msg);
      return { buffer: null, expired, error: msg };
    }
  }
}

module.exports = MediaService;
