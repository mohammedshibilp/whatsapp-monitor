const crypto = require('crypto');
const config = require('../../config/env');

// Authenticated Encryption algorithm
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits for GCM
const TAG_LENGTH = 16; // 128 bits for GCM

const HKDF_SALT = 'whatsapp-monitor-session-kdf-v2';
const HKDF_INFO = 'aes-256-gcm-session-storage';

/**
 * Derives a 32-byte cryptographic key from the configured secret using HKDF-SHA256
 * @param {string} [customKey] Optional override key
 * @returns {Buffer} 32-byte Buffer key
 */
function getEncryptionKey(customKey = null) {
  const secret = customKey || config.sessionEncryptionKey || process.env.SESSION_ENCRYPTION_KEY;
  if (!secret) {
    throw new Error(
      '[Security Error] SESSION_ENCRYPTION_KEY is not defined in environment variables. ' +
      'Cannot initialize WhatsApp session storage without authenticated encryption at rest.'
    );
  }
  if (typeof crypto.hkdfSync === 'function') {
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from(HKDF_SALT), Buffer.from(HKDF_INFO), 32));
  }
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Legacy SHA-256 key derivation for backward-compatible decryption of existing session files
 */
function getLegacyEncryptionKey(customKey = null) {
  const secret = customKey || config.sessionEncryptionKey || process.env.SESSION_ENCRYPTION_KEY;
  if (!secret) return null;
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Encrypts arbitrary buffer or string using AES-256-GCM
 * Output format: [12 bytes IV][16 bytes Auth Tag][Ciphertext...]
 * @param {string|Buffer} data
 * @param {Buffer} [key]
 * @returns {Buffer}
 */
function encrypt(data, key = null) {
  const encKey = key || getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, encKey, iv);

  const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(dataBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([iv, tag, ciphertext]);
}

/**
 * Decrypts an AES-256-GCM encrypted buffer
 * @param {Buffer} encryptedBuffer
 * @param {Buffer} [key]
 * @returns {Buffer} Plaintext buffer
 */
function decrypt(encryptedBuffer, key = null) {
  const encKey = key || getEncryptionKey();

  if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length < IV_LENGTH + TAG_LENGTH) {
    throw new Error('Invalid encrypted payload: buffer too short.');
  }

  const iv = encryptedBuffer.subarray(0, IV_LENGTH);
  const tag = encryptedBuffer.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = encryptedBuffer.subarray(IV_LENGTH + TAG_LENGTH);

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, encKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    // Seamless fallback for sessions encrypted under legacy SHA-256 key derivation
    if (!key) {
      const legacyKey = getLegacyEncryptionKey();
      if (legacyKey && !legacyKey.equals(encKey)) {
        const legacyDecipher = crypto.createDecipheriv(ALGORITHM, legacyKey, iv);
        legacyDecipher.setAuthTag(tag);
        return Buffer.concat([legacyDecipher.update(ciphertext), legacyDecipher.final()]);
      }
    }
    throw err;
  }
}

module.exports = {
  getEncryptionKey,
  encrypt,
  decrypt,
};

