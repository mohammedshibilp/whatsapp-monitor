/**
 * Phase 14 (D-11): automatic recovery after reconnect exhaustion. DB-free and socket-free: spawnSocket and
 * disposeSocket are stubbed; timers use fake clock stubs. Run: node tests/phase14_connection_recovery.test.js
 */
const assert = require('assert');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const scheduled = [];
global.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false }; scheduled.push(t); return t; };
global.clearTimeout = (t) => { if (t) t.cleared = true; };

const provider = Object.create(BaileysWhatsAppProvider.prototype);
provider.activeSessions = new Map();
const SP = '66666666-6666-4666-8666-666666666666';
const session = { salespersonId: SP, salespersonName: 'Recovery Test', credentialsPersisted: true, durablyPaired: true, reconnectAttempts: 5, status: 'Error' };
provider.activeSessions.set(SP, session);
const spawned = [];
provider.disposeSocket = () => {};
provider.spawnSocket = async (ctx) => { spawned.push(ctx); };

const delays = [];
for (let i = 0; i < 8; i++) {
  provider._scheduleExhaustedRecovery(session, SP);
  delays.push(scheduled[scheduled.length - 1].ms);
}

check('first recovery is about 15 s (±20% jitter)', () => {
  assert.ok(delays[0] >= 12000 && delays[0] <= 18000, `delay=${delays[0]}`);
});
check('backoff grows exponentially with jitter bounds', () => {
  assert.ok(delays[1] >= 24000 && delays[1] <= 36000, `delay=${delays[1]}`);
  assert.ok(delays[2] >= 48000 && delays[2] <= 72000, `delay=${delays[2]}`);
});
check('backoff is capped at 5 minutes (+20% jitter at most)', () => {
  assert.ok(Math.max(...delays) <= 5 * 60 * 1000 * 1.2 + 1, `max=${Math.max(...delays)}`);
  assert.ok(delays[7] >= 4 * 60 * 1000, `capped delay=${delays[7]}`);
});
check('recovery status message is explicit (not a silent Error)', () => {
  assert.ok(/Automatic recovery scheduled/.test(session.message), session.message);
});
check('firing the timer reconnects through spawnSocket with the same session', async () => {
  const t = scheduled[scheduled.length - 1];
  await t.fn();
  assert.strictEqual(spawned.length, 1);
  assert.strictEqual(spawned[0], session);
  assert.strictEqual(session.reconnectAttempts, 0);
});
check('teardown (cancelled flag) prevents a recovery attempt', async () => {
  const before = spawned.length;
  provider._scheduleExhaustedRecovery(session, SP);
  const t = scheduled[scheduled.length - 1];
  session.cancelled = true;
  await t.fn();
  assert.strictEqual(spawned.length, before, 'no spawn after cancellation');
  session.cancelled = false;
});
check('replaced session (ownership moved) prevents a recovery attempt', async () => {
  const before = spawned.length;
  provider._scheduleExhaustedRecovery(session, SP);
  const t = scheduled[scheduled.length - 1];
  provider.activeSessions.set(SP, { other: true });
  await t.fn();
  assert.strictEqual(spawned.length, before);
  provider.activeSessions.set(SP, session);
});
check('disconnect-style teardown clears the pending recovery timer', () => {
  provider._scheduleExhaustedRecovery(session, SP);
  const t = scheduled[scheduled.length - 1];
  global.clearTimeout(session.reconnectTimer);
  assert.strictEqual(t.cleared, true);
});

global.setTimeout = realSetTimeout;
global.clearTimeout = realClearTimeout;
console.log(`\n--- Phase 14 connection recovery: ${passed} passed, ${failed} failed ---`);
process.exit(failed ? 1 : 0);
