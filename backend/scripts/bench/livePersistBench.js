/**
 * Live direct-text persistence benchmark (approved test DB only).
 * Counts pool checkouts and client statements per MessageHandler.persistMessage call,
 * plus wall-clock p50/p95. Creates one synthetic salesperson and deletes only its rows.
 * Run: node scripts/bench/livePersistBench.js [iterations]
 */
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';

const { assertSafeTestDatabase } = require('../../tests/helpers/testDbGuard');
const guard = assertSafeTestDatabase();

const db = require('../../src/config/db');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');

const ITER = Number(process.argv[2] || 60);
let checkouts = 0;
let statements = 0;
let counting = false;

// Instrument pg pool: every checkout and every client statement (incl. BEGIN/COMMIT) is counted.
const origConnect = db.pool.connect.bind(db.pool);
function instrument(client) {
  if (!client.__counted) {
    const origQuery = client.query.bind(client);
    client.query = (...args) => {
      if (counting) statements++;
      return origQuery(...args);
    };
    client.__counted = true;
  }
  if (counting) checkouts++;
  return client;
}
db.pool.connect = function connectInstrumented(cb) {
  if (typeof cb === 'function') {
    return origConnect((err, client, done) => {
      if (!err && client) instrument(client);
      cb(err, client, done);
    });
  }
  return origConnect().then(instrument);
};

(async () => {
  const conn = await db.testConnection();
  if (!conn.connected) throw new Error('database not connected');
  const salespersonId = crypto.randomUUID();
  const phone = `9199${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const jid = `${phone}@s.whatsapp.net`;
  const ctx = { salespersonId, socket: null, accountEpoch: 1, pairedJid: null };
  const durations = [];
  const perCall = [];
  try {
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, 'bench-synthetic', $2, true, 'Connected')`,
      [salespersonId, `bench${phone}`]
    );
    // Warm-up: creates the customer/conversation once (not counted)
    const mk = (i) => ({
      remoteJid: jid, customerPhone: phone, isFromMe: i % 4 === 3, messageId: `BENCH${crypto.randomBytes(8).toString('hex')}`,
      messageType: 'text', text: `bench message ${i}`, timestamp: new Date().toISOString(),
      isGroup: false, isLid: false, participantJid: null, participantName: null, pushName: 'Bench Customer',
    });
    await MessageHandler.persistMessage(ctx, mk(0), null, { isLive: true });

    for (let i = 1; i <= ITER; i++) {
      const msg = mk(i);
      counting = true;
      const c0 = checkouts, s0 = statements;
      const t0 = process.hrtime.bigint();
      await MessageHandler.persistMessage(ctx, msg, null, { isLive: true });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      counting = false;
      durations.push(ms);
      perCall.push({ statements: statements - s0, checkouts: checkouts - c0 });
    }
    const sorted = [...durations].sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    const avg = (k) => perCall.reduce((a, r) => a + r[k], 0) / perCall.length;
    const out = {
      database: guard.database,
      fingerprint: guard.fingerprint,
      iterations: ITER,
      statementsPerMessage: avg('statements'),
      checkoutsPerMessage: avg('checkouts'),
      p50Ms: +pct(50).toFixed(2),
      p95Ms: +pct(95).toFixed(2),
    };
    console.log(JSON.stringify(out));
  } finally {
    // Clean up only rows created for this synthetic salesperson
    for (const sql of [
      'DELETE FROM messages WHERE salesperson_id = $1',
      'DELETE FROM conversations WHERE salesperson_id = $1',
      'DELETE FROM customers WHERE salesperson_id = $1',
      'DELETE FROM salespersons WHERE id = $1',
    ]) {
      await db.query(sql, [salespersonId]).catch((e) => console.error('cleanup:', e.message));
    }
    await db.pool.end();
  }
})().catch(async (err) => {
  console.error('BENCH ERROR', err.message);
  process.exitCode = 1;
  await db.pool.end().catch(() => {});
});
