/**
 * Phase 11D.2 integration suite: real PostgreSQL, isolated whatsapp_monitor_phase10f_test ONLY.
 * Synthetic salespersons/JIDs only. Covers concurrent PN/LID live creation, late LID mapping,
 * ambiguous-row safety and salesperson isolation. Rows created here are removed at the end.
 */
const harness = require('./phase10fHarness');
const { assert, summarize, verifyLiveConnection } = harness;
const db = require('../../src/config/db');
const CustomerModel = require('../../src/models/customerModel');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');

const RUN = Date.now().toString(36);
const PHONE_DIGITS = '9198' + String(Date.now()).slice(-8);
const PN = `${PHONE_DIGITS}@s.whatsapp.net`;
const PHONE = `+${PHONE_DIGITS}`;
const LID = `${RUN}001@lid`;
const LID2 = `${RUN}002@lid`;
const created = { sp: [] };

async function makeSalesperson(tag) {
  const { rows } = await db.query(
    `INSERT INTO salespersons (name, phone_number, is_active, connection_status)
     VALUES ($1, $2, true, 'Connected') RETURNING id`,
    [`p11d2-${tag}-${RUN}`, `+${PHONE_DIGITS}${tag === 'B' ? '7' : '0'}`]
  );
  created.sp.push(rows[0].id);
  return rows[0].id;
}

function msg(remoteJid, id, extra = {}) {
  return {
    remoteJid,
    customerPhone: extra.customerPhone ?? (remoteJid.endsWith('@s.whatsapp.net') ? PHONE : null),
    isFromMe: false,
    messageId: id,
    messageType: 'text',
    text: 'hi',
    timestamp: new Date().toISOString(),
    isGroup: false,
    isLid: remoteJid.endsWith('@lid'),
    participantJid: null,
    participantName: null,
    pushName: extra.pushName || null,
  };
}

const ctx = (salespersonId) => ({ salespersonId, salespersonName: 'p11d2', salespersonPhone: '+0', socket: null });

async function customersFor(sp, phone) {
  const { rows } = await db.query(
    `SELECT id, whatsapp_id, phone_number FROM customers
      WHERE salesperson_id = $1 AND (phone_number = $2 OR whatsapp_id IN ($3, $4)) ORDER BY created_at`,
    [sp, phone, PN, LID]
  );
  return rows;
}

async function run() {
  const live = await verifyLiveConnection(db.pool);
  console.log(`[Phase11D.2] target database=${live.db} port=${live.port}`);
  assert('target is the isolated Phase 10F test database', live.db === harness.TARGET_DB);

  const spA = await makeSalesperson('A');
  const spB = await makeSalesperson('B');
  try {
    // 1. Concurrent PN + LID live creation with a verified mapping known up front
    await CustomerModel.storeLidMapping(spA, LID, PN);
    await Promise.all([
      MessageHandler.persistMessage(ctx(spA), msg(PN, `${RUN}-m1`), null, { isLive: true }),
      MessageHandler.persistMessage(ctx(spA), msg(LID, `${RUN}-m2`), null, { isLive: true }),
      MessageHandler.persistMessage(ctx(spA), msg(PN, `${RUN}-m3`), null, { isLive: true }),
      MessageHandler.persistMessage(ctx(spA), msg(LID, `${RUN}-m4`), null, { isLive: true }),
    ]);
    const concurrent = await customersFor(spA, PHONE);
    assert('concurrent PN/LID live creation yields exactly one customer per verified phone', concurrent.length === 1, JSON.stringify(concurrent));
    const convs = await db.query('SELECT COUNT(*)::int AS n FROM conversations WHERE salesperson_id=$1 AND customer_id=$2', [spA, concurrent[0]?.id]);
    assert('one conversation for the canonical customer', convs.rows[0].n === 1);
    const msgs = await db.query('SELECT COUNT(*)::int AS n FROM messages WHERE whatsapp_message_id LIKE $1', [`${RUN}-m%`]);
    assert('all four messages persisted (none lost)', msgs.rows[0].n === 4, `n=${msgs.rows[0].n}`);

    // 2. Late verified mapping: LID arrives first (no phone), mapping lands later, then PN chat
    const late = `${RUN}L`;
    const lateLid = `${late}@lid`;
    await MessageHandler.persistMessage(ctx(spA), msg(lateLid, `${RUN}-late1`, { customerPhone: null }), null, { isLive: true });
    const lateRows = await db.query('SELECT id, phone_number FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [spA, lateLid]);
    assert('unverified LID creates a LID-keyed row with no invented phone', lateRows.rows.length === 1 && lateRows.rows[0].phone_number === null);
    const latePn = `${PHONE_DIGITS}9@s.whatsapp.net`;
    await CustomerModel.storeLidMapping(spA, lateLid, latePn);
    const attached = await db.query('SELECT phone_number FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [spA, lateLid]);
    assert('late verified mapping attaches phone to the phone-less LID row', attached.rows[0]?.phone_number === `+${PHONE_DIGITS}9`);

    // 3. Ambiguous synthetic duplicates: a LID message must not create a third row
    const dupPhone = `+${PHONE_DIGITS}5`;
    await db.query(
      `INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, contact_type) VALUES ($1, $2, $3, 'individual'), ($1, $4, $3, 'individual')`,
      [spA, `${PHONE_DIGITS}5@s.whatsapp.net`, dupPhone, `${RUN}D@lid`]
    );
    await CustomerModel.storeLidMapping(spA, LID2, `${PHONE_DIGITS}5@s.whatsapp.net`);
    await MessageHandler.persistMessage(ctx(spA), msg(LID2, `${RUN}-amb`, { customerPhone: null }), null, { isLive: true });
    const amb = await db.query('SELECT whatsapp_id FROM customers WHERE salesperson_id=$1 AND phone_number=$2', [spA, dupPhone]);
    assert('ambiguous phone: no new row created for the LID chat', amb.rows.length === 2, `rows=${amb.rows.length}`);

    // 4. Salesperson isolation: same phone for spB creates its own row; spA is unchanged
    const beforeA = (await customersFor(spA, PHONE)).length;
    await MessageHandler.persistMessage(ctx(spB), msg(PN, `${RUN}-b1`), null, { isLive: true });
    const bRows = await customersFor(spB, PHONE);
    const afterA = (await customersFor(spA, PHONE)).length;
    assert('salesperson B gets its own customer row for the same phone', bRows.length === 1);
    assert('salesperson A customer count unchanged by salesperson B traffic', beforeA === afterA);
  } finally {
    // Synthetic cleanup (cascades to conversations, messages, lid_mappings)
    if (created.sp.length) {
      await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [created.sp]);
    }
    await db.pool.end();
  }
}

run()
  .then(() => {
    const ok = summarize();
    process.exit(ok ? 0 : 1);
  })
  .catch(async (err) => {
    console.error('[Phase11D.2] error:', err.message);
    await db.pool.end().catch(() => {});
    process.exit(1);
  });
