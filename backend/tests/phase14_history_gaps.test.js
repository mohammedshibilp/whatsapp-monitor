/**
 * Phase 14 C3: explicit history gap tracking and bounded recovery of rejected history chunks.
 * DB-free: the durable stage call and the DB status are stubbed. Run: node tests/phase14_history_gaps.test.js
 */
process.env.WA_HISTORY_GAP_RETRY_BASE_MS = '20';
const assert = require('assert');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SP = '66666666-6666-4666-8666-666666666666';
const JID = '15550003333@s.whatsapp.net';
const nowSec = () => Math.floor(Date.now() / 1000);
const history = (tag) => ({
  syncType: undefined,
  chats: [],
  contacts: [],
  messages: [{ key: { id: `GAP-${tag}`, remoteJid: JID, fromMe: false }, message: { conversation: `t ${tag}` }, messageTimestamp: nowSec(), pushName: 'Gap' }],
});

db.getStatus = () => ({ connected: true });
WhatsAppSessionModel.updateSyncStatus = async () => {};
WhatsAppSessionModel.findBySalespersonId = async () => null;

// Progress events are the observable surface for gap state.
const progress = [];
MessageHandler.getEventBus().on('sync:progress', (evt) => {
  if (evt?.salespersonId === SP) progress.push(evt);
});

let stageMode = [];   // queue of 'reject' | 'accept' results, consumed per call; defaults to reject when empty
let stageCalls = 0;
durableSyncCoordinator.stageHistoryChunk = async () => {
  stageCalls++;
  const next = stageMode.length ? stageMode.shift() : 'reject';
  if (next === 'accept') return { accepted: true, durable: true, jobId: `job-${stageCalls}` };
  return { accepted: false, durable: false, reason: 'durable_capacity_exceeded', overflow: true };
};

const makeCtx = (overrides = {}) => ({
  salespersonId: SP,
  salespersonName: 'Gap Test',
  salespersonPhone: '+15550000000',
  isSocketCurrent: () => true,
  ...overrides,
});

(async () => {
  await check('rejected chunk is recorded as an explicit gap and never reported complete', async () => {
    stageMode = ['reject', 'reject', 'reject', 'reject', 'reject', 'reject'];
    progress.length = 0;
    const res = await MessageHandler.acceptDurableHistoryChunk(makeCtx(), history('A'));
    assert.strictEqual(res.accepted, false);
    const last = progress[progress.length - 1];
    assert.ok(last, 'gap emits a sync:progress event');
    assert.strictEqual(last.historySyncCompleted, false);
    assert.strictEqual(last.historyCoverage, 'partial');
    assert.strictEqual(last.progress.historyGaps.unrecoveredChunks >= 1, true, 'unrecovered gap count is explicit');
    assert.strictEqual(last.progress.historyGaps.lastReason, 'durable_capacity_exceeded');
    assert.strictEqual(last.progress.historyGaps.backlogVerified, null, 'backlog is not checked at rejection time');
  });

  // Let the retries from the first test exhaust before the next scenario starts.
  await sleep(1000); // let every pending retry from the previous scenario drain

  await check('rejected chunk is retried and the gap clears when staging succeeds', async () => {
    stageMode = ['reject', 'accept'];
    progress.length = 0;
    const before = stageCalls;
    await MessageHandler.acceptDurableHistoryChunk(makeCtx(), history('B'));
    await sleep(200);
    assert.strictEqual(stageCalls - before, 2, 'one initial stage and one successful retry');
    // A second rejected chunk shows the earlier gap was recovered, not still outstanding.
    stageMode = ['reject'];
    progress.length = 0;
    await MessageHandler.acceptDurableHistoryChunk(makeCtx(), history('C'));
    const evt = progress[progress.length - 1];
    assert.strictEqual(evt.progress.historyGaps.recoveredChunks, 1, 'retry recovered the earlier chunk');
    // Chunk A exhausted its retries in the first scenario, so it stays an explicit gap. Chunk C is the second.
    assert.strictEqual(evt.progress.historyGaps.unrecoveredChunks, 2, 'exhausted chunk A and new chunk C remain gaps');
  });

  await sleep(1000); // let every pending retry from the previous scenario drain

  await check('retry stops after the bounded attempt limit', async () => {
    stageMode = [];
    const before = stageCalls;
    await MessageHandler.acceptDurableHistoryChunk(makeCtx(), history('D'));
    await sleep(800);
    assert.strictEqual(stageCalls - before, 6, 'initial attempt plus five retries, then no more');
  });

  await sleep(1000); // let every pending retry from the previous scenario drain

  await check('retry is abandoned when the originating socket is stale', async () => {
    stageMode = [];
    let current = true;
    const before = stageCalls;
    await MessageHandler.acceptDurableHistoryChunk(makeCtx({ isSocketCurrent: () => current }), history('E'));
    current = false;
    await sleep(300);
    assert.strictEqual(stageCalls - before, 1, 'no stage call after the socket became stale');
  });

  await sleep(1000); // let every pending retry from the previous scenario drain
  await check('status polling performs no writes when the stored status differs', async () => {
    const ConnectionManager = require('../src/services/whatsapp/ConnectionManager');
    const SalespersonModel = require('../src/models/salespersonModel');
    const realProvider = ConnectionManager.provider;
    const writes = [];
    const realUpdateStatus = WhatsAppSessionModel.updateStatus;
    const realSpUpdate = SalespersonModel.update;
    const realFind = WhatsAppSessionModel.findBySalespersonId;
    try {
      ConnectionManager.provider = {
        hasManagedPersistence: true,
        getConnectionStatus: async () => ({ status: 'Connected', syncStatus: 'Synchronization completed' }),
        isDbSyncPending: () => false,
        supportsQRRefresh: () => false,
      };
      WhatsAppSessionModel.findBySalespersonId = async () => ({ status: 'Disconnected', sync_status: 'Synchronization completed', sync_progress: null });
      WhatsAppSessionModel.updateStatus = async () => { writes.push('session'); };
      SalespersonModel.update = async () => { writes.push('salesperson'); };
      const out = await ConnectionManager.getStatus(SP);
      assert.strictEqual(out.status, 'Connected', 'live status is still returned');
      assert.deepStrictEqual(writes, [], 'GET path does not write session or salesperson rows');
    } finally {
      ConnectionManager.provider = realProvider;
      WhatsAppSessionModel.updateStatus = realUpdateStatus;
      SalespersonModel.update = realSpUpdate;
      WhatsAppSessionModel.findBySalespersonId = realFind;
    }
  });


  await check('unresolved history gap cannot become Synchronization completed after restart', async () => {
    // Process 1: a chunk is rejected and never recovered. The DB row is the only record that survives a restart.
    const HistorySyncJobModel = require('../src/models/historySyncJobModel');
    const realStats = HistorySyncJobModel.getQueueAndMediaStats;
    const realUpdateSync = WhatsAppSessionModel.updateSyncStatus;
    const dbRow = { sync_status: null, sync_progress: null };
    WhatsAppSessionModel.updateSyncStatus = async (id, status, progress) => {
      dbRow.sync_status = status;
      dbRow.sync_progress = progress;
    };
    HistorySyncJobModel.getQueueAndMediaStats = async () => ({
      queue: { pendingJobs: 0, processingJobs: 0, retryWaitJobs: 0, failedJobs: 0, quarantinedJobs: 0, stagedMessages: 0 },
      media: { pendingMedia: 0 },
    });
    const realFindRow = WhatsAppSessionModel.findBySalespersonId;
    // The session row is the only state the restarted process can read: it mirrors what sync_status/sync_progress hold.
    WhatsAppSessionModel.findBySalespersonId = async () => ({ sync_status: dbRow.sync_status, sync_progress: dbRow.sync_progress });
    const realGetSel = WhatsAppSessionModel.getInitialCustomerSelection;
    // A closed selection keeps customer limiting out of the way; this test only exercises gap state.
    WhatsAppSessionModel.getInitialCustomerSelection = async () => ({ status: 'skipped_existing_customers' });
    const MessageHandlerPath = require.resolve('../src/services/whatsapp/MessageHandler');
    try {
      stageMode = ['reject', 'reject', 'reject', 'reject', 'reject', 'reject'];
      await MessageHandler.acceptDurableHistoryChunk(makeCtx(), history('RESTART-1'));
      await sleep(1000); // retries exhaust; the gap stays unrecovered
      assert.strictEqual(dbRow.sync_status, 'Synchronization partially completed', 'gap is persisted as partial before restart');

      // Simulate a process restart: drop the in-memory MessageHandler (and its session cache) and load it fresh.
      delete require.cache[MessageHandlerPath];
      const Restarted = require('../src/services/whatsapp/MessageHandler');
      assert.notStrictEqual(Restarted, MessageHandler, 'fresh module instance has empty in-memory gap state');

      // Process 2: Baileys reports RECENT complete after restart, with an empty durable queue and no new messages.
      const RECENT = require('@whiskeysockets/baileys').proto.HistorySync.HistorySyncType.RECENT;
      const ctx = makeCtx();
      const payload = { ...history('RESTART-2'), messages: [], syncType: RECENT, progress: 100 };
      const compacted = Restarted._compactHistoryPayload(ctx, payload, {});
      const out = await Restarted._executeCompactedHistorySync(ctx, compacted, {});
      assert.notStrictEqual(out?.status, 'Synchronization completed', 'completion result is not reported');
      assert.notStrictEqual(dbRow.sync_status, 'Synchronization completed', 'persisted status is not completed while the gap is unresolved');
      assert.strictEqual(out?.historySyncCompleted, false, 'historySyncCompleted stays false');
    } finally {
      HistorySyncJobModel.getQueueAndMediaStats = realStats;
      WhatsAppSessionModel.updateSyncStatus = realUpdateSync;
      WhatsAppSessionModel.getInitialCustomerSelection = realGetSel;
      WhatsAppSessionModel.findBySalespersonId = realFindRow;
      stageMode = [];
    }
  });

  console.log(`\n  Phase 14 history gap results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
