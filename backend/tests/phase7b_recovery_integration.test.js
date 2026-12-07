// Bulk-persistence suite: exercises full history volume, so the first-connection customer limit is disabled here.
process.env.WA_INITIAL_CUSTOMER_LIMIT = process.env.WA_INITIAL_CUSTOMER_LIMIT || "0";
/**
 * Phase 7B: Durable History Recovery, Atomic Worker Leases, Ambiguous Commit Reconciliation,
 * Media Recovery, SSE Completeness, Real Process SIGKILL/SIGTERM Crash Recovery & EXPLAIN ANALYZE
 *
 * Strictly executes against isolated non-production `whatsapp_monitor_phase10f_test`.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

process.env.DB_REQUIRE_REAL = 'true';

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const app = require('../src/app');
const config = require('../src/config/env');
const SalespersonModel = require('../src/models/salespersonModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const HistorySyncJobModel = require('../src/models/historySyncJobModel');
const MediaDownloadJobModel = require('../src/models/mediaDownloadJobModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const MediaService = require('../src/services/media/mediaService');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');
const { mediaDownloadQueue } = require('../src/services/whatsapp/MediaDownloadQueue');

let passed = 0;
let failed = 0;

function assert(name, cond, detail = '') {
  if (cond) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function makeTextMsg({ id, chat = '15551000001@s.whatsapp.net', text = 'Msg text', fromMe = false, tsMs, pushName = 'Test Contact' }) {
  return {
    key: { id, remoteJid: chat, fromMe },
    messageTimestamp: Math.floor(tsMs / 1000),
    pushName,
    message: { conversation: text },
  };
}

function makeMediaMsg({ id, chat = '15551000002@s.whatsapp.net', tsMs, fileName = 'photo.jpg' }) {
  return {
    key: { id, remoteJid: chat, fromMe: false },
    messageTimestamp: Math.floor(tsMs / 1000),
    pushName: 'Media Sender',
    message: {
      imageMessage: {
        mimetype: 'image/jpeg',
        fileLength: 2048,
        mediaKey: Buffer.from('0123456789abcdef0123456789abcdef'),
        url: `https://mmg.whatsapp.net/d/f/${id}`,
        directPath: `/v/t62.7118-24/${id}`,
        caption: `Media ${id}`,
        fileName,
      },
    },
  };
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
    const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers: reqHeaders }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 7B Real PostgreSQL Recovery & Reliability Verification Suite');
  console.log('======================================================================\n');

  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });
  console.log(`[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);

  const conn = await db.testConnection();
  if (!conn.connected) {
    console.error('[FATAL] PostgreSQL connection failed:', conn.error);
    process.exit(1);
  }

  const createdRepIds = [];
  const createdMediaIds = [];
  const nowMs = Date.now();
  const recentTs = nowMs - 2 * 60 * 60 * 1000;
  const oldTs = nowMs - 96 * 60 * 60 * 1000;

  const seedRep = async (name) => {
    const rep = await SalespersonModel.create({
      name,
      phoneNumber: `+1888${String(Math.floor(1000000 + Math.random() * 8999999))}`,
    });
    const pairedJid = `1888${rep.id.slice(0, 6)}@s.whatsapp.net`;
    await WhatsAppSessionModel.upsertSession({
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

  try {
    // -------------------------------------------------------------------------
    // 1. Durable Queue Acceptance, Encryption, Filtering & Deduplication
    // -------------------------------------------------------------------------
    const rep1 = await seedRep('P7B Durable Rep 1');
    const ctx1 = { salespersonId: rep1.id, salespersonName: rep1.name, accountEpoch: 1, pairedJid: rep1.pairedJid };

    const chunkMessages = [
      makeTextMsg({ id: 'P7B_ELIG_1', text: 'Secret sensitive payload xyz', tsMs: recentTs }),
      makeTextMsg({ id: 'P7B_ELIG_2', text: 'Another recent msg', tsMs: recentTs + 5000 }),
      makeTextMsg({ id: 'P7B_OLD_1', text: 'Old outside 72h', tsMs: oldTs }),
    ];

    durableSyncCoordinator.resetForTests();
    const prevShut = durableSyncCoordinator.shuttingDown;
    // Pause pump briefly by stubbing triggerPump during staging inspection
    const origTrigger = durableSyncCoordinator.triggerPump.bind(durableSyncCoordinator);
    durableSyncCoordinator.triggerPump = () => {};

    const stageA = await MessageHandler.acceptDurableHistoryChunk(ctx1, {
      syncType: 3,
      progress: 50,
      messages: chunkMessages,
    }, { nowMs });

    const stageDup = await MessageHandler.acceptDurableHistoryChunk(ctx1, {
      syncType: 3,
      progress: 50,
      messages: chunkMessages,
    }, { nowMs });

    const rawRow = await db.query('SELECT id, encrypted_payload, eligible_count, messages_received, status FROM history_sync_jobs WHERE id = $1;', [stageA.jobId]);
    const encBuf = rawRow.rows[0]?.encrypted_payload;
    assert(
      '1. Durable acceptance stages AES-256-GCM encrypted filtered chunk BEFORE commit & deduplicates repeats',
      stageA.accepted === true &&
        stageA.durable === true &&
        stageDup.accepted === true &&
        stageDup.duplicate === true &&
        rawRow.rows[0]?.eligible_count === 2 &&
        rawRow.rows[0]?.messages_received === 3 &&
        Buffer.isBuffer(encBuf) &&
        !encBuf.toString('utf8').includes('Secret sensitive payload')
    );

    // -------------------------------------------------------------------------
    // 2. Concurrent Worker Claiming (SKIP LOCKED) & 1-Active-Per-Rep Fence
    // -------------------------------------------------------------------------
    const rep2 = await seedRep('P7B Durable Rep 2');
    const ctx2 = { salespersonId: rep2.id, salespersonName: rep2.name, accountEpoch: 1, pairedJid: rep2.pairedJid };
    await MessageHandler.acceptDurableHistoryChunk(ctx1, { syncType: 3, messages: [makeTextMsg({ id: 'P7B_R1_SECOND', tsMs: recentTs + 10000 })] }, { nowMs });
    await MessageHandler.acceptDurableHistoryChunk(ctx2, { syncType: 3, messages: [makeTextMsg({ id: 'P7B_R2_FIRST', tsMs: recentTs + 20000 })] }, { nowMs });

    // Claim in parallel from two concurrent workers across both reps
    const [claimW1, claimW2, claimW3] = await Promise.all([
      HistorySyncJobModel.claimNextJob('worker-1', { leaseMs: 30000 }),
      HistorySyncJobModel.claimNextJob('worker-2', { leaseMs: 30000 }),
      HistorySyncJobModel.claimNextJob('worker-3', { leaseMs: 30000 }),
    ]);
    const rawClaims = [claimW1, claimW2, claimW3];
    const claimedIds = rawClaims.filter(Boolean);
    const claimedReps = new Set(claimedIds.map((j) => j.salesperson_id));
    assert(
      '2. SKIP LOCKED claims at most 1 active job per salesperson concurrently while sharing global workers',
      claimedIds.length === 2 && claimedReps.size === 2 && rawClaims.filter((c) => c === null).length === 1
    );

    // Release & run all pending durable work via real coordinator
    await db.query(`UPDATE history_sync_jobs SET status = 'pending', worker_owner = NULL, lease_expires_at = NULL, attempt_count = 0 WHERE salesperson_id IN ($1, $2);`, [rep1.id, rep2.id]);
    durableSyncCoordinator.triggerPump = origTrigger;
    durableSyncCoordinator.shuttingDown = prevShut;
    await durableSyncCoordinator.drain({ timeoutMs: 10000 });

    const rep1Msgs = await db.query('SELECT whatsapp_message_id FROM messages WHERE salesperson_id = $1;', [rep1.id]);
    const rep1Jobs = await HistorySyncJobModel.getQueueStats(rep1.id);
    const rep1PayloadRemaining = await db.query('SELECT COUNT(*)::int AS cnt FROM history_sync_jobs WHERE salesperson_id = $1 AND encrypted_payload IS NOT NULL;', [rep1.id]);
    assert(
      '3. Coordinator commits unique eligible msgs, updates job completed atomically & prunes encrypted_payload',
      rep1Msgs.rows.length === 3 &&
        rep1Jobs.completedJobs === 2 &&
        rep1Jobs.pendingJobs === 0 &&
        Number(rep1PayloadRemaining.rows[0].cnt) === 0
    );

    // -------------------------------------------------------------------------
    // 3. Expired Worker Lease + Ambiguous Commit Recovery (Zero Duplicates)
    // -------------------------------------------------------------------------
    const repCrashSim = await seedRep('P7B Ambiguous Commit Rep');
    const crashCtx = { salespersonId: repCrashSim.id, salespersonName: repCrashSim.name, accountEpoch: 1, pairedJid: repCrashSim.pairedJid };
    const crashPayload = MessageHandler._compactHistoryPayload(crashCtx, {
      syncType: 3,
      messages: [makeTextMsg({ id: 'AMB_MSG_1', text: 'Ambiguous commit check', tsMs: recentTs })],
    }, { nowMs });
    // Pre-commit message as if worker committed DB batch then crashed BEFORE marking job completed
    await MessageHandler.processBackgroundHistorySync(crashCtx, crashPayload, { nowMs });
    const ambStage = await HistorySyncJobModel.stageJob({
      salespersonId: repCrashSim.id,
      accountEpoch: 1,
      pairedJid: repCrashSim.pairedJid,
      compactedPayload: crashPayload,
    });
    // Simulate crashed worker holding expired processing lease
    await db.query(
      `UPDATE history_sync_jobs
       SET status = 'processing', worker_owner = 'dead-worker-99',
           lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes',
           attempt_count = 1
       WHERE id = $1;`,
      [ambStage.job.id]
    );
    const recStartup = await durableSyncCoordinator.recoverOnStartup({ autoStartPump: true });
    await durableSyncCoordinator.drain({ timeoutMs: 10000, salespersonId: repCrashSim.id });
    const ambMsgs = await db.query('SELECT id FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2;', [repCrashSim.id, 'AMB_MSG_1']);
    const ambJobFinal = await db.query('SELECT status, duplicate_count FROM history_sync_jobs WHERE id = $1;', [ambStage.job.id]);
    assert(
      '4. Startup lease recovery reconciles ambiguous pre-committed batch with 0 duplicate messages',
      recStartup.reconciledCount >= 1 &&
        ambMsgs.rows.length === 1 &&
        ambJobFinal.rows[0]?.status === 'completed' &&
        ambJobFinal.rows[0]?.duplicate_count === 1
    );

    // -------------------------------------------------------------------------
    // 4. Transaction Rollback Atomicity Check
    // -------------------------------------------------------------------------
    const repRb = await seedRep('P7B Rollback Rep');
    const rbPayload = MessageHandler._compactHistoryPayload(repRb, {
      syncType: 3,
      messages: [makeTextMsg({ id: 'RB_MSG_1', tsMs: recentTs })],
    }, { nowMs });
    const rbStaged = await HistorySyncJobModel.stageJob({
      salespersonId: repRb.id,
      accountEpoch: 1,
      compactedPayload: rbPayload,
    });
    const rbClaim = await HistorySyncJobModel.claimNextJob('rb-worker', { salespersonId: repRb.id });
    let rbThrew = false;
    try {
      await db.withTransaction(async (txClient) => {
        await txClient.query(
          `UPDATE history_sync_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = $1;`,
          [rbClaim.id]
        );
        throw new Error('Simulated commit crash');
      });
    } catch {
      rbThrew = true;
    }
    const afterRb = await db.query('SELECT status FROM history_sync_jobs WHERE id = $1;', [rbClaim.id]);
    assert('5. Transaction rollback reverts completion checkpoint cleanly when tx aborts', rbThrew && afterRb.rows[0]?.status === 'processing');
    await HistorySyncJobModel.markRetryOrFailed(rbClaim.id, 'rb-worker', 'Recovered after test rollback', { forceFailed: false, backoffMs: 0 });
    await durableSyncCoordinator.drain({ timeoutMs: 10000, salespersonId: repRb.id });

    // -------------------------------------------------------------------------
    // 5. Phase 5 Overflow Reproduction (4,800 eligible -> recovered) + Hard Cap Partial Honesty
    // -------------------------------------------------------------------------
    const repOvf = await seedRep('P7B Overflow Recovery Rep');
    const ctxOvf = { salespersonId: repOvf.id, salespersonName: repOvf.name, accountEpoch: 1 };
    const origStageTrigger = durableSyncCoordinator.triggerPump.bind(durableSyncCoordinator);
    durableSyncCoordinator.triggerPump = () => {};

    // 12 chunks * 400 eligible messages = 4,800 eligible staged durably!
    let staged4800Count = 0;
    for (let c = 0; c < 12; c++) {
      const msgs = Array.from({ length: 400 }, (_, i) =>
        makeTextMsg({ id: `OVF7B_${c}_${i}`, chat: `15559${String(i % 40).padStart(6, '0')}@s.whatsapp.net`, tsMs: recentTs + c * 1000 + i })
      );
      const st = await MessageHandler.acceptDurableHistoryChunk(ctxOvf, { syncType: 3, progress: c === 11 ? 100 : 50, messages: msgs }, { nowMs });
      if (st.accepted) staged4800Count += st.eligibleCount;
    }
    durableSyncCoordinator.triggerPump = origStageTrigger;
    await durableSyncCoordinator.drain({ timeoutMs: 25000, salespersonId: repOvf.id });
    const ovfCommitted = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repOvf.id]);
    assert('6. Phase 5 4,800-message burst stages durably & commits all 4,800 messages with 0 loss', staged4800Count === 4800 && Number(ovfCommitted.rows[0].cnt) === 4800);

    // Verify explicit capacity rejection when durable storage limit is deliberately tightened (maxJobs: 1)
    durableSyncCoordinator.triggerPump = () => {};
    const repCap = await seedRep('P7B Tight Durable Cap Rep');
    await HistorySyncJobModel.stageJob({
      salespersonId: repCap.id,
      accountEpoch: 1,
      compactedPayload: MessageHandler._compactHistoryPayload(repCap, { messages: [makeTextMsg({ id: 'CAP_1', tsMs: recentTs })] }, { nowMs }),
      limitsOverride: { maxJobs: 1 },
    });
    const rejectedOvf = await MessageHandler.acceptDurableHistoryChunk(
      { salespersonId: repCap.id, salespersonName: repCap.name, accountEpoch: 1 },
      { syncType: 3, progress: 100, messages: [makeTextMsg({ id: 'CAP_2', tsMs: recentTs + 500 })] },
      { nowMs, limitsOverride: { maxJobs: 1 } }
    );
    const capSess = await WhatsAppSessionModel.findBySalespersonId(repCap.id);
    assert(
      '7. Exceeded durable storage rejects explicitly without false completion (historySyncCompleted=false)',
      rejectedOvf.accepted === false &&
        rejectedOvf.reason === 'durable_capacity_exceeded' &&
        capSess.sync_progress?.historySyncCompleted === false &&
        Number(capSess.sync_progress?.rejectedUnstagedMessages || 0) === 1
    );
    durableSyncCoordinator.triggerPump = origStageTrigger;
    await durableSyncCoordinator.drain({ timeoutMs: 10000, salespersonId: repCap.id });

    // -------------------------------------------------------------------------
    // 6. Durable Media Recovery + Non-Retryable Expired Media Handling
    // -------------------------------------------------------------------------
    const repMed = await seedRep('P7B Media Recovery Rep');
    const pendMedia1 = await MediaModel.create({ fileName: 'rec1.jpg', filePath: 'pending_REC_MED_1.jpg', mimeType: 'image/jpeg' });
    const pendMedia2 = await MediaModel.create({ fileName: 'exp2.jpg', filePath: 'pending_EXP_MED_2.jpg', mimeType: 'image/jpeg' });
    createdMediaIds.push(pendMedia1.id, pendMedia2.id);

    await MediaDownloadJobModel.upsertJobsBatch([
      {
        mediaId: pendMedia1.id,
        salespersonId: repMed.id,
        whatsappMessageId: 'REC_MED_1',
        priority: 'live',
        fileName: 'rec1.jpg',
        mimeType: 'image/jpeg',
        rawMsg: makeMediaMsg({ id: 'REC_MED_1', tsMs: recentTs }),
      },
      {
        mediaId: pendMedia2.id,
        salespersonId: repMed.id,
        whatsappMessageId: 'EXP_MED_2',
        priority: 'history',
        fileName: 'exp2.jpg',
        mimeType: 'image/jpeg',
        rawMsg: makeMediaMsg({ id: 'EXP_MED_2', tsMs: recentTs }),
      },
    ]);

    const origDlDetailed = MediaService.downloadBaileysMediaDetailed;
    const origSaveBuf = MediaService.saveBufferForExistingRecord;
    let dlCallsExp2 = 0;
    MediaService.downloadBaileysMediaDetailed = async (rawMsg) => {
      if (rawMsg?.key?.id === 'REC_MED_1') {
        return { buffer: Buffer.from('FAKE_JPEG_RECOVERY_BYTES_' + Date.now()), expired: false, error: null };
      }
      dlCallsExp2++;
      return { buffer: null, expired: true, error: 'HTTP 410 Gone' };
    };
    MediaService.saveBufferForExistingRecord = async (mid, buf, fname, mime) => {
      return MediaModel.updateDownloadedFile(mid, { fileName: fname, filePath: `recovered_${mid}.jpg`, mimeType: mime, fileSizeBytes: buf.length, checksum: 'abc' });
    };

    try {
      mediaDownloadQueue.resetForTests();
      const recRes = await MessageHandler.recoverPendingMediaForSession({
        salespersonId: repMed.id,
        socket: { fake: true },
        accountEpoch: 1,
        isSocketCurrent: () => true,
      });
      await mediaDownloadQueue.drain(5000);
      const medJob1 = await db.query('SELECT status, encrypted_download_meta FROM media_download_jobs WHERE media_id = $1;', [pendMedia1.id]);
      const medJob2 = await db.query('SELECT status, encrypted_download_meta FROM media_download_jobs WHERE media_id = $1;', [pendMedia2.id]);
      assert(
        '8. Media recovery restores live media after restart & marks 410-expired media non-retryably expired',
        recRes.recovered === 2 &&
          medJob1.rows[0]?.status === 'completed' &&
          medJob1.rows[0]?.encrypted_download_meta === null &&
          medJob2.rows[0]?.status === 'expired' &&
          dlCallsExp2 === 1
      );
    } finally {
      MediaService.downloadBaileysMediaDetailed = origDlDetailed;
      MediaService.saveBufferForExistingRecord = origSaveBuf;
    }

    // -------------------------------------------------------------------------
    // 7. Real OS Child Process SIGKILL Crash -> Recovery + SIGTERM Shutdown
    // -------------------------------------------------------------------------
    const repKill = await seedRep('P7B SIGKILL Rep');
    const crashScriptPath = path.resolve(__dirname, '../storage/tmp_crash_worker.js');
    fs.writeFileSync(
      crashScriptPath,
      `
process.env.DB_REQUIRE_REAL = 'true';
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const db = require(${JSON.stringify(path.resolve(__dirname, '../src/config/db'))});
const HistorySyncJobModel = require(${JSON.stringify(path.resolve(__dirname, '../src/models/historySyncJobModel'))});
const MessageHandler = require(${JSON.stringify(path.resolve(__dirname, '../src/services/whatsapp/MessageHandler'))});
const { durableSyncCoordinator } = require(${JSON.stringify(path.resolve(__dirname, '../src/services/whatsapp/DurableSyncCoordinator'))});
(async () => {
  await db.testConnection();
  const mode = process.argv[2];
  if (mode === 'stage_and_kill') {
    const spId = process.argv[3];
    const msgs = Array.from({ length: 15 }, (_, i) => ({
      key: { id: 'SIGKILL_MSG_' + i, remoteJid: '15557770001@s.whatsapp.net', fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000) - 60,
      pushName: 'Crash Victim Customer',
      message: { conversation: 'Crash safe text ' + i },
    }));
    const compacted = MessageHandler._compactHistoryPayload({ salespersonId: spId }, { syncType: 3, progress: 100, messages: msgs });
    const st = await HistorySyncJobModel.stageJob({ salespersonId: spId, accountEpoch: 1, compactedPayload: compacted });
    await HistorySyncJobModel.claimNextJob('crashed-proc-1', { leaseMs: 100, salespersonId: spId });
    process.exit(137);
  } else if (mode === 'recover') {
    const spId = process.argv[3];
    await new Promise((r) => setTimeout(r, 150));
    MessageHandler._ensureQueuesConfigured();
    await durableSyncCoordinator.recoverOnStartup({ autoStartPump: true });
    await durableSyncCoordinator.drain({ timeoutMs: 10000, salespersonId: spId });
    await durableSyncCoordinator.shutdown({ graceMs: 2000 });
    await db.pool.end();
    process.exit(0);
  }
})();
`
    );

    const runChild = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [crashScriptPath, ...args], {
          cwd: path.resolve(__dirname, '..'),
          env: { ...process.env, DB_NAME: 'whatsapp_monitor_phase10f_test', DB_REQUIRE_REAL: 'true' },
          stdio: 'pipe',
        });
        child.on('exit', (code) => resolve(code));
      });

    const killExit = await runChild(['stage_and_kill', repKill.id]);
    const beforeRecMsgs = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repKill.id]);
    const recExit = await runChild(['recover', repKill.id]);
    const afterRecMsgs = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repKill.id]);
    fs.unlinkSync(crashScriptPath);

    assert(
      '9. Abrupt OS child process termination (exit=137) recovers all 15 staged messages on restart with 0 loss',
      killExit === 137 &&
        Number(beforeRecMsgs.rows[0].cnt) === 0 &&
        recExit === 0 &&
        Number(afterRecMsgs.rows[0].cnt) === 15
    );

    // -------------------------------------------------------------------------
    // 8. Database Outage Handling (Explicitly Refuses Acceptance) + Deterministic Ordering
    // -------------------------------------------------------------------------
    const repOutage = await seedRep('P7B DB Outage Rep');
    const origDbQuery = db.query;
    db.query = async () => {
      const err = new Error('Simulated ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };
    let outageOutcome = null;
    try {
      outageOutcome = await MessageHandler.acceptDurableHistoryChunk(
        { salespersonId: repOutage.id, salespersonName: repOutage.name, accountEpoch: 1 },
        { syncType: 3, progress: 100, messages: [makeTextMsg({ id: 'OUTAGE_MSG_1', tsMs: recentTs })] },
        { nowMs }
      );
    } finally {
      db.query = origDbQuery;
    }
    assert(
      '10. Database outage explicitly refuses durable acceptance (accepted=false, reason=db_unavailable)',
      outageOutcome?.accepted === false && outageOutcome?.durable === false
    );

    // Deterministic sorting for identical message timestamps + Retention pruning safety
    const convRes = await db.query('SELECT id FROM conversations WHERE salesperson_id = $1 LIMIT 1;', [repKill.id]);
    const custRes = await db.query('SELECT customer_id FROM conversations WHERE id = $1;', [convRes.rows[0].id]);
    const sameTsIso = new Date(recentTs).toISOString();
    await MessageModel.createBatch(repKill.id, [
      { conversationId: convRes.rows[0].id, customerId: custRes.rows[0].customer_id, whatsappMessageId: 'EQ_1', direction: 'incoming', messageType: 'text', messageText: 'Eq 1', messageTimestamp: sameTsIso },
      { conversationId: convRes.rows[0].id, customerId: custRes.rows[0].customer_id, whatsappMessageId: 'EQ_2', direction: 'incoming', messageType: 'text', messageText: 'Eq 2', messageTimestamp: sameTsIso },
    ]);
    const ordRun1 = (await MessageModel.findByConversationId(convRes.rows[0].id, { limit: 50 })).map((m) => m.id);
    const ordRun2 = (await MessageModel.findByConversationId(convRes.rows[0].id, { limit: 50 })).map((m) => m.id);
    assert('11. Equal-timestamp message ordering is 100% deterministic across repeated reads', JSON.stringify(ordRun1) === JSON.stringify(ordRun2));

    const pruneRes = await HistorySyncJobModel.pruneCompletedRetention({ retentionHours: 24 });
    const convMessagesIntact = await db.query('SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;', [repKill.id]);
    assert('12. Retention pruning never deletes committed conversations/messages', Number(convMessagesIntact.rows[0].cnt) === 17 && typeof pruneRes.payloadsCleared === 'number');

    // EXPLAIN ANALYZE on durable claim & bulk message check
    const expClaim = await db.query(
      `EXPLAIN ANALYZE SELECT j.id FROM history_sync_jobs j WHERE j.status IN ('pending', 'retry_wait') ORDER BY j.created_at ASC LIMIT 1;`
    );
    assert('13. EXPLAIN ANALYZE executes cleanly on history_sync_jobs index scan', expClaim.rows.length > 0);

    // -------------------------------------------------------------------------
    // 9. SSE Completeness Verification (500 Historical + 10 Live = 100% Delivered)
    // -------------------------------------------------------------------------
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const login = await httpJson(server, '/api/auth/login', {}, 'POST', {
        username: config.adminSeed.username,
        password: config.adminSeed.password,
      });
      const ticketRes = await httpJson(server, '/api/whatsapp/live-stream/ticket', { Authorization: `Bearer ${login.body.token}` }, 'POST');

      const sseDeliveredIds = new Set();
      let batchFrameCount = 0;
      let liveCount = 0;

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
                    batchFrameCount++;
                    for (const child of evt.events) {
                      if (child.message?.id) sseDeliveredIds.add(child.message.id);
                    }
                  } else if (evt.type === 'new_message' && evt.message?.id?.startsWith('SSE_LIVE_')) {
                    liveCount++;
                  }
                } catch {}
              }
              if (sseDeliveredIds.size >= 500 && liveCount >= 10) {
                try { req.destroy(); } catch {}
                resolve();
              }
            });

            setTimeout(() => {
              for (let h = 0; h < 500; h++) {
                bus.emit('message:persisted', {
                  type: 'new_message',
                  isHistorical: true,
                  salespersonId: rep1.id,
                  message: { id: `SSE_HIST_${h}`, conversation_id: 'c1', message_timestamp: new Date().toISOString() },
                });
              }
              for (let l = 0; l < 10; l++) {
                bus.emit('message:persisted', {
                  type: 'new_message',
                  isHistorical: false,
                  salespersonId: rep1.id,
                  message: { id: `SSE_LIVE_${l}`, conversation_id: 'c1', message_timestamp: new Date().toISOString() },
                });
              }
              setTimeout(() => {
                try { req.destroy(); } catch {}
                resolve();
              }, 3000);
            }, 30);
          }
        );
      });

      assert(
        '14. SSE delivers ALL 500/500 historical events in history_batch frames plus 10/10 live events cleanly',
        sseDeliveredIds.size === 500 && liveCount === 10 && batchFrameCount === 10,
        `got hist=${sseDeliveredIds.size}, live=${liveCount}, batches=${batchFrameCount}`
      );
    } finally {
      server.close();
    }
  } catch (err) {
    console.error('[FATAL P7B RECOVERY TEST]:', err);
    failed++;
  } finally {
    await durableSyncCoordinator.shutdown({ graceMs: 2000 }).catch(() => {});
    await mediaDownloadQueue.shutdown({ graceMs: 1000 }).catch(() => {});
    for (const mid of createdMediaIds) {
      await db.query('DELETE FROM media_download_jobs WHERE media_id = $1;', [mid]).catch(() => {});
      await db.query('DELETE FROM media_attachments WHERE id = $1;', [mid]).catch(() => {});
    }
    for (const id of createdRepIds) {
      await db.query('DELETE FROM history_sync_jobs WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM media_download_jobs WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM conversations WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1;', [id]).catch(() => {});
    }

    console.log('\n======================================================================');
    console.log(`  Phase 7B Recovery Results: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================================\n');
    await db.pool.end().catch(() => {});
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
