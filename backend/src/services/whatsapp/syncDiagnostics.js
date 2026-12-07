'use strict';

const crypto = require('crypto');

/**
 * Privacy-safe helpers for synchronization diagnostics.
 * Never pass message content, phone numbers, credentials or raw JIDs through these helpers.
 */

/** Stable, non-reversible account label for logs (first 12 hex chars of SHA-256). */
function opaqueAccountId(salespersonId) {
  if (!salespersonId) return null;
  return crypto.createHash('sha256').update(String(salespersonId)).digest('hex').slice(0, 12);
}

/** Milliseconds elapsed since a timestamp (ms epoch), or null when unknown. */
function elapsedSince(timestampMs) {
  return Number.isFinite(timestampMs) ? Math.max(0, Date.now() - timestampMs) : null;
}

module.exports = { opaqueAccountId, elapsedSince };
