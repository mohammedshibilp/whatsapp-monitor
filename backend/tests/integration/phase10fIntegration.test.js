/**
 * Phase 10F integration suite: real PostgreSQL (isolated whatsapp_monitor_phase10f_test only).
 * Synthetic salespersons, customers and messages only. Temporary auth/media/spool directories.
 * Outages are simulated by wrapping the isolated test pool; the server itself is never touched.
 */
const harness = require('./phase10fHarness');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { cfg, assert, summarize, verifyLiveConnection, TARGET_DB } = harness;
process.env.WA_INITIAL_CUSTOMER_LIMIT = '3';
process.env.WA_HISTORY_SYNC_HOURS = '72';
process.env.LIVE_SPOOL_ENCRYPTION_KEY = 'phase10f-test-only-spool-key-0123456789abcdef';
process.env.WA_MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p10f-media-'));
process.env.WA_AUTH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p10f-auth-'));
const SPOOL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p10f-spool-'));

const db = require('../../src/config/db');
const SalespersonModel = require('../../src/models/salespersonModel');
const WhatsAppSessionModel = require('../../src/models/whatsappSessionModel');
const CustomerModel = require('../../src/models/customerModel');
const HistorySyncJobModel = require('../../src/models/historySyncJobModel');
const MediaDownloadJobModel = require('../../src/models/mediaDownloadJobModel');
const { mediaDownloadQueue } = require('../../src/services/whatsapp/MediaDownloadQueue');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');
const { LiveMessageSpool, setLiveSpool } = require('../../src/services/whatsapp/LiveMessageSpool');

// Outage simulation wrapper (isolated test pool only)
let outage = false;
const realQuery = db.query.bind(db);
const realWithTransaction = db.withTransaction.bind(db);
const realGetStatus = db.getStatus.bind(db);
db.query = async (...args) => {
  if (outage) throw new Error('simulated database outage');
  return realQuery(...args);
};
db.withTransaction = async (fn) => {
  if (outage) throw new Error('simulated database outage');
  return realWithTransaction(fn);
};
db.getStatus = () => (outage ? { connected: false } : realGetStatus());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PHONE_A = '+15550100001';
const PHONE_B = '+15550100002';
const JID_A = '15550100001@s.whatsapp.net';
const JID_B = '15550100002@s.whatsapp.net';

// Mirrors the provider's handlerContext: pairedJid is captured at socket creation, getPairedJid is current
function ctxFor(rep, extra = {}) {
  return {
    salespersonId: rep.id,
    salespersonName: rep.name,
    salespersonPhone: rep.phone_number,
    socket: null,
    historySyncMode: 'recent',
    accountEpoch: 1,
    pairedJid: null,
    getPairedJid: () => rep.pairedJid,
    isSocketCurrent: () => true,
    ...extra,
  };
}
function msg(id, { jid, fromMe = false, ts = Math.floor(Date.now() / 1000), text = 'hi' } = {}) {
  return { key: { id, remoteJid: jid, fromMe }, messageTimestamp: ts, message: { conversation: text }, pushName: 'Customer' };
}
async function countMessages(repId, whatsappIds = null) {
  const r = await db.query(
    whatsappIds
      ? 'SELECT whatsapp_message_id, direction FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = ANY($2)'
      : 'SELECT whatsapp_message_id, direction FROM messages WHERE salesperson_id = $1',
    whatsappIds ? [repId, whatsappIds] : [repId]
  );
  return r.rows;
}

async function resetDatabase() {
  const live = await verifyLiveConnection(db.pool);
  if (live.db !== TARGET_DB) throw new Error('refusing to reset: not the isolated database');
  const tables = (await realQuery(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'"
  )).rows.map((r) => `"${r.tablename}"`);
  await realQuery(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
}

async function createRep(name, phone, pairedJid = null, withSession = true) {
  const rep = await SalespersonModel.create({ name, phoneNumber: phone, connectionStatus: 'Not Connected' });
  if (withSession) {
    await WhatsAppSessionModel.upsertSession({ salespersonId: rep.id, status: 'Connected', provider: 'baileys', isDemo: false, accountEpoch: 1, pairedJid });
  }
  rep.pairedJid = pairedJid;
  return rep;
}

async function run() {
  await resetDatabase();
  setLiveSpool(new LiveMessageSpool({ dir: SPOOL_DIR, enabled: true, maxBytes: 16 * 1024 * 1024, requireVolume: false }));
  const repA = await createRep('Synthetic Rep A', PHONE_A, JID_A);
  const repB = await createRep('Synthetic Rep B', PHONE_B, JID_B);

  // 1. Two independent salesperson sessions: live messages stay with their own account
  {
    await MessageHandler.handleMessagesUpsert(ctxFor(repA), { type: 'notify', messages: [msg('S1_A1', { jid: '15550200001@s.whatsapp.net' })] });
    await MessageHandler.handleMessagesUpsert(ctxFor(repB), { type: 'notify', messages: [msg('S1_B1', { jid: '15550200002@s.whatsapp.net' })] });
    const a = await countMessages(repA.id, ['S1_A1', 'S1_B1']);
    const b = await countMessages(repB.id, ['S1_A1', 'S1_B1']);
    assert('1 account A stores only its own message', a.length === 1 && a[0].whatsapp_message_id === 'S1_A1', JSON.stringify(a));
    assert('1 account B stores only its own message', b.length === 1 && b[0].whatsapp_message_id === 'S1_B1', JSON.stringify(b));
  }

  // 2. Concurrent history synchronization: both accounts import at once, and the initial-selection claim has one winner
  {
    const hist = (rep, prefix) =>
      MessageHandler.handleMessagesUpsert(ctxFor(rep), { type: 'append', messages: [1, 2, 3].map((i) => msg(`${prefix}${i}`, { jid: `1555030000${i}@s.whatsapp.net` })) });
    await Promise.all([hist(repA, 'CH_A'), hist(repB, 'CH_B')]);
    const a = await countMessages(repA.id, ['CH_A1', 'CH_A2', 'CH_A3', 'CH_B1']);
    const b = await countMessages(repB.id, ['CH_A1', 'CH_B1']);
    assert('2 concurrent history import stores each account its own messages', a.length <= 3 && a.every((m) => m.whatsapp_message_id.startsWith('CH_A')) && b.every((m) => m.whatsapp_message_id.startsWith('CH_B')), JSON.stringify({ a, b }));
    const claims = await Promise.all([1, 2, 3, 4].map(() => WhatsAppSessionModel.claimInitialCustomerSelection(repB.id, { status: 'pending', limit: 3, selectedJids: [], decidedAt: new Date().toISOString() })));
    // First writer wins: every caller receives the same stored value (one decidedAt), never a second selection
    const stamps = new Set(claims.map((c) => c && c.decidedAt));
    assert('2 concurrent selection claims resolve to one stored selection', stamps.size === 1 && [...stamps][0] !== undefined, `distinct=${stamps.size}`);
  }

  // 3. Maximum 3 initial historical customers per account
  {
    const rep = await createRep('Synthetic Rep C', '+15550100003', '15550100003@s.whatsapp.net');
    const entries = [1, 2, 3, 4, 5].map((i) => ({ rawMsg: { key: { remoteJid: `1555040000${i}@s.whatsapp.net` } }, ts: 1000 + i }));
    const sessionState = { lidToPn: new Map(), pnToLid: new Map() };
    const kept = await MessageHandler._applyInitialCustomerLimit(rep.id, entries, sessionState);
    const jids = new Set(kept.map((e) => e.rawMsg.key.remoteJid));
    assert('3 at most 3 individual customers are kept on first sync', jids.size === 3, `kept=${jids.size}`);
    const later = [6, 7].map((i) => ({ rawMsg: { key: { remoteJid: `1555040000${i}@s.whatsapp.net` } } }));
    const kept2 = await MessageHandler._applyInitialCustomerLimit(rep.id, later, sessionState);
    assert('3 later history does not grow the selection beyond 3', kept2.every((e) => jids.has(e.rawMsg.key.remoteJid)) || kept2.length === 0);
  }

  // 4. 72-hour history filtering on real persistence
  {
    const now = Math.floor(Date.now() / 1000);
    await MessageHandler.handleMessagesUpsert(ctxFor(repA), {
      type: 'append',
      messages: [msg('H72_IN', { jid: '15550500001@s.whatsapp.net', ts: now - 3600 }), msg('H72_OUT', { jid: '15550500001@s.whatsapp.net', ts: now - 100 * 3600 })],
    });
    const rows = await countMessages(repA.id, ['H72_IN', 'H72_OUT']);
    assert('4 message inside 72h is stored', rows.some((r) => r.whatsapp_message_id === 'H72_IN'), JSON.stringify(rows));
    assert('4 message older than 72h is not stored', !rows.some((r) => r.whatsapp_message_id === 'H72_OUT'));
  }

  // 5. Fair queue scheduling using real PostgreSQL claims
  {
    const sp = await createRep('Synthetic Rep Q', '+15550100005', '15550100005@s.whatsapp.net');
    const other = await createRep('Synthetic Rep Q2', '+15550100006', '15550100006@s.whatsapp.net');
    for (const rep of [sp, other]) {
      for (let i = 0; i < 3; i++) {
        await HistorySyncJobModel.stageJob({ salespersonId: rep.id, accountEpoch: 1, pairedJid: null, compactedPayload: { eligibleEntries: [], preFiltered: { messagesReceived: 0 } }, dedupKey: `${rep.id}-${i}`, chunkOrder: i });
      }
    }
    const order = [];
    for (let i = 0; i < 6; i++) {
      const job = await HistorySyncJobModel.claimNextJob(`worker-${i}`, { leaseMs: 60000 });
      if (!job) break;
      order.push(job.salesperson_id);
      await HistorySyncJobModel.markCompleted(job.id, `worker-${i}`, {});
    }
    assert('5 six jobs are claimed across two accounts', order.length === 6, `claimed=${order.length}`);
    assert('5 the first two claims alternate between accounts', order[0] !== order[1], JSON.stringify(order));
  }

  // 6. Per-account and global capacity enforcement
  {
    const rep = await createRep('Synthetic Rep Cap', '+15550100007', '15550100007@s.whatsapp.net');
    const payload = { eligibleEntries: [], preFiltered: { messagesReceived: 0 } };
    const r1 = await HistorySyncJobModel.stageJob({ salespersonId: rep.id, compactedPayload: payload, dedupKey: 'cap-1', limitsOverride: { perAccountMaxJobs: 2 } });
    const r2 = await HistorySyncJobModel.stageJob({ salespersonId: rep.id, compactedPayload: payload, dedupKey: 'cap-2', limitsOverride: { perAccountMaxJobs: 2 } });
    const r3 = await HistorySyncJobModel.stageJob({ salespersonId: rep.id, compactedPayload: payload, dedupKey: 'cap-3', limitsOverride: { perAccountMaxJobs: 2 } });
    assert('6 per-account capacity accepts up to the limit', r1.accepted && r2.accepted);
    assert('6 per-account capacity rejects the next job', r3.accepted === false && r3.reason === 'account_capacity_exceeded', JSON.stringify(r3));
    const g = await HistorySyncJobModel.stageJob({ salespersonId: rep.id, compactedPayload: payload, dedupKey: 'cap-g', limitsOverride: { maxJobs: 1 } });
    assert('6 global capacity rejects when the queue is full', g.accepted === false && /capacity/.test(g.reason), JSON.stringify(g));
  }

  // 7. Missing session row: retryable failure, then recovery once the row exists
  {
    const rep = await createRep('Synthetic Rep NoRow', '+15550100008', null, false);
    const entries = [{ rawMsg: { key: { remoteJid: '15550600001@s.whatsapp.net' } } }];
    let code = null;
    try {
      await MessageHandler._applyInitialCustomerLimit(rep.id, entries, { lidToPn: new Map(), pnToLid: new Map() });
    } catch (err) {
      code = err.code;
    }
    assert('7 missing session row raises a retryable error', code === 'INITIAL_SELECTION_SESSION_ROW_MISSING', `code=${code}`);
    await WhatsAppSessionModel.upsertSession({ salespersonId: rep.id, status: 'Connected', provider: 'baileys', isDemo: false, accountEpoch: 1, pairedJid: null });
    const kept = await MessageHandler._applyInitialCustomerLimit(rep.id, entries, { lidToPn: new Map(), pnToLid: new Map() });
    assert('7 recovery after the row exists keeps the eligible customer', kept.length === 1);
  }

  // 8. Session ownership and stale epoch fencing on a real durable job
  {
    const rep = await createRep('Synthetic Rep Epoch', '+15550100009', '15550100009@s.whatsapp.net');
    await HistorySyncJobModel.stageJob({ salespersonId: rep.id, accountEpoch: 1, pairedJid: '15550100009@s.whatsapp.net', compactedPayload: { eligibleEntries: [], preFiltered: { messagesReceived: 0 } }, dedupKey: 'epoch-1' });
    const job = await HistorySyncJobModel.claimNextJob('fence-owner', { leaseMs: 60000, salespersonId: rep.id });
    // assertActiveLeaseFence returns the locked job row on success and throws STALE_JOB_LEASE on fence failure
    const fenceCode = async (owner, epoch, pj) => {
      try {
        await HistorySyncJobModel.assertActiveLeaseFence(job.id, owner, epoch, null, pj);
        return 'accepted';
      } catch (err) {
        return err.code;
      }
    };
    assert('8 current epoch fence is accepted', (await fenceCode('fence-owner', 1, '15550100009@s.whatsapp.net')) === 'accepted');
    await db.query('UPDATE whatsapp_sessions SET account_epoch = 2 WHERE salesperson_id = $1', [rep.id]);
    assert('8 stale epoch fence is rejected', (await fenceCode('fence-owner', 1, '15550100009@s.whatsapp.net')) === 'STALE_JOB_LEASE');
    assert('8 wrong owner is rejected', (await fenceCode('someone-else', 2, '15550100009@s.whatsapp.net')) === 'STALE_JOB_LEASE');
    assert('8 foreign paired JID is rejected', (await fenceCode('fence-owner', 2, '15550100099@s.whatsapp.net')) === 'STALE_JOB_LEASE');
  }

  // 9. Incoming and outgoing live-message persistence
  {
    await MessageHandler.handleMessagesUpsert(ctxFor(repA), {
      type: 'notify',
      messages: [msg('LIVE_IN', { jid: '15550700001@s.whatsapp.net' }), msg('LIVE_OUT', { jid: '15550700001@s.whatsapp.net', fromMe: true })],
    });
    const rows = await countMessages(repA.id, ['LIVE_IN', 'LIVE_OUT']);
    const dir = Object.fromEntries(rows.map((r) => [r.whatsapp_message_id, r.direction]));
    assert('9 incoming live message is stored as incoming', dir.LIVE_IN === 'incoming', JSON.stringify(dir));
    assert('9 outgoing live message is stored as outgoing', dir.LIVE_OUT === 'outgoing', JSON.stringify(dir));
  }

  // 10. Temporary database outage and encrypted spool recovery
  {
    outage = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(repA), { type: 'notify', messages: [msg('SPOOL_1', { jid: '15550800001@s.whatsapp.net', text: 'outage-text' })] });
    outage = false;
    const staged = fs.readdirSync(path.join(SPOOL_DIR, repA.id)).filter((f) => f.endsWith('.spool'));
    assert('10 message is staged to the encrypted spool during outage', staged.length === 1);
    const onDisk = fs.readFileSync(path.join(SPOOL_DIR, repA.id, staged[0]));
    assert('10 spool file does not contain plaintext message text', !onDisk.includes('outage-text'));
    const replayed = await MessageHandler.replayLiveSpool();
    assert('10 spool record is replayed after database restoration', replayed === 1, `replayed=${replayed}`);
    const rows = await countMessages(repA.id, ['SPOOL_1']);
    assert('10 replayed message is persisted once', rows.length === 1, JSON.stringify(rows));
    assert('10 committed spool record is removed', fs.readdirSync(path.join(SPOOL_DIR, repA.id)).filter((f) => f.endsWith('.spool')).length === 0);
  }

  // 11. Actual process restart with pending spool records
  {
    const childScript = `
      const { LiveMessageSpool } = require(${JSON.stringify(path.resolve(__dirname, '../../src/services/whatsapp/LiveMessageSpool.js'))});
      const s = new LiveMessageSpool({ dir: ${JSON.stringify(SPOOL_DIR)}, enabled: true, requireVolume: false });
      s.stage({ salespersonId: ${JSON.stringify(repB.id)}, accountEpoch: 1, pairedJid: ${JSON.stringify(JID_B)}, rawMsg: { key: { id: 'RESTART_1', remoteJid: '15550900001@s.whatsapp.net', fromMe: false }, messageTimestamp: ${Math.floor(Date.now() / 1000)}, message: { conversation: 'restart' } } });
      process.exit(0);`;
    execFileSync(process.execPath, ['-e', childScript], { env: { ...process.env }, stdio: 'pipe' });
    const pending = fs.readdirSync(path.join(SPOOL_DIR, repB.id)).filter((f) => f.endsWith('.spool'));
    assert('11 child process leaves a pending spool record', pending.length >= 1);
    setLiveSpool(new LiveMessageSpool({ dir: SPOOL_DIR, enabled: true, maxBytes: 16 * 1024 * 1024, requireVolume: false }));
    await MessageHandler.replayLiveSpool();
    const rows = await countMessages(repB.id, ['RESTART_1']);
    assert('11 restarted process replays the pending record for the right account', rows.length === 1, JSON.stringify(rows));
  }

  // 12. Duplicate message prevention during replay
  {
    const spool = new LiveMessageSpool({ dir: SPOOL_DIR, enabled: true, maxBytes: 16 * 1024 * 1024, requireVolume: false });
    setLiveSpool(spool);
    const raw = msg('DUP_1', { jid: '15550950001@s.whatsapp.net' });
    spool.stage({ salespersonId: repA.id, accountEpoch: 1, pairedJid: JID_A, rawMsg: raw });
    spool.stage({ salespersonId: repA.id, accountEpoch: 1, pairedJid: JID_A, rawMsg: raw });
    await MessageHandler.replayLiveSpool();
    await MessageHandler.replayLiveSpool();
    const rows = await countMessages(repA.id, ['DUP_1']);
    assert('12 duplicate spool records yield one stored message', rows.length === 1, `rows=${rows.length}`);
  }

  // 13. Media recovery after database restoration (pending job row written by the real pipeline)
  {
    const enqueued = [];
    mediaDownloadQueue.enqueue = (job) => {
      enqueued.push(job);
      return { accepted: true };
    };
    const imgRaw = { key: { id: 'MEDIA_1', remoteJid: '15551000001@s.whatsapp.net', fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000), message: { imageMessage: { caption: 'photo', mimetype: 'image/jpeg', mediaKey: 'AAAA', directPath: '/synthetic/path' } } };
    const liveSocket = { id: 'sock-media' };
    await MessageHandler.handleMessagesUpsert(ctxFor(repA, { socket: liveSocket, socketGeneration: 1 }), { type: 'notify', messages: [imgRaw] });
    const jobs = await db.query('SELECT count(*)::int AS n FROM media_download_jobs WHERE salesperson_id = $1', [repA.id]);
    assert('13 media job row is written with the message', jobs.rows[0].n >= 1, JSON.stringify(jobs.rows));
    outage = true;
    const down = await MessageHandler.recoverPendingMediaForSession({ salespersonId: repA.id, socket: { id: 's' }, socketGeneration: 1, accountEpoch: 1, isSocketCurrent: () => true });
    outage = false;
    assert('13 media recovery during outage schedules a retry', down.retryScheduled === true, JSON.stringify(down));
    await sleep(MessageHandler.mediaRecoveryBaseMs * 2 + 200);
    assert('13 media recovery resumes after database restoration', enqueued.some((j) => j.whatsappMessageId === 'MEDIA_1' && j.salespersonId === repA.id), JSON.stringify(enqueued.map((j) => j.whatsappMessageId)));
    MessageHandler.cancelMediaRecovery(repA.id);
  }

  // 14. Customer and participant identity mapping
  {
    await MessageHandler.handleMessagesUpsert(ctxFor(repA), { type: 'notify', messages: [msg('LID_1', { jid: '123456789012345@lid' })] });
    const r = await db.query("SELECT whatsapp_id, phone_number FROM customers WHERE salesperson_id = $1 AND whatsapp_id = '123456789012345@lid'", [repA.id]);
    assert('14 unmapped LID customer is stored under its LID identifier', r.rowCount === 1, JSON.stringify(r.rows));
    assert('14 LID digits are never stored as a phone number', r.rows[0] && r.rows[0].phone_number !== '123456789012345', JSON.stringify(r.rows));
  }

  // 15. Synchronization failure status persistence
  {
    await WhatsAppSessionModel.updateSyncStatus(repB.id, 'Synchronization failed', null);
    const sess = await WhatsAppSessionModel.findBySalespersonId(repB.id);
    assert('15 failure status is persisted to the session', Object.values(sess).some((v) => v === 'Synchronization failed'), JSON.stringify(Object.keys(sess)));
    const other = await WhatsAppSessionModel.findBySalespersonId(repA.id);
    assert('15 failure of one account does not change another account', !Object.values(other).some((v) => v === 'Synchronization failed'));
  }

  // Cleanup: isolated database only; live spool and temp directories are removed
  setLiveSpool(null);
  for (const dir of [SPOOL_DIR, process.env.WA_MEDIA_DIR, process.env.WA_AUTH_DIR]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

(async () => {
  try {
    await run();
  } catch (err) {
    console.error('  [FAIL] unexpected error:', err.message);
    process.exitCode = 1;
  } finally {
    const ok = summarize();
    await db.pool.end().catch(() => {});
    process.exit(ok && process.exitCode !== 1 ? 0 : 1);
  }
})();
