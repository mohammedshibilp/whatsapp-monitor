const crypto = require('crypto');

/**
 * Opaque, stable correlation token for logs. Replaces phone-number JIDs, group JIDs and raw WhatsApp
 * message IDs so logs can still be correlated without exposing personal data (D-21).
 */
function opaqueId(value) {
  if (value === null || value === undefined || value === '') return 'none';
  return `id_${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 10)}`;
}

module.exports = { opaqueId };
