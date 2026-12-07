/**
 * Durable session context, stale-session rejection and missing-session-row retry (DB-free).
 * All PostgreSQL access is stubbed; nothing connects to any database.
 */
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const SalespersonModel = require('../src/models/salespersonModel');
const HistorySyncJobModel = require('../src/models/historySyncJobModel');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const { DurableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');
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
const JOB_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_B = 'bbbbbbbb-0000-4000-8000-000000000002';

// Fake state: DB session rows, job rows, and a log of every write-like call
const dbRows = new Map();
const writes = [];
let rowMissing = new Set();

function stubDb() {
  db.query = async (text, params = []) => {
    writes.push({ text: String(text), params });
    return { rows: [], rowCount: 0 };
  };
  db.withTransaction = async (cb) => ({ result: await cb({ query: db.query }), meta: {} });
  db.getStatus = () => ({ connected: true });
  WhatsAppSessionModel.findBySalespersonId = async (id) => (rowMissing.has(id) ? null : dbRows.get(id) || null);
  SalespersonModel.findById = async (id) => ({ id, name: `Rep ${id.slice(0, 2)}`, phone_number: '+10000000000' });
  HistorySyncJobModel.decryptPayload = () => ({ eligibleEntries: [] });
  HistorySyncJobModel.renewLease = async () => ({});
  HistorySyncJobModel.assertActiveLeaseFence = async (jobId, owner, epoch, client, paired) => {
    writes.push({ fence: true, jobId, epoch, paired });
    return {};
  };
  HistorySyncJobModel.markCompleted = async (jobId) => {
    writes.push({ completed: true, jobId });
    return {};
  };
  HistorySyncJobModel.markRetryOrFailed = async (jobId, owner, message) => {
    writes.push({ retry: true, jobId, message });
    return {};
  };
}

function fakeSession(salespersonId, { epoch = 1, pairedJid = `${salespersonId.slice(0, 4)}@s.whatsapp.net`, socket } = {}) {
  return {
    salespersonId,
    salespersonName: `Rep ${salespersonId.slice(0, 2)}`,
    salespersonPhone: '+10000000000',
    socket: socket || { id: `sock-${salespersonId.slice(0, 4)}` },
    socketGeneration: 1,
    accountEpoch: epoch,
    pairedJid,
    cancelled: false,
    authState: { state: { creds: { me: { id: pairedJid } } } },
  };
}

function job(id, salespersonId, { epoch = 1, pairedJid = null } = {}) {
  return { id, salesperson_id: salespersonId, account_epoch: epoch, paired_jid: pairedJid, socket_generation: 1, attempt_count: 1, encrypted_payload: 'x' };
}

async function run() {
  stubDb();
  const provider = new BaileysWhatsAppProvider({});
  const coordinator = new DurableSyncCoordinator();
  const executed = [];
  let executeImpl = async (ctx, compacted, opts) => {
    executed.push({ salespersonId: ctx.salespersonId, socket: ctx.socket, epoch: ctx.accountEpoch, jobId: opts.jobId });
    return { messagesSaved: 0 };
  };
  coordinator.setHandlers({
    executeChunk: (ctx, compacted, opts) => executeImpl(ctx, compacted, opts),
    resolveSessionContext: (id) => provider._resolveDurableSessionContext(id),
  });
  const reset = () => { executed.length = 0; writes.length = 0; };

  try {
    // Two live sessions (independent sockets, epochs and paired accounts)
    const sessA = fakeSession(REP_A, { epoch: 1 });
    const sessB = fakeSession(REP_B, { epoch: 1 });
    provider.activeSessions.set(REP_A, sessA);
    provider.activeSessions.set(REP_B, sessB);
    dbRows.set(REP_A, { salesperson_id: REP_A, account_epoch: 1, paired_jid: sessA.pairedJid });
    dbRows.set(REP_B, { salesperson_id: REP_B, account_epoch: 1, paired_jid: sessB.pairedJid });

    // 1 & 2: each job gets its own salesperson's context and socket
    reset();
    await coordinator._executeClaimedJob(job(JOB_A, REP_A, { pairedJid: sessA.pairedJid }), 60000);
    await coordinator._executeClaimedJob(job(JOB_B, REP_B, { pairedJid: sessB.pairedJid }), 60000);
    assert('T1 job for A executes with A\'s context', executed[0]?.salespersonId === REP_A && executed[0]?.socket === sessA.socket, JSON.stringify(executed[0]));
    assert('T2 job for B executes with B\'s socket (no cross-account context)', executed[1]?.salespersonId === REP_B && executed[1]?.socket === sessB.socket);
    assert('T2 both jobs complete', writes.filter((w) => w.completed).map((w) => w.jobId).sort().join() === [JOB_A, JOB_B].sort().join());

    // 3: stale job (epoch behind DB) is quarantined, never executed
    reset();
    dbRows.set(REP_A, { salesperson_id: REP_A, account_epoch: 2, paired_jid: sessA.pairedJid });
    await coordinator._executeClaimedJob(job(JOB_A, REP_A, { epoch: 1 }), 60000);
    assert('T3 stale-epoch job is not executed', executed.length === 0);
    assert('T3 stale-epoch job is quarantined', writes.some((w) => String(w.text || '').includes("'quarantined'")));
    dbRows.set(REP_A, { salesperson_id: REP_A, account_epoch: 1, paired_jid: sessA.pairedJid });

    // 3b: in-memory session from a different epoch is not used; job runs DB-fenced without a socket
    reset();
    dbRows.set(REP_A, { salesperson_id: REP_A, account_epoch: 3, paired_jid: sessA.pairedJid });
    provider.activeSessions.set(REP_A, fakeSession(REP_A, { epoch: 2 }));
    await coordinator._executeClaimedJob(job(JOB_A, REP_A, { epoch: 3 }), 60000);
    assert('T3b mismatched in-memory session is not used for socket context', executed[0]?.socket === null, JSON.stringify(executed[0]));
    provider.activeSessions.set(REP_A, sessA);
    dbRows.set(REP_A, { salesperson_id: REP_A, account_epoch: 1, paired_jid: sessA.pairedJid });

    // 4: missing whatsapp_sessions row -> retry, never execute, never complete, never epoch 1 fallback
    reset();
    rowMissing.add(REP_A);
    await coordinator._executeClaimedJob(job(JOB_A, REP_A), 60000);
    assert('T4 missing session row: chunk is not executed', executed.length === 0);
    assert('T4 missing session row: job is released for retry, not completed', writes.some((w) => w.retry && w.message === 'session_row_missing') && !writes.some((w) => w.completed));

    // 4b: the initial-selection limiter raises a retryable error instead of silently returning []
    const origGet = WhatsAppSessionModel.getInitialCustomerSelection;
    const origClaim = WhatsAppSessionModel.claimInitialCustomerSelection;
    WhatsAppSessionModel.getInitialCustomerSelection = async () => null;
    WhatsAppSessionModel.claimInitialCustomerSelection = async () => null;
    const CustomerModel = require('../src/models/customerModel');
    const origHas = CustomerModel.hasIndividualCustomers;
    CustomerModel.hasIndividualCustomers = async () => false;
    let thrown = null;
    try {
      await MessageHandler._applyInitialCustomerLimit(REP_A, [{ rawMsg: { key: { remoteJid: '9100@s.whatsapp.net' } }, ts: 1 }], { lidToPn: new Map(), pnToLid: new Map() });
    } catch (e) {
      thrown = e;
    }
    WhatsAppSessionModel.getInitialCustomerSelection = origGet;
    WhatsAppSessionModel.claimInitialCustomerSelection = origClaim;
    CustomerModel.hasIndividualCustomers = origHas;
    assert('T4b limiter throws a retryable error (no silent [] drop)', thrown?.code === 'INITIAL_SELECTION_SESSION_ROW_MISSING', String(thrown));

    // 4c: if the executor fails with that error, the durable job is retried, not completed
    reset();
    executeImpl = async () => {
      throw Object.assign(new Error('retry required'), { code: 'INITIAL_SELECTION_SESSION_ROW_MISSING' });
    };
    rowMissing.delete(REP_A);
    await coordinator._executeClaimedJob(job(JOB_A, REP_A), 60000);
    assert('T4c executor error leaves the job retryable (not completed)', writes.some((w) => w.retry) && !writes.some((w) => w.completed));

    // 5: recovery after temporary unavailability: row returns, same job now completes
    reset();
    executeImpl = async (ctx, compacted, opts) => {
      executed.push({ salespersonId: ctx.salespersonId, socket: ctx.socket, jobId: opts.jobId });
      return { messagesSaved: 0 };
    };
    rowMissing.add(REP_A);
    await coordinator._executeClaimedJob(job(JOB_A, REP_A), 60000);
    rowMissing.delete(REP_A);
    await coordinator._executeClaimedJob(job(JOB_A, REP_A), 60000);
    assert('T5 recovery: after the row returns the job executes and completes', executed.length === 1 && writes.some((w) => w.completed && w.jobId === JOB_A));

    // 6: a valid job survives an ordinary reconnect (new socket & generation on the same salesperson session)
    reset();
    const reconnectedSocket = { id: 'sock-after-reconnect' };
    sessA.socket = reconnectedSocket;
    sessA.socketGeneration = 2;
    await coordinator._executeClaimedJob(job(JOB_A, REP_A, { pairedJid: sessA.pairedJid }), 60000);
    assert('T6 valid job runs after reconnect with the new socket', executed[0]?.socket === reconnectedSocket);
    assert('T6 valid job is completed, not failed or quarantined', writes.some((w) => w.completed) && !writes.some((w) => w.retry));
    assert('T6 fence still enforces the job\'s paired JID', writes.some((w) => w.fence && w.paired === sessA.pairedJid));

    // 7: no cross-account writes: every DB write from A's job references only A's job
    reset();
    await coordinator._executeClaimedJob(job(JOB_A, REP_A, { pairedJid: sessA.pairedJid }), 60000);
    const ids = writes.filter((w) => w.jobId).map((w) => w.jobId);
    assert('T7 all writes for A\'s job reference only A\'s job', ids.length > 0 && ids.every((id) => id === JOB_A));
    assert('T7 no executed chunk is attributed to B', executed.every((e) => e.salespersonId === REP_A));
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
