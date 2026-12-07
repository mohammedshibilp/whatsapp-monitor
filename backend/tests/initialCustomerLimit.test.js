/**
 * Initial customer synchronization limit (WA_INITIAL_CUSTOMER_LIMIT=3), targeted.
 *
 * Verifies, against the isolated test database only:
 * 1. First connection imports only the 3 most recently active individual customers.
 * 2. Only the last 72 hours of their messages are imported; older messages never create rows.
 * 3. Groups are excluded from the initial selection (no group customer rows).
 * 4. Names are filled for selected customers from contact metadata.
 * 5. Selection is persisted; a later chunk of the same initial run is filtered the same way.
 * 6. After the initial run completes, a reconnect/new history run is NOT limited again.
 * 7. A salesperson with existing individual customers is never limited (existing data preserved).
 *
 * Run: DB_NAME=whatsapp_monitor_phase10f_test NODE_ENV=test node tests/initialCustomerLimit.test.js
 */

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

const crypto = require('crypto');
const db = require('../src/config/db');
const Migrator = require('../src/db/migrator');
const CustomerModel = require('../src/models/customerModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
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

const jid = (n) => `9199990${String(n).padStart(4, '0')}@s.whatsapp.net`;
const GROUP = '120363100000000777@g.us';

function msg(id, remoteJid, hoursAgo, extra = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    key: { id, remoteJid, fromMe: false, ...(extra.participant ? { participant: extra.participant } : {}) },
    message: { conversation: `text ${id}` },
    messageTimestamp: nowSec - Math.round(hoursAgo * 3600),
  };
}

async function createRep(name) {
  const id = crypto.randomUUID();
  const phone = `+9199${Math.floor(10000000 + Math.random() * 89999999)}`;
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
     VALUES ($1, $2, $3, true, 'Connected')`,
    [id, name, phone]
  );
  await db.query(
    `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo) VALUES ($1, 'Connected', 'baileys', false)`,
    [id]
  );
  return { salespersonId: id, salespersonName: name, salespersonPhone: phone };
}

async function importedWaIds(salespersonId) {
  const r = await db.query(
    'SELECT whatsapp_id FROM customers WHERE salesperson_id = $1 ORDER BY whatsapp_id',
    [salespersonId]
  );
  return r.rows.map((x) => x.whatsapp_id);
}

async function run() {
  await db.testConnection();
  await Migrator.runMigrations(); // applies 009_initial_customer_selection (idempotent)
  process.env.WA_INITIAL_CUSTOMER_LIMIT = '3';

  const repA = await createRep('limit-test-A');
  const repB = await createRep('limit-test-B');
  const WithCustomers = [];

  try {
    // ---- Rep A: first connection, 5 individuals (+1 outside 72h, +1 group) -------------
    const chunk1 = {
      messages: [
        msg('L_A1', jid(1), 1),   // most recent
        msg('L_B1', jid(2), 2),
        msg('L_C1', jid(3), 3),
        msg('L_D1', jid(4), 4),   // not in top 3
        msg('L_E1', jid(5), 5),   // not in top 3
        msg('L_OLD', jid(6), 100), // outside 72h: must never be stored
        msg('L_G1', GROUP, 0.5, { participant: jid(1) }), // group: excluded
      ],
      contacts: [
        { id: jid(1), name: 'Alice Name' },
        { id: jid(2), name: 'Bob Name' },
        { id: jid(3), name: 'Cara Name' },
        { id: jid(4), name: 'Dan Name' },
        { id: jid(5), name: 'Eve Name' },
        { id: jid(6), name: 'Old Name' },
      ],
    };
    await MessageHandler.processBackgroundHistorySync(repA, chunk1, { nowMs: Date.now() });

    const idsA = await importedWaIds(repA.salespersonId);
    assert('L1 exactly the 3 most recently active individuals are imported', idsA.filter((x) => x.endsWith('@s.whatsapp.net')).length === 3);
    assert('L1 the selected are the three most recent (1,2,3)', [jid(1), jid(2), jid(3)].every((j) => idsA.includes(j)));
    assert('L1 excluded individuals create no customer rows', !idsA.includes(jid(4)) && !idsA.includes(jid(5)));
    assert('L2 message older than 72h never creates a customer', !idsA.includes(jid(6)));
    assert('L3 group creates no customer row during the limited import', !idsA.includes(GROUP));

    const alice = (await db.query('SELECT display_name FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [repA.salespersonId, jid(1)])).rows[0];
    assert('L4 selected customer receives the contact name', alice?.display_name === 'Alice Name');

    const sel1 = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repA.salespersonId])).rows[0].initial_customer_selection;
    assert('L5 selection persisted with status completed after the initial run', sel1?.status === 'completed' && sel1.selectedJids?.length === 3);

    // ---- Reconnect: a new history run after completion is NOT limited -------------------
    const reconnect = {
      messages: [msg('L_E2', jid(5), 1), msg('L_D2', jid(4), 2)],
      contacts: [],
    };
    await MessageHandler.processBackgroundHistorySync(repA, reconnect, { nowMs: Date.now() });
    const idsAfter = await importedWaIds(repA.salespersonId);
    assert('L6 reconnect after completion is not limited (non-selected customers are imported)', idsAfter.includes(jid(4)) && idsAfter.includes(jid(5)));

    // ---- Rep B: existing individual customer -> never limited ---------------------------
    await CustomerModel.upsert({ salespersonId: repB.salespersonId, whatsappId: jid(9), phoneNumber: '+' + jid(9).split('@')[0], displayName: 'Pre Existing' });
    const chunkB = {
      messages: [msg('B_1', jid(11), 1), msg('B_2', jid(12), 2), msg('B_3', jid(13), 3), msg('B_4', jid(14), 4)],
      contacts: [],
    };
    await MessageHandler.processBackgroundHistorySync(repB, chunkB, { nowMs: Date.now() });
    const idsB = await importedWaIds(repB.salespersonId);
    assert('L7 salesperson with existing customers is never limited (all 4 imported)', [11, 12, 13, 14].every((n) => idsB.includes(jid(n))));
    const selB = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repB.salespersonId])).rows[0].initial_customer_selection;
    assert('L7 selection records skipped_existing_customers', selB?.status === 'skipped_existing_customers');

    // ---- Rep C: limit holds across multiple chunks of ONE initial run ------------------
    const repC = await createRep('limit-test-C');
    const RECENT = require('@whiskeysockets/baileys').proto.HistorySync.HistorySyncType.RECENT;
    const chunkC1 = { syncType: RECENT, progress: 50, messages: [msg('C_1', jid(21), 1), msg('C_2', jid(22), 2)], contacts: [{ id: jid(21), name: 'Twenty One' }] };
    await MessageHandler.processBackgroundHistorySync(repC, chunkC1, { nowMs: Date.now() });
    const chunkC2 = {
      syncType: RECENT,
      progress: 60,
      messages: [msg('C_3', jid(25), 0.2), msg('C_4', jid(26), 0.3), msg('C_5', jid(27), 0.4), msg('C_6', jid(21), 0.5)],
      contacts: [{ id: jid(25), name: 'Late Joiner' }],
    };
    await MessageHandler.processBackgroundHistorySync(repC, chunkC2, { nowMs: Date.now() });
    const idsC = await importedWaIds(repC.salespersonId);
    const individualsC = idsC.filter((x) => x.endsWith('@s.whatsapp.net'));
    assert('C1 across chunks: exactly 3 individual customers (21, 22, then 25 fills the third slot; 26-27 excluded)', individualsC.length === 3 && idsC.includes(jid(25)) && !idsC.includes(jid(26)) && !idsC.includes(jid(27)));
    const selC = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repC.salespersonId])).rows[0].initial_customer_selection;
    assert('C2 selection stays pending during the initial run (not frozen early)', selC?.status === 'pending');

    // Metadata during the pending initial import: may fill existing customers, never create rows
    await MessageHandler.handleContactsUpsert({ salespersonId: repC.salespersonId, salespersonName: 'x' }, [
      { id: jid(28), name: 'Contact Only' },
      { id: jid(21), name: 'Twenty One Renamed' },
    ]);
    await MessageHandler.handleChatsUpsert({ salespersonId: repC.salespersonId, salespersonName: 'x' }, [{ id: jid(29), name: 'Chat Only' }]);
    const idsC2 = await importedWaIds(repC.salespersonId);
    assert('C3 contacts.upsert during initial import creates no customer rows', !idsC2.includes(jid(28)));
    assert('C3 chats.upsert during initial import creates no customer rows', !idsC2.includes(jid(29)));
    const cFilled = (await db.query('SELECT display_name FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [repC.salespersonId, jid(21)])).rows[0];
    const dupCount = (await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [repC.salespersonId, jid(21)])).rows[0].n;
    assert('C3 existing selected customer is updated in place (single row, no duplicate)', Boolean(cFilled) && dupCount === 1);

    // Final chunk of the run completes the selection (freezes it)
    await MessageHandler.processBackgroundHistorySync(repC, { syncType: RECENT, progress: 100, messages: [msg('C_7', jid(22), 0.6)], contacts: [] }, { nowMs: Date.now() });
    const selC2 = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repC.salespersonId])).rows[0].initial_customer_selection;
    assert('C4 final chunk marks the selection completed', selC2?.status === 'completed');
    await MessageHandler.handleContactsUpsert({ salespersonId: repC.salespersonId, salespersonName: 'x' }, [{ id: jid(30), name: 'After Done' }]);
    const idsC3 = await importedWaIds(repC.salespersonId);
    assert('C4 after completion, contact metadata may create customers again (normal sync resumes)', idsC3.includes(jid(30)));

    // ---- Rep E: newly connected, NO history chunk yet (selection undecided) -------------
    const repE = await createRep('limit-test-E');
    await MessageHandler.handleContactsUpsert({ ...repE, salespersonName: 'x' }, [{ id: jid(60), name: 'Early Contact' }]);
    await MessageHandler.handleChatsUpsert({ ...repE, salespersonName: 'x' }, [{ id: jid(61), name: 'Early Chat' }]);
    const idsE = await importedWaIds(repE.salespersonId);
    assert('C6 contacts/chats before the first history chunk create no customers', !idsE.includes(jid(60)) && !idsE.includes(jid(61)));
    await MessageHandler.handleMessagesUpsert({ ...repE, salespersonName: 'x' }, {
      type: 'notify',
      messages: [{ key: { id: 'E_LIVE', remoteJid: jid(62), fromMe: false }, message: { conversation: 'hello live' }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Live Person' }],
    });
    const idsE2 = await importedWaIds(repE.salespersonId);
    assert('C6 live message is still ingested and creates its customer', idsE2.includes(jid(62)));

    // ---- Rep F: existing salesperson with an undecided selection is NOT locked ----------
    const repF = await createRep('limit-test-F');
    await CustomerModel.upsert({ salespersonId: repF.salespersonId, whatsappId: jid(70), phoneNumber: '+' + jid(70).split('@')[0], displayName: 'Existing F' });
    await MessageHandler.handleContactsUpsert({ ...repF, salespersonName: 'x' }, [{ id: jid(71), name: 'New Via Contact' }]);
    const idsF = await importedWaIds(repF.salespersonId);
    assert('C7 existing salesperson keeps normal contact creation', idsF.includes(jid(71)));
    await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [[repE.salespersonId, repF.salespersonId]]).catch(() => {});

    // ---- Concurrent decisions: only the first persisted selection wins ----------------
    const repD = await createRep('limit-test-D');
    const [r1, r2] = await Promise.all([
      WhatsAppSessionModel.claimInitialCustomerSelection(repD.salespersonId, { status: 'pending', selectedJids: [jid(41)] }),
      WhatsAppSessionModel.claimInitialCustomerSelection(repD.salespersonId, { status: 'pending', selectedJids: [jid(42)] }),
    ]);
    assert('C5 concurrent claims return the same stored selection', JSON.stringify(r1) === JSON.stringify(r2));
    assert('C5 stored selection is one of the candidates (no overwrite)', r1.selectedJids.length === 1);
    await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [[repC.salespersonId, repD.salespersonId]]).catch(() => {});
  } catch (err) {
    console.error('Unexpected error:', err);
    failed++;
  } finally {
    for (const rep of [repA, repB]) {
      await db.query('DELETE FROM salespersons WHERE id = $1', [rep.salespersonId]).catch(() => {});
    }
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    await db.pool?.end?.().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
