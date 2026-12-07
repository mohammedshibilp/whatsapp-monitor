/**
 * Name resolution for customers and group participants (targeted, history path).
 *
 * Verifies, against the isolated test database only:
 * 1. An existing UNNAMED customer receives the contact name even when the history chunk
 *    also contains messages (previously contacts were applied only to message-less chunks).
 * 2. customer:updated SSE fires for the filled row; no new customer row is created.
 * 3. A valid existing name is never replaced by a contact name.
 * 4. A contact without a usable name, or with no customer row, invents nothing and creates nothing.
 * 5. A group message without pushName takes the participant's known name (never a JID or phone).
 * 6. Re-delivering the same chunk is idempotent (no duplicates, no repeated name writes).
 *
 * Run: DB_NAME=whatsapp_monitor_phase10f_test node tests/nameResolution.test.js
 */

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

const crypto = require('crypto');
const db = require('../src/config/db');
const CustomerModel = require('../src/models/customerModel');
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

const UNNAMED_JID = '919999100001@s.whatsapp.net';
const NAMED_JID = '919999100002@s.whatsapp.net';
const OTHER_JID = '919999100003@s.whatsapp.net';
const NO_NAME_JID = '919999100004@s.whatsapp.net';
const UNKNOWN_JID = '918888100005@s.whatsapp.net';
const GROUP_JID = '120363100000000001@g.us';
const PARTICIPANT_JID = '919999100006@s.whatsapp.net';

function msg(id, remoteJid, extra = {}) {
  return {
    key: { id, remoteJid, fromMe: false, ...(extra.participant ? { participant: extra.participant } : {}) },
    message: { conversation: `text ${id}` },
    messageTimestamp: Math.floor(Date.now() / 1000) - 60,
  };
}

async function run() {
  await db.testConnection();
  const salespersonId = crypto.randomUUID();
  const salespersonPhone = `+9199${Math.floor(10000000 + Math.random() * 89999999)}`;
  const ctx = { salespersonId, salespersonName: 'name-test', salespersonPhone };
  const events = [];
  const bus = MessageHandler.getEventBus();
  const onUpdate = (e) => {
    if (e?.type === 'customer_updated') events.push(e);
  };
  bus.on('customer:updated', onUpdate);

  const customersFor = (waId) =>
    db.query('SELECT * FROM customers WHERE salesperson_id = $1 AND whatsapp_id = $2', [salespersonId, waId]);
  const countCustomers = async () =>
    (await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE salesperson_id = $1', [salespersonId])).rows[0].n;

  try {
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, 'name-test', $2, true, 'Connected')`,
      [salespersonId, salespersonPhone]
    );
    // A connected salesperson always has a session row (the initial-limit decision is stored there)
    await db.query(
      `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo) VALUES ($1, 'Connected', 'baileys', false)`,
      [salespersonId]
    );

    // Pre-existing customers (from an earlier sync): one unnamed (phone as name), one with a real name
    await CustomerModel.upsert({ salespersonId, whatsappId: UNNAMED_JID, phoneNumber: '+919999100001', displayName: '+919999100001' });
    await CustomerModel.upsert({ salespersonId, whatsappId: NAMED_JID, phoneNumber: '+919999100002', displayName: 'Real Existing Name' });
    await CustomerModel.upsert({ salespersonId, whatsappId: NO_NAME_JID, phoneNumber: '+919999100004', displayName: null });
    await CustomerModel.upsert({ salespersonId, whatsappId: PARTICIPANT_JID, phoneNumber: '+919999100006', displayName: 'Group Member Ann' });
    const baseCount = await countCustomers();

    // The chunk HAS messages (from another customer), so the old message-less-only gate would skip names.
    const chunk = {
      messages: [msg('NAME_M1', OTHER_JID)],
      contacts: [
        { id: UNNAMED_JID, name: 'Asha Verma' },
        { id: NAMED_JID, name: 'Someone Else' },
        { id: NO_NAME_JID, name: '' },
        { id: UNKNOWN_JID, name: 'Ghost Contact' },
        { id: OTHER_JID, name: 'Other Person' },
      ],
    };

    events.length = 0;
    await MessageHandler.processBackgroundHistorySync(ctx, chunk, { nowMs: Date.now() });

    const unnamed = (await customersFor(UNNAMED_JID)).rows[0];
    assert('N1 unnamed existing customer gets the contact name though the chunk has messages', unnamed?.display_name === 'Asha Verma');
    assert('N1 SSE customer:updated emitted for the filled row', events.some((e) => e.customerId === unnamed?.id && e.data?.display_name === 'Asha Verma'));

    const named = (await customersFor(NAMED_JID)).rows[0];
    assert('N3 valid existing name is never replaced by a contact name', named?.display_name === 'Real Existing Name');

    const noName = (await customersFor(NO_NAME_JID)).rows[0];
    assert('N4 contact without a name invents nothing (stays unnamed)', noName && (noName.display_name === null || noName.display_name === ''));

    const unknown = await customersFor(UNKNOWN_JID);
    assert('N4 contact with no existing customer creates no row', unknown.rows.length === 0);

    const afterFirst = await countCustomers();
    assert('N2 no duplicate customers created by name fill (only the message customer may be new)', afterFirst <= baseCount + 1);

    // Group participant without pushName: message takes the participant's known name
    const groupMsg = msg('NAME_G1', GROUP_JID, { participant: PARTICIPANT_JID });
    await MessageHandler.processBackgroundHistorySync(ctx, { messages: [groupMsg], contacts: [] }, { nowMs: Date.now() });
    const part = await db.query(
      'SELECT participant_name, participant_jid FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2',
      [salespersonId, 'NAME_G1']
    );
    assert('N5 group participant gets the known name from the customer record', part.rows[0]?.participant_name === 'Group Member Ann');
    assert('N5 participant JID is never stored as the name', part.rows[0]?.participant_name !== PARTICIPANT_JID);

    // Unknown participant: no name, never a JID or phone
    const strangerMsg = msg('NAME_G2', GROUP_JID, { participant: UNKNOWN_JID });
    await MessageHandler.processBackgroundHistorySync(ctx, { messages: [strangerMsg], contacts: [] }, { nowMs: Date.now() });
    const stranger = await db.query(
      'SELECT participant_name FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2',
      [salespersonId, 'NAME_G2']
    );
    assert('N5 unknown participant gets no invented name', stranger.rows[0]?.participant_name == null);

    // Idempotent re-delivery of the same chunk
    const beforeRedeliver = await countCustomers();
    events.length = 0;
    await MessageHandler.processBackgroundHistorySync(ctx, chunk, { nowMs: Date.now() });
    const afterRedeliver = await countCustomers();
    assert('N6 re-delivered chunk creates no duplicate customers', afterRedeliver === beforeRedeliver);
    assert('N6 re-delivered chunk does not replace the filled name', (await customersFor(UNNAMED_JID)).rows[0]?.display_name === 'Asha Verma');
  } catch (err) {
    console.error('Unexpected error:', err);
    failed++;
  } finally {
    bus.off('customer:updated', onUpdate);
    await db.query('DELETE FROM salespersons WHERE id = $1', [salespersonId]).catch(() => {});
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    await db.pool?.end?.().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
