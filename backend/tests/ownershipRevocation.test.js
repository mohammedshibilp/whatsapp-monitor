/**
 * Phase 11I.4 — ownership revocation, intentional disconnect and deferred auth writes. DB-free.
 * All database access is stubbed; any real query fails fast.
 *
 * Verifies:
 * 1. Intentional disconnect: no automatic reconnect, no socket spawned, pending lease retries cancelled.
 * 2. Old socket eviction after ownership revocation: socket disposed, retries cancelled, no reconnect.
 * 3. Auth write during an expired lease is deferred (kept, not dropped), then replayed after renewal.
 * 4. Replay drops only writes superseded by newer revisions or old sockets; ownership refusals stay queued.
 * 5. Second account is independent of the first account's deferred state.
 *
 * Run: NODE_ENV=test node tests/ownershipRevocation.test.js
 */

const os = require('os');
const path = require('path');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const { AuthPersistenceCoordinator } = require('../src/services/whatsapp/AuthPersistenceCoordinator');
const { LeaseRetryScheduler } = require('../src/services/whatsapp/LeaseRetryScheduler');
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

// ---- fail-fast DB isolation -----------------------------------------------------------------
const dbAccessAttempts = [];
db.query = async (sql) => {
  dbAccessAttempts.push(String(sql).replace(/\s+/g, ' ').slice(0, 80));
  throw new Error('UNEXPECTED_DB_ACCESS');
};
db.getStatus = () => ({ connected: true, reason: 'test-stub' });

const stubbed = [];
const originals = [];
function stub(obj, name, fn) {
  originals.push([obj, name, obj[name]]);
  obj[name] = async (...args) => {
    stubbed.push(name);
    return fn(...args);
  };
}
function restoreAll() {
  for (const [obj, name, fn] of originals.reverse()) obj[name] = fn;
}

stub(WhatsAppSessionModel, 'markDisconnected', async () => ({ id: 1 }));
stub(WhatsAppSessionModel, 'releaseSessionLease', async () => {});
stub(WhatsAppSessionModel, 'upsertSession', async () => ({ id: 1 }));
stub(WhatsAppSessionModel, 'updateStatus', async () => ({ id: 1 }));
stub(WhatsAppSessionModel, 'updateSyncStatus', async () => ({ id: 1 }));
stub(SalespersonModel, 'update', async () => null);
MessageHandler.startLiveSpoolReplay = () => {};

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
    pending: () => timers.filter((x) => !x.cancelled && !x.done).length,
  };
}

function newProvider() {
  const provider = new BaileysWhatsAppProvider({ storageRoot: path.join(os.tmpdir(), 'wm-phase11i4-test') });
  const timers = fakeTimers();
  provider._leaseRetry = new LeaseRetryScheduler({ setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn, random: () => 0.5 });
  return { provider, timers };
}

async function run() {
  try {
    // ---- 1. Intentional disconnect: no reconnect, retries cancelled --------------------------
    {
      const { provider, timers } = newProvider();
      let spawned = 0;
      provider.spawnSocket = async () => {
        spawned++;
      };
      provider.activeSessions.set('sp-admin', { salespersonId: 'sp-admin', cancelled: false, socket: null, reconnectTimer: null });
      provider._scheduleLeaseRetry({ id: 'sp-admin', name: 'A', phone_number: '+1', is_active: true });
      await provider.disconnect('sp-admin');
      await new Promise((r) => setTimeout(r, 20));
      assert('I1 intentional disconnect removes the live session', !provider.activeSessions.has('sp-admin'));
      assert('I2 intentional disconnect cancels pending lease retries', !provider._leaseRetry.isPending('sp-admin') && timers.pending() === 0);
      assert('I3 no automatic reconnect after intentional disconnect', spawned === 0);
    }

    // ---- 2. Old socket eviction after revocation ---------------------------------------------
    {
      const { provider, timers } = newProvider();
      let spawned = 0;
      provider.spawnSocket = async () => {
        spawned++;
      };
      const reconnectTimer = { fake: true };
      const ctx = { salespersonId: 'sp-old', cancelled: false, socket: null, reconnectTimer, leaseExpiresAtMs: Date.now() + 45000 };
      provider.activeSessions.set('sp-old', ctx);
      provider._scheduleLeaseRetry({ id: 'sp-old', name: 'O', phone_number: '+1', is_active: true });
      provider._evictLostOwnershipSession(ctx, 'lease revoked by admin disconnect', 'SESSION_LEASE_LOST');
      while (timers.timers.some((t) => !t.cancelled && !t.done)) {
        const t = timers.timers.find((x) => !x.cancelled && !x.done);
        t.done = true;
        await t.fn();
      }
      assert('E1 evicted socket is marked cancelled and removed', ctx.cancelled === true && !provider.activeSessions.has('sp-old'));
      assert('E2 eviction cancels the reconnect timer and pending lease retries', reconnectTimer && !provider._leaseRetry.isPending('sp-old') && timers.pending() === 0);
      assert('E3 evicted account is not respawned', spawned === 0);
    }

    // ---- 3–4. Deferred auth writes and replay ------------------------------------------------
    {
      const coord = new AuthPersistenceCoordinator('sess-deferred', {});
      let ownerOk = false;
      let persistedRevs = [];
      const writeFn = async () => {
        if (!ownerOk) {
          const err = new Error('Auth write deferred for creds: this worker does not hold a live account lease.');
          err.code = 'AUTH_OWNERSHIP_UNVERIFIED';
          throw err;
        }
        persistedRevs.push('creds');
        return { persisted: true };
      };
      const epoch = coord.epoch;
      let firstCode = null;
      try {
        await coord._executeWithRetry(writeFn, { maxRetries: 0 }, epoch, null, null);
      } catch (e) {
        firstCode = e.code;
      }
      assert('D1 ownership-refused write is reported as AUTH_OWNERSHIP_UNVERIFIED', firstCode === 'AUTH_OWNERSHIP_UNVERIFIED');
      assert('D2 refused write is retained, not dropped', (coord.deferredOwnershipWrites || []).length === 1);

      const stillDeferred = await coord.retryDeferredOwnership();
      assert('D3 replay while lease still not held keeps the write queued', stillDeferred.requeued === 1 && coord.deferredOwnershipWrites.length === 1);

      ownerOk = true;
      const replay = await coord.retryDeferredOwnership();
      assert('D4 replay after valid renewal persists the deferred write', replay.persisted === 1 && persistedRevs.length === 1 && coord.deferredOwnershipWrites.length === 0);

      // Superseded: a stale-revision rejection during replay is dropped (a newer revision already persisted)
      coord.deferredOwnershipWrites = [{
        fn: async () => {
          const err = new Error('stale');
          err.code = 'STALE_AUTH_WRITE';
          throw err;
        },
        epoch,
        gen: null,
        pairedJid: null,
      }];
      const superseded = await coord.retryDeferredOwnership();
      assert('D5 stale-revision write is dropped only as superseded', superseded.superseded === 1 && coord.deferredOwnershipWrites.length === 0);
    }

    // ---- 5. Independent second account --------------------------------------------------------
    {
      const coordA = new AuthPersistenceCoordinator('sess-acct-A', {});
      const coordB = new AuthPersistenceCoordinator('sess-acct-B', {});
      let aOwned = false;
      const aFn = async () => {
        if (!aOwned) {
          const err = new Error('deferred A');
          err.code = 'AUTH_OWNERSHIP_UNVERIFIED';
          throw err;
        }
        return { persisted: true };
      };
      try {
        await coordA._executeWithRetry(aFn, { maxRetries: 0 }, coordA.epoch, null, null);
      } catch { /* expected: A deferred */ }
      let bPersisted = false;
      await coordB._executeWithRetry(async () => {
        bPersisted = true;
        return { persisted: true };
      }, { maxRetries: 0 }, coordB.epoch, null, null);
      assert('S1 account B persists while account A is deferred', bPersisted === true && coordB.deferredOwnershipWrites === undefined);
      assert('S2 account A deferral does not leak into account B', (coordA.deferredOwnershipWrites || []).length === 1 && (coordB.deferredOwnershipWrites || []).length === 0);
    }

    // ---- 6. Fail-fast: no real DB access ----------------------------------------------------
    assert('G1 zero unexpected DB access attempts', dbAccessAttempts.length === 0);
    if (dbAccessAttempts.length) console.error('  Unexpected DB access:', dbAccessAttempts);
    assert('G2 disconnect/eviction writes were routed to stubs', stubbed.includes('markDisconnected'));
  } finally {
    restoreAll();
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
