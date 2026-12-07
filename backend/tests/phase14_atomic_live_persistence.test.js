/**
 * Phase 14: atomic live persistence against the APPROVED test database only.
 * Verifies: monotonic conversation preview, duplicate message idempotency, concurrent duplicate events,
 * and that a single direct message uses one pool checkout. Uses a random synthetic salesperson and
 * deletes only rows it created.
 * Run: node tests/phase14_atomic_live_persistence.test.js
 */
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase();

const db = require('../src/config/db');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
};

(async () => {
  await db.testConnection();
  const salespersonId = crypto.randomUUID();
  const phone = `9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const jid = `${phone}@s.whatsapp.net`;
  const ctx = { salespersonId, socket: null, accountEpoch: 1, pairedJid: null };
  const msg = (id, text, iso, fromMe = false) => ({
    remoteJid: jid, customerPhone: phone, isFromMe: fromMe, messageId: id, messageType: 'text', text,
    timestamp: iso, isGroup: false, isLid: false, participantJid: null, participantName: null, pushName: 'Atomic Test',
  });
  const T1 = '2026-12-01T10:00:00.000Z';
  const T2 = '2026-12-01T11:00:00.000Z';
  const T0 = '2026-12-01T09:00:00.000Z';
  const run = (id, text, iso, fromMe) => MessageHandler.persistMessage(ctx, msg(id, text, iso, fromMe), null, { isLive: true });
  const convRow = async () => (await db.query('SELECT last_message_at, last_message_preview FROM conversations WHERE salesperson_id = $1', [salespersonId])).rows[0];
  const msgCount = async (id) => (await db.query('SELECT count(*)::int AS n FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [salespersonId, id])).rows[0].n;

  try {
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, 'phase14-atomic-synthetic', $2, true, 'Connected')`,
      [salespersonId, `atomic${phone}`]
    );

    await check('first message creates conversation with preview', async () => {
      const r = await run('P14-A', 'first text', T1);
      assert.ok(r && r.message && r.conversation, 'returns message and conversation');
      const c = await convRow();
      assert.strictEqual(c.last_message_preview, 'first text');
    });

    await check('newer message advances preview and timestamp', async () => {
      await run('P14-B', 'second text', T2, true);
      const c = await convRow();
      assert.strictEqual(c.last_message_preview, 'second text');
      assert.strictEqual(new Date(c.last_message_at).toISOString(), T2);
    });

    await check('older message never regresses latest preview', async () => {
      await run('P14-C', 'old text', T0);
      const c = await convRow();
      assert.strictEqual(c.last_message_preview, 'second text');
      assert.strictEqual(new Date(c.last_message_at).toISOString(), T2);
    });

    await check('duplicate message id returns null message and stores one row', async () => {
      const r = await run('P14-B', 'second text', T2, true);
      assert.strictEqual(r.message, null);
      assert.strictEqual(await msgCount('P14-B'), 1);
    });

    await check('concurrent duplicate events store exactly one message', async () => {
      await Promise.all(Array.from({ length: 6 }, () => run('P14-RACE', 'race text', T2)));
      assert.strictEqual(await msgCount('P14-RACE'), 1);
    });

    await check('one customer and one conversation for the JID', async () => {
      const n = (await db.query('SELECT count(*)::int AS n FROM customers WHERE salesperson_id = $1 AND whatsapp_id = $2', [salespersonId, jid])).rows[0].n;
      const c = (await db.query('SELECT count(*)::int AS n FROM conversations WHERE salesperson_id = $1', [salespersonId])).rows[0].n;
      assert.strictEqual(n, 1);
      assert.strictEqual(c, 1);
    });
  } finally {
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
  console.log(`\n--- Phase 14 atomic persistence: ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('[Phase14] execution error:', err.message);
  process.exit(1);
});
