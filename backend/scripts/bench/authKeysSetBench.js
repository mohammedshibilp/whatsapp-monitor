/**
 * Signal key persistence benchmark (approved test DB only, temp auth directory).
 * Runs N keys.set calls of K mutations each through useEncryptedAuthState and reports per-call latency
 * plus coordinator metrics. Creates one synthetic salesperson and deletes only its rows.
 * Usage: node scripts/bench/authKeysSetBench.js [calls=60] [keysPerCall=3]
 */
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
process.env.DATABASE_URL = '';
const { assertSafeTestDatabase } = require('../../tests/helpers/testDbGuard');
const guard = assertSafeTestDatabase();
const db = require('../../src/config/db');
const { useEncryptedAuthState } = require('../../src/services/whatsapp/encryptedAuthState');

const CALLS = Number(process.argv[2] || 60);
const KEYS = Number(process.argv[3] || 3);

(async () => {
  await db.testConnection();
  const sp = crypto.randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-bench-'));
  const times = [];
  const perCall = [];
  let auth = null;
  try {
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, 'bench-auth-synthetic', $2, true, 'Connected')`,
      [sp, `authbench${sp.slice(0, 8)}`]
    );
    auth = await useEncryptedAuthState(dir, null, sp, { accountEpoch: 1, writerId: 'bench-writer' });
    auth.state.creds.me = { id: '15559990000@s.whatsapp.net', name: 'Bench' };
    await auth.saveCreds();
    const before = auth.getMetrics();
    for (let i = 0; i < CALLS; i++) {
      const batch = { session: {} };
      for (let j = 0; j < KEYS; j++) batch.session[`bench-${i}-${j}`] = { r: i, j };
      const pre = auth.getMetrics();
      const t0 = process.hrtime.bigint();
      await auth.state.keys.set(batch);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const post = auth.getMetrics();
      times.push(ms);
      perCall.push({ i, ms: +ms.toFixed(2), db: +((post.keySetDbMs || 0) - (pre.keySetDbMs || 0)).toFixed(2), disk: +((post.keySetDiskMs || 0) - (pre.keySetDiskMs || 0)).toFixed(2) });
    }
    const after = auth.getMetrics();
    const sorted = [...times].sort((a, b) => a - b);
    const pct = (p) => +sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2);
    const delta = (k) => (after[k] || 0) - (before[k] || 0);
    // Bounded diagnostics: five slowest calls with DB/disk split, and whether they fall in the first 5 (warm-up)
    const slowest = [...perCall].sort((a, b) => b.ms - a.ms).slice(0, 5);
    const diag = {
      slowestCalls: slowest,
      slowestInWarmup: slowest.filter((c) => c.i < 5).length,
      medianDbMs: +sorted.length && +[...perCall.map((c) => c.db)].sort((a, b) => a - b)[Math.floor(perCall.length / 2)].toFixed(2),
      medianDiskMs: +[...perCall.map((c) => c.disk)].sort((a, b) => a - b)[Math.floor(perCall.length / 2)].toFixed(2),
    };
    console.log(JSON.stringify({
      diagnostics: diag,
      database: guard.database,
      calls: CALLS,
      keysPerCall: KEYS,
      keysSetP50Ms: pct(50),
      keysSetP95Ms: pct(95),
      dbWritesPerCall: +(delta('dbWrites') / CALLS).toFixed(2),
      diskWritesPerCall: +(delta('diskWrites') / CALLS).toFixed(2),
      metrics: Object.fromEntries(Object.entries(after).filter(([k, v]) => typeof v === 'number' && /Ms$|Dur/.test(k)).map(([k, v]) => [k, +(v - (before[k] || 0)).toFixed(1)])),
    }));
  } finally {
    if (auth && auth.flushAuthState) await auth.flushAuthState?.({}).catch(() => {});
    for (const sql of [
      'DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1',
      'DELETE FROM whatsapp_sessions WHERE salesperson_id = $1',
      'DELETE FROM salespersons WHERE id = $1',
    ]) {
      await db.query(sql, [sp]).catch((e) => console.error('cleanup:', e.message));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    await db.pool.end();
  }
})().catch(async (e) => { console.error('BENCH ERROR', e.message); await db.pool.end().catch(() => {}); process.exitCode = 1; });
