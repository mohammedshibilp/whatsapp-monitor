/**
 * Phase 12E/F (DB-free): accurate sync states, the delayed-history status after 30s, timer teardown and
 * stale-write guards. Uses stubbed timers and sockets; no database is touched.
 */
const fs = require('fs');
const path = require('path');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

let passed = 0;
let failed = 0;
function assert(name, cond) {
  if (cond) { passed++; console.log(`  [PASS] ${name}`); } else { failed++; console.log(`  [FAIL] ${name}`); }
}

const provider = Object.create(BaileysWhatsAppProvider.prototype);
const bus = MessageHandler.getEventBus();
const statuses = [];
const onStatus = (evt) => statuses.push(evt.syncStatus);
bus.on('connection:status', onStatus);

// --- 1. Diagnostics only: no manual flush at open --------------------------------
{
  let flushes = 0;
  const session = { socket: { ev: { isBuffering: () => true, flush: () => flushes++ } } };
  provider._logBufferStateAtOpen(session, 'sp-test');
  assert('open-time buffer diagnostic never flushes Baileys events', flushes === 0);
  let threw = false;
  try { provider._logBufferStateAtOpen({ socket: null }, 'sp-test'); } catch { threw = true; }
  assert('buffer diagnostic never throws without a socket', !threw);
}

// --- 2. Delayed status after 30 seconds without history ---------------------------
{
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const captured = [];
  const cleared = [];
  global.setTimeout = (fn, ms) => {
    const handle = { fn, ms, unref() {} };
    captured.push(handle);
    return handle;
  };
  global.clearTimeout = (h) => cleared.push(h);
  try {
    const sessionNoHistory = { status: 'Connected', syncStatus: 'Waiting for history' };
    provider._armDelayedHistoryStatus(sessionNoHistory, 'sp-test');
    assert('delayed-status timer is armed for 30000 ms', captured.length === 1 && captured[0].ms === 30000);
    captured[0].fn();
    assert(
      'no history after 30s emits "Waiting for history (delayed)"',
      sessionNoHistory.syncStatus === 'Waiting for history (delayed)' && statuses.includes('Waiting for history (delayed)')
    );

    const sessionWithHistory = { status: 'Connected', syncStatus: 'Waiting for history', historyReceivedAt: Date.now() };
    provider._armDelayedHistoryStatus(sessionWithHistory, 'sp-test');
    const before = statuses.length;
    captured[captured.length - 1].fn();
    assert('history already received suppresses the delayed status', statuses.length === before);

    // Teardown clears both timers (disconnect, socket replacement, shutdown)
    const torn = { historyDelayTimer: { id: 'd' }, historyTimer: { id: 'h' } };
    provider._clearHistoryTimers(torn);
    assert('teardown clears both history timers and nulls them',
      cleared.some((h) => h.id === 'd') && cleared.some((h) => h.id === 'h') && torn.historyDelayTimer === null && torn.historyTimer === null);

    // A stale callback from a replaced/torn-down session must not write status
    const replaced = { status: 'Connected', syncStatus: 'Waiting for history', cancelled: true };
    const beforeStale = statuses.length;
    provider._setSyncStatus(replaced, 'Waiting for history (delayed)', 'sp-test');
    assert('cancelled (replaced/torn-down) session cannot overwrite status', statuses.length === beforeStale && replaced.syncStatus === 'Waiting for history');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
}

// --- 3. Status transitions are emitted once per change ----------------------------
{
  const session = { status: 'Connected', syncStatus: 'Waiting for history' };
  const before = statuses.length;
  provider._setSyncStatus(session, 'Receiving history', 'sp-test');
  provider._setSyncStatus(session, 'Receiving history', 'sp-test');
  assert('duplicate status is not re-emitted', statuses.length === before + 1 && session.syncStatus === 'Receiving history');
}

// --- 4. Misleading literal removed from production code -----------------------------
{
  const root = path.join(__dirname, '..', 'src', 'services', 'whatsapp');
  const hits = ['BaileysWhatsAppProvider.js', 'MessageHandler.js', 'ConnectionManager.js'].filter((f) =>
    fs.readFileSync(path.join(root, f), 'utf8').includes('Initial sync pending')
  );
  assert('no "Initial sync pending" literal remains in sync-status code', hits.length === 0);
}

bus.off('connection:status', onStatus);
console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
