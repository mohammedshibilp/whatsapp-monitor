/**
 * Two-salesperson isolation tests (DB-free).
 *
 * Two salespersons pair through the real BaileysWhatsAppProvider using fake sockets.
 * Verifies, per salesperson:
 *  - each session owns its own socket, session context and event listeners
 *  - messaging-history.set reaches the history pipeline with the correct salespersonId only
 *  - messages.upsert (live) reaches the message pipeline with the correct salespersonId only
 *  - a session that is replaced/cancelled does not disturb the other salesperson
 *
 * Database access is stubbed; no PostgreSQL connection is opened.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');

const db = require('../src/config/db');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const SalespersonModel = require('../src/models/salespersonModel');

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

class FakeSocket {
  constructor(label) {
    this.label = label;
    this.ev = new EventEmitter();
    this.ev.setMaxListeners(100);
    this.closed = false;
  }
  end() {
    this.closed = true;
  }
  async groupMetadata() {
    throw new Error('not used in test');
  }
}

function stubDatabase() {
  // Hermetic: db.query() would otherwise auto-reconnect to the configured database. Every query
  // resolves empty and is recorded so the test can prove no SQL reached a real database.
  db.queryCalls = 0;
  db.query = async () => {
    db.queryCalls++;
    return { rows: [], rowCount: 0 };
  };
  db.withTransaction = async (cb) => ({ result: await cb({ query: db.query }), meta: {} });
  // No DB: report disconnected so lease/durable paths are skipped, and stub persistence writes.
  db.getStatus = () => ({ connected: false });
  WhatsAppSessionModel.upsertSession = async () => ({});
  WhatsAppSessionModel.updateStatus = async () => ({});
  WhatsAppSessionModel.updateSyncStatus = async () => ({});
  WhatsAppSessionModel.markDisconnected = async () => ({});
  WhatsAppSessionModel.findBySalespersonId = async () => null;
  SalespersonModel.update = async () => ({});
  MessageHandler.recoverPendingMediaForSession = async () => ({ recovered: 0 });
}

function buildProvider(storageRoot, sockets) {
  return new BaileysWhatsAppProvider({
    storageRoot,
    initialQRWaitMs: 0,
    versionTimeoutMs: 200,
    fetchVersionFn: async () => ({ version: [2, 3000, 1], isLatest: true }),
    makeSocketFn: () => {
      const s = new FakeSocket(`socket-${sockets.length + 1}`);
      sockets.push(s);
      return s;
    },
    // Paired-looking creds so the flow reaches socket creation without a real device
    useAuthStateFn: async () => ({
      state: { creds: { noiseKey: {}, signedIdentityKey: {}, me: null }, keys: {} },
      saveCreds: async () => {},
      clearSession: async () => {},
      bindSocketIdentity: () => {},
    }),
  });
}

/**
 * T8: initial customer selection (max 3) is decided per salesperson and never blocks the first customers.
 * Uses an in-memory store that mirrors whatsapp_sessions.initial_customer_selection semantics.
 */
async function testInitialSelectionIsolation() {
  const CustomerModel = require('../src/models/customerModel');
  const selectionStore = new Map(); // salespersonId -> selection | null
  const rowExists = new Set(['A', 'B', 'E']);
  const individualsExist = new Set(['E']); // E is an existing salesperson with customers
  const origSel = {
    get: WhatsAppSessionModel.getInitialCustomerSelection,
    claim: WhatsAppSessionModel.claimInitialCustomerSelection,
    replace: WhatsAppSessionModel.replaceInitialCustomerSelection,
    set: WhatsAppSessionModel.setInitialCustomerSelection,
    has: CustomerModel.hasIndividualCustomers,
  };
  WhatsAppSessionModel.getInitialCustomerSelection = async (id) => selectionStore.get(id) || null;
  WhatsAppSessionModel.claimInitialCustomerSelection = async (id, sel) => {
    if (!rowExists.has(id)) return null;
    if (!selectionStore.get(id)) selectionStore.set(id, sel);
    return selectionStore.get(id);
  };
  WhatsAppSessionModel.replaceInitialCustomerSelection = async (id, expected, next) => {
    if (JSON.stringify(selectionStore.get(id)) !== JSON.stringify(expected)) return null;
    selectionStore.set(id, next);
    return next;
  };
  WhatsAppSessionModel.setInitialCustomerSelection = async (id, sel) => selectionStore.set(id, sel);
  CustomerModel.hasIndividualCustomers = async (id) => individualsExist.has(id);

  const MH = MessageHandler;
  const entry = (jid, ts) => ({ rawMsg: { key: { remoteJid: jid } }, ts });
  const state = () => ({ lidToPn: new Map(), pnToLid: new Map() });
  const kept = (rows) => rows.map((r) => r.rawMsg.key.remoteJid);
  try {
    // A: first chunk has 5 individuals -> exactly the 3 most recent are kept
    const aChunk = [entry('a1@s.whatsapp.net', 5), entry('a2@s.whatsapp.net', 4), entry('a3@s.whatsapp.net', 3), entry('a4@s.whatsapp.net', 2), entry('a5@s.whatsapp.net', 1)];
    const aKept = await MH._applyInitialCustomerLimit('A', aChunk, state());
    assert('T8 first salesperson: the 3 most recent individuals are imported', JSON.stringify(kept(aKept)) === JSON.stringify(['a1@s.whatsapp.net', 'a2@s.whatsapp.net', 'a3@s.whatsapp.net']), JSON.stringify(kept(aKept)));

    // B: a fresh salesperson is NOT affected by A's selection and still gets its own first customers
    const bChunk = [entry('b1@s.whatsapp.net', 9), entry('b2@s.whatsapp.net', 8)];
    const bKept = await MH._applyInitialCustomerLimit('B', bChunk, state());
    assert('T8 second salesperson: its own first customers are not blocked by A', kept(bKept).length === 2, JSON.stringify(kept(bKept)));
    assert('T8 selections are stored per salesperson', selectionStore.get('A')?.selectedJids?.length === 3 && selectionStore.get('B')?.selectedJids?.length === 2);

    // A later chunk for A with a new individual is excluded (A's cap is already filled)
    const aLater = await MH._applyInitialCustomerLimit('A', [entry('a9@s.whatsapp.net', 99), entry('a1@s.whatsapp.net', 50)], state());
    assert('T8 A stays capped at 3: a new individual is excluded, a selected one is kept', JSON.stringify(kept(aLater)) === JSON.stringify(['a1@s.whatsapp.net']), JSON.stringify(kept(aLater)));

    // Existing salesperson with customers is never limited
    const eChunk = [entry('e1@s.whatsapp.net', 3), entry('e2@s.whatsapp.net', 2), entry('e3@s.whatsapp.net', 1), entry('e4@s.whatsapp.net', 0)];
    const eKept = await MH._applyInitialCustomerLimit('E', eChunk, state());
    assert('T8 existing salesperson keeps all history (no limit)', eKept.length === 4);

    // Missing whatsapp_sessions row: a retryable error, never a silent drop
    let zErr = null;
    try {
      await MH._applyInitialCustomerLimit('Z', [entry('z1@s.whatsapp.net', 1)], state());
    } catch (e) {
      zErr = e;
    }
    assert('T8 missing session row raises a retryable error (no silent drop)', zErr?.code === 'INITIAL_SELECTION_SESSION_ROW_MISSING');
  } catch (err) {
    failed++;
    console.error('  [FAIL] T8 unexpected error:', err);
  } finally {
    WhatsAppSessionModel.getInitialCustomerSelection = origSel.get;
    WhatsAppSessionModel.claimInitialCustomerSelection = origSel.claim;
    WhatsAppSessionModel.replaceInitialCustomerSelection = origSel.replace;
    WhatsAppSessionModel.setInitialCustomerSelection = origSel.set;
    CustomerModel.hasIndividualCustomers = origSel.has;
  }
}

async function run() {
  stubDatabase();
  await testInitialSelectionIsolation();

  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-two-rep-'));
  const sockets = [];
  const provider = buildProvider(storageRoot, sockets);

  // Capture pipeline entry points (history + live) with the context each call receives
  const historyCalls = [];
  const liveCalls = [];
  const origHistory = MessageHandler.acceptDurableHistoryChunk;
  const origLive = MessageHandler.handleMessagesUpsert;
  MessageHandler.acceptDurableHistoryChunk = async (ctx, data) => {
    historyCalls.push({ salespersonId: ctx.salespersonId, socket: ctx.socket, count: data?.messages?.length || 0 });
    return { accepted: true };
  };
  MessageHandler.handleMessagesUpsert = async (ctx, upsert) => {
    liveCalls.push({ salespersonId: ctx.salespersonId, type: upsert.type, count: upsert.messages.length });
    return [];
  };

  const repA = { id: '11111111-1111-4111-8111-111111111111', name: 'Rep A', phone_number: '+10000000001', is_active: true };
  const repB = { id: '22222222-2222-4222-8222-222222222222', name: 'Rep B', phone_number: '+10000000002', is_active: true };

  try {
    // ---- Pair both salespersons (sockets are created independently) -------------------------
    await provider.initiateConnection(repA);
    await provider.initiateConnection(repB);

    assert('T1 each salesperson gets its own socket', sockets.length === 2 && sockets[0] !== sockets[1]);
    const ctxA = provider.activeSessions.get(repA.id);
    const ctxB = provider.activeSessions.get(repB.id);
    assert('T1 each salesperson has a distinct session context', Boolean(ctxA && ctxB && ctxA !== ctxB));
    assert('T1 session contexts bind the matching socket', ctxA?.socket === sockets[0] && ctxB?.socket === sockets[1]);

    // Bring both sessions to 'open' (Connected) through the real connection.update handler
    for (const [rep, sock] of [[repA, sockets[0]], [repB, sockets[1]]]) {
      sock.ev.emit('connection.update', { connection: 'open' });
    }
    await new Promise((r) => setImmediate(r));
    assert('T2 both salespersons reach Connected', ctxA.status === 'Connected' && ctxB.status === 'Connected');

    // ---- Independent history synchronization ----------------------------------------------
    const historyPayload = (n) => ({
      syncType: 2, // RECENT
      progress: 100,
      messages: Array.from({ length: n }, (_, i) => ({ key: { id: `H${n}_${i}`, remoteJid: `91${n}${i}@s.whatsapp.net` }, messageTimestamp: 1 })),
      contacts: [],
      chats: [],
    });
    sockets[1].ev.emit('messaging-history.set', historyPayload(2));
    await new Promise((r) => setImmediate(r));
    assert(
      'T3 history from salesperson B is routed only to B',
      historyCalls.length === 1 && historyCalls[0].salespersonId === repB.id && historyCalls[0].count === 2,
      JSON.stringify(historyCalls)
    );

    sockets[0].ev.emit('messaging-history.set', historyPayload(3));
    await new Promise((r) => setImmediate(r));
    assert(
      'T3 history from salesperson A is routed only to A',
      historyCalls.length === 2 && historyCalls[1].salespersonId === repA.id && historyCalls[1].count === 3,
      JSON.stringify(historyCalls)
    );
    assert(
      'T3 history handler receives the socket owned by the same salesperson',
      historyCalls[0].socket === sockets[1] && historyCalls[1].socket === sockets[0]
    );

    // ---- Independent live messages --------------------------------------------------------
    const liveMsg = (id) => ({ key: { id, remoteJid: '9100000000@s.whatsapp.net', fromMe: false }, messageTimestamp: Date.now() / 1000, message: { conversation: 'hi' } });
    sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [liveMsg('L_B')] });
    sockets[0].ev.emit('messages.upsert', { type: 'notify', messages: [liveMsg('L_A1'), liveMsg('L_A2')] });
    await new Promise((r) => setImmediate(r));
    assert(
      'T4 live messages reach the pipeline with the owning salesperson ID',
      liveCalls.length === 2 &&
        liveCalls[0].salespersonId === repB.id && liveCalls[0].type === 'notify' && liveCalls[0].count === 1 &&
        liveCalls[1].salespersonId === repA.id && liveCalls[1].type === 'notify' && liveCalls[1].count === 2,
      JSON.stringify(liveCalls)
    );

    // ---- Session state isolation: history of one does not alter the other's sync status ------
    assert('T5 salesperson A sync state is independent of B', ctxA.historySyncCompleted === false && ctxB.historySyncCompleted === false);

    // ---- Replacing A's session (explicit reset / Refresh QR) must not disturb B ---------------
    // A Connected session is returned as-is by initiateConnection, so an explicit reset is the replacement path.
    const oldASocket = sockets[0];
    await provider.initiateConnection(repA, { forceReset: true });
    const newASocket = sockets[2];
    assert('T6 explicit reset of A creates a new socket for A only', Boolean(newASocket) && provider.activeSessions.get(repB.id) === ctxB);
    assert('T6 A\'s old socket is disposed', oldASocket.closed === true && provider.activeSessions.get(repA.id).socket !== oldASocket);

    // Old socket events are stale and must not be routed anywhere
    const beforeStale = historyCalls.length + liveCalls.length;
    oldASocket.ev.emit('messages.upsert', { type: 'notify', messages: [liveMsg('STALE')] });
    oldASocket.ev.emit('messaging-history.set', historyPayload(1));
    await new Promise((r) => setImmediate(r));
    assert('T6 stale socket events are ignored', historyCalls.length + liveCalls.length === beforeStale);

    // B still receives its own events after A was replaced
    sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [liveMsg('L_B2')] });
    await new Promise((r) => setImmediate(r));
    assert(
      'T6 B keeps receiving live messages after A is replaced',
      liveCalls[liveCalls.length - 1].salespersonId === repB.id
    );

    // ---- T7: DB state writes after a session reset must reflect the NEW session ----------------
    // Drive A's version counter up on the old session, then reset. The new session must still be
    // persisted (its stateVersion must not be behind the per-salesperson queue's latest version).
    const dbWrites = [];
    WhatsAppSessionModel.upsertSession = async (row) => {
      dbWrites.push({ salespersonId: row.salespersonId, status: row.status });
      return {};
    };
    const repC = { id: '33333333-3333-4333-8333-333333333333', name: 'Rep C', phone_number: '+10000000003', is_active: true };
    // Rep C: first pairing, then an explicit reset (the same flow a re-paired salesperson takes)
    await provider.initiateConnection(repC);
    const cSock1 = sockets[sockets.length - 1];
    for (let i = 0; i < 6; i++) {
      cSock1.ev.emit('connection.update', { connection: i % 2 ? 'close' : 'open', lastDisconnect: undefined });
      await new Promise((r) => setImmediate(r));
    }
    dbWrites.length = 0;
    await provider.initiateConnection(repC, { forceReset: true });
    await new Promise((r) => setTimeout(r, 20));
    const ctxCNew = provider.activeSessions.get(repC.id);
    const cWrites = dbWrites.filter((w) => w.salespersonId === repC.id);
    assert(
      'T7 DB status is persisted for the reset session (not dropped as stale)',
      cWrites.length > 0 && cWrites[cWrites.length - 1].status === ctxCNew.status,
      JSON.stringify({ cWrites, live: ctxCNew.status, queueVersion: provider.dbSyncQueues.get(repC.id)?.latestVersion, sessVersion: ctxCNew.stateVersion })
    );
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    MessageHandler.acceptDurableHistoryChunk = origHistory;
    MessageHandler.handleMessagesUpsert = origLive;
    for (const sess of provider.activeSessions.values()) {
      sess.cancelled = true;
      sess.socket?.end?.();
    }
    fs.rmSync(storageRoot, { recursive: true, force: true });
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
