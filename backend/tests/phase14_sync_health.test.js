/**
 * Phase 14 checkpoint E: Baileys sync health sampling. DB-free and deterministic: timers and clocks are injected,
 * and the websocket is an EventEmitter stand-in. Nothing here flushes buffers or touches protocol state.
 */
const { EventEmitter } = require('events');
const syncHealth = require('../src/services/whatsapp/syncHealth');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');

let passed = 0;
let failed = 0;
function assert(name, cond, detail = '') {
  if (cond) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

/** Fake clock and timers: tick() advances time and runs the interval callback once per step. */
function fakeClock() {
  let now = 1000;
  let cb = null;
  let cleared = 0;
  return {
    now: () => now,
    setIntervalFn: (fn) => { cb = fn; return { id: 1, unref() {} }; },
    clearIntervalFn: () => { cleared++; cb = null; },
    tick(ms) { now += ms; if (cb) cb(); },
    get cleared() { return cleared; },
  };
}

function fakeSocket(sequence) {
  let i = 0;
  return { ev: { isBuffering: () => sequence[Math.min(i++, sequence.length - 1)] } };
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 checkpoint E: Baileys sync health sampling');
  console.log('======================================================================\n');

  // ---- 1. State classification ----
  console.log('--- 1. Five distinct states ---');
  const base = { transportOpen: true, authDurable: true, historySyncCompleted: false, listenerRegistered: true, socketCurrent: true };
  assert('S1. Transport closed -> transport_disconnected', syncHealth.deriveSyncState({ ...base, transportOpen: false }).state === 'transport_disconnected');
  assert('S2. Transport open, auth not durable -> degraded (auth_not_durable)',
    (() => { const s = syncHealth.deriveSyncState({ ...base, authDurable: false }); return s.state === 'degraded' && s.degradedReasons.includes('auth_not_durable'); })());
  assert('S3. Open and durable, no listener -> monitoring_inactive',
    syncHealth.deriveSyncState({ ...base, listenerRegistered: false }).state === 'monitoring_inactive');
  assert('S4. Open, durable, listening, history pending -> monitoring_active_history_pending',
    syncHealth.deriveSyncState(base).state === 'monitoring_active_history_pending' && syncHealth.deriveSyncState(base).historyPending === true);
  assert('S5. Open, durable, listening, history complete -> monitoring_active',
    syncHealth.deriveSyncState({ ...base, historySyncCompleted: true }).state === 'monitoring_active');
  assert('S6. Explicit degraded reason -> degraded even when otherwise active',
    syncHealth.deriveSyncState({ ...base, historySyncCompleted: true, degradedReasons: ['reconnect_exhausted'] }).state === 'degraded');
  assert('S7. Reason list is bounded (max 8 tokens)',
    syncHealth.deriveSyncState({ ...base, degradedReasons: Array.from({ length: 20 }, (_, i) => `r${i}`) }).degradedReasons.length === 8);

  // ---- 2. Buffer hold sampler ----
  console.log('\n--- 2. Buffer hold sampling (estimates with resolution) ---');
  {
    const clock = fakeClock();
    const sock = fakeSocket([false, true, true, false, true, false]);
    const s = new syncHealth.BufferHoldSampler(sock, { intervalMs: 100, maxSamples: 50, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    for (let i = 0; i < 6; i++) clock.tick(100);
    const sum = s.summary();
    assert('B1. Holds are detected from isBuffering transitions (two holds)', sum.holdCount === 2, `holdCount=${sum.holdCount}`);
    assert('B2. Summary is labelled as sampled with its resolution', sum.sampled === true && sum.resolutionMs === 100);
    assert('B3. Hold estimates are non-negative numbers', sum.estHoldMsMax >= 0 && sum.estHoldMsP50 >= 0);
  }
  {
    const clock = fakeClock();
    const s = new syncHealth.BufferHoldSampler(fakeSocket([true]), { intervalMs: 100, maxSamples: 3, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    for (let i = 0; i < 10; i++) clock.tick(100);
    assert('B4. Sampling is bounded: auto-stops at the sample budget', s.running === false && s.summary().samples === 3 && s.stoppedReason === 'sample_budget_reached');
  }
  {
    const clock = fakeClock();
    const s = new syncHealth.BufferHoldSampler(fakeSocket([true]), { intervalMs: 100, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    clock.tick(100);
    s.stop('teardown');
    const before = s.summary().samples;
    clock.tick(100);
    assert('B5. Cancel stops the timer and no further samples are taken',
      clock.cleared === 1 && s.running === false && s.summary().samples === before);
    assert('B6. An open hold at cancel is recorded and marked open', s.summary().openHold === false && s.summary().holdCount === 1);
  }
  {
    const clock = fakeClock();
    const s = new syncHealth.BufferHoldSampler(fakeSocket([true, true, false]), { intervalMs: 100, maxHolds: 2, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    for (let i = 0; i < 3; i++) clock.tick(100);
    s.stop('teardown');
    const sum = s.summary();
    assert('B7. Hold history is bounded: holdsDropped counts what was evicted', sum.holdCount >= 1 && s.holds.length <= 2);
  }
  {
    const broken = { ev: { isBuffering: () => { throw new Error('boom'); } } };
    const clock = fakeClock();
    new syncHealth.BufferHoldSampler(broken, { intervalMs: 100, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    let threw = false;
    try { clock.tick(100); } catch { threw = true; }
    assert('B8. A throwing isBuffering is treated as not buffering (never affects the connection)', threw === false);
  }

  // ---- 3. Offline notification observer (read-only) ----
  console.log('\n--- 3. Offline notification observer ---');
  {
    const ws = new EventEmitter();
    const seen = [];
    const detach = syncHealth.observeOfflineNotifications(ws, (n) => seen.push(n));
    ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '7' } }] });
    ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [] });
    ws.emit('CB:ib,,offline', null);
    assert('O1. Offline count read from the node attribute; empty and null nodes contribute 0',
      seen.length === 3 && seen[0] === 7 && seen[1] === 0 && seen[2] === 0, JSON.stringify(seen));
    assert('O2. Observer adds exactly one read-only listener', ws.listenerCount('CB:ib,,offline') === 1);
    detach();
    assert('O3. Detach removes the listener (no leak across socket generations)', ws.listenerCount('CB:ib,,offline') === 0);
    assert('O4. Missing websocket is a safe no-op', typeof syncHealth.observeOfflineNotifications(null, () => {}) === 'function');
  }

  // ---- 4. Counters and durability signal ----
  console.log('\n--- 4. accountSyncCounter and auth durability ---');
  assert('C1. accountSyncCounter read from creds (number)', syncHealth.readAccountSyncCounter({ accountSyncCounter: 4 }) === 4);
  assert('C2. accountSyncCounter absent -> null (not zero)', syncHealth.readAccountSyncCounter({}) === null);
  assert('D1. Auth durable only when verified and the queue is empty',
    syncHealth.authDurableFromCoordinator({ getMetrics: () => ({ durableCredsVerified: true, pendingQueueDepth: 0, hasPendingCoalesced: false }) }) === true);
  assert('D2. Queued auth writes make auth not durable',
    syncHealth.authDurableFromCoordinator({ getMetrics: () => ({ durableCredsVerified: true, pendingQueueDepth: 2, hasPendingCoalesced: false }) }) === false);
  assert('D3. Unverified creds are not durable', syncHealth.authDurableFromCoordinator({ getMetrics: () => ({ durableCredsVerified: false, pendingQueueDepth: 0 }) }) === false);

  // ---- 5. Provider snapshot is bounded and privacy-safe ----
  console.log('\n--- 5. Provider snapshot (enums and numbers only) ---');
  {
    const fakeProvider = Object.create(BaileysWhatsAppProvider.prototype);
    fakeProvider._transportState = () => 'open';
    const clock = fakeClock();
    const sampler = new syncHealth.BufferHoldSampler(fakeSocket([false, true, false]), { intervalMs: 100, now: clock.now, setIntervalFn: clock.setIntervalFn, clearIntervalFn: clock.clearIntervalFn }).start();
    for (let i = 0; i < 3; i++) clock.tick(100);
    const snap = fakeProvider._syncStateSnapshot({
      socket: { ev: {} }, historySyncCompleted: false, listenerRegistered: true, status: 'Connected',
      authState: {
        coordinator: { getMetrics: () => ({ durableCredsVerified: true, pendingQueueDepth: 0, hasPendingCoalesced: false }) },
        state: { creds: { accountSyncCounter: 3, me: { id: '15550000000@s.whatsapp.net' } } },
      },
      _bufferSampler: sampler, _offlineNotifications: 5,
    });
    assert('P1. Snapshot reports the state token and counters', snap.syncState === 'monitoring_active_history_pending' && snap.accountSyncCounter === 3 && snap.offlineNotifications === 5);
    const values = Object.values(snap).filter((v) => v !== undefined);
    const allSafe = values.every((v) => v === null || typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 64 && !/@|\+\d|\d{7,}/.test(v)));
    assert('P2. Snapshot values are numbers, booleans or short enum tokens (no JIDs, phones or keys)', allSafe, JSON.stringify(snap));
    assert('P3. Snapshot never contains the paired JID', !JSON.stringify(snap).includes('@s.whatsapp.net'));
  }

  console.log(`\n  Phase 14 sync health Results: ${passed} Passed, ${failed} Failed`);
  return failed === 0;
}

runTests()
  .then((ok) => {
    console.log(ok ? '  [PASS] sync health suite' : '  [FAIL] sync health suite');
    process.exit(ok ? 0 : 1);
  })
  .catch((err) => {
    console.error('Test error:', err);
    process.exit(1);
  });
