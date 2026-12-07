/**
 * Phase 10D targeted tests (DB-free): live ingestion during DB outage, dedup release, account isolation,
 * outgoing (fromMe) messages, and visible exhaustion. All PostgreSQL access is stubbed.
 */
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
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

let dbDown = false;
const persistCalls = [];
const persistedEvents = [];
const progressEvents = [];
const statusWrites = [];

function stub() {
  db.getStatus = () => ({ connected: true });
  WhatsAppSessionModel.updateSyncStatus = async (id, status) => statusWrites.push({ id, status });
  MessageHandler.liveRetryBaseMs = 1;
  // One attempt only (avoids the production 300ms/600ms in-call backoff in tests)
  MessageHandler.persistMessageWithRetry = async (ctx, normalized, raw, _max, opts) => MessageHandler.persistMessage(ctx, normalized, raw, opts);
  MessageHandler.persistMessage = async (ctx, normalized) => {
    persistCalls.push({ salespersonId: ctx.salespersonId, messageId: normalized.messageId, isFromMe: normalized.isFromMe, isLive: true });
    if (dbDown) throw new Error('simulated database outage');
    return {
      customer: { id: `cust-${ctx.salespersonId.slice(0, 4)}` },
      conversation: { id: `conv-${ctx.salespersonId.slice(0, 4)}` },
      message: { id: `msg-${normalized.messageId}`, whatsapp_message_id: normalized.messageId, direction: normalized.direction, message_timestamp: new Date().toISOString() },
    };
  };
  const bus = MessageHandler.getEventBus();
  bus.on('message:persisted', (e) => persistedEvents.push(e));
  bus.on('sync:progress', (e) => progressEvents.push(e));
}

function liveMsg(id, { fromMe = false, jid = '9100000000@s.whatsapp.net' } = {}) {
  return {
    key: { id, remoteJid: jid, fromMe },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'hello' },
    pushName: 'Customer',
  };
}

function ctxFor(id) {
  return { salespersonId: id, salespersonName: `Rep ${id.slice(0, 2)}`, salespersonPhone: '+10000000000', socket: null, historySyncMode: 'recent' };
}

async function run() {
  stub();
  try {
    // 1. Live message during a temporary DB outage is retried and eventually persisted
    dbDown = true;
    persistedEvents.length = 0;
    persistCalls.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [liveMsg('LIVE_OUT_1')] });
    dbDown = false;
    await sleep(60);
    assert('T1 live message is not dropped during a temporary DB outage', persistedEvents.some((e) => e.salespersonId === REP_A && e.whatsappMessageId === 'LIVE_OUT_1'), `events=${persistedEvents.length}`);

    // 2. Dedup key is released on failure, so durable history can still import the same message
    // While the DB is still down, the failed key is released, so history is attempted rather than skipped.
    dbDown = true;
    persistCalls.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [liveMsg('DEDUP_1')] });
    persistCalls.length = 0;
    const historyCtx = { ...ctxFor(REP_A), historySyncMode: 'recent' };
    await MessageHandler.handleMessagesUpsert(historyCtx, { type: 'append', messages: [liveMsg('DEDUP_1')] });
    dbDown = false;
    assert('T2 a failed message is not skipped by later history recovery', persistCalls.some((c) => c.messageId === 'DEDUP_1'), JSON.stringify(persistCalls));

    // 3. Two accounts: live messages route only to their own salesperson
    persistedEvents.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [liveMsg('ISO_A')] });
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [liveMsg('ISO_B')] });
    await sleep(5);
    const aEvents = persistedEvents.filter((e) => e.whatsappMessageId === 'ISO_A');
    const bEvents = persistedEvents.filter((e) => e.whatsappMessageId === 'ISO_B');
    assert('T3 account A message is stored under A only', aEvents.length === 1 && aEvents[0].salespersonId === REP_A);
    assert('T3 account B message is stored under B only', bEvents.length === 1 && bEvents[0].salespersonId === REP_B);

    // 4. Outgoing (fromMe) live messages are captured as outgoing
    persistCalls.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [liveMsg('OUT_1', { fromMe: true })] });
    const out = persistCalls.find((c) => c.messageId === 'OUT_1');
    assert('T4 fromMe live message is persisted as outgoing', out?.isFromMe === true, JSON.stringify(out));

    // 5. Exhausted retries are surfaced as an incomplete capture, never as synchronized
    dbDown = true;
    progressEvents.length = 0;
    statusWrites.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [liveMsg('NEVER_1')] });
    await sleep(200);
    dbDown = false;
    assert('T5 exhausted live retries report "Live message capture incomplete"', progressEvents.some((e) => e.salespersonId === REP_B && e.status === 'Live message capture incomplete' && e.historySyncCompleted === false));
    assert('T5 exhausted live retries are written to the session status', statusWrites.some((w) => w.id === REP_B && w.status === 'Live message capture incomplete'));

    // 6. Media scheduled after a successful retry (same policy as the primary live path)
    const { mediaDownloadQueue } = require('../src/services/whatsapp/MediaDownloadQueue');
    const enqueued = [];
    mediaDownloadQueue.enqueue = (job) => {
      enqueued.push(job);
      return { accepted: true };
    };
    const origPersist = MessageHandler.persistMessage;
    MessageHandler.persistMessage = async (ctx, normalized) => {
      persistCalls.push({ salespersonId: ctx.salespersonId, messageId: normalized.messageId, isFromMe: normalized.isFromMe, isLive: true });
      if (dbDown) throw new Error('simulated database outage');
      return {
        customer: { id: 'cust-media' },
        conversation: { id: 'conv-media' },
        message: { id: 'msg-media', whatsapp_message_id: normalized.messageId, direction: normalized.direction, message_timestamp: new Date().toISOString() },
        pendingMediaDownload: { mediaId: 'media-1', rawMsg: { key: { id: normalized.messageId } }, fileName: 'a.jpg', mimeType: 'image/jpeg' },
      };
    };
    const mediaCtx = { ...ctxFor(REP_A), socket: { id: 'sock-media' }, socketGeneration: 1, isSocketCurrent: () => true };
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(mediaCtx, { type: 'notify', messages: [liveMsg('MEDIA_1')] });
    dbDown = false;
    await sleep(60);
    assert('T6 media download is scheduled after a successful live retry', enqueued.some((j) => j.whatsappMessageId === 'MEDIA_1' && j.salespersonId === REP_A && j.mediaId === 'media-1'), JSON.stringify(enqueued.map((j) => j.whatsappMessageId)));

    // 7. Duplicate prevention: a message already recovered by retry is not persisted again from history
    persistCalls.length = 0;
    await MessageHandler.handleMessagesUpsert(mediaCtx, { type: 'append', messages: [liveMsg('MEDIA_1')] });
    assert('T7 a message recovered by live retry is not re-persisted from history', !persistCalls.some((c) => c.messageId === 'MEDIA_1'), JSON.stringify(persistCalls));
    MessageHandler.persistMessage = origPersist;

    // 8. Independent recovery: A and B both fail, then recover separately with no cross-account delivery
    dbDown = true;
    persistedEvents.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [liveMsg('IND_A')] });
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [liveMsg('IND_B')] });
    dbDown = false;
    await sleep(60);
    const indA = persistedEvents.filter((e) => e.whatsappMessageId === 'IND_A');
    const indB = persistedEvents.filter((e) => e.whatsappMessageId === 'IND_B');
    assert('T8 both accounts recover independently', indA.length === 1 && indA[0].salespersonId === REP_A && indB.length === 1 && indB[0].salespersonId === REP_B);
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
