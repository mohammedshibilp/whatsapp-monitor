/**
 * Phase 11G.2 socket lifecycle regression tests (DB-free).
 *
 * Covers:
 *  - session_snapshot diagnostics keep false/zero values and never log identifiers
 *  - repeated connect requests are idempotent only for genuinely healthy sockets
 *  - explicit reset and non-healthy reconnects still tear the old socket down
 *  - recoverSession joins an in-flight connect instead of skipping silently (no deadlock)
 *  - stale sockets do not reach the live message pipeline
 *  - two salesperson accounts own independent sockets and generations
 *  - startup recovery summary counts and safe skip reasons
 *
 * No PostgreSQL connection is opened; all database-facing calls are stubbed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');

process.env.PERF_DIAGNOSTICS = 'true';

// Stub the live spool module used by session_snapshot (in-memory only, no disk access)
const spoolPath = require.resolve('../src/services/whatsapp/LiveMessageSpool');
require.cache[spoolPath] = {
  id: spoolPath,
  filename: spoolPath,
  loaded: true,
  exports: { getLiveSpool: () => ({ countPending: () => 0 }) },
};

const db = require('../src/config/db');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');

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

const PHONE_A = '15550000001';
const PHONE_B = '15550000002';
const REP_A = { id: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Rep A', phone_number: PHONE_A, is_active: true };
const REP_B = { id: '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Rep B', phone_number: PHONE_B, is_active: true };

class FakeSocket {
  constructor(label) {
    this.label = label;
    this.ev = new EventEmitter();
    this.ev.setMaxListeners(100);
    this.ev.isBuffering = () => false;
    this.ws = { isOpen: false, isClosing: false, isClosed: false };
    this.closed = false;
  }
  end() {
    this.closed = true;
  }
  open() {
    this.ws.isOpen = true;
    this.ev.emit('connection.update', { connection: 'open' });
  }
}

function stubEnvironment() {
  db.query = async () => ({ rows: [], rowCount: 0 });
  db.withTransaction = async (cb) => ({ result: await cb({ query: db.query }), meta: {} });
  db.getStatus = () => ({ connected: false });
  WhatsAppSessionModel.upsertSession = async () => ({});
  WhatsAppSessionModel.updateStatus = async () => ({});
  WhatsAppSessionModel.updateSyncStatus = async () => ({});
  WhatsAppSessionModel.markDisconnected = async () => ({});
  WhatsAppSessionModel.findBySalespersonId = async () => null;
  WhatsAppAuthModel.hasCredentials = async () => false;
  SalespersonModel.update = async () => ({});
  MessageHandler.recoverPendingMediaForSession = async () => ({ recovered: 0 });
  MessageHandler.startLiveSpoolReplay = () => {};
  durableSyncCoordinator.recoverOnStartup = async () => {};
}

function buildProvider(sockets, { paired = () => false, recoveryPendingWaitMs } = {}) {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase11g2-'));
  return new BaileysWhatsAppProvider({
    storageRoot,
    recoveryPendingWaitMs,
    initialQRWaitMs: 0,
    versionTimeoutMs: 200,
    fetchVersionFn: async () => ({ version: [2, 3000, 1], isLatest: true }),
    makeSocketFn: () => {
      const s = new FakeSocket(`socket-${sockets.length + 1}`);
      sockets.push(s);
      return s;
    },
    useAuthStateFn: async (_dir, _x, salespersonId) => ({
      state: {
        creds: { noiseKey: {}, signedIdentityKey: {}, me: paired(salespersonId) ? { id: `${salespersonId}@s.whatsapp.net` } : null },
        keys: {},
      },
      saveCreds: async () => {},
      clearSession: async () => {},
      bindSocketIdentity: () => {},
    }),
  });
}

/** Captures [LiveDiag] JSON payloads emitted while fn runs. */
function captureDiag(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => {
    const text = args.map(String).join(' ');
    if (text.startsWith('[LiveDiag] ')) lines.push(JSON.parse(text.slice('[LiveDiag] '.length)));
    else orig(...args);
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = orig;
    })
    .then(() => lines);
}

async function testDiagnostics() {
  console.log('\n  [Diagnostics]');
  const sockets = [];
  const provider = buildProvider(sockets);
  await provider.initiateConnection(REP_A);
  const ctx = provider.activeSessions.get(REP_A.id);

  const live = await captureDiag(() => provider._collectLiveDiagnostics());
  const snap = live.find((l) => l.event === 'session_snapshot');
  assert('snapshot emitted for active session', Boolean(snap));
  assert('socketPresent true when socket exists', snap?.socketPresent === true);
  assert('transportState is unknown-but-present (not open yet)', snap?.transportState === 'unknown', snap?.transportState);
  assert('isBuffering false is preserved', snap?.isBuffering === false);
  assert('listenerRegistered true after binding', snap?.listenerRegistered === true);
  assert('pendingConnection false is preserved', snap?.pendingConnection === false);
  assert('connectionGeneration 1 is preserved', snap?.connectionGeneration === 1);
  assert('lastUpsertAgeMs absent before any upsert (never invented)', snap?.lastUpsertAgeMs === undefined);

  // Socket detached: false/zero must still be emitted, not dropped
  provider.disposeSocket(ctx);
  const detached = (await captureDiag(() => provider._collectLiveDiagnostics())).find((l) => l.event === 'session_snapshot');
  assert('socketPresent false is preserved when socket is detached', detached?.socketPresent === false);
  assert('transportState reports no_socket', detached?.transportState === 'no_socket');
  assert('listenerRegistered false is preserved after dispose', detached?.listenerRegistered === false);

  // Privacy: no phone numbers, JIDs or raw ids in any diagnostic line
  const serialized = JSON.stringify([snap, detached]);
  assert('diagnostics never contain phone numbers or JIDs', !serialized.includes(PHONE_A) && !serialized.includes('@s.whatsapp'));
  assert('diagnostics never contain the raw salesperson id', !serialized.includes(REP_A.id));
  provider.activeSessions.delete(REP_A.id);
}

async function testRepeatedConnectIsIdempotent() {
  console.log('\n  [Repeated connect]');
  const sockets = [];
  const provider = buildProvider(sockets);
  await provider.initiateConnection(REP_A);
  sockets[0].open();
  assert('healthy session reports healthy', provider._isHealthySession(provider.activeSessions.get(REP_A.id)) === true);

  const again = await provider.initiateConnection(REP_A);
  assert('repeated connect returns Connected', again.success === true && again.status === 'Connected');
  assert('repeated connect does not spawn a second socket', sockets.length === 1, `sockets=${sockets.length}`);
  assert('repeated connect does not close the healthy socket', sockets[0].closed === false);

  // Status says Connected but the transport is dead: must NOT be trusted, reconnect path runs
  sockets[0].ws.isOpen = false;
  await provider.initiateConnection(REP_A);
  assert('non-open transport is not treated as healthy (reconnect path)', sockets.length === 2, `sockets=${sockets.length}`);
  assert('stale socket was disposed during reconnect', sockets[0].closed === true);
  provider.activeSessions.delete(REP_A.id);
}

async function testExplicitResetAlwaysReplaces() {
  console.log('\n  [Explicit reset]');
  const sockets = [];
  const provider = buildProvider(sockets);
  await provider.initiateConnection(REP_A);
  sockets[0].open();
  await provider.initiateConnection(REP_A, { forceReset: true });
  assert('explicit reset spawns a new socket even when healthy', sockets.length === 2, `sockets=${sockets.length}`);
  assert('explicit reset disposes the previous socket', sockets[0].closed === true);
  assert('explicit reset installs a new session context (old context is fenced by identity)', provider.activeSessions.get(REP_A.id) !== undefined && sockets[0].closed === true);
  provider.activeSessions.delete(REP_A.id);
}

async function testPendingRecoveryJoinsInFlightConnect() {
  console.log('\n  [Pending recovery]');
  const sockets = [];
  const provider = buildProvider(sockets);
  const pendingConnect = provider.initiateConnection(REP_A);
  const outcome = await Promise.race([
    provider._recoverSessionDetailed(REP_A),
    new Promise((resolve) => setTimeout(() => resolve({ outcome: 'DEADLOCK' }), 2000)),
  ]);
  await pendingConnect;
  assert('recovery with in-flight connect does not deadlock', outcome.outcome !== 'DEADLOCK');
  assert('recovery reports the in-flight connect as pending (not connected)', outcome.outcome === 'pending', JSON.stringify(outcome));
  assert('recovery does not create a duplicate socket', sockets.length === 1, `sockets=${sockets.length}`);
  provider.activeSessions.delete(REP_A.id);
}

async function testStaleSocketCannotDeliverLive() {
  console.log('\n  [Stale sockets]');
  const sockets = [];
  const provider = buildProvider(sockets);
  const delivered = [];
  const origUpsert = MessageHandler.handleMessagesUpsert;
  MessageHandler.handleMessagesUpsert = async (ctx) => {
    delivered.push(ctx.salespersonId);
    return [];
  };
  try {
    await provider.initiateConnection(REP_A);
    const oldSocket = sockets[0];
    const oldGen = provider.activeSessions.get(REP_A.id).socketGeneration;
    await provider.initiateConnection(REP_A, { forceReset: true });
    const current = provider.activeSessions.get(REP_A.id);

    oldSocket.ev.emit('messages.upsert', { type: 'notify', messages: [] });
    assert('old socket upsert is not delivered after reset', delivered.length === 0, `delivered=${delivered.length}`);
    assert('old socket is rejected by generation/socket fence', provider.isCurrentSocket(current, oldSocket, oldGen) === false);

    current.socket.ev.emit('messages.upsert', { type: 'notify', messages: [] });
    assert('current socket upsert is delivered', delivered.length === 1 && delivered[0] === REP_A.id);
    provider.activeSessions.delete(REP_A.id);
  } finally {
    MessageHandler.handleMessagesUpsert = origUpsert;
  }
}

async function testTwoAccountIsolation() {
  console.log('\n  [Two-account isolation]');
  const sockets = [];
  const provider = buildProvider(sockets);
  const delivered = [];
  const origUpsert = MessageHandler.handleMessagesUpsert;
  MessageHandler.handleMessagesUpsert = async (ctx) => {
    delivered.push(ctx.salespersonId);
    return [];
  };
  try {
    await provider.initiateConnection(REP_A);
    await provider.initiateConnection(REP_B);
    sockets[0].open();
    sockets[1].open();
    const ctxA = provider.activeSessions.get(REP_A.id);
    const ctxB = provider.activeSessions.get(REP_B.id);
    assert('each account owns a distinct socket', ctxA.socket !== ctxB.socket && sockets.length === 2);
    assert('each account has its own generation counter', ctxA.socketGeneration === 1 && ctxB.socketGeneration === 1);

    await provider.initiateConnection(REP_A, { forceReset: true });
    const ctxB2 = provider.activeSessions.get(REP_B.id);
    assert('resetting A does not touch B socket', ctxB2 === ctxB && ctxB.socket === sockets[1] && sockets[1].closed === false);
    assert('resetting A keeps B listeners registered', ctxB.listenerRegistered === true);

    sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [] });
    assert('B live upsert is routed only to B', delivered.length === 1 && delivered[0] === REP_B.id, JSON.stringify(delivered));

    const snaps = (await captureDiag(() => provider._collectLiveDiagnostics())).filter((l) => l.event === 'session_snapshot');
    assert('snapshot reports both accounts independently', snaps.length === 2 && snaps.every((s) => s.socketPresent === true));
    provider.activeSessions.clear();
  } finally {
    MessageHandler.handleMessagesUpsert = origUpsert;
  }
}

async function testBoundedPendingRecovery() {
  console.log('\n  [Bounded pending recovery]');
  const sockets = [];
  const provider = buildProvider(sockets, { paired: (id) => id === REP_B.id, recoveryPendingWaitMs: 50 });
  WhatsAppAuthModel.hasCredentials = async () => true;
  // A stalled connect that never settles (e.g. a hung database call inside initiate)
  provider.pendingConnections.set(REP_A.id, new Promise(() => {}));

  const started = Date.now();
  const stalled = await provider._recoverSessionDetailed(REP_A);
  const elapsed = Date.now() - started;
  assert('stalled in-flight connect is bounded by recoveryPendingWaitMs', elapsed < 1000, `elapsed=${elapsed}ms`);
  assert('stalled in-flight connect is reported pending, never connected', stalled.outcome === 'pending' && stalled.reason === 'pending_connect_wait_timeout', JSON.stringify(stalled));
  assert('timeout does not cancel the underlying in-flight connect', provider.pendingConnections.has(REP_A.id));
  assert('timeout does not spawn a duplicate socket for the stalled account', sockets.length === 0, `sockets=${sockets.length}`);

  const other = await provider._recoverSessionDetailed(REP_B);
  assert('a stalled account does not block the next account', other.outcome === 'pending' && sockets.length === 1, JSON.stringify(other));
  provider.pendingConnections.delete(REP_A.id);
  provider.activeSessions.clear();
}

async function testStartupRecoverySummary() {
  console.log('\n  [Startup recovery summary]');
  const sockets = [];
  const provider = buildProvider(sockets, { paired: (id) => id === REP_A.id });
  const REP_C_ID = '33333333-cccc-4ccc-8ccc-cccccccccccc';
  // A and B have stored credentials (B is unpaired); C has none at all
  WhatsAppAuthModel.hasCredentials = async (id) => id !== REP_C_ID;
  WhatsAppSessionModel.findActiveSessions = async () => [
    { salesperson_id: REP_A.id, salesperson_name: REP_A.name, salesperson_phone: PHONE_A, salesperson_is_active: true, salesperson_found: true, salesperson_not_deleted: true },
    { salesperson_id: REP_B.id, salesperson_name: REP_B.name, salesperson_phone: PHONE_B, salesperson_is_active: true, salesperson_found: true, salesperson_not_deleted: true },
    { salesperson_id: '33333333-cccc-4ccc-8ccc-cccccccccccc', salesperson_name: 'Rep C', salesperson_phone: '15550000003', salesperson_is_active: true, salesperson_found: true, salesperson_not_deleted: true },
  ];
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => {
    const text = args.map(String).join(' ');
    lines.push(text);
    origLog(...args);
  };
  let result;
  try {
    result = await provider.recoverAllSessions();
  } finally {
    console.log = origLog;
  }
  assert('summary eligible/attempted counts', result.eligible === 3 && result.attempted === 3, JSON.stringify(result));
  assert('paired account is pending until open (not connected)', result.pending === 1 && result.connected === 0, JSON.stringify(result));
  assert('unpaired account is skipped with safe reason', result.skipReasons.unpaired_credentials === 1, JSON.stringify(result.skipReasons));
  assert('account without credentials is skipped with safe reason', result.skipReasons.no_credentials === 1, JSON.stringify(result.skipReasons));
  assert('recovered counts sockets started (connected + pending)', result.recovered === 1 && result.total === 3);
  assert('one independent socket for the paired account only', sockets.length === 1);

  const summaryLine = lines.find((l) => l.includes('Startup recovery summary')) || '';
  assert('summary log line is present', summaryLine.length > 0);
  assert('summary log contains no phone numbers or ids', !summaryLine.includes(PHONE_A) && !summaryLine.includes(REP_A.id));
  provider.activeSessions.clear();
}

async function main() {
  stubEnvironment();
  await testDiagnostics();
  await testRepeatedConnectIsIdempotent();
  await testExplicitResetAlwaysReplaces();
  await testPendingRecoveryJoinsInFlightConnect();
  await testStaleSocketCannotDeliverLive();
  await testTwoAccountIsolation();
  await testBoundedPendingRecovery();
  await testStartupRecoverySummary();

  console.log(`\nPhase 11G.2 socket lifecycle tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error('Phase 11G.2 test crashed:', err);
  process.exit(1);
});
