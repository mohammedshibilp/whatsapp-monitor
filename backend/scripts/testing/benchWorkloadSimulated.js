/**
 * SIMULATED workload harness (Phase 18, item 8): 1 / 3 / 5 / 10 concurrent accounts on the approved local database.
 *
 * What it measures, per account count:
 *   - latency per write transaction (p50 / p95 / max, ms)
 *   - throughput (committed message writes per second)
 *   - process RSS before and after the run, and peak heap used
 *   - connection pool waiting (peak number of queued checkouts) and peak pool size
 *
 * What it does NOT measure: real WhatsApp traffic, Baileys sockets, Railway/Supabase network latency, R2 uploads,
 * or physical devices. Every row it writes is synthetic and removed at the end. Results are labelled SIMULATED.
 *
 * Run through the approved guard only:
 *   node --require ./tests/helpers/approvedDbPreload.js scripts/testing/benchWorkloadSimulated.js
 * Optional: BENCH_WRITES_PER_ACCOUNT (default 40), BENCH_ACCOUNT_COUNTS (default "1,3,5,10").
 */
const assert = require('assert');
const db = require('../../src/config/db');

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
const WRITES = Math.max(1, parseInt(process.env.BENCH_WRITES_PER_ACCOUNT || '40', 10));
const COUNTS = (process.env.BENCH_ACCOUNT_COUNTS || '1,3,5,10')
  .split(',')
  .map((n) => parseInt(n, 10))
  .filter((n) => Number.isFinite(n) && n > 0);
const CUSTOMERS_PER_ACCOUNT = 10;
const RUN_TAG = `bench-${Date.now().toString(36)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const mb = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

async function createAccounts(count, runLabel) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const phone = `+9998${String(Date.now() % 1e6).padStart(6, '0')}${runLabel}${i}`.slice(0, 30);
    const r = await db.query(
      `INSERT INTO salespersons (name, phone_number, is_active, connection_status)
       VALUES ($1, $2, true, 'Connected') RETURNING id`,
      [`${RUN_TAG} synthetic ${runLabel}-${i}`, phone]
    );
    const id = r.rows[0].id;
    await db.query(`INSERT INTO whatsapp_sessions (salesperson_id, status) VALUES ($1, 'Connected')`, [id]);
    ids.push(id);
  }
  return ids;
}

/** One message write: customer upsert, conversation upsert, message insert, preview update, in one transaction. */
async function writeOne(client, spId, seq, customerIdx) {
  const jid = `${RUN_TAG}-${customerIdx}@s.whatsapp.net`;
  const ts = new Date(Date.now() - 1000);
  await client.query('BEGIN');
  try {
    const cust = await client.query(
      `INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2)
       ON CONFLICT (salesperson_id, whatsapp_id) DO UPDATE SET updated_at = NOW()
       RETURNING id`,
      [spId, jid]
    );
    const custId = cust.rows[0].id;
    const conv = await client.query(
      `INSERT INTO conversations (salesperson_id, customer_id, last_message_at, last_message_preview)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (salesperson_id, customer_id) DO UPDATE
         SET last_message_at = EXCLUDED.last_message_at, last_message_preview = EXCLUDED.last_message_preview
       RETURNING id`,
      [spId, custId, ts, `bench ${seq}`]
    );
    await client.query(
      `INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type, message_text, message_timestamp)
       VALUES ($1, $2, $3, $4, 'incoming', 'text', $5, $6)`,
      [conv.rows[0].id, spId, custId, `${RUN_TAG}-${spId}-${seq}`, `bench message ${seq}`, ts]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function runAccountLoad(spId, accountIndex) {
  const client = await db.pool.connect();
  const latencies = [];
  try {
    for (let w = 0; w < WRITES; w++) {
      const t0 = process.hrtime.bigint();
      await writeOne(client, spId, `${accountIndex}-${w}`, w % CUSTOMERS_PER_ACCOUNT);
      latencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  } finally {
    client.release();
  }
  return latencies;
}

async function cleanup(ids) {
  for (const id of ids) {
    await db.query('DELETE FROM salespersons WHERE id = $1', [id]);
  }
}

async function runCount(count) {
  const label = `n${count}`;
  const ids = await createAccounts(count, label);
  const rssBefore = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  let peakWaiting = 0;
  let peakTotal = 0;
  const sampler = setInterval(() => {
    const s = db.getPoolStats();
    if (s) {
      peakWaiting = Math.max(peakWaiting, s.waiting || 0);
      peakTotal = Math.max(peakTotal, s.total || 0);
    }
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  }, 5);

  const t0 = process.hrtime.bigint();
  let allLatencies = [];
  try {
    const perAccount = await Promise.all(ids.map((id, i) => runAccountLoad(id, i)));
    allLatencies = perAccount.flat();
  } finally {
    clearInterval(sampler);
  }
  const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
  const rssAfter = process.memoryUsage().rss;

  const writes = ids.length * WRITES;
  const row = {
    accounts: count,
    writes,
    p50Ms: Math.round(pct(allLatencies, 50) * 10) / 10,
    p95Ms: Math.round(pct(allLatencies, 95) * 10) / 10,
    maxMs: Math.round(Math.max(...allLatencies) * 10) / 10,
    writesPerSec: Math.round(writes / seconds),
    rssDeltaMB: mb(rssAfter - rssBefore),
    peakHeapMB: mb(peakHeap),
    poolPeakWaiting: peakWaiting,
    poolPeakTotal: peakTotal,
    poolMax: db.getPoolStats()?.max ?? null,
  };
  await cleanup(ids);
  return row;
}

async function main() {
  await db.testConnection();
  const who = await db.query('SELECT current_database() AS name');
  assert.strictEqual(who.rows[0].name, APPROVED_DB, `refusing to write: connected to ${who.rows[0].name}`);
  console.log(`SIMULATED workload harness on ${who.rows[0].name} (synthetic rows, removed after each run)`);
  console.log(`writes per account=${WRITES}, customers per account=${CUSTOMERS_PER_ACCOUNT}, counts=${COUNTS.join(',')}`);

  const rows = [];
  for (const count of COUNTS) {
    const row = await runCount(count);
    rows.push(row);
    console.log(`  accounts=${row.accounts}: writes=${row.writes} p50=${row.p50Ms}ms p95=${row.p95Ms}ms max=${row.maxMs}ms ` +
      `throughput=${row.writesPerSec}/s rssDelta=${row.rssDeltaMB}MB peakHeap=${row.peakHeapMB}MB ` +
      `poolPeakWaiting=${row.poolPeakWaiting} poolPeakTotal=${row.poolPeakTotal}/${row.poolMax}`);
    await sleep(100);
  }

  const leftover = await db.query(`SELECT COUNT(*)::int AS n FROM salespersons WHERE name LIKE $1`, [`${RUN_TAG}%`]);
  assert.strictEqual(leftover.rows[0].n, 0, 'synthetic salespersons were not all removed');
  console.log(`cleanup: 0 synthetic salespersons left (tag ${RUN_TAG})`);
  console.log('[PASS] simulated workload harness completed (SIMULATED: local approved DB, not production, not physical devices)');
  process.exit(0);
}

main().catch((err) => {
  console.error('[Bench Error]', err);
  process.exit(2);
});
