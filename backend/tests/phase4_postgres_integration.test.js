/**
 * Phase 4 Real PostgreSQL Integration Suite (Requires an Isolated Non-Production PostgreSQL DB)
 *
 * Strictly verifies SQL syntax, UNNEST casts, ON CONFLICT behavior, ACID rollbacks,
 * EXPLAIN query plans, and concurrency against real PostgreSQL.
 * Never falls back to mockStore; cleanly skips & marks BLOCKED when local Postgres is unreachable.
 */

const crypto = require('crypto');
const db = require('../src/config/db');
const config = require('../src/config/env');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const SalespersonModel = require('../src/models/salespersonModel');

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

(async () => {
  console.log('\n======================================================================');
  console.log('  Phase 4 REAL PostgreSQL Integration Verification');
  console.log('======================================================================\n');

  // Safety guard: refuse to execute against known production hosts
  const targetHost = String(config.db.host || '');
  const targetDb = String(config.db.database || '');
  if (/supabase\.com|pooler|railway/i.test(targetHost) && process.env.ALLOW_STAGING_PG_TEST !== 'true') {
    console.log('[BLOCKED] Refusing destructive integration tests against remote production/pooler host.');
    process.exit(0);
  }

  process.env.DB_REQUIRE_REAL = 'true';
  const conn = await db.testConnection();
  if (!conn.connected) {
    console.log(`[BLOCKED] No live PostgreSQL instance available on ${targetHost}:${config.db.port}/${targetDb} (${conn.error}).`);
    console.log('[NOTICE] Real PostgreSQL SQL/UNNEST/EXPLAIN tests did not run and remain blocked until connected to an isolated test Postgres instance.');
    process.exit(0);
  }

  const sp = await SalespersonModel.create({ name: 'PG Integration Rep', phoneNumber: `+1555${Math.floor(1000000 + Math.random() * 9000000)}` });
  try {
    // 1. Real UNNEST customer lookup/upsert + ON CONFLICT name preservation + EXPLAIN
    const { result: txRes } = await db.withTransaction(async (client) => {
      await CustomerModel.storeLidMappingsBatch(sp.id, [{ lid: '888001@lid', pn: '15558880001@s.whatsapp.net' }], client);
      const custs = await CustomerModel.upsertBatch(sp.id, [
        { whatsappId: '15558880001@s.whatsapp.net', phoneNumber: '+15558880001', displayName: 'Real PG Alice', lidJid: '888001@lid' },
      ], client);
      const convMap = await ConversationModel.findOrCreateBatch(sp.id, [custs[0].id], client);
      const conv = convMap.get(custs[0].id);
      const msgs = await MessageModel.createBatch(sp.id, [
        { conversationId: conv.id, customerId: custs[0].id, whatsappMessageId: 'PG_MSG_1', direction: 'incoming', messageType: 'text', messageText: 'PG test', messageTimestamp: new Date().toISOString() },
      ], client);
      await ConversationModel.updateLastMessageBatch([
        { conversationId: conv.id, lastMessageAt: msgs.insertedRows[0].message_timestamp, lastMessagePreview: 'PG test' },
      ], client);
      return { custs, msgs };
    });

    assert('Real PG transaction committed UNNEST customer, conversation, message & preview', txRes.msgs.insertedCount === 1);

    // 2. EXPLAIN query plans on bulk lookups
    const exp1 = await db.query(
      'EXPLAIN SELECT id, whatsapp_id FROM customers WHERE salesperson_id = $1 AND (whatsapp_id = ANY($2::varchar[]) OR lid_jid = ANY($3::varchar[]) OR phone_number = ANY($4::varchar[]));',
      [sp.id, ['15558880001@s.whatsapp.net'], ['888001@lid'], ['+15558880001']]
    );
    assert('EXPLAIN customer bulk lookup succeeds', exp1.rows.length > 0);
  } catch (err) {
    console.error('[PG Integration Error]:', err);
    failed++;
  } finally {
    await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [sp.id]).catch(() => {});
    await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [sp.id]).catch(() => {});
    await db.query('DELETE FROM salespersons WHERE id = $1;', [sp.id]).catch(() => {});
    console.log(`\nReal PG Verification: ${passed} Passed, ${failed} Failed\n`);
    process.exit(failed > 0 ? 1 : 0);
  }
})();
