/**
 * Phase 11D.3 integration suite: verified duplicate consolidation on real PostgreSQL
 * (whatsapp_monitor_phase10f_test ONLY). Synthetic salespersons/JIDs; all rows removed at the end.
 */
const harness = require('./phase10fHarness');
const { assert, summarize, verifyLiveConnection } = harness;
const db = require('../../src/config/db');
const CustomerModel = require('../../src/models/customerModel');
const ConversationModel = require('../../src/models/conversationModel');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');
const IC = require('../../src/services/whatsapp/IdentityConsolidation');
const consolidationScript = require('../../src/scripts/consolidateVerifiedDuplicates');

const RUN = Date.now().toString(36);
const D = String(Date.now()).slice(-7);
const spIds = [];

async function sp(tag) {
  const r = await db.query(
    `INSERT INTO salespersons (name, phone_number, is_active, connection_status)
     VALUES ($1, $2, true, 'Connected') RETURNING id`,
    [`p11d3-${tag}-${RUN}`, `+9100${D}${tag === 'A' ? '1' : '2'}`]
  );
  spIds.push(r.rows[0].id);
  await db.query(
    `INSERT INTO whatsapp_sessions (salesperson_id, status, initial_customer_selection)
     VALUES ($1, 'Connected', $2::jsonb) ON CONFLICT (salesperson_id) DO NOTHING`,
    [r.rows[0].id, JSON.stringify({ status: 'pending', limit: 3, selectedJids: [`${D}${tag}L@lid`] })]
  );
  return r.rows[0].id;
}

async function customer(spId, waId, phone, name = null) {
  const r = await db.query(
    `INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, display_name, contact_type, lid_jid)
     VALUES ($1, $2, $3, $4, 'individual', $5) RETURNING id`,
    [spId, waId, phone, name, waId.endsWith('@lid') ? waId : null]
  );
  return r.rows[0].id;
}

async function message(spId, custId, convId, waId, text, ts, mediaId = null) {
  const r = await db.query(
    `INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type, message_text, message_timestamp, media_id)
     VALUES ($1, $2, $3, $4, 'incoming', 'text', $5, $6, $7) RETURNING id`,
    [convId, spId, custId, waId, text, ts, mediaId]
  );
  return r.rows[0].id;
}

async function run() {
  const live = await verifyLiveConnection(db.pool);
  assert('target is the isolated Phase 10F test database', live.db === harness.TARGET_DB, live.db);

  const A = await sp('A');
  const B = await sp('B');
  const pn = `${D}1@s.whatsapp.net`;
  const lid = `${RUN}1@lid`;
  const phone = `+${D}1`;

  // ---- Existing verified duplicate: PN row (canonical) + LID row (dup) with messages and media job
  await db.query("UPDATE whatsapp_sessions SET initial_customer_selection = $2::jsonb WHERE salesperson_id = $1", [A, JSON.stringify({ status: 'pending', limit: 3, selectedJids: [lid] })]);
  const pnCust = await customer(A, pn, phone, 'Ravi Kumar');
  const lidCust = await customer(A, lid, null, null);
  await db.query('INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)', [A, lid, pn]);
  const pnConv = (await ConversationModel.findOrCreate(A, pnCust)).id;
  const lidConv = (await ConversationModel.findOrCreate(A, lidCust)).id;
  const media = await db.query(
    `INSERT INTO media_attachments (file_name, file_path, mime_type) VALUES ('a.jpg','/x/a.jpg','image/jpeg') RETURNING id`
  );
  const mediaId = media.rows[0].id;
  await message(A, pnCust, pnConv, `${RUN}-pn1`, 'older pn', '2026-01-01T10:00:00Z');
  const lidMsgTs = '2026-03-01T10:00:00Z';
  const lidMsgId = await message(A, lidCust, lidConv, `${RUN}-lid1`, '', lidMsgTs, mediaId);
  await db.query(
    `INSERT INTO media_download_jobs (salesperson_id, conversation_id, message_id, whatsapp_message_id, media_id, status, priority, file_name, mime_type, attempt_count, max_attempts)
     VALUES ($1,$2,$3,$4,$5,'completed','live','a.jpg','image/jpeg',0,3)`,
    [A, lidConv, lidMsgId, `${RUN}-lid1`, mediaId]
  );

  // Dry-run is read-only
  const dry = await consolidationScript.main([]);
  assert('dry-run reports the verified pair', dry.verifiedPairs >= 1 && dry.mode === 'dry-run');
  const stillTwo = await db.query('SELECT COUNT(*)::int n FROM customers WHERE salesperson_id=$1 AND phone_number=$2 OR id=$3', [A, phone, lidCust]);
  assert('dry-run changes nothing', stillTwo.rows[0].n >= 2);

  // Refused without approval
  let refused = false;
  try { await consolidationScript.main(['--execute']); } catch { refused = true; }
  assert('execution refused without approval token', refused);

  // Execute with approval, scoped to salesperson A
  const bLidCust = await customer(B, `${RUN}B1@lid`, null, null);
  const bPn = await customer(B, `${D}2@s.whatsapp.net`, `+${D}2`, 'Other');
  await db.query('INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)', [B, `${RUN}B1@lid`, `${D}2@s.whatsapp.net`]);
  await db.query('UPDATE customers SET phone_number = $2 WHERE id = $1', [bLidCust, `+${D}2`]);
  await IC.reconcileLidMapping(A, `${RUN}B1@lid`, `${D}2@s.whatsapp.net`); // A has no such rows: must not touch B
  const bStillThere = await db.query('SELECT COUNT(*)::int n FROM customers WHERE id = $1', [bLidCust]);
  assert('salesperson isolation: A reconciliation never touches B rows', bStillThere.rows[0].n === 1);

  const run1 = await consolidationScript.main(['--execute', `--approval=${IC.APPROVAL_TOKEN}`, `--salesperson=${A}`]);
  assert('execution merges the verified pair', run1.merged >= 1, JSON.stringify(run1));

  const after = await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND (id=$2 OR whatsapp_id=$3)', [A, lidCust, lid]);
  assert('duplicate customer removed', after.rows.length === 0);
  const convs = await db.query('SELECT id, last_message_at, last_message_preview FROM conversations WHERE salesperson_id=$1 AND customer_id=$2', [A, pnCust]);
  assert('one canonical conversation remains', convs.rows.length === 1);
  const msgs = await db.query('SELECT COUNT(*)::int n FROM messages WHERE salesperson_id=$1 AND customer_id=$2', [A, pnCust]);
  assert('all messages preserved on the canonical customer', msgs.rows[0].n === 2, `n=${msgs.rows[0].n}`);
  assert('latest timestamp recomputed to the newest message', new Date(convs.rows[0].last_message_at).toISOString() === new Date(lidMsgTs).toISOString());
  assert('preview recomputed from the message type for empty text', convs.rows[0].last_message_preview === '[text]');
  const jobs = await db.query('SELECT conversation_id FROM media_download_jobs WHERE salesperson_id=$1 AND media_id=$2', [A, mediaId]);
  assert('media job repointed to the canonical conversation', jobs.rows[0]?.conversation_id === convs.rows[0].id);
  const mediaKept = await db.query('SELECT media_id FROM messages WHERE salesperson_id=$1 AND customer_id=$2 AND media_id IS NOT NULL', [A, pnCust]);
  assert('media reference preserved on its message', mediaKept.rows.length === 1);
  const names = await db.query('SELECT display_name, lid_jid FROM customers WHERE id=$1', [pnCust]);
  assert('canonical keeps its real name and gains the verified LID alias', names.rows[0].display_name === 'Ravi Kumar' && names.rows[0].lid_jid === lid);
  const sel = await db.query('SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id=$1', [A]);
  assert('initial selection keeps the LID reference and adds no extra slot', sel.rows[0].initial_customer_selection.selectedJids.length === 1 && sel.rows[0].initial_customer_selection.selectedJids[0] === lid);

  // Idempotent: second run finds nothing
  const run2 = await consolidationScript.main(['--execute', `--approval=${IC.APPROVAL_TOKEN}`, `--salesperson=${A}`]);
  assert('re-running consolidation is a no-op', run2.merged === 0);

  // ---- Rollback: failure after messages were repointed must leave the duplicate intact
  const pn2 = `${D}3@s.whatsapp.net`;
  const lid2 = `${RUN}3@lid`;
  const p2 = await customer(A, pn2, `+${D}3`, 'Rb');
  const l2 = await customer(A, lid2, null, null);
  await db.query('INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)', [A, lid2, pn2]);
  const l2Conv = (await ConversationModel.findOrCreate(A, l2)).id;
  await message(A, l2, l2Conv, `${RUN}-rb1`, 'rb', '2026-02-01T00:00:00Z');
  const origSanitize = CustomerModel.sanitizeDisplayName;
  CustomerModel.sanitizeDisplayName = () => { throw new Error('injected failure'); };
  let failed = false;
  try { await IC.reconcileLidMapping(A, lid2, pn2); } catch { failed = true; } finally { CustomerModel.sanitizeDisplayName = origSanitize; }
  assert('injected failure surfaces', failed);
  const rb = await db.query('SELECT COUNT(*)::int n FROM messages WHERE customer_id=$1', [l2]);
  const rbCust = await db.query('SELECT COUNT(*)::int n FROM customers WHERE id=$1', [l2]);
  assert('rollback keeps duplicate customer and its messages', rb.rows[0].n === 1 && rbCust.rows[0].n === 1);

  // ---- Late mapping: LID arrives with no phone; mapping lands; duplicate reconciles automatically
  const pn3 = `${D}4@s.whatsapp.net`;
  const lid3 = `${RUN}4@lid`;
  const p3 = await customer(A, pn3, `+${D}4`, null);
  const l3 = await customer(A, lid3, null, null);
  const l3Conv = (await ConversationModel.findOrCreate(A, l3)).id;
  await message(A, l3, l3Conv, `${RUN}-late1`, 'late', '2026-04-01T00:00:00Z');
  const pnConvLate = (await ConversationModel.findOrCreate(A, p3)).id;
  await message(A, p3, pnConvLate, `${RUN}-late0`, 'pn', '2026-03-01T00:00:00Z');
  await MessageHandler.persistMessage({ salespersonId: A, salespersonName: 'x', salespersonPhone: '+0', socket: null }, {
    remoteJid: pn3, customerPhone: `+${D}4`, isFromMe: false, messageId: `${RUN}-late2`, messageType: 'text', text: 'hi', timestamp: new Date().toISOString(), isGroup: false, isLid: false, participantJid: null, participantName: null, pushName: null,
  }, null, { isLive: true });
  await MessageHandler.persistMessage({ salespersonId: A, salespersonName: 'x', salespersonPhone: '+0', socket: null }, {
    remoteJid: lid3, customerPhone: null, isFromMe: false, messageId: `${RUN}-late3`, messageType: 'text', text: 'lid', timestamp: new Date().toISOString(), isGroup: false, isLid: true, participantJid: null, participantName: null, pushName: null,
  }, null, { isLive: true });
  const beforeMap = await db.query('SELECT COUNT(*)::int n FROM customers WHERE salesperson_id=$1 AND whatsapp_id IN ($2,$3)', [A, pn3, lid3]);
  assert('unverified LID and PN stay separate until the mapping is verified', beforeMap.rows[0].n === 2);
  await MessageHandler._reconcileVerifiedMapping(A, lid3, pn3);
  const afterMap = await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id IN ($2,$3)', [A, pn3, lid3]);
  assert('late verified mapping auto-reconciles to one canonical customer', afterMap.rows.length === 1 && afterMap.rows[0].id === p3);
  const lateConv = await db.query('SELECT COUNT(*)::int n FROM conversations WHERE salesperson_id=$1 AND customer_id=$2', [A, p3]);
  assert('one conversation after late reconciliation', lateConv.rows[0].n === 1);

  // ---- Concurrent history/live processing: reconcile races with live persistence of both keys
  const pn4 = `${D}5@s.whatsapp.net`;
  const lid4 = `${RUN}5@lid`;
  await customer(A, pn4, `+${D}5`, 'Conc');
  await customer(A, lid4, null, null);
  await db.query('INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)', [A, lid4, pn4]);
  const ctx = { salespersonId: A, salespersonName: 'x', salespersonPhone: '+0', socket: null };
  const base = { isFromMe: false, messageType: 'text', text: 'c', timestamp: new Date().toISOString(), isGroup: false, participantJid: null, participantName: null, pushName: null };
  await Promise.all([
    IC.reconcileLidMapping(A, lid4, pn4),
    MessageHandler.persistMessage(ctx, { ...base, remoteJid: lid4, customerPhone: null, messageId: `${RUN}-c1`, isLid: true }, null, { isLive: true }),
    MessageHandler.persistMessage(ctx, { ...base, remoteJid: pn4, customerPhone: `+${D}5`, messageId: `${RUN}-c2`, isLid: false }, null, { isLive: true }),
    IC.reconcileLidMapping(A, lid4, pn4),
  ]);
  const conc = await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND (whatsapp_id=$2 OR whatsapp_id=$3)', [A, pn4, lid4]);
  assert('concurrent reconcile + live PN/LID leaves exactly one customer', conc.rows.length === 1, `rows=${conc.rows.length}`);
  const concMsgs = await db.query('SELECT COUNT(*)::int n FROM messages WHERE salesperson_id=$1 AND whatsapp_message_id IN ($2,$3)', [A, `${RUN}-c1`, `${RUN}-c2`]);
  assert('concurrent messages are all preserved', concMsgs.rows[0].n === 2);

  // ---- Salesperson isolation for the B pair: A-scoped runs never change B's customers
  const bCount = await db.query('SELECT COUNT(*)::int n FROM customers WHERE salesperson_id=$1', [B]);
  assert('salesperson B data intact after A runs', bCount.rows[0].n >= 2);
}

(async () => {
  try {
    await run();
  } catch (err) {
    console.error('[Phase11D.3] error:', err.message);
    process.exitCode = 1;
  } finally {
    if (spIds.length) await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [spIds]).catch(() => {});
    await db.pool.end().catch(() => {});
  }
  const ok = summarize();
  process.exit(ok && !process.exitCode ? 0 : 1);
})();
