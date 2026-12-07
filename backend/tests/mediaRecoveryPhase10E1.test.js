/**
 * Phase 10E.1 targeted tests (DB-free): pending media recovery when PostgreSQL is unavailable at socket open,
 * bounded automatic retry, duplicate prevention, two independent sessions and stale-session cancellation.
 * All database access, media model queries and queue enqueues are stubbed.
 */
const db = require('../src/config/db');
const MediaDownloadJobModel = require('../src/models/mediaDownloadJobModel');
const { mediaDownloadQueue } = require('../src/services/whatsapp/MediaDownloadQueue');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let dbConnected = true;
let listCalls = [];
let enqueued = [];
let rowsByRep = {};
let listFailure = false;

function stub() {
  db.getStatus = () => ({ connected: dbConnected });
  MediaDownloadJobModel.listRecoverableForSalesperson = async (salespersonId) => {
    listCalls.push(salespersonId);
    if (listFailure) throw new Error('simulated database outage');
    return rowsByRep[salespersonId] || [];
  };
  MediaDownloadJobModel.decryptDownloadMeta = (meta) => ({ key: { id: meta } });
  MediaDownloadJobModel.markFailedOrExpiredByMediaId = async () => {};
  MediaDownloadJobModel.requeueFailedForSalesperson = async () => 0; // offline: no real query
  mediaDownloadQueue.enqueue = (job) => {
    enqueued.push(job);
    return { accepted: true };
  };
  MessageHandler.mediaRecoveryBaseMs = 5;
}

function reset() {
  dbConnected = true;
  listFailure = false;
  listCalls = [];
  enqueued = [];
  rowsByRep = {};
  MessageHandler.cancelMediaRecovery(REP_A);
  MessageHandler.cancelMediaRecovery(REP_B);
}

function rowsFor(prefix, n = 1) {
  return Array.from({ length: n }, (_, i) => ({
    media_id: `${prefix}-media-${i}`,
    whatsapp_message_id: `${prefix}-wa-${i}`,
    message_id: `${prefix}-msg-${i}`,
    conversation_id: `${prefix}-conv`,
    priority: 'history',
    file_name: 'a.jpg',
    mime_type: 'image/jpeg',
    encrypted_download_meta: `${prefix}-meta-${i}`,
  }));
}

function ctx(id, { socket = { id: `sock-${id.slice(0, 4)}` }, current = true } = {}) {
  const state = { current };
  return {
    salespersonId: id,
    socket,
    socketGeneration: 1,
    accountEpoch: 1,
    isSocketCurrent: () => state.current,
    _state: state,
  };
}

async function run() {
  stub();
  try {
    // 1. Database unavailable during socket open: skipped with a retry scheduled, nothing enqueued
    reset();
    dbConnected = false;
    rowsByRep[REP_A] = rowsFor('A', 2);
    const first = await MessageHandler.recoverPendingMediaForSession(ctx(REP_A));
    assert('T1 DB outage at open schedules a retry', first.retryScheduled === true, JSON.stringify(first));
    assert('T1 DB outage at open does not query or enqueue', listCalls.length === 0 && enqueued.length === 0);

    // 2. Automatic recovery after database restoration (no reconnect needed)
    dbConnected = true;
    await sleep(40);
    assert('T2 pending media resumes after the database returns', enqueued.length === 2 && enqueued.every((j) => j.salespersonId === REP_A));
    assert('T2 recovered jobs keep their media ids', enqueued.some((j) => j.mediaId === 'A-media-0') && enqueued.some((j) => j.mediaId === 'A-media-1'));

    // Database fails during the recovery query itself: retry scheduled, not silently dropped
    reset();
    rowsByRep[REP_A] = rowsFor('Q', 1);
    listFailure = true;
    const queryFail = await MessageHandler.recoverPendingMediaForSession(ctx(REP_A));
    assert('T2b query failure schedules a retry', queryFail.retryScheduled === true, JSON.stringify(queryFail));
    listFailure = false;
    await sleep(40);
    assert('T2b query failure recovers on the next attempt', enqueued.some((j) => j.mediaId === 'Q-media-0'));

    // 3. Two independent salesperson sessions: A waits for the database, B recovers immediately
    reset();
    dbConnected = false;
    rowsByRep[REP_A] = rowsFor('A', 1);
    rowsByRep[REP_B] = rowsFor('B', 1);
    const aCtx = ctx(REP_A);
    const bCtx = ctx(REP_B);
    await MessageHandler.recoverPendingMediaForSession(aCtx);
    dbConnected = true;
    await MessageHandler.recoverPendingMediaForSession(bCtx);
    assert('T3 session B recovers while session A is waiting', enqueued.some((j) => j.salespersonId === REP_B && j.mediaId === 'B-media-0'));
    assert('T3 session A is not recovered by session B', !enqueued.some((j) => j.salespersonId === REP_A));
    await sleep(40);
    assert('T3 session A recovers on its own retry with its own rows', enqueued.some((j) => j.salespersonId === REP_A && j.mediaId === 'A-media-0'));
    assert('T3 no cross-account media jobs', enqueued.every((j) => (j.mediaId.startsWith('A-') ? j.salespersonId === REP_A : j.salespersonId === REP_B)));

    // 4. Duplicate recovery prevention
    reset();
    rowsByRep[REP_A] = rowsFor('D', 1);
    const [r1, r2] = await Promise.all([
      MessageHandler.recoverPendingMediaForSession(ctx(REP_A)),
      MessageHandler.recoverPendingMediaForSession(ctx(REP_A)),
    ]);
    assert('T4 concurrent recovery passes run once', listCalls.length === 1 && (r1.deduplicated || r2.deduplicated), JSON.stringify({ listCalls: listCalls.length, r1, r2 }));
    assert('T4 each media job is enqueued once', enqueued.filter((j) => j.mediaId === 'D-media-0').length === 1);

    reset();
    dbConnected = false;
    await MessageHandler.recoverPendingMediaForSession(ctx(REP_A));
    await MessageHandler.recoverPendingMediaForSession(ctx(REP_A));
    dbConnected = true;
    rowsByRep[REP_A] = rowsFor('E', 1);
    await sleep(40);
    assert('T4 repeated outage schedules only one retry', listCalls.length === 1, `listCalls=${listCalls.length}`);
    assert('T4 repeated outage still enqueues each job once', enqueued.filter((j) => j.mediaId === 'E-media-0').length === 1);

    // 5. Stale session cancellation
    reset();
    dbConnected = false;
    rowsByRep[REP_A] = rowsFor('S', 1);
    const staleCtx = ctx(REP_A);
    await MessageHandler.recoverPendingMediaForSession(staleCtx);
    MessageHandler.cancelMediaRecovery(REP_A);
    dbConnected = true;
    await sleep(40);
    assert('T5 disconnect cancels the pending retry', listCalls.length === 0 && enqueued.length === 0);

    reset();
    dbConnected = false;
    const replacedCtx = ctx(REP_A);
    await MessageHandler.recoverPendingMediaForSession(replacedCtx);
    replacedCtx._state.current = false;
    dbConnected = true;
    await sleep(40);
    assert('T5 a replaced socket never recovers on its behalf', listCalls.length === 0 && enqueued.length === 0);

    reset();
    dbConnected = false;
    const staleRetry = ctx(REP_A);
    await MessageHandler.recoverPendingMediaForSession(staleRetry);
    const direct = await MessageHandler.recoverPendingMediaForSession({ ...ctx(REP_A, { current: false }) });
    assert('T5 a stale context is refused immediately', direct.stale === true, JSON.stringify(direct));
    reset();
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
