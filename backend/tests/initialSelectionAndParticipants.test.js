/**
 * Initial selection across chunks + group participant identity (targeted, test DB only).
 *
 * 1. Customers selected across history chunks: a first chunk with only one individual must not
 *    lock the selection to that one customer; later chunks fill the remaining slots (max 3).
 * 2. Group participants never show digits from a LID as a phone; digit-only push names are rejected;
 *    a verified alternate phone JID (participantAlt) is used when present.
 * 3. A LID participant with no verified phone is stored with no phone-derived name.
 *
 * Run: DB_NAME=whatsapp_monitor_phase10f_test NODE_ENV=test node tests/initialSelectionAndParticipants.test.js
 */

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

process.env.WA_INITIAL_CUSTOMER_LIMIT = '3';

const crypto = require('crypto');
const db = require('../src/config/db');
const Migrator = require('../src/db/migrator');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { proto } = require('@whiskeysockets/baileys');

const RECENT = proto.HistorySync.HistorySyncType.RECENT;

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

const jid = (n) => `9199980${String(n).padStart(4, '0')}@s.whatsapp.net`;
const GROUP = '120363100000000888@g.us';

function msg(id, remoteJid, hoursAgo, extra = {}) {
  return {
    key: { id, remoteJid, fromMe: false, ...(extra.key || {}) },
    message: { conversation: `text ${id}` },
    messageTimestamp: Math.floor(Date.now() / 1000) - Math.round(hoursAgo * 3600),
    ...(extra.pushName !== undefined ? { pushName: extra.pushName } : {}),
  };
}

async function createRep(name) {
  const id = crypto.randomUUID();
  const phone = `+9199${Math.floor(10000000 + Math.random() * 89999999)}`;
  await db.query(`INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, $2, $3, true, 'Connected')`, [id, name, phone]);
  await db.query(`INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo) VALUES ($1, 'Connected', 'baileys', false)`, [id]);
  return { salespersonId: id, salespersonName: name, salespersonPhone: phone };
}

async function individualIds(salespersonId) {
  const r = await db.query(
    `SELECT whatsapp_id FROM customers WHERE salesperson_id = $1 AND contact_type = 'individual' ORDER BY whatsapp_id`,
    [salespersonId]
  );
  return r.rows.map((x) => x.whatsapp_id);
}

async function run() {
  await db.testConnection();
  await Migrator.runMigrations();

  const repA = await createRep('selection-multichunk');
  const repP = await createRep('participant-identity');
  try {
    // ---- 1. Multi-chunk selection: chunk 1 has ONE individual only ------------------------
    const c1 = { syncType: RECENT, progress: 30, messages: [msg('MC_1', jid(81), 0.5), msg('MC_2', jid(81), 0.6)], contacts: [] };
    await MessageHandler.processBackgroundHistorySync(repA, c1, { nowMs: Date.now() });
    const c2 = { syncType: RECENT, progress: 60, messages: [msg('MC_3', jid(82), 1), msg('MC_4', jid(83), 2)], contacts: [] };
    await MessageHandler.processBackgroundHistorySync(repA, c2, { nowMs: Date.now() });
    const c3 = { syncType: RECENT, progress: 100, messages: [msg('MC_5', jid(84), 3)], contacts: [] };
    await MessageHandler.processBackgroundHistorySync(repA, c3, { nowMs: Date.now() });

    const idsA = await individualIds(repA.salespersonId);
    assert('S1 messages for ALL selected customers are imported when available (81, 82, 83)', [81, 82, 83].every((n) => idsA.includes(jid(n))));
    assert('S1 still at most 3 individual customers (84 excluded)', idsA.length === 3 && !idsA.includes(jid(84)));
    const msgCount = await db.query(
      `SELECT COUNT(*)::int AS n FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = ANY($2::varchar[])`,
      [repA.salespersonId, ['MC_1', 'MC_2', 'MC_3', 'MC_4']]
    );
    assert('S1 every message of the selected customers is stored', msgCount.rows[0].n === 4);

    // ---- 2. Group participant identities -------------------------------------------------
    // Existing salesperson (has an individual customer): limit is not applied, group history is normal
    await db.query(
      `INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, display_name, contact_type)
       VALUES ($1, $2, '+919999800099', 'Pre Existing', 'individual')`,
      [repP.salespersonId, jid(99)]
    );
    const lidDigitsPid = '2000000000002@lid';
    const participantsPayload = {
      syncType: RECENT,
      progress: 100,
      messages: [
        // LID participant, verified alternate phone JID present, no push name
        msg('P_1', GROUP, 0.2, { key: { participant: lidDigitsPid, participantAlt: jid(91) } }),
        // LID participant, no alternate, no push name: must NOT show LID digits as a phone
        msg('P_2', GROUP, 0.3, { key: { participant: '3000000000003@lid' } }),
        // Push name that is only digits (phone-like): must not be used as the name
        msg('P_3', GROUP, 0.4, { key: { participant: jid(92) }, pushName: '919998000092' }),
      ],
      contacts: [],
    };
    await MessageHandler.processBackgroundHistorySync(repP, participantsPayload, { nowMs: Date.now() });

    const rows = (await db.query(
      `SELECT whatsapp_message_id, participant_jid, participant_name FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id IN ('P_1','P_2','P_3') ORDER BY whatsapp_message_id`,
      [repP.salespersonId]
    )).rows;
    const byId = Object.fromEntries(rows.map((r) => [r.whatsapp_message_id, r]));
    const digitsOnly = (s) => typeof s === 'string' && /^\+?\d{6,}$/.test(s.trim());

    assert('P0 all three group messages are stored', Boolean(byId.P_1 && byId.P_2 && byId.P_3));
    assert('P1 LID digits are never stored as a participant name', !digitsOnly(byId.P_1?.participant_name) && !digitsOnly(byId.P_2?.participant_name));
    assert('P1 verified alternate phone JID is used as the participant identity', byId.P_1?.participant_jid === jid(91));
    assert('P2 LID participant without verified phone keeps LID as identity (no phone invented)', byId.P_2?.participant_jid === '3000000000003@lid');
    assert('P3 digit-only push name is rejected (no phone shown as name)', Boolean(byId.P_3) && !digitsOnly(byId.P_3.participant_name));

    const phoneFromLid = await db.query(
      `SELECT COUNT(*)::int AS n FROM customers WHERE salesperson_id = $1 AND phone_number IN ('+2000000000002', '+3000000000003')`,
      [repP.salespersonId]
    );
    assert('P4 no customer gets a phone number derived from a LID', phoneFromLid.rows[0].n === 0);
    const groupRows = await db.query(
      `SELECT contact_type FROM customers WHERE salesperson_id = $1 AND whatsapp_id = $2`,
      [repP.salespersonId, GROUP]
    );
    assert('P5 group identity stays a group customer, separate from participants', groupRows.rows[0]?.contact_type === 'group');

    // ---- 3. Concurrent chunks + restart: cap of 3 holds --------------------------------
    const repG = await createRep('selection-concurrent');
    const parallel = [0, 1, 2].map((k) => ({
      syncType: RECENT,
      progress: 40 + k,
      messages: [msg(`CC_${k}a`, jid(100 + k * 2), 1 + k), msg(`CC_${k}b`, jid(101 + k * 2), 2 + k)],
      contacts: [],
    }));
    await Promise.all(parallel.map((c) => MessageHandler.processBackgroundHistorySync(repG, c, { nowMs: Date.now() })));
    const afterParallel = await individualIds(repG.salespersonId);
    assert('R1 concurrent chunks never create more than 3 individual customers', afterParallel.length <= 3);
    const selG = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repG.salespersonId])).rows[0].initial_customer_selection;
    assert('R1 persisted selection holds at most 3 distinct customers', (selG?.selectedJids || []).length <= 3);

    // "Restart": a fresh chunk after process restart reads the persisted selection from the DB (no in-memory state)
    await MessageHandler.processBackgroundHistorySync(repG, { syncType: RECENT, progress: 100, messages: [msg('CC_R', jid(120), 0.1)], contacts: [] }, { nowMs: Date.now() });
    const afterRestart = await individualIds(repG.salespersonId);
    assert('R2 after restart, still at most 3 individual customers', afterRestart.length <= 3);
    const selG2 = (await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [repG.salespersonId])).rows[0].initial_customer_selection;
    assert('R2 selection is frozen to completed after the final chunk', selG2?.status === 'completed');
    await db.query('DELETE FROM salespersons WHERE id = $1', [repG.salespersonId]).catch(() => {});
  } catch (err) {
    console.error('Unexpected error:', err);
    failed++;
  } finally {
    await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [[repA.salespersonId, repP.salespersonId]]).catch(() => {});
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    await db.pool?.end?.().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
