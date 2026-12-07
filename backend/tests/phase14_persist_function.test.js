/**
 * Phase 14 (C): wa_persist_direct_message (migration 011) semantics on the approved isolated DB.
 * Creates and removes only its own synthetic salespersons. Never touches other rows.
 */
const crypto = require('crypto');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const MessageModel = require('../src/models/messageModel');
const CustomerModel = require('../src/models/customerModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const { INSTANCE_ID } = require('../src/services/whatsapp/instanceIdentity');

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

const created = [];
async function newRep(label) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, $2, $3, true, 'Connected')`,
    [id, `p14-fn ${label}`, `+1776${String(Math.floor(1000000 + Math.random() * 8999999))}`]
  );
  created.push(id);
  return id;
}

let seq = 0;
function input(sp, over = {}) {
  seq++;
  const jid = over.remoteJid || '15550140001@s.whatsapp.net';
  return {
    salespersonId: sp,
    remoteJid: jid,
    lidJid: null,
    phone: '+15550140001',
    displayName: null,
    displayNameSource: null,
    lockKeys: [`phone:+15550140001`, `jid:${jid}`],
    accountEpoch: null,
    ownerInstanceId: INSTANCE_ID,
    pairedJid: null,
    messageId: `P14FN_${seq}_${crypto.randomBytes(4).toString('hex')}`,
    direction: 'incoming',
    messageType: 'text',
    messageText: 'hello',
    participantJid: null,
    participantName: null,
    messageTimestamp: new Date(Date.now() - 1000),
    preview: 'hello',
    ...over,
  };
}

async function countRows(sp, table) {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE salesperson_id = $1`, [sp]);
  return r.rows[0].n;
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 (C): wa_persist_direct_message semantics');
  console.log('======================================================================\n');
  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });
  console.log(`[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);
  const conn = await db.testConnection();
  if (!conn.connected) throw new Error(`PostgreSQL connection failed: ${conn.error}`);

  try {
    // 1. New contact: one call creates customer, conversation and message
    const sp = await newRep('main');
    const r1 = await MessageModel.persistDirectViaFunction(input(sp, { displayName: 'Ahmed Contact', displayNameSource: 'contact' }));
    assert('1. New contact returns status ok with customer, conversation and message', r1.status === 'ok' && r1.customer?.id && r1.conversation?.id && r1.message?.id);
    assert('1b. New contact keeps the saved name and source', r1.customer.display_name === 'Ahmed Contact' && r1.customer.display_name_source === 'contact');
    assert('1c. Timestamps are revived to Date objects, as pg returns them for insertWithConversation', r1.message.message_timestamp instanceof Date && r1.customer.created_at instanceof Date);

    // 2. Duplicate message id: no second message, conversation still consistent
    const r2 = await MessageModel.persistDirectViaFunction(input(sp, { messageId: r1.message.whatsapp_message_id }));
    assert('2. Duplicate message id returns status duplicate with no message', r2.status === 'duplicate' && r2.message === null);
    assert('2b. Duplicate does not create a second message row', (await countRows(sp, 'messages')) === 1);

    // 3. Name priority: a profile name never overwrites a saved contact name
    await MessageModel.persistDirectViaFunction(input(sp, { displayName: 'Profile Name', displayNameSource: 'profile' }));
    const afterProfile = await db.query(`SELECT display_name, display_name_source FROM customers WHERE salesperson_id = $1`, [sp]);
    assert('3. Profile name does not overwrite saved contact name', afterProfile.rows[0].display_name === 'Ahmed Contact' && afterProfile.rows[0].display_name_source === 'contact');

    // 4. Monotonic preview: an older message must not move the conversation preview backwards
    const newer = new Date(Date.now() + 60000);
    await MessageModel.persistDirectViaFunction(input(sp, { messageTimestamp: newer, preview: 'newest text', messageText: 'newest text' }));
    await MessageModel.persistDirectViaFunction(input(sp, { messageTimestamp: new Date(Date.now() - 3600000), preview: 'old text', messageText: 'old text' }));
    const conv = await db.query(`SELECT last_message_preview FROM conversations WHERE salesperson_id = $1`, [sp]);
    assert('4. Older message does not replace the newer conversation preview', conv.rows[0].last_message_preview === 'newest text');

    // 5. PN chat whose LID-keyed row exists: ambiguous/keyed elsewhere, nothing written
    const sp2 = await newRep('lid');
    const lidJid = '99887766554433@lid';
    await db.query(
      `INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, display_name, contact_type, lid_jid, display_name_source, last_contact_update)
       VALUES ($1, $2, NULL, 'LID Row', 'individual', $2, 'profile', CURRENT_TIMESTAMP)`,
      [sp2, lidJid]
    );
    await db.query(
      `INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [sp2, lidJid, '15550140777@s.whatsapp.net']
    ).catch(() => {});
    const before2 = await countRows(sp2, 'customers');
    const r5 = await MessageModel.persistDirectViaFunction(input(sp2, { remoteJid: '15550140777@s.whatsapp.net', phone: '+15550140777', lockKeys: ['phone:+15550140777'] }));
    assert('5. PN chat with a LID-keyed match falls back without writing', r5.status === 'fallback' && (await countRows(sp2, 'customers')) === before2);
    assert('5b. Fallback reports the reason', ['keyed_elsewhere', 'ambiguous'].includes(r5.reason));

    // 6. Stale writer epoch: nothing written
    const sp3 = await newRep('epoch');
    // The lease is held by this worker (the writer identity used in production), so only the epoch decides.
    await WhatsAppSessionModel.acquireSessionLease(sp3, INSTANCE_ID, 60000);
    await db.query(`UPDATE whatsapp_sessions SET account_epoch = 3 WHERE salesperson_id = $1`, [sp3]);
    const r6 = await MessageModel.persistDirectViaFunction(input(sp3, { accountEpoch: 1 }));
    assert('6. Writer with an older account epoch is rejected (stale)', r6.status === 'stale' && r6.activeEpoch === 3);
    assert('6b. Stale write leaves no customer or message', (await countRows(sp3, 'customers')) === 0 && (await countRows(sp3, 'messages')) === 0);
    const r6ok = await MessageModel.persistDirectViaFunction(input(sp3, { accountEpoch: 3 }));
    assert('6c. Current epoch is accepted', r6ok.status === 'ok');

    // 7. Concurrent first messages for one new contact: exactly one customer row, every message stored once
    const sp4 = await newRep('race');
    const batch = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      MessageModel.persistDirectViaFunction(input(sp4, { messageId: `RACE_${i}`, messageTimestamp: new Date(Date.now() + i) }))
    ));
    assert('7. Concurrent first messages create one customer', (await countRows(sp4, 'customers')) === 1, `customers=${await countRows(sp4, 'customers')}`);
    assert('7b. Concurrent first messages store all ten messages once', (await countRows(sp4, 'messages')) === 10 && batch.every((x) => x.status === 'ok'));

    // 8. Parity with the transactional path for a fresh contact (same resulting customer and conversation)
    const spA = await newRep('parity-fn');
    const spB = await newRep('parity-legacy');
    const pIn = (sp) => input(sp, { remoteJid: '15550140555@s.whatsapp.net', phone: '+15550140555', displayName: 'Parity Name', displayNameSource: 'contact', lockKeys: ['phone:+15550140555', 'jid:15550140555@s.whatsapp.net'], messageId: 'PARITY_1', messageTimestamp: new Date('2026-12-05T10:00:00Z'), preview: 'parity' });
    const fnRes = await MessageModel.persistDirectViaFunction(pIn(spA));
    const legacyCustomer = await CustomerModel.upsert({ salespersonId: spB, whatsappId: '15550140555@s.whatsapp.net', phoneNumber: '+15550140555', displayName: 'Parity Name', displayNameSource: 'contact', contactType: 'individual', lidJid: null });
    const legacyConv = await MessageModel.insertWithConversation(null, { salespersonId: spB, customerId: legacyCustomer.id, whatsappMessageId: 'PARITY_1', direction: 'incoming', messageType: 'text', messageText: 'parity', messageTimestamp: new Date('2026-12-05T10:00:00Z'), preview: 'parity' });
    assert('8. Same name, source and preview as the transactional path',
      fnRes.customer.display_name === legacyCustomer.display_name &&
      fnRes.customer.display_name_source === 'contact' &&
      fnRes.conversation.last_message_preview === legacyConv.conversation.last_message_preview &&
      fnRes.customer.contact_type === 'individual');
  } catch (err) {
    failed++;
    console.error('[FATAL P14 FN TEST]', err.message);
  } finally {
    for (const sp of created) {
      for (const sql of [
        'DELETE FROM messages WHERE salesperson_id = $1',
        'DELETE FROM conversations WHERE salesperson_id = $1',
        'DELETE FROM customers WHERE salesperson_id = $1',
        'DELETE FROM lid_mappings WHERE salesperson_id = $1',
        'DELETE FROM whatsapp_sessions WHERE salesperson_id = $1',
        'DELETE FROM salespersons WHERE id = $1',
      ]) {
        await db.query(sql, [sp]).catch((e) => console.error('[Cleanup warning]', e.message));
      }
    }
  }

  console.log(`\n  Phase 14 persist function Results: ${passed} Passed, ${failed} Failed\n`);
  await db.pool.end().catch(() => {});
  process.exit(failed === 0 ? 0 : 1);
}

runTests().catch(async (err) => {
  console.error('[P14 FN] error', err.message);
  await db.pool.end().catch(() => {});
  process.exit(1);
});
