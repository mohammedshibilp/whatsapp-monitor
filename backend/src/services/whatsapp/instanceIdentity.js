const os = require('os');
const crypto = require('crypto');

/**
 * Process-wide worker identity. This is the value stored in whatsapp_sessions.owner_instance_id (lease owner),
 * and the writer id stamped on encrypted auth rows. Keeping one source avoids a writer id that never matches
 * the lease owner.
 */
const INSTANCE_ID = `inst_${os.hostname().slice(0, 24)}_${process.pid}_${crypto.randomUUID().slice(0, 6)}`;

module.exports = { INSTANCE_ID };
