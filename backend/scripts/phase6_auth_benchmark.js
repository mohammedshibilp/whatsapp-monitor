/**
 * Phase 6 Reproducible Authentication Persistence Benchmark (Scenarios A–H)
 * Compares Phase 5 baseline behavior (unserialized write-every-event) vs Phase 6
 * (serialized, deduplicating, bulk-PG, safe non-critical coalescing).
 *
 * Uses local mockStore (0ms base) and controlled synthetic SQL delays (50/100/150ms).
 * Do NOT treat mockStore timings as production PostgreSQL latencies.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');

const db = require('../src/config/db');
const sessionCrypto = require('../src/services/whatsapp/sessionCrypto');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const { useEncryptedAuthState } = require('../src/services/whatsapp/encryptedAuthState');
const { flushAllCoordinators, resetRegistryForTests } = require('../src/services/whatsapp/AuthPersistenceCoordinator');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { historySyncQueue } = require('../src/services/whatsapp/HistorySyncQueue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 100) / 100;
}

function summarize(arr) {
  if (!arr.length) return { count: 0, medianMs: 0, p95Ms: 0, maxMs: 0 };
  return {
    count: arr.length,
    medianMs: percentile(arr, 50),
    p95Ms: percentile(arr, 95),
    maxMs: Math.round(Math.max(...arr) * 100) / 100,
  };
}

/**
 * Simulates Phase 5 unserialized uncached direct write-every-time behavior
 */
async function createPhase5BaselineAuth(dir, salespersonId) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const encKey = sessionCrypto.getEncryptionKey();
  const creds = initAuthCreds();
  const stats = { events: 0, dbWrites: 0, diskWrites: 0, encryptOps: 0, failed: 0 };

  const writeRaw = async (file, data) => {
    stats.encryptOps++;
    const buf = sessionCrypto.encrypt(JSON.stringify(data, BufferJSON.replacer), encKey);
    await fs.promises.writeFile(path.join(dir, `${file}.enc`), buf, { mode: 0o600 });
    stats.diskWrites++;
    await WhatsAppAuthModel.upsertEncryptedKey(salespersonId, file, buf);
    stats.dbWrites++;
  };

  await writeRaw('creds', creds);

  return {
    state: {
      creds,
      keys: {
        set: async (data) => {
          stats.events++;
          for (const cat of Object.keys(data || {})) {
            for (const id of Object.keys(data[cat] || {})) {
              const val = data[cat][id];
              const k = `${cat}-${id}`;
              if (val) {
                await writeRaw(k, val);
              } else {
                const fp = path.join(dir, `${k}.enc`);
                if (fs.existsSync(fp)) await fs.promises.unlink(fp);
                await WhatsAppAuthModel.deleteEncryptedKey(salespersonId, k);
                stats.dbWrites++;
              }
            }
          }
        },
      },
    },
    saveCreds: async () => {
      stats.events++;
      return writeRaw('creds', creds);
    },
    getStats: () => ({ ...stats }),
  };
}

async function seedRep(name) {
  const id = crypto.randomUUID();
  const phone = `+1888${String(Math.floor(1000000 + Math.random() * 8999999))}`;
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
     VALUES ($1, $2, $3, true, 'Connected') ON CONFLICT (id) DO NOTHING;`,
    [id, name, phone]
  );
  await WhatsAppSessionModel.upsertSession({ salespersonId: id, status: 'Connected', provider: 'baileys', isDemo: false });
  return { salespersonId: id, salespersonName: name, salespersonPhone: phone, socket: null };
}

async function measurePair(name, workFn) {
  return workFn(name);
}

async function runBenchmarks() {
  await db.testConnection();
  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p6-bench-'));
  const origConsoleLog = console.log;
  const runSilenced = async (fn) => {
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = origConsoleLog;
    }
  };

  const results = { scenarios: {}, latencySweep: [] };

  try {
    // -----------------------------------------------------------------------
    // Scenario A: 100 identical credential snapshot updates
    // -----------------------------------------------------------------------
    {
      const rep5 = await seedRep('BenchA-P5');
      const p5 = await createPhase5BaselineAuth(path.join(benchRoot, rep5.salespersonId), rep5.salespersonId);
      p5.state.creds.me = { id: '15550001000@s.whatsapp.net' };
      await p5.saveCreds();
      const base5 = p5.getStats();
      const t5 = Date.now();
      const lat5 = [];
      for (let i = 0; i < 100; i++) {
        const s = Date.now();
        await p5.saveCreds();
        lat5.push(Date.now() - s);
      }
      const p5Res = {
        durationMs: Date.now() - t5,
        events: 100,
        dbWrites: p5.getStats().dbWrites - base5.dbWrites,
        diskWrites: p5.getStats().diskWrites - base5.diskWrites,
        encryptOps: p5.getStats().encryptOps - base5.encryptOps,
        latency: summarize(lat5),
      };

      resetRegistryForTests();
      const rep6 = await seedRep('BenchA-P6');
      const p6 = await runSilenced(() => useEncryptedAuthState(path.join(benchRoot, rep6.salespersonId), null, rep6.salespersonId));
      p6.state.creds.me = { id: '15550001000@s.whatsapp.net' };
      await p6.saveCreds();
      const base6 = { ...p6.getMetrics() };
      const t6 = Date.now();
      const lat6 = [];
      for (let i = 0; i < 100; i++) {
        const s = Date.now();
        await p6.saveCreds();
        lat6.push(Date.now() - s);
      }
      const m6 = p6.getMetrics();
      const p6Res = {
        durationMs: Date.now() - t6,
        events: 100,
        dbWrites: m6.dbWrites - base6.dbWrites,
        diskWrites: m6.diskWrites - base6.diskWrites,
        encryptOps: m6.encryptOps - base6.encryptOps,
        duplicateWritesSkipped: m6.duplicateWritesSkipped - base6.duplicateWritesSkipped,
        latency: summarize(lat6),
      };
      results.scenarios.scenarioA_100Identical = { phase5: p5Res, phase6: p6Res };
    }

    // -----------------------------------------------------------------------
    // Scenario B: 100 distinct non-critical credential snapshot updates
    // -----------------------------------------------------------------------
    {
      const rep5 = await seedRep('BenchB-P5');
      const p5 = await createPhase5BaselineAuth(path.join(benchRoot, rep5.salespersonId), rep5.salespersonId);
      p5.state.creds.me = { id: '15550002000@s.whatsapp.net' };
      await p5.saveCreds();
      const base5 = p5.getStats();
      const t5 = Date.now();
      for (let i = 1; i <= 100; i++) {
        p5.state.creds.accountSyncCounter = i;
        await p5.saveCreds();
      }
      const p5Res = {
        durationMs: Date.now() - t5,
        events: 100,
        dbWrites: p5.getStats().dbWrites - base5.dbWrites,
        diskWrites: p5.getStats().diskWrites - base5.diskWrites,
        encryptOps: p5.getStats().encryptOps - base5.encryptOps,
      };

      resetRegistryForTests();
      const rep6 = await seedRep('BenchB-P6');
      const p6 = await runSilenced(() =>
        useEncryptedAuthState(path.join(benchRoot, rep6.salespersonId), null, rep6.salespersonId, {
          configOverrides: { coalesceEnabled: true, coalesceMs: 50, maxFlushDelayMs: 250 },
        })
      );
      p6.state.creds.me = { id: '15550002000@s.whatsapp.net' };
      await p6.saveCreds();
      const base6 = { ...p6.getMetrics() };
      const t6 = Date.now();
      const promises = [];
      for (let i = 1; i <= 100; i++) {
        p6.state.creds.accountSyncCounter = i;
        promises.push(p6.saveCreds());
      }
      await Promise.all(promises);
      const flushT = Date.now();
      await p6.flushAuthState();
      const m6 = p6.getMetrics();
      const verifyPayload = await WhatsAppAuthModel.getEncryptedKeyWithMeta(rep6.salespersonId, 'creds');
      const finalCounter = JSON.parse(sessionCrypto.decrypt(verifyPayload.encryptedPayload).toString('utf8'), BufferJSON.reviver).accountSyncCounter;
      const p6Res = {
        durationMs: Date.now() - t6,
        flushMs: Date.now() - flushT,
        events: 100,
        dbWrites: m6.dbWrites - base6.dbWrites,
        diskWrites: m6.diskWrites - base6.diskWrites,
        encryptOps: m6.encryptOps - base6.encryptOps,
        finalDurableCounter: finalCounter,
      };
      results.scenarios.scenarioB_100Distinct = { phase5: p5Res, phase6: p6Res };
    }

    // -----------------------------------------------------------------------
    // Scenario C: Mixed Signal key mutations + coalescible creds
    // -----------------------------------------------------------------------
    {
      const rep5 = await seedRep('BenchC-P5');
      const p5 = await createPhase5BaselineAuth(path.join(benchRoot, rep5.salespersonId), rep5.salespersonId);
      p5.state.creds.me = { id: '15550003000@s.whatsapp.net' };
      await p5.saveCreds();
      const base5 = p5.getStats();
      const t5 = Date.now();
      for (let i = 0; i < 10; i++) {
        await p5.state.keys.set({
          'pre-key': { [`pk_${i}`]: { pub: Buffer.from(`p${i}`) } },
          'session': { [`sess_${i}`]: { rk: Buffer.from(`r${i}`) } },
        });
        p5.state.creds.accountSyncCounter = i + 1;
        await p5.saveCreds();
      }
      const p5Res = {
        durationMs: Date.now() - t5,
        dbWrites: p5.getStats().dbWrites - base5.dbWrites,
        encryptOps: p5.getStats().encryptOps - base5.encryptOps,
      };

      resetRegistryForTests();
      const rep6 = await seedRep('BenchC-P6');
      const p6 = await runSilenced(() => useEncryptedAuthState(path.join(benchRoot, rep6.salespersonId), null, rep6.salespersonId));
      p6.state.creds.me = { id: '15550003000@s.whatsapp.net' };
      await p6.saveCreds();
      const base6 = { ...p6.getMetrics() };
      const t6 = Date.now();
      const cPromises = [];
      for (let i = 0; i < 10; i++) {
        cPromises.push(
          p6.state.keys.set({
            'pre-key': { [`pk_${i}`]: { pub: Buffer.from(`p${i}`) } },
            'session': { [`sess_${i}`]: { rk: Buffer.from(`r${i}`) } },
          })
        );
        p6.state.creds.accountSyncCounter = i + 1;
        cPromises.push(p6.saveCreds());
      }
      await Promise.all(cPromises);
      await p6.flushAuthState();
      const m6 = p6.getMetrics();
      const p6Res = {
        durationMs: Date.now() - t6,
        dbWrites: m6.dbWrites - base6.dbWrites,
        encryptOps: m6.encryptOps - base6.encryptOps,
        keysPersistedAndReadable: Boolean((await p6.state.keys.get('pre-key', ['pk_9']))['pk_9']),
      };
      results.scenarios.scenarioC_MixedSignalAndCreds = { phase5: p5Res, phase6: p6Res };
    }

    // -----------------------------------------------------------------------
    // Scenario D: 5 Concurrent Salesperson Sessions
    // -----------------------------------------------------------------------
    {
      resetRegistryForTests();
      const reps = [];
      for (let i = 0; i < 5; i++) reps.push(await seedRep(`BenchD-${i}`));
      const tD = Date.now();
      const authStates = await runSilenced(() =>
        Promise.all(reps.map((r) => useEncryptedAuthState(path.join(benchRoot, r.salespersonId), null, r.salespersonId)))
      );
      await Promise.all(
        authStates.map(async (a, idx) => {
          a.state.creds.me = { id: `1555400000${idx}@s.whatsapp.net` };
          await a.saveCreds();
          const ops = [];
          for (let j = 0; j < 20; j++) {
            a.state.creds.accountSyncCounter = j + 1;
            ops.push(a.saveCreds());
          }
          ops.push(a.state.keys.set({ 'sender-key': { [`grp_${idx}`]: { chainKey: Buffer.from('ck') } } }));
          await Promise.all(ops);
          await a.flushAuthState();
        })
      );
      results.scenarios.scenarioD_5ConcurrentReps = {
        durationMs: Date.now() - tD,
        totalDbWrites: authStates.reduce((s, a) => s + a.getMetrics().dbWrites, 0),
        totalDuplicateSkipped: authStates.reduce((s, a) => s + a.getMetrics().duplicateWritesSkipped, 0),
      };
    }

    // -----------------------------------------------------------------------
    // Scenario E: Auth Updates During Active Historical Sync
    // -----------------------------------------------------------------------
    {
      resetRegistryForTests();
      historySyncQueue.resetForTests();
      const repE = await seedRep('BenchE-HistoryConcurrent');
      const authE = await runSilenced(() => useEncryptedAuthState(path.join(benchRoot, repE.salespersonId), null, repE.salespersonId));
      authE.state.creds.me = { id: '15555000001@s.whatsapp.net' };
      await authE.saveCreds();

      const nowMs = Date.now();
      const histMsgs = Array.from({ length: 300 }, (_, i) => ({
        key: { id: `BE_${i}`, remoteJid: `1555600${i % 10}@s.whatsapp.net`, fromMe: false },
        message: { conversation: `Hist ${i}` },
        messageTimestamp: Math.floor((nowMs - 3600000) / 1000),
      }));

      const tE = Date.now();
      let hJob;
      await runSilenced(async () => {
        hJob = MessageHandler.handleMessagingHistory(repE, { syncType: 3, progress: 100, messages: histMsgs }, { nowMs });
        const keyOps = [];
        for (let k = 0; k < 5; k++) {
          keyOps.push(authE.state.keys.set({ 'session': { [`peer_${k}`]: { s: k } } }));
        }
        await Promise.all(keyOps);
        await hJob.done;
        await historySyncQueue.drain();
      });
      results.scenarios.scenarioE_DuringHistorySync = {
        durationMs: Date.now() - tE,
        authDbWrites: authE.getMetrics().dbWrites,
        authStaleRejected: authE.getMetrics().staleWritesRejected,
      };
    }

    // -----------------------------------------------------------------------
    // Scenario F: Simulated Cross-Region PG Query Delay Sweep (50, 100, 150ms)
    // -----------------------------------------------------------------------
    for (const rttMs of [50, 100, 150]) {
      const origQuery = db.query;
      db.query = async (sql, params, client) => {
        await sleep(rttMs);
        return origQuery.call(db, sql, params, client);
      };
      try {
        // Phase 5 baseline: 10 updates (5 ident + 5 distinct) unserialized
        const r5 = await seedRep(`BenchF5-${rttMs}`);
        const a5 = await createPhase5BaselineAuth(path.join(benchRoot, r5.salespersonId), r5.salespersonId);
        a5.state.creds.me = { id: '15557000001@s.whatsapp.net' };
        await a5.saveCreds();
        const b5 = a5.getStats();
        const l5 = [];
        const t5 = Date.now();
        for (let i = 0; i < 10; i++) {
          if (i >= 5) a5.state.creds.accountSyncCounter = i;
          const s = Date.now();
          await a5.saveCreds();
          l5.push(Date.now() - s);
        }
        const f5Dur = Date.now() - t5;

        // Phase 6: 10 updates (5 ident + 5 distinct coalesced)
        resetRegistryForTests();
        const r6 = await seedRep(`BenchF6-${rttMs}`);
        const a6 = await runSilenced(() =>
          useEncryptedAuthState(path.join(benchRoot, r6.salespersonId), null, r6.salespersonId, {
            configOverrides: { coalesceEnabled: true, coalesceMs: 50, maxFlushDelayMs: 200 },
          })
        );
        a6.state.creds.me = { id: '15557000001@s.whatsapp.net' };
        await a6.saveCreds();
        const b6 = { ...a6.getMetrics() };
        const t6 = Date.now();
        const p6Promises = [];
        const l6 = [];
        for (let i = 0; i < 10; i++) {
          if (i >= 5) a6.state.creds.accountSyncCounter = i;
          const s = Date.now();
          p6Promises.push(a6.saveCreds().then(() => l6.push(Date.now() - s)));
        }
        await Promise.all(p6Promises);
        const f6Dur = Date.now() - t6;

        results.latencySweep.push({
          simulatedDbRttMs: rttMs,
          phase5: { durationMs: f5Dur, dbWrites: a5.getStats().dbWrites - b5.dbWrites, latency: summarize(l5) },
          phase6: { durationMs: f6Dur, dbWrites: a6.getMetrics().dbWrites - b6.dbWrites, duplicateSkipped: a6.getMetrics().duplicateWritesSkipped - b6.duplicateWritesSkipped, latency: summarize(l6) },
        });
      } finally {
        db.query = origQuery;
      }
    }

    // -----------------------------------------------------------------------
    // Scenario G: Temporary DB Interruption & Recovery
    // -----------------------------------------------------------------------
    {
      resetRegistryForTests();
      const repG = await seedRep('BenchG-DBRecovery');
      const authG = await runSilenced(() =>
        useEncryptedAuthState(path.join(benchRoot, repG.salespersonId), null, repG.salespersonId, {
          configOverrides: { coalesceEnabled: false, maxRetries: 2 },
        })
      );
      authG.state.creds.me = { id: '15558000001@s.whatsapp.net' };
      await authG.saveCreds();
      const origUpsert = WhatsAppAuthModel.upsertEncryptedKey;
      let calls = 0;
      WhatsAppAuthModel.upsertEncryptedKey = async (sid, k, buf) => {
        calls++;
        if (calls === 1) {
          const e = new Error('Simulated transient PG blip');
          e.code = 'ECONNRESET';
          throw e;
        }
        return origUpsert.call(WhatsAppAuthModel, sid, k, buf);
      };
      try {
        authG.state.creds.accountSyncCounter = 42;
        await authG.saveCreds();
      } finally {
        WhatsAppAuthModel.upsertEncryptedKey = origUpsert;
      }
      results.scenarios.scenarioG_TransientDbRecovery = {
        recoveredCleanly: true,
        attempts: calls,
        retryMetrics: authG.getMetrics().retryAttempts,
        failedCount: authG.getMetrics().persistenceFailures,
      };
    }

    // -----------------------------------------------------------------------
    // Scenario H: Normal Reconnect & Graceful Shutdown Flush
    // -----------------------------------------------------------------------
    {
      resetRegistryForTests();
      const repH = await seedRep('BenchH-ReconnectShut');
      const hDir = path.join(benchRoot, repH.salespersonId);
      const a1 = await runSilenced(() =>
        useEncryptedAuthState(hDir, null, repH.salespersonId, {
          configOverrides: { coalesceEnabled: true, coalesceMs: 250, maxFlushDelayMs: 500 },
        })
      );
      a1.state.creds.me = { id: '15559000001@s.whatsapp.net' };
      await a1.saveCreds();
      a1.state.creds.accountSyncCounter = 99;
      const pPending = a1.saveCreds();
      const shutRes = await flushAllCoordinators({ graceMs: 1000 });
      await pPending;

      resetRegistryForTests();
      const tReconn = Date.now();
      const a2 = await runSilenced(() => useEncryptedAuthState(hDir, null, repH.salespersonId));
      const reconnInitMs = Date.now() - tReconn;
      results.scenarios.scenarioH_ReconnectAndShutdown = {
        flushedCleanly: shutRes.flushedCleanly,
        reconnectInitMs: reconnInitMs,
        restoredCounterMatch: a2.state.creds.accountSyncCounter === 99,
      };
    }

    results.finalMemoryMb = {
      rss: Math.round((process.memoryUsage().rss / 1048576) * 100) / 100,
      heapUsed: Math.round((process.memoryUsage().heapUsed / 1048576) * 100) / 100,
    };

    console.log(JSON.stringify(results, null, 2));
  } finally {
    resetRegistryForTests();
    historySyncQueue.resetForTests();
    fs.rmSync(benchRoot, { recursive: true, force: true });
  }
}

runBenchmarks().catch((err) => {
  console.error(err);
  process.exit(1);
});
