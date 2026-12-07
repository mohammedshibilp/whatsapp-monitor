/**
 * Phase 11D.4 integration suite (isolated whatsapp_monitor_phase10f_test ONLY).
 * Historical batch + live concurrency, SSE merge events, names, groups, selection limit, dry-run zero writes.
 */
const harness = require('./phase10fHarness');
const { assert, summarize, verifyLiveConnection } = harness;
const db = require('../../src/config/db');
const CustomerModel = require('../../src/models/customerModel');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');
const IC = require('../../src/services/whatsapp/IdentityConsolidation');
const consolidation = require('../../src/scripts/consolidateVerifiedDuplicates');

const RUN = Date.now().toString(36);
const D = String(Date.now()).slice(-7);
const spIds = [];
const sp = async (tag) => {
  const r = await db.query(`INSERT INTO salespersons (name, phone_number, is_active, connection_status) VALUES ($1,$2,true,'Connected') RETURNING id`,
    [`p11d4-${tag}-${RUN}`, `+9101${D}${tag === 'A' ? '1' : '2'}`]);
  spIds.push(r.rows[0].id);
  await db.query(`INSERT INTO whatsapp_sessions (salesperson_id, status, initial_customer_selection) VALUES ($1,'Connected',$2::jsonb)`,
    [r.rows[0].id, JSON.stringify({ status: 'pending', limit: 3, selectedJids: [] })]);
  return r.rows[0].id;
};
const sessionState = () => ({ lidToPn: new Map(), pnToLid: new Map(), contactsByJid: new Map(), chatsByJid: new Map(), pnToLidSet: new Set() });
const item = (remoteJid, id, extra = {}) => ({
  normalized: {
    remoteJid, messageId: id, customerPhone: remoteJid.endsWith('@s.whatsapp.net') ? `+${remoteJid.split('@')[0]}` : null,
    isFromMe: false, messageType: 'text', text: 'h', timestamp: new Date().toISOString(), isGroup: remoteJid.endsWith('@g.us'),
    isLid: remoteJid.endsWith('@lid'), participantJid: extra.participantJid || null, participantName: null, pushName: extra.pushName || null,
    direction: 'incoming',
  },
  rawMsg: null,
});
const ctxOf = (spId) => ({ salespersonId: spId, salespersonName: 'x', salespersonPhone: '+0', socket: null });
async function historical(spId, batch, state = sessionState()) {
  return MessageHandler._persistHistoricalBatchWithRetry({
    salespersonId: spId, context: ctxOf(spId), batch, sessionState: state, localLidToPn: new Map(),
    contactsByJid: new Map(), contactsByLid: new Map(), contactsByPhone: new Map(), chatsByJid: new Map(),
  });
}
async function count(q, p) { return (await db.query(q, p)).rows[0].n; }

async function run() {
  const live = await verifyLiveConnection(db.pool);
  assert('target is the isolated Phase 10F test database', live.db === harness.TARGET_DB, live.db);
  const A = await sp('A');
  const pn = `${D}1@s.whatsapp.net`;
  const lid = `${RUN}1@lid`;

  // 1. Historical batch with a verified mapping: LID chat aliases to the PN customer
  await CustomerModel.storeLidMapping(A, lid, pn);
  const h1 = await historical(A, [item(pn, `${RUN}-h1`, { pushName: 'Profile Ann' }), item(lid, `${RUN}-h2`)]);
  assert('historical batch persists both messages', h1.insertedRows.length === 2, `inserted=${h1.insertedRows.length}`);
  assert('historical LID chat creates no second customer', (await count('SELECT COUNT(*)::int n FROM customers WHERE salesperson_id=$1 AND (whatsapp_id=$2 OR whatsapp_id=$3)', [A, pn, lid])) === 1);
  assert('historical messages share one conversation', (await count(`SELECT COUNT(DISTINCT conversation_id)::int n FROM messages WHERE salesperson_id=$1 AND whatsapp_message_id LIKE $2`, [A, `${RUN}-h%`])) === 1);

  // 2. Concurrent historical + live on the same identities: nothing lost, one customer, one conversation
  const B2 = `${D}2@s.whatsapp.net`;
  const L2 = `${RUN}2@lid`;
  await CustomerModel.storeLidMapping(A, L2, B2);
  await Promise.all([
    historical(A, [item(B2, `${RUN}-c1`), item(L2, `${RUN}-c2`)]),
    MessageHandler.persistMessage(ctxOf(A), { ...item(L2, `${RUN}-c3`).normalized, isLid: true, customerPhone: null }, null, { isLive: true }),
    MessageHandler.persistMessage(ctxOf(A), { ...item(B2, `${RUN}-c4`).normalized, customerPhone: `+${D}2` }, null, { isLive: true }),
    historical(A, [item(L2, `${RUN}-c5`), item(B2, `${RUN}-c6`)]),
  ]);
  assert('concurrent history/live: one customer', (await count('SELECT COUNT(*)::int n FROM customers WHERE salesperson_id=$1 AND (whatsapp_id=$2 OR whatsapp_id=$3)', [A, B2, L2])) === 1);
  assert('concurrent history/live: one conversation', (await count(`SELECT COUNT(*)::int n FROM conversations c JOIN customers cu ON cu.id=c.customer_id WHERE c.salesperson_id=$1 AND cu.phone_number=$2`, [A, `+${D}2`])) === 1);
  assert('concurrent history/live: all six messages preserved', (await count(`SELECT COUNT(*)::int n FROM messages WHERE salesperson_id=$1 AND whatsapp_message_id LIKE $2`, [A, `${RUN}-c%`])) === 6);

  // 3. Verified duplicate exists; SSE merge event carries the canonical row and conversation remap
  const P3 = `${D}3@s.whatsapp.net`;
  const L3 = `${RUN}3@lid`;
  const p3 = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, display_name, contact_type) VALUES ($1,$2,$3,'Saved Name','individual') RETURNING id`, [A, P3, `+${D}3`]);
  const l3 = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id, lid_jid, contact_type) VALUES ($1,$2,$2,'individual') RETURNING id`, [A, L3]);
  await db.query(`INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)`, [A, L3, P3]);
  const lidConv = (await db.query(`INSERT INTO conversations (salesperson_id, customer_id) VALUES ($1,$2) RETURNING id`, [A, l3.rows[0].id])).rows[0].id;
  await db.query(`INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type, message_text, message_timestamp) VALUES ($1,$2,$3,$4,'incoming','text','lid msg','2026-05-01T00:00:00Z')`, [lidConv, A, l3.rows[0].id, `${RUN}-e1`]);
  const events = [];
  const listener = (e) => { if (e.mergedCustomerId) events.push(e); };
  MessageHandler._messageEvents.on('customer:updated', listener);
  try {
    await MessageHandler._reconcileVerifiedMapping(A, L3, P3);
  } finally {
    MessageHandler._messageEvents.off('customer:updated', listener);
  }
  assert('SSE: one customer_updated event after commit', events.length === 1, `events=${events.length}`);
  const ev = events[0] || {};
  assert('SSE: event removes the obsolete customer id', ev.mergedCustomerId === l3.rows[0].id);
  assert('SSE: event carries canonical row with conversation fields', ev.data?.id === p3.rows[0].id && ev.data?.conversation_id && ev.data?.display_name === 'Saved Name');
  assert('SSE: event remaps the conversation id', ev.mergedConversationId === lidConv && ev.conversationId === ev.data?.conversation_id);
  assert('SSE: event is salesperson-scoped', ev.salespersonId === A);

  // 4. Selected conversation id is stable: canonical conversation is the surviving one
  assert('selected conversation remapped to the surviving conversation', await count('SELECT COUNT(*)::int n FROM conversations WHERE id=$1', [ev.conversationId]) === 1);

  // 5. Names: saved contact beats profile name; placeholders never saved; groups use subject
  const named = await historical(A, [item(`${D}4@s.whatsapp.net`, `${RUN}-n1`, { pushName: 'Profile Only' })]);
  assert('profile name used when no saved contact exists', named.insertedRows.length === 1);
  const nm = await db.query(`SELECT display_name, phone_number FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2`, [A, `${D}4@s.whatsapp.net`]);
  assert('verified phone is normalized to +digits', nm.rows[0]?.phone_number === `+${D}4` && nm.rows[0]?.display_name === 'Profile Only');
  const savedJid = `${D}7@s.whatsapp.net`;
  const stSaved = sessionState();
  stSaved.contactsByJid.set(savedJid, { displayName: 'Saved Contact' });
  await historical(A, [item(savedJid, `${RUN}-s1`, { pushName: 'Profile Name' })], stSaved);
  const sv = await db.query(`SELECT display_name FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2`, [A, savedJid]);
  assert('saved contact name beats profile name', sv.rows[0]?.display_name === 'Saved Contact');
  const grp = `${RUN}G@g.us`;
  const st = sessionState();
  st.chatsByJid.set(grp, { groupSubject: 'Sales Team' });
  await historical(A, [item(grp, `${RUN}-g1`, { participantJid: `${D}5@s.whatsapp.net` })], st);
  const g = await db.query(`SELECT display_name, group_subject, contact_type, phone_number FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2`, [A, grp]);
  assert('group classified and named by subject, no phone', g.rows[0]?.contact_type === 'group' && g.rows[0]?.group_subject === 'Sales Team' && g.rows[0]?.phone_number === null);

  // 6. Selection: consolidation keeps references and does not consume extra limit slots
  const sel = { status: 'pending', limit: 3, selectedJids: [L3, `${D}6@s.whatsapp.net`] };
  await db.query(`UPDATE whatsapp_sessions SET initial_customer_selection=$2::jsonb WHERE salesperson_id=$1`, [A, JSON.stringify(sel)]);
  await IC.reconcileLidMapping(A, L3, P3);
  const after = (await db.query(`SELECT initial_customer_selection s FROM whatsapp_sessions WHERE salesperson_id=$1`, [A])).rows[0].s;
  assert('selection references and slot count unchanged after consolidation', after.selectedJids.length === 2 && after.selectedJids.includes(L3));

  // 7. Dry-run performs zero writes (snapshot all relevant tables)
  const snap = async () => (await db.query(`SELECT
      (SELECT COUNT(*) FROM customers)::text||'|'||(SELECT COUNT(*) FROM conversations)::text||'|'||(SELECT COUNT(*) FROM messages)::text||'|'||
      (SELECT COUNT(*) FROM lid_mappings)::text||'|'||(SELECT COALESCE(SUM(xmin::text::bigint),0) FROM customers)::text||'|'||
      (SELECT md5(COALESCE(string_agg(id::text||COALESCE(initial_customer_selection::text,''),','),'')) FROM whatsapp_sessions) AS s`)).rows[0].s;
  const before = await snap();
  const dry = await consolidation.main([]);
  assert('dry-run is reporting-only', dry.mode === 'dry-run');
  assert('dry-run performs zero writes', (await snap()) === before);
  let refused = false;
  try { await consolidation.main(['--execute', '--approval=wrong']); } catch { refused = true; }
  assert('execution refused with wrong approval', refused);
  assert('refused execution performs zero writes', (await snap()) === before);
}

(async () => {
  try { await run(); } catch (err) { console.error('[Phase11D.4] error:', err.message); process.exitCode = 1; }
  finally {
    if (spIds.length) await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [spIds]).catch(() => {});
    await db.pool.end().catch(() => {});
  }
  process.exit(summarize() && !process.exitCode ? 0 : 1);
})();
