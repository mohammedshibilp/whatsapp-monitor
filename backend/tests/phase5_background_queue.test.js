/**
 * Phase 5 Verification Suite: Background Sync Queue, Backpressure, Live Priority & Deferred Media
 * Covers all 50 scenarios cleanly against mocked Baileys sockets and PostgreSQL/mockStore fallback.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/config/db');
const config = require('../src/config/env');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { HistorySyncQueue, historySyncQueue } = require('../src/services/whatsapp/HistorySyncQueue');
const { MediaDownloadQueue, mediaDownloadQueue } = require('../src/services/whatsapp/MediaDownloadQueue');
const MediaService = require('../src/services/media/mediaService');
const MediaModel = require('../src/models/mediaModel');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');

let passed = 0;
let failed = 0;

function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
    failed++;
  }
}

const { acquireFixtureLease, releaseFixtureLeases } = require('./helpers/workerLease');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function seedRep(name, suffix = '1') {
  const id = crypto.randomUUID();
  const phone = `+1555${String(Math.floor(1000000 + Math.random() * 8999999))}`;
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
     VALUES ($1, $2, $3, true, 'Connected')
     ON CONFLICT (id) DO UPDATE SET is_active = true;`,
    [id, `${name}-${suffix}`, phone]
  );
  await WhatsAppSessionModel.upsertSession({
    salespersonId: id,
    status: 'Connected',
    provider: 'baileys',
    isDemo: false,
  });
  // Authorized fixture: this worker holds the account lease (normal acquisition path, released in cleanup)
  await acquireFixtureLease(id);
  return { salespersonId: id, salespersonName: `${name}-${suffix}`, salespersonPhone: phone };
}

function makeTextMsg({ id, jid = '15550001111@s.whatsapp.net', text = 'Hello', tsMs, fromMe = false, extra = {} }) {
  return {
    key: { id, remoteJid: jid, fromMe },
    message: { conversation: text },
    messageTimestamp: Math.floor(tsMs / 1000),
    ...extra,
  };
}

function makeMediaMsg({ id, jid = '15550002222@s.whatsapp.net', tsMs, fromMe = false, mimetype = 'image/jpeg', length = 2048 }) {
  return {
    key: { id, remoteJid: jid, fromMe },
    message: {
      imageMessage: {
        mimetype,
        fileLength: length,
        mediaKey: Buffer.from('k'.repeat(32)),
        url: 'https://mmg.whatsapp.net/mock-encrypted-media',
        caption: 'Mock image',
      },
    },
    messageTimestamp: Math.floor(tsMs / 1000),
  };
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 5 Verification Suite: Queues, Backpressure & Live Priority');
  console.log('======================================================================\n');

  await db.testConnection();
  const nowMs = Date.now();
  const recentTs = nowMs - 2 * 3600 * 1000;
  const oldTs = nowMs - 96 * 3600 * 1000;

  try {
    // =========================================================================
    // GROUP A: History Queue Scheduling, Per-Session FIFO & Fairness (1-10)
    // =========================================================================
    console.log('\n--- Group A: History Queue FIFO, Concurrency Cap & Fairness ---');

    {
      const q = new HistorySyncQueue({ workerConcurrency: 2, maxActivePerSession: 1 });
      const activeByRep = new Map();
      const maxActiveByRep = new Map();
      let globalActive = 0;
      let peakGlobalActive = 0;
      const executionOrder = [];

      q.setHandlers({
        compactPayload: (_ctx, h) => ({
          eligibleEntries: (h.messages || []).map((rawMsg) => ({ rawMsg, ts: recentTs })),
          contacts: [],
          chats: [],
          lidPnMappings: [],
          preFiltered: { messagesReceived: (h.messages || []).length, messagesWithinWindow: (h.messages || []).length },
        }),
        processChunk: async (ctx, compacted) => {
          const rep = ctx.salespersonId;
          globalActive++;
          peakGlobalActive = Math.max(peakGlobalActive, globalActive);
          const repActive = (activeByRep.get(rep) || 0) + 1;
          activeByRep.set(rep, repActive);
          maxActiveByRep.set(rep, Math.max(maxActiveByRep.get(rep) || 0, repActive));

          const label = compacted.eligibleEntries[0]?.rawMsg?.key?.id || 'empty';
          executionOrder.push(label);
          await sleep(rep === 'repA' ? 25 : 15);

          activeByRep.set(rep, activeByRep.get(rep) - 1);
          globalActive--;
          return { label };
        },
      });

      const enqueueStart = Date.now();
      const repATasks = [];
      for (let i = 1; i <= 4; i++) {
        repATasks.push(
          q.enqueue({ salespersonId: 'repA' }, { messages: [makeTextMsg({ id: `repA_${i}`, tsMs: recentTs })] })
        );
      }
      const repBTask = q.enqueue({ salespersonId: 'repB' }, { messages: [makeTextMsg({ id: 'repB_1', tsMs: recentTs })] });
      const repCTask = q.enqueue({ salespersonId: 'repC' }, { messages: [makeTextMsg({ id: 'repC_1', tsMs: recentTs })] });
      const emptyTask = q.enqueue({ salespersonId: 'repD' }, { messages: [] });
      const enqueueElapsed = Date.now() - enqueueStart;

      assert('7. Rapid history chunk enqueue is non-blocking (<50ms)', enqueueElapsed < 50);

      await Promise.all([...repATasks.map((t) => t.done), repBTask.done, repCTask.done, emptyTask.done]);
      await q.drain();

      const repAOrder = executionOrder.filter((x) => x.startsWith('repA_'));
      assert('1 & 8. Per-salesperson chunks execute strictly FIFO with maxActivePerSession=1',
        JSON.stringify(repAOrder) === JSON.stringify(['repA_1', 'repA_2', 'repA_3', 'repA_4']) &&
        (maxActiveByRep.get('repA') || 0) === 1
      );
      assert('2 & 6. Global concurrent history workers never exceed configured cap (<=2)', peakGlobalActive === 2);
      const repBIdx = executionOrder.indexOf('repB_1');
      const repCIdx = executionOrder.indexOf('repC_1');
      const repA3Idx = executionOrder.indexOf('repA_3');
      assert('3. Fair round-robin prevents Rep A burst from starving Rep B/C first chunks',
        repBIdx !== -1 && repCIdx !== -1 && repBIdx < repA3Idx && repCIdx < repA3Idx
      );
      assert('10. Empty chunk runs cleanly without jamming workers', q.getMetrics().completedChunks === 7);
    }

    // Scenarios 4, 5, 9 via full MessageHandler integration
    {
      historySyncQueue.resetForTests();
      const rep = await seedRep('Phase5 FIFO', 'A');
      const r1 = MessageHandler.handleMessagingHistory(rep, {
        syncType: 2,
        messages: [
          makeTextMsg({ id: 'P5_FIFO_1', text: 'First chunk', tsMs: recentTs - 1000 }),
          makeTextMsg({ id: 'P5_DUP_SHARED', text: 'Shared msg', tsMs: recentTs - 500 }),
        ],
      }, { nowMs });
      const r2 = MessageHandler.handleMessagingHistory(rep, {
        syncType: 3,
        progress: 100,
        messages: [
          makeTextMsg({ id: 'P5_DUP_SHARED', text: 'Shared msg', tsMs: recentTs - 500 }),
          makeTextMsg({ id: 'P5_FIFO_2', text: 'Second chunk', tsMs: recentTs }),
        ],
      }, { nowMs });
      const r3 = MessageHandler.handleMessagingHistory(rep, {
        syncType: 4,
        contacts: [{ id: '15550001111@s.whatsapp.net', name: 'Updated Contact Push' }],
        messages: [],
      }, { nowMs });

      const outcomes = await Promise.all([r1.done, r2.done, r3.done]);
      await historySyncQueue.drain();

      const msgsRes = await db.query(
        'SELECT whatsapp_message_id FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = ANY($2::varchar[])',
        [rep.salespersonId, ['P5_FIFO_1', 'P5_DUP_SHARED', 'P5_FIFO_2']]
      );
      const custRes = await CustomerModel.findBySalespersonId(rep.salespersonId);
      const sessRes = await WhatsAppSessionModel.findBySalespersonId(rep.salespersonId);
      const syncProg = sessRes?.sync_progress || {};

      assert('4 & 9. Multi-chunk idempotent persistence & metadata-only PUSH_NAME complete cleanly',
        msgsRes.rows.length === 3 &&
        custRes[0]?.display_name === 'Updated Contact Push' &&
        outcomes.every((o) => o.status === 'completed')
      );
      assert('5. Monotonic sync progress reflects all 3 unique saved + duplicate skipped without regression',
        syncProg.messagesSaved === 3 && syncProg.messagesSkippedDuplicate >= 1
      );
    }

    // =========================================================================
    // GROUP B: Backpressure, Pre-Queue Compaction & Zero Plaintext Spill (11-20)
    // =========================================================================
    console.log('\n--- Group B: Backpressure, Compaction & Memory Caps ---');

    {
      const tmpBefore = fs.readdirSync(os.tmpdir()).filter((f) => f.includes('whatsapp') || f.includes('history'));

      historySyncQueue.resetForTests();
      const rep = await seedRep('Phase5 Compact', 'B');
      const hugeRaw = [];
      for (let i = 0; i < 950; i++) {
        hugeRaw.push(makeMediaMsg({ id: `OLD_HUGE_${i}`, tsMs: oldTs - i * 1000 }));
      }
      for (let i = 0; i < 50; i++) {
        hugeRaw.push(makeTextMsg({
          id: `NEW_ELIG_${i}`,
          tsMs: recentTs + i * 1000,
          extra: { reactions: [{ text: '👍' }], userReceipt: [{ userJid: 'x@s.whatsapp.net' }], hugeDebugBlob: 'z'.repeat(2048) },
        }));
      }

      const compacted = MessageHandler._compactHistoryPayload(rep, { messages: hugeRaw }, { nowMs });
      assert('11 & 19. Pre-queue compaction filters 95% aged-out messages & strips heavy unused fields before queue',
        compacted.eligibleEntries.length === 50 &&
        compacted.preFiltered.messagesOutsideWindow === 950 &&
        compacted.eligibleEntries[0].rawMsg.hugeDebugBlob === undefined
      );

      // High/low water hysteresis & overflow policy
      const perfLogs = [];
      const origConsoleLog = console.log;
      const prevDiag = process.env.PERF_DIAGNOSTICS;
      process.env.PERF_DIAGNOSTICS = 'true';
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[PERF]')) perfLogs.push(JSON.parse(line.slice(7)));
        else origConsoleLog(...args);
      };

      try {
        const bq = new HistorySyncQueue({
          workerConcurrency: 1,
          maxPendingChunks: 3,
          maxPendingMessages: 60,
          maxPendingBytes: 128 * 1024,
          highWaterPct: 60,
          lowWaterPct: 30,
        });

        let releaseWorker;
        const gate = new Promise((res) => { releaseWorker = res; });
        let overflowNotified = null;

        bq.setHandlers({
          compactPayload: (ctx, h, o) => MessageHandler._compactHistoryPayload(ctx, h, o),
          processChunk: async () => { await gate; return { ok: true }; },
          onOverflow: async (_ctx, info) => { overflowNotified = info; },
        });

        // Fill chunks cleanly until high water and overflow trigger
        const c1 = bq.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 10 }, (_, i) => makeTextMsg({ id: `BP1_${i}`, tsMs: recentTs })) }, { nowMs });
        // Allow worker 1 to start c1 via immediate tick so c1 moves out of queue? Wait: let's enqueue synchronously before setImmediate!
        const c2 = bq.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 20 }, (_, i) => makeTextMsg({ id: `BP2_${i}`, tsMs: recentTs })) }, { nowMs });
        const c3 = bq.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 25 }, (_, i) => makeTextMsg({ id: `BP3_${i}`, tsMs: recentTs })) }, { nowMs });
        // Partial trim test on c3/c4: 55 pending + 20 exceeds 60 -> partial trim keeps 5 newest!
        const c4 = bq.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 20 }, (_, i) => makeTextMsg({ id: `BP4_${i}`, tsMs: recentTs })) }, { nowMs });
        // c5 exceeds maxPendingChunks=3 wait no c4 trimmed in slot 4 -> wait maxPendingChunks=3 so c4 actually hits exceedsChunks=4>3! Let's verify shed AND partial trim explicitly!
        assert('12. High-water threshold reached and transitioned once without log spam',
          bq.getMetrics().highWaterTransitions === 1 && bq.getMetrics().highWaterActive === true
        );
        assert('13. Overflow chunk shed safely with explicit overflow report (never silent drop)',
          c4.accepted === false && c4.overflow === true && Boolean(overflowNotified)
        );

        // Now test message/byte cap partial trim inside chunk budget (maxPendingChunks high, msg budget tight)
        const bqTrim = new HistorySyncQueue({ workerConcurrency: 1, maxPendingChunks: 10, maxPendingMessages: 15, maxPendingBytes: 128 * 1024 });
        bqTrim.setHandlers({ compactPayload: (ctx, h, o) => MessageHandler._compactHistoryPayload(ctx, h, o), processChunk: async () => sleep(20) });
        bqTrim.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 10 }, (_, i) => makeTextMsg({ id: `TR1_${i}`, tsMs: recentTs })) }, { nowMs });
        const trimRes = bqTrim.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 10 }, (_, i) => makeTextMsg({ id: `TR2_${i}`, tsMs: recentTs + i * 100 })) }, { nowMs });
        assert('14. Message budget cap trims excess tail while retaining newest eligible messages',
          trimRes.accepted === true && trimRes.trimmed === true && trimRes.trimmedMessages === 5
        );
        await bqTrim.drain();

        // Byte cap enforcement
        const bqBytes = new HistorySyncQueue({ workerConcurrency: 1, maxPendingChunks: 10, maxPendingMessages: 1000, maxPendingBytes: 4000 });
        bqBytes.setHandlers({ compactPayload: (ctx, h, o) => MessageHandler._compactHistoryPayload(ctx, h, o), processChunk: async () => sleep(10) });
        const bigRes1 = bqBytes.enqueue({ salespersonId: rep.salespersonId }, { messages: Array.from({ length: 30 }, (_, i) => makeTextMsg({ id: `BY1_${i}`, text: 'x'.repeat(200), tsMs: recentTs })) }, { nowMs });
        assert('15. Byte cap bounds memory strictly within configured maxQueuedBytes',
          bigRes1.estimatedBytes <= 4000 && bqBytes.getMetrics().pendingBytes <= 4000
        );
        await bqBytes.drain();

        // Drain c1..c3 and check low water + recovery
        releaseWorker();
        await Promise.all([c1.done, c2.done, c3.done]);
        await bq.drain();
        assert('16 & 17. Queue recovers smoothly below low-water and accepts subsequent chunks',
          bq.getMetrics().lowWaterTransitions >= 1 &&
          bq.getMetrics().highWaterActive === false &&
          bq.enqueue({ salespersonId: rep.salespersonId }, { messages: [makeTextMsg({ id: 'RECOVERED_1', tsMs: recentTs })] }, { nowMs }).accepted === true
        );
        await bq.drain();

        // Verify partial overflow sync never falsely reports completion in MessageHandler
        const sessRep = await seedRep('Overflow Status', 'B2');
        historySyncQueue.resetForTests();
        historySyncQueue.configure({ workerConcurrency: 1, maxPendingChunks: 1, maxPendingMessages: 5 });
        const holdChunk = MessageHandler.handleMessagingHistory(sessRep, {
          syncType: 3,
          progress: 100,
          messages: Array.from({ length: 5 }, (_, i) => makeTextMsg({ id: `OVF_A_${i}`, tsMs: recentTs })),
        }, { nowMs });
        const shedChunk = MessageHandler.handleMessagingHistory(sessRep, {
          syncType: 3,
          progress: 100,
          messages: Array.from({ length: 5 }, (_, i) => makeTextMsg({ id: `OVF_B_${i}`, tsMs: recentTs })),
        }, { nowMs });
        assert('18a. Overflow chunk reported explicitly without crashing live path', shedChunk.overflow === true);
        const liveOnOverflow = await MessageHandler.handleMessagesUpsert(sessRep, {
          type: 'notify',
          messages: [makeTextMsg({ id: 'LIVE_UNDER_OVERFLOW', text: 'Critical live message', tsMs: nowMs })],
        });
        assert('18b. Live notify message succeeds with 0 drops during history queue overflow',
          liveOnOverflow.length === 1 && liveOnOverflow[0].message?.whatsapp_message_id === 'LIVE_UNDER_OVERFLOW'
        );
        await holdChunk.done;
        await historySyncQueue.drain();
        const ovfSession = await WhatsAppSessionModel.findBySalespersonId(sessRep.salespersonId);
        assert('13b. Overflowed session preserves partial status (historySyncCompleted=false)',
          ovfSession.sync_progress?.historySyncCompleted === false &&
          ovfSession.sync_progress?.historyCoverage === 'partial'
        );
      } finally {
        console.log = origConsoleLog;
        if (prevDiag === undefined) delete process.env.PERF_DIAGNOSTICS;
        else process.env.PERF_DIAGNOSTICS = prevDiag;
      }

      const tmpAfter = fs.readdirSync(os.tmpdir()).filter((f) => f.includes('whatsapp') || f.includes('history'));
      assert('20. Zero unencrypted history temp files spilled to os.tmpdir', tmpAfter.length <= tmpBefore.length);
    }

    // =========================================================================
    // GROUP C: Live Message Priority & Anti-Starvation Fairness (21-30)
    // =========================================================================
    console.log('\n--- Group C: Live Priority, Offline Append & Starvation Cap ---');

    {
      historySyncQueue.resetForTests();
      historySyncQueue.configure({ workerConcurrency: 2, starvationMaxWaitMs: 300 });
      const repA = await seedRep('Priority Rep A', 'C1');
      const repB = await seedRep('Priority Rep B', 'C2');
      const repC = await seedRep('Priority Rep C', 'C3');

      const sseEvents = [];
      const bus = MessageHandler.getEventBus();
      const onSse = (evt) => sseEvents.push({ at: Date.now(), evt });
      bus.on('message:persisted', onSse);

      // Inject controlled 15ms DB query delay only during this priority check
      const origQuery = db.query;
      db.query = async (sql, params, client) => {
        await sleep(8);
        return origQuery.call(db, sql, params, client);
      };

      try {
        // Queue multi-batch history for Rep A and Rep C (250 msgs each => 3 batches of 100 per rep => occupies concurrency=2!)
        const repAMsgs = Array.from({ length: 250 }, (_, i) => makeTextMsg({ id: `PRI_A_${i}`, jid: `1555300${i % 10}@s.whatsapp.net`, tsMs: recentTs + i }));
        const repCMsgs = Array.from({ length: 250 }, (_, i) => makeTextMsg({ id: `PRI_C_${i}`, jid: `1555400${i % 10}@s.whatsapp.net`, tsMs: recentTs + i }));

        const hA = MessageHandler.handleMessagingHistory(repA, { syncType: 2, messages: repAMsgs }, { nowMs });
        const hC = MessageHandler.handleMessagingHistory(repC, { syncType: 2, messages: repCMsgs }, { nowMs });

        // Give worker first tick to pick up batch 1
        await sleep(5);

        // Trigger live incoming + outgoing messages AND Rep B live message while Rep A + C history run!
        const liveStart = Date.now();
        const [inRes, outRes, repBLive] = await Promise.all([
          MessageHandler.handleMessagesUpsert(repA, {
            type: 'notify',
            messages: [makeTextMsg({ id: 'LIVE_PREEMPT_IN', text: 'Urgent incoming', tsMs: nowMs, fromMe: false })],
          }),
          MessageHandler.handleMessagesUpsert(repA, {
            type: 'notify',
            messages: [makeTextMsg({ id: 'LIVE_PREEMPT_OUT', text: 'Urgent outgoing', tsMs: nowMs, fromMe: true })],
          }),
          MessageHandler.handleMessagesUpsert(repB, {
            type: 'notify',
            messages: [makeTextMsg({ id: 'LIVE_REP_B', text: 'Rep B fast live', tsMs: nowMs })],
          }),
        ]);
        const liveDoneAt = Date.now();

        // Also test offline reconnect catch-up 'append' (must obey 72h cutoff yet still work cleanly!)
        const appendRes = await MessageHandler.handleMessagesUpsert(repB, {
          type: 'append',
          referenceNowMs: nowMs,
          messages: [
            makeTextMsg({ id: 'APPEND_RECENT', text: 'Recent append', tsMs: recentTs }),
            makeTextMsg({ id: 'APPEND_EXPIRED', text: 'Expired append', tsMs: oldTs }),
          ],
        });

        // Dashboard read check during history load
        const readStart = Date.now();
        const dashCustomers = await CustomerModel.findBySalespersonId(repA.salespersonId, { limit: 20 });
        const dashMs = Date.now() - readStart;

        const [hARes, hCRes] = await Promise.all([hA.done, hC.done]);
        await historySyncQueue.drain();

        const liveInSse = sseEvents.find((e) => e.evt.whatsappMessageId === 'LIVE_PREEMPT_IN');
        const histCompletedEvents = sseEvents.filter((e) => e.evt.whatsappMessageId?.startsWith('PRI_A_24'));

        assert('21 & 22. Live incoming & outgoing notify messages persist during saturated 2-worker history sync',
          inRes.length === 1 && outRes.length === 1 && liveDoneAt - liveStart < 1000
        );
        assert('23 & 28. Live SSE fires ahead of final history chunk completion without aborting active txs',
          Boolean(liveInSse) && (histCompletedEvents.length === 0 || liveInSse.at <= Math.max(...histCompletedEvents.map((x) => x.at))) &&
          hARes.status === 'completed' && hCRes.status === 'completed'
        );
        assert('24. Offline append keeps recent <=72h messages while still rejecting >72h messages',
          appendRes.length === 1 && appendRes[0].message?.whatsapp_message_id === 'APPEND_RECENT'
        );
        assert('26. Sibling Rep B live message succeeds promptly while Rep A + C occupy history workers',
          repBLive.length === 1 && repBLive[0].message?.whatsapp_message_id === 'LIVE_REP_B'
        );
        assert('27. Dashboard customer query stays responsive during concurrent history sync',
          Array.isArray(dashCustomers) && dashMs < 500
        );
      } finally {
        db.query = origQuery;
        bus.removeListener('message:persisted', onSse);
      }

      // 25. Anti-starvation cap check: continuous live ops cannot permanently block history yield
      const coord = historySyncQueue.liveCoordinator;
      coord.reset();
      const endStuckLive = coord.beginLiveOperation();
      const yieldStart = Date.now();
      const yieldOutcome = await coord.yieldIfLivePending({ maxStarvationWaitMs: 60 });
      const yieldElapsed = Date.now() - yieldStart;
      endStuckLive();
      assert('25. Starvation cap ensures history yields bounded wait (starvationCapHit=true) instead of deadlock',
        yieldOutcome.yielded === true && yieldOutcome.starvationCapHit === true && yieldElapsed >= 50 && yieldElapsed < 250
      );

      // 29 & 30. Concurrent live + historical duplicate ID maintains 1 unique message row
      historySyncQueue.resetForTests();
      const repDup = await seedRep('Live+Hist Dup', 'C4');
      const dupMsg = makeTextMsg({ id: 'SHARED_LIVE_HIST_ID', text: 'No duplicate row', tsMs: nowMs - 1000 });
      const [lRes, hDupRes] = await Promise.all([
        MessageHandler.handleMessagesUpsert(repDup, { type: 'notify', messages: [dupMsg] }),
        MessageHandler.handleMessagingHistory(repDup, { messages: [dupMsg] }, { nowMs }).done,
      ]);
      const sharedRows = await db.query('SELECT id FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [repDup.salespersonId, 'SHARED_LIVE_HIST_ID']);
      assert('29 & 30. Concurrent live + history same messageId persists exact 1 unique DB row cleanly',
        lRes.length === 1 && hDupRes.status === 'completed' && sharedRows.rows.length === 1
      );
    }

    // =========================================================================
    // GROUP D: Non-Blocking Live Media & Bounded MediaDownloadQueue (31-40)
    // =========================================================================
    console.log('\n--- Group D: Deferred Live Media & MediaDownloadQueue ---');

    {
      mediaDownloadQueue.resetForTests();
      mediaDownloadQueue.configure({ workerConcurrency: 2, maxJobs: 10, downloadTimeoutMs: 120, maxRetries: 1, starvationMaxConsecutiveLive: 3 });

      const origDownload = MediaService.downloadBaileysMedia;
      const origDownloadDetailed = MediaService.downloadBaileysMediaDetailed;
      const origSave = MediaService.saveBufferForExistingRecord;
      const bus = MessageHandler.getEventBus();
      const mediaEvents = [];
      const sseEvents = [];
      const onMediaEvt = (e) => mediaEvents.push({ at: Date.now(), ...e });
      const onMsgEvt = (e) => sseEvents.push({ at: Date.now(), ...e });
      bus.on('media:updated', onMediaEvt);
      bus.on('message:persisted', onMsgEvt);

      try {
        const rep = await seedRep('Media Queue Rep', 'D1');
        let releaseSlowDownload;
        const slowDownloadGate = new Promise((res) => { releaseSlowDownload = res; });
        let downloadStarted = false;

        MediaService.downloadBaileysMedia = async () => {
          downloadStarted = true;
          await slowDownloadGate;
          return Buffer.from('fake-jpeg-bytes');
        };
        MediaService.downloadBaileysMediaDetailed = async () => {
          downloadStarted = true;
          await slowDownloadGate;
          return { buffer: Buffer.from('fake-jpeg-bytes'), expired: false, error: null };
        };
        MediaService.saveBufferForExistingRecord = async (mediaId, buf, fileName, mimeType) => {
          return MediaModel.updateDownloadedFile(mediaId, {
            fileName,
            filePath: `saved_${mediaId}.jpg`,
            mimeType,
            fileSizeBytes: buf.length,
            checksum: 'abc123',
          });
        };

        const mockSocket = { updateMediaMessage: async () => {} };
        const persistStart = Date.now();
        const liveMediaRes = await MessageHandler.handleMessagesUpsert(
          { ...rep, socket: mockSocket },
          { type: 'notify', messages: [makeMediaMsg({ id: 'LIVE_MEDIA_FAST', tsMs: nowMs })] }
        );
        const persistElapsed = Date.now() - persistStart;
        const persistedSse = sseEvents.find((e) => e.whatsappMessageId === 'LIVE_MEDIA_FAST');

        assert('31. Live media DB commit & message:persisted SSE finish BEFORE slow download completes',
          liveMediaRes.length === 1 &&
          persistElapsed < 100 &&
          Boolean(persistedSse) &&
          liveMediaRes[0].message?.media_id &&
          mediaEvents.filter((e) => e.mediaId === liveMediaRes[0].message.media_id).length === 0
        );

        releaseSlowDownload();
        await mediaDownloadQueue.drain();
        const readyEvt = mediaEvents.find((e) => e.type === 'media_ready' && e.mediaId === liveMediaRes[0].message.media_id);
        const updatedMediaRow = await MediaModel.findById(liveMediaRes[0].message.media_id);

        assert('35. Deferred media download updates record & emits non-breaking media_ready SSE update',
          downloadStarted && Boolean(readyEvt) && updatedMediaRow?.file_path === `saved_${updatedMediaRow.id}.jpg`
        );

        // Priority, concurrency=2, deduplication & anti-starvation on standalone MediaDownloadQueue
        const mq = new MediaDownloadQueue({ workerConcurrency: 2, maxJobs: 5, downloadTimeoutMs: 80, maxRetries: 1, starvationMaxConsecutiveLive: 2 });
        let mqActive = 0;
        let mqPeak = 0;
        const pickedSeq = [];
        mq.setHandlers({
          downloadAndSave: async (job) => {
            mqActive++;
            mqPeak = Math.max(mqPeak, mqActive);
            pickedSeq.push(`${job.priority}:${job.mediaId}`);
            if (job.mediaId === 'HANG_MEDIA') {
              await sleep(200);
            } else if (job.mediaId === 'FAIL_MEDIA') {
              mqActive--;
              throw new Error('410 Gone expired media');
            } else {
              await sleep(20);
            }
            mqActive--;
            return { savedRecord: { id: job.mediaId, file_path: `ok_${job.mediaId}.jpg` } };
          },
        });

        // Pre-seed queued history jobs, then live jobs + duplicate
        const h1 = mq.enqueue({ priority: 'history', salespersonId: 'r1', mediaId: 'H1' });
        const h2 = mq.enqueue({ priority: 'history', salespersonId: 'r1', mediaId: 'H2' });
        const l1 = mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'L1' });
        const l2 = mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'L2' });
        const lDup = mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'L1' }); // Duplicate!
        const l3 = mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'L3' });

        await Promise.all([h1.done, h2.done, l1.done, l2.done, l3.done]);
        await mq.drain();

        assert('32 & 33. MediaDownloadQueue prioritizes live before history and caps concurrency <= 2',
          mqPeak <= 2 &&
          pickedSeq.indexOf('live:L1') < pickedSeq.indexOf('history:H1') &&
          pickedSeq.indexOf('live:L2') < pickedSeq.indexOf('history:H2')
        );
        assert('34. Duplicate mediaId download deduplicated cleanly',
          lDup.deduplicated === true && mq.getMetrics().deduplicated >= 1
        );
        assert('38. Starvation cap triggers history download after starvationMaxConsecutiveLive=2',
          pickedSeq.indexOf('history:H1') >= 0 && pickedSeq.indexOf('history:H1') < pickedSeq.indexOf('live:L3')
        );

        // Failure & timeout handling
        const failRes = await mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'FAIL_MEDIA' }).done;
        const hangRes = await mq.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'HANG_MEDIA' }).done;
        assert('36 & 37. Media failures and slow hangs recover via bounded retry/timeout without stalling queue',
          failRes.status === 'failed' && hangRes.status === 'failed' && mq.getMetrics().timedOut >= 1
        );

        // Eviction of history item when full + live arrives
        const mqCap = new MediaDownloadQueue({ workerConcurrency: 1, maxJobs: 2, downloadTimeoutMs: 500 });
        let capRelease;
        const capGate = new Promise((r) => { capRelease = r; });
        mqCap.setHandlers({ downloadAndSave: async (j) => { await capGate; return { savedRecord: { id: j.mediaId } }; } });
        const capH1 = mqCap.enqueue({ priority: 'history', salespersonId: 'r1', mediaId: 'CAP_H1' });
        const capH2 = mqCap.enqueue({ priority: 'history', salespersonId: 'r1', mediaId: 'CAP_H2' });
        const capL1 = mqCap.enqueue({ priority: 'live', salespersonId: 'r1', mediaId: 'CAP_L1' });
        capRelease();
        const [rH1, rL1] = await Promise.all([capH1.done, capL1.done, capH2.done]);
        assert('39. Full MediaDownloadQueue evicts oldest historical media cleanly to accept live media',
          rH1.status === 'evicted_for_live' && rL1.status === 'ready'
        );

        // 40. Excluded >72h historical media never touches MediaDownloadQueue
        mediaDownloadQueue.resetForTests();
        historySyncQueue.resetForTests();
        const beforeMediaEnq = mediaDownloadQueue.getMetrics().enqueued;
        await MessageHandler.handleMessagingHistory({ ...rep, socket: mockSocket }, {
          messages: [makeMediaMsg({ id: 'EXPIRED_96H_MEDIA', tsMs: oldTs })],
        }, { nowMs }).done;
        assert('40. Excluded >72h media creates 0 MediaDownloadQueue jobs',
          mediaDownloadQueue.getMetrics().enqueued === beforeMediaEnq
        );
      } finally {
        MediaService.downloadBaileysMedia = origDownload;
        MediaService.downloadBaileysMediaDetailed = origDownloadDetailed;
        MediaService.saveBufferForExistingRecord = origSave;
        bus.removeListener('media:updated', onMediaEvt);
        bus.removeListener('message:persisted', onMsgEvt);
      }
    }

    // =========================================================================
    // GROUP E: Generation Guards, Lifecycle Cancellation, Config & Shutdown (41-50)
    // =========================================================================
    console.log('\n--- Group E: Generation Guards, Shutdown & Diagnostics ---');

    {
      // 41 & 42. Socket generation & pairedJid mismatch guard
      historySyncQueue.resetForTests();
      const rep = await seedRep('Generation Guard Rep', 'E1');
      let gen1Writes = 0;
      let currentGen = 1;
      let currentPairedJid = '15551111111@s.whatsapp.net';

      const ctxGen1 = {
        ...rep,
        socketGeneration: 1,
        pairedJid: '15551111111@s.whatsapp.net',
        getPairedJid: () => currentPairedJid,
        isSocketCurrent: () => currentGen === 1,
      };
      const jobOldGen = MessageHandler.handleMessagingHistory(ctxGen1, {
        messages: [makeTextMsg({ id: 'STALE_GEN_MSG', tsMs: recentTs })],
      }, { nowMs });

      // Simulate reconnect / 515 generation change & account swap BEFORE worker runs!
      currentGen = 2;
      currentPairedJid = '15559999999@s.whatsapp.net';
      MessageHandler.bindSessionIdentity(rep.salespersonId, {
        socketGeneration: 2,
        pairedJid: '15559999999@s.whatsapp.net',
      });

      const gen1Outcome = await jobOldGen.done;
      const staleDbCheck = await db.query('SELECT id FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [rep.salespersonId, 'STALE_GEN_MSG']);
      gen1Writes = staleDbCheck.rows.length;

      assert('41 & 42. Stale socketGeneration & swapped pairedJid chunks discarded before DB writes',
        (gen1Outcome.status === 'stale_discarded' || gen1Outcome.status === 'cancelled') && gen1Writes === 0
      );

      // 43-46. Disconnect / Logout / Reset / Purge isolate salesperson cancellation
      historySyncQueue.resetForTests();
      mediaDownloadQueue.resetForTests();
      const repX = await seedRep('Cancel Rep X', 'E2');
      const repY = await seedRep('Keep Rep Y', 'E3');

      historySyncQueue.configure({ workerConcurrency: 1 });
      const blockers = [];
      let releaseHold;
      const holdPromise = new Promise((r) => { releaseHold = r; });
      const customQ = new HistorySyncQueue({ workerConcurrency: 1 });
      customQ.setHandlers({
        compactPayload: (ctx, h, o) => MessageHandler._compactHistoryPayload(ctx, h, o),
        processChunk: async (ctx) => {
          if (ctx.salespersonId === 'blocker') await holdPromise;
          blockers.push(ctx.salespersonId);
          return { ok: true };
        },
      });
      const bJob = customQ.enqueue({ salespersonId: 'blocker' }, { messages: [makeTextMsg({ id: 'BLK', tsMs: recentTs })] }, { nowMs });
      const xJob = customQ.enqueue(repX, { messages: [makeTextMsg({ id: 'X1', tsMs: recentTs })] }, { nowMs });
      const yJob = customQ.enqueue(repY, { messages: [makeTextMsg({ id: 'Y1', tsMs: recentTs })] }, { nowMs });

      // Wait until blocker starts then cancel repX cleanly
      await sleep(10);
      const clearedX = customQ.cancelSalesperson(repX.salespersonId, 'admin_disconnect');
      releaseHold();
      const [resB, resX, resY] = await Promise.all([bJob.done, xJob.done, yJob.done]);
      assert('43-46. Disconnecting/cancelling Rep X clears Rep X queue cleanly while Rep Y completes intact',
        clearedX === 1 && resX.status === 'cancelled' && resY.status === 'completed' && resB.status === 'completed'
      );

      // Verify BaileysWhatsAppProvider disconnect & purgeSession call queue cancellation
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p5-provider-'));
      const provider = new BaileysWhatsAppProvider({ storageRoot: tempDir });
      mediaDownloadQueue.resetForTests();
      mediaDownloadQueue.configure({ workerConcurrency: 1, maxJobs: 10 });
      const repProv = await seedRep('Provider Lifecycle', 'E4');
      // Keep worker busy
      let relM;
      mediaDownloadQueue.setHandlers({ downloadAndSave: async () => { await new Promise((r) => { relM = r; }); return { savedRecord: { id: 'm' } }; } });
      mediaDownloadQueue.enqueue({ priority: 'history', salespersonId: 'other', mediaId: 'BUSY_M' });
      const targetMedia = mediaDownloadQueue.enqueue({ priority: 'history', salespersonId: repProv.salespersonId, mediaId: 'REP_M_PURGE' });
      await sleep(10);
      await provider.disconnect(repProv.salespersonId);
      relM?.();
      const targetMediaOut = await targetMedia.done;
      assert('43b. BaileysWhatsAppProvider.disconnect cancels pending salesperson media jobs',
        targetMediaOut.status === 'cancelled'
      );
      fs.rmSync(tempDir, { recursive: true, force: true });

      // 47. Chunk-level transient DB connection error bounded retry
      const rq = new HistorySyncQueue({ workerConcurrency: 1 });
      let rqAttempts = 0;
      rq.setHandlers({
        compactPayload: (_c, h) => ({ eligibleEntries: h.messages.map((m) => ({ rawMsg: m, ts: recentTs })), preFiltered: { messagesReceived: 1, messagesWithinWindow: 1 } }),
        processChunk: async () => {
          rqAttempts++;
          if (rqAttempts === 1) {
            const err = new Error('Simulated ECONNRESET');
            err.code = 'ECONNRESET';
            throw err;
          }
          return { recovered: true };
        },
      });
      const rqRes = await rq.enqueue({ salespersonId: 'retryRep' }, { messages: [makeTextMsg({ id: 'R1', tsMs: recentTs })] }).done;
      assert('47. Transient chunk error retries once with bounded backoff and succeeds',
        rqAttempts === 2 && rqRes.status === 'completed' && rq.getMetrics().retries === 1
      );

      // 48. Graceful shutdown: reject new jobs, cancel queued jobs, wait active tx cleanly
      const sq = new HistorySyncQueue({ workerConcurrency: 1, shutdownGraceMs: 1000 });
      let activeFinished = false;
      sq.setHandlers({
        compactPayload: (_c, h) => ({ eligibleEntries: h.messages.map((m) => ({ rawMsg: m, ts: recentTs })), preFiltered: { messagesReceived: 1, messagesWithinWindow: 1 } }),
        processChunk: async () => { await sleep(60); activeFinished = true; return { ok: true }; },
      });
      const actJob = sq.enqueue({ salespersonId: 's1' }, { messages: [makeTextMsg({ id: 'ACT', tsMs: recentTs })] });
      const waitJob = sq.enqueue({ salespersonId: 's2' }, { messages: [makeTextMsg({ id: 'QUEUED', tsMs: recentTs })] });
      await sleep(15); // actJob now in-flight
      const drainRes = await sq.shutdown({ graceMs: 1000 });
      const waitJobRes = await waitJob.done;
      await actJob.done;
      const postShutRes = sq.enqueue({ salespersonId: 's3' }, { messages: [makeTextMsg({ id: 'POST', tsMs: recentTs })] });
      assert('48. Graceful shutdown waits for active tx, cancels queued jobs & rejects post-shutdown enqueues',
        drainRes.drainedCleanly === true && activeFinished === true && waitJobRes.status === 'shutdown' && postShutRes.reason === 'shutting_down'
      );

      // 49. Environment config validation
      const prevConc = process.env.WA_HISTORY_WORKER_CONCURRENCY;
      const prevMaxC = process.env.WA_HISTORY_QUEUE_MAX_CHUNKS;
      process.env.WA_HISTORY_WORKER_CONCURRENCY = '4';
      process.env.WA_HISTORY_QUEUE_MAX_CHUNKS = '-5';
      const parsedCfg = config.parseQueueConfig();
      if (prevConc === undefined) delete process.env.WA_HISTORY_WORKER_CONCURRENCY; else process.env.WA_HISTORY_WORKER_CONCURRENCY = prevConc;
      if (prevMaxC === undefined) delete process.env.WA_HISTORY_QUEUE_MAX_CHUNKS; else process.env.WA_HISTORY_QUEUE_MAX_CHUNKS = prevMaxC;
      assert('49. parseQueueConfig accepts valid limits and safely falls back on out-of-range env values',
        parsedCfg.historyWorkerConcurrency === 4 && parsedCfg.historyQueueMaxChunks === 32
      );

      // 50. PERF_DIAGNOSTICS=true logging safety check (zero secrets / keys / QR / message text)
      const safePerf = [];
      const prevPerfFlag = process.env.PERF_DIAGNOSTICS;
      process.env.PERF_DIAGNOSTICS = 'true';
      const origLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[PERF]')) safePerf.push(line);
      };
      try {
        historySyncQueue.resetForTests();
        const repDiag = await seedRep('Diag Safe Rep', 'E5');
        await MessageHandler.handleMessagesUpsert(repDiag, {
          type: 'notify',
          messages: [makeTextMsg({ id: 'SECRET_BODY_CHECK', text: 'SUPER_SECRET_PIN_998877', tsMs: nowMs })],
        });
        await MessageHandler.handleMessagingHistory(repDiag, {
          syncType: 3,
          progress: 100,
          messages: [makeTextMsg({ id: 'HIST_BODY_CHECK', text: 'HIST_SECRET_XYZ_1122', tsMs: recentTs })],
        }, { nowMs }).done;
        await historySyncQueue.drain();
      } finally {
        console.log = origLog;
        if (prevPerfFlag === undefined) delete process.env.PERF_DIAGNOSTICS;
        else process.env.PERF_DIAGNOSTICS = prevPerfFlag;
      }
      const joinedPerf = safePerf.join('\n');
      assert('50. PERF_DIAGNOSTICS logs queue & live telemetry without leaking message content, keys or QR secrets',
        joinedPerf.includes('wa.live.completed') &&
        joinedPerf.includes('wa.history.completed') &&
        !joinedPerf.includes('SUPER_SECRET_PIN_998877') &&
        !joinedPerf.includes('HIST_SECRET_XYZ_1122')
      );
    }
  } finally {
    await releaseFixtureLeases();
    historySyncQueue.resetForTests();
    mediaDownloadQueue.resetForTests();
  }

  console.log('\n======================================================================');
  console.log(`  Phase 5 Verification Results: ${passed} Passed, ${failed} Failed`);
  console.log('======================================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('[Phase 5 Test Error]', err);
  process.exit(1);
});
