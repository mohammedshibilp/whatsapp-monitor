const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BufferJSON } = require('@whiskeysockets/baileys');
const config = require('../../config/env');
const db = require('../../config/db');
const perfLogger = require('../../utils/perfLogger');

// Same identity as the lease owner (whatsapp_sessions.owner_instance_id), so auth writes can be fenced by owner.
const { INSTANCE_ID: DEFAULT_WRITER_ID } = require('./instanceIdentity');
const registry = new Map();

/**
 * Derive an internal SHA-256 digest of a BufferJSON-serialized auth payload purely for
 * in-memory exact-duplicate comparison. Never logged or persisted.
 */
function computeInternalDigest(jsonString) {
  return crypto.createHash('sha256').update(jsonString, 'utf8').digest();
}

/**
 * Extract security- and pairing-critical properties from Baileys creds.
 * Changes to any of these bypass optional coalescing and force immediate persistence.
 */
function extractCriticalCredsSignature(creds) {
  if (!creds || typeof creds !== 'object') return 'invalid';
  return JSON.stringify(
    {
      meId: creds.me?.id || null,
      meLid: creds.me?.lid || null,
      registered: Boolean(creds.registered),
      registrationId: creds.registrationId ?? null,
      advSecretKey: creds.advSecretKey || null,
      noisePub: creds.noiseKey?.public ? Buffer.from(creds.noiseKey.public).toString('base64') : null,
      signedIdPub: creds.signedIdentityKey?.public
        ? Buffer.from(creds.signedIdentityKey.public).toString('base64')
        : null,
      signedPreKeyId: creds.signedPreKey?.keyId ?? null,
      accountSig: creds.account?.accountSignature ? Buffer.from(creds.account.accountSignature).toString('base64') : null,
      deviceSig: creds.account?.deviceSignature ? Buffer.from(creds.account.deviceSignature).toString('base64') : null,
      signalIdentitiesLen: Array.isArray(creds.signalIdentities) ? creds.signalIdentities.length : 0,
      pairingCode: creds.pairingCode || null,
    },
    BufferJSON.replacer
  );
}

/**
 * Atomic file write using temporary encrypted file + rename so truncated plaintext or ciphertext
 * files cannot remain after partial writes.
 */
async function atomicWriteEncryptedFile(filePath, encryptedBuffer) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${crypto.randomUUID().slice(0, 8)}`;
  try {
    await fs.promises.writeFile(tmpPath, encryptedBuffer, { mode: 0o600 });
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Per-session serialized, revision-fenced, deduplicating persistence coordinator
 * for Baileys encrypted credentials and Signal protocol keys.
 */
class AuthPersistenceCoordinator {
  constructor(sessionKey, options = {}) {
    this.sessionKey = sessionKey;
    this.salespersonId = options.salespersonId || null;

    this.epoch = 1;
    this.accountEpoch = Number(options.accountEpoch || 1);
    this.revision = Number(options.initialRevision || 0);
    this.writerId = options.writerId || DEFAULT_WRITER_ID;
    this.socketGeneration = options.socketGeneration ?? null;
    this.pairedJid = options.pairedJid || null;
    this.shuttingDown = false;

    // Strict async FIFO chain preventing concurrent overlapping writes
    this.chainTail = Promise.resolve();
    this.activeWritePromises = new Set();
    this.pendingChainCount = 0;

    // Internal duplicate detection (epoch-scoped, verified-durable only)
    this.durableCredsDigest = null;
    this.durableCredsEpoch = 0;
    this.durableCredsCriticalSig = null;
    this.durableCredsVerified = false;
    this.durableKeyDigests = new Map(); // safeKey -> { digest: Buffer, epoch: number }

    // Safe optional coalescing state (strictly non-critical already-paired creds updates only)
    this.coalesceTimer = null;
    this.pendingCoalesced = null; // { snapshot, digest, json, epoch, socketGeneration, pairedJid, revision, waiters, firstQueuedAt, persistFn }

    // Decoded key cache for fast reads without repeated decryption/DB round trips
    this.decodedCache = new Map(); // cacheKey -> { value, digest, cachedAt }

    this.configOverrides = { ...options.configOverrides };

    this.metrics = {
      credsUpdatesReceived: 0,
      keyGetCalls: 0,
      keySetCalls: 0,
      keySetMutations: 0,
      keySetTotalMs: 0,
      keySetDbMs: 0,
      keyBatchFunctionCalls: 0,
      keyBatchTransactionalCalls: 0,
      keySetDiskMs: 0,
      dbReads: 0,
      dbWrites: 0,
      diskReads: 0,
      diskWrites: 0,
      encryptOps: 0,
      decryptOps: 0,
      encryptDurationMs: 0,
      decryptDurationMs: 0,
      duplicateWritesSkipped: 0,
      coalescedWrites: 0,
      immediateWrites: 0,
      staleWritesRejected: 0,
      persistenceFailures: 0,
      retryAttempts: 0,
      cacheHits: 0,
      cacheMisses: 0,
      lastFlushDurationMs: 0,
      totalWaitMs: 0,
      lastPayloadSizeBytes: 0,
      peakQueueDepth: 0,
    };
  }

  getSettings() {
    const base = config.authPersistence || {};
    return {
      coalesceEnabled: this.configOverrides.coalesceEnabled ?? base.coalesceEnabled ?? false,
      coalesceMs: this.configOverrides.coalesceMs ?? base.coalesceMs ?? 100,
      maxFlushDelayMs: this.configOverrides.maxFlushDelayMs ?? base.maxFlushDelayMs ?? 500,
      maxRetries: this.configOverrides.maxRetries ?? base.maxRetries ?? 2,
      flushTimeoutMs: this.configOverrides.flushTimeoutMs ?? base.flushTimeoutMs ?? 5000,
      maxPendingWritesPerSession: this.configOverrides.maxPendingWritesPerSession ?? base.maxPendingWritesPerSession ?? 128,
    };
  }

  configure(overrides = {}) {
    this.configOverrides = { ...this.configOverrides, ...overrides };
  }

  /**
   * Initialize durable monotonic (accountEpoch, revision) baseline loaded from PostgreSQL.
   */
  initDurablePosition({ accountEpoch = null, maxRevision = null } = {}) {
    if (accountEpoch !== null && accountEpoch !== undefined) {
      const e = Number(accountEpoch);
      if (Number.isFinite(e) && e > this.accountEpoch) {
        this.accountEpoch = e;
      }
    }
    if (maxRevision !== null && maxRevision !== undefined) {
      const r = Number(maxRevision);
      if (Number.isFinite(r) && r > this.revision) {
        this.revision = r;
      }
    }
  }

  /**
   * Advance durable accountEpoch on explicit QR reset, logout, or account swap.
   */
  advanceAccountEpoch(nextEpoch = null) {
    const target = nextEpoch !== null && nextEpoch !== undefined ? Number(nextEpoch) : this.accountEpoch + 1;
    if (Number.isFinite(target) && target > this.accountEpoch) {
      this.accountEpoch = target;
      this.revision = 0;
    } else {
      this.accountEpoch += 1;
      this.revision = 0;
    }
    this.invalidate('account_epoch_advanced');
    return this.accountEpoch;
  }

  bindSocketIdentity({ socketGeneration = null, pairedJid = null } = {}) {
    if (pairedJid && this.pairedJid && this.pairedJid !== pairedJid) {
      // Account swap detected: fence prior account state so old writes cannot overwrite new account
      this.invalidate('paired_jid_changed');
    }
    if (socketGeneration !== null && socketGeneration !== undefined) {
      this.socketGeneration = socketGeneration;
    }
    if (pairedJid) {
      this.pairedJid = pairedJid;
    }
  }

  /**
   * Mark initial credentials read from durable store as known-clean so unchanged saveCreds()
   * calls do not write redundantly on reconnect or startup.
   */
  seedLoadedCreds(creds, { durableVerified = false } = {}) {
    if (!creds || typeof creds !== 'object') return;
    try {
      const json = JSON.stringify(creds, BufferJSON.replacer);
      this.durableCredsDigest = computeInternalDigest(json);
      this.durableCredsEpoch = this.epoch;
      this.durableCredsCriticalSig = extractCriticalCredsSignature(creds);
      this.durableCredsVerified = Boolean(durableVerified);
      this.pairedJid = creds.me?.id || this.pairedJid;
      this.metrics.lastPayloadSizeBytes = Buffer.byteLength(json, 'utf8');
    } catch {
      this.durableCredsVerified = false;
    }
  }

  seedLoadedKey(safeKey, value) {
    if (!safeKey || value === undefined || value === null) return;
    try {
      const json = JSON.stringify(value, BufferJSON.replacer);
      const digest = computeInternalDigest(json);
      this.decodedCache.set(safeKey, { value, digest, cachedAt: Date.now() });
      this.durableKeyDigests.set(safeKey, { digest, epoch: this.epoch });
    } catch {
      // Ignore un-cacheable shape
    }
  }

  invalidateCachedKey(safeKey) {
    this.decodedCache.delete(safeKey);
    this.durableKeyDigests.delete(safeKey);
  }

  getCachedKey(safeKey) {
    const entry = this.decodedCache.get(safeKey);
    if (!entry) {
      this.metrics.cacheMisses++;
      return undefined;
    }
    this.metrics.cacheHits++;
    return entry.value;
  }

  isFenced(expectedEpoch, expectedSocketGen = null, expectedPairedJid = null) {
    if (expectedEpoch !== this.epoch) return true;
    if (
      expectedSocketGen !== null &&
      expectedSocketGen !== undefined &&
      this.socketGeneration !== null &&
      this.socketGeneration !== expectedSocketGen
    ) {
      return true;
    }
    if (expectedPairedJid && this.pairedJid && expectedPairedJid !== this.pairedJid) {
      return true;
    }
    return false;
  }

  /**
   * A failed or fenced critical/flush write must never leave the last successful verification in place:
   * otherwise health reports durable pairing and an identical retry is skipped as a duplicate.
   */
  _markCredsNotDurable() {
    this.durableCredsVerified = false;
    this.durableCredsDigest = null;
    this.durableCredsCriticalSig = null;
  }

  /**
   * Invalidate all in-flight and queued coalesced auth writes (e.g. logout, purge, reset, account change).
   */
  invalidate(reason = 'invalidated') {
    this.epoch++;
    this.durableCredsDigest = null;
    this.durableCredsCriticalSig = null;
    this.durableCredsVerified = false;
    this.durableKeyDigests.clear();
    this.decodedCache.clear();

    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }

    if (this.pendingCoalesced) {
      const pending = this.pendingCoalesced;
      this.pendingCoalesced = null;
      this.metrics.staleWritesRejected += Math.max(1, pending.waiters.length);
      perfLogger.logPerf('wa.auth.stale_discarded', {
        salespersonId: this.salespersonId,
        reason,
        discardedWaiters: pending.waiters.length,
        epoch: this.epoch,
      });
      for (const w of pending.waiters) {
        w.resolve({ status: 'stale_rejected', reason });
      }
    }
  }

  /**
   * Enqueue a serialized async operation on this salesperson's auth persistence chain.
   * Ensures mutex release on both resolve and reject.
   */
  enqueueSerialized(fn, options = {}) {
    const settings = this.getSettings();
    const enqueueAt = Date.now();
    const expectedEpoch = options.epoch ?? this.epoch;
    const expectedGen = options.socketGeneration ?? null;
    const expectedPairedJid = options.pairedJid ?? null;

    if (this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
      this.metrics.staleWritesRejected++;
      const staleErr = new Error('Stale authentication write rejected (session fenced).');
      staleErr.code = 'STALE_AUTH_WRITE';
      return Promise.reject(staleErr);
    }

    if (this.pendingChainCount >= settings.maxPendingWritesPerSession && !options.bypassLimit) {
      const err = new Error('Authentication persistence queue capacity exceeded.');
      err.code = 'AUTH_QUEUE_OVERFLOW';
      return Promise.reject(err);
    }

    this.pendingChainCount++;
    this.metrics.peakQueueDepth = Math.max(this.metrics.peakQueueDepth, this.pendingChainCount);

    const runTask = async () => {
      this.metrics.totalWaitMs += Date.now() - enqueueAt;
      this.lastQueueWaitMs = Date.now() - enqueueAt; // queue wait of the task now starting (serialized per account)
      try {
        if (this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
          this.metrics.staleWritesRejected++;
          const staleErr = new Error('Stale authentication write rejected before commit.');
          staleErr.code = 'STALE_AUTH_WRITE';
          throw staleErr;
        }
        return await fn();
      } finally {
        this.pendingChainCount = Math.max(0, this.pendingChainCount - 1);
      }
    };

    const next = this.chainTail.then(runTask, runTask);
    this.activeWritePromises.add(next);
    next.then(
      () => this.activeWritePromises.delete(next),
      () => this.activeWritePromises.delete(next)
    );
    this.chainTail = next.catch(() => {});
    return next;
  }

  /**
   * Determine if a creds snapshot contains a critical identity/cryptographic state change
   * or cannot be safely coalesced.
   */
  _isCriticalCredsUpdate(creds, settings) {
    if (!settings.coalesceEnabled || settings.coalesceMs <= 0) return true;
    if (!this.durableCredsVerified || this.durableCredsEpoch !== this.epoch) return true;
    if (!creds?.me?.id) return true; // Never coalesce pre-pairing / registration creds
    const nextCriticalSig = extractCriticalCredsSignature(creds);
    return nextCriticalSig !== this.durableCredsCriticalSig;
  }

  /**
   * Schedule or execute a `creds.update` save with:
   * - Exact duplicate elimination (post-verification)
   * - Immediate serialized durability for initial/pairing/critical identity transitions
   * - Bounded coalescing for verified non-critical creds snapshots
   */
  saveCreds(creds, persistCredsFn, options = {}) {
    this.metrics.credsUpdatesReceived++;
    if (!creds || typeof creds !== 'object') {
      return Promise.resolve({ skipped: true, reason: 'invalid_creds' });
    }

    const reqEpoch = options.epoch ?? this.epoch;
    const reqGen = options.socketGeneration ?? null;
    const reqPairedJid = options.pairedJid ?? null;

    if (this.isFenced(reqEpoch, reqGen, reqPairedJid)) {
      this.metrics.staleWritesRejected++;
      const err = new Error('Stale socket/session attempted saveCreds().');
      err.code = 'STALE_AUTH_WRITE';
      return Promise.reject(err);
    }

    if (this.shuttingDown && !options.allowDuringShutdown) {
      const err = new Error('Authentication persistence rejected after shutdown initiated.');
      err.code = 'AUTH_SHUTTING_DOWN';
      return Promise.reject(err);
    }

    const jsonString = JSON.stringify(creds, BufferJSON.replacer);
    const digest = computeInternalDigest(jsonString);
    this.metrics.lastPayloadSizeBytes = Buffer.byteLength(jsonString, 'utf8');

    // Exact duplicate check against already verified durable state (and no pending newer coalesced write)
    if (
      !this.pendingCoalesced &&
      this.durableCredsVerified &&
      this.durableCredsEpoch === this.epoch &&
      this.durableCredsDigest &&
      digest.equals(this.durableCredsDigest)
    ) {
      this.metrics.duplicateWritesSkipped++;
      perfLogger.logPerf('wa.auth.duplicate_skipped', {
        salespersonId: this.salespersonId,
        keyType: 'creds',
        revision: this.revision,
      });
      return Promise.resolve({ skipped: true, reason: 'exact_duplicate', revision: this.revision });
    }

    // If incoming matches already-pending coalesced snapshot exactly, join that flush waiter list
    if (
      this.pendingCoalesced &&
      this.pendingCoalesced.epoch === reqEpoch &&
      digest.equals(this.pendingCoalesced.digest)
    ) {
      this.metrics.duplicateWritesSkipped++;
      return new Promise((resolve, reject) => {
        this.pendingCoalesced.waiters.push({ resolve, reject });
      });
    }

    const settings = this.getSettings();
    const isCritical = options.forceImmediate || this._isCriticalCredsUpdate(creds, settings);

    if (isCritical) {
      // Cancel any superseded coalesced update and persist latest complete snapshot immediately
      const carriedWaiters = this._drainCoalescedWaitersForSupersede();
      this.metrics.immediateWrites++;
      const myEpoch = this.accountEpoch;
      const myRev = ++this.revision;

      const writePromise = this.enqueueSerialized(
        async () => {
          try {
            await this._executeWithRetry(
              () => persistCredsFn({
                creds,
                jsonString,
                digest,
                accountEpoch: myEpoch,
                revision: myRev,
                writerId: this.writerId,
                critical: true,
              }),
              settings,
              reqEpoch,
              reqGen,
              reqPairedJid
            );
          } catch (err) {
            this._markCredsNotDurable();
            throw err;
          }
          this.durableCredsDigest = digest;
          this.durableCredsEpoch = reqEpoch;
          this.durableCredsCriticalSig = extractCriticalCredsSignature(creds);
          this.durableCredsVerified = true;
          this.pairedJid = creds.me?.id || this.pairedJid;
          perfLogger.logPerf('wa.auth.creds_persisted', {
            salespersonId: this.salespersonId,
            mode: 'immediate',
            revision: myRev,
            payloadBytes: this.metrics.lastPayloadSizeBytes,
          });
          return { persisted: true, mode: 'immediate', revision: myRev };
        },
        { epoch: reqEpoch, socketGeneration: reqGen, pairedJid: reqPairedJid }
      );

      for (const w of carriedWaiters) {
        writePromise.then(w.resolve, w.reject);
      }
      return writePromise;
    }

    // Safe non-critical snapshot coalescing (strictly bounded by maxFlushDelayMs)
    this.metrics.coalescedWrites++;
    const myEpoch = this.accountEpoch;
    const myRev = ++this.revision;
    const now = Date.now();

    return new Promise((resolve, reject) => {
      if (!this.pendingCoalesced || this.pendingCoalesced.epoch !== reqEpoch) {
        this.pendingCoalesced = {
          credsJson: jsonString,
          digest,
          criticalSig: extractCriticalCredsSignature(creds),
          epoch: reqEpoch,
          accountEpoch: myEpoch,
          socketGeneration: reqGen,
          pairedJid: reqPairedJid,
          revision: myRev,
          firstQueuedAt: now,
          persistCredsFn,
          waiters: [{ resolve, reject }],
        };
      } else {
        this.pendingCoalesced.credsJson = jsonString;
        this.pendingCoalesced.digest = digest;
        this.pendingCoalesced.criticalSig = extractCriticalCredsSignature(creds);
        this.pendingCoalesced.accountEpoch = myEpoch;
        this.pendingCoalesced.revision = myRev;
        this.pendingCoalesced.persistCredsFn = persistCredsFn;
        this.pendingCoalesced.waiters.push({ resolve, reject });
      }

      const elapsed = now - this.pendingCoalesced.firstQueuedAt;
      const remainingMax = Math.max(0, settings.maxFlushDelayMs - elapsed);
      const nextDelay = Math.min(settings.coalesceMs, remainingMax);

      if (this.coalesceTimer) {
        clearTimeout(this.coalesceTimer);
        this.coalesceTimer = null;
      }

      if (nextDelay <= 0) {
        this._flushCoalescedCredsNow();
      } else {
        this.coalesceTimer = setTimeout(() => {
          this.coalesceTimer = null;
          this._flushCoalescedCredsNow();
        }, nextDelay);
      }
    });
  }

  _drainCoalescedWaitersForSupersede() {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (!this.pendingCoalesced) return [];
    const waiters = this.pendingCoalesced.waiters || [];
    this.pendingCoalesced = null;
    return waiters;
  }

  _flushCoalescedCredsNow() {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    const batch = this.pendingCoalesced;
    if (!batch) return Promise.resolve({ skipped: true });
    this.pendingCoalesced = null;

    const settings = this.getSettings();
    const run = this.enqueueSerialized(
      async () => {
        if (this.isFenced(batch.epoch, batch.socketGeneration, batch.pairedJid)) {
          this.metrics.staleWritesRejected++;
          this._markCredsNotDurable();
          const staleErr = new Error('Coalesced creds write fenced before execution.');
          staleErr.code = 'STALE_AUTH_WRITE';
          throw staleErr;
        }
        try {
          await this._executeWithRetry(
            () => batch.persistCredsFn({
              jsonString: batch.credsJson,
              digest: batch.digest,
              accountEpoch: batch.accountEpoch || this.accountEpoch,
              revision: batch.revision,
              writerId: this.writerId,
              critical: false,
            }),
            settings,
            batch.epoch,
            batch.socketGeneration,
            batch.pairedJid
          );
        } catch (err) {
          this._markCredsNotDurable();
          throw err;
        }
        this.durableCredsDigest = batch.digest;
        this.durableCredsEpoch = batch.epoch;
        this.durableCredsCriticalSig = batch.criticalSig;
        this.durableCredsVerified = true;
        perfLogger.logPerf('wa.auth.creds_persisted', {
          salespersonId: this.salespersonId,
          mode: 'coalesced',
          revision: batch.revision,
          coalescedCount: batch.waiters.length,
          delayMs: Date.now() - batch.firstQueuedAt,
        });
        return { persisted: true, mode: 'coalesced', revision: batch.revision };
      },
      {
        epoch: batch.epoch,
        socketGeneration: batch.socketGeneration,
        pairedJid: batch.pairedJid,
        bypassLimit: true,
      }
    );

    run.then(
      (res) => {
        for (const w of batch.waiters) w.resolve(res);
      },
      (err) => {
        for (const w of batch.waiters) w.reject(err);
      }
    );

    return run;
  }

  /**
   * Immediately serialize and commit required Signal protocol key mutations/deletions.
   * Never delayed or coalesced.
   */
  persistKeyMutations(mutations, persistBatchFn, options = {}) {
    this.metrics.keySetCalls++;
    const reqEpoch = options.epoch ?? this.epoch;
    const reqGen = options.socketGeneration ?? null;
    const reqPairedJid = options.pairedJid ?? null;

    if (this.isFenced(reqEpoch, reqGen, reqPairedJid)) {
      this.metrics.staleWritesRejected++;
      const err = new Error('Stale socket attempted Signal key mutation.');
      err.code = 'STALE_AUTH_WRITE';
      return Promise.reject(err);
    }

    if (this.shuttingDown && !options.allowDuringShutdown) {
      const err = new Error('Signal key mutation rejected during shutdown.');
      err.code = 'AUTH_SHUTTING_DOWN';
      return Promise.reject(err);
    }

    const settings = this.getSettings();
    const myEpoch = this.accountEpoch;
    const myRev = ++this.revision;
    const tStart = Date.now();

    return this.enqueueSerialized(
      async () => {
        try {
          const result = await this._executeWithRetry(
            () => persistBatchFn(mutations, myRev, reqEpoch, { accountEpoch: myEpoch, writerId: this.writerId }),
            settings,
            reqEpoch,
            reqGen,
            reqPairedJid
          );
          return result;
        } finally {
          // Includes queue wait and retries: the latency the Baileys decrypt path actually observes
          this.metrics.keySetTotalMs += Date.now() - tStart;
        }
      },
      { epoch: reqEpoch, socketGeneration: reqGen, pairedJid: reqPairedJid }
    );
  }

  async _executeWithRetry(fn, settings, expectedEpoch, expectedGen, expectedPairedJid) {
    const maxRetries = settings.maxRetries ?? 2;
    const retryDelays = [150, 350, 700];
    let attempt = 0;

    while (true) {
      if (this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
        const staleErr = new Error('Auth write aborted: session fenced.');
        staleErr.code = 'STALE_AUTH_WRITE';
        throw staleErr;
      }

      try {
        return await fn();
      } catch (err) {
        if (err?.code === 'STALE_AUTH_WRITE') throw err;
        if (err?.code === 'AUTH_OWNERSHIP_UNVERIFIED') {
          // Lease not currently held: a brief retry, then keep the write for replay after a successful renewal.
          if (attempt < 2 && !this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
            attempt++;
            await new Promise((r) => setTimeout(r, retryDelays[attempt - 1] || 350));
            continue;
          }
          this.deferredOwnershipWrites = this.deferredOwnershipWrites || [];
          this.deferredOwnershipWrites.push({ fn, epoch: expectedEpoch, gen: expectedGen, pairedJid: expectedPairedJid });
          this.metrics.ownershipDeferred = (this.metrics.ownershipDeferred || 0) + 1;
          throw err;
        }
        const isTransient =
          db.isConnectionError?.(err) ||
          db.isTransientTransactionError?.(err) ||
          err?.code === 'ETIMEDOUT' ||
          err?.code === 'ECONNRESET' ||
          err?.code === 'ECONNREFUSED' ||
          err?.code === '53300';

        if (isTransient && attempt < maxRetries && !this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
          attempt++;
          this.metrics.retryAttempts++;
          perfLogger.logPerf('wa.auth.retry', {
            salespersonId: this.salespersonId,
            attempt,
            error: err.message,
          });
          await new Promise((r) => setTimeout(r, retryDelays[attempt - 1] || 350));
          continue;
        }

        this.metrics.persistenceFailures++;
        perfLogger.logPerf('wa.auth.persistence_error', {
          salespersonId: this.salespersonId,
          attempts: attempt + 1,
          transient: Boolean(isTransient),
          error: err.message,
        });
        throw err;
      }
    }
  }

  /**
   * Reliable Flush Barrier: flushes pending coalesced creds immediately and awaits
   * completion of all pending serialized auth operations up to timeoutMs.
   */
  /**
   * Replay auth writes deferred for ownership, in original order. Called after a successful lease renewal.
   * A write still refused for ownership is kept (with later writes) for the next renewal. A write from a
   * superseded socket or rejected as stale (a newer revision already persisted) is dropped and counted.
   */
  async retryDeferredOwnership() {
    const queue = this.deferredOwnershipWrites || [];
    if (queue.length === 0) return { retried: 0, persisted: 0, requeued: 0, superseded: 0 };
    this.deferredOwnershipWrites = [];
    const stats = { retried: queue.length, persisted: 0, requeued: 0, superseded: 0 };
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      if (this.isFenced(item.epoch, item.gen, item.pairedJid)) {
        stats.superseded++;
        continue;
      }
      try {
        await item.fn();
        stats.persisted++;
      } catch (err) {
        if (err?.code === 'AUTH_OWNERSHIP_UNVERIFIED') {
          this.deferredOwnershipWrites.push(...queue.slice(i));
          stats.requeued = queue.length - i;
          break;
        }
        stats.superseded++;
      }
    }
    return stats;
  }

  async flushAuthState(options = {}) {
    const startAt = Date.now();
    const settings = this.getSettings();
    const timeoutMs = options.timeoutMs ?? settings.flushTimeoutMs;
    const expectedEpoch = options.epoch ?? this.epoch;
    const expectedGen = options.socketGeneration ?? null;
    const expectedPairedJid = options.pairedJid ?? null;

    if (this.isFenced(expectedEpoch, expectedGen, expectedPairedJid)) {
      this.metrics.staleWritesRejected++;
      const staleErr = new Error('Cannot flush stale authentication session.');
      staleErr.code = 'STALE_AUTH_WRITE';
      throw staleErr;
    }

    let firstError = null;
    const inFlightBefore = Array.from(this.activeWritePromises).map((p) =>
      p.catch((err) => {
        if (!firstError) firstError = err;
      })
    );
    const coalesceRun = this._flushCoalescedCredsNow().catch((err) => {
      if (!firstError) firstError = err;
    });

    const combined = Promise.all([...inFlightBefore, coalesceRun]);
    let timer = null;
    const timedOut = await Promise.race([
      combined.then(() => false),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);

    this.metrics.lastFlushDurationMs = Date.now() - startAt;
    perfLogger.logPerf('wa.auth.flushed', {
      salespersonId: this.salespersonId,
      reason: options.reason || 'explicit',
      flushDurationMs: this.metrics.lastFlushDurationMs,
      timedOut,
      hadError: Boolean(firstError),
    });

    if (timedOut) {
      const err = new Error(`Authentication flush timed out after ${timeoutMs}ms`);
      err.code = 'AUTH_FLUSH_TIMEOUT';
      throw err;
    }
    if (firstError) {
      throw firstError;
    }

    return {
      flushed: true,
      durationMs: this.metrics.lastFlushDurationMs,
      revision: this.revision,
    };
  }

  async shutdown(options = {}) {
    this.shuttingDown = true;
    const graceMs = options.graceMs ?? this.getSettings().flushTimeoutMs;
    try {
      await this.flushAuthState({
        timeoutMs: graceMs,
        reason: 'shutdown',
      });
      return { flushedCleanly: true, error: null };
    } catch (err) {
      return { flushedCleanly: false, error: err.message };
    }
  }

  getMetrics() {
    return {
      ...this.metrics,
      accountEpoch: this.accountEpoch,
      revision: this.revision,
      writerId: this.writerId,
      epoch: this.epoch,
      pendingQueueDepth: this.pendingChainCount,
      hasPendingCoalesced: Boolean(this.pendingCoalesced),
      durableCredsVerified: this.durableCredsVerified,
      decodedCacheSize: this.decodedCache.size,
    };
  }
}

function getCoordinator(sessionKey, options = {}) {
  let coord = registry.get(sessionKey);
  if (!coord) {
    coord = new AuthPersistenceCoordinator(sessionKey, options);
    registry.set(sessionKey, coord);
  } else {
    if (options.salespersonId && !coord.salespersonId) {
      coord.salespersonId = options.salespersonId;
    }
    if (options.configOverrides) {
      coord.configure(options.configOverrides);
    }
  }
  return coord;
}

function removeCoordinator(sessionKey) {
  const existing = registry.get(sessionKey);
  if (existing) {
    existing.invalidate('coordinator_removed');
    registry.delete(sessionKey);
  }
}

async function flushAllCoordinators(options = {}) {
  const entries = Array.from(registry.entries());
  const results = await Promise.all(
    entries.map(async ([key, coord]) => {
      const outcome = await coord.shutdown(options);
      return { sessionKey: key, ...outcome };
    })
  );
  return {
    total: entries.length,
    flushedCleanly: results.every((r) => r.flushedCleanly),
    results,
  };
}

function resetRegistryForTests() {
  for (const coord of registry.values()) {
    coord.invalidate('test_reset');
  }
  registry.clear();
}

module.exports = {
  AuthPersistenceCoordinator,
  atomicWriteEncryptedFile,
  extractCriticalCredsSignature,
  getCoordinator,
  removeCoordinator,
  flushAllCoordinators,
  resetRegistryForTests,
};
