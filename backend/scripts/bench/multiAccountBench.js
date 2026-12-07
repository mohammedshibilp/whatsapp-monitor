/**
 * Bounded synthetic multi-account benchmark (approved test DB only).
 *
 * Runs N synthetic accounts at the same time. Each account:
 *   - persists live direct-text messages through MessageHandler.persistMessage (real fenced path, lease held),
 *   - stages the same messages to the encrypted live spool (real stageAsync, temp directory),
 * while a background load (history-like transactions via withBackgroundTransaction) runs alongside.
 *
 * Reports live persistence latency, pool waiting and checkouts, spool stage latency, background op latency and
 * event-loop delay. These are synthetic numbers for this machine. They are NOT WhatsApp synchronization latency.
 *
 * Creates synthetic salespersons only and deletes only the rows it created.
 * Run: node scripts/bench/multiAccountBench.js <accounts> [messagesPerAccount=40] [backgroundOpsPerAccount=40]
 */
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { monitorEventLoopDelay } = require('perf_hooks');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
process.env.LIVE_SPOOL_ENCRYPTION_KEY = process.env.LIVE_SPOOL_ENCRYPTION_KEY || 'bench-spool-key-0123456789abcdef0123';

const { assertSafeTestDatabase } = require('../../tests/helpers/testDbGuard');
const guard = assertSafeTestDatabase();

const db = require('../../src/config/db');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');
const { LiveMessageSpool } = require('../../src/services/whatsapp/LiveMessageSpool');
const { acquireFixtureLease, releaseFixtureLeases } = require('../../tests/helpers/workerLease');

const ACCOUNTS = Number(process.argv[2] || 1);
const MESSAGES = Number(process.argv[3] || 40);
const BG_OPS = Number(process.argv[4] || 40);
if (!Number.isInteger(ACCOUNTS) || ACCOUNTS < 1 || ACCOUNTS > 10) {
  console.error('accounts must be between 1 and 10');
  process.exit(2);
}

const pct = (arr, p) => {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2);
};

// Pool sampling: waiting clients and total checkouts observed while the run is active.
let maxPoolWaiting = 0;
let maxPoolTotal = 0;
let poolSampler = null;
const startPoolSampler = () => {
  poolSampler = setInterval(() => {
    const s = db.getPoolStats();
    if (!s) return;
    maxPoolWaiting = Math.max(maxPoolWaiting, s.waiting);
    maxPoolTotal = Math.max(maxPoolTotal, s.total);
  }, 10);
};

const mkMessage = (jid, phone, i) => ({
  remoteJid: jid, customerPhone: phone, isFromMe: i % 4 === 3,
  messageId: `MB${crypto.randomBytes(8).toString('hex')}`,
  messageType: 'text', text: `bench message ${i}`, timestamp: new Date().toISOString(),
  isGroup: false, isLid: false, participantJid: null, participantName: null, pushName: 'Bench Customer',
});

(async () => {
  const conn = await db.testConnection();
  if (!conn.connected) throw new Error('database not connected');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-bench-'));
  const spool = new LiveMessageSpool({ dir: path.join(root, 'spool'), enabled: true, maxBytes: 256 * 1024 * 1024, requireVolume: false });

  const accounts = [];
  const liveMs = [];
  const spoolMs = [];
  const bgMs = [];
  const eventLoop = monitorEventLoopDelay({ resolution: 1 });
  let wallStart = 0;
  let wallMs = 0;

  try {
    for (let a = 0; a < ACCOUNTS; a++) {
      const salespersonId = crypto.randomUUID();
      const phone = `9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
      await db.query(
        `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
         VALUES ($1, 'bench-synthetic', $2, true, 'Connected')`,
        [salespersonId, `bench${phone}`]
      );
      await acquireFixtureLease(salespersonId);
      accounts.push({ salespersonId, phone, jid: `${phone}@s.whatsapp.net`, ctx: { salespersonId, socket: null, accountEpoch: 1, pairedJid: null } });
    }

    // Warm-up: one message per account creates customer and conversation rows (not measured).
    for (const acc of accounts) {
      await MessageHandler.persistMessage(acc.ctx, mkMessage(acc.jid, acc.phone, 0), null, { isLive: true });
    }

    eventLoop.enable();
    startPoolSampler();
    wallStart = process.hrtime.bigint();

    const liveLoop = async (acc) => {
      for (let i = 1; i <= MESSAGES; i++) {
        const msg = mkMessage(acc.jid, acc.phone, i);
        const t0 = process.hrtime.bigint();
        await MessageHandler.persistMessage(acc.ctx, msg, null, { isLive: true });
        liveMs.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    };
    const spoolLoop = async (acc) => {
      for (let i = 1; i <= MESSAGES; i++) {
        const t0 = process.hrtime.bigint();
        await spool.stageAsync({
          salespersonId: acc.salespersonId, accountEpoch: 1, pairedJid: null,
          rawMsg: { key: { id: `SB${i}-${crypto.randomBytes(4).toString('hex')}`, remoteJid: acc.jid, fromMe: false }, message: { conversation: `spool ${i}` }, messageTimestamp: Math.floor(Date.now() / 1000) },
        });
        spoolMs.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    };
    // History-like background load: read + small write per op, always through the background admission cap.
    const backgroundLoop = async (acc) => {
      for (let i = 0; i < BG_OPS; i++) {
        const t0 = process.hrtime.bigint();
        await db.withBackgroundTransaction(async (client) => {
          await client.query('SELECT COUNT(*)::int FROM messages WHERE salesperson_id = $1', [acc.salespersonId]);
          await client.query('UPDATE salespersons SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [acc.salespersonId]);
        });
        bgMs.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    };

    await Promise.all(accounts.flatMap((acc) => [liveLoop(acc), spoolLoop(acc), backgroundLoop(acc)]));
    wallMs = Number(process.hrtime.bigint() - wallStart) / 1e6;
    eventLoop.disable();
    clearInterval(poolSampler);

    const out = {
      label: 'synthetic, local approved test DB, NOT WhatsApp latency',
      database: guard.database,
      accounts: ACCOUNTS,
      messagesPerAccount: MESSAGES,
      backgroundOpsPerAccount: BG_OPS,
      wallMs: +wallMs.toFixed(1),
      liveMessagesPerSecond: +(liveMs.length / (wallMs / 1000)).toFixed(1),
      livePersist: { n: liveMs.length, p50Ms: pct(liveMs, 50), p95Ms: pct(liveMs, 95), p99Ms: pct(liveMs, 99), maxMs: pct(liveMs, 100) },
      spoolStage: { n: spoolMs.length, p50Ms: pct(spoolMs, 50), p95Ms: pct(spoolMs, 95), maxMs: pct(spoolMs, 100) },
      backgroundOp: { n: bgMs.length, p50Ms: pct(bgMs, 50), p95Ms: pct(bgMs, 95), maxMs: pct(bgMs, 100) },
      pool: { maxWaiting: maxPoolWaiting, maxTotal: maxPoolTotal, max: db.getPoolStats()?.max ?? null },
      eventLoopDelayMs: {
        p50: +(eventLoop.percentile(50) / 1e6).toFixed(2),
        p99: +(eventLoop.percentile(99) / 1e6).toFixed(2),
        maxMs: +(eventLoop.max / 1e6).toFixed(2),
      },
    };
    console.log(JSON.stringify(out, null, 2));
  } finally {
    clearInterval(poolSampler);
    eventLoop.disable();
    await releaseFixtureLeases();
    for (const acc of accounts) {
      for (const sql of [
        'DELETE FROM messages WHERE salesperson_id = $1',
        'DELETE FROM conversations WHERE salesperson_id = $1',
        'DELETE FROM customers WHERE salesperson_id = $1',
        'DELETE FROM whatsapp_sessions WHERE salesperson_id = $1',
        'DELETE FROM salespersons WHERE id = $1',
      ]) {
        await db.query(sql, [acc.salespersonId]).catch((e) => console.error('cleanup:', e.message));
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
    await db.pool.end();
  }
})().catch(async (err) => {
  console.error('BENCH ERROR', err.message);
  process.exitCode = 1;
  await db.pool.end().catch(() => {});
});
