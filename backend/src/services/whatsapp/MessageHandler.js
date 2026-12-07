const EventEmitter = require('events');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');
const config = require('../../config/env');
const db = require('../../config/db');
const { opaqueId } = require('../../utils/privacy');
const { phoneFromPnJid } = require('../../utils/phoneUtils');
const CustomerModel = require('../../models/customerModel');
const ConversationModel = require('../../models/conversationModel');
const MessageModel = require('../../models/messageModel');
const MediaModel = require('../../models/mediaModel');
const MediaDownloadJobModel = require('../../models/mediaDownloadJobModel');
const HistorySyncJobModel = require('../../models/historySyncJobModel');
const MediaService = require('../media/mediaService');
const WhatsAppSessionModel = require('../../models/whatsappSessionModel');
const { INSTANCE_ID: WRITER_INSTANCE_ID } = require('./instanceIdentity');
const { evaluateMessageWriter, fenceError, isPermanentFenceCode, isInactiveAccountCode } = require('./messageWriterFence');
const perfLogger = require('../../utils/perfLogger');
const { opaqueAccountId, elapsedSince } = require('./syncDiagnostics');
const liveDiag = require('../../utils/liveDiagnostics');
const { historySyncQueue } = require('./HistorySyncQueue');
const { mediaDownloadQueue } = require('./MediaDownloadQueue');
const { getLiveSpool } = require('./LiveMessageSpool');
const { durableSyncCoordinator } = require('./DurableSyncCoordinator');
const IdentityConsolidation = require('./IdentityConsolidation');

const HistorySyncType = baileys?.proto?.HistorySync?.HistorySyncType || {};

let activeHistoryQueueDepth = 0;

function getPoolMetrics() {
  const pool = db?.pool;
  if (!pool) return { poolTotal: null, poolIdle: null, poolWaiting: null, poolActive: null };
  const total = typeof pool.totalCount === 'number' ? pool.totalCount : null;
  const idle = typeof pool.idleCount === 'number' ? pool.idleCount : null;
  const waiting = typeof pool.waitingCount === 'number' ? pool.waitingCount : null;
  const active = total !== null && idle !== null ? Math.max(0, total - idle) : null;
  return { poolTotal: total, poolIdle: idle, poolWaiting: waiting, poolActive: active };
}

/**
 * Global event emitter for WhatsApp real-time events
 */
class WhatsAppMessageEventEmitter extends EventEmitter {}
const messageEvents = new WhatsAppMessageEventEmitter();

// In-memory deduplication set to ignore duplicate WhatsApp events (capped at 5,000 entries)
const recentlyProcessedKeys = new Set();
const MAX_DEDUP_CACHE = 5000;

// Bounded session-scoped identity & sync progress cache per salesperson
const sessionStateCache = new Map();
const MAX_SESSION_IDENTITY_ENTRIES = 5000;
const SESSION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MIN_VALID_WA_TIMESTAMP_MS = 946684800000;
// Media recovery retry state (Phase 10E.1): one timer and one in-flight pass per salesperson
const MEDIA_RECOVERY_MAX_ATTEMPTS = 8;
const mediaRecoveryRetries = new Map(); // salespersonId -> { timer, attempt }
const mediaRecoveryInFlight = new Set();

function isOpenSelection(selection) {
  return selection?.status === 'pending' || selection?.status === 'timed_out';
} // 2000-01-01T00:00:00.000Z

/**
 * Configured historical synchronization window in hours (default: 72 hours)
 */
function getHistorySyncHours() {
  const envHours = process.env.WA_HISTORY_SYNC_HOURS;
  if (envHours !== undefined && envHours !== '') {
    const parsed = parseInt(envHours, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 8760) return parsed;
  }
  const envDays = process.env.HISTORY_SYNC_DAYS;
  if (envDays !== undefined && envDays !== '') {
    const parsedDays = parseInt(envDays, 10);
    if (Number.isFinite(parsedDays) && parsedDays > 0 && parsedDays <= 365) return parsedDays * 24;
  }
  return config.historySync?.hours || 72;
}

/**
 * Configured historical bulk batch size (default: 100; validated 1..500)
 */
function getHistoryBatchSize() {
  const envBatch = process.env.WA_HISTORY_BATCH_SIZE;
  if (envBatch !== undefined && envBatch !== '') {
    const parsed = parseInt(envBatch, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 500) return parsed;
  }
  return config.historySync?.batchSize || 100;
}

/**
 * Lock window for the contact/chat gate of a pending first import (WA_INITIAL_IMPORT_LOCK_MS, 60 s .. 60 min).
 */
function getInitialImportLockMs() {
  const raw = process.env.WA_INITIAL_IMPORT_LOCK_MS;
  const parsed = parseInt(raw, 10);
  if (raw === undefined || raw === '' || !Number.isFinite(parsed) || parsed < 60000 || parsed > 3600000) {
    return 10 * 60 * 1000;
  }
  return parsed;
}

/** True when a pending selection was decided longer ago than the lock window. */
function initialImportLockExpired(selection, now = Date.now()) {
  const decided = Date.parse(selection?.decidedAt || '');
  if (!Number.isFinite(decided)) return false;
  return now - decided > getInitialImportLockMs();
}

/**
 * WA_INITIAL_CUSTOMER_LIMIT: how many most-recently-active individual customers the FIRST history import keeps.
 * Default 3; 0 disables the limit. Invalid values fall back to the default.
 */
function getInitialCustomerLimit() {
  const raw = process.env.WA_INITIAL_CUSTOMER_LIMIT;
  if (raw === undefined || raw === '') return 3;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 3;
  return Math.min(parsed, 100);
}

/**
 * Individual chat JIDs in a chunk, most recent message first (groups and broadcasts excluded).
 */
function rankIndividualsByRecency(entries) {
  const latest = new Map();
  for (const e of entries) {
    const jid = e.rawMsg?.key?.remoteJid;
    if (typeof jid !== 'string' || !(jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))) continue;
    const ts = Number(e.ts || 0);
    if (!latest.has(jid) || latest.get(jid) < ts) latest.set(jid, ts);
  }
  return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([jid]) => jid);
}

function classifySqlOperation(sqlText = '') {
  const s = String(sqlText).toLowerCase().replace(/\s+/g, ' ').trim();
  if (s === 'begin' || s === 'commit' || s === 'rollback') return 'transactionControlQueries';
  if (s.includes('from customers') || s.includes('from lid_mappings')) return 'customerLookupQueries';
  if (s.includes('insert into customers') || s.includes('update customers') || s.includes('insert into lid_mappings')) {
    return 'customerUpsertQueries';
  }
  if (s.includes('insert into conversations')) return 'conversationUpsertQueries';
  if (s.includes('update conversations') && s.includes('last_message_at')) return 'conversationPreviewUpdateQueries';
  if (s.includes('from media_attachments') || s.includes('insert into media_attachments')) return 'mediaMetadataQueries';
  if (s.includes('from messages') || s.includes('insert into messages')) return 'messageInsertQueries';
  return 'otherQueries';
}

/**
 * Unwrap ephemeral / view-once / document-with-caption / edited wrappers so image, audio, video and document
 * payloads are found. Without this, media in disappearing chats or with captions was never registered.
 */
// View-once content is never unwrapped, and disappearing media is not stored. Both return empty content, so no
// media is downloaded or persisted and the privacy setting of the sender is respected.
const PROTECTED_WRAPPER_KEYS = ["viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"];
const EPHEMERAL_MEDIA_KEYS = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"];
function isProtectedWrapper(message) {
  if (!message || typeof message !== "object") return false;
  if (PROTECTED_WRAPPER_KEYS.some((k) => message[k])) return true;
  const inner = message.ephemeralMessage?.message;
  if (!inner || typeof inner !== "object") return false;
  return PROTECTED_WRAPPER_KEYS.some((k) => inner[k]) || EPHEMERAL_MEDIA_KEYS.some((k) => inner[k]);
}
function unwrapMessageContent(message) {
  if (isProtectedWrapper(message)) return {};
  return unwrapMessageContentUnchecked(message);
}
function unwrapMessageContentUnchecked(message) {

  if (!message || typeof message !== 'object') return message;
  try {
    return baileys.normalizeMessageContent(message) || message;
  } catch {
    return message;
  }
}

/**
 * Live SSE message payload with the media fields the frontend needs to render a bubble correctly
 * (the raw INSERT ... RETURNING row has no media_state, so a new voice note looked "available" before its file existed).
 */
function liveMessagePayload(persisted) {
  const message = persisted?.message;
  if (!message || !message.media_id) return message;
  return {
    ...message,
    media_state: persisted.pendingMediaDownload ? 'pending' : 'unavailable',
    media_file_name: persisted.mediaMeta?.fileName ?? null,
    media_mime_type: persisted.mediaMeta?.mimeType ?? null,
  };
}

function buildMediaDescriptor(rawMsg, messageId) {
  const messageContent = unwrapMessageContent(rawMsg?.message);
  if (!messageContent) return null;

  let mediaPayload = null;
  let ext = '';
  let defaultName = '';

  if (messageContent.imageMessage) {
    mediaPayload = messageContent.imageMessage;
    ext = '.jpg';
    defaultName = `image_${messageId}.jpg`;
  } else if (messageContent.documentMessage) {
    mediaPayload = messageContent.documentMessage;
    ext = path.extname(mediaPayload.fileName || '') || '.pdf';
    defaultName = mediaPayload.fileName || `document_${messageId}${ext}`;
  } else if (messageContent.audioMessage) {
    mediaPayload = messageContent.audioMessage;
    ext = mediaPayload.ptt ? '.ogg' : '.mp3';
    defaultName = `audio_${messageId}${ext}`;
  } else if (messageContent.videoMessage) {
    mediaPayload = messageContent.videoMessage;
    ext = '.mp4';
    defaultName = `video_${messageId}.mp4`;
  } else if (messageContent.stickerMessage) {
    mediaPayload = messageContent.stickerMessage;
    ext = '.webp';
    defaultName = `sticker_${messageId}.webp`;
  }

  if (!mediaPayload) return null;

  return {
    fileName: mediaPayload.fileName || defaultName,
    filePath: `pending_${messageId}${ext}`,
    mimeType: mediaPayload.mimetype || 'application/octet-stream',
    fileSizeBytes: Number(mediaPayload.fileLength || 0),
    checksum: mediaPayload.fileSha256 ? Buffer.from(mediaPayload.fileSha256).toString('hex').slice(0, 64) : null,
    canDownloadRealMedia: Boolean(mediaPayload.mediaKey && (mediaPayload.url || mediaPayload.directPath)),
  };
}

/**
 * Configured historical synchronization mode ('recent' or 'compatibility')
 */
function getHistorySyncMode() {
  const raw = (process.env.WA_HISTORY_SYNC_MODE || config.historySync?.mode || 'recent').trim().toLowerCase();
  return raw === 'compatibility' ? 'compatibility' : 'recent';
}

/**
 * Strictly parses WhatsApp/Baileys timestamps into Unix milliseconds.
 * Never defaults missing/corrupt/unreasonable future historical timestamps to Date.now().
 * Supports: number (sec/ms), numeric strings, bigint, Protobuf Long (.toNumber or {low, high}),
 * Protobuf Timestamp ({ seconds, nanos }), and Date instances.
 *
 * @param {*} rawTs
 * @param {Object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {number} [options.maxFutureSkewMs=300000]
 * @returns {number|null} Valid Unix milliseconds or null if missing/invalid
 */
function parseHistoricalTimestampMs(rawTs, options = {}) {
  if (rawTs === null || rawTs === undefined || rawTs === '' || typeof rawTs === 'boolean') {
    return null;
  }

  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const maxFutureSkewMs =
    typeof options.maxFutureSkewMs === 'number'
      ? options.maxFutureSkewMs
      : (config.historySync?.maxFutureSkewMs ?? 5 * 60 * 1000);

  let val = NaN;
  let alreadyMs = false;

  if (typeof rawTs === 'bigint') {
    val = Number(rawTs);
  } else if (rawTs instanceof Date) {
    val = rawTs.getTime();
    alreadyMs = true;
  } else if (typeof rawTs === 'number') {
    val = rawTs;
  } else if (typeof rawTs === 'string') {
    const trimmed = rawTs.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return null;
    }
    val = Number(trimmed);
  } else if (typeof rawTs === 'object') {
    if (typeof rawTs.toNumber === 'function') {
      val = rawTs.toNumber();
    } else if (typeof rawTs.low === 'number') {
      const high = typeof rawTs.high === 'number' ? rawTs.high : 0;
      // Reject negative signed Longs (e.g. high < 0 when unsigned === false)
      if (rawTs.unsigned === false && high < 0) {
        return null;
      }
      val = (high >>> 0) * 4294967296 + (rawTs.low >>> 0);
    } else if (rawTs.seconds !== undefined) {
      const sec = parseHistoricalTimestampMs(rawTs.seconds, { nowMs: Number.MAX_SAFE_INTEGER, maxFutureSkewMs: 0 });
      if (sec === null) return null;
      const nanos = Number(rawTs.nanos || 0);
      if (!Number.isFinite(nanos) || nanos < 0) return null;
      val = sec + Math.floor(nanos / 1e6);
      alreadyMs = true;
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (!Number.isFinite(val) || val <= 0) {
    return null;
  }

  // Convert Unix seconds (< 100 billion) to milliseconds
  if (!alreadyMs && val < 100000000000) {
    val = val * 1000;
  }

  if (!Number.isFinite(val) || val < MIN_VALID_WA_TIMESTAMP_MS) {
    return null;
  }

  if (val > nowMs + maxFutureSkewMs) {
    return null;
  }

  return Math.trunc(val);
}

/**
 * Live-compatible timestamp extraction: parses valid formats cleanly and falls back
 * to Date.now() ONLY for live messages when timestamp is absent/unparseable.
 */
function extractTimestampMs(rawTs, options = {}) {
  const parsed = parseHistoricalTimestampMs(rawTs, {
    ...options,
    maxFutureSkewMs: options.maxFutureSkewMs ?? 365 * 24 * 60 * 60 * 1000,
  });
  return parsed !== null ? parsed : Date.now();
}

function getSessionState(salespersonId) {
  const now = Date.now();
  // Prune expired cache entries opportunistically
  for (const [key, entry] of sessionStateCache.entries()) {
    if (now - entry.updatedAt > SESSION_CACHE_TTL_MS) {
      sessionStateCache.delete(key);
    }
  }

  let state = sessionStateCache.get(salespersonId);
  if (!state) {
    state = {
      contactsByJid: new Map(),
      chatsByJid: new Map(),
      lidToPn: new Map(),
      pnToLid: new Map(),
      eligibleJids: new Set(),
      eligiblePhones: new Set(),
      protocolStatus: {
        initialBootstrapComplete: false,
        recentSyncComplete: false,
        recentSyncPaused: false,
      },
      cumulative: createEmptyCumulativeStats(),
      updatedAt: now,
    };
    sessionStateCache.set(salespersonId, state);
  }
  state.updatedAt = now;
  return state;
}

// Rejected history chunks are retried in-process with bounded exponential backoff.
// A process restart loses the in-memory chunk, so the gap stays recorded as partial coverage.
const GAP_RETRY_MAX_ATTEMPTS = 5;
const GAP_RETRY_BASE_MS = Number(process.env.WA_HISTORY_GAP_RETRY_BASE_MS) > 0 ? Number(process.env.WA_HISTORY_GAP_RETRY_BASE_MS) : 2000;
const GAP_RETRY_MAX_PENDING = 8;

function createEmptyCumulativeStats() {
  return {
    messagesReceived: 0,
    messagesWithinWindow: 0,
    durableStagedMessages: 0,
    messagesSaved: 0,
    messagesSkippedDuplicate: 0,
    messagesOutsideWindow: 0,
    messagesInvalidTimestamp: 0,
    unsupportedMessagesSkipped: 0,
    messagesProcessed: 0,
    failedRows: 0,
    rejectedUnstagedMessages: 0,
    // Explicit history gap record: one entry per rejected chunk, cleared only when that chunk is staged.
    historyGapChunks: 0,
    recoveredGapChunks: 0,
    historyGapReason: null,
    historyGapAt: null,
    recoveredJobs: 0,
    customersDiscovered: 0,
    mediaOperationsAvoided: 0,
    startDate: null,
    endDate: null,
    lastSyncAt: null,
  };
}

function boundedMapSet(map, key, value, maxSize = MAX_SESSION_IDENTITY_ENTRIES) {
  if (!key) return;
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

function boundedSetAdd(set, value, maxSize = MAX_SESSION_IDENTITY_ENTRIES) {
  if (!value) return;
  if (!set.has(value) && set.size >= maxSize) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
  set.add(value);
}

function hasMediaPayload(msg) {
  const mc = msg?.message;
  if (!mc) return false;
  return Boolean(
    mc.imageMessage ||
    mc.videoMessage ||
    mc.audioMessage ||
    mc.documentMessage ||
    mc.stickerMessage
  );
}

// In-memory cache of known group subjects to avoid spamming socket.groupMetadata
const groupSubjectCache = new Map();

function trackProcessedKey(key) {
  if (recentlyProcessedKeys.size >= MAX_DEDUP_CACHE) {
    const firstKey = recentlyProcessedKeys.values().next().value;
    recentlyProcessedKeys.delete(firstKey);
  }
  recentlyProcessedKeys.add(key);
}

/**
 * Clean phone number from WhatsApp JID
 * Only valid for individual users (@s.whatsapp.net, @c.us), NOT groups (@g.us) or LIDs (@lid).
 * @param {string} jid
 * @returns {string|null}
 */
function extractCleanPhone(jid) {
  if (!jid || typeof jid !== 'string') return null;
  // Any JID-shaped value must be a verified individual PN JID (groups, LIDs, broadcasts, status all rejected)
  if (jid.includes('@')) return phoneFromPnJid(jid);
  // Bare phone-number strings (e.g. contact.phoneNumber "+91 77369 16485") are accepted only if they are phone-shaped
  const trimmed = jid.trim();
  if (!/^\+?[\d\s\-()]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length < 6 || digits.length > 15) return null;
  return `+${digits}`;
}

/**
 * Sanitized identity diagnostics: only event names, counts and short error codes are logged.
 * Never JIDs, phone numbers or display names.
 */
function identityDiagnostic(event, fields = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    safe[key] = typeof value === 'number' || typeof value === 'boolean' ? value : String(value).slice(0, 40);
  }
  console.warn(`[Identity] ${event}`, JSON.stringify(safe));
}

/**
 * Resolve an existing customer for a contact using VERIFIED identifiers only (JID, LID, phone).
 * - exact whatsapp_id match            -> use that row
 * - one verified match, no conflicts    -> adopt the JID onto that row (no new row, no lost messages)
 * - several distinct candidate rows     -> ambiguous: caller must not create another row
 * - no match                            -> null (caller creates the row)
 */
/**
 * Name for a group participant from data we already verified (customer row or contact hint).
 * Never returns a raw JID or a phone number; returns null when no real name is known.
 */
function knownParticipantName(participantJid, { row = null, hint = null } = {}) {
  if (!participantJid) return null;
  const raw = row?.display_name || hint?.displayName || null;
  return cleanParticipantName(raw, participantJid);
}

/**
 * Participant identity for storage: a LID is replaced by its verified phone JID when known;
 * otherwise the LID itself is kept (never a phone number derived from LID digits).
 */
function resolveParticipantPhoneJid(participantJid, localLidToPn, sessionState, dbLidMap = null) {
  if (!participantJid || !participantJid.endsWith('@lid')) return participantJid || null;
  return localLidToPn.get(participantJid) || sessionState.lidToPn.get(participantJid) || dbLidMap?.get(participantJid) || participantJid;
}

/**
 * A participant display name is usable only if it is a real name: never digits (a phone or LID
 * rendered as a name), never a JID, never an empty string. Returns null otherwise.
 */
function cleanParticipantName(rawName, participantJid = '') {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || /^\+?[\d\s()().-]{6,}$/.test(trimmed)) return null;
  return CustomerModel.sanitizeDisplayName(trimmed, extractCleanPhone(participantJid), participantJid || '');
}

/**
 * Canonical identity lock keys for a set of JIDs. Phone keys are shared by PN and LID chats that
 * resolve to the same verified phone, so both paths serialize on one lock.
 * @param {Iterable<string>} jids
 * @param {Map<string, string>} [cleanPhoneByJid] verified phone (`+digits`) for LID JIDs
 */
function identityLockKeys(jids, cleanPhoneByJid = new Map()) {
  const keys = new Set();
  for (const jid of jids) {
    if (!jid) continue;
    keys.add(`jid:${jid}`);
    if (jid.endsWith('@g.us')) continue; // groups are keyed by JID only
    const phone = cleanPhoneByJid.get(jid) || extractCleanPhone(jid);
    if (phone) keys.add(`phone:${phone}`);
  }
  return [...keys];
}

async function resolveContactIdentity(salespersonId, { jid, lidJid, cleanPhone }, client = null) {
  const matches = await CustomerModel.findIdentityMatches(salespersonId, {
    whatsappId: jid,
    lidJid,
    phoneNumber: cleanPhone,
  }, client);

  const exact = matches.find((r) => r.whatsapp_id === jid);
  if (exact) {
    // Verified identifiers must agree with the row, otherwise nothing is written
    const lidConflict = Boolean(exact.lid_jid && lidJid && exact.lid_jid !== lidJid);
    const phoneConflict = Boolean(exact.phone_number && cleanPhone && exact.phone_number !== cleanPhone);
    if (lidConflict || phoneConflict) {
      identityDiagnostic('identity_conflict', { lidConflict, phoneConflict });
      return { row: null, ambiguous: true, candidates: [] };
    }
    return { row: exact, adopted: false, candidates: matches.filter((r) => r.id !== exact.id) };
  }

  const candidates = [...new Map(matches.map((r) => [r.id, r])).values()];
  if (candidates.length === 0) return null;

  if (candidates.length > 1) {
    identityDiagnostic('identity_ambiguous', { candidates: candidates.length });
    return { row: null, ambiguous: true, candidates };
  }

  // Phone JID is the canonical key. A LID-form contact matching a phone-keyed row is the same
  // person: use that row for names only, never re-key it back to the LID.
  if (jid.endsWith('@lid') && !candidates[0].whatsapp_id.endsWith('@lid')) {
    return { row: candidates[0], adopted: false, keyedElsewhere: true, candidates: [] };
  }

  const adopted = await CustomerModel.adoptWhatsAppId(salespersonId, candidates[0].id, jid, {
    phoneNumber: cleanPhone,
    lidJid,
  }, client);
  if (adopted) {
    identityDiagnostic('identity_adopted', { customerIdKnown: true });
    return { row: adopted, adopted: true, candidates: [] };
  }
  identityDiagnostic('identity_adopt_skipped', { reason: 'owned_or_conflicting' });
  return null;
}

/**
 * Pick one canonical row among several verified candidates for the same person: prefer the phone-JID
 * keyed row, then the oldest. Never used to invent a match from names or digits.
 */
function pickCanonicalCandidate(candidates) {
  return [...candidates].sort((a, b) => {
    const aLid = a.whatsapp_id?.endsWith('@lid') ? 1 : 0;
    const bLid = b.whatsapp_id?.endsWith('@lid') ? 1 : 0;
    if (aLid !== bLid) return aLid - bLid;
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  })[0];
}

/**
 * Synchronous canonical pick among rows already read under the chunk's identity locks.
 */
function pickCanonicalExisting(rows, jid, cleanPhone) {
  const pool = rows.filter(
    (r) => r.contact_type !== 'group' && (r.whatsapp_id === jid || (r.lid_jid && r.lid_jid === jid) || (cleanPhone && r.phone_number === cleanPhone))
  );
  return pool.length ? pickCanonicalCandidate(pool) : null;
}

/**
 * Live/history direct-chat identity gate. Returns an existing canonical row when a verified identifier
 * (PN JID, LID, or phone) identifies a different stored key (e.g. a LID chat whose phone row already
 * exists). Returns null when the caller should upsert on remoteJid as before (no match, or the exact
 * row / freshly adopted row already keyed by this JID).
 */
async function resolveDirectCustomerForMessage(salespersonId, { remoteJid, lidJid, cleanPhone }, client = null) {
  // A PN chat also matches a LID-keyed row through the verified LID->PN mapping (late mapping safe).
  let lid = lidJid || null;
  if (!lid && remoteJid.endsWith('@s.whatsapp.net')) {
    lid = await CustomerModel.findLidJidByPhoneJid(salespersonId, remoteJid, client);
  }
  const identity = await resolveContactIdentity(salespersonId, { jid: remoteJid, lidJid: lid, cleanPhone }, client);
  if (!identity) return null;
  // Canonical row = phone-JID keyed, oldest, across every verified match (including an exact LID row,
  // which would otherwise keep a duplicate alive beside the phone row).
  const pool = [identity.row, ...(identity.candidates || [])].filter(Boolean);
  if (pool.length === 0) return null;
  const row = pickCanonicalCandidate(pool);
  if (row.whatsapp_id === remoteJid) return null; // same key: upsert updates it in place
  return row;
}

/**
 * Emit SSE for customers merged by verified-identity consolidation. Call only after commit.
 */
function emitIdentityMerges(salespersonId, merges = []) {
  for (const m of merges) {
    messageEvents.emit('customer:updated', {
      type: 'customer_updated',
      salespersonId,
      customerId: m.canonicalId,
      mergedCustomerId: m.duplicateId,
      conversationId: m.conversationId,
      mergedConversationId: m.mergedConversationId,
      data: m.canonical,
      timestamp: new Date().toISOString(),
    });
  }
}

/**
 * Late verified LID->PN mapping: attach the phone and reconcile verified duplicates. Never throws.
 */
async function reconcileVerifiedMapping(salespersonId, lid, pn) {
  try {
    await CustomerModel.storeLidMapping(salespersonId, lid, pn);
    const merges = await IdentityConsolidation.reconcileLidMapping(salespersonId, lid, pn);
    emitIdentityMerges(salespersonId, merges);
  } catch (err) {
    identityDiagnostic('identity_reconcile_failed', { code: err.code || 'unknown' });
  }
}

/**
 * Fill missing names on candidate rows that share a verified identifier, emitting SSE per changed row.
 */
async function reconcileCandidateNames(salespersonId, candidates, displayName, cleanPhone) {
  if (!displayName) return;
  for (const row of candidates) {
    try {
      const updated = await CustomerModel.fillMissingDisplayName(salespersonId, row.id, displayName, cleanPhone);
      if (updated) {
        messageEvents.emit('customer:updated', {
          type: 'customer_updated',
          salespersonId,
          customerId: updated.id,
          data: updated,
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      identityDiagnostic('name_reconcile_failed', { code: err.code || 'unknown' });
    }
  }
}

/**
 * MessageHandler: Handles WhatsApp contacts, groups, LID resolution, and message persistence.
 */
class MessageHandler {
  /**
   * Process raw Baileys 'messages.upsert' event
   * @param {Object} context
   * @param {string} context.salespersonId
   * @param {string} context.salespersonPhone
   * @param {string} context.salespersonName
   * @param {Object} [context.socket] Active WASocket instance
   * @param {Object} upsertPayload Raw Baileys upsert payload
   * @returns {Promise<Array<Object>>}
   */
  /**
   * Apply a protocol update to an already-stored message: REVOKE (delete for everyone) or MESSAGE_EDIT.
   * Scoped to the owning salesperson. Revoked content is removed (never published again); edits replace the text.
   * Every other protocol message (key exchange, history notifications) is ignored, as before.
   */
  static async _applyProtocolUpdate(context, msg) {
    const salespersonId = context.salespersonId;
    const pm = msg.message?.protocolMessage;
    const targetId = pm?.key?.id;
    if (!targetId || !salespersonId) return null;
    const T = baileys.proto.Message.ProtocolMessage.Type;
    try {
      let updated = null;
      let change = null;
      let text = null;
      if (pm.type === T.REVOKE) {
        updated = await MessageModel.applyRevoke(salespersonId, targetId);
        change = 'revoked';
      } else if (pm.type === T.MESSAGE_EDIT) {
        const edited = pm.editedMessage || {};
        text = edited.conversation || edited.extendedTextMessage?.text || null;
        if (!text || !text.trim()) return null;
        text = text.trim().substring(0, 4096);
        updated = await MessageModel.applyEdit(salespersonId, targetId, text);
        change = 'edited';
      } else {
        return null;
      }
      if (!updated) return null;
      messageEvents.emit('message:updated', {
        type: 'message_updated',
        salespersonId,
        conversationId: updated.conversation_id,
        messageId: updated.id,
        whatsappMessageId: targetId,
        change,
        messageText: change === 'edited' ? text : '[Message deleted by sender]',
        mediaRemoved: change === 'revoked',
        timestamp: new Date().toISOString(),
      });
      return updated;
    } catch (err) {
      console.warn('[MessageHandler] Protocol update notice:', err.message);
      return null;
    }
  }

  static async handleMessagesUpsert(context, upsertPayload) {
    if (!upsertPayload || !Array.isArray(upsertPayload.messages)) {
      return [];
    }

    const { salespersonName, salespersonId, socket } = context;
    const isLive = upsertPayload.type === 'notify';
    const results = [];
    const upsertStartAt = Date.now();
    const cid = context.correlationId || null;
    const endLivePriority = historySyncQueue.liveCoordinator.beginLiveOperation();

    console.log(
      `[WhatsApp Event][${opaqueId(salespersonId)}] Processing messages.upsert: ${upsertPayload.messages.length} messages (type: ${upsertPayload.type || 'append'}, isLive: ${isLive})`
    );

    try {
      for (const msg of upsertPayload.messages) {
        if (!msg || !msg.key) continue;

        // 1. Ignore broadcast status updates
        const remoteJid = msg.key.remoteJid || '';
        if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast')) {
          if (isLive) liveDiag.diag('msg_skipped', { cid, sp: salespersonId, reason: 'broadcast' });
          continue;
        }

        // 2. Protocol events: revoke and edit update the stored message; other protocol/stub events are ignored
        if (msg.message?.protocolMessage) {
          await this._applyProtocolUpdate(context, msg);
          continue;
        }
        if (msg.messageStubType) {
          if (isLive) liveDiag.diag('msg_skipped', { cid, sp: salespersonId, reason: 'protocol_or_stub' });
          continue;
        }

        // 3. History age filtering (ONLY for background sync/append, NEVER for live notify messages)
        if (!isLive) {
          const refNowMs = typeof upsertPayload.referenceNowMs === 'number' ? upsertPayload.referenceNowMs : Date.now();
          const syncWindowMs = getHistorySyncHours() * 60 * 60 * 1000;
          const msgTime = parseHistoricalTimestampMs(msg.messageTimestamp, { nowMs: refNowMs });
          if (msgTime === null || msgTime < refNowMs - syncWindowMs) {
            continue;
          }
        }

        const normalized = this.normalizeMessage(context, msg);
        if (!normalized && isLive) {
          liveDiag.diag('msg_skipped', { cid, sp: salespersonId, reason: 'normalize_rejected' });
        }
        if (normalized) {
          const dedupKey = `${salespersonId}:${normalized.messageId}`;
          let stagedId = null;
          let stageReason = null;
          const seenBefore = recentlyProcessedKeys.has(dedupKey);
          if (seenBefore && !isLive) {
            continue;
          }
          trackProcessedKey(dedupKey);
          if (isLive) {
            liveDiag.diag('msg_accepted', {
              cid,
              sp: salespersonId,
              direction: normalized.direction,
              messageType: normalized.messageType,
              dedup: seenBefore ? 'seen_reprocessed' : 'new',
            });
          }

          console.log(
            `[Message Pipeline][${opaqueId(normalized.messageId)}] Direction: ${normalized.direction.toUpperCase()} | Rep: ${opaqueId(salespersonId)} | Chat: ${opaqueId(normalized.remoteJid)} | isGroup: ${normalized.isGroup} | Type: ${normalized.messageType}`
          );

          // Immediate event bus emission for raw message observation
          messageEvents.emit('message', normalized);

          // Persist message with retry resilience against transient database hiccups
          try {
            const msgPersistStartAt = Date.now();
            // Live AND append (offline catch-up) messages are staged durably before the DB write (D-06).
            const stage = await this._stageLiveMessage(context, normalized, msg, isLive);
            stagedId = stage.id;
            stageReason = stage.reason;
            if (isLive) liveDiag.diag('spool_staged', { cid, sp: salespersonId, ok: Boolean(stagedId), reason: stageReason || undefined });
            const persisted = await this.persistMessageWithRetry(context, normalized, msg, 3, { isLive });
            if (isLive) {
              liveDiag.diag('db_persisted', { cid, sp: salespersonId, ok: Boolean(persisted), durMs: Date.now() - msgPersistStartAt });
            }
            if (persisted) {
              if (isLive) liveDiag.mark(salespersonId, 'lastPersistAt');
              if (stagedId) this._removeStagedLiveMessage(salespersonId, stagedId);
              results.push(persisted);

              // Broadcast to SSE stream only after DB commit
              if (persisted.message) {
                const ssePayload = {
                  type: 'new_message',
                  isHistorical: !isLive,
                  salespersonId,
                  customerId: persisted.customer?.id,
                  conversationId: persisted.conversation?.id,
                  messageId: persisted.message.id,
                  whatsappMessageId: persisted.message.whatsapp_message_id,
                  direction: persisted.message.direction,
                  isGroup: normalized.isGroup,
                  timestamp: persisted.message.message_timestamp,
                  data: {
                    customer: persisted.customer,
                    conversation: persisted.conversation,
                    message: liveMessagePayload(persisted),
                  },
                  // Backward-compatibility references
                  customer: persisted.customer,
                  conversation: persisted.conversation,
                  message: liveMessagePayload(persisted),
                };

                console.log(
                  `[SSE Broadcast] Emitting 'new_message' for rep: ${salespersonId} | Conv: ${persisted.conversation?.id} | MsgId: ${persisted.message.id}`
                );
                messageEvents.emit('message:persisted', ssePayload);
                if (isLive) {
                  liveDiag.diag('sse_published', { cid, sp: salespersonId, recipients: messageEvents.listenerCount('message:persisted') });
                }

                // Schedule media download AFTER commit & SSE emit with priority over historical media
                if (persisted.pendingMediaDownload && socket) {
                  this._ensureQueuesConfigured();
                  if (isLive) liveDiag.diag('media_enqueued', { cid, sp: salespersonId, priority: 'live' });
                  mediaDownloadQueue.enqueue({
                    priority: isLive ? 'live' : 'history',
                    salespersonId,
                    conversationId: persisted.conversation?.id,
                    messageId: persisted.message.id,
                    whatsappMessageId: persisted.message.whatsapp_message_id,
                    mediaId: persisted.pendingMediaDownload.mediaId,
                    rawMsg: persisted.pendingMediaDownload.rawMsg,
                    socket,
                    fileName: persisted.pendingMediaDownload.fileName,
                    mimeType: persisted.pendingMediaDownload.mimeType,
                    socketGeneration: context.socketGeneration ?? null,
                    isSocketCurrent: context.isSocketCurrent || null,
                  });
                }

                if (isLive) {
                  perfLogger.logPerf('wa.live.completed', {
                    salespersonId,
                    messageId: persisted.message.id,
                    waitMs: msgPersistStartAt - upsertStartAt,
                    persistDurationMs: Date.now() - msgPersistStartAt,
                    totalDurationMs: Date.now() - upsertStartAt,
                    ...getPoolMetrics(),
                  });
                }
              }
            }
          } catch (dbErr) {
            if (isLive) liveDiag.diag('db_persist_failed', { cid, sp: salespersonId, code: dbErr?.code || 'unknown' });
            console.error(`[MessageHandler] Database error persisting msg ${normalized.messageId}:`, dbErr.message);
            // Not persisted: release the dedup key so durable history recovery can still import it,
            // and keep retrying live messages with bounded backoff instead of dropping them.
            if (isInactiveAccountCode(dbErr?.code)) {
              // Account deactivated or deleted: dropped, and replay deletes any staged copy (no content kept).
              recentlyProcessedKeys.delete(dedupKey);
              this._reportLiveIncomplete(salespersonId, 'account_inactive');
              if (stagedId) this._kickLiveSpoolReplay();
            } else if (isPermanentFenceCode(dbErr?.code)) {
              // Superseded or revoked for this account: in-memory retry cannot succeed and must not persist the message.
              // Report the gap explicitly and release the dedup key so the current owner's history recovery can import it.
              // A staged copy stays on disk; replay quarantines it (never deleted).
              recentlyProcessedKeys.delete(dedupKey);
              this._reportLiveIncomplete(salespersonId, 'writer_fenced');
              if (stagedId) this._kickLiveSpoolReplay();
            } else if (stagedId) {
              // Staged on disk: keep the dedup key (history must not re-import it) and let replay persist it.
              this._kickLiveSpoolReplay();
            } else {
              // Not durably staged and the DB write failed: report explicitly, then retry in memory (bounded)
              this._reportLiveIncomplete(salespersonId, stageReason || 'database_unavailable');
              recentlyProcessedKeys.delete(dedupKey);
              this._scheduleLiveRetry(context, normalized, msg, 1, isLive);
            }
          }
        }
      }
    } finally {
      endLivePriority();
      if (isLive) {
        liveDiag.diag('upsert_done', { cid, sp: salespersonId, count: upsertPayload.messages.length, accepted: results.length, durMs: Date.now() - upsertStartAt });
      }
    }

    return results;
  }

  /**
   * Normalizes a raw Baileys message object into standard monitoring format
   * @param {Object} context
   * @param {Object} msg
   * @returns {Object|null}
   */
  static normalizeMessage(context, msg) {
    if (!msg.key || !msg.key.remoteJid) return null;

    const isFromMe = Boolean(msg.key.fromMe);
    const remoteJid = msg.key.remoteJid || '';
    const isGroup = remoteJid.endsWith('@g.us');
    const isLid = remoteJid.endsWith('@lid');

    // Group participant identification
    let participantJid = null;
    let participantName = null;

    let participantLidMapping = null;
    if (isGroup) {
      participantJid = msg.key.participant || null;
      // Baileys supplies the verified phone JID for a LID sender as key.participantAlt: use it as identity
      if (participantJid?.endsWith('@lid') && msg.key.participantAlt?.endsWith('@s.whatsapp.net')) {
        participantLidMapping = { lid: participantJid, pn: msg.key.participantAlt };
        participantJid = msg.key.participantAlt;
      }
      if (!isFromMe) {
        participantName = cleanParticipantName(msg.pushName);
      } else {
        participantName = context.salespersonName;
      }
    }

    // Phone number resolution
    const customerPhone = isGroup ? null : extractCleanPhone(remoteJid);

    // Parse message content across all common WhatsApp types
    const messageContent = unwrapMessageContent(msg.message);
    let messageType = 'empty';
    let textContent = '[Empty message]';

    if (messageContent) {
      if (messageContent.conversation) {
        messageType = 'text';
        textContent = messageContent.conversation;
      } else if (messageContent.extendedTextMessage?.text) {
        messageType = 'text';
        textContent = messageContent.extendedTextMessage.text;
      } else if (messageContent.imageMessage) {
        messageType = 'image';
        textContent = messageContent.imageMessage.caption || '[Image Attachment]';
      } else if (messageContent.documentMessage) {
        messageType = 'document';
        textContent = messageContent.documentMessage.fileName || messageContent.documentMessage.caption || '[Document Attachment]';
      } else if (messageContent.audioMessage) {
        messageType = 'audio';
        textContent = messageContent.audioMessage.ptt ? '[Voice Message]' : '[Audio Clip]';
      } else if (messageContent.videoMessage) {
        messageType = 'video';
        textContent = messageContent.videoMessage.caption || '[Video Attachment]';
      } else if (messageContent.stickerMessage) {
        messageType = 'sticker';
        textContent = '[Sticker]';
      } else if (messageContent.contactMessage) {
        messageType = 'contact';
        textContent = messageContent.contactMessage.displayName || '[Contact Card]';
      } else if (messageContent.locationMessage) {
        messageType = 'location';
        textContent = messageContent.locationMessage.name || '[Location Data]';
      } else if (messageContent.reactionMessage) {
        messageType = 'reaction';
        textContent = messageContent.reactionMessage.text || '[Reaction]';
      } else {
        const keys = Object.keys(messageContent);
        if (keys.length === 0) {
          messageType = 'empty';
          textContent = '[Empty message]';
        } else {
          messageType = keys[0].replace('Message', '').toLowerCase();
          textContent = `[Attachment: ${messageType}]`;
        }
      }
    }

    const timestampMs = context._isHistoricalBatch
      ? (parseHistoricalTimestampMs(msg.messageTimestamp, { nowMs: context._referenceNowMs }) ?? extractTimestampMs(msg.messageTimestamp))
      : extractTimestampMs(msg.messageTimestamp);
    const timestamp = new Date(timestampMs).toISOString();

    return {
      salespersonId: context.salespersonId,
      salespersonPhone: context.salespersonPhone,
      salespersonName: context.salespersonName,
      messageId: msg.key.id || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
      remoteJid,
      customerPhone,
      isGroup,
      isLid,
      participantJid,
      participantName,
      participantLidMapping,
      isFromMe,
      direction: isFromMe ? 'outgoing' : 'incoming',
      senderRole: isFromMe ? 'salesperson' : 'customer',
      messageType,
      text: textContent,
      timestamp,
      pushName: msg.pushName || null,
      rawKey: {
        id: msg.key.id,
        remoteJid: msg.key.remoteJid,
        fromMe: msg.key.fromMe,
        participant: msg.key.participant,
      },
    };
  }

  /**
   * Persist message with automatic retry on transient database errors
   * @param {Object} context
   * @param {Object} normalized
   * @param {Object} [rawMsg]
   * @param {number} [maxRetries=3]
   * @returns {Promise<Object|null>}
   */
  /** Durable staging of a live message BEFORE the DB write. Returns the record id, or null if not staged. */
  static async _stageLiveMessage(context, normalized, rawMsg, isLive = true) {
    try {
      const id = await getLiveSpool().stageAsync({
        salespersonId: context.salespersonId,
        accountEpoch: Number(context.accountEpoch || 1),
        pairedJid: context.pairedJid || (typeof context.getPairedJid === 'function' ? context.getPairedJid() : null) || null,
        rawMsg,
        // Records without this flag (written before it existed) replay as live
        isLive: Boolean(isLive),
      });
      return { id, reason: null };
    } catch (err) {
      const reason = err.code === 'SPOOL_FULL' ? 'spool_capacity_exceeded' : err.code === 'ENOSPC' ? 'disk_full' : 'spool_unavailable';
      perfLogger.logPerf('wa.live.spool_stage_failed', { salespersonId: context.salespersonId, code: err.code || 'unknown' });
      return { id: null, reason };
    }
  }

  static _removeStagedLiveMessage(salespersonId, id) {
    try {
      getLiveSpool().remove(salespersonId, id);
    } catch {
      // Left on disk: replay persists it idempotently (ON CONFLICT DO NOTHING), so no loss
    }
  }

  /** Explicit incomplete-capture report through sync status and SSE (never reported as synchronized). */
  static _reportLiveIncomplete(salespersonId, reason) {
    const status = 'Live message capture incomplete';
    const progress = {
      error: `Live message not safely captured (${reason})`,
      historyCoverage: 'partial',
      historySyncCompleted: false,
      lastSyncAt: new Date().toISOString(),
    };
    WhatsAppSessionModel.updateSyncStatus(salespersonId, status, progress).catch(() => {});
    messageEvents.emit('sync:progress', { type: 'sync_progress', salespersonId, status, historySyncCompleted: false, historyCoverage: 'partial', progress, timestamp: new Date().toISOString() });
  }

  static startLiveSpoolReplay() {
    if (this._spoolTimer) return;
    this._spoolTimer = setInterval(() => {
      this.replayLiveSpool().catch(() => {});
    }, 2000);
    if (typeof this._spoolTimer.unref === 'function') this._spoolTimer.unref();
  }

  static _kickLiveSpoolReplay() {
    this.startLiveSpoolReplay();
    setImmediate(() => this.replayLiveSpool().catch(() => {}));
  }

  /**
   * Replays staged live messages (fair: one due record per account per pass). Safe to run repeatedly.
   * @returns {Promise<number>} number of records committed
   */
  static async replayLiveSpool() {
    if (this._spoolReplaying) return 0;
    this._spoolReplaying = true;
    let committed = 0;
    try {
      const spool = getLiveSpool();
      if (!spool.status().available) return 0;
      // Startup only: promote or quarantine leftover .tmp files from an interrupted write (sync, so no
      // in-process stage can be mid-write while this runs)
      if (!spool.leftoversRecovered) {
        const recovered = spool.recoverLeftovers();
        if (recovered.promoted || recovered.quarantined) {
          console.log(`[MessageHandler] Live spool leftovers: promoted=${recovered.promoted} quarantined=${recovered.quarantined}`);
        }
      }
      for (const rec of spool.listDue()) {
        try {
          if (await this._replayRecord(spool, rec)) committed++;
        } catch (err) {
          console.error(`[MessageHandler] Live spool replay error for ${rec.salespersonId}:`, err.message);
        }
      }
    } catch (err) {
      console.error('[MessageHandler] Live spool replay unavailable:', err.message);
    } finally {
      this._spoolReplaying = false;
    }
    return committed;
  }

  static async _replayRecord(spool, rec) {
    const { salespersonId } = rec;
    const MAX_REPLAY_ATTEMPTS = 20;
    let sess = null;
    try {
      sess = await WhatsAppSessionModel.findBySalespersonId(salespersonId);
    } catch {
      sess = null;
    }
    if (!sess) {
      // Session row not visible (temporary): retry later, never discard
      spool.markAttempt(rec);
      return false;
    }
    const epoch = Number(sess.account_epoch || 1);
    // A record without a paired JID is only accepted when the account has no paired JID yet
    const pairedMismatch = Boolean(sess.paired_jid) && rec.pairedJid !== sess.paired_jid;
    if (Number(rec.accountEpoch || 1) < epoch || pairedMismatch) {
      spool.quarantine(salespersonId, rec._file, 'stale_account_epoch_or_paired_jid', 'rejected');
      this._reportLiveIncomplete(salespersonId, 'stale session record rejected');
      return false;
    }

    const live = durableSyncCoordinator.handlers?.resolveSessionContext?.(salespersonId) || null;
    const usableLive = live && Number(live.accountEpoch || 1) === epoch ? live : null;
    const context = {
      salespersonId,
      salespersonName: usableLive?.salespersonName || 'Salesperson',
      salespersonPhone: usableLive?.salespersonPhone || '',
      socket: usableLive?.socket || null,
      socketGeneration: usableLive?.socketGeneration ?? null,
      isSocketCurrent: usableLive?.isSocketCurrent || null,
      accountEpoch: epoch,
      pairedJid: sess.paired_jid || rec.pairedJid || null,
      historySyncMode: 'recent',
    };

    let normalized = null;
    try {
      normalized = this.normalizeMessage(context, rec.rawMsg);
    } catch {
      normalized = null;
    }
    if (!normalized) {
      spool.quarantine(salespersonId, rec._file, 'unnormalizable', 'rejected');
      this._reportLiveIncomplete(salespersonId, 'unreadable staged message');
      return false;
    }

    // Staged append (offline catch-up) records carry isLive false; older records replay as live
    const replayIsLive = rec.isLive !== false;
    let persisted = null;
    try {
      persisted = await this.persistMessage(context, normalized, rec.rawMsg, { isLive: replayIsLive });
    } catch (err) {
      if (err?.fenceReason === 'lease_held_elsewhere') {
        // Foreign owner or explicit revocation: this worker is not the owner, so it must not write. The record is
        // NOT quarantined: the message is still valid and stays for replay by the legitimate owner (same account,
        // same epoch and pairing). Replay here stops until this worker holds the lease again.
        spool.markAttempt(rec);
        this._reportLiveIncomplete(salespersonId, 'staged message awaiting owner');
        return false;
      }
      if (isInactiveAccountCode(err?.code)) {
        // Account deactivated or deleted (migration 016 fence): delete the staged copy, never quarantine it.
        spool.remove(salespersonId, rec.id);
        this._reportLiveIncomplete(salespersonId, 'account_inactive');
        return false;
      }
      if (isPermanentFenceCode(err?.code)) {
        // Stale account epoch or paired-JID mismatch: the record belongs to a superseded account state. Preserve it
        // in quarantine for inspection (never deleted) and report the gap. It is never written.
        spool.quarantine(salespersonId, rec._file, `writer_fenced_${err.fenceReason || 'unknown'}`, 'rejected');
        this._reportLiveIncomplete(salespersonId, 'staged message fenced');
        return false;
      }
      // Ownership uncertain (retryable): back off without counting toward exhaustion, so a lapsed lease
      // cannot push a valid record into quarantine. Replay resumes after renewal.
      if (err?.code === 'MESSAGE_OWNERSHIP_UNVERIFIED') {
        spool.markAttempt(rec);
        return false;
      }
      persisted = null;
    }
    if (!persisted) {
      const attempts = spool.markAttempt(rec);
      if (attempts >= MAX_REPLAY_ATTEMPTS) {
        spool.quarantine(salespersonId, rec._file, 'replay_exhausted', 'rejected');
        this._reportLiveIncomplete(salespersonId, 'replay attempts exhausted');
      }
      return false;
    }

    // Remove only after the database commit succeeded
    spool.remove(salespersonId, rec.id);
    trackProcessedKey(`${salespersonId}:${normalized.messageId}`);
    if (persisted.message) {
      messageEvents.emit('message:persisted', {
        type: 'new_message',
        isHistorical: false,
        salespersonId,
        customerId: persisted.customer?.id,
        conversationId: persisted.conversation?.id,
        messageId: persisted.message.id,
        whatsappMessageId: persisted.message.whatsapp_message_id,
        direction: persisted.message.direction,
        isGroup: normalized.isGroup,
        timestamp: persisted.message.message_timestamp,
        data: { customer: persisted.customer, conversation: persisted.conversation, message: persisted.message },
        customer: persisted.customer,
        conversation: persisted.conversation,
        message: persisted.message,
      });
      // Media: schedule now if a live socket exists; otherwise DB media jobs are recovered on reconnect
      if (persisted.pendingMediaDownload && context.socket) {
        this._ensureQueuesConfigured();
        mediaDownloadQueue.enqueue({
          priority: replayIsLive ? 'live' : 'history',
          salespersonId,
          conversationId: persisted.conversation?.id,
          messageId: persisted.message.id,
          whatsappMessageId: persisted.message.whatsapp_message_id,
          mediaId: persisted.pendingMediaDownload.mediaId,
          rawMsg: persisted.pendingMediaDownload.rawMsg,
          socket: context.socket,
          fileName: persisted.pendingMediaDownload.fileName,
          mimeType: persisted.pendingMediaDownload.mimeType,
          socketGeneration: context.socketGeneration ?? null,
          isSocketCurrent: context.isSocketCurrent || null,
        });
      }
    }
    return true;
  }

  /**
   * Bounded background retry for a live message whose DB write failed (temporary DB outage).
   * Exhaustion is surfaced as an incomplete capture; it is never reported as synchronized.
   */
  static _scheduleLiveRetry(context, normalized, rawMsg, attempt = 1, isLive = true) {
    const maxAttempts = 6;
    const { salespersonId } = context;
    if (attempt > maxAttempts) {
      console.error(`[MessageHandler][${salespersonId}] Live message ${normalized.messageId} not persisted after ${maxAttempts} retries`);
      perfLogger.logPerf('wa.live.persist_abandoned', { salespersonId, attempts: maxAttempts });
      const progress = { error: 'Live message capture incomplete (database unavailable)', historyCoverage: 'partial', historySyncCompleted: false, lastSyncAt: new Date().toISOString() };
      WhatsAppSessionModel.updateSyncStatus(salespersonId, 'Live message capture incomplete', progress).catch(() => {});
      messageEvents.emit('sync:progress', { type: 'sync_progress', salespersonId, status: 'Live message capture incomplete', historySyncCompleted: false, historyCoverage: 'partial', progress, timestamp: new Date().toISOString() });
      return;
    }
    const baseMs = this.liveRetryBaseMs || 2000;
    const timer = setTimeout(async () => {
      try {
        const persisted = await this.persistMessage(context, normalized, rawMsg, { isLive });
        if (persisted?.message) {
          // Re-record dedup so later history recovery cannot persist this message a second time
          trackProcessedKey(`${salespersonId}:${normalized.messageId}`);
          const ssePayload = {
            type: 'new_message',
            isHistorical: false,
            salespersonId,
            customerId: persisted.customer?.id,
            conversationId: persisted.conversation?.id,
            messageId: persisted.message.id,
            whatsappMessageId: persisted.message.whatsapp_message_id,
            direction: persisted.message.direction,
            isGroup: normalized.isGroup,
            timestamp: persisted.message.message_timestamp,
            data: { customer: persisted.customer, conversation: persisted.conversation, message: liveMessagePayload(persisted) },
            customer: persisted.customer,
            conversation: persisted.conversation,
            message: liveMessagePayload(persisted),
          };
          messageEvents.emit('message:persisted', ssePayload);

          // Media scheduling for a retried live message (same policy as the primary live path)
          if (persisted.pendingMediaDownload && context.socket) {
            this._ensureQueuesConfigured();
            mediaDownloadQueue.enqueue({
              priority: 'live',
              salespersonId,
              conversationId: persisted.conversation?.id,
              messageId: persisted.message.id,
              whatsappMessageId: persisted.message.whatsapp_message_id,
              mediaId: persisted.pendingMediaDownload.mediaId,
              rawMsg: persisted.pendingMediaDownload.rawMsg,
              socket: context.socket,
              fileName: persisted.pendingMediaDownload.fileName,
              mimeType: persisted.pendingMediaDownload.mimeType,
              socketGeneration: context.socketGeneration ?? null,
              isSocketCurrent: context.isSocketCurrent || null,
            });
          }
        }
      } catch {
        this._scheduleLiveRetry(context, normalized, rawMsg, attempt + 1, isLive);
      }
    }, baseMs * Math.pow(2, attempt - 1));
    if (typeof timer.unref === 'function') timer.unref();
  }

  static async persistMessageWithRetry(context, normalized, rawMsg = null, maxRetries = 3, options = {}) {
    let attempt = 0;
    while (attempt < maxRetries) {
      try {
        return await this.persistMessage(context, normalized, rawMsg, options);
      } catch (err) {
        attempt++;
        // Permanent writer fence: retrying cannot succeed, so fail immediately (the record is quarantined or kept by the caller)
        if (isPermanentFenceCode(err?.code)) throw err;
        if (attempt >= maxRetries) {
          throw err;
        }
        const delay = 150 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return null;
  }

  /**
   * Persists normalized message, customer/group, conversation, and media records into PostgreSQL
   * @param {Object} context
   * @param {Object} normalized
   * @param {Object} [rawMsg]
   * @returns {Promise<Object|null>}
   */
  /**
   * Phase 14 (C): direct text persistence in ONE database round trip (migration 011). The function decides
   * whether the identity is unambiguous. Returns {status: 'ok'|'duplicate'|'fallback'|'stale', outcome?}.
   * 'fallback' writes nothing; the caller runs the existing transactional path.
   */
  static async _persistDirectFast(p) {
    const name = CustomerModel.directNameInput(p.displayName, p.displayNameSource, p.phone, p.remoteJid);
    let result;
    try {
      result = await MessageModel.persistDirectViaFunction({
        salespersonId: p.salespersonId,
        remoteJid: p.remoteJid,
        lidJid: p.lidJid,
        phone: p.phone,
        displayName: name.name,
        displayNameSource: name.source,
        lockKeys: identityLockKeys([p.remoteJid], new Map()),
        accountEpoch: Number(p.accountEpoch || 1),
        messageId: p.messageId,
        direction: p.direction,
        messageType: p.messageType,
        messageText: p.text,
        participantJid: p.participantJid,
        participantName: p.participantName,
        messageTimestamp: p.timestamp,
        preview: p.preview,
        ownerInstanceId: WRITER_INSTANCE_ID,
        pairedJid: p.pairedJid || null,
      });
    } catch (err) {
      // Function not installed yet (migration 011 not applied): use the existing path for this process
      if (err.code === '42883') {
        MessageHandler._directFunctionAvailable = false;
        return { status: 'fallback' };
      }
      throw err;
    }
    if (result.status === 'ok' || result.status === 'duplicate') {
      return {
        status: result.status,
        outcome: {
          customer: result.customer,
          media: { mediaId: null, pendingMediaDownload: null },
          stored: { conversation: result.conversation, message: result.message },
        },
      };
    }
    // 'stale' (permanent) and 'uncertain' (retryable) are fences: nothing was written
    return { status: result.status, reason: result.reason || null };
  }

  /**
   * Legacy-path writer fence (Phase 14, checkpoint 2). Runs inside the caller's transaction and locks the session
   * row FOR SHARE, the same lock the one-round-trip function takes. Throws STALE_MESSAGE_WRITE (permanent) or
   * MESSAGE_OWNERSHIP_UNVERIFIED (retryable) before any identity or message write.
   */
  static async _assertLegacyWriterFence(client, salespersonId, context) {
    const row = await MessageModel.lockWriterSession(client, salespersonId);
    const decision = evaluateMessageWriter(row, {
      accountEpoch: Number(context.accountEpoch || 1),
      pairedJid: context.pairedJid || (typeof context.getPairedJid === 'function' ? context.getPairedJid() : null) || null,
      ownerInstanceId: WRITER_INSTANCE_ID,
    });
    if (decision) throw fenceError(decision);
  }

  static async persistMessage(context, normalized, rawMsg = null, { isLive = true } = {}) {
    const { salespersonId, socket } = context;
    const {
      remoteJid,
      customerPhone,
      isFromMe,
      messageId,
      messageType,
      text,
      timestamp,
      isGroup,
      isLid,
      participantJid,
      participantName,
    } = normalized;

    if (!salespersonId || !remoteJid) {
      return null;
    }

    // --- Customer / Group Identity Resolution ---
    let displayName = null;
    let displayNameSource = 'profile';
    let groupSubject = null;
    let contactType = isGroup ? 'group' : 'individual';
    let lidJid = isLid ? remoteJid : null;
    let resolvedPhone = customerPhone;

    const cachedSession = getSessionState(salespersonId);

    // Verified participant LID->phone from Baileys participantAlt (identity mapping only, no customer rows)
    if (normalized.participantLidMapping) {
      const { lid, pn } = normalized.participantLidMapping;
      boundedMapSet(cachedSession.lidToPn, lid, pn);
      await reconcileVerifiedMapping(salespersonId, lid, pn);
    }

    // LID to phone resolution (check in-memory cache first before DB lookup)
    if (isLid && !resolvedPhone) {
      const cachedPn = cachedSession.lidToPn.get(remoteJid);
      if (cachedPn) {
        resolvedPhone = extractCleanPhone(cachedPn);
      } else {
        context._dbOpCounter?.inc();
        const mappedPhoneJid = await CustomerModel.findPhoneJidByLid(salespersonId, remoteJid);
        if (mappedPhoneJid) {
          boundedMapSet(cachedSession.lidToPn, remoteJid, mappedPhoneJid);
          resolvedPhone = extractCleanPhone(mappedPhoneJid);
        }
      }
    }

    if (isGroup) {
      // Group Handling: check session cache / groupSubjectCache before hitting socket.groupMetadata
      const cachedChat = cachedSession.chatsByJid.get(remoteJid) || context._resolvedChats?.get(remoteJid);
      const cachedSubject = groupSubjectCache.get(remoteJid) || cachedChat?.groupSubject;
      if (cachedSubject) {
        groupSubject = cachedSubject;
        displayName = cachedSubject;
      } else if (isLive && socket && typeof socket.groupMetadata === 'function') {
        // Query Baileys groupMetadata asynchronously for live messages missing subject
        this.fetchAndStoreGroupMetadata(socket, salespersonId, remoteJid).catch(() => {});
      }
    } else {
      // Individual Handling: prefer message pushName, fallback to cached contact hint (never overwriting real DB names with JID/phone)
      const hint = cachedSession.contactsByJid.get(remoteJid) || context._resolvedContacts?.get(remoteJid);
      // Saved contact name first; the WhatsApp profile name (pushName) only as fallback
      const savedName = CustomerModel.sanitizeDisplayName(hint?.displayName, resolvedPhone, remoteJid);
      const profileName = !isFromMe ? CustomerModel.sanitizeDisplayName(normalized.pushName || rawMsg?.pushName, resolvedPhone, remoteJid) : null;
      displayName = savedName || profileName || null;
      displayNameSource = savedName ? 'contact' : 'profile';
    }

    // 1. Identity, customer, media metadata, conversation and message. Direct chats run in ONE transaction:
    // identity lock, customer resolve/create, then one atomic statement for conversation + preview + message.
    // Groups use the same atomic statement without a transaction (single autocommit statement).
    const direction = isFromMe ? 'outgoing' : 'incoming';
    const preview = text && text.trim() ? text.trim().substring(0, 150) : `[${messageType}]`;
    const databaseOnline = db.getStatus().connected;

    // Media metadata: placeholder row only. Real download is scheduled after commit, never on this path.
    const registerMediaMetadata = async (client) => {
      const messageContent = unwrapMessageContent(rawMsg?.message);
      if (!messageContent) return { mediaId: null, pendingMediaDownload: null };
      let mediaPayload = null;
      let ext = '';
      let defaultName = '';
      if (messageContent.imageMessage) {
        mediaPayload = messageContent.imageMessage;
        ext = '.jpg';
        defaultName = `image_${messageId}.jpg`;
      } else if (messageContent.documentMessage) {
        mediaPayload = messageContent.documentMessage;
        ext = path.extname(mediaPayload.fileName || '') || '.pdf';
        defaultName = mediaPayload.fileName || `document_${messageId}${ext}`;
      } else if (messageContent.audioMessage) {
        mediaPayload = messageContent.audioMessage;
        ext = mediaPayload.ptt ? '.ogg' : '.mp3';
        defaultName = `audio_${messageId}${ext}`;
      } else if (messageContent.videoMessage) {
        mediaPayload = messageContent.videoMessage;
        ext = '.mp4';
        defaultName = `video_${messageId}.mp4`;
      } else if (messageContent.stickerMessage) {
        mediaPayload = messageContent.stickerMessage;
        ext = '.webp';
        defaultName = `sticker_${messageId}.webp`;
      }
      if (!mediaPayload) return { mediaId: null, pendingMediaDownload: null };
      try {
        const mimeType = mediaPayload.mimetype || 'application/octet-stream';
        const fileSizeBytes = Number(mediaPayload.fileLength || 0);
        const fileName = mediaPayload.fileName || defaultName;
        const canDownloadRealMedia = Boolean(socket && mediaPayload.mediaKey && (mediaPayload.url || mediaPayload.directPath));
        context._dbOpCounter?.inc();
        const mediaRecord = await MediaModel.create({
          fileName,
          filePath: `pending_${messageId}${ext}`,
          mimeType,
          fileSizeBytes,
        }, client);
        if (mediaRecord) {
          return {
            mediaId: mediaRecord.id,
            fileName,
            mimeType,
            pendingMediaDownload: canDownloadRealMedia && mediaRecord.id
              ? { mediaId: mediaRecord.id, rawMsg, fileName, mimeType, isLive: Boolean(isLive) }
              : null,
          };
        }
      } catch (mediaErr) {
        console.warn('[MessageHandler] Media metadata registration notice:', mediaErr.message);
      }
      return { mediaId: null, pendingMediaDownload: null };
    };

    const persistCore = async (client) => {
      let customer = null;
      let pendingNameUpdate = null;
      // Writer fence first: nothing below (identity locks, customer, conversation, message) runs for a fenced writer
      if (client && databaseOnline) {
        await this._assertLegacyWriterFence(client, salespersonId, context);
      }
      if (!isGroup) {
        let phone = resolvedPhone;
        if (!phone && isLid) {
          phone = extractCleanPhone(await CustomerModel.findPhoneJidByLid(salespersonId, remoteJid, client));
        }
        const phoneByJid = new Map(phone && isLid ? [[remoteJid, phone]] : []);
        await CustomerModel.acquireIdentityLocks(client, salespersonId, identityLockKeys([remoteJid], phoneByJid));
        let row = await resolveDirectCustomerForMessage(salespersonId, { remoteJid, lidJid, cleanPhone: phone }, client);
        if (row) {
          if (databaseOnline) {
            // Folded into the message statement below: one round trip, same guard, same result
            pendingNameUpdate = CustomerModel.prepareDisplayNameUpdate(displayName, displayNameSource, phone);
          } else {
            row = (await CustomerModel.applyDisplayName(salespersonId, row.id, displayName, displayNameSource, phone, client)) || row;
          }
        } else {
          context._dbOpCounter?.inc();
          row = await CustomerModel.upsert({
            salespersonId,
            whatsappId: remoteJid,
            phoneNumber: phone,
            displayName,
            displayNameSource,
            contactType,
            groupSubject,
            lidJid,
          }, client);
        }
        customer = row;
      } else {
        context._dbOpCounter?.inc();
        customer = await CustomerModel.upsert({
          salespersonId,
          whatsappId: remoteJid,
          phoneNumber: resolvedPhone,
          displayName,
          contactType,
          groupSubject,
          lidJid,
        });
      }
      if (!customer) return null;

      const media = await registerMediaMetadata(client);
      const messagePayload = {
        salespersonId,
        customerId: customer.id,
        whatsappMessageId: messageId,
        direction,
        messageType,
        messageText: text,
        mediaId: media.mediaId,
        participantJid,
        // Group sender without pushName: fall back to a verified contact name (never a JID/phone)
        participantName: participantName || (isGroup ? knownParticipantName(participantJid, { hint: cachedSession.contactsByJid.get(participantJid) }) : null),
        messageTimestamp: timestamp,
        preview,
        nameUpdate: pendingNameUpdate,
      };
      let stored;
      if (databaseOnline) {
        context._dbOpCounter?.inc();
        stored = await MessageModel.insertWithConversation(client, messagePayload);
        if (stored.customerUpdated) customer = stored.customerUpdated;
      } else {
        // Offline/mock path: the original sequential calls (no SQL statement needed in mock mode)
        const conversation = await ConversationModel.findOrCreate(salespersonId, customer.id, client);
        const message = await MessageModel.create({
          conversationId: conversation.id,
          salespersonId,
          customerId: customer.id,
          whatsappMessageId: messageId,
          direction,
          messageType,
          messageText: text,
          mediaId: media.mediaId,
          participantJid,
          participantName: messagePayload.participantName,
          messageTimestamp: timestamp,
        });
        const updated = await ConversationModel.updateLastMessage(conversation.id, { lastMessageAt: timestamp, lastMessagePreview: preview });
        stored = { conversation: updated ? { ...conversation, ...updated } : conversation, message };
      }
      return { customer, media, stored };
    };

    // Phase 14 (C): one-round-trip direct text path. Anything it cannot decide safely returns 'fallback' with
    // nothing written, and the transactional path below runs unchanged.
    let fastOutcome = null;
    if (databaseOnline && !isGroup && !isLid && messageType === 'text' && MessageHandler._directFunctionAvailable !== false) {
      const fast = await MessageHandler._persistDirectFast({
        salespersonId,
        remoteJid,
        lidJid,
        phone: resolvedPhone || null,
        displayName,
        displayNameSource,
        messageId,
        direction,
        messageType,
        text,
        participantJid,
        participantName,
        timestamp,
        preview,
        accountEpoch: context.accountEpoch,
        pairedJid: context.pairedJid || (typeof context.getPairedJid === 'function' ? context.getPairedJid() : null) || null,
      });
      if (fast.status === 'stale' || fast.status === 'uncertain') {
        perfLogger.logPerf('wa.persist.writer_fenced', { acct: opaqueId(salespersonId), status: fast.status, reason: fast.reason || 'unknown' });
        throw fenceError({ status: fast.status, reason: fast.reason || 'unknown' });
      }
      if (fast.status !== 'fallback') fastOutcome = fast.outcome;
    }
    // Groups and the fallback path run inside a transaction too, so the writer fence and the writes are atomic
    // (previously groups wrote in autocommit statements with no fence in front of them).
    const runCore = (client) => persistCore(client);
    const outcome = fastOutcome || (await db.withTransaction(runCore)).result;
    if (!outcome || !outcome.customer) {
      console.error(`[MessageHandler] Failed to resolve customer record for ${opaqueId(remoteJid)}`);
      return null;
    }
    const { customer, media, stored } = outcome;
    const conversationOut = stored.conversation;
    const messageRecord = stored.message;
    const { pendingMediaDownload } = media;
    const mediaMeta = media?.mediaId ? { fileName: media.fileName ?? null, mimeType: media.mimeType ?? null } : null;
    const conversationId = conversationOut.id;

    if (pendingMediaDownload && db.getStatus().connected) {
      await MediaDownloadJobModel.upsertJobsBatch([
        {
          mediaId: pendingMediaDownload.mediaId,
          salespersonId,
          conversationId,
          messageId: messageRecord?.id || null,
          whatsappMessageId: messageId,
          accountEpoch: Number(context.accountEpoch || 1),
          pairedJid: context.pairedJid || null,
          priority: isLive ? 'live' : 'history',
          fileName: pendingMediaDownload.fileName,
          mimeType: pendingMediaDownload.mimeType,
          rawMsg: pendingMediaDownload.rawMsg,
        },
      ]).catch((err) => {
        console.warn('[MessageHandler] Durable media stage notice:', err.message);
      });
    }

    console.log(
      `[DB Persist][${opaqueId(messageId)}] Persisted message -> Conv: ${conversationId} | Customer: ${customer.id} | Dir: ${direction}`
    );

    return { customer, conversation: conversationOut, message: messageRecord, pendingMediaDownload, mediaMeta };
  }

  /**
   * Asynchronously fetches group metadata from Baileys and updates PostgreSQL & cache
   * @param {Object} socket Baileys WASocket
   * @param {string} salespersonId
   * @param {string} groupJid
   */
  static async fetchAndStoreGroupMetadata(socket, salespersonId, groupJid) {
    if (!socket || !groupJid || !groupJid.endsWith('@g.us')) return;
    try {
      const metadata = await socket.groupMetadata(groupJid);
      if (metadata && metadata.subject) {
        groupSubjectCache.set(groupJid, metadata.subject);
        const updated = await CustomerModel.updateGroupSubject(salespersonId, groupJid, metadata.subject);
        if (updated) {
          console.log(
            `[Identity Resolution][${groupJid}] Resolved group subject: "${metadata.subject}" (${metadata.participants?.length || 0} participants)`
          );
          messageEvents.emit('customer:updated', {
            type: 'customer_updated',
            salespersonId,
            customerId: updated.id,
            data: updated,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } catch (err) {
      // Group metadata query might fail if rep was removed from group or throttled; log safely
      console.warn(`[MessageHandler] Notice fetching groupMetadata for ${opaqueId(groupJid)}:`, err.message);
    }
  }

  /**
   * Ensures HistorySyncQueue and MediaDownloadQueue handlers are registered.
   */
  static _ensureQueuesConfigured() {
    if (this._queuesConfigured) return;
    this._queuesConfigured = true;

    historySyncQueue.setHandlers({
      compactPayload: (ctx, rawHistory, opts) => this._compactHistoryPayload(ctx, rawHistory, opts),
      processChunk: (ctx, compacted, opts) => this._executeCompactedHistorySync(ctx, compacted, opts),
      onOverflow: async (ctx, overflowInfo) => {
        const repId = ctx?.salespersonId;
        if (!repId) return;
        if (typeof ctx.isSocketCurrent === 'function' && !ctx.isSocketCurrent()) return;
        const state = getSessionState(repId);
        state.cumulative.overflowed = true;
        state.cumulative.droppedChunks = overflowInfo.droppedChunks ?? state.cumulative.droppedChunks ?? 0;
        state.cumulative.droppedMessages = overflowInfo.droppedMessages ?? state.cumulative.droppedMessages ?? 0;

        const partialProgress = {
          ...state.cumulative,
          overflow: true,
          historyCoverage: 'partial',
          historySyncCompleted: false,
          status: 'Synchronization partially completed',
          error: `History queue capacity limit reached (${overflowInfo.droppedMessages} recent message(s) omitted)`,
          lastSyncAt: new Date().toISOString(),
        };
        await WhatsAppSessionModel.updateSyncStatus(repId, 'Synchronization partially completed', partialProgress).catch(() => {});
        messageEvents.emit('sync:progress', {
          type: 'sync_progress',
          salespersonId: repId,
          status: 'Synchronization partially completed',
          historySyncCompleted: false,
          historyCoverage: 'partial',
          progress: partialProgress,
          timestamp: new Date().toISOString(),
        });
      },
      onFailure: async (ctx, err) => {
        const repId = ctx?.salespersonId;
        if (!repId) return;
        if (typeof ctx.isSocketCurrent === 'function' && !ctx.isSocketCurrent()) return;
        const failProgress = {
          error: err?.message || 'Background sync failure',
          historyCoverage: 'partial',
          historySyncCompleted: false,
          lastSyncAt: new Date().toISOString(),
        };
        await WhatsAppSessionModel.updateSyncStatus(repId, 'Synchronization failed', failProgress).catch(() => {});
        messageEvents.emit('sync:progress', {
          type: 'sync_progress',
          salespersonId: repId,
          status: 'Synchronization failed',
          historySyncCompleted: false,
          historyCoverage: 'partial',
          progress: failProgress,
          timestamp: new Date().toISOString(),
        });
      },
    });

    mediaDownloadQueue.setHandlers({
      downloadAndSave: async (job) => {
        if (!job.socket) {
          return { savedRecord: null, reason: 'no_active_socket', nonRetryable: true };
        }
        if (db.getStatus().connected && job.mediaId) {
          await MediaDownloadJobModel.claimJobByMediaId(
            job.mediaId,
            durableSyncCoordinator.getInstanceId(),
            config.queues?.durableJobLeaseMs ?? 60000
          ).catch(() => null);
        }
        const dlRes = await MediaService.downloadBaileysMediaDetailed(job.rawMsg, job.socket);
        const buffer = dlRes?.buffer;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          const isExpired = Boolean(dlRes?.expired || /403|404|410|gone|expired|empty media/i.test(dlRes?.error || ''));
          return {
            savedRecord: null,
            reason: dlRes?.error || 'empty_or_unavailable_buffer',
            expired: isExpired,
            nonRetryable: isExpired,
          };
        }
        const savedRecord = await MediaService.saveBufferForExistingRecord(
          job.mediaId,
          buffer,
          job.fileName,
          job.mimeType
        );
        if (!savedRecord) {
          return { savedRecord: null, reason: 'validation_or_size_rejected', nonRetryable: true };
        }
        return { savedRecord };
      },
      onReady: async (job, savedRecord) => {
        if (db.getStatus().connected && job.mediaId) {
          await MediaDownloadJobModel.markCompletedByMediaId(
            job.mediaId,
            durableSyncCoordinator.getInstanceId()
          ).catch(() => {});
        }
        messageEvents.emit('media:updated', {
          type: 'media_ready',
          salespersonId: job.salespersonId,
          conversationId: job.conversationId,
          messageId: job.messageId,
          whatsappMessageId: job.whatsappMessageId,
          mediaId: job.mediaId,
          priority: job.priority,
          data: { media: savedRecord },
          media: savedRecord,
          timestamp: new Date().toISOString(),
        });
      },
      onFailed: async (job, err) => {
        const msg = err?.message || 'Media download unavailable';
        const expired = /403|404|410|gone|expired/i.test(msg);
        if (db.getStatus().connected && job.mediaId) {
          await MediaDownloadJobModel.markFailedOrExpiredByMediaId(job.mediaId, {
            expired,
            error: msg,
          }).catch(() => {});
        }
        messageEvents.emit('media:updated', {
          type: 'media_failed',
          salespersonId: job.salespersonId,
          conversationId: job.conversationId,
          messageId: job.messageId,
          whatsappMessageId: job.whatsappMessageId,
          mediaId: job.mediaId,
          priority: job.priority,
          expired,
          error: msg,
          timestamp: new Date().toISOString(),
        });
      },
    });

    durableSyncCoordinator.setHandlers({
      compactPayload: (ctx, rawHistory, opts) => this._compactHistoryPayload(ctx, rawHistory, opts),
      executeChunk: (ctx, compacted, opts) => this._executeCompactedHistorySync(ctx, compacted, opts),
    });
  }

  /**
   * Bind current socket generation & paired JID to both background queues.
   */
  static bindSessionIdentity(salespersonId, identity = {}) {
    this._ensureQueuesConfigured();
    historySyncQueue.bindSessionIdentity(salespersonId, identity);
    if (identity.socketGeneration !== undefined && identity.socketGeneration !== null) {
      mediaDownloadQueue.bindSessionGeneration(salespersonId, identity.socketGeneration);
    }
  }

  /**
   * Cancels queued history & media tasks for a salesperson (disconnect, logout, purge, account switch).
   */
  static cancelSalespersonQueues(salespersonId, reason = 'cancelled') {
    const historyCleared = historySyncQueue.cancelSalesperson(salespersonId, reason);
    const mediaCleared = mediaDownloadQueue.cancelSalesperson(salespersonId, reason);
    return { historyCleared, mediaCleared };
  }

  /**
   * Gracefully drains active queue workers on server shutdown.
   */
  static async shutdownQueues(options = {}) {
    const [historyDrain, mediaDrain, durableDrain] = await Promise.all([
      historySyncQueue.shutdown(options),
      mediaDownloadQueue.shutdown(options),
      durableSyncCoordinator.shutdown(options),
    ]);
    return { historyDrain, mediaDrain, durableDrain };
  }

  /**
   * Snapshot queue, live priority, durable staging, and DB pool metrics (no PII/secrets).
   */
  static getQueueMetrics() {
    return {
      history: historySyncQueue.getMetrics(),
      durable: durableSyncCoordinator.getMetrics(),
      media: mediaDownloadQueue.getMetrics(),
      pool: getPoolMetrics(),
    };
  }

  /**
   * Resets per-session sync counters when starting a fresh connection / QR reset
   * @param {string} salespersonId
   */
  static resetSessionSyncState(salespersonId, options = {}) {
    if (!salespersonId) return;
    this._ensureQueuesConfigured();
    historySyncQueue.resetSession(salespersonId, options);
    if (options.clearMedia !== false) {
      mediaDownloadQueue.cancelSalesperson(salespersonId, options.reason || 'session_reset');
    }
    const state = getSessionState(salespersonId);
    state.protocolStatus = {
      initialBootstrapComplete: false,
      recentSyncComplete: false,
      recentSyncPaused: false,
    };
    state.cumulative = createEmptyCumulativeStats();
  }

  /**
   * Clears bounded session identity/sync cache on disconnect/purge
   * @param {string} salespersonId
   */
  static clearSessionIdentityCache(salespersonId) {
    if (!salespersonId) return;
    sessionStateCache.delete(salespersonId);
  }

  /**
   * Records Baileys protocol-level 'messaging-history.status' events
   * (e.g. INITIAL_BOOTSTRAP complete, RECENT complete with progress=100, or RECENT paused)
   */
  static recordProtocolHistoryStatus(salespersonId, statusEvt) {
    if (!salespersonId || !statusEvt) return;
    const state = getSessionState(salespersonId);
    if (statusEvt.syncType === HistorySyncType.INITIAL_BOOTSTRAP && statusEvt.status === 'complete') {
      state.protocolStatus.initialBootstrapComplete = true;
    } else if (statusEvt.syncType === HistorySyncType.RECENT) {
      if (statusEvt.status === 'complete') {
        state.protocolStatus.recentSyncComplete = true;
        state.protocolStatus.recentSyncPaused = false;
      } else if (statusEvt.status === 'paused') {
        state.protocolStatus.recentSyncPaused = true;
      }
    }
  }

  /**
   * Synchronously compacts & pre-filters a raw Baileys 'messaging-history.set' payload
   * BEFORE storing it inside the bounded in-memory queue. Strips >72h messages, protocols,
   * broadcasts, and unreferenced bulky fields. Executes zero DB queries.
   */
  static _compactHistoryPayload(context, historyData, options = {}) {
    const {
      chats = [],
      contacts = [],
      messages = [],
      lidPnMappings = [],
      syncType = undefined,
      progress: protocolProgress = undefined,
    } = historyData || {};

    const syncHours = getHistorySyncHours();
    const syncWindowMs = syncHours * 60 * 60 * 1000;
    const runNowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
    const cutoffTime = runNowMs - syncWindowMs;

    const eligibleEntries = [];
    let messagesOutsideWindow = 0;
    let messagesInvalidTimestamp = 0;
    let unsupportedMessagesSkipped = 0;
    let mediaOperationsAvoided = 0;

    if (Array.isArray(messages)) {
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || !m.key || !m.key.remoteJid) {
          unsupportedMessagesSkipped++;
          continue;
        }
        const remoteJid = m.key.remoteJid;
        if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast')) {
          unsupportedMessagesSkipped++;
          continue;
        }
        if (m.message?.protocolMessage || m.messageStubType) {
          unsupportedMessagesSkipped++;
          continue;
        }

        const parsedTs = parseHistoricalTimestampMs(m.messageTimestamp, { nowMs: runNowMs });
        if (parsedTs === null) {
          messagesInvalidTimestamp++;
          if (hasMediaPayload(m)) mediaOperationsAvoided++;
          continue;
        }

        if (parsedTs < cutoffTime) {
          messagesOutsideWindow++;
          if (hasMediaPayload(m)) mediaOperationsAvoided++;
          continue;
        }

        // Retain only fields required for normalization & deferred media download
        const compactMsg = {
          key: {
            id: m.key.id,
            remoteJid: m.key.remoteJid,
            fromMe: m.key.fromMe,
            participant: m.key.participant,
            participantAlt: m.key.participantAlt,
          },
          messageTimestamp: parsedTs,
          pushName: m.pushName,
          message: m.message,
        };
        eligibleEntries.push({ rawMsg: compactMsg, ts: parsedTs });
      }
    }

    // Sort newest-first so newest previews and chats appear first progressively (and partial trim keeps newest)
    eligibleEntries.sort((a, b) => b.ts - a.ts);

    const compactContacts = [];
    if (Array.isArray(contacts)) {
      for (let i = 0; i < contacts.length; i++) {
        const c = contacts[i];
        if (!c || !c.id || c.id === 'status@broadcast' || c.id.endsWith('@broadcast')) continue;
        compactContacts.push({
          id: c.id,
          name: c.name,
          verifiedName: c.verifiedName,
          notify: c.notify,
          phoneNumber: c.phoneNumber,
          lid: c.lid,
        });
      }
    }

    const compactChats = [];
    if (Array.isArray(chats)) {
      for (let i = 0; i < chats.length; i++) {
        const ch = chats[i];
        if (!ch || !ch.id || ch.id === 'status@broadcast' || ch.id.endsWith('@broadcast')) continue;
        compactChats.push({
          id: ch.id,
          name: ch.name,
          displayName: ch.displayName,
        });
      }
    }

    const compactLidPn = [];
    if (Array.isArray(lidPnMappings)) {
      for (let i = 0; i < lidPnMappings.length; i++) {
        const m = lidPnMappings[i];
        if (!m || !m.lid || !m.pn) continue;
        compactLidPn.push({ lid: m.lid, pn: m.pn });
      }
    }

    return {
      _compacted: true,
      syncType,
      progress: protocolProgress,
      runNowMs,
      cutoffTime,
      syncHours,
      contacts: compactContacts,
      chats: compactChats,
      lidPnMappings: compactLidPn,
      eligibleEntries,
      preFiltered: {
        messagesReceived: Array.isArray(messages) ? messages.length : 0,
        messagesWithinWindow: eligibleEntries.length,
        messagesOutsideWindow,
        messagesInvalidTimestamp,
        unsupportedMessagesSkipped,
        mediaOperationsAvoided,
        originalContactsCount: Array.isArray(contacts) ? contacts.length : 0,
        originalChatsCount: Array.isArray(chats) ? chats.length : 0,
      },
    };
  }

  /**
   * Enqueues Baileys 'messaging-history.set' event into the bounded, fair background scheduler.
   * Pre-compacts >72h payloads immediately and never blocks live messages or WhatsApp socket events.
   * @param {Object} context
   * @param {Object} historyData
   */
  static handleMessagingHistory(context, historyData, options = {}) {
    const { salespersonId, salespersonName } = context || {};
    if (!salespersonId) return { accepted: false, reason: 'missing_salesperson' };
    if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) {
      perfLogger.logPerf('wa.queue.stale_discarded', {
        salespersonId,
        reason: 'enqueue_stale_socket',
      });
      return { accepted: false, reason: 'stale_socket', done: Promise.resolve({ status: 'stale_discarded' }) };
    }

    this._ensureQueuesConfigured();
    const enqueueOutcome = historySyncQueue.enqueue(context, historyData, options);
    const metrics = historySyncQueue.getMetrics();
    activeHistoryQueueDepth = metrics.pendingChunks + metrics.activeWorkers;

    perfLogger.logPerf('wa.history.enqueued', {
      salespersonId,
      historySyncMode: context.historySyncMode || getHistorySyncMode(),
      syncType: historyData?.syncType ?? null,
      queueDepth: activeHistoryQueueDepth,
      pendingChunks: metrics.pendingChunks,
      pendingMessages: metrics.pendingMessages,
      accepted: enqueueOutcome.accepted,
      overflow: Boolean(enqueueOutcome.overflow),
      messagesReceived: Array.isArray(historyData?.messages) ? historyData.messages.length : 0,
    });

    console.log(
      `[WhatsApp Event][${opaqueId(salespersonId)}] ${enqueueOutcome.accepted ? 'Enqueued' : 'Shed (capacity)'} background history sync chunk (pendingChunks=${metrics.pendingChunks}, activeWorkers=${metrics.activeWorkers})`
    );

    return enqueueOutcome;
  }

  /**
   * Phase 7B Durable History Acceptance Entry Point (called by live WhatsApp provider).
   * Waits for durable PostgreSQL encrypted staging BEFORE acknowledging acceptance.
   * Never silently drops eligible work when DB is unavailable or staging capacity is full.
   */
  /**
   * Retries staging of a rejected history chunk with bounded backoff. Success clears that chunk's gap.
   * Failure after the last attempt, a stale socket, or a full retry queue leaves the gap recorded,
   * so completion is never reported for it.
   */
  /**
   * Restores unresolved gap state after a process restart. The in-memory cumulative record is empty then, so
   * the persisted historyGaps record (written when a chunk was rejected) is the only evidence of the gap.
   * An unresolved gap in the DB keeps completion from being reported.
   */
  static async _rehydrateUnresolvedGap(salespersonId, cum) {
    if (!salespersonId || (cum.historyGapChunks || 0) > 0 || !db.getStatus().connected) return;
    const row = await WhatsAppSessionModel.findBySalespersonId(salespersonId).catch(() => null);
    const persisted = row?.sync_progress?.historyGaps;
    const unrecovered = Number(persisted?.unrecoveredChunks || 0);
    if (unrecovered > 0) {
      cum.historyGapChunks = unrecovered;
      cum.rejectedUnstagedMessages = Math.max(cum.rejectedUnstagedMessages || 0, Number(persisted.unrecoveredMessages || 0));
      cum.historyGapReason = persisted.lastReason || 'persisted_gap';
      cum.historyGapAt = persisted.lastAt || null;
      cum.overflowed = true;
    }
  }

  /** Persists the gap counters in sync_progress so a restart can rehydrate them. Keeps the stored status. */
  static async _persistGapState(salespersonId, cum) {
    if (!salespersonId || !db.getStatus().connected) return;
    const row = await WhatsAppSessionModel.findBySalespersonId(salespersonId).catch(() => null);
    const progress = {
      ...(row?.sync_progress || {}),
      historyGaps: {
        unrecoveredChunks: cum.historyGapChunks || 0,
        unrecoveredMessages: cum.rejectedUnstagedMessages || 0,
        recoveredChunks: cum.recoveredGapChunks || 0,
        lastReason: cum.historyGapReason || null,
        lastAt: cum.historyGapAt || null,
        backlogVerified: null,
      },
    };
    await WhatsAppSessionModel.updateSyncStatus(salespersonId, row?.sync_status || 'Synchronization partially completed', progress).catch(() => {});
  }

  static _scheduleGapChunkRetry(context, compacted, options, eligibleCount, attempt = 1) {
    const salespersonId = context?.salespersonId;
    if (!salespersonId) return;
    const state = getSessionState(salespersonId);
    if (attempt === 1) {
      if ((state.gapRetryPending || 0) >= GAP_RETRY_MAX_PENDING) {
        state.cumulative.historyGapReason = 'retry_queue_full';
        return;
      }
      state.gapRetryPending = (state.gapRetryPending || 0) + 1;
    }
    const finish = () => {
      state.gapRetryPending = Math.max(0, (state.gapRetryPending || 1) - 1);
    };
    const delayMs = GAP_RETRY_BASE_MS * 2 ** (attempt - 1);
    const timer = setTimeout(async () => {
      try {
        if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) {
          state.cumulative.historyGapReason = 'retry_abandoned_stale_socket';
          return finish();
        }
        const stageRes = await durableSyncCoordinator.stageHistoryChunk(context, compacted, options);
        if (stageRes.accepted) {
          const cum = state.cumulative;
          cum.rejectedUnstagedMessages = Math.max(0, (cum.rejectedUnstagedMessages || 0) - eligibleCount);
          cum.historyGapChunks = Math.max(0, (cum.historyGapChunks || 0) - 1);
          cum.recoveredGapChunks = (cum.recoveredGapChunks || 0) + 1;
          cum.durableStagedMessages = (cum.durableStagedMessages || 0) + (stageRes.duplicate ? 0 : eligibleCount);
          await this._persistGapState(salespersonId, cum);
          return finish();
        }
        if (attempt < GAP_RETRY_MAX_ATTEMPTS) {
          state.cumulative.historyGapReason = stageRes.reason || 'unknown';
          return this._scheduleGapChunkRetry(context, compacted, options, eligibleCount, attempt + 1);
        }
        state.cumulative.historyGapReason = `retry_exhausted:${stageRes.reason || 'unknown'}`;
        finish();
      } catch (err) {
        state.cumulative.historyGapReason = `retry_error:${err?.code || 'unknown'}`;
        finish();
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  static async acceptDurableHistoryChunk(context, historyData, options = {}) {
    const { salespersonId, salespersonName } = context || {};
    if (!salespersonId) {
      return { accepted: false, durable: false, reason: 'missing_salesperson' };
    }
    if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) {
      perfLogger.logPerf('wa.queue.stale_discarded', {
        salespersonId,
        reason: 'enqueue_stale_socket',
      });
      return { accepted: false, durable: false, reason: 'stale_socket' };
    }

    this._ensureQueuesConfigured();
    const compacted = this._compactHistoryPayload(context, historyData, options);
    const eligibleCount = compacted.eligibleEntries?.length || 0;
    const receivedCount = compacted.preFiltered?.messagesReceived || 0;
    const sessionState = getSessionState(salespersonId);

    // Non-production offline fallback (when DB not connected and real DB not enforced)
    const dbConnected = db.getStatus().connected;
    const requireRealDb = process.env.DB_REQUIRE_REAL === 'true' || config.env === 'production';
    if (!dbConnected && !requireRealDb) {
      const memRes = this.handleMessagingHistory(context, compacted, options);
      return { ...memRes, durable: false, reason: memRes.accepted ? 'in_memory_fallback' : memRes.reason };
    }

    // If zero eligible messages AND zero metadata/status change, still allow status completion evaluation cleanly
    if (
      eligibleCount === 0 &&
      (compacted.contacts?.length || 0) === 0 &&
      (compacted.chats?.length || 0) === 0 &&
      (compacted.lidPnMappings?.length || 0) === 0
    ) {
      const doneRes = await this._executeCompactedHistorySync(context, compacted, options);
      return { accepted: true, durable: true, eligibleCount: 0, syncProgress: doneRes };
    }

    const stageRes = await durableSyncCoordinator.stageHistoryChunk(context, compacted, options);
    if (!stageRes.accepted) {
      sessionState.cumulative.messagesReceived += receivedCount;
      sessionState.cumulative.messagesWithinWindow += eligibleCount;
      sessionState.cumulative.rejectedUnstagedMessages =
        (sessionState.cumulative.rejectedUnstagedMessages || 0) + eligibleCount;
      sessionState.cumulative.overflowed = Boolean(stageRes.overflow);
      sessionState.cumulative.historyGapChunks = (sessionState.cumulative.historyGapChunks || 0) + 1;
      sessionState.cumulative.historyGapReason = stageRes.reason || 'unknown';
      sessionState.cumulative.historyGapAt = new Date().toISOString();
      this._scheduleGapChunkRetry(context, compacted, options, eligibleCount);

      const errStatus = (stageRes.reason === 'durable_capacity_exceeded' || stageRes.reason === 'account_capacity_exceeded')
        ? 'Synchronization partially completed'
        : 'Synchronization stalled (DB unavailable)';
      const gapProgress = {
        ...sessionState.cumulative,
        overflow: Boolean(stageRes.overflow),
        historyCoverage: 'partial',
        historySyncCompleted: false,
        rejectedUnstagedMessages: sessionState.cumulative.rejectedUnstagedMessages,
        historyGaps: {
          unrecoveredChunks: sessionState.cumulative.historyGapChunks || 0,
          unrecoveredMessages: sessionState.cumulative.rejectedUnstagedMessages || 0,
          recoveredChunks: sessionState.cumulative.recoveredGapChunks || 0,
          lastReason: sessionState.cumulative.historyGapReason || null,
          lastAt: sessionState.cumulative.historyGapAt || null,
          backlogVerified: null,
        },
        error: `Could not durably stage ${eligibleCount} recent message(s): ${stageRes.reason}`,
        lastSyncAt: new Date().toISOString(),
      };
      if (db.getStatus().connected) {
        await WhatsAppSessionModel.updateSyncStatus(salespersonId, errStatus, gapProgress).catch(() => {});
      }
      messageEvents.emit('sync:progress', {
        type: 'sync_progress',
        salespersonId,
        status: errStatus,
        historySyncCompleted: false,
        historyCoverage: 'partial',
        progress: gapProgress,
        timestamp: new Date().toISOString(),
      });
      return stageRes;
    }

    sessionState.cumulative.durableStagedMessages =
      (sessionState.cumulative.durableStagedMessages || 0) + (stageRes.duplicate ? 0 : eligibleCount);

    console.log(
      `[WhatsApp Event][${opaqueId(salespersonId)}] Durably staged chunk job=${stageRes.jobId} (eligible=${eligibleCount}, dup=${Boolean(stageRes.duplicate)})`
    );

    return {
      accepted: true,
      durable: true,
      duplicate: Boolean(stageRes.duplicate),
      jobId: stageRes.jobId,
      eligibleCount,
      storagePressurePct: stageRes.storagePressurePct,
      highWaterActive: Boolean(stageRes.highWaterActive),
    };
  }

  /**
   * Recover pending durable media download jobs once a salesperson socket connects.
   */
  /** Cancels any pending media recovery retry for an account (disconnect, replacement). */
  static mediaRecoveryBaseMs = 2000;

  static cancelMediaRecovery(salespersonId) {
    const entry = mediaRecoveryRetries.get(salespersonId);
    if (entry) {
      clearTimeout(entry.timer);
      mediaRecoveryRetries.delete(salespersonId);
    }
  }

  /**
   * Bounded retry while the same socket stays current. One timer per account; a new schedule replaces the old.
   * @returns {boolean} true when a retry was scheduled
   */
  static _scheduleMediaRecoveryRetry(context, attempt) {
    const id = context.salespersonId;
    this.cancelMediaRecovery(id);
    if (attempt >= MEDIA_RECOVERY_MAX_ATTEMPTS) {
      console.warn(`[MediaRecovery] Giving up for ${id} after ${attempt} attempts; pending jobs stay in DB for the next connection`);
      return false;
    }
    const delayMs = Math.min(60000, this.mediaRecoveryBaseMs * Math.pow(2, attempt));
    const timer = setTimeout(() => {
      const entry = mediaRecoveryRetries.get(id);
      if (!entry || entry.timer !== timer) return;
      mediaRecoveryRetries.delete(id);
      // Stale session (replaced or disconnected): never recover on its behalf
      if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) return;
      this.recoverPendingMediaForSession(context, attempt + 1).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    mediaRecoveryRetries.set(id, { timer, attempt });
    return true;
  }

  static async recoverPendingMediaForSession(context, attempt = 0) {
    const salespersonId = context?.salespersonId;
    if (!salespersonId || !context?.socket) return { recovered: 0 };
    if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) return { recovered: 0, stale: true };
    // Duplicate prevention: one recovery pass per account at a time
    if (mediaRecoveryInFlight.has(salespersonId)) return { recovered: 0, deduplicated: true };
    // A newer recovery supersedes any retry still waiting for this account
    this.cancelMediaRecovery(salespersonId);
    if (!db.getStatus().connected) {
      return { recovered: 0, retryScheduled: this._scheduleMediaRecoveryRetry(context, attempt) };
    }

    mediaRecoveryInFlight.add(salespersonId);
    try {
      this._ensureQueuesConfigured();
      // Failed (non-expired) jobs are re-queued on each recovery pass; uploads are idempotent per media id
      await MediaDownloadJobModel.requeueFailedForSalesperson(salespersonId, { limit: 250 }).catch(() => 0);
      let dbError = false;
      const pendingRows = await MediaDownloadJobModel.listRecoverableForSalesperson(salespersonId, {
        accountEpoch: context.accountEpoch ? Number(context.accountEpoch) : null,
        limit: 250,
      }).catch(() => {
        dbError = true;
        return [];
      });
      if (dbError) {
        return { recovered: 0, retryScheduled: this._scheduleMediaRecoveryRetry(context, attempt) };
      }
      return await this._enqueueRecoverableMedia(context, pendingRows);
    } finally {
      mediaRecoveryInFlight.delete(salespersonId);
    }
  }

  static async _enqueueRecoverableMedia(context, pendingRows) {
    const salespersonId = context.salespersonId;
    let recovered = 0;
    for (const row of pendingRows) {
      if (typeof context.isSocketCurrent === 'function' && !context.isSocketCurrent()) break;
      if (!row.encrypted_download_meta) {
        await MediaDownloadJobModel.markFailedOrExpiredByMediaId(row.media_id, {
          expired: true,
          error: 'Missing encrypted download metadata on restart',
        }).catch(() => {});
        continue;
      }
      try {
        const rawMsg = MediaDownloadJobModel.decryptDownloadMeta(row.encrypted_download_meta);
        const enq = mediaDownloadQueue.enqueue({
          priority: row.priority === 'live' ? 'live' : 'history',
          salespersonId,
          conversationId: row.conversation_id || null,
          messageId: row.message_id || null,
          whatsappMessageId: row.whatsapp_message_id || null,
          mediaId: row.media_id,
          rawMsg,
          socket: context.socket,
          fileName: row.file_name,
          mimeType: row.mime_type,
          socketGeneration: context.socketGeneration ?? null,
          isSocketCurrent: context.isSocketCurrent || null,
        });
        if (enq.accepted) {
          recovered++;
          durableSyncCoordinator.metrics.mediaJobsRecovered++;
        }
      } catch (decErr) {
        await MediaDownloadJobModel.markFailedOrExpiredByMediaId(row.media_id, {
          expired: true,
          error: `Media metadata decrypt error: ${decErr.message}`,
        }).catch(() => {});
      }
    }
    return { recovered };
  }

  /**
   * Direct / compatibility entry point for historical sync processing.
   * Compacts raw payload first, then runs the bounded batch pipeline.
   */
  /**
   * First-connection customer limit (WA_INITIAL_CUSTOMER_LIMIT). Runs BEFORE normalization/DB writes, so
   * excluded messages never create customers, rows, or media downloads.
   * - Decided once per salesperson and persisted (whatsapp_sessions.initial_customer_selection).
   * - Only individual chats (groups/broadcasts excluded) are candidates; top N by most recent message.
   * - A salesperson that already has individual customers is never limited (existing data preserved).
   * - Once the initial history run completes, status becomes 'completed' and reconnects are never limited.
   */
  /**
   * True while the first-connection import is in progress. Contact/chat metadata may then update
   * existing customers but must never create new customer rows.
   */
  /**
   * An import selection is open while pending, or after a timeout (late history must still obey the cap).
   * A timed-out import no longer locks contact/chat imports.
   */
  static async markInitialSelectionTimedOut(salespersonId) {
    const sel = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId).catch(() => null);
    if (sel?.status === 'pending') {
      await WhatsAppSessionModel.replaceInitialCustomerSelection(salespersonId, sel, { ...sel, status: 'timed_out', decidedAt: new Date().toISOString() }).catch(() => null);
    }
  }

  /**
   * Decides the first-connection import selection BEFORE the socket starts. Without this, a live customer created
   * before the first history chunk looked like an existing account and disabled the initial customer cap.
   * Existing salespersons (individual customers present before this connect) are marked skipped_existing_customers.
   * Idempotent: an existing selection is returned unchanged. Non-fatal for callers: a missing session row is
   * decided later by the history path (existing retry behaviour).
   */
  static async ensureInitialSelectionDecided(salespersonId) {
    if (getInitialCustomerLimit() <= 0 || !salespersonId) return null;
    const existing = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId);
    if (existing) return existing;
    const hadCustomers = await CustomerModel.hasIndividualCustomers(salespersonId);
    const now = new Date().toISOString();
    const candidate = hadCustomers
      ? { status: 'skipped_existing_customers', decidedAt: now }
      : { status: 'pending', limit: getInitialCustomerLimit(), selectedJids: [], decidedAt: now };
    return WhatsAppSessionModel.claimInitialCustomerSelection(salespersonId, candidate);
  }

  static async _initialImportPending(salespersonId) {
    if (getInitialCustomerLimit() <= 0 || !salespersonId) return false;
    const selection = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId);
    // A pending import that never reached 'completed' (partial history, or an already-paired account after a restart)
    // releases the contact/chat gate once the lock window has passed. This is evaluated on every read, so it needs no
    // timer and survives restarts. The history cap keeps applying to any late history (see _applyInitialCustomerLimit).
    if (selection) return selection.status === 'pending' && !initialImportLockExpired(selection);
    // No selection row: the decision is made before the socket starts (ensureInitialSelectionDecided). Without a
    // stored decision time the gate must not stay closed indefinitely, so it is not applied here.
    return false;
  }

  /**
   * Applies a saved contact name to a customer that already exists, without waiting for a message from them.
   * Matches by WhatsApp id or LID first, then by phone number. Never creates a row and never invents a name.
   * @returns {Promise<Object|null>} the updated customer, or null
   */
  static async applyContactNameToExisting(salespersonId, { jid, lidJid = null, cleanPhone = null, displayName }) {
    if (!salespersonId || !displayName) return null;
    let updated = null;
    let row = await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, jid).catch(() => null);
    if (!row && lidJid) row = await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, lidJid).catch(() => null);
    if (row) {
      updated = await CustomerModel.applyDisplayName(salespersonId, row.id, displayName, 'contact', cleanPhone).catch(() => null);
    } else if (cleanPhone) {
      updated = await CustomerModel.updateDisplayNameByPhone(salespersonId, cleanPhone, displayName).catch(() => null);
    }
    if (updated) {
      messageEvents.emit('customer:updated', {
        type: 'customer_updated',
        salespersonId,
        customerId: updated.id,
        data: updated,
        timestamp: new Date().toISOString(),
      });
    }
    return updated;
  }

  /**
   * Import gate state. While the first-connection import is pending, only selectedJids may create customer rows.
   * Reads the selection once per handler call (not per chat/contact).
   */
  /**
   * Keep saved contact names from contact events in the session hint cache (read by the live message path).
   * Never stores a missing name or one that is only a phone number / JID.
   * @returns {number} entries stored
   */
  static rememberContactHints(salespersonId, contacts = []) {
    if (!salespersonId || !Array.isArray(contacts)) return 0;
    const sessionState = getSessionState(salespersonId);
    let stored = 0;
    for (const c of contacts) {
      if (!c || typeof c.id !== 'string' || c.id === 'status@broadcast' || c.id.endsWith('@broadcast')) continue;
      const jid = c.id;
      const isGroup = jid.endsWith('@g.us');
      const isLid = jid.endsWith('@lid');
      let cleanPhone = null;
      if (!isGroup) {
        if (c.phoneNumber) cleanPhone = extractCleanPhone(c.phoneNumber);
        else if (!isLid) cleanPhone = extractCleanPhone(jid);
      }
      const rawName = c.name || c.verifiedName || c.notify || null;
      const displayName = CustomerModel.sanitizeDisplayName(rawName, cleanPhone, jid);
      if (!displayName) continue;
      const existing = sessionState.contactsByJid.get(jid);
      const entry = {
        jid,
        isGroup,
        isLid,
        cleanPhone: cleanPhone || existing?.cleanPhone || null,
        lidJid: isLid ? jid : (c.lid || existing?.lidJid || null),
        pnJid: c.phoneNumber || (!isLid && !isGroup ? jid : existing?.pnJid || null),
        displayName,
      };
      boundedMapSet(sessionState.contactsByJid, jid, entry);
      if (entry.lidJid && entry.lidJid !== jid) boundedMapSet(sessionState.contactsByJid, entry.lidJid, entry);
      stored++;
    }
    return stored;
  }

  static async _initialImportState(salespersonId) {
    const locked = await this._initialImportPending(salespersonId);
    if (!locked) return { locked: false, selected: new Set() };
    const sel = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId).catch(() => null);
    return { locked: true, selected: new Set(sel?.selectedJids || []) };
  }

  static async _applyInitialCustomerLimit(salespersonId, entries, sessionState) {
    const limit = getInitialCustomerLimit();
    if (limit <= 0 || !salespersonId) return entries;

    let selection = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId);
    if (selection && !isOpenSelection(selection)) return entries;

    if (!selection) {
      // Compare-and-set claim: concurrent chunks cannot persist different selections; the first writer wins
      const existing = await CustomerModel.hasIndividualCustomers(salespersonId);
      const candidate = existing
        ? { status: 'skipped_existing_customers', decidedAt: new Date().toISOString() }
        : { status: 'pending', limit, selectedJids: [], decidedAt: new Date().toISOString() };
      selection = await WhatsAppSessionModel.claimInitialCustomerSelection(salespersonId, candidate);
      if (!selection) {
        // Session row not available yet: fail the chunk so the durable job is retried (bounded by max_attempts).
        // Never return [] here: that silently discards eligible history and lets the job complete.
        identityDiagnostic('initial_customer_selection', { status: 'session_row_missing_retry' });
        const err = new Error('whatsapp_sessions row unavailable for initial customer selection; retry required');
        err.code = 'INITIAL_SELECTION_SESSION_ROW_MISSING';
        throw err;
      }
    }
    if (!isOpenSelection(selection)) return entries;

    // Grow the selection with distinct individuals from THIS chunk until the limit is reached.
    // Streaming only: no history is buffered. Each step is a compare-and-set on the stored value.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = selection.selectedJids || [];
      const room = limit - current.length;
      if (room <= 0) break;
      const have = new Set(current);
      const added = rankIndividualsByRecency(entries).filter((j) => !have.has(j)).slice(0, room);
      if (added.length === 0) break;
      const next = { ...selection, selectedJids: [...current, ...added], updatedAt: new Date().toISOString() };
      const stored = await WhatsAppSessionModel.replaceInitialCustomerSelection(salespersonId, selection, next);
      if (stored) {
        selection = stored;
        identityDiagnostic('initial_customer_selection', { status: 'pending', limit, selected: stored.selectedJids.length });
        break;
      }
      // Another writer changed it first: re-read and retry against the current value
      selection = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId);
      if (!selection || !isOpenSelection(selection)) break;
    }
    perfLogger.logPerf('wa.history.initial_selection', {
      acct: opaqueAccountId(salespersonId),
      status: selection?.status ?? null,
      limit,
      selected: selection?.selectedJids?.length ?? 0,
    });
    if (!selection || !isOpenSelection(selection)) return selection ? entries : [];

    const selected = new Set(selection.selectedJids || []);
    const isSelected = (jid) =>
      selected.has(jid) || selected.has(sessionState.lidToPn.get(jid)) || selected.has(sessionState.pnToLid.get(jid));

    const kept = entries.filter((e) => isSelected(e.rawMsg?.key?.remoteJid));
    identityDiagnostic('initial_customer_filter', { entriesIn: entries.length, entriesKept: kept.length });
    return kept;
  }

  /**
   * Fill MISSING display names for existing individual customers from history/contact metadata.
   * Never creates rows, never replaces a valid name, never invents a name (sanitizer rejects JIDs/phones).
   */
  static async _fillNamesFromHistoryContacts(salespersonId, contactsByJid, sessionState) {
    if (!db.getStatus().connected) return;
    if (!sessionState.nameReconciledKeys) sessionState.nameReconciledKeys = new Set();

    const candidates = [];
    let withoutName = 0;
    for (const c of contactsByJid.values()) {
      if (c.isGroup) continue;
      if (!c.displayName) {
        withoutName++;
        continue;
      }
      const key = `${c.jid}|${c.displayName}`;
      if (sessionState.nameReconciledKeys.has(key)) continue;
      candidates.push({ key, jid: c.jid, lidJid: c.lidJid, cleanPhone: c.cleanPhone, displayName: c.displayName });
    }
    if (candidates.length === 0) return;

    const identities = await CustomerModel.findByIdentitiesBatch(salespersonId, {
      whatsappIds: candidates.map((c) => c.jid),
      lidJids: candidates.map((c) => c.lidJid).filter(Boolean),
      phoneNumbers: candidates.map((c) => c.cleanPhone).filter(Boolean),
    });

    const updates = new Map();
    let unmatched = 0;
    for (const c of candidates) {
      const row =
        identities.byWhatsappId.get(c.jid) ||
        (c.lidJid ? identities.byLidJid.get(c.lidJid) : null) ||
        (c.cleanPhone ? identities.byPhone.get(c.cleanPhone) : null);
      if (!row || row.contact_type === 'group') {
        unmatched++;
        continue;
      }
      if (!updates.has(row.id)) {
        updates.set(row.id, { customerId: row.id, displayName: c.displayName, displayNameSource: 'contact', phoneNumber: c.cleanPhone || row.phone_number });
      }
      boundedSetAdd(sessionState.nameReconciledKeys, c.key);
    }

    const filled = updates.size > 0 ? await CustomerModel.fillMissingDisplayNamesBatch(salespersonId, [...updates.values()]) : [];
    for (const row of filled) {
      messageEvents.emit('customer:updated', {
        type: 'customer_updated',
        salespersonId,
        customerId: row.id,
        data: row,
        timestamp: new Date().toISOString(),
      });
    }

    identityDiagnostic('history_contact_names', {
      contactsWithName: candidates.length,
      contactsWithoutName: withoutName,
      unmatchedContacts: unmatched,
      customersFilled: filled.length,
    });
  }

  static async processBackgroundHistorySync(context, historyData, options = {}) {
    const compacted = historyData?._compacted
      ? historyData
      : this._compactHistoryPayload(context, historyData, options);
    return this._executeCompactedHistorySync(context, compacted, options);
  }

  /**
   * Executes a pre-compacted 72h historical chunk using Phase 4 bulk SQL transactions,
   * with generation checks before every batch, live-priority yields between batches,
   * and bounded MediaDownloadQueue delegation for any downloadable media attachments.
   */
  static async _executeCompactedHistorySync(context, compacted, options = {}) {
    const syncStartAt = Date.now();
    const { salespersonId, salespersonName, socket } = context;
    const {
      chats = [],
      contacts = [],
      lidPnMappings = [],
      eligibleEntries = [],
      syncType = undefined,
      progress: protocolProgress = undefined,
      preFiltered = {},
      overflowTrimmedMessages = 0,
    } = compacted || {};

    if (typeof options.checkAborted === 'function' && options.checkAborted()) {
      return { aborted: true, reason: 'stale_before_start' };
    }

    const syncHours = compacted.syncHours || getHistorySyncHours();
    const syncDays = Math.max(1, Math.round(syncHours / 24));
    const syncMode = context.historySyncMode || getHistorySyncMode();
    const runNowMs = compacted.runNowMs || (typeof options.nowMs === 'number' ? options.nowMs : Date.now());
    const syncWindowMs = syncHours * 60 * 60 * 1000;
    const cutoffTime = compacted.cutoffTime || (runNowMs - syncWindowMs);
    const startDate = new Date(cutoffTime).toISOString();
    const endDate = new Date(runNowMs).toISOString();

    const messagesReceived = preFiltered.messagesReceived ?? eligibleEntries.length;
    const messagesOutsideWindow = preFiltered.messagesOutsideWindow ?? 0;
    const messagesInvalidTimestamp = preFiltered.messagesInvalidTimestamp ?? 0;
    const unsupportedMessagesSkipped = preFiltered.unsupportedMessagesSkipped ?? 0;
    const mediaOperationsAvoided = preFiltered.mediaOperationsAvoided ?? 0;

    const sessionState = getSessionState(salespersonId);
    const dbOpCounter = {
      count: 0,
      inc(n = 1) {
        this.count += n;
      },
    };

    const cum = sessionState.cumulative;
    await this._rehydrateUnresolvedGap(salespersonId, cum);
    const batchStartIso = new Date().toISOString();
    cum.startDate = cum.startDate ? (cum.startDate < startDate ? cum.startDate : startDate) : startDate;
    cum.endDate = cum.endDate ? (cum.endDate > endDate ? cum.endDate : endDate) : endDate;
    cum.lastSyncAt = batchStartIso;
    if (options.sessionOverflowed || overflowTrimmedMessages > 0) {
      cum.overflowed = true;
    }

    // 1. Index payload LID mappings, contacts, and chats purely in-memory (0 DB ops)
    const localLidToPn = new Map();
    const localPnToLid = new Map();
    if (Array.isArray(lidPnMappings)) {
      for (const m of lidPnMappings) {
        if (!m || !m.lid || !m.pn) continue;
        localLidToPn.set(m.lid, m.pn);
        localPnToLid.set(m.pn, m.lid);
        boundedMapSet(sessionState.lidToPn, m.lid, m.pn);
        boundedMapSet(sessionState.pnToLid, m.pn, m.lid);
      }
    }

    const contactsByJid = new Map();
    const contactsByPhone = new Map();
    const contactsByLid = new Map();
    if (Array.isArray(contacts)) {
      for (const c of contacts) {
        if (!c || !c.id || c.id === 'status@broadcast' || c.id.endsWith('@broadcast')) continue;
        const jid = c.id;
        const isGroup = jid.endsWith('@g.us');
        const isLid = jid.endsWith('@lid');

        let cleanPhone = null;
        if (!isGroup) {
          if (c.phoneNumber) cleanPhone = extractCleanPhone(c.phoneNumber);
          else if (!isLid) cleanPhone = extractCleanPhone(jid);
        }

        if (c.lid && (c.phoneNumber || (!isLid && jid))) {
          const pnJid = c.phoneNumber || jid;
          localLidToPn.set(c.lid, pnJid);
          localPnToLid.set(pnJid, c.lid);
          boundedMapSet(sessionState.lidToPn, c.lid, pnJid);
          boundedMapSet(sessionState.pnToLid, pnJid, c.lid);
        }

        const rawName = c.name || c.verifiedName || c.notify || null;
        const displayName = CustomerModel.sanitizeDisplayName(rawName, cleanPhone, jid);
        const existingCached = sessionState.contactsByJid.get(jid);
        const mergedDisplayName = displayName || existingCached?.displayName || null;

        const normalizedContact = {
          jid,
          isGroup,
          isLid,
          cleanPhone: cleanPhone || existingCached?.cleanPhone || null,
          lidJid: isLid ? jid : (c.lid || existingCached?.lidJid || null),
          pnJid: c.phoneNumber || (!isLid && !isGroup ? jid : existingCached?.pnJid || null),
          displayName: mergedDisplayName,
        };

        contactsByJid.set(jid, normalizedContact);
        if (normalizedContact.cleanPhone) contactsByPhone.set(normalizedContact.cleanPhone, normalizedContact);
        if (normalizedContact.lidJid) contactsByLid.set(normalizedContact.lidJid, normalizedContact);
        boundedMapSet(sessionState.contactsByJid, jid, normalizedContact);
        if (normalizedContact.lidJid && normalizedContact.lidJid !== jid) {
          boundedMapSet(sessionState.contactsByJid, normalizedContact.lidJid, normalizedContact);
        }
      }
    }

    const chatsByJid = new Map();
    if (Array.isArray(chats)) {
      for (const chat of chats) {
        if (!chat || !chat.id || chat.id === 'status@broadcast' || chat.id.endsWith('@broadcast')) continue;
        const jid = chat.id;
        const isGroup = jid.endsWith('@g.us');
        const isLid = jid.endsWith('@lid');
        const cleanPhone = isGroup ? null : extractCleanPhone(jid);
        const existingCached = sessionState.chatsByJid.get(jid);

        let groupSubject = null;
        let displayName = null;
        if (isGroup) {
          groupSubject = CustomerModel.sanitizeDisplayName(chat.name || chat.displayName || null, null, jid) || existingCached?.groupSubject || null;
          if (groupSubject) {
            groupSubjectCache.set(jid, groupSubject);
            displayName = groupSubject;
          }
        } else {
          displayName = CustomerModel.sanitizeDisplayName(chat.displayName || chat.name || null, cleanPhone, jid) || existingCached?.displayName || null;
        }

        const normalizedChat = { jid, isGroup, isLid, cleanPhone, groupSubject, displayName };
        chatsByJid.set(jid, normalizedChat);
        boundedMapSet(sessionState.chatsByJid, jid, normalizedChat);
      }
    }

    const recentMessages = eligibleEntries.map((e) => e.rawMsg);

    // 3. Emit initial progress notice
    cum.messagesReceived += messagesReceived;
    cum.messagesWithinWindow += recentMessages.length;
    cum.messagesOutsideWindow += messagesOutsideWindow;
    cum.messagesInvalidTimestamp += messagesInvalidTimestamp;
    cum.unsupportedMessagesSkipped += unsupportedMessagesSkipped;
    cum.mediaOperationsAvoided += mediaOperationsAvoided;

    const initialProgress = {
      ...cum,
      totalMessagesInWindow: cum.messagesWithinWindow,
      syncDays,
      syncHours,
      historySyncMode: syncMode,
      lastBatch: {
        syncType: syncType ?? null,
        messagesReceived,
        messagesEligible: recentMessages.length,
        messagesOutsideWindow,
        messagesInvalidTimestamp,
        unsupportedMessagesSkipped,
      },
      error: null,
      status: 'Loading recent conversations',
    };

    dbOpCounter.inc();
    await WhatsAppSessionModel.updateSyncStatus(salespersonId, 'Loading recent conversations', initialProgress);
    messageEvents.emit('sync:progress', {
      type: 'sync_progress',
      salespersonId,
      status: 'Loading recent conversations',
      historySyncCompleted: false,
      progress: initialProgress,
      timestamp: new Date().toISOString(),
    });

    // 4. Identify unique customers/identities touched ONLY by eligible messages
    const requiredJids = new Set();
    const requiredPhones = new Set();

    for (const m of recentMessages) {
      const rJid = m.key.remoteJid;
      requiredJids.add(rJid);
      boundedSetAdd(sessionState.eligibleJids, rJid);

      const cleanP = extractCleanPhone(rJid);
      if (cleanP) {
        requiredPhones.add(cleanP);
        boundedSetAdd(sessionState.eligiblePhones, cleanP);
      }

      if (m.key.participant) {
        requiredJids.add(m.key.participant);
        boundedSetAdd(sessionState.eligibleJids, m.key.participant);
        const partPhone = extractCleanPhone(m.key.participant);
        if (partPhone) requiredPhones.add(partPhone);
      }

      const mappedPn = localLidToPn.get(rJid) || sessionState.lidToPn.get(rJid);
      if (mappedPn) {
        requiredJids.add(mappedPn);
        boundedSetAdd(sessionState.eligibleJids, mappedPn);
        const mappedPhone = extractCleanPhone(mappedPn);
        if (mappedPhone) requiredPhones.add(mappedPhone);
      }

      const mappedLid = localPnToLid.get(rJid) || sessionState.pnToLid.get(rJid);
      if (mappedLid) {
        requiredJids.add(mappedLid);
        boundedSetAdd(sessionState.eligibleJids, mappedLid);
      }
    }

    let identityMappingsProcessed = 0;
    let relevantContactsProcessed = 0;
    let relevantChatsProcessed = 0;
    const touchedCustomerIds = new Set();
    const seenContactKeys = new Set();
    const seenChatKeys = new Set();

    for (const jid of requiredJids) {
      const cleanP = extractCleanPhone(jid);
      const cInfo =
        contactsByJid.get(jid) ||
        contactsByLid.get(jid) ||
        (cleanP ? contactsByPhone.get(cleanP) : null) ||
        sessionState.contactsByJid.get(jid);
      if (cInfo && !seenContactKeys.has(cInfo.jid)) {
        seenContactKeys.add(cInfo.jid);
        relevantContactsProcessed++;
      }
      const chInfo = chatsByJid.get(jid) || sessionState.chatsByJid.get(jid);
      if (chInfo && !seenChatKeys.has(chInfo.jid)) {
        seenChatKeys.add(chInfo.jid);
        relevantChatsProcessed++;
      }
    }

    // Metadata-only / PUSH_NAME event handling: bulk-enrich ONLY existing relevant customers (0 new rows created)
    const isMetadataOnlyEvent = recentMessages.length === 0 && (contactsByJid.size > 0 || chatsByJid.size > 0 || localLidToPn.size > 0);
    if (isMetadataOnlyEvent) {
      if (typeof options.checkAborted === 'function' && options.checkAborted()) {
        return { aborted: true, reason: 'stale_before_metadata' };
      }
      dbOpCounter.inc();
      const existingCustomers = await CustomerModel.findBySalespersonId(salespersonId, { limit: 2000 });
      const existingByJid = new Map();
      const existingByPhone = new Map();

      for (const ec of existingCustomers) {
        if (ec.whatsapp_id) existingByJid.set(ec.whatsapp_id, ec);
        if (ec.lid_jid) existingByJid.set(ec.lid_jid, ec);
        if (ec.phone_number) existingByPhone.set(ec.phone_number, ec);
      }

      const lidUpdates = [];
      for (const [lid, pn] of localLidToPn.entries()) {
        const pnClean = extractCleanPhone(pn);
        if (existingByJid.has(lid) || existingByJid.has(pn) || (pnClean && existingByPhone.has(pnClean))) {
          lidUpdates.push({ lid, pn });
        }
      }
      if (lidUpdates.length > 0) {
        dbOpCounter.inc();
        identityMappingsProcessed += await CustomerModel.storeLidMappingsBatch(salespersonId, lidUpdates);
      }

      const metadataUpserts = [];
      for (const contactInfo of contactsByJid.values()) {
        const match =
          existingByJid.get(contactInfo.jid) ||
          (contactInfo.lidJid ? existingByJid.get(contactInfo.lidJid) : null) ||
          (contactInfo.cleanPhone ? existingByPhone.get(contactInfo.cleanPhone) : null);
        if (!match) continue;
        relevantContactsProcessed++;
        if (contactInfo.displayName) {
          metadataUpserts.push({
            whatsappId: match.whatsapp_id,
            phoneNumber: contactInfo.cleanPhone || match.phone_number,
            displayName: contactInfo.displayName,
            contactType: match.contact_type || 'individual',
            lidJid: contactInfo.lidJid || match.lid_jid,
          });
        }
      }
      for (const chatInfo of chatsByJid.values()) {
        const match =
          existingByJid.get(chatInfo.jid) ||
          (chatInfo.cleanPhone ? existingByPhone.get(chatInfo.cleanPhone) : null);
        if (!match) continue;
        relevantChatsProcessed++;
        if ((chatInfo.groupSubject && chatInfo.isGroup) || chatInfo.displayName) {
          metadataUpserts.push({
            whatsappId: match.whatsapp_id,
            phoneNumber: chatInfo.cleanPhone || match.phone_number,
            displayName: chatInfo.groupSubject || chatInfo.displayName,
            contactType: chatInfo.isGroup ? 'group' : (match.contact_type || 'individual'),
            groupSubject: chatInfo.groupSubject || match.group_subject,
          });
        }
      }
      if (metadataUpserts.length > 0) {
        dbOpCounter.inc();
        await CustomerModel.upsertBatch(salespersonId, metadataUpserts);
      }
    }

    // Fill missing names of EXISTING customers from this chunk's contacts (any chunk, not only message-less ones).
    // Bounded: one identity lookup + one guarded UPDATE; contacts already reconciled in this session are skipped.
    if (contactsByJid.size > 0) {
      try {
        await this._fillNamesFromHistoryContacts(salespersonId, contactsByJid, sessionState);
      } catch (err) {
        identityDiagnostic('history_contact_names_failed', { code: err.code || 'unknown' });
      }
    }

    const unrelatedContactsSkipped = Math.max(0, contactsByJid.size - relevantContactsProcessed);
    const unrelatedChatsSkipped = Math.max(0, chatsByJid.size - relevantChatsProcessed);

    cum.customersDiscovered = Math.max(cum.customersDiscovered, sessionState.eligibleJids.size, seenContactKeys.size, seenChatKeys.size);

    const BATCH_SIZE = getHistoryBatchSize();
    console.log(
      `[MessageHandler][${opaqueId(salespersonId)}] Phase 5 bulk-filtered history: ${recentMessages.length}/${messagesReceived} eligible (within ${syncHours}h, batchSize=${BATCH_SIZE}), ${messagesOutsideWindow} aged out, ${messagesInvalidTimestamp} invalid ts, contacts ${relevantContactsProcessed}/${contactsByJid.size}, chats ${relevantChatsProcessed}/${chatsByJid.size}`
    );

    // 5. Deduplicate & normalize eligible messages, then persist in bounded SQL batch transactions
    let processedCount = 0;
    let messagesSaved = 0;
    let messagesSkippedDuplicate = 0;
    let failedRowsCount = 0;
    let failedBatchesCount = 0;
    let totalRetryCount = 0;
    let timeToFirstEligibleMessageMs = null;

    const totalSqlBreakdown = {
      customerLookupQueries: 0,
      customerUpsertQueries: 0,
      conversationUpsertQueries: 0,
      messageInsertQueries: 0,
      mediaMetadataQueries: 0,
      conversationPreviewUpdateQueries: 0,
      transactionControlQueries: 0,
    };

    if (recentMessages.length > 0) {
      const normalizedContext = {
        ...context,
        _isHistoricalBatch: true,
        _referenceNowMs: runNowMs,
      };

      const seenChunkMsgIds = new Set();
      const eligibleNormalized = [];
      let preChunkDuplicates = 0;

      // Initial customer limit: filter BEFORE normalization, DB inserts and media download jobs
      const limitedEntries = await this._applyInitialCustomerLimit(salespersonId, eligibleEntries, sessionState);

      for (const entry of limitedEntries) {
        const normalized = this.normalizeMessage(normalizedContext, entry.rawMsg);
        if (!normalized) {
          failedRowsCount++;
          continue;
        }
        if (seenChunkMsgIds.has(normalized.messageId)) {
          preChunkDuplicates++;
          continue;
        }
        seenChunkMsgIds.add(normalized.messageId);
        eligibleNormalized.push({ normalized, rawMsg: entry.rawMsg });
      }
      messagesSkippedDuplicate += preChunkDuplicates;
      processedCount += preChunkDuplicates;

      for (let i = 0; i < eligibleNormalized.length; i += BATCH_SIZE) {
        // Guard against stale/disconnected/reset session BEFORE opening next DB transaction
        if (typeof options.checkAborted === 'function' && options.checkAborted()) {
          return { aborted: true, processedBeforeAbort: processedCount, messagesSaved };
        }

        // Yield between batches if live traffic has active priority (with starvation protection)
        if (i > 0 && typeof options.yieldBetweenBatches === 'function') {
          const yieldRes = await options.yieldBetweenBatches();
          if (yieldRes?.aborted || (typeof options.checkAborted === 'function' && options.checkAborted())) {
            return { aborted: true, processedBeforeAbort: processedCount, messagesSaved };
          }
        }

        const batch = eligibleNormalized.slice(i, i + BATCH_SIZE);
        const isFinalBatch = i + BATCH_SIZE >= eligibleNormalized.length;

        const batchOutcome = await this._persistHistoricalBatchWithRetry({
          context,
          salespersonId,
          salespersonName,
          socket,
          batch,
          sessionState,
          localLidToPn,
          contactsByJid,
          contactsByLid,
          contactsByPhone,
          chatsByJid,
          onBeforeBatchTx: typeof options.onBeforeBatchTx === 'function' ? options.onBeforeBatchTx : null,
          onBeforeCommit: isFinalBatch && typeof options.onFinalBatchCommit === 'function'
            ? async (txClient, batchData) => {
                await options.onFinalBatchCommit(txClient, {
                  messagesSaved: messagesSaved + (batchData?.insertedRows?.length || 0),
                  messagesSkippedDuplicate: messagesSkippedDuplicate + (batchData?.duplicatesSkipped || 0),
                  failedRowsCount,
                });
              }
            : null,
        });

        processedCount += batch.length;
        messagesSaved += batchOutcome.insertedRows.length;
        messagesSkippedDuplicate += batchOutcome.duplicatesSkipped;
        failedRowsCount += batchOutcome.failedRows;
        totalRetryCount += batchOutcome.retryCount;
        identityMappingsProcessed += batchOutcome.identityMappingsProcessed;
        if (batchOutcome.batchFailed) failedBatchesCount++;

        for (const cid of batchOutcome.touchedCustomerIds) touchedCustomerIds.add(cid);

        // Sum real SQL round trips from this batch transaction
        const sql = batchOutcome.sqlStats;
        totalSqlBreakdown.customerLookupQueries += sql.customerLookupQueries;
        totalSqlBreakdown.customerUpsertQueries += sql.customerUpsertQueries;
        totalSqlBreakdown.conversationUpsertQueries += sql.conversationUpsertQueries;
        totalSqlBreakdown.messageInsertQueries += sql.messageInsertQueries;
        totalSqlBreakdown.mediaMetadataQueries += sql.mediaMetadataQueries;
        totalSqlBreakdown.conversationPreviewUpdateQueries += sql.conversationPreviewUpdateQueries;
        totalSqlBreakdown.transactionControlQueries += sql.transactionControlQueries;
        dbOpCounter.inc(sql.totalDbRoundTrips);

        if (batchOutcome.insertedRows.length > 0 && timeToFirstEligibleMessageMs === null) {
          timeToFirstEligibleMessageMs = Date.now() - syncStartAt;
          perfLogger.logPerf('wa.history.first_conversation_persisted', {
            acct: opaqueAccountId(salespersonId),
            msSinceSyncStart: timeToFirstEligibleMessageMs,
            insertedInBatch: batchOutcome.insertedRows.length,
          });
        }

        // Check session staleness before post-commit emissions / media scheduling
        if (typeof options.checkAborted === 'function' && options.checkAborted()) {
          return { aborted: true, processedBeforeAbort: processedCount, messagesSaved };
        }

        // POST-COMMIT ONLY: Emit SSE events & enqueue bounded background media downloads
        const batchCommittedAt = Date.now();
        for (const item of batchOutcome.committedEmissions) {
          messageEvents.emit('message', item.normalized);
          if (item === batchOutcome.committedEmissions[0]) {
            perfLogger.logPerf('wa.history.commit_to_sse_ms', { acct: opaqueAccountId(salespersonId), ms: Date.now() - batchCommittedAt, batchSize: batchOutcome.committedEmissions.length });
          }
          const ssePayload = {
            type: 'new_message',
            isHistorical: true,
            salespersonId,
            customerId: item.customer?.id,
            conversationId: item.conversation?.id,
            messageId: item.message.id,
            whatsappMessageId: item.message.whatsapp_message_id,
            direction: item.message.direction,
            isGroup: item.normalized.isGroup,
            timestamp: item.message.message_timestamp,
            data: {
              customer: item.customer,
              conversation: item.conversation,
              message: item.message,
            },
            customer: item.customer,
            conversation: item.conversation,
            message: item.message,
          };
          messageEvents.emit('message:persisted', ssePayload);
          trackProcessedKey(`${salespersonId}:${item.normalized.messageId}`);
        }

        if (socket && batchOutcome.pendingMediaDownloads.length > 0) {
          this._ensureQueuesConfigured();
          for (const dl of batchOutcome.pendingMediaDownloads) {
            mediaDownloadQueue.enqueue({
              priority: 'history',
              salespersonId,
              conversationId: dl.conversationId || null,
              messageId: dl.messageId || null,
              whatsappMessageId: dl.whatsappMessageId || null,
              mediaId: dl.targetMediaId,
              rawMsg: dl.rawMsg,
              socket,
              fileName: dl.fileName,
              mimeType: dl.mimeType,
              socketGeneration: context.socketGeneration ?? null,
              isSocketCurrent: context.isSocketCurrent || null,
            });
          }
        }

        // Update progressive sync status (1 query per multi-batch slice, skip redundant mid-call on final slice)
        if (i + BATCH_SIZE < eligibleNormalized.length) {
          const snapshotProgress = {
            ...cum,
            messagesSaved: cum.messagesSaved + messagesSaved,
            messagesSkippedDuplicate: cum.messagesSkippedDuplicate + messagesSkippedDuplicate,
            messagesProcessed: cum.messagesProcessed + processedCount,
            failedRows: (cum.failedRows || 0) + failedRowsCount,
            failedBatches: (cum.failedBatches || 0) + failedBatchesCount,
            totalMessagesInWindow: cum.messagesWithinWindow,
            syncDays,
            syncHours,
            historySyncMode: syncMode,
            lastSyncAt: new Date().toISOString(),
            error: failedBatchesCount > 0 ? 'Encountered write failures in history batch' : null,
            status: 'Processing history',
          };
          dbOpCounter.inc();
          await WhatsAppSessionModel.updateSyncStatus(salespersonId, 'Processing history', snapshotProgress);
          messageEvents.emit('sync:progress', {
            type: 'sync_progress',
            salespersonId,
            status: 'Processing history',
            historySyncCompleted: false,
            progress: snapshotProgress,
            timestamp: new Date().toISOString(),
          });
          if (typeof options.yieldBetweenBatches === 'function') {
            await options.yieldBetweenBatches();
          } else {
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      }

      cum.messagesSaved += messagesSaved;
      cum.messagesSkippedDuplicate += messagesSkippedDuplicate;
      cum.messagesProcessed += processedCount;
      cum.failedRows = (cum.failedRows || 0) + failedRowsCount;
      cum.failedBatches = (cum.failedBatches || 0) + failedBatchesCount;
      cum.customersDiscovered = Math.max(cum.customersDiscovered, touchedCustomerIds.size);
    }

    if (typeof options.checkAborted === 'function' && options.checkAborted()) {
      return { aborted: true, processedBeforeAbort: processedCount, messagesSaved };
    }

    if (options.recoveredAttempt && options.recoveredAttempt > 1) {
      cum.recoveredJobs = (cum.recoveredJobs || 0) + 1;
    }

    let durableQueueStats = null;
    let durableMediaStats = null;
    if (db.getStatus().connected && salespersonId) {
      // One round trip for both stat sets (was two sequential queries)
      const combinedStats = await HistorySyncJobModel.getQueueAndMediaStats(salespersonId).catch(() => null);
      durableQueueStats = combinedStats?.queue || null;
      durableMediaStats = combinedStats?.media || null;
    }

    const pendingJobsCount = durableQueueStats ? (durableQueueStats.pendingJobs + durableQueueStats.processingJobs + durableQueueStats.retryWaitJobs) : 0;
    const failedJobsCount = durableQueueStats ? durableQueueStats.failedJobs : 0;
    const rejectedUnstagedCount = cum.rejectedUnstagedMessages || 0;
    const unrecoveredGapChunks = cum.historyGapChunks || 0;

    const hasBatchErrors = failedBatchesCount > 0 || failedRowsCount > 0 || failedJobsCount > 0;
    const hasQueueOverflow = Boolean(options.sessionOverflowed || cum.overflowed || rejectedUnstagedCount > 0 || unrecoveredGapChunks > 0);
    const hasUnfinishedBacklog = pendingJobsCount > 0;
    // The backlog cannot be verified without the durable queue (DB disconnected or stats query failed).
    // An unverifiable backlog is never reported as complete.
    const backlogUnverified = durableQueueStats === null;

    // 6. Determine honest completion & coverage semantics (Task 9, 14 & 15)
    const hasExplicitRecentComplete =
      (syncType === HistorySyncType.RECENT && protocolProgress === 100) ||
      sessionState.protocolStatus.recentSyncComplete === true;
    const isStandaloneInvocation = syncType === undefined && protocolProgress === undefined;

    let historySyncCompleted = false;
    let historyCoverage = 'partial';
    let finalStatus = 'Synchronization partially completed';

    if (hasBatchErrors) {
      historySyncCompleted = false;
      historyCoverage = 'partial';
      finalStatus = messagesSaved === 0 && failedBatchesCount > 0 ? 'Synchronization failed' : 'Synchronization partially completed';
    } else if (hasQueueOverflow) {
      historySyncCompleted = false;
      historyCoverage = 'partial';
      finalStatus = 'Synchronization partially completed';
    } else if (hasUnfinishedBacklog) {
      historySyncCompleted = false;
      historyCoverage = 'partial';
      finalStatus = 'Processing history';
    } else if (backlogUnverified) {
      historySyncCompleted = false;
      historyCoverage = 'partial';
      finalStatus = 'Syncing recent history (partial)';
    } else if (hasExplicitRecentComplete || (isStandaloneInvocation && recentMessages.length > 0)) {
      historySyncCompleted = true;
      historyCoverage = cum.messagesWithinWindow > 0 || messagesSaved > 0 ? 'complete' : 'no_recent_messages';
      finalStatus = 'Synchronization completed';
    } else if (recentMessages.length === 0) {
      historySyncCompleted = false;
      historyCoverage = messagesReceived === 0 ? 'unknown' : 'no_recent_messages';
      finalStatus = 'No recent messages (partial)';
    } else {
      historySyncCompleted = false;
      historyCoverage = 'partial';
      finalStatus = 'Syncing recent history (partial)';
    }

    // Initial import finished: freeze the limit so future reconnects/history runs are never limited again
    if (historySyncCompleted) {
      try {
        const sel = await WhatsAppSessionModel.getInitialCustomerSelection(salespersonId);
        if (isOpenSelection(sel)) {
          await WhatsAppSessionModel.setInitialCustomerSelection(salespersonId, { ...sel, status: 'completed', completedAt: new Date().toISOString() });
        }
      } catch (err) {
        identityDiagnostic('initial_customer_selection_complete_failed', { code: err.code || 'unknown' });
      }
    }

    cum.lastSyncAt = new Date().toISOString();

    const finalProgress = {
      ...cum,
      totalMessagesInWindow: cum.messagesWithinWindow,
      pendingJobs: pendingJobsCount,
      failedJobs: failedJobsCount,
      pendingMedia: durableMediaStats ? durableMediaStats.pendingMedia : mediaDownloadQueue.getMetrics().pendingJobs,
      syncDays,
      syncHours,
      historySyncMode: syncMode,
      batchSize: BATCH_SIZE,
      historyCoverage,
      historySyncCompleted,
      overflow: hasQueueOverflow,
      historyGaps: {
        unrecoveredChunks: unrecoveredGapChunks,
        unrecoveredMessages: rejectedUnstagedCount,
        recoveredChunks: cum.recoveredGapChunks || 0,
        lastReason: cum.historyGapReason || null,
        lastAt: cum.historyGapAt || null,
        backlogVerified: !backlogUnverified,
      },
      droppedMessages: options.sessionDroppedMessages ?? cum.droppedMessages ?? 0,
      droppedChunks: options.sessionDroppedChunks ?? cum.droppedChunks ?? 0,
      lastBatch: {
        syncType: syncType ?? null,
        protocolProgress: protocolProgress ?? null,
        messagesReceived,
        messagesEligible: recentMessages.length,
        messagesSaved,
        messagesSkippedDuplicate,
        failedRows: failedRowsCount,
        failedBatches: failedBatchesCount,
        retryCount: totalRetryCount,
        messagesOutsideWindow,
        messagesInvalidTimestamp,
        unsupportedMessagesSkipped,
        contactsReceived: contactsByJid.size,
        relevantContactsProcessed,
        unrelatedContactsSkipped,
        chatsReceived: chatsByJid.size,
        relevantChatsProcessed,
        unrelatedChatsSkipped,
        identityMappingsProcessed,
        dbOperations: dbOpCounter.count,
        sqlBreakdown: totalSqlBreakdown,
        mediaOperationsAvoided,
      },
      error: hasBatchErrors
        ? `Failed ${failedBatchesCount} batch(es), ${failedRowsCount} row(s)`
        : hasQueueOverflow
          ? 'History queue backpressure limit reached (partial sync)'
          : null,
      status: finalStatus,
    };

    dbOpCounter.inc();
    await WhatsAppSessionModel.updateSyncStatus(salespersonId, finalStatus, finalProgress);
    messageEvents.emit('sync:progress', {
      type: 'sync_progress',
      salespersonId,
      status: finalStatus,
      historySyncCompleted,
      historyCoverage,
      progress: finalProgress,
      timestamp: new Date().toISOString(),
    });

    console.log(
      `[WhatsApp Event][${opaqueId(salespersonId)}] ${finalStatus} (${historyCoverage}): ${messagesSaved} saved, ${messagesSkippedDuplicate} dupes skipped, ${failedRowsCount} failed, ${dbOpCounter.count} total SQL round trips.`
    );

    const queueStats = historySyncQueue.getMetrics();
    const mediaStats = mediaDownloadQueue.getMetrics();
    activeHistoryQueueDepth = queueStats.pendingChunks + queueStats.activeWorkers;

    perfLogger.logPerf('wa.history.completed', {
      salespersonId,
      historySyncMode: syncMode,
      syncType: syncType ?? null,
      batchSize: BATCH_SIZE,
      queueWaitMs: options.queueWaitMs ?? 0,
      historyProcessingDurationMs: Date.now() - syncStartAt,
      messagesReceived,
      messagesEligible: recentMessages.length,
      messagesWithinWindow: recentMessages.length,
      messagesSkippedAge: messagesOutsideWindow,
      messagesOutsideWindow,
      messagesSkippedInvalidTimestamp: messagesInvalidTimestamp,
      unsupportedMessagesSkipped,
      contactsReceived: contactsByJid.size,
      relevantContactsProcessed,
      unrelatedContactsSkipped,
      chatsReceived: chatsByJid.size,
      relevantChatsProcessed,
      unrelatedChatsSkipped,
      identityMappingsProcessed,
      dbOperations: dbOpCounter.count,
      totalDbRoundTrips: dbOpCounter.count,
      ...totalSqlBreakdown,
      timeToFirstEligibleMessageMs,
      timeToFirstCommittedMessageMs: timeToFirstEligibleMessageMs,
      messagesInserted: messagesSaved,
      rowsInserted: messagesSaved,
      duplicatesSkipped: messagesSkippedDuplicate,
      failedRows: failedRowsCount,
      failedBatches: failedBatchesCount,
      retryCount: totalRetryCount,
      historicalMediaOperationsAvoided: mediaOperationsAvoided,
      customersDiscovered: cum.customersDiscovered,
      historyCoverage,
      historySyncCompleted,
      overflow: hasQueueOverflow,
      queueDepth: activeHistoryQueueDepth,
      mediaPendingJobs: mediaStats.pendingJobs,
      ...getPoolMetrics(),
    });

    return finalProgress;
  }

  /**
   * Executes one bounded historical batch inside a single short PostgreSQL transaction
   * with bounded retries for transient errors and safe per-row fallback for malformed rows.
   */
  static async _persistHistoricalBatchWithRetry(params) {
    const MAX_TX_RETRIES = 2;
    const retryDelays = [100, 250];
    let attempt = 0;

    while (true) {
      try {
        const res = await this._runSingleHistoricalBatchTx(params);
        res.retryCount = attempt;
        return res;
      } catch (err) {
        if (err?.code === 'STALE_JOB_LEASE') {
          throw err;
        }
        const isTransient = db.isTransientTransactionError(err);
        if (isTransient && attempt < MAX_TX_RETRIES) {
          attempt++;
          perfLogger.logPerf('wa.history.batch_retry', {
            salespersonId: params.salespersonId,
            attempt,
            batchSize: params.batch.length,
            error: err.message,
          });
          await new Promise((r) => setTimeout(r, retryDelays[attempt - 1] || 250));
          continue;
        }

        // Non-transient error (e.g. malformed row / constraint violation): isolate bad row without losing valid peers
        if (!isTransient && params.batch.length > 1) {
          perfLogger.logPerf('wa.history.batch_malformed_isolation', {
            salespersonId: params.salespersonId,
            batchSize: params.batch.length,
            error: err.message,
          });
          return this._isolateMalformedBatch(params, attempt);
        }

        perfLogger.logPerf('wa.history.batch_failed', {
          salespersonId: params.salespersonId,
          batchSize: params.batch.length,
          retryCount: attempt,
          transient: isTransient,
          error: err.message,
        });

        return {
          insertedRows: [],
          duplicatesSkipped: 0,
          failedRows: params.batch.length,
          batchFailed: true,
          retryCount: attempt,
          identityMappingsProcessed: 0,
          touchedCustomerIds: new Set(),
          committedEmissions: [],
          pendingMediaDownloads: [],
          sqlStats: {
            customerLookupQueries: 0,
            customerUpsertQueries: 0,
            conversationUpsertQueries: 0,
            messageInsertQueries: 0,
            mediaMetadataQueries: 0,
            conversationPreviewUpdateQueries: 0,
            transactionControlQueries: 2, // BEGIN + ROLLBACK
            totalDbRoundTrips: 2,
          },
        };
      }
    }
  }

  /**
   * Executes one atomic transaction for a single chunk of <= WA_HISTORY_BATCH_SIZE messages.
   */
  static async _runSingleHistoricalBatchTx({
    salespersonId,
    context,
    batch,
    sessionState,
    localLidToPn,
    contactsByJid,
    contactsByLid,
    contactsByPhone,
    chatsByJid,
    onBeforeBatchTx,
    onBeforeCommit,
  }) {
    const sqlStats = {
      customerLookupQueries: 0,
      customerUpsertQueries: 0,
      conversationUpsertQueries: 0,
      messageInsertQueries: 0,
      mediaMetadataQueries: 0,
      conversationPreviewUpdateQueries: 0,
      transactionControlQueries: 2, // BEGIN + COMMIT tracked for tx
      totalDbRoundTrips: 2,
    };

    const identityMerges = [];
    const { result: txData, meta: txMeta } = await db.withBackgroundTransaction(async (rawTxClient) => {
      const txClient = {
        query: (sqlText, sqlParams) => {
          const cat = classifySqlOperation(sqlText);
          if (cat in sqlStats) sqlStats[cat]++;
          sqlStats.totalDbRoundTrips++;
          return rawTxClient.query(sqlText, sqlParams);
        },
        onQuery: (sqlText) => {
          const cat = classifySqlOperation(sqlText);
          if (cat in sqlStats) sqlStats[cat]++;
          sqlStats.totalDbRoundTrips++;
        },
      };

      if (typeof onBeforeBatchTx === 'function') {
        await onBeforeBatchTx(rawTxClient);
      }

      const candidateIds = batch.map((b) => b.normalized.messageId);
      const existingMsgIds = await MessageModel.findExistingWhatsAppIdsBatch(salespersonId, candidateIds, txClient);
      const newItems = batch.filter((b) => !existingMsgIds.has(b.normalized.messageId));
      const preExistingDbDuplicates = batch.length - newItems.length;

      if (newItems.length === 0) {
        const emptyRes = {
          insertedRows: [],
          duplicatesSkipped: preExistingDbDuplicates,
          identityMappingsProcessed: 0,
          touchedCustomerIds: new Set(),
          committedEmissions: [],
          pendingMediaDownloads: [],
          uniqueIdentitiesCount: 0,
        };
        if (typeof onBeforeCommit === 'function') {
          await onBeforeCommit(rawTxClient, emptyRes);
        }
        return emptyRes;
      }

      // 1. Resolve any uncached LID -> PN mappings needed by this batch
      const unresolvedLids = [];
      const batchLidMappings = [];
      const batchWaIds = new Set();
      const batchParticipantJids = new Set(); // lookup-only: participant names, no customer rows created
      const batchPhones = new Set();

      for (const { normalized } of newItems) {
        const rJid = normalized.remoteJid;
        batchWaIds.add(rJid);
        if (normalized.isGroup && normalized.participantJid) batchParticipantJids.add(normalized.participantJid);
        // Verified LID->phone from Baileys participantAlt: store it (identity mapping, no customer rows)
        if (normalized.participantLidMapping) batchLidMappings.push(normalized.participantLidMapping);
        // Group participant still a LID: resolve via verified lid_mappings (batched with the remote LID lookup)
        const pLid = normalized.isGroup ? normalized.participantJid : null;
        if (pLid?.endsWith('@lid') && !(localLidToPn.get(pLid) || sessionState.lidToPn.get(pLid))) unresolvedLids.push(pLid);
        if (normalized.customerPhone) batchPhones.add(normalized.customerPhone);
        if (normalized.isLid) {
          const cachedPn = localLidToPn.get(rJid) || sessionState.lidToPn.get(rJid);
          if (cachedPn) {
            const p = extractCleanPhone(cachedPn);
            if (p) batchPhones.add(p);
          } else {
            unresolvedLids.push(rJid);
          }
        }
        const lidFromPn = sessionState.pnToLid.get(rJid);
        const pnFromLid = localLidToPn.get(rJid) || sessionState.lidToPn.get(rJid);
        if (lidFromPn) batchLidMappings.push({ lid: lidFromPn, pn: rJid });
        if (pnFromLid) batchLidMappings.push({ lid: rJid, pn: pnFromLid });
      }

      let dbLidMap = new Map();
      if (unresolvedLids.length > 0) {
        dbLidMap = await CustomerModel.findPhoneJidsByLidsBatch(salespersonId, unresolvedLids, txClient);
        for (const [l, p] of dbLidMap.entries()) {
          boundedMapSet(sessionState.lidToPn, l, p);
          const cp = extractCleanPhone(p);
          if (cp) batchPhones.add(cp);
        }
      }

      let identityMappingsProcessed = 0;
      if (batchLidMappings.length > 0) {
        identityMappingsProcessed = await CustomerModel.storeLidMappingsBatch(salespersonId, batchLidMappings, txClient);
        // Late verified mappings in this chunk reconcile duplicates under the same identity locks
        const batchLids = [...new Set(batchLidMappings.map((m) => m.lid))];
        identityMerges.push(...(await IdentityConsolidation.reconcileInTx(txClient, salespersonId, batchLids)));
      }

      // 1b. Serialize with live messages and other chunks on every canonical identity in this chunk,
      // then re-read identities under those locks (no create-then-check races).
      {
        const phoneByJid = new Map();
        for (const jid of batchWaIds) {
          if (!jid.endsWith('@lid')) continue;
          const cp = extractCleanPhone(localLidToPn.get(jid) || sessionState.lidToPn.get(jid) || dbLidMap.get(jid));
          if (cp) phoneByJid.set(jid, cp);
        }
        await CustomerModel.acquireIdentityLocks(txClient, salespersonId, identityLockKeys(Array.from(batchWaIds), phoneByJid));
      }

      // 2. Lookup existing customers cleanly by whatsapp_id, lid_jid, or phone_number
      const existingIdentities = await CustomerModel.findByIdentitiesBatch(
        salespersonId,
        {
          whatsappIds: Array.from(new Set([...batchWaIds, ...batchParticipantJids])),
          lidJids: Array.from(batchWaIds).filter((j) => j.endsWith('@lid')),
          phoneNumbers: Array.from(batchPhones),
        },
        txClient
      );

      // 3. Prepare deduplicated customer upsert payloads preserving real names & group subjects
      const customerUpsertList = [];
      const seenCustWa = new Set();
      // LID chats whose verified phone already has a canonical row are aliased to it, never inserted again
      const aliasRows = new Map(); // lid jid -> canonical existing row
      const aliasBatchKeys = new Map(); // lid jid -> phone jid inserted in this same chunk
      const batchPnByPhone = new Map();
      for (const { normalized } of newItems) {
        if (!normalized.isGroup && !normalized.isLid && normalized.customerPhone) {
          batchPnByPhone.set(normalized.customerPhone, normalized.remoteJid);
        }
      }
      for (const { normalized, rawMsg } of newItems) {
        const rJid = normalized.remoteJid;
        if (seenCustWa.has(rJid)) continue;
        seenCustWa.add(rJid);

        const existingCust = existingIdentities.byWhatsappId.get(rJid) || existingIdentities.byLidJid.get(rJid);
        let resolvedPhone = normalized.customerPhone;
        if (normalized.isLid && !resolvedPhone) {
          const mappedPn = localLidToPn.get(rJid) || sessionState.lidToPn.get(rJid) || dbLidMap.get(rJid);
          if (mappedPn) resolvedPhone = extractCleanPhone(mappedPn);
        }

        if (!normalized.isGroup && rJid.endsWith('@lid') && resolvedPhone) {
          const canonical = pickCanonicalExisting(existingIdentities.rows, rJid, resolvedPhone);
          if (canonical && canonical.whatsapp_id !== rJid) {
            aliasRows.set(rJid, canonical);
            continue;
          }
          const pnInBatch = batchPnByPhone.get(resolvedPhone);
          if (pnInBatch && pnInBatch !== rJid) {
            aliasBatchKeys.set(rJid, pnInBatch);
            continue;
          }
        }

        const cHint =
          contactsByJid.get(rJid) ||
          contactsByLid.get(rJid) ||
          (resolvedPhone ? contactsByPhone.get(resolvedPhone) : null) ||
          sessionState.contactsByJid.get(rJid);
        const chHint = chatsByJid.get(rJid) || sessionState.chatsByJid.get(rJid);

        let groupSubject = null;
        let displayName = null;
        let displayNameSource = 'profile';
        if (normalized.isGroup) {
          groupSubject = chHint?.groupSubject || groupSubjectCache.get(rJid) || existingCust?.group_subject || null;
          displayName = groupSubject || cHint?.displayName || existingCust?.display_name || null;
          displayNameSource = 'profile';
        } else {
          const msgPush = !normalized.isFromMe ? (normalized.pushName || rawMsg?.pushName) : null;
          const phonePeer = resolvedPhone ? existingIdentities.byPhone.get(resolvedPhone) : null;
          // Saved contact name first, then profile name, then an existing real name
          const savedName = CustomerModel.sanitizeDisplayName(cHint?.displayName, resolvedPhone, rJid);
          const chatName = CustomerModel.sanitizeDisplayName(chHint?.displayName, resolvedPhone, rJid);
          const profileName = CustomerModel.sanitizeDisplayName(msgPush, resolvedPhone, rJid);
          if (savedName) { displayName = savedName; displayNameSource = 'contact'; }
          else if (chatName || profileName) { displayName = chatName || profileName; displayNameSource = 'profile'; }
          else if (phonePeer?.display_name) { displayName = phonePeer.display_name; displayNameSource = phonePeer.display_name_source || 'contact'; }
          else { displayName = null; displayNameSource = 'profile'; }
        }

        customerUpsertList.push({
          whatsappId: rJid,
          phoneNumber: resolvedPhone,
          displayName,
          displayNameSource,
          contactType: normalized.isGroup ? 'group' : 'individual',
          groupSubject,
          lidJid: normalized.isLid ? rJid : (cHint?.lidJid || existingCust?.lid_jid || null),
        });
      }

      const upsertedCustomers = await CustomerModel.upsertBatch(salespersonId, customerUpsertList, txClient);
      const customerByWaId = new Map();
      const customerIds = [];
      const touchedCustomerIds = new Set();
      for (const c of upsertedCustomers) {
        customerByWaId.set(c.whatsapp_id, c);
        customerIds.push(c.id);
        touchedCustomerIds.add(c.id);
      }
      // Aliased LID chats reuse the canonical row (existing or inserted in this chunk)
      for (const [lidJid, canonical] of aliasRows) {
        customerByWaId.set(lidJid, canonical);
        customerIds.push(canonical.id);
        touchedCustomerIds.add(canonical.id);
      }
      for (const [lidJid, pnJid] of aliasBatchKeys) {
        const canonical = customerByWaId.get(pnJid);
        if (canonical) customerByWaId.set(lidJid, canonical);
      }

      // 4. Bulk findOrCreate conversations for unique customers in batch
      const convByCustomerId = await ConversationModel.findOrCreateBatch(salespersonId, customerIds, txClient);

      // 5. Bulk insert media metadata ONLY for newly inserted messages carrying media (no downloads inside tx!)
      const mediaDescriptors = [];
      const mediaTargetMeta = [];
      const mediaIdByMsgId = new Map();

      for (const { normalized, rawMsg } of newItems) {
        const desc = buildMediaDescriptor(rawMsg, normalized.messageId);
        if (desc) {
          mediaDescriptors.push(desc);
          mediaTargetMeta.push({ messageId: normalized.messageId, rawMsg, desc });
        }
      }

      if (mediaDescriptors.length > 0) {
        const mediaRows = await MediaModel.createBatch(mediaDescriptors, txClient);
        for (let idx = 0; idx < mediaTargetMeta.length; idx++) {
          const rec = mediaRows[idx];
          if (rec?.id) {
            mediaIdByMsgId.set(mediaTargetMeta[idx].messageId, {
              mediaId: rec.id,
              rawMsg: mediaTargetMeta[idx].rawMsg,
              fileName: mediaTargetMeta[idx].desc.fileName,
              mimeType: mediaTargetMeta[idx].desc.mimeType,
              canDownloadRealMedia: mediaTargetMeta[idx].desc.canDownloadRealMedia,
            });
          }
        }
      }

      // 6. Bulk insert messages inside same tx
      const msgInsertPayloads = [];
      const metaByWaMsgId = new Map();

      for (const { normalized } of newItems) {
        const cust = customerByWaId.get(normalized.remoteJid);
        const conv = cust ? convByCustomerId.get(cust.id) : null;
        if (!cust || !conv) continue;

        const mediaInfo = mediaIdByMsgId.get(normalized.messageId);
        msgInsertPayloads.push({
          conversationId: conv.id,
          customerId: cust.id,
          whatsappMessageId: normalized.messageId,
          direction: normalized.direction,
          messageType: normalized.messageType,
          messageText: normalized.text,
          mediaId: mediaInfo?.mediaId || null,
          participantJid: resolveParticipantPhoneJid(normalized.participantJid, localLidToPn, sessionState, dbLidMap),
          participantName: normalized.participantName || (normalized.isGroup
            ? knownParticipantName(normalized.participantJid, {
                row: existingIdentities.byWhatsappId.get(normalized.participantJid),
                hint: contactsByJid.get(normalized.participantJid),
              })
            : null),
          messageTimestamp: normalized.timestamp,
        });
        metaByWaMsgId.set(normalized.messageId, { normalized, customer: cust, conversation: conv, mediaInfo });
      }

      const insertOutcome = await MessageModel.createBatch(salespersonId, msgInsertPayloads, txClient);

      // 7. Conditional bulk update of conversation previews strictly for newly inserted messages
      if (insertOutcome.insertedRows.length > 0) {
        const previewUpdates = insertOutcome.insertedRows.map((row) => {
          const preview =
            row.message_text && String(row.message_text).trim()
              ? String(row.message_text).trim().substring(0, 150)
              : `[${row.message_type}]`;
          return {
            conversationId: row.conversation_id,
            lastMessageAt: row.message_timestamp,
            lastMessagePreview: preview,
          };
        });
        const updatedConvs = await ConversationModel.updateLastMessageBatch(previewUpdates, txClient);
        for (const uc of updatedConvs) {
          convByCustomerId.set(uc.customer_id, uc);
        }
      }

      // Prepare post-commit emissions & background media downloads
      const committedEmissions = [];
      const pendingMediaDownloads = [];
      for (const row of insertOutcome.insertedRows) {
        const meta = metaByWaMsgId.get(row.whatsapp_message_id);
        if (!meta) continue;
        const latestConv = convByCustomerId.get(row.customer_id) || meta.conversation;
        committedEmissions.push({
          normalized: meta.normalized,
          customer: meta.customer,
          conversation: latestConv,
          message: row,
        });
        if (meta.mediaInfo?.canDownloadRealMedia && row.media_id) {
          pendingMediaDownloads.push({
            conversationId: latestConv?.id || row.conversation_id || null,
            messageId: row.id || null,
            whatsappMessageId: row.whatsapp_message_id || null,
            targetMediaId: row.media_id,
            rawMsg: meta.mediaInfo.rawMsg,
            fileName: meta.mediaInfo.fileName,
            mimeType: meta.mediaInfo.mimeType,
          });
        }
      }

      if (pendingMediaDownloads.length > 0 && db.getStatus().connected) {
        await MediaDownloadJobModel.upsertJobsBatch(
          pendingMediaDownloads.map((dl) => ({
            mediaId: dl.targetMediaId,
            salespersonId,
            conversationId: dl.conversationId,
            messageId: dl.messageId,
            whatsappMessageId: dl.whatsappMessageId,
            accountEpoch: Number(context?.accountEpoch || 1),
            pairedJid: context?.pairedJid || null,
            priority: 'history',
            fileName: dl.fileName,
            mimeType: dl.mimeType,
            rawMsg: dl.rawMsg,
          })),
          rawTxClient
        );
      }

      const txOutcome = {
        insertedRows: insertOutcome.insertedRows,
        duplicatesSkipped: preExistingDbDuplicates + insertOutcome.duplicatesSkipped,
        identityMappingsProcessed,
        touchedCustomerIds,
        committedEmissions,
        pendingMediaDownloads,
        uniqueIdentitiesCount: customerUpsertList.length,
      };

      if (typeof onBeforeCommit === 'function') {
        await onBeforeCommit(rawTxClient, txOutcome);
      }

      return txOutcome;
    });
    emitIdentityMerges(salespersonId, identityMerges); // SSE only after the batch committed

    perfLogger.logPerf('wa.history.batch_committed', {
      salespersonId,
      batchSize: batch.length,
      uniqueIdentities: txData.uniqueIdentitiesCount,
      poolAcquireDurationMs: txMeta.poolAcquireDurationMs,
      transactionDurationMs: txMeta.transactionDurationMs,
      rowsInserted: txData.insertedRows.length,
      duplicatesSkipped: txData.duplicatesSkipped,
      failedRows: 0,
      ...sqlStats,
    });

    return {
      ...txData,
      failedRows: 0,
      batchFailed: false,
      retryCount: 0,
      sqlStats,
    };
  }

  /**
   * Safe per-record isolation fallback ONLY when a batch fails due to a non-transient error (e.g., 1 malformed message).
   */
  static async _isolateMalformedBatch(params, retryCount) {
    const agg = {
      insertedRows: [],
      duplicatesSkipped: 0,
      failedRows: 0,
      batchFailed: false,
      retryCount,
      identityMappingsProcessed: 0,
      touchedCustomerIds: new Set(),
      committedEmissions: [],
      pendingMediaDownloads: [],
      sqlStats: {
        customerLookupQueries: 0,
        customerUpsertQueries: 0,
        conversationUpsertQueries: 0,
        messageInsertQueries: 0,
        mediaMetadataQueries: 0,
        conversationPreviewUpdateQueries: 0,
        transactionControlQueries: 0,
        totalDbRoundTrips: 0,
      },
    };

    for (const singleItem of params.batch) {
      try {
        const res = await this._runSingleHistoricalBatchTx({ ...params, batch: [singleItem] });
        agg.insertedRows.push(...res.insertedRows);
        agg.duplicatesSkipped += res.duplicatesSkipped;
        agg.identityMappingsProcessed += res.identityMappingsProcessed;
        for (const id of res.touchedCustomerIds) agg.touchedCustomerIds.add(id);
        agg.committedEmissions.push(...res.committedEmissions);
        agg.pendingMediaDownloads.push(...res.pendingMediaDownloads);
        for (const k of Object.keys(agg.sqlStats)) agg.sqlStats[k] += res.sqlStats[k];
      } catch (rowErr) {
        agg.failedRows++;
        console.error(`[MessageHandler] Isolated malformed historical message ${singleItem?.normalized?.messageId}:`, rowErr.message);
      }
    }

    if (agg.failedRows === params.batch.length && agg.insertedRows.length === 0) {
      agg.batchFailed = true;
    }
    return agg;
  }

  /**
   * Process Baileys 'chats.upsert' and 'chats.update' events
   * @param {Object} context
   * @param {Array} chats
   */
  static async handleChatsUpsert(context, chats) {
    if (!Array.isArray(chats)) return;
    const { salespersonId, socket } = context;
    const importState = await this._initialImportState(salespersonId);
    const importLocked = importState.locked;

    for (const chat of chats) {
      if (!chat || !chat.id || chat.id === 'status@broadcast') continue;
      const jid = chat.id;
      const isGroup = jid.endsWith('@g.us');
      const cleanPhone = isGroup ? null : extractCleanPhone(jid);

      let groupSubject = null;
      let displayName = null;

      if (isGroup) {
        groupSubject = CustomerModel.sanitizeDisplayName(chat.name || chat.displayName || null, null, jid);
        if (groupSubject) {
          groupSubjectCache.set(jid, groupSubject);
          displayName = groupSubject;
        } else if (socket) {
          this.fetchAndStoreGroupMetadata(socket, salespersonId, jid).catch(() => {});
        }
      } else {
        displayName = CustomerModel.sanitizeDisplayName(chat.displayName || chat.name || null, cleanPhone, jid);
      }

      try {
        // Initial import in progress: chat metadata may update existing customers only, never create rows
        // selectedJids (the capped first-connection customers) may create rows; everyone else may not
        if (importLocked && !importState.selected.has(jid) && !(await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, jid))) continue;

        const customer = await CustomerModel.upsert({
          salespersonId,
          whatsappId: jid,
          phoneNumber: cleanPhone,
          displayName,
          contactType: isGroup ? 'group' : 'individual',
          groupSubject,
        });

        if (customer) {
          await ConversationModel.findOrCreate(salespersonId, customer.id);
          if (displayName || groupSubject) {
            messageEvents.emit('customer:updated', {
              type: 'customer_updated',
              salespersonId,
              customerId: customer.id,
              data: customer,
              timestamp: new Date().toISOString(),
            });
          }
        }
      } catch (err) {
        // Silently continue
      }
    }
  }

  /**
   * Process Baileys 'contacts.upsert' and 'contacts.update' events
   * @param {Object} context
   * @param {Array} contacts
   */
  static async handleContactsUpsert(context, contacts) {
    if (!Array.isArray(contacts)) return;
    const { salespersonId } = context;
    // Names are cached even when the import gate skips creating a row, so later messages show the saved name
    this.rememberContactHints(salespersonId, contacts);
    const importState = await this._initialImportState(salespersonId);
    const importLocked = importState.locked;

    for (const contact of contacts) {
      if (!contact || !contact.id || contact.id === 'status@broadcast') continue;
      const jid = contact.id;
      const isGroup = jid.endsWith('@g.us');
      const isLid = jid.endsWith('@lid');

      let cleanPhone = null;
      if (!isGroup) {
        if (contact.phoneNumber) {
          cleanPhone = extractCleanPhone(contact.phoneNumber);
        } else if (!isLid) {
          cleanPhone = extractCleanPhone(jid);
        }
      }

      if (contact.lid && (contact.phoneNumber || (!isLid && jid))) {
        const pnJid = contact.phoneNumber || jid;
        await reconcileVerifiedMapping(salespersonId, contact.lid, pnJid);
      }

      // Priority: contact.name > contact.verifiedName > contact.notify
      const rawName = contact.name || contact.verifiedName || contact.notify || null;
      const displayName = CustomerModel.sanitizeDisplayName(rawName, cleanPhone, jid);

      if (displayName || cleanPhone) {
        try {
          const lidJid = isLid ? jid : (contact.lid || null);

          // 1. Resolve against verified identifiers BEFORE upserting, so one person never gets two rows
          const identity = isGroup ? null : await resolveContactIdentity(salespersonId, { jid, lidJid, cleanPhone });

          if (identity?.ambiguous) {
            // Identifiers point at several rows (possibly conflicting): write nothing, create nothing
            continue;
          }

          if (identity?.keyedElsewhere) {
            // Same person already keyed by its phone JID: only fill names, never re-key
            await reconcileCandidateNames(salespersonId, [identity.row], displayName, cleanPhone);
            continue;
          }

          // Initial import in progress: contact metadata may fill existing customers only, never create rows
          // selectedJids (the capped first-connection customers) may create rows; everyone else may not
          if (importLocked && !importState.selected.has(jid) && !identity?.row) {
            // Gate: no new row, but a saved name still reaches an existing customer right away
            await this.applyContactNameToExisting(salespersonId, { jid, lidJid, cleanPhone, displayName });
            continue;
          }

          const customer = await CustomerModel.upsert({
            salespersonId,
            whatsappId: jid,
            phoneNumber: cleanPhone,
            displayName,
            displayNameSource: 'contact',
            contactType: isGroup ? 'group' : 'individual',
            lidJid,
          });

          // 2. Reconcile unnamed rows that share a verified identifier but a different JID key
          if (identity?.candidates?.length) {
            await reconcileCandidateNames(salespersonId, identity.candidates, displayName, cleanPhone);
          }

          if (displayName && cleanPhone) {
            const reconciled = await CustomerModel.updateDisplayNameByPhone(salespersonId, cleanPhone, displayName);
            if (reconciled && (!customer || reconciled.id !== customer.id)) {
              messageEvents.emit('customer:updated', {
                type: 'customer_updated',
                salespersonId,
                customerId: reconciled.id,
                data: reconciled,
                timestamp: new Date().toISOString(),
              });
            }
          }

          if (customer) {
            await ConversationModel.findOrCreate(salespersonId, customer.id);
            if (displayName) {
              messageEvents.emit('customer:updated', {
                type: 'customer_updated',
                salespersonId,
                customerId: customer.id,
                data: customer,
                timestamp: new Date().toISOString(),
              });
            }
          }
        } catch (err) {
          identityDiagnostic('contact_upsert_failed', { code: err.code || 'unknown' });
        }
      }
    }
  }

  /**
   * Process Baileys 'groups.upsert' and 'groups.update' events
   * @param {Object} context
   * @param {Array} groups
   */
  static async handleGroupsUpdate(context, groups) {
    if (!Array.isArray(groups)) return;
    const { salespersonId } = context;

    for (const group of groups) {
      if (!group || !group.id || !group.id.endsWith('@g.us')) continue;
      const groupJid = group.id;
      const groupSubject = CustomerModel.sanitizeDisplayName(group.subject, null, groupJid);

      if (groupSubject) {
        groupSubjectCache.set(groupJid, groupSubject);
        try {
          const updated = await CustomerModel.updateGroupSubject(salespersonId, groupJid, groupSubject);
          if (updated) {
            console.log(
              `[Identity Resolution][${groupJid}] Updated group subject: "${groupSubject}"`
            );
            messageEvents.emit('customer:updated', {
              type: 'customer_updated',
              salespersonId,
              customerId: updated.id,
              data: updated,
              timestamp: new Date().toISOString(),
            });
          }
        } catch (err) {
          console.warn('[MessageHandler] Error handling group update:', err.message);
        }
      }
    }
  }

  /**
   * Process Baileys 'lid-mapping.update' event
   * @param {Object} context
   * @param {Object} mapping { lid, pn }
   */
  static async handleLidMappingUpdate(context, mapping) {
    if (!mapping || !mapping.lid || !mapping.pn) return;
    const { salespersonId } = context;

    console.log(
      `[Identity Resolution] Received lid-mapping.update: LID ${mapping.lid} -> Phone ${mapping.pn}`
    );

    await reconcileVerifiedMapping(salespersonId, mapping.lid, mapping.pn);

    // If an existing customer has this LID as their whatsapp_id, link their phone number
    const cleanPhone = extractCleanPhone(mapping.pn);
    if (cleanPhone) {
      try {
        const lidCustomer = await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, mapping.lid);
        if (lidCustomer && !lidCustomer.phone_number) {
          await CustomerModel.upsert({
            salespersonId,
            whatsappId: mapping.lid,
            phoneNumber: cleanPhone,
            displayName: lidCustomer.display_name,
            displayNameSource: lidCustomer.display_name_source || 'contact',
            contactType: 'individual',
            lidJid: mapping.lid,
          });
        }
      } catch (err) {
        // Continue
      }
    }
  }

  /**
   * Access the message events bus
   */
  static getEventBus() {
    return messageEvents;
  }

  static parseHistoricalTimestampMs(rawTs, options) {
    return parseHistoricalTimestampMs(rawTs, options);
  }

  static extractTimestampMs(rawTs, options) {
    return extractTimestampMs(rawTs, options);
  }

  static getHistorySyncHours() {
    return getHistorySyncHours();
  }

  static getHistorySyncMode() {
    return getHistorySyncMode();
  }

  static getHistoryBatchSize() {
    return getHistoryBatchSize();
  }
}

MessageHandler.liveRetryBaseMs = 2000;
MessageHandler._resolveDirectCustomerForMessage = resolveDirectCustomerForMessage;
MessageHandler._reconcileVerifiedMapping = reconcileVerifiedMapping;
MessageHandler._messageEvents = messageEvents;

// Pure helpers exposed for focused unit tests (no I/O)
MessageHandler.unwrapMessageContent = unwrapMessageContent;
MessageHandler.liveMessagePayload = liveMessagePayload;

// Test accessors (pure helpers; no behaviour of their own)
MessageHandler.buildMediaDescriptor = buildMediaDescriptor;
MessageHandler.sessionContactHint = (salespersonId, jid) => getSessionState(salespersonId).contactsByJid.get(jid) || null;
MessageHandler.initialImportLockExpired = initialImportLockExpired;

module.exports = MessageHandler;
