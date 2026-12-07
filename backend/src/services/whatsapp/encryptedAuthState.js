const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const sessionCrypto = require('./sessionCrypto');
const WhatsAppAuthModel = require('../../models/whatsappAuthModel');
const perfLogger = require('../../utils/perfLogger');

// Bounded parallelism for per-key disk mirror writes (each key is a separate file)
const KEY_DISK_CONCURRENCY = 8;
const {
  atomicWriteEncryptedFile,
  getCoordinator,
} = require('./AuthPersistenceCoordinator');

const CRED_FILENAME = 'creds';

function sanitizeFilename(name) {
  return name.replace(/\//g, '__').replace(/:/g, '-').replace(/[/\\?%*:|"<>]/g, '_');
}

function getFilePath(sessionDir, file) {
  return path.join(sessionDir, `${sanitizeFilename(file)}.enc`);
}

function getMetaFilePath(sessionDir, file) {
  return path.join(sessionDir, `${sanitizeFilename(file)}.meta.enc`);
}

function compareRevisionOrder(aEpoch, aRev, bEpoch, bRev) {
  const ea = Number(aEpoch || 0);
  const eb = Number(bEpoch || 0);
  if (ea !== eb) return ea > eb ? 1 : -1;
  const ra = Number(aRev || 0);
  const rb = Number(bRev || 0);
  if (ra !== rb) return ra > rb ? 1 : -1;
  return 0;
}

/** Runs fn over items with at most `limit` in flight. Results keep input order; the first error rejects. */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function encryptTimed(plaintext, encKey, coordinator) {
  const start = Date.now();
  const buf = sessionCrypto.encrypt(plaintext, encKey);
  if (coordinator) {
    coordinator.metrics.encryptOps++;
    coordinator.metrics.encryptDurationMs += Date.now() - start;
  }
  return buf;
}

function decryptTimed(encryptedBuffer, encKey, coordinator) {
  const start = Date.now();
  const buf = sessionCrypto.decrypt(encryptedBuffer, encKey);
  if (coordinator) {
    coordinator.metrics.decryptOps++;
    coordinator.metrics.decryptDurationMs += Date.now() - start;
  }
  return buf;
}

/**
 * Custom Multi-File Auth State adapter with AES-256-GCM authenticated encryption at rest,
 * serialized monotonic writes, atomic local file replacement, bulk PostgreSQL key access,
 * and safe non-critical creds coalescing.
 *
 * Preserves exact existing AES-256-GCM storage format (`[12B IV][16B AuthTag][Ciphertext]`)
 * and `whatsapp_auth_keys` schema compatibility.
 *
 * @param {string} sessionDir Directory to store encrypted session cache files
 * @param {Buffer|null} [customKey] Optional derived 32-byte encryption key
 * @param {string|null} [salespersonId] Optional salesperson UUID for PostgreSQL persistence
 * @param {Object} [options] Optional coordinator & persistence controls
 */
async function useEncryptedAuthState(sessionDir, customKey = null, salespersonId = null, options = {}) {
  const initStartAt = Date.now();

  // Fail closed immediately on invalid encryption key configuration before touching state
  const encKey = customKey || sessionCrypto.getEncryptionKey();
  if (!Buffer.isBuffer(encKey) || encKey.length !== 32) {
    const err = new Error('Invalid encryption key configuration: expected 32-byte AES-256 key.');
    err.code = 'INVALID_ENCRYPTION_KEY';
    throw err;
  }

  let diskAvailable = true;
  try {
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  } catch (dirErr) {
    diskAvailable = false;
    if (!salespersonId) {
      throw dirErr;
    }
    console.warn(`[EncryptedAuthState] Local session directory unavailable (${dirErr.message}); relying on PostgreSQL persistence.`);
  }

  const coordinatorKey = options.coordinatorKey || salespersonId || `dir:${path.resolve(sessionDir)}`;
  const coordinator =
    options.coordinator ||
    getCoordinator(coordinatorKey, {
      salespersonId,
      accountEpoch: options.accountEpoch,
      writerId: options.writerId,
      configOverrides: options.configOverrides,
    });

  if (options.socketGeneration !== undefined || options.pairedJid !== undefined) {
    coordinator.bindSocketIdentity({
      socketGeneration: options.socketGeneration ?? null,
      pairedJid: options.pairedJid ?? null,
    });
  }

  let dbMetaSummary = null;
  if (salespersonId) {
    dbMetaSummary = await WhatsAppAuthModel.getKeyMetadataSummary(salespersonId);
    coordinator.initDurablePosition({
      accountEpoch: Math.max(Number(options.accountEpoch || 1), dbMetaSummary.maxAccountEpoch || 1),
      maxRevision: dbMetaSummary.maxRevision || 0,
    });
  }

  let boundEpoch = coordinator.epoch;
  let boundSocketGen = options.socketGeneration ?? coordinator.socketGeneration ?? null;
  let preferDbKeys = false;

  const readLocalMeta = async (file) => {
    const metaPath = getMetaFilePath(sessionDir, file);
    if (!diskAvailable || !fs.existsSync(metaPath)) return { accountEpoch: 0, revision: 0 };
    try {
      const encMeta = await fs.promises.readFile(metaPath);
      const decMeta = decryptTimed(encMeta, encKey, coordinator);
      const parsed = JSON.parse(decMeta.toString('utf8'));
      return {
        accountEpoch: Number(parsed?.accountEpoch || 0),
        revision: Number(parsed?.revision || 0),
      };
    } catch {
      return { accountEpoch: 0, revision: 0 };
    }
  };

  const writeLocalMeta = async (file, { accountEpoch, revision, writerId }) => {
    if (!diskAvailable) return;
    const metaPath = getMetaFilePath(sessionDir, file);
    const metaBuf = encryptTimed(
      JSON.stringify({ accountEpoch: Number(accountEpoch || 1), revision: Number(revision || 1), writerId: writerId || null }),
      encKey,
      coordinator
    );
    await atomicWriteEncryptedFile(metaPath, metaBuf);
    coordinator.metrics.diskWrites++;
  };

  /**
   * Read & decrypt one file from local disk or PostgreSQL fallback with explicit error visibility.
   */
  const readSingleKey = async (file) => {
    const safeKey = sanitizeFilename(file);
    const cached = coordinator.getCachedKey(safeKey);
    if (cached !== undefined) {
      return { value: cached, source: 'cache', dbError: null, decryptError: null };
    }

    const filePath = getFilePath(sessionDir, file);
    let localDecrypted = null;
    let localDecryptErr = null;
    let diskMeta = { accountEpoch: 0, revision: 0 };

    if (diskAvailable && fs.existsSync(filePath)) {
      try {
        coordinator.metrics.diskReads++;
        const localBuf = await fs.promises.readFile(filePath);
        const dec = decryptTimed(localBuf, encKey, coordinator);
        localDecrypted = JSON.parse(dec.toString('utf8'), BufferJSON.reviver);
        diskMeta = await readLocalMeta(file);
      } catch (err) {
        localDecryptErr = err;
      }
    }

    // For individual Signal keys, valid local cache hit avoids extra DB read unless DB held a newer revision for this session
    if (localDecrypted !== null && file !== CRED_FILENAME && !preferDbKeys) {
      coordinator.seedLoadedKey(safeKey, localDecrypted);
      return { value: localDecrypted, source: 'disk', dbError: null, decryptError: null };
    }

    let dbDecrypted = null;
    let dbEpoch = 0;
    let dbRevision = 0;
    let dbError = null;
    let dbDecryptErr = null;
    let dbBuf = null;

    if (salespersonId) {
      coordinator.metrics.dbReads++;
      const dbMeta = await WhatsAppAuthModel.getEncryptedKeyWithMeta(salespersonId, safeKey);
      dbError = dbMeta.dbError;
      dbEpoch = Number(dbMeta.accountEpoch || 0);
      dbRevision = Number(dbMeta.revision || 0);
      if (dbMeta.encryptedPayload) {
        dbBuf = dbMeta.encryptedPayload;
        try {
          const dec = decryptTimed(dbBuf, encKey, coordinator);
          dbDecrypted = JSON.parse(dec.toString('utf8'), BufferJSON.reviver);
        } catch (err) {
          dbDecryptErr = err;
        }
      }
    }

    // Clock-independent authoritative conflict resolution: PostgreSQL (account_epoch, revision) ordering
    let chosen = null;
    let source = null;

    if (localDecrypted !== null && dbDecrypted !== null) {
      const cmp = compareRevisionOrder(dbEpoch, dbRevision, diskMeta.accountEpoch, diskMeta.revision);
      const localBytes = Buffer.from(JSON.stringify(localDecrypted, BufferJSON.replacer), 'utf8');
      const dbBytes = Buffer.from(JSON.stringify(dbDecrypted, BufferJSON.replacer), 'utf8');
      const payloadsDiffer = !localBytes.equals(dbBytes);

      // Authoritative DB revision wins whenever cmp > 0 OR disk lacks explicit revision metadata while DB differs
      if (cmp > 0 || (cmp === 0 && diskMeta.revision === 0 && payloadsDiffer)) {
        chosen = dbDecrypted;
        source = 'db_newer_revision';
        preferDbKeys = true;
        if (diskAvailable && dbBuf) {
          try {
            await atomicWriteEncryptedFile(filePath, dbBuf);
            coordinator.metrics.diskWrites++;
            await writeLocalMeta(file, { accountEpoch: dbEpoch || 1, revision: dbRevision || 1 });
          } catch {
            // Disk heal failure does not invalidate authoritative DB payload
          }
        }
      } else {
        chosen = localDecrypted;
        source = 'disk';
      }
    } else if (dbDecrypted !== null) {
      chosen = dbDecrypted;
      source = localDecryptErr ? 'db_recovered_corrupt_disk' : 'db';
      preferDbKeys = true;
      if (diskAvailable && dbBuf) {
        try {
          await atomicWriteEncryptedFile(filePath, dbBuf);
          coordinator.metrics.diskWrites++;
          await writeLocalMeta(file, { accountEpoch: dbEpoch || 1, revision: dbRevision || 1 });
        } catch {
          // Disk warm failure does not invalidate authoritative DB payload
        }
      }
    } else if (localDecrypted !== null) {
      chosen = localDecrypted;
      source = dbError ? 'disk_db_unavailable' : 'disk';
    } else {
      return {
        value: null,
        source: null,
        dbError,
        decryptError: dbDecryptErr || localDecryptErr,
      };
    }

    if (file !== CRED_FILENAME && chosen !== null) {
      coordinator.seedLoadedKey(safeKey, chosen);
    }
    return { value: chosen, source, dbError, decryptError: null };
  };

  /**
   * Persist `creds` (invoked inside serialized AuthPersistenceCoordinator lock).
   */
  const persistCredsDurable = async ({ jsonString, accountEpoch = coordinator.accountEpoch, revision = coordinator.revision, writerId = coordinator.writerId }) => {
    const safeKey = sanitizeFilename(CRED_FILENAME);
    const filePath = getFilePath(sessionDir, CRED_FILENAME);
    const encryptedBuffer = encryptTimed(jsonString, encKey, coordinator);
    const targetEpoch = Number(accountEpoch || coordinator.accountEpoch || 1);
    const targetRev = Number(revision || 1);

    // When PostgreSQL is present, enforce monotonic DB fencing BEFORE committing local cache so stale writers fail closed
    if (salespersonId) {
      // Same single-statement path as Signal key batches (migration 013). Fencing and the stale/deferred error codes match
      // the former single-key transaction; without migration 013 the model falls back to that transaction.
      const queueWaitMs = coordinator.lastQueueWaitMs ?? null;
      const dbStartAt = Date.now();
      const dbRes = await WhatsAppAuthModel.applyKeyMutationsBatch(salespersonId, {
        upserts: [{ keyName: safeKey, encryptedPayload: encryptedBuffer }],
        deletes: [],
        accountEpoch: targetEpoch,
        revision: targetRev,
        writerId,
      });
      coordinator.metrics.dbWrites++;
      // Privacy-safe: dbPath, timings and queue state only. Never credential contents.
      perfLogger.logPerf('wa.auth.creds_db', {
        dbPath: dbRes?.dbPath || 'unknown',
        dbMs: Date.now() - dbStartAt,
        queueWaitMs,
        queueDepth: coordinator.pendingChainCount,
      });
    }

    if (diskAvailable) {
      try {
        await atomicWriteEncryptedFile(filePath, encryptedBuffer);
        coordinator.metrics.diskWrites++;
        await writeLocalMeta(CRED_FILENAME, { accountEpoch: targetEpoch, revision: targetRev, writerId });
      } catch (err) {
        if (!salespersonId) {
          throw err;
        }
        console.warn(`[EncryptedAuthState] Local disk creds write notice (${err.message}); DB remains authoritative.`);
      }
    } else if (!salespersonId) {
      throw new Error('Local disk unavailable and no PostgreSQL salespersonId configured.');
    }
  };

  /**
   * Persist Signal protocol key batch atomically (invoked inside serialized lock).
   */
  const persistSignalBatchDurable = async (data, rev, execEpoch, meta = {}) => {
    const upserts = [];
    const deletes = [];
    const touchedCache = [];
    const targetEpoch = Number(meta.accountEpoch || coordinator.accountEpoch || 1);
    const targetRev = Number(rev || coordinator.revision || 1);
    const writerId = meta.writerId || coordinator.writerId;

    for (const category of Object.keys(data || {})) {
      const categoryEntries = data[category];
      if (!categoryEntries) continue;

      for (const id of Object.keys(categoryEntries)) {
        const value = categoryEntries[id];
        const rawKey = `${category}-${id}`;
        const safeKey = sanitizeFilename(rawKey);
        const filePath = getFilePath(sessionDir, rawKey);

        if (value) {
          const jsonString = JSON.stringify(value, BufferJSON.replacer);
          const digest = crypto.createHash('sha256').update(jsonString, 'utf8').digest();
          const prevDurable = coordinator.durableKeyDigests.get(safeKey);

          // Skip exact duplicate key write if already durably verified in same epoch
          if (
            prevDurable &&
            prevDurable.epoch === execEpoch &&
            prevDurable.digest.equals(digest)
          ) {
            coordinator.metrics.duplicateWritesSkipped++;
            continue;
          }

          const encryptedBuffer = encryptTimed(jsonString, encKey, coordinator);
          upserts.push({ keyName: safeKey, filePath, encryptedPayload: encryptedBuffer, digest, value });
          touchedCache.push({ type: 'upsert', safeKey, value, digest });
        } else {
          deletes.push({ keyName: safeKey, filePath });
          touchedCache.push({ type: 'delete', safeKey });
        }
      }
    }

    if (upserts.length === 0 && deletes.length === 0) {
      return { upserted: 0, deleted: 0, skippedDuplicates: true };
    }

    coordinator.metrics.keySetMutations += upserts.length + deletes.length;
    const tDb0 = Date.now();
    // Apply all DB mutations FIRST in ONE transactional round trip (`UNNEST` + `ANY` delete)
    // so DB revision/epoch fencing fails closed before local cache or disk mutates.
    let dbRes = null;
    if (salespersonId) {
      dbRes = await WhatsAppAuthModel.applyKeyMutationsBatch(salespersonId, {
        upserts: upserts.map((u) => ({ keyName: u.keyName, encryptedPayload: u.encryptedPayload })),
        deletes: deletes.map((d) => d.keyName),
        accountEpoch: targetEpoch,
        revision: targetRev,
        writerId,
      });
      coordinator.metrics.dbWrites += 1;
      if (dbRes?.dbPath === 'function') coordinator.metrics.keyBatchFunctionCalls += 1;
      else if (dbRes?.dbPath === 'transactional') coordinator.metrics.keyBatchTransactionalCalls += 1;
    }
    const keyBatchDbMs = Date.now() - tDb0;
    coordinator.metrics.keySetDbMs += keyBatchDbMs;
    // Aggregate diagnostics only (counts, durations, queue state). No identifiers or key material.
    perfLogger.logPerf('wa.auth.key_batch', {
      dbPath: dbRes?.dbPath || 'none',
      upserts: upserts.length,
      deletes: deletes.length,
      dbMs: keyBatchDbMs,
      queueDepth: coordinator.pendingChainCount,
      queueWaitTotalMs: coordinator.metrics.totalWaitMs,
      peakQueueDepth: coordinator.metrics.peakQueueDepth,
    });

    // Apply local disk mirror after the durable commit. Each key is its own file, so writes run with
    // bounded concurrency (KEY_DISK_CONCURRENCY) instead of one await per key. Disk failures are tolerated
    // only when the DB is authoritative (salespersonId set), exactly as before.
    const tDisk0 = Date.now();
    if (diskAvailable) {
      await mapWithConcurrency(upserts, KEY_DISK_CONCURRENCY, async (u) => {
        try {
          await atomicWriteEncryptedFile(u.filePath, u.encryptedPayload);
          coordinator.metrics.diskWrites++;
        } catch (err) {
          if (!salespersonId) throw err;
          console.warn(`[EncryptedAuthState] Disk key write notice for ${u.keyName}:`, err.message);
        }
      });
      await mapWithConcurrency(deletes, KEY_DISK_CONCURRENCY, async (d) => {
        try {
          await fs.promises.unlink(d.filePath);
        } catch (err) {
          if (err.code === 'ENOENT') return;
          if (!salespersonId) throw err;
        }
      });
    } else if (!salespersonId) {
      throw new Error('Local disk unavailable for Signal key persistence.');
    }
    coordinator.metrics.keySetDiskMs += Date.now() - tDisk0;

    // Commit cache & durable digests ONLY after storage succeeded
    for (const item of touchedCache) {
      if (item.type === 'upsert') {
        coordinator.decodedCache.set(item.safeKey, { value: item.value, digest: item.digest, cachedAt: Date.now() });
        coordinator.durableKeyDigests.set(item.safeKey, { digest: item.digest, epoch: execEpoch });
      } else {
        coordinator.invalidateCachedKey(item.safeKey);
      }
    }

    return { upserted: upserts.length, deleted: deletes.length };
  };

  // --- Initialize or load credentials safely ---
  const loaded = await readSingleKey(CRED_FILENAME);
  let creds = loaded.value;
  let credsDurableVerified = false;

  if (!creds) {
    if (loaded.decryptError) {
      const decErr = new Error(`Failed to decrypt stored WhatsApp credentials: ${loaded.decryptError.message}`);
      decErr.code = 'AUTH_DECRYPTION_FAILED';
      throw decErr;
    }
    if (loaded.dbError) {
      const dbUnavailableErr = new Error(`Database unavailable while loading WhatsApp credentials: ${loaded.dbError.message}`);
      dbUnavailableErr.code = 'AUTH_DB_UNAVAILABLE';
      throw dbUnavailableErr;
    }

    // Genuinely no credentials on disk or database -> create fresh credentials & persist immediately
    creds = initAuthCreds();
    const initJson = JSON.stringify(creds, BufferJSON.replacer);
    const initRev = ++coordinator.revision;
    coordinator.metrics.immediateWrites++;
    await persistCredsDurable({
      jsonString: initJson,
      accountEpoch: coordinator.accountEpoch,
      revision: initRev,
      writerId: coordinator.writerId,
    });
    credsDurableVerified = true;
    coordinator.seedLoadedCreds(creds, { durableVerified: true });
  } else {
    credsDurableVerified = loaded.source !== 'disk_db_unavailable';
    coordinator.seedLoadedCreds(creds, { durableVerified: credsDurableVerified });
  }

  perfLogger.logPerf('wa.auth.state_initialized', {
    salespersonId,
    source: loaded.source || 'fresh_init',
    initDurationMs: Date.now() - initStartAt,
    hasPairedMe: Boolean(creds?.me?.id),
    revision: coordinator.revision,
    epoch: boundEpoch,
  });

  const authInterface = {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          coordinator.metrics.keyGetCalls++;
          const data = {};
          if (!Array.isArray(ids) || ids.length === 0) return data;

          const missingFromCache = [];
          for (const id of ids) {
            const rawKey = `${type}-${id}`;
            const safeKey = sanitizeFilename(rawKey);
            const cachedVal = coordinator.getCachedKey(safeKey);
            if (cachedVal !== undefined) {
              let val = cachedVal;
              if (type === 'app-state-sync-key' && val) {
                val = proto.Message.AppStateSyncKeyData.fromObject(val);
              }
              if (val) data[id] = val;
            } else {
              missingFromCache.push({ id, rawKey, safeKey });
            }
          }

          if (missingFromCache.length === 0) {
            return data;
          }

          // Check local disk first for missed keys unless DB already proved newer revision
          const missingFromDisk = [];
          for (const item of missingFromCache) {
            const filePath = getFilePath(sessionDir, item.rawKey);
            let loadedLocal = null;
            if (!preferDbKeys && diskAvailable && fs.existsSync(filePath)) {
              try {
                coordinator.metrics.diskReads++;
                const encrypted = await fs.promises.readFile(filePath);
                const dec = decryptTimed(encrypted, encKey, coordinator);
                loadedLocal = JSON.parse(dec.toString('utf8'), BufferJSON.reviver);
              } catch {
                loadedLocal = null;
              }
            }
            if (loadedLocal !== null) {
              coordinator.seedLoadedKey(item.safeKey, loadedLocal);
              const hydrated =
                type === 'app-state-sync-key'
                  ? proto.Message.AppStateSyncKeyData.fromObject(loadedLocal)
                  : loadedLocal;
              data[item.id] = hydrated;
            } else {
              missingFromDisk.push(item);
            }
          }

          // Bulk fetch all keys missing on local disk in ONE PostgreSQL query
          if (missingFromDisk.length > 0 && salespersonId) {
            coordinator.metrics.dbReads++;
            const batchRes = await WhatsAppAuthModel.getEncryptedKeysBatch(
              salespersonId,
              missingFromDisk.map((m) => m.safeKey)
            );
            if (batchRes.dbError) {
              console.warn(`[EncryptedAuthState] Bulk DB key read notice (${type}):`, batchRes.dbError.message);
            }
            for (const item of missingFromDisk) {
              const row = batchRes.keys.get(item.safeKey);
              if (!row?.encryptedPayload) continue;
              try {
                const dec = decryptTimed(row.encryptedPayload, encKey, coordinator);
                const parsed = JSON.parse(dec.toString('utf8'), BufferJSON.reviver);
                coordinator.seedLoadedKey(item.safeKey, parsed);
                if (diskAvailable) {
                  atomicWriteEncryptedFile(getFilePath(sessionDir, item.rawKey), row.encryptedPayload)
                    .then(() => { coordinator.metrics.diskWrites++; })
                    .catch(() => {});
                }
                const hydrated =
                  type === 'app-state-sync-key'
                    ? proto.Message.AppStateSyncKeyData.fromObject(parsed)
                    : parsed;
                if (hydrated) {
                  data[item.id] = hydrated;
                }
              } catch (err) {
                console.warn(`[EncryptedAuthState] Key decrypt notice for ${item.safeKey}:`, err.message);
              }
            }
          }

          return data;
        },
        set: async (data) => {
          return coordinator.persistKeyMutations(data, persistSignalBatchDurable, {
            epoch: boundEpoch,
            socketGeneration: boundSocketGen,
            pairedJid: creds?.me?.id || null,
          });
        },
      },
    },
    saveCreds: (saveOpts = {}) => {
      return coordinator.saveCreds(creds, persistCredsDurable, {
        epoch: boundEpoch,
        socketGeneration: boundSocketGen,
        pairedJid: creds?.me?.id || null,
        ...saveOpts,
      });
    },
    flushAuthState: (flushOpts = {}) => {
      return coordinator.flushAuthState({
        epoch: boundEpoch,
        socketGeneration: boundSocketGen,
        pairedJid: creds?.me?.id || null,
        ...flushOpts,
      });
    },
    bindSocketIdentity: ({ socketGeneration = null, pairedJid = null } = {}) => {
      coordinator.bindSocketIdentity({ socketGeneration, pairedJid });
      boundEpoch = coordinator.epoch;
      if (socketGeneration !== null && socketGeneration !== undefined) {
        boundSocketGen = socketGeneration;
      }
    },
    clearSession: async (clearOpts = {}) => {
      const clearMaxEpoch = coordinator.accountEpoch;
      coordinator.invalidate('clear_session');
      boundEpoch = coordinator.epoch;
      try {
        await coordinator.enqueueSerialized(
          async () => {
            if (diskAvailable && fs.existsSync(sessionDir)) {
              await fs.promises.rm(sessionDir, { recursive: true, force: true });
            }
            if (salespersonId) {
              await WhatsAppAuthModel.clearAllForSalesperson(
                salespersonId,
                clearOpts.forceAll ? {} : { maxAccountEpoch: clearMaxEpoch }
              );
            }
          },
          { epoch: boundEpoch, bypassLimit: true }
        );
      } catch (err) {
        console.error(`[EncryptedAuthState] Failed to clear session directory ${sessionDir}:`, err.message);
      }
    },
    getMetrics: () => coordinator.getMetrics(),
    coordinator,
  };

  return authInterface;
}

module.exports = {
  useEncryptedAuthState,
  CRED_FILENAME,
  sanitizeFilename,
};
