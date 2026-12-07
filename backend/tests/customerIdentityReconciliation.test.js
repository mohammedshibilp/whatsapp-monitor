/**
 * Customer identity reconciliation (targeted).
 *
 * Verifies, against the isolated test database only:
 * 1. A LID-keyed customer adopts the phone JID once Baileys supplies a verified LID->phone mapping,
 *    without creating a second row and keeping its conversation link.
 * 2. Unnamed customers are named when a valid contact name arrives; names are never invented.
 * 3. Existing real names are never replaced by empty values or phone numbers.
 * 4. Conflicting verified identifiers do not merge rows.
 * 5. Ambiguous identity (several candidate rows) does not create another row.
 * 6. customer:updated SSE events fire for rows whose name changed.
 *
 * Run: DB_NAME=whatsapp_monitor_phase10f_test node tests/customerIdentityReconciliation.test.js
 */

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

const crypto = require('crypto');
const db = require('../src/config/db');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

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

const PHONE = '+919999000111';
const PHONE_JID = '919999000111@s.whatsapp.net';
const PHONE2 = '+919999000222';
const PHONE2_JID = '919999000222@s.whatsapp.net';
const LID = '100000000000001@lid';
const LID2 = '100000000000002@lid';
const UNKNOWN_PHONE_JID = '918888000333@s.whatsapp.net';

async function run() {
  await db.testConnection();
  const salespersonId = crypto.randomUUID();
  const salespersonPhone = `+9199${Math.floor(10000000 + Math.random() * 89999999)}`;
  const ctx = { salespersonId, salespersonName: 'identity-test' };
  const events = [];
  const bus = MessageHandler.getEventBus();
  const onUpdate = (e) => {
    if (e?.type === 'customer_updated') events.push(e);
  };
  bus.on('customer:updated', onUpdate);

  const rowsFor = (where, params) =>
    db.query(`SELECT * FROM customers WHERE salesperson_id = $1 AND ${where} ORDER BY created_at`, [salespersonId, ...params]);

  try {
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, 'identity-test', $2, true, 'Connected')`,
      [salespersonId, salespersonPhone]
    );

    // ---- Scenario 1: LID-keyed unnamed customer with a linked conversation -------------
    const lidRow = await CustomerModel.upsert({ salespersonId, whatsappId: LID, lidJid: LID, displayName: null, contactType: 'individual' });
    const conv = await ConversationModel.findOrCreate(salespersonId, lidRow.id);
    await CustomerModel.storeLidMapping(salespersonId, LID, PHONE_JID);

    events.length = 0;
    await MessageHandler.handleContactsUpsert(ctx, [
      { id: PHONE_JID, lid: LID, phoneNumber: PHONE_JID, name: 'Asha Verma' },
    ]);

    const s1 = await rowsFor('(whatsapp_id = $2 OR lid_jid = $3)', [PHONE_JID, LID]);
    assert('S1 adopts phone JID onto LID row (one row, no duplicate)', s1.rows.length === 1);
    assert('S1 adopted row keeps the same customer id', s1.rows[0]?.id === lidRow.id);
    assert('S1 adopted row now carries the verified phone', s1.rows[0]?.phone_number === PHONE);
    assert('S1 unnamed customer gets the valid contact name', s1.rows[0]?.display_name === 'Asha Verma');
    const convAfter = await db.query('SELECT id FROM conversations WHERE id = $1 AND customer_id = $2', [conv.id, lidRow.id]);
    assert('S1 conversation stays linked to the same customer', convAfter.rows.length === 1);
    assert('S1 SSE customer:updated emitted with the name', events.some((e) => e.customerId === lidRow.id && e.data?.display_name === 'Asha Verma'));

    // Re-delivery of the same contact must not create anything new (idempotent)
    await MessageHandler.handleContactsUpsert(ctx, [
      { id: PHONE_JID, lid: LID, phoneNumber: PHONE_JID, name: 'Asha Verma' },
    ]);
    const s1b = await rowsFor('phone_number = $2', [PHONE]);
    assert('S1 repeated contact event is idempotent', s1b.rows.length === 1);

    // ---- Scenario 2: existing real name is never replaced by empty / phone / JID -------
    await handleOne({ id: PHONE_JID, phoneNumber: PHONE_JID });                 // no name at all
    await handleOne({ id: PHONE_JID, phoneNumber: PHONE_JID, name: PHONE });    // phone as name
    await handleOne({ id: PHONE_JID, phoneNumber: PHONE_JID, name: PHONE_JID }); // JID as name
    const s2 = await rowsFor('phone_number = $2', [PHONE]);
    assert('S2 empty/phone/JID names keep the existing real name', s2.rows[0]?.display_name === 'Asha Verma');

    // ---- Scenario 3: no name invented for a contact with no usable name ---------------
    await handleOne({ id: UNKNOWN_PHONE_JID, phoneNumber: UNKNOWN_PHONE_JID });
    const s3 = await rowsFor('whatsapp_id = $2', [UNKNOWN_PHONE_JID]);
    assert('S3 unnamed contact stays unnamed (no invented name)', s3.rows.length === 1 && s3.rows[0].display_name == null);

    // Later valid metadata names that row (reconciliation of an existing unnamed row)
    events.length = 0;
    await handleOne({ id: UNKNOWN_PHONE_JID, phoneNumber: UNKNOWN_PHONE_JID, notify: 'Ravi K' });
    const s3b = await rowsFor('whatsapp_id = $2', [UNKNOWN_PHONE_JID]);
    assert('S3 later contact metadata names the existing unnamed row', s3b.rows[0]?.display_name === 'Ravi K');
    assert('S3 name update emits SSE', events.some((e) => e.customerId === s3b.rows[0]?.id));

    // ---- Scenario 4: conflicting verified identifiers never merge ---------------------
    const conflictLid = LID2;
    const conflictRow = await CustomerModel.upsert({ salespersonId, whatsappId: conflictLid, lidJid: conflictLid, contactType: 'individual' });
    await db.query('UPDATE customers SET phone_number = $2 WHERE id = $1', [conflictRow.id, PHONE2]);
    await handleOne({ id: PHONE_JID, lid: conflictLid, phoneNumber: PHONE_JID, name: 'Wrong Person' });
    const s4 = await rowsFor('lid_jid = $2', [conflictLid]);
    assert('S4 LID with a conflicting phone is not adopted by another phone', s4.rows.length === 1 && s4.rows[0].whatsapp_id === conflictLid);

    // ---- Scenario 5: ambiguous identity creates no extra row ---------------------------
    const ambA = await CustomerModel.upsert({ salespersonId, whatsappId: 'amb-a@lid', lidJid: 'amb-a@lid', contactType: 'individual' });
    const ambB = await CustomerModel.upsert({ salespersonId, whatsappId: 'amb-b@lid', lidJid: 'amb-b@lid', contactType: 'individual' });
    await db.query('UPDATE customers SET phone_number = $2 WHERE id = $1', [ambA.id, PHONE2]);
    const before = await rowsFor('phone_number = $2 OR lid_jid LIKE $3', [PHONE2, 'amb-%']);
    await handleOne({ id: 'unrelated-amb@s.whatsapp.net', lid: 'amb-a@lid', phoneNumber: PHONE2_JID, name: 'Ambiguous Name' });
    const after = await rowsFor('phone_number = $2 OR lid_jid LIKE $3', [PHONE2, 'amb-%']);
    assert('S5 ambiguous identity does not create a new customer row', after.rows.length === before.rows.length);
    assert('S5 ambiguous identity writes no name from conflicting identifiers', !after.rows.some((r) => r.display_name === 'Ambiguous Name'));

    // ---- Scenario 6: fillMissingDisplayName never overwrites a real name ---------------
    const named = await CustomerModel.fillMissingDisplayName(salespersonId, lidRow.id, 'Someone Else', PHONE);
    assert('S6 fill helper refuses to overwrite an existing real name', named === null);

    // ---- Scenario 7: duplicate-free identity for ANY later contact of a known LID --------
    const countBefore = (await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE salesperson_id = $1', [salespersonId])).rows[0].n;
    await handleOne({ id: LID, lid: LID, name: 'Asha Verma' });
    const countAfter = (await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE salesperson_id = $1', [salespersonId])).rows[0].n;
    assert('S7 LID-only contact re-delivery creates no duplicate row', countAfter === countBefore);
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err.code || err.message);
  } finally {
    bus.removeListener('customer:updated', onUpdate);
    await db.query('DELETE FROM salespersons WHERE id = $1', [salespersonId]).catch(() => {});
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    if (db.pool) await db.pool.end().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  }

  async function handleOne(contact) {
    await MessageHandler.handleContactsUpsert(ctx, [contact]);
  }
}

run();
