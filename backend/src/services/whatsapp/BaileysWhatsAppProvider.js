const fs = require('fs');
const path = require('path');
const pino = require('pino');
const baileys = require('@whiskeysockets/baileys');
const WhatsAppProvider = require('./WhatsAppProvider');
const { useEncryptedAuthState } = require('./encryptedAuthState');
const { getCoordinator, removeCoordinator, flushAllCoordinators } = require('./AuthPersistenceCoordinator');
const MessageHandler = require('./MessageHandler');
const { durableSyncCoordinator } = require('./DurableSyncCoordinator');
const HistorySyncJobModel = require('../../models/historySyncJobModel');
const WhatsAppSessionModel = require('../../models/whatsappSessionModel');
const WhatsAppAuthModel = require('../../models/whatsappAuthModel');
const SalespersonModel = require('../../models/salespersonModel');
const db = require('../../config/db');
const perfLogger = require('../../utils/perfLogger');
const { opaqueAccountId, elapsedSince } = require('./syncDiagnostics');
// Accurate sync states; 'delayed' is shown after this long without any history event (recovery timeout unchanged).
const HISTORY_DELAYED_STATUS_MS = 30000;
const liveDiag = require('../../utils/liveDiagnostics');
const syncHealth = require('./syncHealth');
const config = require('../../config/env');
const { LeaseRetryScheduler } = require('./LeaseRetryScheduler');

const makeWASocket = baileys.default || baileys.makeWASocket;
const { DisconnectReason, Browsers, fetchLatestWaWebVersion, DEFAULT_CONNECTION_CONFIG, proto } = baileys;
const HistorySyncType = proto?.HistorySync?.HistorySyncType || {};

// Max automated network reconnection attempts before marking session Disconnected/Error
const MAX_RECONNECT_ATTEMPTS = 5;
// Max consecutive 515 restartRequired transitions per pairing attempt to prevent infinite loops
const MAX_RESTART_REQUIRED_ATTEMPTS = 5;
// Shared module-level WhatsApp Web version cache & single-flight state across provider instances
const DEFAULT_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FALLBACK_VERSION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes when using fallback
// WhatsApp Web rejects an outdated client version during the websocket handshake with 405
const VERSION_REJECTED_STATUS = 405;
// Bounded wait for a fresh supported-version lookup after a 405 (the normal lookup waits only versionTimeoutMs)
const FORCED_VERSION_LOOKUP_TIMEOUT_MS = 5000;
let sharedVersionCache = null;
let inFlightVersionLookup = null;

/**
 * Validates a resolver response. Only a well-formed, self-reported latest revision counts as remote; anything else is
 * rejected so the caller uses the installed fallback and never reports it as a successful remote resolution.
 */
function validateWaVersionResponse(res) {
  if (!res || res.isLatest !== true || !Array.isArray(res.version) || res.version.length !== 3) {
    return { ok: false, reason: 'invalid version response' };
  }
  const [major, minor, revision] = res.version;
  if (![major, minor, revision].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return { ok: false, reason: 'non-integer version tuple' };
  }
  if (major !== 2 || minor !== 3000 || revision <= 0) {
    return { ok: false, reason: 'unexpected version tuple' };
  }
  return { ok: true, version: [major, minor, revision] };
}

function getSupportedBaileysFallbackVersion() {
  const ver = DEFAULT_CONNECTION_CONFIG?.version;
  return Array.isArray(ver) && ver.length === 3 ? [...ver] : null;
}

/**
 * BaileysWhatsAppProvider
 * Production QR-based WhatsApp Web multi-device connection adapter.
 * Uses authenticated encryption at rest (AES-256-GCM) for all session credentials.
 */
const RECOVERY_WAIT_TIMED_OUT = Symbol('recoveryWaitTimedOut');

class BaileysWhatsAppProvider extends WhatsAppProvider {
  constructor(options = {}) {
    super('baileys');
    this.isDemo = false;
    this.hasManagedPersistence = true;
    // Bounded retries for sessions whose recovery was blocked by a live lease (cancelled on disconnect/purge/shutdown)
    this._recovering = new Set(); // salespersons with a recovery attempt in flight
    this._recoveryPassDone = false; // true once the boot-time recovery pass has finished
    this._leaseRetry = new LeaseRetryScheduler({
      onGiveUp: () => console.warn('[Baileys] Lease-blocked session recovery gave up after maximum retries (will retry on next restart).'),
    });
    this.storageRoot =
      options.storageRoot ||
      (process.env.WA_SESSION_STORAGE_DIR
        ? path.resolve(process.env.WA_SESSION_STORAGE_DIR)
        : path.resolve(__dirname, '../../../storage/sessions'));

    // In-memory active socket sessions: Map<salespersonId, SessionContext>
    this.activeSessions = new Map();
    // Diagnostics only (PERF_DIAGNOSTICS=true): periodic session snapshot, no-op otherwise
    this._diagTimer = liveDiag.startSnapshotTimer(() => this._collectLiveDiagnostics());
    // Single-flight connection initialization lock per salesperson: Map<salespersonId, Promise>
    this.pendingConnections = new Map();
    // Per-salesperson sequential DB metadata persistence state: Map<salespersonId, Object>
    this.dbSyncQueues = new Map();

    // Injectable adapters (defaulting to real Baileys & encrypted auth) for clean verification
    this.makeSocketFn = options.makeSocketFn || makeWASocket;
    // Primary resolver: live WhatsApp Web revision (sw.js client_revision). Baileys' master constant is not used.
    this.fetchVersionFn = options.fetchVersionFn || fetchLatestWaWebVersion;
    this.useAuthStateFn = options.useAuthStateFn || useEncryptedAuthState;
    this.versionCacheTtlMs = options.versionCacheTtlMs ?? DEFAULT_VERSION_CACHE_TTL_MS;
    this.fallbackVersionCacheTtlMs = options.fallbackVersionCacheTtlMs ?? FALLBACK_VERSION_CACHE_TTL_MS;
    this.sessionLeaseMs = options.sessionLeaseMs ?? null;
    this.versionTimeoutMs = options.versionTimeoutMs ?? 1000;
    this.forcedVersionTimeoutMs = options.forcedVersionTimeoutMs ?? FORCED_VERSION_LOOKUP_TIMEOUT_MS;
    // Bounded wait for the first history event after open; late history still recovers.
    const envWait = parseInt(process.env.WA_HISTORY_WAIT_TIMEOUT_MS || '', 10);
    this.historyWaitTimeoutMs = options.historyWaitTimeoutMs ?? (Number.isFinite(envWait) && envWait >= 0 ? envWait : 15 * 60 * 1000);
    this.initialQRWaitMs = options.initialQRWaitMs ?? 250;
    // Upper bound for recovery joining an in-flight connect; a stalled account must not block startup
    this.recoveryPendingWaitMs = options.recoveryPendingWaitMs ?? 10000;
    this.useSharedVersionCache = options.useSharedVersionCache !== false;
    this.historySyncMode = (options.historySyncMode || config.historySync?.mode || 'recent').toLowerCase() === 'compatibility'
      ? 'compatibility'
      : 'recent';

    // Redacted error-only logger so protocol failures are observable without leaking keys or QR payloads
    this.logger = pino({
      level: 'error',
      redact: {
        paths: ['creds', 'keys', '*.creds', '*.keys', 'qr', 'pairingCode', 'noiseKey', 'signedIdentityKey'],
        censor: '[REDACTED]',
      },
    });

    // Instance mirror for backward compatibility
    this.cachedVersion = null;

    // Durable history jobs resolve their salesperson's live session context at execution time.
    durableSyncCoordinator.setHandlers({
      resolveSessionContext: (salespersonId) => this._resolveDurableSessionContext(salespersonId),
    });
  }

  /**
   * Starts the bounded wait for the first history event. Expiry reports the real state instead of 'pending' forever.
   */
  /** Emits an accurate per-account sync state to the UI (no misleading pending text). */
  _setSyncStatus(sessionContext, status, salespersonId) {
    if (!sessionContext || sessionContext.cancelled || sessionContext.syncStatus === status) return;
    sessionContext.syncStatus = status;
    MessageHandler.getEventBus().emit('connection:status', {
      type: 'connection_status',
      salespersonId,
      status: sessionContext.status || 'Connected',
      syncStatus: status,
      timestamp: new Date().toISOString(),
    });
  }

  _armDelayedHistoryStatus(sessionContext, salespersonId) {
    if (sessionContext.historyDelayTimer) clearTimeout(sessionContext.historyDelayTimer);
    sessionContext.historyDelayTimer = setTimeout(() => {
      sessionContext.historyDelayTimer = null;
      if (sessionContext.historyReceivedAt || sessionContext.historySyncCompleted || sessionContext.cancelled) return;
      this._setSyncStatus(sessionContext, 'Waiting for history (delayed)', salespersonId);
    }, HISTORY_DELAYED_STATUS_MS);
    if (typeof sessionContext.historyDelayTimer.unref === 'function') sessionContext.historyDelayTimer.unref();
  }

  /**
   * Automatic recovery after reconnect exhaustion (D-11): capped exponential backoff with +/-20% jitter
   * (15 s doubling, 5 min cap). Uses stored credentials only; never clears auth and never runs for logout,
   * revoked ownership or explicit disconnect (those paths do not reach this code or cancel the timer).
   */
  _scheduleExhaustedRecovery(sessionContext, salespersonId) {
    const attempt = (sessionContext.recoveryAttempts || 0) + 1;
    sessionContext.recoveryAttempts = attempt;
    const base = Math.min(15000 * Math.pow(2, attempt - 1), 5 * 60 * 1000);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    sessionContext.message = `Automatic recovery scheduled in ${Math.round(delay / 1000)}s (attempt ${attempt}).`;
    perfLogger.logPerf('wa.connection.recovery_scheduled', { salespersonId, attempt, delayMs: delay });
    clearTimeout(sessionContext.reconnectTimer);
    sessionContext.reconnectTimer = setTimeout(async () => {
      if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
        return;
      }
      sessionContext.reconnectAttempts = 0;
      sessionContext.status = 'Connecting';
      sessionContext.message = `Automatic recovery attempt ${attempt}: reconnecting with stored credentials...`;
      perfLogger.logPerf('wa.connection.recovery_attempt', { salespersonId, attempt });
      try {
        this.disposeSocket(sessionContext);
        await this.spawnSocket(sessionContext);
      } catch (err) {
        // Failed to start a socket: keep recovering (the next attempt has a longer delay)
        if (!sessionContext.cancelled && this.activeSessions.get(salespersonId) === sessionContext) {
          perfLogger.logPerf('wa.connection.recovery_failed', { salespersonId, attempt, code: err?.code || 'unknown' });
          this._scheduleExhaustedRecovery(sessionContext, salespersonId);
        }
      }
    }, delay);
  }

  /**
   * Diagnostic only: records whether Baileys' event buffer is active at socket open. No flush is performed.
   * Baileys buffers messages.upsert for live notify messages as well as history while it awaits the offline or
   * history notification (buffer-hold cause D-01), so live messages can be delayed by Baileys, not by this app.
   * An open-time flush would bypass Baileys' buffering contract, so none is done here.
   */
  _logBufferStateAtOpen(sessionContext, salespersonId) {
    try {
      this._ensureSyncObservers(sessionContext);
      perfLogger.logPerf('wa.history.buffer_state_at_open', {
        acct: opaqueAccountId(salespersonId),
        buffering: sessionContext.socket?.ev?.isBuffering?.() === true,
        sinceOpenMs: 0,
      });
    } catch {
      // diagnostics must never affect the connection
    }
  }

  /**
   * Read-only sync observers for one socket generation (checkpoint E). Diagnostics only: nothing here flushes
   * Baileys buffers. The buffer sampler runs only while history is pending, is bounded, and is cancelled on
   * teardown. The offline observer adds a read-only listener on the websocket.
   */
  _ensureSyncObservers(sessionContext) {
    if (!sessionContext) return;
    const socket = sessionContext.socket;
    if (!socket) return;
    if (sessionContext._syncObservedSocket !== socket) {
      this._stopSyncObservers(sessionContext);
      sessionContext._syncObservedSocket = socket;
      sessionContext._offlineNotifications = 0;
      sessionContext._offlineDetach = syncHealth.observeOfflineNotifications(socket.ws, (n) => {
        sessionContext._offlineNotifications = (sessionContext._offlineNotifications || 0) + n;
      });
    }
    const pending = sessionContext.historySyncCompleted !== true;
    if (pending && !sessionContext._bufferSampler && process.env.WA_BUFFER_SAMPLING !== 'false') {
      sessionContext._bufferSampler = new syncHealth.BufferHoldSampler(socket).start();
    } else if (!pending && sessionContext._bufferSampler && sessionContext._bufferSampler.running) {
      sessionContext._lastBufferSummary = sessionContext._bufferSampler.stop('history_completed').summary();
      sessionContext._bufferSampler = null;
    }
  }

  _stopSyncObservers(sessionContext) {
    if (!sessionContext) return;
    try { sessionContext._offlineDetach?.(); } catch { /* observer teardown must not throw */ }
    sessionContext._offlineDetach = null;
    sessionContext._syncObservedSocket = null;
    if (sessionContext._bufferSampler) {
      try {
        sessionContext._lastBufferSummary = sessionContext._bufferSampler.stop('teardown').summary();
      } catch { /* sampler teardown must not throw */ }
      sessionContext._bufferSampler = null;
    }
  }

  /** Bounded sync-state snapshot for diagnostics: enums, counters and sampled estimates only. */
  _syncStateSnapshot(ctx) {
    const transportOpen = this._transportState(ctx.socket) === 'open';
    const authDurable = syncHealth.authDurableFromCoordinator(ctx.authState?.coordinator);
    const state = syncHealth.deriveSyncState({
      transportOpen,
      authDurable,
      historySyncCompleted: ctx.historySyncCompleted === true,
      listenerRegistered: ctx.listenerRegistered === true,
      socketCurrent: Boolean(ctx.socket) && (typeof ctx.isSocketCurrent !== 'function' || ctx.isSocketCurrent()),
      degradedReasons: Number(ctx.reconnectAttempts || 0) > 0 && ctx.status !== 'Connected' ? ['reconnecting'] : [],
    });
    const bufferSummary = ctx._bufferSampler ? ctx._bufferSampler.summary() : (ctx._lastBufferSummary || null);
    return {
      syncState: state.state,
      transportConnected: state.transportConnected,
      authDurable: state.authDurable,
      historyPending: state.historyPending,
      monitoringActive: state.monitoringActive,
      degradedReasons: state.degradedReasons.join(',') || undefined,
      accountSyncCounter: syncHealth.readAccountSyncCounter(ctx.authState?.state?.creds),
      offlineNotifications: ctx._offlineNotifications || 0,
      bufferEstHoldMsP50: bufferSummary?.estHoldMsP50 ?? null,
      bufferEstHoldMsMax: bufferSummary?.estHoldMsMax ?? null,
      bufferSamples: bufferSummary?.samples ?? 0,
      bufferResolutionMs: bufferSummary?.resolutionMs ?? null,
    };
  }

  /** Clears both history timers. Called on every teardown so stale callbacks cannot run. */
  _clearHistoryTimers(sessionContext) {
    if (!sessionContext) return;
    this._stopSyncObservers(sessionContext);
    if (sessionContext.historyDelayTimer) clearTimeout(sessionContext.historyDelayTimer);
    if (sessionContext.historyTimer) clearTimeout(sessionContext.historyTimer);
    sessionContext.historyDelayTimer = null;
    sessionContext.historyTimer = null;
  }

  _armHistoryTimeout(sessionContext) {
    if (sessionContext.historyTimer) clearTimeout(sessionContext.historyTimer);
    sessionContext.historyTimer = null;
    if (!(this.historyWaitTimeoutMs > 0) || sessionContext.historyReceivedAt) return;
    const timer = setTimeout(() => {
      sessionContext.historyTimer = null;
      this._onHistoryWaitTimeout(sessionContext).catch(() => {});
    }, this.historyWaitTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    sessionContext.historyTimer = timer;
  }

  async _onHistoryWaitTimeout(sessionContext) {
    const { salespersonId } = sessionContext;
    if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) return;
    if (sessionContext.historyReceivedAt || sessionContext.historySyncCompleted) return;
    const status = 'No history received (timed out)';
    const progress = {
      historyCoverage: 'unknown',
      historySyncCompleted: false,
      error: 'No history sync event received within the wait window',
      lastSyncAt: new Date().toISOString(),
    };
    sessionContext.syncStatus = status;
    perfLogger.logPerf('wa.history.wait_timeout', { salespersonId, waitMs: this.historyWaitTimeoutMs });
    await WhatsAppSessionModel.updateSyncStatus(salespersonId, status, progress).catch(() => {});
    await MessageHandler.markInitialSelectionTimedOut(salespersonId).catch(() => {});
    MessageHandler.getEventBus().emit('sync:progress', {
      type: 'sync_progress',
      salespersonId,
      status,
      historySyncCompleted: false,
      historyCoverage: 'unknown',
      progress,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Live, per-salesperson context for durable history jobs (null when no session is active).
   * The socket is informational only: durable writes are fenced in PostgreSQL by account epoch and paired JID.
   */
  _resolveDurableSessionContext(salespersonId) {
    const session = this.activeSessions.get(salespersonId);
    if (!session || session.cancelled) return null;
    return {
      salespersonId: session.salespersonId,
      salespersonName: session.salespersonName,
      salespersonPhone: session.salespersonPhone,
      socket: session.socket || null,
      socketGeneration: session.socketGeneration ?? null,
      accountEpoch: Number(session.accountEpoch || 1),
      pairedJid: session.pairedJid || session.authState?.state?.creds?.me?.id || null,
      getPairedJid: () => session.pairedJid || session.authState?.state?.creds?.me?.id || null,
      isSocketCurrent: () => this.activeSessions.get(salespersonId) === session && !session.cancelled,
    };
  }

  static resetSharedVersionCache() {
    sharedVersionCache = null;
    inFlightVersionLookup = null;
  }

  /**
   * Evaluates whether a Baileys HistorySyncNotification syncType is allowed under the active policy.
   * Uses proto.HistorySync.HistorySyncType enum rather than opaque numeric constants.
   * @param {number|null|undefined} syncType
   * @param {'recent'|'compatibility'} [mode='recent']
   * @returns {boolean}
   */
  static isAllowedHistorySyncType(syncType, mode = 'recent') {
    if (syncType === HistorySyncType.INITIAL_STATUS_V3) {
      return false;
    }

    if (mode === 'compatibility') {
      return (
        syncType === HistorySyncType.INITIAL_BOOTSTRAP ||
        syncType === HistorySyncType.RECENT ||
        syncType === HistorySyncType.PUSH_NAME ||
        syncType === HistorySyncType.NON_BLOCKING_DATA ||
        syncType === HistorySyncType.FULL ||
        syncType === HistorySyncType.ON_DEMAND
      );
    }

    // Default 'recent' policy: only bootstrap, recent chunks, push names & identity/LID mappings
    return (
      syncType === HistorySyncType.INITIAL_BOOTSTRAP ||
      syncType === HistorySyncType.RECENT ||
      syncType === HistorySyncType.PUSH_NAME ||
      syncType === HistorySyncType.NON_BLOCKING_DATA
    );
  }

  /**
   * Returns socket-level Baileys history sync configuration derived from active history mode
   */
  getHistorySocketConfig() {
    const mode = this.historySyncMode || 'recent';
    const syncFullHistory = mode === 'compatibility';
    return {
      mode,
      syncFullHistory,
      shouldSyncHistoryMessage: (historyNotification) => {
        const syncType = historyNotification?.syncType;
        const accepted = BaileysWhatsAppProvider.isAllowedHistorySyncType(syncType, mode);
        if (!accepted) {
          perfLogger.logPerf('wa.history.payload_rejected', {
            historySyncMode: mode,
            syncType: syncType ?? null,
          });
        }
        return accepted;
      },
    };
  }

  /**
   * Warm up shared WhatsApp Web version cache non-blockingly at server boot
   */
  warmVersionCache() {
    const cacheEntry = this.useSharedVersionCache ? sharedVersionCache : this._instanceVersionCache;
    if (cacheEntry && Date.now() - cacheEntry.fetchedAt < cacheEntry.ttlMs) {
      return Promise.resolve(cacheEntry.version);
    }
    return this._refreshVersionSingleFlight().catch(() => getSupportedBaileysFallbackVersion());
  }

  /**
   * Single-flight lookup of the live WhatsApp Web version, bounded by timeoutMs. A valid self-reported remote revision
   * is cached as 'remote'. Failed, timed-out or invalid responses resolve to the installed Baileys default and are
   * cached under a fallback source, never reported as remote.
   */
  async _refreshVersionSingleFlight(timeoutMs = this.versionTimeoutMs) {
    if (this.useSharedVersionCache && inFlightVersionLookup) {
      return inFlightVersionLookup;
    }
    if (!this.useSharedVersionCache && this._inFlightVersionLookup) {
      return this._inFlightVersionLookup;
    }

    const lookupStart = Date.now();
    const run = (async () => {
      let timeoutId = null;
      try {
        // Promise.resolve().then keeps the call asynchronous, so 'run' is assigned before the finally block executes.
        const versionPromise = Promise.resolve().then(() =>
          this.fetchVersionFn({ signal: AbortSignal.timeout(timeoutMs) })
        );
        const timeoutPromise = new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Version lookup timeout')), timeoutMs);
        });

        const res = await Promise.race([versionPromise, timeoutPromise]);
        const validated = validateWaVersionResponse(res);
        if (!validated.ok) throw new Error(validated.reason);

        this._commitVersionEntry({ version: validated.version, fetchedAt: Date.now(), ttlMs: this.versionCacheTtlMs, source: 'remote' });
        this._lastVersionLookupError = null;
        perfLogger.logPerf('wa.version.lookup', {
          versionLookupDurationMs: Date.now() - lookupStart,
          versionCacheHit: false,
          source: 'remote',
          fallbackUsed: false,
        });
        return validated.version;
      } catch (err) {
        const fallbackVersion = getSupportedBaileysFallbackVersion();
        this._lastVersionLookupError = String(err?.message || 'unknown').slice(0, 160);
        this._commitVersionEntry({ version: fallbackVersion, fetchedAt: Date.now(), ttlMs: this.fallbackVersionCacheTtlMs, source: 'baileys_default_fallback' });

        perfLogger.logPerf('wa.version.lookup', {
          versionLookupDurationMs: Date.now() - lookupStart,
          versionCacheHit: false,
          source: 'baileys_default_fallback',
          fallbackUsed: true,
          error: this._lastVersionLookupError,
        });
        return fallbackVersion;
      } finally {
        clearTimeout(timeoutId);
        // Clear only the pointer that still refers to this run, so a fresh forced lookup is never overwritten
        if (this.useSharedVersionCache) {
          if (inFlightVersionLookup === run) inFlightVersionLookup = null;
        } else if (this._inFlightVersionLookup === run) {
          this._inFlightVersionLookup = null;
        }
      }
    })();

    if (this.useSharedVersionCache) inFlightVersionLookup = run;
    else this._inFlightVersionLookup = run;

    return run;
  }

  /** Stores a resolved version in the shared (or instance) cache. */
  _commitVersionEntry(entry) {
    if (this.useSharedVersionCache) sharedVersionCache = entry;
    this._instanceVersionCache = entry;
    this.cachedVersion = entry.version;
  }

  /**
   * Fetch and cache latest Baileys WhatsApp Web protocol version
   */
  async getLatestVersion() {
    // Honor explicit instance override (e.g. if set directly in unit tests)
    const activeCache = this.useSharedVersionCache ? sharedVersionCache : this._instanceVersionCache;
    if (this.cachedVersion && !activeCache) {
      perfLogger.logPerf('wa.version.lookup', {
        versionLookupDurationMs: 0,
        versionCacheHit: true,
        source: 'instance_cache',
      });
      return this.cachedVersion;
    }

    if (activeCache && Array.isArray(activeCache.version)) {
      const ageMs = Date.now() - activeCache.fetchedAt;
      if (ageMs < activeCache.ttlMs) {
        perfLogger.logPerf('wa.version.lookup', {
          versionLookupDurationMs: 0,
          versionCacheHit: true,
          source: activeCache.source || 'shared_cache',
        });
        return activeCache.version;
      }

      // Expired cache: return stale cached version immediately without stalling QR, refresh in background
      this._refreshVersionSingleFlight().catch(() => {});
      perfLogger.logPerf('wa.version.lookup', {
        versionLookupDurationMs: 0,
        versionCacheHit: true,
        source: 'stale_cache_revalidating',
      });
      return activeCache.version;
    }

    return this._refreshVersionSingleFlight();
  }

  /** Drops the cached version so the next connect performs a fresh supported-version lookup. */
  invalidateVersionCache() {
    sharedVersionCache = null;
    inFlightVersionLookup = null;
    this._instanceVersionCache = null;
    this._inFlightVersionLookup = null;
    this.cachedVersion = null;
  }

  /** Source of the cached version: 'remote', 'baileys_fallback', 'baileys_default_fallback' or 'unknown'. */
  _currentVersionSource() {
    const entry = this.useSharedVersionCache ? sharedVersionCache : this._instanceVersionCache;
    return entry?.source || 'unknown';
  }

  /**
   * Handles a 405 close (WhatsApp rejected the client version): invalidates the cache, performs one bounded fresh lookup
   * and reports whether a newer supported version exists. Returns true when there is none, so the reconnect path
   * stops instead of repeating an identical rejected attempt.
   */
  async _handleVersionRejected(sessionContext, salespersonId) {
    const rejectedKey = sessionContext.lastVersionKey || null;
    if (!sessionContext.rejectedVersionKeys) sessionContext.rejectedVersionKeys = new Set();
    if (rejectedKey) sessionContext.rejectedVersionKeys.add(rejectedKey);

    this.invalidateVersionCache();
    let freshVersion = null;
    try {
      freshVersion = await this._refreshVersionSingleFlight(this.forcedVersionTimeoutMs);
    } catch {
      freshVersion = null;
    }
    const freshKey = Array.isArray(freshVersion) ? freshVersion.join('.') : null;
    const source = this._currentVersionSource();
    const noNewVersion = !freshKey || source !== 'remote' || sessionContext.rejectedVersionKeys.has(freshKey);

    perfLogger.logPerf('wa.connection.rejected_405', {
      salespersonId,
      statusCode: VERSION_REJECTED_STATUS,
      rejectedVersion: rejectedKey,
      selectedVersion: freshKey,
      versionSource: source,
      versionLookupError: this._lastVersionLookupError || null,
      noNewVersion,
    });
    return noNewVersion;
  }

  supportsQRRefresh() {
    return true;
  }

  /**
   * Get session storage directory for a specific salesperson
   * @param {string} salespersonId
   * @returns {string}
   */
  getSessionDir(salespersonId) {
    return path.join(this.storageRoot, salespersonId);
  }

  _isDbLeaseRequired() {
    return Boolean(db.getStatus().connected || config.env === 'production' || process.env.DB_REQUIRE_REAL === 'true');
  }

  _getEffectiveSessionLeaseMs() {
    return this.sessionLeaseMs ?? config.queues?.sessionLeaseMs ?? 45000;
  }

  async _acquireVerifiedSessionLease(salespersonId) {
    const leaseMs = this._getEffectiveSessionLeaseMs();
    try {
      const leaseRes = await WhatsAppSessionModel.acquireSessionLease(
        salespersonId,
        durableSyncCoordinator.getInstanceId(),
        leaseMs
      );
      if (!leaseRes || leaseRes.acquired !== true) {
        return {
          ok: false,
          errorCode: 'SESSION_LEASE_HELD',
          status: 'Session Owned By Active Worker',
          message: 'WhatsApp session is currently owned by another active worker instance.',
        };
      }
      const expiresAtMs = leaseRes.leaseExpiresAt
        ? new Date(leaseRes.leaseExpiresAt).getTime()
        : Date.now() + leaseMs;
      return {
        ok: true,
        accountEpoch: Number(leaseRes.accountEpoch || 1),
        pairedJid: leaseRes.pairedJid || null,
        leaseExpiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + leaseMs,
      };
    } catch (leaseErr) {
      perfLogger.logPerf('wa.lease.acquire_failed', {
        salespersonId,
        error: leaseErr.message,
      });
      return {
        ok: false,
        errorCode: 'SESSION_LEASE_DB_ERROR',
        status: 'Error',
        message: `Failed to acquire WhatsApp session lease: ${leaseErr.message}`,
      };
    }
  }

  _evictLostOwnershipSession(sessionContext, reasonMessage, errorCode = 'SESSION_LEASE_LOST') {
    if (!sessionContext || sessionContext.cancelled) return;
    const salespersonId = sessionContext.salespersonId;
    sessionContext.cancelled = true; this._clearHistoryTimers(sessionContext);
    clearTimeout(sessionContext.reconnectTimer);
    this._leaseRetry.cancel(salespersonId);
    this._stopSessionLeaseRenewal(sessionContext);
    sessionContext.resolveInitialWait?.({ type: 'lease_lost' });
    sessionContext.syncListenerUnsubscribe?.();
    this.disposeSocket(sessionContext);
    if (this.activeSessions.get(salespersonId) === sessionContext) {
      this.activeSessions.delete(salespersonId);
    }
    this._cancelPendingDatabaseSync(salespersonId);
    MessageHandler.cancelSalespersonQueues?.(salespersonId, errorCode);

    perfLogger.logPerf('wa.lease.lost', {
      salespersonId,
      errorCode,
      reason: reasonMessage,
    });

    MessageHandler.getEventBus().emit('connection:status', {
      type: 'connection_status',
      salespersonId,
      status: 'Error',
      syncStatus: sessionContext.syncStatus || 'Waiting for device pairing',
      qrCode: null,
      qrExpiresAt: null,
      transportConnected: false,
      credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
      durablyPaired: false,
      historySyncCompleted: Boolean(sessionContext.historySyncCompleted),
      errorCode,
      message: reasonMessage,
      timestamp: new Date().toISOString(),
    });
  }

  _armLeaseExpiryCutoff(sessionContext) {
    if (!sessionContext) return;
    if (sessionContext.sessionLeaseExpiryTimer) {
      clearTimeout(sessionContext.sessionLeaseExpiryTimer);
      sessionContext.sessionLeaseExpiryTimer = null;
    }
    if (sessionContext.cancelled || !this._isDbLeaseRequired()) return;
    const remainingMs = Math.max(0, (sessionContext.leaseExpiresAtMs || 0) - Date.now());
    const cutoffTimer = setTimeout(() => {
      if (sessionContext.cancelled) return;
      if (Date.now() >= (sessionContext.leaseExpiresAtMs || 0)) {
        this._evictLostOwnershipSession(
          sessionContext,
          'WhatsApp session ownership lease expired without renewal; stopping obsolete socket.',
          'SESSION_LEASE_EXPIRED'
        );
      }
    }, remainingMs + 5);
    if (typeof cutoffTimer.unref === 'function') {
      cutoffTimer.unref();
    }
    sessionContext.sessionLeaseExpiryTimer = cutoffTimer;
  }

  _startSessionLeaseRenewal(sessionContext) {
    this._stopSessionLeaseRenewal(sessionContext);
    if (!sessionContext?.salespersonId || !this._isDbLeaseRequired()) return;
    const leaseMs = this._getEffectiveSessionLeaseMs();
    if (!sessionContext.leaseExpiresAtMs || sessionContext.leaseExpiresAtMs <= Date.now()) {
      sessionContext.leaseExpiresAtMs = Date.now() + leaseMs;
    }
    this._armLeaseExpiryCutoff(sessionContext);

    const renewEveryMs = Math.max(100, Math.min(15000, Math.floor(leaseMs / 3)));
    const timer = setInterval(async () => {
      if (sessionContext.cancelled || sessionContext._leaseRenewalInFlight) return;
      if (!this._isDbLeaseRequired()) return;
      sessionContext._leaseRenewalInFlight = true;
      try {
        const res = await WhatsAppSessionModel.acquireSessionLease(
          sessionContext.salespersonId,
          durableSyncCoordinator.getInstanceId(),
          leaseMs
        );
        if (!res || res.acquired !== true) {
          this._evictLostOwnershipSession(
            sessionContext,
            'WhatsApp session ownership lost to another worker instance; stopping obsolete socket.',
            'SESSION_LEASE_LOST'
          );
          return;
        }
        if (Number(res.accountEpoch || 1) > Number(sessionContext.accountEpoch || 1)) {
          this._evictLostOwnershipSession(
            sessionContext,
            'WhatsApp session account epoch superseded externally; stopping obsolete socket.',
            'SESSION_EPOCH_SUPERSEDED'
          );
          return;
        }
        const nextExp = res.leaseExpiresAt
          ? new Date(res.leaseExpiresAt).getTime()
          : Date.now() + leaseMs;
        sessionContext.leaseExpiresAtMs = Number.isFinite(nextExp) ? nextExp : Date.now() + leaseMs;
        this._armLeaseExpiryCutoff(sessionContext);
        // Ownership is valid again: replay auth writes deferred while the lease was not held.
        sessionContext.authState?.coordinator?.retryDeferredOwnership?.().catch((err) => {
          perfLogger.logPerf('wa.auth.deferred_retry_failed', { salespersonId: sessionContext.salespersonId, error: err?.message });
        });
      } catch (renewErr) {
        perfLogger.logPerf('wa.lease.renew_failed', {
          salespersonId: sessionContext.salespersonId,
          error: renewErr.message,
        });
        if (Date.now() >= (sessionContext.leaseExpiresAtMs || 0)) {
          this._evictLostOwnershipSession(
            sessionContext,
            `WhatsApp session lease expired after failed renewal (${renewErr.message}); stopping obsolete socket.`,
            'SESSION_LEASE_EXPIRED'
          );
        }
      } finally {
        sessionContext._leaseRenewalInFlight = false;
      }
    }, renewEveryMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    sessionContext.sessionLeaseTimer = timer;
  }

  _stopSessionLeaseRenewal(sessionContext) {
    if (sessionContext?.sessionLeaseTimer) {
      clearInterval(sessionContext.sessionLeaseTimer);
      sessionContext.sessionLeaseTimer = null;
    }
    if (sessionContext?.sessionLeaseExpiryTimer) {
      clearTimeout(sessionContext.sessionLeaseExpiryTimer);
      sessionContext.sessionLeaseExpiryTimer = null;
    }
  }

  /**
   * Helper to safely dispose of a socket and strip listeners
   */
  disposeSocket(sessionContext) {
    this._stopSessionLeaseRenewal(sessionContext);
    if (!sessionContext?.socket) return;
    const sock = sessionContext.socket;
    sessionContext.socket = null;
    sessionContext.listenerRegistered = false;
    try {
      sock.ev?.removeAllListeners?.();
    } catch {
      // Ignore cleanup error
    }
    try {
      sock.end?.();
    } catch {
      // Ignore close error
    }
  }

  /**
   * Check whether a socket & generation still own the salesperson's active session
   */
  /** Diagnostics: one session_snapshot per active salesperson. Reads memory and spool file names only. */
  _collectLiveDiagnostics() {
    if (!liveDiag.isEnabled()) return;
    const { mediaDownloadQueue } = require('./MediaDownloadQueue');
    const { getLiveSpool } = require('./LiveMessageSpool');
    const queueDepth = mediaDownloadQueue.getMetrics().pendingJobs;
    for (const [sp, ctx] of this.activeSessions) {
      const marks = liveDiag.getMarks(sp);
      liveDiag.diag('session_snapshot', {
        sp,
        gen: ctx.socketGeneration,
        connectionGeneration: ctx.socketGeneration,
        accountEpoch: ctx.accountEpoch,
        status: typeof ctx.status === 'string' ? ctx.status.toLowerCase().replace(/\s+/g, '_') : undefined,
        socketPresent: Boolean(ctx.socket),
        transportState: this._transportState(ctx.socket),
        isBuffering: ctx.socket?.ev?.isBuffering?.() === true,
        listenerRegistered: ctx.listenerRegistered === true,
        pendingConnection: this.pendingConnections.has(sp),
        lastUpsertAgeMs: liveDiag.ageMs(marks.lastUpsertAt),
        reconnectAttempt: ctx.reconnectAttempts,
        lastLiveAgeMs: liveDiag.ageMs(marks.lastLiveEventAt),
        lastPersistAgeMs: liveDiag.ageMs(marks.lastPersistAt),
        spoolPending: getLiveSpool().countPending(sp),
        mediaQueueDepth: queueDepth,
        ...this._syncStateSnapshot(ctx),
      });
    }
  }

  /**
   * Transport state from the installed Baileys client wrapper (socket.ws exposes isOpen/isClosing/isClosed).
   * Returns a short enum token only.
   */
  _transportState(socket) {
    if (!socket) return 'no_socket';
    const ws = socket.ws;
    if (!ws) return 'unknown';
    if (ws.isOpen === true) return 'open';
    if (ws.isClosing === true) return 'closing';
    if (ws.isClosed === true) return 'closed';
    return 'unknown';
  }

  /**
   * A session is genuinely healthy only when it is current, unexpired in memory, its socket owns
   * listeners, and the transport is open. The DB 'Connected' flag alone is never sufficient.
   */
  _isHealthySession(ctx) {
    if (!ctx || ctx.cancelled || this.activeSessions.get(ctx.salespersonId) !== ctx) return false;
    const sock = ctx.socket;
    return Boolean(
      sock &&
      ctx.listenerRegistered === true &&
      ctx.status === 'Connected' &&
      ctx.transportConnected === true &&
      sock.ws?.isOpen === true
    );
  }

  isCurrentSocket(sessionContext, socket, generation) {
    if (!sessionContext || sessionContext.cancelled) return false;
    if (this.activeSessions.get(sessionContext.salespersonId) !== sessionContext) return false;
    if (socket && sessionContext.socket && sessionContext.socket !== socket) return false;
    if (generation != null && sessionContext.socketGeneration != null && sessionContext.socketGeneration !== generation) {
      return false;
    }
    return true;
  }

  /**
   * Validate stored credentials integrity (must have keypair structures; empty/partial corruption fails check)
   */
  _hasValidAuthKeyMaterial(authState) {
    const creds = authState?.state?.creds;
    return Boolean(creds && creds.noiseKey && creds.signedIdentityKey);
  }

  /**
   * Initiate a real WhatsApp connection workflow for a salesperson with single-flight protection
   * @param {Object} salesperson
   * @param {Object} [options]
   */
  async initiateConnection(salesperson, options = {}) {
    // Decide the first-connection import selection before any live message can create a customer (non-fatal)
    await MessageHandler.ensureInitialSelectionDecided(salesperson.id).catch((err) =>
      console.warn('[BaileysWhatsAppProvider] Initial customer selection deferred:', err.message)
    );

    const { id: salespersonId } = salesperson;
    const { forceReset = false } = options;

    // Fast path: a genuinely healthy live socket makes repeated connect requests idempotent (no teardown).
    // Explicit reset (forceReset) and non-healthy sessions still fall through to the reconnect path.
    const existing = this.activeSessions.get(salespersonId);
    if (!forceReset && this._isHealthySession(existing)) {
      return {
        success: true,
        status: 'Connected',
        provider: 'baileys',
        isDemo: false,
        isRealConnection: true,
        qrCode: null,
        qrExpiresAt: null,
        syncStatus: existing.syncStatus || 'Waiting for history',
        syncProgress: existing.syncProgress || null,
        transportConnected: existing.transportConnected ?? true,
        credentialsPersisted: existing.credentialsPersisted ?? true,
        durablyPaired: existing.durablyPaired ?? true,
        historySyncCompleted: Boolean(existing.historySyncCompleted),
        message: 'Session is already connected.',
      };
    }

    // Fast path: return valid unexpired pairing QR immediately
    if (!forceReset && existing && existing.status === 'Waiting for QR Scan' && existing.qrCode && !existing.cancelled) {
      const isExpired = existing.qrExpiresAt && Date.now() > new Date(existing.qrExpiresAt).getTime();
      if (!isExpired) {
        return {
          success: true,
          status: 'Waiting for QR Scan',
          provider: 'baileys',
          isDemo: false,
          isRealConnection: false,
          qrCode: existing.qrCode,
          qrExpiresAt: existing.qrExpiresAt,
          syncStatus: existing.syncStatus || 'Waiting for device pairing',
          syncProgress: existing.syncProgress || null,
          transportConnected: false,
          credentialsPersisted: Boolean(existing.credentialsPersisted),
          durablyPaired: false,
          historySyncCompleted: false,
          message: 'Scan the QR code in WhatsApp (Linked Devices) to pair.',
        };
      }
      existing.status = 'QR Expired';
      existing.qrCode = null;
    }

    // Concurrent initialization guard: join existing pending init for normal connect requests
    const inFlight = this.pendingConnections.get(salespersonId);
    if (inFlight && !forceReset) {
      perfLogger.logPerf('wa.connect.duplicate_deduplicated', { salespersonId });
      return inFlight;
    }

    // If an explicit force reset is requested while an init is pending, cancel old init and wait for release
    if (inFlight && forceReset) {
      if (existing) {
        existing.cancelled = true; this._clearHistoryTimers(existing);
        clearTimeout(existing.reconnectTimer);
        existing.resolveInitialWait?.({ type: 'cancelled' });
        this.disposeSocket(existing);
      }
      await inFlight.catch(() => {});
    }

    const initPromise = this._initiateConnectionInternal(salesperson, options).finally(() => {
      if (this.pendingConnections.get(salespersonId) === initPromise) {
        this.pendingConnections.delete(salespersonId);
      }
    });

    this.pendingConnections.set(salespersonId, initPromise);
    return initPromise;
  }

  /**
   * Internal single-flight connection initializer
   * @param {Object} salesperson
   * @param {Object} [options]
   */
  async _initiateConnectionInternal(salesperson, options = {}) {
    const { id: salespersonId, name: salespersonName, phone_number: salespersonPhone } = salesperson;
    const { forceReset = false } = options;

    // Clean up any stale inactive/expired session socket
    const existing = this.activeSessions.get(salespersonId);
    if (existing) {
      existing.cancelled = true; this._clearHistoryTimers(existing);
      clearTimeout(existing.reconnectTimer);
      existing.resolveInitialWait?.({ type: 'superseded' });
      this.disposeSocket(existing);
      if (existing.syncListenerUnsubscribe) {
        existing.syncListenerUnsubscribe();
      }
    }

    const connectRequestedAt = Date.now();
    perfLogger.logPerf('wa.connect.requested', {
      salespersonId,
      connectRequestedAt,
      forceReset: Boolean(forceReset),
    });

    const sessionDir = this.getSessionDir(salespersonId);
    const authLoadStart = Date.now();
    let authInitCalls = 0;

    let accountEpoch = 1;
    let initialLeaseExpiresAtMs = null;

    if (this._isDbLeaseRequired()) {
      const leaseCheck = await this._acquireVerifiedSessionLease(salespersonId);
      if (!leaseCheck.ok) {
        if (leaseCheck.errorCode === 'SESSION_LEASE_DB_ERROR') {
          MessageHandler.getEventBus().emit('connection:status', {
            type: 'connection_status',
            salespersonId,
            status: 'Error',
            syncStatus: 'Waiting for device pairing',
            qrCode: null,
            qrExpiresAt: null,
            transportConnected: false,
            credentialsPersisted: false,
            durablyPaired: false,
            historySyncCompleted: false,
            errorCode: leaseCheck.errorCode,
            message: leaseCheck.message,
            timestamp: new Date().toISOString(),
          });
        }
        return {
          success: false,
          status: leaseCheck.status,
          provider: 'baileys',
          isDemo: false,
          isRealConnection: false,
          qrCode: null,
          qrExpiresAt: null,
          transportConnected: false,
          credentialsPersisted: false,
          durablyPaired: false,
          errorCode: leaseCheck.errorCode,
          message: leaseCheck.message,
        };
      }
      accountEpoch = leaseCheck.accountEpoch;
      initialLeaseExpiresAtMs = leaseCheck.leaseExpiresAtMs;
    }

    // Explicit authorized reset (e.g. Refresh QR): respect lease ownership & fence cleanup strictly by bumped account_epoch
    if (forceReset) {
      if (this._isDbLeaseRequired()) {
        try {
          this._leaseRetry.cancel(salespersonId); // reset: pending lease retries must not resurrect the old account
          const bumped = await WhatsAppSessionModel.bumpAccountEpoch(salespersonId, { clearPairedJid: true });
          accountEpoch = Number(bumped?.accountEpoch);
          if (!Number.isFinite(accountEpoch) || accountEpoch < 2) {
            throw new Error('Invalid account_epoch returned during explicit session reset.');
          }
          await HistorySyncJobModel.quarantineObsoleteJobs(salespersonId, {
            minValidEpoch: accountEpoch,
            reason: 'explicit_reset',
          });
          await WhatsAppAuthModel.clearAllForSalesperson(salespersonId, {
            maxAccountEpoch: accountEpoch - 1,
          });
        } catch (resetErr) {
          const errMessage = `Failed to fence session epoch on explicit reset: ${resetErr.message}`;
          return {
            success: false,
            status: 'Error',
            provider: 'baileys',
            isDemo: false,
            isRealConnection: false,
            qrCode: null,
            qrExpiresAt: null,
            transportConnected: false,
            credentialsPersisted: false,
            durablyPaired: false,
            errorCode: 'EPOCH_BUMP_FAILED',
            message: errMessage,
          };
        }
      } else {
        accountEpoch = (getCoordinator(salespersonId).accountEpoch || 1) + 1;
        await WhatsAppAuthModel.clearAllForSalesperson(salespersonId, {
          maxAccountEpoch: accountEpoch - 1,
        });
      }
      getCoordinator(salespersonId).advanceAccountEpoch(accountEpoch);
      MessageHandler.resetSessionSyncState?.(salespersonId);
      try {
        if (fs.existsSync(sessionDir)) {
          await fs.promises.rm(sessionDir, { recursive: true, force: true });
        }
      } catch (err) {
        console.warn(`[Baileys][${opaqueAccountId(salespersonId)}] Explicit auth disk reset notice:`, err.message);
      }
    }

    // Load encrypted auth state ONCE for normal pairing or reconnection (preserve durable state on DB/decrypt failures)
    let authState;
    try {
      authState = await this.useAuthStateFn(sessionDir, null, salespersonId, {
        accountEpoch,
        writerId: durableSyncCoordinator.getInstanceId(),
      });
      authInitCalls += 1;
    } catch (authLoadErr) {
      perfLogger.logPerf('wa.auth.load_failed', {
        salespersonId,
        code: authLoadErr.code || 'AUTH_LOAD_ERROR',
        error: authLoadErr.message,
      });
      const errMessage = `Failed to load WhatsApp authentication state: ${authLoadErr.message}`;
      MessageHandler.getEventBus().emit('connection:status', {
        type: 'connection_status',
        salespersonId,
        status: 'Error',
        syncStatus: 'Waiting for device pairing',
        qrCode: null,
        qrExpiresAt: null,
        transportConnected: false,
        credentialsPersisted: false,
        durablyPaired: false,
        historySyncCompleted: false,
        message: errMessage,
        timestamp: new Date().toISOString(),
      });
      await this.syncDatabaseState({
        salespersonId,
        status: 'Error',
        provider: 'baileys',
        isDemo: false,
        qrCode: null,
        qrExpiresAt: null,
        message: errMessage,
      }).catch(() => {});
      return {
        success: false,
        status: 'Error',
        provider: 'baileys',
        isDemo: false,
        isRealConnection: false,
        qrCode: null,
        qrExpiresAt: null,
        transportConnected: false,
        credentialsPersisted: false,
        durablyPaired: false,
        errorCode: authLoadErr.code || 'AUTH_LOAD_ERROR',
        message: errMessage,
      };
    }

    // Only reset on verified invalid/incomplete key material; NEVER wipe valid paired creds on reconnect
    if (!this._hasValidAuthKeyMaterial(authState)) {
      perfLogger.logPerf('wa.auth.invalid_reset', { salespersonId });
      try {
        if (typeof authState?.clearSession === 'function') {
          await authState.clearSession();
        }
        authState = await this.useAuthStateFn(sessionDir, null, salespersonId);
        authInitCalls += 1;
      } catch (err) {
        console.warn(`[Baileys][${opaqueAccountId(salespersonId)}] Corrupt auth cleanup notice:`, err.message);
      }
    }

    const hasPairedCreds = Boolean(authState?.state?.creds?.me);
    const authMode = forceReset ? 'explicit_reset' : (hasPairedCreds ? 'reconnect' : 'fresh_pairing');
    const authLoadDurationMs = Date.now() - authLoadStart;

    perfLogger.logPerf('wa.auth.loaded', {
      salespersonId,
      authLoadDurationMs,
      authInitCalls,
      authMode,
    });

    const sessionContext = {
      salespersonId,
      salespersonName,
      salespersonPhone,
      authState,
      socket: null,
      socketGeneration: 0,
      accountEpoch,
      leaseExpiresAtMs: initialLeaseExpiresAtMs,
      // Seed from the per-salesperson DB sync queue: a replacement session must never number its
      // writes below the version already queued, or scheduleDatabaseStateSync drops them as stale.
      stateVersion: this.dbSyncQueues.get(salespersonId)?.latestVersion || 0,
      status: hasPairedCreds ? 'Connecting' : 'Initializing',
      syncStatus: hasPairedCreds ? 'Waiting for history' : 'Waiting for device pairing',
      syncProgress: {
        messagesProcessed: 0,
        customersDiscovered: 0,
        startDate: null,
        endDate: null,
        lastSyncAt: null,
        error: null,
      },
      provider: 'baileys',
      isDemo: false,
      isRealConnection: false,
      transportConnected: false,
      credentialsPersisted: hasPairedCreds,
      durablyPaired: false,
      historySyncCompleted: false,
      credPersistError: null,
      pendingCredsSavePromise: null,
      qrCode: null,
      qrExpiresAt: null,
      reconnectAttempts: 0,
      restartAttempts: 0,
      reconnectTimer: null,
      cancelled: false,
      message: hasPairedCreds
        ? 'Reconnecting WhatsApp session using stored credentials...'
        : 'Initializing real WhatsApp Web connection...',
      onQRAvailable: null,
      resolveInitialWait: null,
      dbSyncStatus: 'idle',
      lastDbSyncError: null,
      syncListenerUnsubscribe: null,
      perfTimings: {
        connectRequestedAt,
        authLoadDurationMs,
        authInitCalls,
        authMode,
        socketInitStartAt: null,
        socketInitDurationMs: null,
        qrGeneratedAt: null,
        restartRequiredAt: null,
        socketRestartStartAt: null,
        connectedAt: null,
        firstLiveMsgLogged: false,
        firstHistoryLogged: false,
      },
    };

    this._attachSyncProgressTracker(sessionContext);
    this.activeSessions.set(salespersonId, sessionContext);

    // Non-blocking initial metadata record queued immediately
    const initialStateVersion = ++sessionContext.stateVersion;
    this.scheduleDatabaseStateSync(sessionContext, {
      stateVersion: initialStateVersion,
      metadata: { initiatedBy: 'admin', phone: salespersonPhone },
    });

    // Event-driven prompt resolution for QR, Open, Error/Close, or Disconnect cancellation
    let initialWaitTimer = null;
    const initialWaitPromise = new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(initialWaitTimer);
        sessionContext.resolveInitialWait = null;
        sessionContext.onQRAvailable = null;
        resolve(val);
      };
      sessionContext.resolveInitialWait = done;
      sessionContext.onQRAvailable = (qr) => done({ type: 'qr', qr });
    });

    const timeoutPromise = new Promise((resolve) => {
      if (this.initialQRWaitMs <= 0) {
        resolve({ type: 'timeout' });
        return;
      }
      initialWaitTimer = setTimeout(() => resolve({ type: 'timeout' }), this.initialQRWaitMs);
    });

    // Spawn Baileys socket
    sessionContext.perfTimings.socketInitStartAt = Date.now();
    await this.spawnSocket(sessionContext);
    sessionContext.perfTimings.socketInitDurationMs = Date.now() - sessionContext.perfTimings.socketInitStartAt;
    perfLogger.logPerf('wa.socket.initialized', {
      salespersonId,
      socketInitDurationMs: sessionContext.perfTimings.socketInitDurationMs,
      socketGeneration: sessionContext.socketGeneration,
    });

    if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
      clearTimeout(initialWaitTimer);
      sessionContext.resolveInitialWait?.({ type: 'cancelled' });
      return {
        success: true,
        status: sessionContext.status,
        provider: 'baileys',
        isDemo: false,
        isRealConnection: false,
        qrCode: null,
        qrExpiresAt: null,
        syncStatus: sessionContext.syncStatus,
        syncProgress: sessionContext.syncProgress,
        transportConnected: false,
        credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
        durablyPaired: false,
        historySyncCompleted: false,
        message: 'Connection initialization cancelled.',
      };
    }

    // Wait briefly only if not yet QR/Connected/Closed; clears timer immediately on event
    await Promise.race([initialWaitPromise, timeoutPromise]);
    clearTimeout(initialWaitTimer);
    sessionContext.resolveInitialWait?.({ type: 'done' });

    return {
      success: true,
      status: sessionContext.status,
      provider: 'baileys',
      isDemo: false,
      isRealConnection: sessionContext.status === 'Connected',
      qrCode: sessionContext.qrCode,
      qrExpiresAt: sessionContext.qrExpiresAt,
      syncStatus: sessionContext.syncStatus,
      syncProgress: sessionContext.syncProgress,
      transportConnected: Boolean(sessionContext.transportConnected),
      credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
      durablyPaired: Boolean(sessionContext.durablyPaired),
      historySyncCompleted: Boolean(sessionContext.historySyncCompleted),
      message: sessionContext.qrCode
        ? 'Pairing QR code generated successfully. Scan using WhatsApp Linked Devices.'
        : sessionContext.message,
    };
  }

  /**
   * Track MessageHandler history completion events so in-memory session state stays accurate
   */
  _attachSyncProgressTracker(sessionContext) {
    if (sessionContext.syncListenerUnsubscribe) {
      sessionContext.syncListenerUnsubscribe();
    }
    const eventBus = MessageHandler.getEventBus();
    const onSyncProgress = (evt) => {
      if (!evt || evt.salespersonId !== sessionContext.salespersonId) return;
      if (this.activeSessions.get(sessionContext.salespersonId) !== sessionContext) return;
      if (evt.status) {
        sessionContext.syncStatus = evt.status;
      }
      if (evt.progress) {
        sessionContext.syncProgress = evt.progress;
      }
      if (typeof evt.historySyncCompleted === 'boolean') {
        sessionContext.historySyncCompleted = evt.historySyncCompleted;
      } else if (evt.status === 'Synchronization completed') {
        sessionContext.historySyncCompleted = true;
      }
    };
    eventBus.on('sync:progress', onSyncProgress);
    sessionContext.syncListenerUnsubscribe = () => {
      eventBus.removeListener('sync:progress', onSyncProgress);
    };
  }

  /**
   * Spawns the Baileys WASocket and wires generation-guarded event listeners
   * @param {Object} sessionContext
   */
  async spawnSocket(sessionContext) {
    const { salespersonId, salespersonName, salespersonPhone, authState } = sessionContext;

    if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
      return;
    }

    // Prevent duplicate active sockets for the same salesperson
    if (sessionContext.socket) {
      perfLogger.logPerf('wa.socket.duplicate_prevented', { salespersonId });
      this.disposeSocket(sessionContext);
    }

    const generation = (sessionContext.socketGeneration || 0) + 1;
    sessionContext.socketGeneration = generation;
    this._startSessionLeaseRenewal(sessionContext);

    try {
      const version = await this.getLatestVersion();

      if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext || sessionContext.socketGeneration !== generation) {
        return;
      }

      sessionContext.lastVersionKey = version.join('.');
      sessionContext.socketSpawnedAt = Date.now();
      perfLogger.logPerf('wa.socket.version_selected', {
        salespersonId,
        selectedVersion: sessionContext.lastVersionKey,
        versionSource: this._currentVersionSource(),
      });

      const historyPolicy = this.getHistorySocketConfig();
      const socket = this.makeSocketFn({
        version,
        auth: authState.state,
        printQRInTerminal: false, // Security: Never print raw QR code in console logs
        logger: this.logger,     // Security: Suppress credential traces
        browser: Browsers.ubuntu('Desktop'),
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        emitOwnEvents: true,
        // Read-only monitoring: never announce the salesperson as online (presence) on connect
        markOnlineOnConnect: false,
        syncFullHistory: historyPolicy.syncFullHistory,
        shouldSyncHistoryMessage: historyPolicy.shouldSyncHistoryMessage,
      });

      sessionContext.socket = socket;
      const initialPairedJid = authState?.state?.creds?.me?.id || null;
      if (initialPairedJid) {
        sessionContext.pairedJid = initialPairedJid;
      }
      authState?.bindSocketIdentity?.({
        socketGeneration: generation,
        pairedJid: sessionContext.pairedJid || null,
      });
      MessageHandler.bindSessionIdentity?.(salespersonId, {
        socketGeneration: generation,
        pairedJid: sessionContext.pairedJid || null,
      });

      // Event: Save encrypted credentials when updated (generation-fenced, deduplicated & flush-tracked)
      socket.ev.on('creds.update', async () => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        const latestPairedJid = authState?.state?.creds?.me?.id || null;
        if (latestPairedJid && latestPairedJid !== sessionContext.pairedJid) {
          sessionContext.pairedJid = latestPairedJid;
          authState?.bindSocketIdentity?.({
            socketGeneration: generation,
            pairedJid: latestPairedJid,
          });
          MessageHandler.bindSessionIdentity?.(salespersonId, {
            socketGeneration: generation,
            pairedJid: latestPairedJid,
          });
        }
        const savePromise = Promise.resolve(authState.saveCreds({ socketGeneration: generation }))
          .then(() => {
            if (this.isCurrentSocket(sessionContext, socket, generation)) {
              sessionContext.credentialsPersisted = true;
              sessionContext.credPersistError = null;
              if (authState.state?.creds?.me && sessionContext.transportConnected) {
                sessionContext.durablyPaired = true;
              }
            }
          })
          .catch((err) => {
            if (err?.code === 'STALE_AUTH_WRITE') return;
            if (this.isCurrentSocket(sessionContext, socket, generation)) {
              sessionContext.credentialsPersisted = false;
              sessionContext.durablyPaired = false;
              sessionContext.credPersistError = err.message;
            }
            console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Failed to save encrypted credentials:`, err.message);
          })
          .finally(() => {
            if (sessionContext.pendingCredsSavePromise === savePromise) {
              sessionContext.pendingCredsSavePromise = null;
            }
          });
        sessionContext.pendingCredsSavePromise = savePromise;
        await savePromise;
      });

      // Event: Connection lifecycle updates (guarded by socket instance & generation)
      socket.ev.on('connection.update', async (update) => {
        liveDiag.diag('connection_update', {
          sp: salespersonId,
          gen: generation,
          connection: update?.connection || 'none',
          reconnectAttempt: sessionContext.reconnectAttempts,
        });
        await this.handleConnectionUpdate(sessionContext, update, { socket, generation });
      });

      const handlerContext = {
        salespersonId,
        salespersonPhone,
        salespersonName,
        socket,
        socketGeneration: generation,
        accountEpoch: sessionContext.accountEpoch || 1,
        pairedJid: sessionContext.pairedJid || authState?.state?.creds?.me?.id || null,
        getPairedJid: () => sessionContext.pairedJid || authState?.state?.creds?.me?.id || null,
        isSocketCurrent: () => this.isCurrentSocket(sessionContext, socket, generation),
        historySyncMode: this.historySyncMode,
      };

      // Event: Baileys internal protocol history progress signal (complete/paused for INITIAL_BOOTSTRAP / RECENT)
      socket.ev.on('messaging-history.status', (statusEvt) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        perfLogger.logPerf('wa.history.protocol_status', {
          salespersonId,
          historySyncMode: this.historySyncMode,
          syncType: statusEvt?.syncType ?? null,
          protocolStatus: statusEvt?.status || null,
          explicit: Boolean(statusEvt?.explicit),
        });
        MessageHandler.recordProtocolHistoryStatus?.(salespersonId, statusEvt);
      });

      // Event: History sync from mobile phone (Existing contacts, chats, messages, LID mappings)
      socket.ev.on('messaging-history.set', async (history) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        sessionContext.historyReceivedAt = Date.now();
        if (sessionContext.historyDelayTimer) {
          clearTimeout(sessionContext.historyDelayTimer);
          sessionContext.historyDelayTimer = null;
        }
        this._setSyncStatus(sessionContext, 'Receiving history', salespersonId);
        if (sessionContext.historyTimer) {
          clearTimeout(sessionContext.historyTimer);
          sessionContext.historyTimer = null;
        }
        try {
          const msgCount = Array.isArray(history?.messages) ? history.messages.length : 0;
          const chatCount = Array.isArray(history?.chats) ? history.chats.length : 0;
          const contactCount = Array.isArray(history?.contacts) ? history.contacts.length : 0;
          if (sessionContext.perfTimings?.connectedAt && !sessionContext.perfTimings.firstHistoryLogged) {
            sessionContext.perfTimings.firstHistoryLogged = true;
            perfLogger.logPerf('wa.history.first_event', {
              salespersonId,
              openToFirstHistoryMs: Date.now() - sessionContext.perfTimings.connectedAt,
              historySyncMode: this.historySyncMode,
              syncType: history?.syncType ?? null,
              msgCount,
              chatCount,
              contactCount,
            });
          }
          console.log(
            `[Baileys][${opaqueAccountId(salespersonId)}] messaging-history.set event received: ${msgCount} messages, ${chatCount} chats, ${contactCount} contacts (syncType: ${history?.syncType}, mode: ${this.historySyncMode})`
          );
          const chunkResult = await MessageHandler.acceptDurableHistoryChunk(handlerContext, history);
          perfLogger.logPerf('wa.history.chunk_result', {
            acct: opaqueAccountId(salespersonId),
            syncType: history?.syncType ?? null,
            historySyncMode: this.historySyncMode,
            msgCount,
            chatCount,
            contactCount,
            accepted: Boolean(chunkResult?.accepted),
            durable: Boolean(chunkResult?.durable),
            reason: chunkResult?.reason || null,
            eligibleCount: chunkResult?.eligibleCount ?? null,
            sinceOpenMs: elapsedSince(sessionContext.perfTimings?.connectedAt),
          });
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in messaging-history.set:`, err.message);
        }
      });

      // Event: Real-time Messages upsert (Live incoming & outgoing messages)
      socket.ev.on('messages.upsert', async (upsert) => {
        const cid = liveDiag.newCorrelationId();
        const upsertFields = {
          cid,
          sp: salespersonId,
          gen: generation,
          upsertType: upsert?.type || 'unknown',
          count: Array.isArray(upsert?.messages) ? upsert.messages.length : 0,
        };
        liveDiag.diag('upsert_received', upsertFields);
        liveDiag.mark(salespersonId, 'lastUpsertAt');
        if (!this.isCurrentSocket(sessionContext, socket, generation)) {
          liveDiag.diag('upsert_rejected', { ...upsertFields, reason: 'stale_session_or_socket' });
          return;
        }
        if (upsert?.type === 'notify') liveDiag.mark(salespersonId, 'lastLiveEventAt');
        try {
          if (upsert?.type === 'notify' && sessionContext.perfTimings?.connectedAt && !sessionContext.perfTimings.firstLiveMsgLogged) {
            sessionContext.perfTimings.firstLiveMsgLogged = true;
            perfLogger.logPerf('wa.live.first_message', {
              salespersonId,
              openToFirstLiveMs: Date.now() - sessionContext.perfTimings.connectedAt,
            });
          }
          await MessageHandler.handleMessagesUpsert({ ...handlerContext, correlationId: cid }, upsert);
        } catch (err) {
          liveDiag.diag('upsert_failed', { ...upsertFields, code: err?.code || 'unknown' });
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in messages.upsert:`, err.message);
        }
      });
      sessionContext.listenerRegistered = true;

      // Event: Real-time Chats updates
      socket.ev.on('chats.upsert', async (chats) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleChatsUpsert(handlerContext, chats);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in chats.upsert:`, err.message);
        }
      });

      socket.ev.on('chats.update', async (chats) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleChatsUpsert(handlerContext, chats);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in chats.update:`, err.message);
        }
      });

      // Event: Real-time Contacts updates
      socket.ev.on('contacts.upsert', async (contacts) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleContactsUpsert(handlerContext, contacts);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in contacts.upsert:`, err.message);
        }
      });

      socket.ev.on('contacts.update', async (contacts) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleContactsUpsert(handlerContext, contacts);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in contacts.update:`, err.message);
        }
      });

      // Event: Group metadata creation and update
      socket.ev.on('groups.upsert', async (groups) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleGroupsUpdate(handlerContext, groups);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in groups.upsert:`, err.message);
        }
      });

      socket.ev.on('groups.update', async (groups) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleGroupsUpdate(handlerContext, groups);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in groups.update:`, err.message);
        }
      });

      // Event: WhatsApp LID-to-Phone mapping update
      socket.ev.on('lid-mapping.update', async (mapping) => {
        if (!this.isCurrentSocket(sessionContext, socket, generation)) return;
        try {
          await MessageHandler.handleLidMappingUpdate(handlerContext, mapping);
        } catch (err) {
          console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Error in lid-mapping.update:`, err.message);
        }
      });
    } catch (err) {
      console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Socket spawn error:`, err.message);
      perfLogger.logPerf('wa.connection.error', {
        salespersonId,
        stage: 'spawnSocket',
        error: err.message,
      });
      sessionContext.status = 'Error';
      sessionContext.transportConnected = false;
      sessionContext.message = `Failed to spawn connection socket: ${err.message}`;
      const stateVersion = (sessionContext.stateVersion || 0) + 1;
      sessionContext.stateVersion = stateVersion;
      this.scheduleDatabaseStateSync(sessionContext, { stateVersion });
      sessionContext.resolveInitialWait?.({ type: 'error', error: err });
    }
  }

  /**
   * Handles Baileys connection.update events
   * @param {Object} sessionContext
   * @param {Object} update
   * @param {Object} [meta] Optional socket/generation metadata for stale-event protection
   */
  async handleConnectionUpdate(sessionContext, update, meta = {}) {
    const { connection, lastDisconnect, qr } = update;
    const { salespersonId, salespersonName } = sessionContext;

    // Stale socket & cancelled session guard
    if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
      perfLogger.logPerf('wa.socket.stale_event_ignored', { salespersonId, reason: 'inactive_or_cancelled' });
      return;
    }
    if (meta.socket && sessionContext.socket && meta.socket !== sessionContext.socket) {
      perfLogger.logPerf('wa.socket.stale_event_ignored', { salespersonId, reason: 'socket_instance_mismatch' });
      return;
    }
    if (meta.generation != null && sessionContext.socketGeneration != null && meta.generation !== sessionContext.socketGeneration) {
      perfLogger.logPerf('wa.socket.stale_event_ignored', { salespersonId, reason: 'generation_mismatch' });
      return;
    }

    const eventBus = MessageHandler.getEventBus();

    // 1. QR Code generated by WhatsApp
    if (qr) {
      const hasSameUnexpiredQR = Boolean(
        sessionContext.status === 'Waiting for QR Scan' &&
        sessionContext.qrCode === qr &&
        sessionContext.qrExpiresAt &&
        Date.now() < new Date(sessionContext.qrExpiresAt).getTime()
      );
      if (hasSameUnexpiredQR) {
        return;
      }

      const qrEventAt = Date.now();
      if (sessionContext.perfTimings && !sessionContext.perfTimings.qrGeneratedAt) {
        sessionContext.perfTimings.qrGeneratedAt = qrEventAt;
        perfLogger.logPerf('wa.qr.generated', {
          salespersonId,
          qrGenDurationMs: qrEventAt - (sessionContext.perfTimings.connectRequestedAt || qrEventAt),
          qrFromSpawnMs: sessionContext.socketSpawnedAt ? qrEventAt - sessionContext.socketSpawnedAt : null,
        });
      }

      sessionContext.status = 'Waiting for QR Scan';
      sessionContext.syncStatus = 'Waiting for device pairing';
      sessionContext.transportConnected = false;
      sessionContext.qrCode = qr;
      sessionContext.qrExpiresAt = new Date(qrEventAt + 60 * 1000).toISOString();
      sessionContext.message = 'Scan the QR code in WhatsApp (Linked Devices) to pair.';

      const stateVersion = (sessionContext.stateVersion || 0) + 1;
      sessionContext.stateVersion = stateVersion;

      // Promptly wake initiateConnection & broadcast SSE BEFORE non-critical metadata DB sync
      if (typeof sessionContext.onQRAvailable === 'function') {
        sessionContext.onQRAvailable(qr);
      }
      sessionContext.resolveInitialWait?.({ type: 'qr', qr });

      eventBus.emit('connection:status', {
        type: 'connection_status',
        salespersonId,
        status: 'Waiting for QR Scan',
        syncStatus: 'Waiting for device pairing',
        qrCode: qr,
        qrExpiresAt: sessionContext.qrExpiresAt,
        transportConnected: false,
        credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
        durablyPaired: false,
        historySyncCompleted: false,
        message: sessionContext.message,
        timestamp: new Date().toISOString(),
      });

      perfLogger.logPerf('wa.qr.sse_emitted', {
        salespersonId,
        qrToSseDurationMs: Date.now() - qrEventAt,
      });

      this.scheduleDatabaseStateSync(sessionContext, { stateVersion });
    }

    // 2. Connection established (Real WhatsApp Business device paired)
    if (connection === 'open') {
      const openEventAt = Date.now();
      if (sessionContext.perfTimings) {
        sessionContext.perfTimings.connectedAt = openEventAt;
        perfLogger.logPerf('wa.connection.open', {
          salespersonId,
          scanToConnectionMs: sessionContext.perfTimings.qrGeneratedAt
            ? openEventAt - sessionContext.perfTimings.qrGeneratedAt
            : null,
          connectToOpenMs: sessionContext.perfTimings.connectRequestedAt
            ? openEventAt - sessionContext.perfTimings.connectRequestedAt
            : null,
          socketToOpenDurationMs: sessionContext.perfTimings.socketInitStartAt
            ? openEventAt - sessionContext.perfTimings.socketInitStartAt
            : null,
          restartToOpenDurationMs: sessionContext.perfTimings.socketRestartStartAt
            ? openEventAt - sessionContext.perfTimings.socketRestartStartAt
            : null,
        });
      }

      console.log(`[Baileys] Successfully paired WhatsApp device for [${opaqueAccountId(salespersonId)}]`);

      const credsPersisted = Boolean(
        !sessionContext.credPersistError &&
        (sessionContext.credentialsPersisted || sessionContext.authState?.state?.creds?.me)
      );
      const durablyPaired = Boolean(credsPersisted && sessionContext.authState?.state?.creds?.me);
      const currentPaired = sessionContext.authState?.state?.creds?.me?.id || sessionContext.pairedJid || null;
      if (currentPaired) {
        sessionContext.pairedJid = currentPaired;
      }

      // Trigger non-blocking recovery of any pending media jobs from prior crashes/restarts
      MessageHandler.recoverPendingMediaForSession?.({
        salespersonId,
        socket: sessionContext.socket,
        socketGeneration: sessionContext.socketGeneration,
        accountEpoch: sessionContext.accountEpoch || 1,
        pairedJid: currentPaired,
        isSocketCurrent: () => this.isCurrentSocket(sessionContext, sessionContext.socket, sessionContext.socketGeneration),
      }).catch(() => {});
      const syncCompleted = Boolean(sessionContext.historySyncCompleted);
      const initialSyncStatus = syncCompleted
        ? 'Synchronization completed'
        : (sessionContext.credPersistError ? 'Credential persistence failed' : 'Waiting for history');

      sessionContext.status = 'Connected';
      this._armHistoryTimeout(sessionContext);
      this._armDelayedHistoryStatus(sessionContext, salespersonId);
      sessionContext.syncStatus = initialSyncStatus;
      sessionContext.isRealConnection = true;
      sessionContext.transportConnected = true;
      sessionContext.credentialsPersisted = credsPersisted;
      sessionContext.durablyPaired = durablyPaired;
      sessionContext.qrCode = null;
      sessionContext.qrExpiresAt = null;
      sessionContext.reconnectAttempts = 0;
      sessionContext.recoveryAttempts = 0;
      sessionContext.restartAttempts = 0;
      sessionContext.message = sessionContext.credPersistError
        ? 'Transport connected, but credential durability check failed.'
        : 'WhatsApp session active and monitored.';

      const stateVersion = (sessionContext.stateVersion || 0) + 1;
      sessionContext.stateVersion = stateVersion;

      // Wake initiateConnection & emit SSE immediately without waiting for DB or history sync
      sessionContext.resolveInitialWait?.({ type: 'open' });
      this._logBufferStateAtOpen(sessionContext, salespersonId);

      eventBus.emit('connection:status', {
        type: 'connection_status',
        salespersonId,
        status: 'Connected',
        syncStatus: sessionContext.syncStatus,
        qrCode: null,
        qrExpiresAt: null,
        transportConnected: true,
        credentialsPersisted: credsPersisted,
        durablyPaired,
        initialSyncState: syncCompleted ? 'completed' : 'pending',
        historySyncCompleted: syncCompleted,
        message: sessionContext.message,
        timestamp: new Date().toISOString(),
      });

      perfLogger.logPerf('wa.connection.sse_emitted', {
        salespersonId,
        openToSseDurationMs: Date.now() - openEventAt,
        credentialsPersisted: credsPersisted,
        durablyPaired,
      });

      this.scheduleDatabaseStateSync(sessionContext, {
        stateVersion,
        lastConnectedAt: new Date().toISOString(),
      });
    }

    // 3. Connecting state
    if (connection === 'connecting') {
      if (sessionContext.status !== 'Waiting for QR Scan') {
        sessionContext.status = 'Connecting';
        sessionContext.message = 'Negotiating connection handshake with WhatsApp servers...';
        const stateVersion = (sessionContext.stateVersion || 0) + 1;
        sessionContext.stateVersion = stateVersion;

        eventBus.emit('connection:status', {
          type: 'connection_status',
          salespersonId,
          status: 'Connecting',
          syncStatus: sessionContext.syncStatus,
          qrCode: sessionContext.qrCode,
          qrExpiresAt: sessionContext.qrExpiresAt,
          transportConnected: false,
          credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
          durablyPaired: Boolean(sessionContext.durablyPaired),
          historySyncCompleted: Boolean(sessionContext.historySyncCompleted),
          message: sessionContext.message,
          timestamp: new Date().toISOString(),
        });

        this.scheduleDatabaseStateSync(sessionContext, { stateVersion });
      }
    }

    // 4. Connection closed
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      const shouldReconnect = !isLoggedOut;

      console.log(`[Baileys][${opaqueAccountId(salespersonId)}] Connection closed. StatusCode: ${statusCode}. Reconnectable: ${shouldReconnect}`);

      // 405: WhatsApp rejected this client version. Refresh once; stop identical retries when no newer version exists.
      const versionRejectedNoUpgrade = statusCode === VERSION_REJECTED_STATUS && !isLoggedOut
        ? await this._handleVersionRejected(sessionContext, salespersonId)
        : false;

      if (isLoggedOut) {
        // Confirmed logout on device: purge session credentials
        sessionContext.status = 'Disconnected';
        sessionContext.syncStatus = 'Waiting for device pairing';
        sessionContext.isRealConnection = false;
        sessionContext.transportConnected = false;
        sessionContext.credentialsPersisted = false;
        sessionContext.durablyPaired = false;
        sessionContext.historySyncCompleted = false;
        sessionContext.qrCode = null;
        sessionContext.qrExpiresAt = null;
        sessionContext.reconnectAttempts = 0;
        sessionContext.restartAttempts = 0;
        sessionContext.message = 'WhatsApp session was unlinked on the mobile device.';

        clearTimeout(sessionContext.reconnectTimer);
        this._stopSessionLeaseRenewal(sessionContext);
        if (db.getStatus().connected) {
          this._leaseRetry.cancel(salespersonId); // logged out / reset
          const bumped = await WhatsAppSessionModel.bumpAccountEpoch(salespersonId, { clearPairedJid: true }).catch(() => null);
          await HistorySyncJobModel.quarantineObsoleteJobs(salespersonId, { reason: 'logged_out' }).catch(() => {});
          await WhatsAppSessionModel.releaseSessionLease(salespersonId, durableSyncCoordinator.getInstanceId()).catch(() => {});
          if (bumped?.accountEpoch) {
            sessionContext.accountEpoch = bumped.accountEpoch;
          }
        }
        sessionContext.authState?.coordinator?.advanceAccountEpoch?.(sessionContext.accountEpoch);
        MessageHandler.cancelSalespersonQueues?.(salespersonId, 'logged_out');
        await sessionContext.authState?.clearSession?.({ forceAll: true });

        const stateVersion = (sessionContext.stateVersion || 0) + 1;
        sessionContext.stateVersion = stateVersion;

        sessionContext.resolveInitialWait?.({ type: 'loggedOut' });

        eventBus.emit('connection:status', {
          type: 'connection_status',
          salespersonId,
          status: 'Disconnected',
          syncStatus: 'Waiting for device pairing',
          qrCode: null,
          qrExpiresAt: null,
          transportConnected: false,
          credentialsPersisted: false,
          durablyPaired: false,
          historySyncCompleted: false,
          message: sessionContext.message,
          timestamp: new Date().toISOString(),
        });

        this.scheduleDatabaseStateSync(sessionContext, {
          stateVersion,
          lastDisconnectedAt: new Date().toISOString(),
        });
      } else if (isRestartRequired) {
        // Dedicated fast-path for Baileys DisconnectReason.restartRequired (515)
        const restartTriggeredAt = Date.now();
        sessionContext.restartAttempts = (sessionContext.restartAttempts || 0) + 1;
        if (sessionContext.perfTimings) {
          sessionContext.perfTimings.restartRequiredAt = restartTriggeredAt;
        }

        perfLogger.logPerf('wa.restart_required.triggered', {
          salespersonId,
          statusCode,
          restartAttempt: sessionContext.restartAttempts,
          qrScanToRestartDurationMs: sessionContext.perfTimings?.qrGeneratedAt
            ? restartTriggeredAt - sessionContext.perfTimings.qrGeneratedAt
            : null,
        });

        // Bounded 515 loop protection
        if (sessionContext.restartAttempts > MAX_RESTART_REQUIRED_ATTEMPTS) {
          perfLogger.logPerf('wa.restart_required.loop_prevented', {
            salespersonId,
            restartAttempts: sessionContext.restartAttempts,
          });
          clearTimeout(sessionContext.reconnectTimer);
          this.disposeSocket(sessionContext);
          sessionContext.status = 'Error';
          sessionContext.transportConnected = false;
          sessionContext.qrCode = null;
          sessionContext.qrExpiresAt = null;
          sessionContext.message = 'WhatsApp restart loop detected (repeated 515). Please refresh QR code to reconnect.';

          const stateVersion = (sessionContext.stateVersion || 0) + 1;
          sessionContext.stateVersion = stateVersion;

          sessionContext.resolveInitialWait?.({ type: 'error' });

          eventBus.emit('connection:status', {
            type: 'connection_status',
            salespersonId,
            status: 'Error',
            syncStatus: sessionContext.syncStatus,
            qrCode: null,
            qrExpiresAt: null,
            transportConnected: false,
            credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
            durablyPaired: false,
            historySyncCompleted: false,
            message: sessionContext.message,
            timestamp: new Date().toISOString(),
          });

          this.scheduleDatabaseStateSync(sessionContext, { stateVersion });
          return;
        }

        // Preserve context & reuse paired credentials without counting 515 as network failure
        sessionContext.status = 'Connecting';
        sessionContext.transportConnected = false;
        sessionContext.qrCode = null;
        sessionContext.qrExpiresAt = null;
        sessionContext.message = 'Pairing accepted. Completing WhatsApp handshake...';

        const stateVersion = (sessionContext.stateVersion || 0) + 1;
        sessionContext.stateVersion = stateVersion;

        eventBus.emit('connection:status', {
          type: 'connection_status',
          salespersonId,
          status: 'Connecting',
          syncStatus: sessionContext.syncStatus || 'Waiting for device pairing',
          qrCode: null,
          qrExpiresAt: null,
          transportConnected: false,
          credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
          durablyPaired: false,
          historySyncCompleted: false,
          message: sessionContext.message,
          timestamp: new Date().toISOString(),
        });

        this.scheduleDatabaseStateSync(sessionContext, { stateVersion });

        // Ensure required credentials & pending coalesced auth updates are flushed BEFORE restarting socket
        const credsPersistStart = Date.now();
        try {
          if (sessionContext.pendingCredsSavePromise) {
            await sessionContext.pendingCredsSavePromise;
          }
          if (sessionContext.authState) {
            if (typeof sessionContext.authState.flushAuthState === 'function') {
              await sessionContext.authState.flushAuthState({
                reason: 'restart_required',
                socketGeneration: meta.generation ?? sessionContext.socketGeneration,
              });
            } else if (typeof sessionContext.authState.saveCreds === 'function') {
              await sessionContext.authState.saveCreds();
            }
          }
          sessionContext.credentialsPersisted = true;
          sessionContext.credPersistError = null;
        } catch (credsErr) {
          sessionContext.credentialsPersisted = false;
          sessionContext.durablyPaired = false;
          sessionContext.credPersistError = credsErr.message;
          sessionContext.status = 'Error';
          sessionContext.message = `Failed to persist credentials before restart: ${credsErr.message}`;
          perfLogger.logPerf('wa.connection.error', {
            salespersonId,
            stage: 'restart_required_save_creds',
            error: credsErr.message,
          });
          const errStateVersion = (sessionContext.stateVersion || 0) + 1;
          sessionContext.stateVersion = errStateVersion;
          eventBus.emit('connection:status', {
            type: 'connection_status',
            salespersonId,
            status: 'Error',
            syncStatus: sessionContext.syncStatus,
            qrCode: null,
            qrExpiresAt: null,
            transportConnected: false,
            credentialsPersisted: false,
            durablyPaired: false,
            historySyncCompleted: false,
            message: sessionContext.message,
            timestamp: new Date().toISOString(),
          });
          this.scheduleDatabaseStateSync(sessionContext, { stateVersion: errStateVersion });
          return;
        }

        const credsPersistDurationMs = Date.now() - credsPersistStart;
        perfLogger.logPerf('wa.restart_required.creds_persisted', {
          salespersonId,
          credsPersistDurationMs,
          restartAttempt: sessionContext.restartAttempts,
        });

        // Re-check cancellation or stale session after async credential flush
        if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
          return;
        }
        if (meta.socket && sessionContext.socket && meta.socket !== sessionContext.socket) {
          return;
        }

        // Safely dispose obsolete socket listeners immediately and schedule prompt restart (0ms, no 2000ms backoff)
        this.disposeSocket(sessionContext);
        clearTimeout(sessionContext.reconnectTimer);
        const scheduleAt = Date.now();
        sessionContext.reconnectTimer = setTimeout(async () => {
          if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
            return;
          }
          const recreateStart = Date.now();
          if (sessionContext.perfTimings) {
            sessionContext.perfTimings.socketRestartStartAt = recreateStart;
          }
          console.log(`[Baileys][${opaqueAccountId(salespersonId)}] Fast-restarting socket after 515 restartRequired...`);
          await this.spawnSocket(sessionContext);
          perfLogger.logPerf('wa.restart_required.socket_recreated', {
            salespersonId,
            restartSchedulingDelayMs: recreateStart - scheduleAt,
            restartToSocketDurationMs: Date.now() - restartTriggeredAt,
            credsPersistDurationMs,
            restartAttempt: sessionContext.restartAttempts,
          });
        }, 0);
      } else if (shouldReconnect) {
        // Network / transient failure: preserve existing bounded reconnect backoff
        const hasValidQR = Boolean(
          sessionContext.qrCode &&
          sessionContext.qrExpiresAt &&
          Date.now() < new Date(sessionContext.qrExpiresAt).getTime()
        );

        sessionContext.transportConnected = false;

        if (versionRejectedNoUpgrade) {
          sessionContext.reconnectAttempts = MAX_RECONNECT_ATTEMPTS; // exhaust immediately; paired accounts still get D-11 recovery
        }
        if (sessionContext.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          sessionContext.reconnectAttempts += 1;
          liveDiag.diag('reconnect_scheduled', { sp: sessionContext.salespersonId, reconnectAttempt: sessionContext.reconnectAttempts });
          const delay = Math.min(2000 * sessionContext.reconnectAttempts, 15000);

          if (!hasValidQR) {
            sessionContext.status = 'Connecting';
            sessionContext.message = `Connection interrupted. Reconnecting (attempt ${sessionContext.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`;
          }

          perfLogger.logPerf('wa.connection.error', {
            salespersonId,
            stage: 'network_close_backoff',
            statusCode: statusCode ?? null,
            reconnectAttempt: sessionContext.reconnectAttempts,
            backoffDelayMs: delay,
          });

          clearTimeout(sessionContext.reconnectTimer);
          sessionContext.reconnectTimer = setTimeout(async () => {
            if (sessionContext.cancelled || this.activeSessions.get(salespersonId) !== sessionContext) {
              return;
            }
            console.log(`[Baileys][${opaqueAccountId(salespersonId)}] Reconnecting socket...`);
            this.disposeSocket(sessionContext);
            await this.spawnSocket(sessionContext);
          }, delay);
        } else {
          if (hasValidQR) {
            sessionContext.status = 'QR Expired';
            sessionContext.message = 'QR code expired. Please refresh to pair.';
          } else {
            sessionContext.status = 'Error';
            sessionContext.message = statusCode === VERSION_REJECTED_STATUS
              ? 'WhatsApp rejected this client version (405) and no newer supported version was found. Retry later or refresh the QR code.'
              : 'Connection attempt timed out. Please click Refresh QR Code to retry.';
          }

          perfLogger.logPerf('wa.connection.error', {
            salespersonId,
            stage: 'reconnect_exhausted',
            statusCode: statusCode ?? null,
            reconnectAttempts: sessionContext.reconnectAttempts,
          });

          const stateVersion = (sessionContext.stateVersion || 0) + 1;
          sessionContext.stateVersion = stateVersion;

          sessionContext.resolveInitialWait?.({ type: 'error' });

          eventBus.emit('connection:status', {
            type: 'connection_status',
            salespersonId,
            status: sessionContext.status,
            syncStatus: sessionContext.syncStatus,
            qrCode: null,
            qrExpiresAt: null,
            transportConnected: false,
            credentialsPersisted: Boolean(sessionContext.credentialsPersisted),
            durablyPaired: false,
            historySyncCompleted: Boolean(sessionContext.historySyncCompleted),
            message: sessionContext.message,
            timestamp: new Date().toISOString(),
          });

          // D-11: a paired account never stays in Error with no retry. Recovery reuses reconnectTimer, so every
          // teardown path (disconnect, refresh, purge, shutdown, lease eviction) cancels it as well.
          if (!hasValidQR && (sessionContext.credentialsPersisted || sessionContext.durablyPaired)) {
            this._scheduleExhaustedRecovery(sessionContext, salespersonId);
          }
          this.scheduleDatabaseStateSync(sessionContext, { stateVersion });
        }
      }
    }
  }

  /**
   * Queues non-blocking session metadata persistence with coalescing, stale-version guards & retry reconciliation
   * @param {Object} sessionContext
   * @param {Object} [options]
   */
  scheduleDatabaseStateSync(sessionContext, options = {}) {
    const salespersonId = sessionContext.salespersonId;
    const stateVersion = options.stateVersion ?? ((sessionContext.stateVersion || 0) + 1);
    sessionContext.stateVersion = Math.max(sessionContext.stateVersion || 0, stateVersion);

    let queue = this.dbSyncQueues.get(salespersonId);
    if (!queue) {
      queue = {
        running: false,
        latestVersion: 0,
        latestSnapshot: null,
        idlePromise: null,
        resolveIdle: null,
      };
      this.dbSyncQueues.set(salespersonId, queue);
    }

    if (stateVersion < queue.latestVersion) {
      return;
    }

    queue.latestVersion = stateVersion;
    queue.latestSnapshot = {
      stateVersion,
      salespersonId,
      status: sessionContext.status,
      provider: sessionContext.provider || 'baileys',
      isDemo: Boolean(sessionContext.isDemo),
      qrCode: sessionContext.qrCode ?? null,
      qrExpiresAt: sessionContext.qrExpiresAt ?? null,
      errorMessage: sessionContext.status === 'Error' ? sessionContext.message : null,
      syncStatus: sessionContext.syncStatus || null,
      syncProgress: sessionContext.syncProgress ? { ...sessionContext.syncProgress } : null,
      lastConnectedAt: options.lastConnectedAt || null,
      lastDisconnectedAt: options.lastDisconnectedAt || null,
      metadata: options.metadata || null,
    };

    if (!queue.idlePromise) {
      queue.idlePromise = new Promise((resolve) => {
        queue.resolveIdle = resolve;
      });
    }

    if (!queue.running) {
      queue.running = true;
      this._drainDatabaseSyncQueue(salespersonId, sessionContext, queue);
    }
  }

  /**
   * Sequentially flushes the newest pending metadata snapshot with bounded retries
   */
  async _drainDatabaseSyncQueue(salespersonId, sessionContext, queue) {
    const retryDelays = [150, 500];
    try {
      while (queue.latestSnapshot) {
        const snapshot = queue.latestSnapshot;
        queue.latestSnapshot = null;

        // Drop stale snapshots superseded before execution
        if (snapshot.stateVersion < queue.latestVersion) {
          continue;
        }

        const startMs = Date.now();
        let attempt = 0;
        let persisted = false;

        while (attempt <= retryDelays.length && !persisted) {
          // If a newer snapshot arrived during retry wait, abort older retry and process newest
          if (queue.latestSnapshot && queue.latestSnapshot.stateVersion > snapshot.stateVersion) {
            break;
          }
          if (snapshot.stateVersion < queue.latestVersion) {
            break;
          }

          try {
            await this.syncDatabaseState(snapshot, {
              lastConnectedAt: snapshot.lastConnectedAt,
              lastDisconnectedAt: snapshot.lastDisconnectedAt,
              metadata: snapshot.metadata,
              throwOnError: true,
            });
            persisted = true;
            sessionContext.dbSyncStatus = 'synced';
            sessionContext.lastDbSyncError = null;
            perfLogger.logPerf('wa.db_sync.completed', {
              salespersonId,
              stateVersion: snapshot.stateVersion,
              status: snapshot.status,
              dbSyncDurationMs: Date.now() - startMs,
              retryCount: attempt,
            });
          } catch (err) {
            attempt += 1;
            sessionContext.dbSyncStatus = attempt <= retryDelays.length ? 'retrying' : 'failed';
            sessionContext.lastDbSyncError = err.message;
            perfLogger.logPerf('wa.db_sync.error', {
              salespersonId,
              stateVersion: snapshot.stateVersion,
              status: snapshot.status,
              attempt,
              error: err.message,
            });

            if (attempt <= retryDelays.length && !queue.latestSnapshot && snapshot.stateVersion >= queue.latestVersion) {
              await new Promise((r) => setTimeout(r, retryDelays[attempt - 1]));
            } else {
              break;
            }
          }
        }
      }
    } finally {
      queue.running = false;
      const resolve = queue.resolveIdle;
      queue.resolveIdle = null;
      queue.idlePromise = null;
      if (resolve) resolve();
    }
  }

  /**
   * Returns true if background DB metadata sync is still active or queued
   */
  isDbSyncPending(salespersonId) {
    const queue = this.dbSyncQueues.get(salespersonId);
    return Boolean(queue && (queue.running || queue.latestSnapshot));
  }

  /**
   * Awaits any queued background metadata DB sync (useful in tests & graceful shutdown)
   */
  async waitForDatabaseSync(salespersonId) {
    const queue = this.dbSyncQueues.get(salespersonId);
    if (queue?.idlePromise) {
      await queue.idlePromise;
    }
  }

  /**
   * Cancels queued background metadata persistence (used by explicit disconnect/purge)
   */
  _cancelPendingDatabaseSync(salespersonId) {
    const queue = this.dbSyncQueues.get(salespersonId);
    if (queue) {
      queue.latestVersion = Number.MAX_SAFE_INTEGER;
      queue.latestSnapshot = null;
    }
  }

  /**
   * Synchronizes session snapshot with PostgreSQL
   * @param {Object} sessionContext
   * @param {Object} [extra]
   */
  async syncDatabaseState(sessionContext, extra = {}) {
    const { salespersonId, status, provider, isDemo, qrCode, qrExpiresAt, message, errorMessage, syncStatus, syncProgress } = sessionContext;
    try {
      const written = await WhatsAppSessionModel.upsertSession({
        salespersonId,
        status,
        provider,
        isDemo,
        qrCode,
        qrExpiresAt,
        errorMessage: errorMessage !== undefined ? errorMessage : (status === 'Error' ? message : null),
        syncStatus: syncStatus || null,
        syncProgress: syncProgress || null,
        metadata: extra.metadata || {},
        lastConnectedAt: extra.lastConnectedAt || null,
        lastDisconnectedAt: extra.lastDisconnectedAt || null,
        accountEpoch: sessionContext.accountEpoch || null,
        pairedJid: sessionContext.pairedJid !== undefined ? sessionContext.pairedJid : undefined,
        fenceOwnerInstanceId: durableSyncCoordinator.getInstanceId(),
      });
      if (!written) {
        // Fenced out: another worker owns this account or a newer epoch exists. Do not touch the stored state.
        console.warn(`[Baileys][${salespersonId}] Stale session status write rejected by ownership/epoch fence.`);
        return;
      }

      await SalespersonModel.update(salespersonId, {
        connection_status: status,
      });
    } catch (err) {
      console.error(`[Baileys] DB state sync error for ${salespersonId}:`, err.message);
      if (extra.throwOnError) {
        throw err;
      }
    }
  }

  /**
   * Get current connection status
   * @param {string} salespersonId
   */
  async getConnectionStatus(salespersonId) {
    const session = this.activeSessions.get(salespersonId);
    if (!session) {
      // Check database for persisted session state
      const dbSession = await WhatsAppSessionModel.findBySalespersonId(salespersonId);
      if (dbSession) {
        const isExpired = dbSession.qr_expires_at && Date.now() > new Date(dbSession.qr_expires_at).getTime();
        let effectiveStatus = isExpired && dbSession.status === 'Waiting for QR Scan' ? 'QR Expired' : dbSession.status;
        // A stored Connected row is NOT proof of live monitoring: report it as Recovering or Disconnected.
        // The stored row is left untouched so recovery eligibility is preserved (see ConnectionManager.getStatus).
        const derived = effectiveStatus === 'Connected';
        if (derived) effectiveStatus = this._isRecoveryInFlight(salespersonId) ? 'Recovering' : 'Disconnected';
        return {
          status: effectiveStatus,
          derived,
          provider: 'baileys',
          isDemo: false,
          isRealConnection: false,
          qrCode: isExpired ? null : dbSession.qr_code,
          qrExpiresAt: dbSession.qr_expires_at,
          syncStatus: dbSession.sync_status || 'Waiting for device pairing',
          syncProgress: dbSession.sync_progress || null,
          transportConnected: false,
          credentialsPersisted: dbSession.status === 'Connected',
          durablyPaired: dbSession.status === 'Connected',
          historySyncCompleted: dbSession.sync_status === 'Synchronization completed',
          message: dbSession.error_message || 'Persisted session state loaded.',
        };
      }
      return {
        status: 'Not Connected',
        provider: 'baileys',
        isDemo: false,
        isRealConnection: false,
        qrCode: null,
        qrExpiresAt: null,
        syncStatus: 'Waiting for device pairing',
        syncProgress: null,
        transportConnected: false,
        credentialsPersisted: false,
        durablyPaired: false,
        historySyncCompleted: false,
        message: 'No active WhatsApp session found for this salesperson.',
      };
    }

    // Check QR expiration
    if (session.status === 'Waiting for QR Scan' && session.qrExpiresAt) {
      if (Date.now() > new Date(session.qrExpiresAt).getTime()) {
        session.status = 'QR Expired';
        session.qrCode = null;
        session.message = 'Pairing QR code has expired. Please refresh.';
      }
    }

    // Connected only while the current socket is healthy; otherwise the account is recovering
    const socketHealthy = Boolean(session.socket) && !session.cancelled;
    const liveStatus = session.status === 'Connected' && !socketHealthy ? 'Recovering' : session.status;
    return {
      status: liveStatus,
      provider: 'baileys',
      isDemo: false,
      isRealConnection: session.isRealConnection && liveStatus === 'Connected',
      qrCode: session.qrCode,
      qrExpiresAt: session.qrExpiresAt,
      syncStatus: session.syncStatus || 'Waiting for device pairing',
      syncProgress: session.syncProgress || null,
      transportConnected: Boolean(session.transportConnected),
      credentialsPersisted: Boolean(session.credentialsPersisted),
      durablyPaired: Boolean(session.durablyPaired),
      historySyncCompleted: Boolean(session.historySyncCompleted),
      message: session.message,
    };
  }

  /**
   * Retrieve current QR code
   * @param {string} salespersonId
   */
  async getQRCode(salespersonId) {
    const statusData = await this.getConnectionStatus(salespersonId);
    return {
      qrCode: statusData.qrCode,
      qrExpiresAt: statusData.qrExpiresAt,
      status: statusData.status,
      isExpired: statusData.status === 'QR Expired',
      isDemo: false,
      provider: 'baileys',
      message: statusData.message,
    };
  }

  /**
   * Explicit authorized reset & regenerate QR code
   * @param {string} salespersonId
   */
  async refreshQRCode(salespersonId) {
    const session = this.activeSessions.get(salespersonId);
    const salesperson = await SalespersonModel.findById(salespersonId);

    if (!salesperson) {
      throw new Error('Salesperson not found.');
    }

    if (session) {
      session.cancelled = true; this._clearHistoryTimers(session);
      clearTimeout(session.reconnectTimer);
      session.resolveInitialWait?.({ type: 'refresh' });
      this.disposeSocket(session);
    }

    return this.initiateConnection(salesperson, { forceReset: true, mode: 'explicit_reset' });
  }

  /**
   * Disconnect and unbind session
   * @param {string} salespersonId
   */
  async disconnect(salespersonId) {
    this._leaseRetry.cancel(salespersonId);
    this._cancelPendingDatabaseSync(salespersonId);
    MessageHandler.cancelSalespersonQueues?.(salespersonId, 'admin_disconnect');
    MessageHandler.cancelMediaRecovery?.(salespersonId);
    MessageHandler.clearSessionIdentityCache?.(salespersonId);
    const session = this.activeSessions.get(salespersonId);
    if (session) {
      session.cancelled = true; this._clearHistoryTimers(session);
      clearTimeout(session.reconnectTimer);
      session.resolveInitialWait?.({ type: 'disconnected' });
      session.syncListenerUnsubscribe?.();
      this.disposeSocket(session);
      this.activeSessions.delete(salespersonId);
      if (session.authState && typeof session.authState.flushAuthState === 'function') {
        await session.authState
          .flushAuthState({ reason: 'admin_disconnect', socketGeneration: session.socketGeneration })
          .catch((err) => {
            console.warn(`[Baileys][${salespersonId}] Auth flush warning on disconnect:`, err.message);
          });
      }
    }

    // Owner-aware: releases this worker's lease, or revokes a lease held by another worker so its socket is evicted.
    await WhatsAppSessionModel.markDisconnected(salespersonId, { localOwnerInstanceId: durableSyncCoordinator.getInstanceId() });
    if (db.getStatus().connected) {
      await WhatsAppSessionModel.releaseSessionLease(salespersonId, durableSyncCoordinator.getInstanceId()).catch(() => {});
    }
    await SalespersonModel.update(salespersonId, {
      connection_status: 'Disconnected',
    });

    return {
      success: true,
      status: 'Disconnected',
      provider: 'baileys',
      isDemo: false,
      message: 'WhatsApp session disconnected by administrator.',
    };
  }

  /**
   * Recovers an existing salesperson session using stored encrypted credentials (single auth load)
   * @param {Object} salesperson
   * @returns {Promise<boolean>}
   */
  /**
   * Boolean compatibility wrapper: true when a socket is connected or was started (pending open).
   */
  async recoverSession(salesperson) {
    const result = await this._recoverSessionDetailed(salesperson);
    return result.outcome === 'connected' || result.outcome === 'pending' ||
      (result.outcome === 'skipped' && result.reason === 'already_active');
  }

  /**
   * Recovers one salesperson session and returns a privacy-safe outcome:
   * { outcome: 'connected' | 'pending' | 'failed' | 'skipped', reason? }
   */
  async _recoverSessionDetailed(salesperson) {
    const { id: salespersonId, name: salespersonName, phone_number: salespersonPhone } = salesperson;

    // An in-flight connect owns this account. pendingConnections holds the initiate promise, which
    // never awaits recovery, so awaiting it cannot form a self-await cycle. Use its real result.
    const inFlight = this.pendingConnections.get(salespersonId);
    if (inFlight) {
      let waitTimer = null;
      const timedOut = new Promise((resolve) => {
        waitTimer = setTimeout(() => resolve(RECOVERY_WAIT_TIMED_OUT), this.recoveryPendingWaitMs);
        if (typeof waitTimer.unref === 'function') waitTimer.unref();
      });
      const pendingResult = await Promise.race([Promise.resolve(inFlight).catch(() => null), timedOut]);
      clearTimeout(waitTimer);
      if (pendingResult === RECOVERY_WAIT_TIMED_OUT) {
        // Connect still in progress: report pending, never claim connected, never block other accounts
        return { outcome: 'pending', reason: 'pending_connect_wait_timeout' };
      }
      if (!pendingResult || pendingResult.success === false) {
        return { outcome: 'failed', reason: 'pending_connect_failed' };
      }
      if (pendingResult.status === 'Connected') return { outcome: 'connected' };
      if (pendingResult.status === 'Waiting for QR Scan') return { outcome: 'skipped', reason: 'pairing_pending' };
      return { outcome: 'pending' };
    }
    // Live socket already owned by this salesperson: do not create a duplicate socket
    const existingSession = this.activeSessions.get(salespersonId);
    if (existingSession?.socket && !existingSession.cancelled) {
      return { outcome: 'skipped', reason: 'already_active' };
    }

    const sessionDir = this.getSessionDir(salespersonId);
    const credsFile = path.join(sessionDir, 'creds.enc');
    const legacyCredsFile = path.join(sessionDir, 'creds.json.enc');
    const hasDiskCreds = fs.existsSync(credsFile) || fs.existsSync(legacyCredsFile);
    const hasDbCreds = hasDiskCreds ? true : await WhatsAppAuthModel.hasCredentials(salespersonId);

    // If no encrypted credentials exist on disk or in PostgreSQL, we cannot recover; mark Disconnected
    if (!hasDiskCreds && !hasDbCreds) {
      console.log(`[Baileys][${opaqueAccountId(salespersonId)}] No credentials found on disk or database for recovery. Marking Disconnected.`);
      await this.syncDatabaseState({
        salespersonId,
        status: 'Disconnected',
        provider: 'baileys',
        isDemo: false,
        qrCode: null,
        qrExpiresAt: null,
        message: 'No credentials found for recovery. Please initiate a new connection.',
      });
      return { outcome: 'skipped', reason: 'no_credentials' };
    }

    try {
      const authLoadStart = Date.now();
      let recoverEpoch = 1;
      let recoverLeaseExpiresAtMs = null;
      let dbSess = null;
      if (this._isDbLeaseRequired()) {
        const leaseCheck = await this._acquireVerifiedSessionLease(salespersonId);
        if (!leaseCheck.ok) {
          console.warn(
            `[Baileys][${opaqueAccountId(salespersonId)}] Recovery blocked (${leaseCheck.errorCode}): ${leaseCheck.message}`
          );
          return { outcome: 'skipped', reason: 'lease_blocked' };
        }
        recoverEpoch = leaseCheck.accountEpoch;
        recoverLeaseExpiresAtMs = leaseCheck.leaseExpiresAtMs;
        dbSess = await WhatsAppSessionModel.findBySalespersonId(salespersonId);
      }
      const authState = await this.useAuthStateFn(sessionDir, null, salespersonId, {
        accountEpoch: recoverEpoch,
        writerId: durableSyncCoordinator.getInstanceId(),
      });
      const authLoadDurationMs = Date.now() - authLoadStart;
      perfLogger.logPerf('wa.auth.loaded', {
        salespersonId,
        authLoadDurationMs,
        authInitCalls: 1,
        authMode: 'recovery',
      });

      // Only attempt socket recovery if credentials represent a paired device with valid key material
      if (!authState.state.creds?.me || !this._hasValidAuthKeyMaterial(authState)) {
        if (db.getStatus().connected) {
          await WhatsAppSessionModel.releaseSessionLease(salespersonId, durableSyncCoordinator.getInstanceId()).catch(() => {});
        }
        console.log(`[Baileys][${opaqueAccountId(salespersonId)}] Unpaired credentials found on disk. Marking Not Connected.`);
        await this.syncDatabaseState({
          salespersonId,
          status: 'Not Connected',
          provider: 'baileys',
          isDemo: false,
          qrCode: null,
          qrExpiresAt: null,
          message: 'Device not yet paired. Please initiate connection.',
        });
        return { outcome: 'skipped', reason: 'unpaired_credentials' };
      }

      const recoveredPairedJid = authState.state.creds?.me?.id || dbSess?.paired_jid || null;
      if (db.getStatus().connected && recoveredPairedJid && !dbSess?.paired_jid) {
        db.query(
          `UPDATE whatsapp_sessions SET paired_jid = $1, updated_at = CURRENT_TIMESTAMP WHERE salesperson_id = $2 AND paired_jid IS NULL;`,
          [recoveredPairedJid, salespersonId]
        ).catch(() => {});
      }

      const sessionContext = {
        salespersonId,
        salespersonName,
        salespersonPhone,
        authState,
        socket: null,
        socketGeneration: 0,
        accountEpoch: recoverEpoch,
        leaseExpiresAtMs: recoverLeaseExpiresAtMs,
        pairedJid: recoveredPairedJid,
        stateVersion: 0,
        status: 'Connecting',
        syncStatus: 'Waiting for history',
        syncProgress: {
          messagesProcessed: 0,
          customersDiscovered: 0,
          startDate: null,
          endDate: null,
          lastSyncAt: null,
          error: null,
        },
        provider: 'baileys',
        isDemo: false,
        isRealConnection: false,
        transportConnected: false,
        credentialsPersisted: true,
        durablyPaired: true,
        historySyncCompleted: false,
        credPersistError: null,
        pendingCredsSavePromise: null,
        qrCode: null,
        qrExpiresAt: null,
        reconnectAttempts: 0,
        restartAttempts: 0,
        reconnectTimer: null,
        cancelled: false,
        message: 'Recovering WhatsApp session after backend restart...',
        syncListenerUnsubscribe: null,
        perfTimings: {
          connectRequestedAt: Date.now(),
          authLoadDurationMs,
          authInitCalls: 1,
          authMode: 'recovery',
          socketInitStartAt: Date.now(),
          socketInitDurationMs: null,
          qrGeneratedAt: null,
          restartRequiredAt: null,
          socketRestartStartAt: null,
          connectedAt: null,
          firstLiveMsgLogged: false,
          firstHistoryLogged: false,
        },
      };

      this._attachSyncProgressTracker(sessionContext);
      this.activeSessions.set(salespersonId, sessionContext);
      this._startSessionLeaseRenewal(sessionContext);
      await this.spawnSocket(sessionContext);
      // Outcome is only what the live session shows. A started socket is 'pending' until 'open'.
      if (sessionContext.status === 'Connected') return { outcome: 'connected' };
      if (
        sessionContext.socket &&
        !sessionContext.cancelled &&
        this.activeSessions.get(salespersonId) === sessionContext &&
        sessionContext.status !== 'Error'
      ) {
        return { outcome: 'pending' };
      }
      return { outcome: 'failed', reason: 'socket_not_started' };
    } catch (err) {
      console.error(`[Baileys][${opaqueAccountId(salespersonId)}] Corrupt/invalid credentials during recovery:`, err.message);
      // Safe handling of corrupt credentials: do not crash server!
      await this.syncDatabaseState({
        salespersonId,
        status: 'Error',
        provider: 'baileys',
        isDemo: false,
        qrCode: null,
        qrExpiresAt: null,
        message: `Session recovery failed: ${err.message}`,
      });
      return { outcome: 'failed', reason: 'auth_load_error' };
    }
  }

  /**
   * Recovers all active sessions found in PostgreSQL
   * @returns {Promise<{ recovered: number, total: number }>}
   */
  /**
   * Retry a lease-blocked recovery with bounded backoff. Never steals a lease: each attempt goes through
   * the normal atomic acquire, which only succeeds when the lease is expired or owned by this worker.
   */
  _scheduleLeaseRetry(salesperson) {
    const salespersonId = salesperson.id;
    this._leaseRetry.schedule(salespersonId, 1, async () => {
      const result = await this._attemptRecovery(salesperson);
      return result.reason === 'lease_blocked' ? 'blocked' : 'done';
    });
  }

  /**
   * One recovery attempt for one account. Never throws; tracks in-flight state for status reporting.
   */
  _isRecoveryInFlight(salespersonId) {
    return !this._recoveryPassDone || this._recovering.has(salespersonId) || this._leaseRetry.isPending(salespersonId);
  }

  async _attemptRecovery(salesperson) {
    const id = salesperson.id;
    this._recovering.add(id);
    try {
      return await this._recoverSessionDetailed(salesperson);
    } catch {
      return { outcome: 'failed', reason: 'exception' };
    } finally {
      this._recovering.delete(id);
    }
  }

  async recoverAllSessions() {
    // Persistent live-message spool: replay pending records after restart (no-op when spool is unavailable)
    // Background side tasks must never abort the account recovery pass below.
    try {
      MessageHandler.startLiveSpoolReplay();
    } catch (err) {
      console.warn('[Baileys] Live spool replay notice:', err?.message || err);
    }
    // Non-blocking startup recovery of durable history/media jobs and expired leases
    Promise.resolve()
      .then(() => durableSyncCoordinator.recoverOnStartup())
      .catch((err) => {
        console.warn('[Baileys] Durable startup queue recovery notice:', err?.message || err);
      });

    const activeSessions = await WhatsAppSessionModel.findActiveSessions().catch((err) => {
      this._recoveryPassDone = true; // a failed pass must not leave stored Connected rows reporting Recovering forever
      throw err;
    });
    if (!activeSessions || activeSessions.length === 0) {
      return { recovered: 0, total: 0 };
    }

    const summary = { eligible: activeSessions.length, attempted: 0, connected: 0, pending: 0, failed: 0, skipped: 0 };
    const skipReasons = {};
    const failReasons = {};
    // Each account is independent: one failure or slow account never stops the others.
    await Promise.all(
      activeSessions.map(async (session) => {
        const salesperson = {
          id: session.salesperson_id,
          name: session.salesperson_name,
          phone_number: session.salesperson_phone,
          is_active: session.salesperson_is_active,
        };

        if (!session.salesperson_found || !session.salesperson_is_active || !session.salesperson_not_deleted || !session.salesperson_monitoring_authorized) {
          summary.skipped++;
          skipReasons.salesperson_inactive = (skipReasons.salesperson_inactive || 0) + 1;
          return;
        }

        summary.attempted++;
        const result = await this._attemptRecovery(salesperson);
        if (result.reason === 'lease_blocked') this._scheduleLeaseRetry(salesperson);

        if (result.outcome === 'connected') summary.connected++;
        else if (result.outcome === 'pending') summary.pending++;
        else if (result.outcome === 'skipped') {
          summary.skipped++;
          const reason = result.reason || 'unknown';
          skipReasons[reason] = (skipReasons[reason] || 0) + 1;
        } else {
          summary.failed++;
          const reason = result.reason || 'unknown';
          failReasons[reason] = (failReasons[reason] || 0) + 1;
        }
      })
    );

    this._recoveryPassDone = true;
    // Privacy-safe: counts and enum-like reason tokens only (no ids, phones, JIDs or names)
    console.log(`[Baileys] Startup recovery summary: ${JSON.stringify({ ...summary, skipReasons, failReasons })}`);
    liveDiag.diag('recovery_summary', summary);

    return {
      recovered: summary.connected + summary.pending,
      total: summary.eligible,
      ...summary,
      skipReasons,
      failReasons,
    };
  }

  /**
   * Completely purge session socket and all session credentials on disk & database
   * @param {string} salespersonId
   */
  async purgeSession(salespersonId) {
    this._leaseRetry.cancel(salespersonId);
    this._cancelPendingDatabaseSync(salespersonId);
    removeCoordinator(salespersonId);
    MessageHandler.cancelSalespersonQueues?.(salespersonId, 'session_purged');
    MessageHandler.clearSessionIdentityCache?.(salespersonId);
    const session = this.activeSessions.get(salespersonId);
    if (session) {
      session.cancelled = true; this._clearHistoryTimers(session);
      clearTimeout(session.reconnectTimer);
      session.resolveInitialWait?.({ type: 'purged' });
      session.syncListenerUnsubscribe?.();
      this.disposeSocket(session);
      this.activeSessions.delete(salespersonId);
    }

    await WhatsAppAuthModel.clearAllForSalesperson(salespersonId);
    if (db.getStatus().connected) {
      await HistorySyncJobModel.quarantineObsoleteJobs(salespersonId, { reason: 'session_purged' }).catch(() => {});
      await WhatsAppSessionModel.releaseSessionLease(salespersonId, durableSyncCoordinator.getInstanceId()).catch(() => {});
    }
    const sessionDir = this.getSessionDir(salespersonId);
    if (fs.existsSync(sessionDir)) {
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        console.log(`[Baileys] Successfully purged session directory for salesperson: ${salespersonId}`);
      } catch (err) {
        console.error(`[Baileys] Failed to purge session directory for ${salespersonId}:`, err.message);
      }
    }
  }

  /**
   * Graceful shutdown of all active sockets, authentication flush barrier, and bounded queue drain
   */
  async shutdownAll() {
    this._leaseRetry.cancelAll();
    const activeIds = Array.from(this.activeSessions.keys());
    console.log(`[Baileys] Shutting down ${this.activeSessions.size} active WhatsApp sockets...`);
    for (const [, session] of this.activeSessions.entries()) {
      session.cancelled = true; this._clearHistoryTimers(session);
      clearTimeout(session.reconnectTimer);
      this._stopSessionLeaseRenewal(session);
      session.resolveInitialWait?.({ type: 'shutdown' });
      session.syncListenerUnsubscribe?.();
      this.disposeSocket(session);
    }
    this.activeSessions.clear();
    this.pendingConnections.clear();

    const [authShutdownRes] = await Promise.all([
      flushAllCoordinators({ graceMs: config.authPersistence?.flushTimeoutMs }).catch((err) => ({
        flushedCleanly: false,
        error: err.message,
      })),
      MessageHandler.shutdownQueues?.({ graceMs: config.queues?.shutdownGraceMs }),
    ]);

    if (db.getStatus().connected && activeIds.length > 0) {
      const ownerId = durableSyncCoordinator.getInstanceId();
      await Promise.all(
        activeIds.map((spId) => WhatsAppSessionModel.releaseSessionLease(spId, ownerId).catch(() => {}))
      );
    }

    if (authShutdownRes && !authShutdownRes.flushedCleanly) {
      console.warn('[Baileys] Incomplete auth persistence flush detected during shutdown:', JSON.stringify(authShutdownRes));
    }
    return authShutdownRes;
  }
}

module.exports = BaileysWhatsAppProvider;
