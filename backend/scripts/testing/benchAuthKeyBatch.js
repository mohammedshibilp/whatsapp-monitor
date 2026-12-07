/**
 * Phase 16B.2 benchmark: legacy transactional strict key batch versus the single-call function path.
 * Approved isolated database only (enforced by tests/helpers/approvedDbPreload.js; this script also checks the database name).
 * Run: node --require ./tests/helpers/approvedDbPreload.js scripts/testing/benchAuthKeyBatch.js
 *
 * Reports statements per batch (wire-level), and p50/p95 batch latency in two modes:
 *   local     : measured on this machine against the isolated database
 *   emulated  : each statement is delayed by RTT_MS before it is sent, to approximate production round-trip latency
 */
const BaseClient = require('pg/lib/client');
const db = require('../../src/config/db');
const WhatsAppAuthModel = require('../../src/models/whatsappAuthModel');
const SalespersonModel = require('../../src/models/salespersonModel');
const { INSTANCE_ID } = require('../../src/services/whatsapp/instanceIdentity');
const { acquireFixtureLease, releaseFixtureLeases } = require('../../tests/helpers/workerLease');

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
const RTT_MS = Number(process.env.BENCH_RTT_MS || 95);
const N_LOCAL = Number(process.env.BENCH_N_LOCAL || 200);
const N_EMULATED = Number(process.env.BENCH_N_EMULATED || 40);
const KEYS = ['k0', 'k1', 'k2', 'k3'];

let statements = 0;
let emulateRtt = false;
const origQuery = BaseClient.prototype.query;
BaseClient.prototype.query = function countedQuery(...args) {
  statements++;
  if (!emulateRtt) return origQuery.apply(this, args);
  const self = this;
  return new Promise((resolve) => setTimeout(resolve, RTT_MS)).then(() => origQuery.apply(self, args));
};

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

async function runPath(label, transactionalOnly, n) {
  const rep = await SalespersonModel.create({ name: `Bench ${label}`, phoneNumber: `+1555${Math.floor(1000000 + Math.random() * 9000000)}` });
  await acquireFixtureLease(rep.id);
  const times = [];
  const counts = [];
  try {
    for (let rev = 1; rev <= n; rev++) {
      const upserts = KEYS.map((k) => ({ keyName: k, encryptedPayload: Buffer.from(`payload-${rev}-${k}`) }));
      const before = statements;
      const t0 = process.hrtime.bigint();
      await WhatsAppAuthModel.applyKeyMutationsBatch(rep.id, {
        upserts, deletes: [], accountEpoch: 1, revision: rev, writerId: INSTANCE_ID, transactionalOnly,
      });
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
      counts.push(statements - before);
    }
  } finally {
    await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [rep.id]);
    await db.query('DELETE FROM salespersons WHERE id = $1', [rep.id]);
    await releaseFixtureLeases();
  }
  const avgStatements = counts.reduce((a, b) => a + b, 0) / counts.length;
  return {
    path: label,
    batches: n,
    statementsPerBatch: avgStatements,
    p50Ms: Number(pct(times, 50).toFixed(2)),
    p95Ms: Number(pct(times, 95).toFixed(2)),
  };
}

(async () => {
  const who = await db.query('SELECT current_database() AS db');
  if (who.rows[0].db !== APPROVED_DB) {
    console.error(`[Bench] Refusing to run against "${who.rows[0].db}". Only ${APPROVED_DB} is allowed.`);
    process.exit(2);
  }
  // Warm the pool so connection setup is not counted in the first batch.
  await db.query('SELECT 1');

  const results = {};
  results.local = [await runPath('legacy-transactional', true, N_LOCAL), await runPath('function-single-call', false, N_LOCAL)];
  emulateRtt = true;
  results.emulated = [await runPath('legacy-transactional', true, N_EMULATED), await runPath('function-single-call', false, N_EMULATED)];
  emulateRtt = false;

  console.log(JSON.stringify({ database: who.rows[0].db, rttEmulatedMs: RTT_MS, keysPerBatch: KEYS.length, results }, null, 2));
  await db.pool.end();
  process.exit(0);
})().catch(async (err) => {
  console.error(`[Bench] ${err.message}`);
  process.exit(1);
});
