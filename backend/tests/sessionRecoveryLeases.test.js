/**
 * Automatic session recovery (Phase 11I). DB-free: database calls are stubbed, timers are injected.
 *
 * Verifies:
 * 1. Five Connected accounts are all attempted independently; one failure or lease block does not stop others.
 * 2. Accounts with a missing/inactive/deleted salesperson are counted with a reason, never silently dropped.
 * 3. A lease-blocked account is retried with bounded backoff and stops once recovery succeeds.
 * 4. Active (unexpired, other-owner) leases are never taken: acquire false -> SESSION_LEASE_HELD.
 * 5. Deployment overlap: a lease held by the old worker blocks, then is reacquired after it expires.
 * 6. Intentional disconnect and shutdown cancel pending retries; a cancelled retry never runs.
 * 7. Backoff is bounded and grows; gives up after the maximum number of attempts.
 *
 * Expired-lease reacquisition itself is enforced by the unchanged atomic SQL in acquireSessionLease;
 * it needs a database and is not exercised here.
 *
 * Run: node tests/sessionRecoveryLeases.test.js
 */

const os = require('os');
const path = require('path');
const { LeaseRetryScheduler, computeRetryDelayMs, MAX_DELAY_MS } = require('../src/services/whatsapp/LeaseRetryScheduler');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');

let passed = 0;
let failed = 0;
function assert(name, condition) {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}`);
    failed++;
  }
}

// ---- fail-fast DB isolation: this file must never touch a real database --------------------
const db = require('../src/config/db');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const dbAccessAttempts = [];
db.query = async (sql) => {
  dbAccessAttempts.push(String(sql).replace(/\s+/g, ' ').slice(0, 80));
  throw new Error('UNEXPECTED_DB_ACCESS');
};
db.getStatus = () => ({ connected: true, reason: 'test-stub' });
db.testConnection = async () => {
  dbAccessAttempts.push('testConnection');
  throw new Error('UNEXPECTED_DB_ACCESS');
};

// Every model write used by disconnect/reset/purge/shutdown is stubbed; calls are recorded, not executed.
const stubbedWrites = [];
const modelStubs = [
  [WhatsAppSessionModel, 'markDisconnected', async () => null],
  [WhatsAppSessionModel, 'releaseSessionLease', async () => ({ released: true })],
  [WhatsAppSessionModel, 'upsertSession', async () => null],
  [WhatsAppSessionModel, 'updateStatus', async () => null],
  [WhatsAppSessionModel, 'updateSyncStatus', async () => null],
  [WhatsAppSessionModel, 'bumpAccountEpoch', async () => ({ accountEpoch: 2 })],
  [WhatsAppAuthModel, 'clearAllForSalesperson', async () => 0],
  [WhatsAppAuthModel, 'deleteEncryptedKey', async () => {}],
  [SalespersonModel, 'update', async () => null],
];
const originalModelFns = modelStubs.map(([obj, name]) => obj[name]);
for (const [obj, name, fn] of modelStubs) {
  obj[name] = async (...args) => {
    stubbedWrites.push(name);
    return fn(...args);
  };
}

// ---- stubs for DB-touching collaborators ---------------------------------------------------
MessageHandler.startLiveSpoolReplay = () => {};
durableSyncCoordinator.recoverOnStartup = async () => {};

function fakeTimers() {
  const timers = [];
  return {
    setTimeoutFn: (fn, ms) => {
      const t = { fn, ms, cancelled: false, done: false };
      timers.push(t);
      return t;
    },
    clearTimeoutFn: (t) => {
      if (t) t.cancelled = true;
    },
    timers,
    async runNext() {
      const t = timers.find((x) => !x.cancelled && !x.done);
      if (!t) return false;
      t.done = true;
      await t.fn();
      return true;
    },
    pending() {
      return timers.filter((x) => !x.cancelled && !x.done).length;
    },
  };
}

function row(n, overrides = {}) {
  return {
    salesperson_id: `sp-${n}`,
    salesperson_name: `Rep ${n}`,
    salesperson_phone: `+1555000${n}`,
    salesperson_is_active: true,
    salesperson_found: true,
    salesperson_not_deleted: true,
    ...overrides,
  };
}

function newProvider() {
  const provider = new BaileysWhatsAppProvider({ storageRoot: path.join(os.tmpdir(), 'wm-phase11i-test') });
  const timers = fakeTimers();
  provider._leaseRetry = new LeaseRetryScheduler({ setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn, random: () => 0.5 });
  return { provider, timers };
}

async function run() {
  const originalFind = WhatsAppSessionModel.findActiveSessions;
  const originalAcquire = WhatsAppSessionModel.acquireSessionLease;
  const restore = () => {
    WhatsAppSessionModel.findActiveSessions = originalFind;
    WhatsAppSessionModel.acquireSessionLease = originalAcquire;
    modelStubs.forEach(([obj, name], i) => {
      obj[name] = originalModelFns[i];
    });
  };

  try {
    // ---- 1 & 2. Five accounts, independent outcomes -------------------------------------
    {
      const { provider, timers } = newProvider();
      const rows = [row(1), row(2), row(3), row(4), row(5), row(6, { salesperson_found: false, salesperson_is_active: false, salesperson_not_deleted: false })];
      WhatsAppSessionModel.findActiveSessions = async () => rows;
      const attempted = [];
      provider._recoverSessionDetailed = async (sp) => {
        attempted.push(sp.id);
        if (sp.id === 'sp-2') return { outcome: 'skipped', reason: 'lease_blocked' };
        if (sp.id === 'sp-3') throw new Error('boom');
        if (sp.id === 'sp-4') return { outcome: 'pending' };
        return { outcome: 'connected' };
      };
      const summary = await provider.recoverAllSessions();
      assert('R1 all five valid Connected accounts are attempted (one throw does not stop others)', ['sp-1', 'sp-2', 'sp-3', 'sp-4', 'sp-5'].every((id) => attempted.includes(id)));
      assert('R1 summary counts: attempted=5, connected=2, pending=1, failed=1', summary.attempted === 5 && summary.connected === 2 && summary.pending === 1 && summary.failed === 1);
      assert('R2 inactive/missing salesperson is counted with a reason, not dropped', summary.skipped === 2 && summary.skipReasons.salesperson_inactive === 1 && !attempted.includes('sp-6'));
      assert('R3 lease-blocked account is queued for a bounded retry', provider._leaseRetry.isPending('sp-2') && !provider._leaseRetry.isPending('sp-1'));
      timers.timers.length = 0;
    }

    // ---- 3. Lease-blocked retry until success, then stops ---------------------------------
    {
      const { provider, timers } = newProvider();
      let calls = 0;
      provider._recoverSessionDetailed = async () => {
        calls++;
        return calls < 3 ? { outcome: 'skipped', reason: 'lease_blocked' } : { outcome: 'connected' };
      };
      provider._scheduleLeaseRetry({ id: 'sp-r', name: 'R', phone_number: '+1', is_active: true });
      while (await timers.runNext()) {}
      assert('R4 blocked retries run until recovery succeeds (3 attempts), then stop', calls === 3 && provider._leaseRetry.size() === 0);
    }

    // ---- 4. Active lease held by another owner is never taken -----------------------------
    {
      const { provider } = newProvider();
      WhatsAppSessionModel.acquireSessionLease = async () => ({ acquired: false });
      const lease = await provider._acquireVerifiedSessionLease('sp-held');
      assert('R5 unexpired lease held elsewhere -> SESSION_LEASE_HELD (no steal)', lease.ok === false && lease.errorCode === 'SESSION_LEASE_HELD');
    }

    // ---- 5. Deployment overlap: old worker holds lease, then expires ----------------------
    {
      const { provider, timers } = newProvider();
      let acquireCalls = 0;
      WhatsAppSessionModel.acquireSessionLease = async () => {
        acquireCalls++;
        return acquireCalls < 3 ? { acquired: false } : { acquired: true, accountEpoch: 2, leaseExpiresAt: new Date(Date.now() + 45000) };
      };
      provider._recoverSessionDetailed = async (sp) => {
        const lease = await provider._acquireVerifiedSessionLease(sp.id);
        return lease.ok ? { outcome: 'connected' } : { outcome: 'skipped', reason: 'lease_blocked' };
      };
      provider._scheduleLeaseRetry({ id: 'sp-overlap', name: 'O', phone_number: '+1', is_active: true });
      while (await timers.runNext()) {}
      assert('R6 deployment overlap: blocked while old lease is live, reacquired after expiry', acquireCalls >= 3 && provider._leaseRetry.size() === 0);
    }

    // ---- 6. Intentional disconnect and shutdown cancel retries -----------------------------
    {
      const { provider, timers } = newProvider();
      let ran = 0;
      provider._recoverSessionDetailed = async () => {
        ran++;
        return { outcome: 'skipped', reason: 'lease_blocked' };
      };
      provider._scheduleLeaseRetry({ id: 'sp-d', name: 'D', phone_number: '+1', is_active: true });
      await provider.disconnect('sp-d').catch(() => {});
      while (await timers.runNext()) {}
      assert('R7 intentional disconnect cancels the pending retry (never runs)', ran === 0 && !provider._leaseRetry.isPending('sp-d'));

      provider._scheduleLeaseRetry({ id: 'sp-s', name: 'S', phone_number: '+1', is_active: true });
      provider._scheduleLeaseRetry({ id: 'sp-t', name: 'T', phone_number: '+1', is_active: true });
      await provider.shutdownAll().catch(() => {});
      while (await timers.runNext()) {}
      assert('R8 shutdown cancels all pending retries (none run after shutdown)', ran === 0 && provider._leaseRetry.size() === 0);
    }

    // ---- 7. Backoff bounded, growing, and gives up -----------------------------------------
    {
      const d1 = computeRetryDelayMs(1, () => 0.5);
      const d4 = computeRetryDelayMs(4, () => 0.5);
      const dHuge = computeRetryDelayMs(50, () => 0.5);
      assert('R9 backoff grows with attempts and is capped', d4 > d1 && dHuge <= MAX_DELAY_MS * 1.1);
      let gaveUp = false;
      const s = new LeaseRetryScheduler({ setTimeoutFn: () => ({}), clearTimeoutFn: () => {}, maxAttempts: 2, onGiveUp: () => (gaveUp = true) });
      const scheduled = s.schedule('sp-g', 3, async () => 'blocked');
      assert('R9 attempts beyond the maximum are not scheduled (gives up)', scheduled === false && gaveUp);
      const dup = new LeaseRetryScheduler({ setTimeoutFn: () => ({}), clearTimeoutFn: () => {} });
      dup.schedule('sp-x', 1, async () => 'done');
      assert('R9 only one pending retry per salesperson', dup.schedule('sp-x', 1, async () => 'done') === false);
    }
    // ---- 9. Explicit reset cancels pending retries before the epoch bump ---------------------
    {
      const { provider } = newProvider();
      let pendingAtBump = null;
      WhatsAppSessionModel.acquireSessionLease = async () => ({ acquired: true, accountEpoch: 1, leaseExpiresAt: new Date(Date.now() + 45000) });
      WhatsAppSessionModel.bumpAccountEpoch = async () => {
        stubbedWrites.push('bumpAccountEpoch');
        pendingAtBump = provider._leaseRetry.isPending('sp-reset');
        throw new Error('STOP_AFTER_BUMP');
      };
      provider._scheduleLeaseRetry({ id: 'sp-reset', name: 'X', phone_number: '+1', is_active: true });
      const before = provider._leaseRetry.isPending('sp-reset');
      await Promise.race([
        provider.initiateConnection({ id: 'sp-reset', name: 'X', phone_number: '+1', is_active: true }, { forceReset: true }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      assert('X0 retry is pending before the explicit reset', before === true);
      assert('X1 explicit reset cancels the pending retry before the epoch bump', pendingAtBump === false && !provider._leaseRetry.isPending('sp-reset'));
      WhatsAppSessionModel.acquireSessionLease = originalAcquire;
    }

    // ---- 10. No real database access anywhere in this file -----------------------------------
    assert('G1 zero unexpected DB access attempts (fail-fast guard)', dbAccessAttempts.length === 0);
    if (dbAccessAttempts.length) console.error('  Unexpected DB access:', dbAccessAttempts);
    assert('G2 disconnect/reset/purge/shutdown writes were routed to stubs', stubbedWrites.includes('markDisconnected') && stubbedWrites.includes('bumpAccountEpoch'));

    // ---- 8. Background startup side tasks cannot break the recovery pass ---------------------
    {
      const { provider } = newProvider();
      const originalReplay = MessageHandler.startLiveSpoolReplay;
      const originalStartup = durableSyncCoordinator.recoverOnStartup;
      WhatsAppSessionModel.findActiveSessions = async () => [row(7)];
      provider._recoverSessionDetailed = async () => ({ outcome: 'connected' });
      try {
        MessageHandler.startLiveSpoolReplay = () => { throw new Error('spool down'); };
        durableSyncCoordinator.recoverOnStartup = () => Promise.reject(new Error('queue down'));
        const summary = await provider.recoverAllSessions();
        assert('B1 synchronous spool throw and rejected startup recovery do not break the pass', summary.connected === 1 && provider._recoveryPassDone === true);
        durableSyncCoordinator.recoverOnStartup = () => { throw new Error('sync throw'); };
        const summary2 = await provider.recoverAllSessions();
        assert('B2 synchronous startup-recovery throw does not break the pass', summary2.connected === 1);
      } finally {
        MessageHandler.startLiveSpoolReplay = originalReplay;
        durableSyncCoordinator.recoverOnStartup = originalStartup;
      }
    }
  } finally {
    restore();
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
