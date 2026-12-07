/**
 * Phase 7B Real PostgreSQL Benchmark Suite (Scenarios A–G)
 *
 * Strictly executes against an isolated local test database (whatsapp_monitor_test).
 * Measures real PostgreSQL SQL statement counts, staging & pump drain latencies,
 * SIGKILL crash recovery, live message latency under durable backlog, multi-rep bursts,
 * clock-independent auth durability commits/reloads, DB outage fail-closed behavior,
 * and SSE 500-hist + 10-live coalesced delivery + DB reconciliation query latency.
 */

if (!process.env.DB_NAME) {
  process.env.DB_NAME = 'whatsapp_monitor_test';
}
process.env.DB_REQUIRE_REAL = 'true';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client: PgClient } = require('pg');

const { assertSafeTestDatabase } = require('../tests/helpers/testDbGuard');
const db = require('../src/config/db');
const app = require('../src/app');
const config = require('../src/config/env');
const SalespersonModel = require('../src/models/salespersonModel');
const MessageModel = require('../src/models/messageModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');
const WhatsappAuthModel = require('../src/models/whatsappAuthModel');
const WhatsappSessionModel = require('../src/models/whatsappSessionModel');
const { useEncryptedAuthState } = require('../src/services/whatsapp/encryptedAuthState');
const { resetRegistryForTests } = require('../src/services/whatsapp/AuthPersistenceCoordinator');

function buildSyntheticPayload(prefix, totalRaw, eligibleCount, contactCount) {
  const nowSec = Math.floor(Date.now() / 1000);
  const contacts = [];
  const chats = [];
  const messages = [];

  for (let i = 0; i < contactCount; i++) {
    const jid = `${prefix}1555${String(i).padStart(7, '0')}@s.whatsapp.net`;
    contacts.push({ id: jid, name: `${prefix} Contact ${i}`, notify: `${prefix} ${i}` });
    chats.push({ id: jid, name: `${prefix} Contact ${i}`, conversationTimestamp: nowSec - 60 });
  }

  for (let i = 0; i < totalRaw; i++) {
    const isEligible = i < eligibleCount;
    const jid = contacts[i % contactCount].id;
    const ts = isEligible ? nowSec - (i % 3600) : nowSec - 90 * 24 * 3600 - i;
    messages.push({
      key: {
        id: `${prefix}_MSG_${String(i).padStart(6, '0')}`,
        remoteJid: jid,
        fromMe: i % 3 === 0,
      },
      messageTimestamp: ts,
      pushName: `${prefix} ${i % contactCount}`,
      message: {
        conversation: `${prefix} text payload #${i}`,
      },
    });
  }

  return { syncType: 3, progress: 100, contacts, chats, messages };
}

async function cleanupReps(repIds) {
  for (const repId of repIds) {
    await db.query('DELETE FROM history_sync_jobs WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM media_download_jobs WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM media_attachments WHERE message_id IN (SELECT id FROM messages WHERE salesperson_id = $1);', [repId]).catch(() => {});
    await db.query('DELETE FROM conversations WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1;', [repId]).catch(() => {});
    await db.query('DELETE FROM salespersons WHERE id = $1;', [repId]).catch(() => {});
  }
}

async function httpJson(server, reqPath, headers = {}, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runBenchmarks() {
  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_test' });
  console.log(`\n[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);
  const conn = await db.testConnection();
  assert(conn.connected, `PostgreSQL connection failed: ${conn.error}`);

  const results = {};
  const createdRepIds = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p7b-bench-'));

  let sqlCount = 0;
  const origPgProtoQuery = PgClient.prototype.query;
  PgClient.prototype.query = function countedQuery(...args) {
    sqlCount++;
    return origPgProtoQuery.apply(this, args);
  };

  try {
    console.log('\n======================================================================');
    console.log('  Phase 7B Real PostgreSQL Benchmark Suite (Scenarios A–G)');
    console.log('======================================================================\n');

    const seedBenchRep = async (name, suffix) => {
      const rep = await SalespersonModel.create({
        name,
        phoneNumber: `+1999${String(suffix).padStart(7, '0')}`,
      });
      const pairedJid = `1999${String(suffix).padStart(7, '0')}@s.whatsapp.net`;
      await WhatsappSessionModel.upsertSession({
        salespersonId: rep.id,
        status: 'Connected',
        provider: 'baileys',
        isDemo: false,
        accountEpoch: 1,
        pairedJid,
      });
      createdRepIds.push(rep.id);
      return { ...rep, pairedJid };
    };

    const seedTs = Date.now() % 100000;

    // =========================================================================
    // Scenario A: First-Time 10,000-Message History Sync (Real PG)
    // =========================================================================
    const repA = await seedBenchRep('Bench A', seedTs + 1);
    durableSyncCoordinator.resetForTests();
    MessageHandler._ensureQueuesConfigured();

    const payloadA = buildSyntheticPayload('BA', 10000, 500, 80);
    sqlCount = 0;
    const tA0 = Date.now();
    let firstCommitMs = null;
    const origRunBatch = MessageHandler._runSingleHistoricalBatchTx;
    MessageHandler._runSingleHistoricalBatchTx = async (...args) => {
      const r = await origRunBatch.apply(MessageHandler, args);
      if (firstCommitMs === null) firstCommitMs = Date.now() - tA0;
      return r;
    };

    const stageResA = await MessageHandler.acceptDurableHistoryChunk(
      { salespersonId: repA.id, salespersonName: repA.name, accountEpoch: 1, pairedJid: repA.pairedJid },
      payloadA
    );
    const stageAckMs = Date.now() - tA0;
    await durableSyncCoordinator.drain({ timeoutMs: 30000, salespersonId: repA.id });
    const totalMsA = Date.now() - tA0;
    MessageHandler._runSingleHistoricalBatchTx = origRunBatch;

    const dbCountA = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repA.id]);
    results.scenarioA = {
      rawMessages: 10000,
      eligibleMessages: stageResA.eligibleMessages,
      persistedMessages: dbCountA.rows[0].cnt,
      stageAckMs,
      firstCommitMs: firstCommitMs ?? totalMsA,
      totalDrainMs: totalMsA,
      totalSqlStatements: sqlCount,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
    };
    console.log('[Scenario A]', JSON.stringify(results.scenarioA));

    // =========================================================================
    // Scenario B: Mid-Sync Crash Recovery (SIGKILL child, parent drains PG)
    // =========================================================================
    const repB = await seedBenchRep('Bench B', seedTs + 2);
    const crashScript = path.join(tmpRoot, 'bench_sigkill_worker.js');
    fs.writeFileSync(
      crashScript,
      `
process.env.DB_REQUIRE_REAL = 'true';
process.env.DB_NAME = ${JSON.stringify(process.env.DB_NAME)};
const db = require(${JSON.stringify(path.resolve(__dirname, '../src/config/db'))});
const MessageHandler = require(${JSON.stringify(path.resolve(__dirname, '../src/services/whatsapp/MessageHandler'))});
const HistorySyncJobModel = require(${JSON.stringify(path.resolve(__dirname, '../src/models/historySyncJobModel'))});
(async () => {
  await db.testConnection();
  const now = Math.floor(Date.now() / 1000);
  const msgs = Array.from({ length: 1000 }, (_, i) => ({
    key: { id: 'BB_MSG_' + i, remoteJid: 'BB' + (i % 40) + '@s.whatsapp.net', fromMe: false },
    messageTimestamp: now - (i % 1000),
    pushName: 'BB ' + (i % 40),
    message: { conversation: 'crash bench ' + i },
  }));
  const compacted = MessageHandler._compactHistoryPayload({ salespersonId: ${JSON.stringify(repB.id)} }, { syncType: 3, progress: 100, messages: msgs });
  await HistorySyncJobModel.stageJob({
    salespersonId: ${JSON.stringify(repB.id)},
    accountEpoch: 1,
    pairedJid: ${JSON.stringify(repB.pairedJid)},
    compactedPayload: compacted,
  });
  await HistorySyncJobModel.claimNextJob('bench-crash-worker', { leaseMs: 100, salespersonId: ${JSON.stringify(repB.id)} });
  process.exit(137);
})();
`
    );

    const tB0 = Date.now();
    const killExit = await new Promise((resolve) => {
      const child = spawn(process.execPath, [crashScript], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, DB_NAME: process.env.DB_NAME, DB_REQUIRE_REAL: 'true' },
        stdio: 'pipe',
      });
      child.on('exit', (code) => resolve(code));
    });

    await new Promise((r) => setTimeout(r, 150));
    const tBRecover = Date.now();
    durableSyncCoordinator.resetForTests();
    MessageHandler._ensureQueuesConfigured();
    const recB = await durableSyncCoordinator.recoverOnStartup({ autoStartPump: true });
    await durableSyncCoordinator.drain({ timeoutMs: 30000, salespersonId: repB.id });
    const recoverMsB = Date.now() - tBRecover;

    const dbCountB = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repB.id]);
    results.scenarioB = {
      childExitCode: killExit,
      expectedMessages: 1000,
      persistedMessages: dbCountB.rows[0].cnt,
      reconciledLeases: recB?.reconciledCount ?? 0,
      pendingJobsAfterReconcile: recB?.pendingJobs ?? 0,
      recoveryDrainMs: recoverMsB,
      totalMs: Date.now() - tB0,
    };
    console.log('[Scenario B]', JSON.stringify(results.scenarioB));

    // =========================================================================
    // Scenario C: Live Message Latency Under 5,000-Message Durable Backlog
    // =========================================================================
    const repC = await seedBenchRep('Bench C', seedTs + 3);
    durableSyncCoordinator.resetForTests();
    MessageHandler._ensureQueuesConfigured();

    // Pause pump briefly during staging so all 5,000 backlog messages start queued
    const origTriggerC = durableSyncCoordinator.triggerPump.bind(durableSyncCoordinator);
    durableSyncCoordinator.triggerPump = () => {};
    const payloadC = buildSyntheticPayload('BC', 5000, 5000, 100);
    // Stage in 5 chunks of 1,000 to reflect realistic Baileys chunk stream under load
    for (let offset = 0; offset < 5000; offset += 1000) {
      await MessageHandler.acceptDurableHistoryChunk(
        { salespersonId: repC.id, salespersonName: repC.name, accountEpoch: 1, pairedJid: repC.pairedJid },
        {
          syncType: 3,
          progress: 50 + offset / 100,
          contacts: offset === 0 ? payloadC.contacts : [],
          chats: offset === 0 ? payloadC.chats : [],
          messages: payloadC.messages.slice(offset, offset + 1000),
        }
      );
    }
    durableSyncCoordinator.triggerPump = origTriggerC;
    durableSyncCoordinator.triggerPump();

    const liveLatencies = [];
    for (let i = 0; i < 10; i++) {
      const tL0 = Date.now();
      await MessageHandler.handleMessagesUpsert(
        { salespersonId: repC.id, salespersonName: repC.name, accountEpoch: 1, pairedJid: repC.pairedJid },
        {
          type: 'notify',
          messages: [
            {
              key: { id: `LIVE_C_${i}_${Date.now()}`, remoteJid: 'BC15550000001@s.whatsapp.net', fromMe: false },
              messageTimestamp: Math.floor(Date.now() / 1000),
              pushName: 'Priority Live',
              message: { conversation: `Live Priority ${i}` },
            },
          ],
        }
      );
      liveLatencies.push(Date.now() - tL0);
    }
    await durableSyncCoordinator.drain({ timeoutMs: 60000, salespersonId: repC.id });
    liveLatencies.sort((a, b) => a - b);
    const dbCountC = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repC.id]);
    results.scenarioC = {
      backlogMessages: 5000,
      liveMessagesInjected: 10,
      totalPersisted: dbCountC.rows[0].cnt,
      liveMedianMs: liveLatencies[Math.floor(liveLatencies.length / 2)],
      liveMaxMs: liveLatencies[liveLatencies.length - 1],
    };
    console.log('[Scenario C]', JSON.stringify(results.scenarioC));

    // =========================================================================
    // Scenario D: Multi-Rep Concurrent Burst (4 Salespersons x 1,000 msgs)
    // =========================================================================
    const repDs = [];
    for (let i = 0; i < 4; i++) {
      repDs.push(await seedBenchRep(`Bench D${i}`, seedTs + 10 + i));
    }
    durableSyncCoordinator.resetForTests();
    MessageHandler._ensureQueuesConfigured();

    const tD0 = Date.now();
    await Promise.all(
      repDs.map((r, idx) =>
        MessageHandler.acceptDurableHistoryChunk(
          { salespersonId: r.id, salespersonName: r.name, accountEpoch: 1, pairedJid: r.pairedJid },
          buildSyntheticPayload(`BD${idx}`, 1000, 1000, 25)
        )
      )
    );
    await durableSyncCoordinator.drain({ timeoutMs: 60000 });
    const elapsedD = Date.now() - tD0;

    const perRepCounts = [];
    for (const r of repDs) {
      const c = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [r.id]);
      perRepCounts.push(c.rows[0].cnt);
    }
    results.scenarioD = {
      salespersons: 4,
      expectedPerRep: 1000,
      perRepCounts,
      totalElapsedMs: elapsedD,
    };
    console.log('[Scenario D]', JSON.stringify(results.scenarioD));

    // =========================================================================
    // Scenario E: Clock-Independent Auth Revisions (100 Sequential Commits + Reload)
    // =========================================================================
    const repE = await seedBenchRep('Bench E', seedTs + 20);
    const sessDirE = path.join(tmpRoot, 'auth_e');
    fs.mkdirSync(sessDirE, { recursive: true });
    resetRegistryForTests();
    const loadedE = await useEncryptedAuthState(sessDirE, null, repE.id, {
      accountEpoch: 2,
      writerId: 'bench-writer-e',
    });
    const authLatencies = [];
    for (let i = 1; i <= 100; i++) {
      loadedE.state.creds.me = { id: repE.pairedJid, name: `Rep E ${i}` };
      loadedE.state.creds.accountSyncCounter = i;
      const tE0 = Date.now();
      await loadedE.saveCreds();
      authLatencies.push(Date.now() - tE0);
    }
    resetRegistryForTests();
    const tReload0 = Date.now();
    const reloadedE = await useEncryptedAuthState(sessDirE, null, repE.id, {
      accountEpoch: 2,
      writerId: 'bench-writer-e-reload',
    });
    const reloadMs = Date.now() - tReload0;
    const revMeta = await WhatsappAuthModel.getEncryptedKeyWithMeta(repE.id, 'creds');
    authLatencies.sort((a, b) => a - b);
    results.scenarioE = {
      sequentialAuthCommits: 100,
      dbAccountEpoch: Number(revMeta?.accountEpoch || 0),
      dbFinalRevision: Number(revMeta?.revision || 0),
      commitMedianMs: authLatencies[Math.floor(authLatencies.length / 2)],
      commitP95Ms: authLatencies[Math.floor(authLatencies.length * 0.95)],
      reloadLatencyMs: reloadMs,
      credsRestored: reloadedE.state?.creds?.accountSyncCounter === 100,
    };
    resetRegistryForTests();
    console.log('[Scenario E]', JSON.stringify(results.scenarioE));

    // =========================================================================
    // Scenario F: DB Disconnect Fail-Closed During History Staging
    // =========================================================================
    const repF = await seedBenchRep('Bench F', seedTs + 21);
    const savedQuery = db.query;
    db.query = async (sql, params) => {
      if (typeof sql === 'string' && sql.includes('history_sync_jobs')) {
        const e = new Error('SIMULATED_PG_OUTAGE');
        e.code = 'ECONNREFUSED';
        throw e;
      }
      return savedQuery(sql, params);
    };

    let outageRes = null;
    try {
      outageRes = await MessageHandler.acceptDurableHistoryChunk(
        { salespersonId: repF.id, salespersonName: repF.name, accountEpoch: 1, pairedJid: repF.pairedJid },
        buildSyntheticPayload('BF', 50, 50, 5)
      );
    } finally {
      db.query = savedQuery;
    }
    results.scenarioF = {
      accepted: outageRes?.accepted,
      durable: outageRes?.durable,
      reason: outageRes?.reason,
      rejectedUnstagedMessages: durableSyncCoordinator.getMetrics().messagesRejectedUnstaged,
    };
    console.log('[Scenario F]', JSON.stringify(results.scenarioF));

    // =========================================================================
    // Scenario G: Real HTTP SSE Multi-Batch (500 Hist + 10 Live) & DB Reconcile Query
    // =========================================================================
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    let histDelivered = 0;
    let liveDelivered = 0;
    let batchFrames = 0;
    const tG0 = Date.now();
    try {
      const login = await httpJson(server, '/api/auth/login', {}, 'POST', {
        username: config.adminSeed.username,
        password: config.adminSeed.password,
      });
      const ticketRes = await httpJson(server, '/api/whatsapp/live-stream/ticket', { Authorization: `Bearer ${login.body.token}` }, 'POST');
      const deliveredIds = new Set();

      await new Promise((resolve) => {
        const addr = server.address();
        const bus = MessageHandler.getEventBus();
        const req = http.get(
          { hostname: '127.0.0.1', port: addr.port, path: `/api/whatsapp/live-stream?ticket=${encodeURIComponent(ticketRes.body.ticket)}` },
          (res) => {
            let buf = '';
            res.on('data', (chunk) => {
              buf += chunk.toString('utf8');
              const frames = buf.split('\n\n');
              buf = frames.pop();
              for (const f of frames) {
                const line = f.split('\n').find((l) => l.startsWith('data:'));
                if (!line) continue;
                try {
                  const evt = JSON.parse(line.slice(5).trim());
                  if (evt.type === 'history_batch' && Array.isArray(evt.events)) {
                    batchFrames++;
                    for (const c of evt.events) {
                      if (c.message?.id) {
                        deliveredIds.add(c.message.id);
                        histDelivered = deliveredIds.size;
                      }
                    }
                  } else if (evt.type === 'new_message' && evt.message?.id?.startsWith('BG_LIVE_')) {
                    liveDelivered++;
                  }
                } catch {}
              }
              if (histDelivered >= 500 && liveDelivered >= 10) {
                try { req.destroy(); } catch {}
                resolve();
              }
            });

            setTimeout(() => {
              for (let h = 0; h < 500; h++) {
                bus.emit('message:persisted', {
                  type: 'new_message',
                  isHistorical: true,
                  salespersonId: repA.id,
                  message: { id: `BG_HIST_${h}`, conversation_id: 'c1', message_timestamp: new Date().toISOString() },
                });
              }
              for (let l = 0; l < 10; l++) {
                bus.emit('message:persisted', {
                  type: 'new_message',
                  isHistorical: false,
                  salespersonId: repA.id,
                  message: { id: `BG_LIVE_${l}`, conversation_id: 'c1', message_timestamp: new Date().toISOString() },
                });
              }
              setTimeout(() => { try { req.destroy(); } catch {} resolve(); }, 3000);
            }, 30);
          }
        );
      });
    } finally {
      server.close();
    }
    const sseElapsedMs = Date.now() - tG0;
    const convARow = await db.query('SELECT id FROM conversations WHERE salesperson_id = $1 LIMIT 1;', [repA.id]);
    const tRec0 = Date.now();
    const recMsgs = convARow.rows[0]
      ? await MessageModel.findByConversationId(convARow.rows[0].id, { page: 1, limit: 20 })
      : [];
    const reconcileQueryMs = Date.now() - tRec0;

    results.scenarioG = {
      histDelivered,
      liveDelivered,
      batchFrames,
      sseBurstElapsedMs: sseElapsedMs,
      reconcilePage1Count: recMsgs.length,
      reconcileQueryMs,
    };
    console.log('[Scenario G]', JSON.stringify(results.scenarioG));

    console.log('\n======================================================================');
    console.log('  BENCHMARK SUMMARY JSON');
    console.log(JSON.stringify(results, null, 2));
    console.log('======================================================================\n');
  } finally {
    await durableSyncCoordinator.shutdown({ graceMs: 1000 }).catch(() => {});
    PgClient.prototype.query = origPgProtoQuery;
    await cleanupReps(createdRepIds);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await db.pool.end().catch(() => {});
  }
}

runBenchmarks().catch((err) => {
  console.error('[BENCHMARK FATAL]:', err);
  process.exit(1);
});
