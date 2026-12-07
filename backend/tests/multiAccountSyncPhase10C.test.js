/**
 * Phase 10C targeted tests (DB-free): per-account queue capacity, live yielding, initial-sync
 * completion, history wait timeout, late history under the 3-customer cap, and visible retry exhaustion.
 * All PostgreSQL access is stubbed; nothing connects to any database.
 */
const crypto = require('crypto');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const SalespersonModel = require('../src/models/salespersonModel');
const CustomerModel = require('../src/models/customerModel');
const HistorySyncJobModel = require('../src/models/historySyncJobModel');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const { DurableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');
const { historySyncQueue } = require('../src/services/whatsapp/HistorySyncQueue');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { proto } = require('@whiskeysockets/baileys');
const RECENT = proto.HistorySync.HistorySyncType.RECENT;

let passed = 0;
let failed = 0;
function assert(name, condition, details = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name} ${details}`);
    failed++;
  }
}

const REP_A = '11111111-1111-4111-8111-111111111111';
const REP_B = '22222222-2222-4222-8222-222222222222';

// ---- DB stubs ----------------------------------------------------------------------------------
const accountJobs = new Map(); // salespersonId -> count of active jobs
const updates = []; // recorded sync status writes
const emitted = []; // recorded sync:progress events
let sessionSelection = null;
let jobRowFor = null;

function stubDb() {
  db.query = async (text, params = []) => {
    const s = String(text);
    if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (s.includes('AS account_jobs')) {
      return { rows: [{ account_jobs: accountJobs.get(params[0]) || 0, account_bytes: 0 }] };
    }
    if (s.includes('AS active_jobs')) return { rows: [{ active_jobs: 0, active_bytes: 0 }] };
    if (s.includes('AND chunk_dedup_key')) return { rows: [] };
    if (s.startsWith('\n      INSERT') || /INSERT INTO history_sync_jobs/.test(s)) {
      accountJobs.set(params[0], (accountJobs.get(params[0]) || 0) + 1);
      return { rows: [{ id: crypto.randomUUID(), salesperson_id: params[0], status: 'pending' }] };
    }
    return { rows: [], rowCount: 0 };
  };
  db.withTransaction = async (cb) => ({ result: await cb({ query: db.query }), meta: {} });
  db.getStatus = () => ({ connected: true });
  WhatsAppSessionModel.updateSyncStatus = async (id, status, progress) => {
    updates.push({ id, status, progress });
  };
  WhatsAppSessionModel.getInitialCustomerSelection = async () => sessionSelection;
  WhatsAppSessionModel.setInitialCustomerSelection = async (id, sel) => {
    sessionSelection = sel;
  };
  WhatsAppSessionModel.replaceInitialCustomerSelection = async (id, expected, next) => {
    sessionSelection = next;
    return next;
  };
  WhatsAppSessionModel.claimInitialCustomerSelection = async (id, sel) => {
    if (!sessionSelection) sessionSelection = sel;
    return sessionSelection;
  };
  WhatsAppSessionModel.findBySalespersonId = async (id) => jobRowFor || { salesperson_id: id, account_epoch: 1, paired_jid: null };
  SalespersonModel.findById = async (id) => ({ id, name: 'Rep', phone_number: '+10000000000' });
  CustomerModel.hasIndividualCustomers = async () => false;
  HistorySyncJobModel.decryptPayload = () => ({ eligibleEntries: [] });
  HistorySyncJobModel.renewLease = async () => ({});
  HistorySyncJobModel.assertActiveLeaseFence = async () => ({});
  HistorySyncJobModel.markCompleted = async () => ({});
  HistorySyncJobModel.markRetryOrFailed = async () => ({ status: 'retry_wait' });
  MessageHandler.getEventBus().on('sync:progress', (evt) => emitted.push(evt));
}

function sessionFor(id, overrides = {}) {
  return {
    salespersonId: id,
    salespersonName: 'Rep',
    salespersonPhone: '+10000000000',
    socket: { id: `sock-${id.slice(0, 4)}` },
    socketGeneration: 1,
    accountEpoch: 1,
    pairedJid: `${id.slice(0, 4)}@s.whatsapp.net`,
    cancelled: false,
    authState: { state: { creds: {} } },
    ...overrides,
  };
}

async function run() {
  stubDb();
  try {
    // ---- 1. Per-account capacity: A's backlog cannot consume B's capacity ----------------------
    const payload = { syncType: RECENT, progress: 50, eligibleEntries: [], contacts: [], chats: [] };
    const limits = { perAccountMaxJobs: 2 };
    const a1 = await HistorySyncJobModel.stageJob({ salespersonId: REP_A, accountEpoch: 1, compactedPayload: { ...payload, chunkOrder: 1 }, limitsOverride: limits });
    const a2 = await HistorySyncJobModel.stageJob({ salespersonId: REP_A, accountEpoch: 1, compactedPayload: { ...payload, chunkOrder: 2 }, limitsOverride: limits });
    const a3 = await HistorySyncJobModel.stageJob({ salespersonId: REP_A, accountEpoch: 1, compactedPayload: { ...payload, chunkOrder: 3 }, limitsOverride: limits });
    const b1 = await HistorySyncJobModel.stageJob({ salespersonId: REP_B, accountEpoch: 1, compactedPayload: { ...payload, chunkOrder: 1 }, limitsOverride: limits });
    assert('T1 account A accepts chunks up to its own cap', a1.accepted && a2.accepted);
    assert('T1 account A is rejected explicitly at its cap', !a3.accepted && a3.reason === 'account_capacity_exceeded', JSON.stringify(a3.reason));
    assert('T1 account B is still accepted while A is saturated', b1.accepted === true);

    // ---- 2. Live ingestion is not blocked by a history backlog -----------------------------------
    const coordinator = new DurableSyncCoordinator();
    let yieldOpts = null;
    coordinator.setHandlers({
      resolveSessionContext: () => null,
      executeChunk: async (ctx, compacted, opts) => {
        yieldOpts = opts;
        return { messagesSaved: 0 };
      },
    });
    jobRowFor = { salesperson_id: REP_A, account_epoch: 1, paired_jid: null };
    await coordinator._executeClaimedJob({ id: crypto.randomUUID(), salesperson_id: REP_A, account_epoch: 1, paired_jid: null, attempt_count: 1, encrypted_payload: 'x' }, 60000);
    assert('T2 durable batches receive a live-yield hook', typeof yieldOpts?.yieldBetweenBatches === 'function');
    const endLive = historySyncQueue.liveCoordinator.beginLiveOperation();
    let yielded = false;
    const yieldPromise = yieldOpts.yieldBetweenBatches().then(() => {
      yielded = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    const yieldedWhileLive = yielded;
    endLive();
    await yieldPromise;
    assert('T2 history batches yield while live messages are in flight', yieldedWhileLive === false && yielded === true);

    // ---- 3. Retry exhaustion becomes visible (never a success state) -----------------------------
    updates.length = 0;
    emitted.length = 0;
    HistorySyncJobModel.markRetryOrFailed = async () => ({ status: 'failed' });
    const failingCoordinator = new DurableSyncCoordinator();
    failingCoordinator.setHandlers({
      resolveSessionContext: () => null,
      executeChunk: async () => {
        throw new Error('simulated chunk failure');
      },
    });
    jobRowFor = { salesperson_id: REP_B, account_epoch: 1, paired_jid: null };
    await failingCoordinator._executeClaimedJob({ id: crypto.randomUUID(), salesperson_id: REP_B, account_epoch: 1, paired_jid: null, attempt_count: 5, encrypted_payload: 'x' }, 60000);
    assert('T3 exhausted retries write "Synchronization failed"', updates.some((u) => u.id === REP_B && u.status === 'Synchronization failed' && u.progress.historySyncCompleted === false));
    assert('T3 exhausted retries are emitted over SSE event bus', emitted.some((e) => e.salespersonId === REP_B && e.status === 'Synchronization failed'));
    HistorySyncJobModel.markRetryOrFailed = async () => ({ status: 'retry_wait' });

    // ---- 4. Empty history completes only on an explicit completion signal ------------------------
    sessionSelection = { status: 'pending', limit: 3, selectedJids: [], decidedAt: new Date().toISOString() };
    const ctxEmpty = { salespersonId: REP_A, salespersonName: 'Rep A', socket: null, historySyncMode: 'recent' };
    updates.length = 0;
    await MessageHandler.processBackgroundHistorySync(ctxEmpty, { syncType: RECENT, progress: 100, messages: [], contacts: [], chats: [] }, { nowMs: Date.now() });
    assert('T4 explicit empty completion releases the import selection', sessionSelection?.status === 'completed', JSON.stringify(sessionSelection));
    assert('T4 explicit empty completion is reported as completed, not partial', updates.some((u) => u.id === REP_A && u.status === 'Synchronization completed'), JSON.stringify(updates.map((u) => u.status)));

    // ---- 5. Missing history: bounded timeout reports the real state ------------------------------
    sessionSelection = { status: 'pending', limit: 3, selectedJids: [], decidedAt: new Date().toISOString() };
    const provider = new BaileysWhatsAppProvider({ historyWaitTimeoutMs: 20 });
    const sessB = sessionFor(REP_B);
    provider.activeSessions.set(REP_B, sessB);
    updates.length = 0;
    provider._armHistoryTimeout(sessB);
    await new Promise((r) => setTimeout(r, 60));
    assert('T5 missing history reports "No history received (timed out)"', updates.some((u) => u.id === REP_B && u.status === 'No history received (timed out)' && u.progress.historyCoverage === 'unknown'));
    assert('T5 timeout releases the contact-import lock (selection timed_out)', sessionSelection?.status === 'timed_out', JSON.stringify(sessionSelection));
    assert('T5 timeout does not mark the sync completed', !updates.some((u) => u.status === 'Synchronization completed' && u.id === REP_B));

    // T5b: history that arrived before the timeout suppresses the timeout status
    updates.length = 0;
    const sessA = sessionFor(REP_A, { historyReceivedAt: Date.now() });
    provider.activeSessions.set(REP_A, sessA);
    await provider._onHistoryWaitTimeout(sessA);
    assert('T5b a session that received history is not reported as timed out', updates.length === 0);

    // ---- 6. Late history after timeout still obeys the 3-customer cap ---------------------------
    sessionSelection = { status: 'timed_out', limit: 3, selectedJids: [], decidedAt: new Date().toISOString() };
    const entry = (jid, ts) => ({ rawMsg: { key: { remoteJid: jid } }, ts });
    const lateKept = await MessageHandler._applyInitialCustomerLimit(REP_B, [
      entry('l1@s.whatsapp.net', 5), entry('l2@s.whatsapp.net', 4), entry('l3@s.whatsapp.net', 3), entry('l4@s.whatsapp.net', 2), entry('l5@s.whatsapp.net', 1),
    ], { lidToPn: new Map(), pnToLid: new Map() });
    assert('T6 late history after timeout keeps at most 3 individual customers', new Set(lateKept.map((e) => e.rawMsg.key.remoteJid)).size === 3, `kept ${lateKept.length}`);
    assert('T6 timed-out import no longer locks contact imports', (await MessageHandler._initialImportPending(REP_B)) === false);

    // ---- 7. Initial historical limit remains 3 per account ---------------------------------------
    sessionSelection = null;
    const perAccount = await MessageHandler._applyInitialCustomerLimit(REP_A, [
      entry('m1@s.whatsapp.net', 9), entry('m2@s.whatsapp.net', 8), entry('m3@s.whatsapp.net', 7), entry('m4@s.whatsapp.net', 6),
    ], { lidToPn: new Map(), pnToLid: new Map() });
    assert('T7 a new account imports exactly 3 individual customers', new Set(perAccount.map((e) => e.rawMsg.key.remoteJid)).size === 3);
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
