/**
 * Live message diagnostics (PERF_DIAGNOSTICS=true only).
 *
 * Emits one-line `[LiveDiag] {json}` events that share an opaque correlation id (cid) across stages.
 * Privacy: only whitelisted keys are emitted and string values must be short enum-like tokens.
 * Message text, phone numbers, JIDs, names, media ids, credentials and keys are never passed in.
 * Cost: no database queries; in-memory timestamps only; a single timer when enabled.
 */
const crypto = require('crypto');

const ALLOWED_KEYS = new Set([
  'event', 'cid', 'sp', 'gen', 'upsertType', 'count', 'accepted', 'skipped', 'reason', 'direction',
  'messageType', 'priority', 'ok', 'durMs', 'recipients', 'staged', 'persisted', 'dedup', 'code',
  'connection', 'wsState', 'reconnectAttempt', 'status', 'lastLiveAgeMs', 'lastPersistAgeMs',
  'spoolPending', 'mediaQueueDepth', 'accountEpoch', 'sessions', 'queueDepth',
  'socketPresent', 'transportState', 'isBuffering', 'lastUpsertAgeMs', 'listenerRegistered',
  'connectionGeneration', 'pendingConnection',
  'eligible', 'attempted', 'connected', 'pending', 'failed', 'skipped',
]);
const TOKEN_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const UUID_PREFIX_RE = /^[0-9a-f-]{8,36}$/i;

const marks = new Map(); // salespersonId -> { lastLiveEventAt, lastPersistAt }

function isEnabled() {
  return process.env.PERF_DIAGNOSTICS === 'true';
}

function newCorrelationId() {
  return crypto.randomBytes(6).toString('hex');
}

function sanitize(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (!ALLOWED_KEYS.has(key) || value === undefined || value === null) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.round(value * 100) / 100;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') {
      if (key === 'sp') {
        // Internal salesperson id only, truncated; never a phone number or JID
        if (UUID_PREFIX_RE.test(value)) out[key] = value.slice(0, 8);
      } else if (TOKEN_RE.test(value)) out[key] = value;
    }
  }
  return out;
}

function diag(event, fields = {}) {
  if (!isEnabled()) return;
  const payload = { ts: new Date().toISOString(), event, ...sanitize(fields) };
  console.log(`[LiveDiag] ${JSON.stringify(payload)}`);
}

/** Record a live-path timestamp for a salesperson (in-memory, bounded by number of reps). */
function mark(salespersonId, key) {
  if (!isEnabled() || !salespersonId) return;
  const entry = marks.get(salespersonId) || {};
  entry[key] = Date.now();
  marks.set(salespersonId, entry);
}

function getMarks(salespersonId) {
  return marks.get(salespersonId) || {};
}

function ageMs(timestamp) {
  return timestamp ? Date.now() - timestamp : undefined;
}

/** Periodic session snapshot. Returns an unref'd timer (or null when disabled). */
function startSnapshotTimer(collect, intervalMs = 60000) {
  if (!isEnabled()) return null;
  const timer = setInterval(() => {
    try {
      collect();
    } catch {
      // Diagnostics must never affect message processing
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { isEnabled, newCorrelationId, diag, mark, getMarks, ageMs, startSnapshotTimer, sanitize };
