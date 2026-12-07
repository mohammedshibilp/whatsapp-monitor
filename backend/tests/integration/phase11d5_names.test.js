/**
 * Phase 11D.5 name-priority suite (isolated whatsapp_monitor_phase10f_test ONLY).
 * Saved contact > profile name > verified phone (placeholder never stored). Legacy NULL-source names are conservative.
 */
const harness = require('./phase10fHarness');
const { assert, summarize, verifyLiveConnection } = harness;
const db = require('../../src/config/db');
const CustomerModel = require('../../src/models/customerModel');
const MessageHandler = require('../../src/services/whatsapp/MessageHandler');
const IC = require('../../src/services/whatsapp/IdentityConsolidation');

const RUN = Date.now().toString(36);
const D = String(Date.now()).slice(-7);
const spIds = [];
async function sp(tag) {
  const r = await db.query(`INSERT INTO salespersons (name, phone_number, is_active, connection_status) VALUES ($1,$2,true,'Connected') RETURNING id`,
    [`p11d5-${tag}-${RUN}`, `+9102${D}${tag === 'A' ? '1' : '2'}`]);
  spIds.push(r.rows[0].id);
  return r.rows[0].id;
}
const up = (spId, wa, name, source, phone = null, extra = {}) => CustomerModel.upsert({
  salespersonId: spId, whatsappId: wa, phoneNumber: phone, displayName: name, displayNameSource: source, ...extra,
});
const nameOf = async (id) => (await db.query('SELECT display_name, display_name_source FROM customers WHERE id=$1', [id])).rows[0];

async function run() {
  const live = await verifyLiveConnection(db.pool);
  assert('target is the isolated Phase 10F test database', live.db === harness.TARGET_DB, live.db);
  const A = await sp('A');
  const B = await sp('B');

  // Saved contact name is never overwritten by a later profile name
  const j1 = `${D}1@s.whatsapp.net`;
  const c1 = await up(A, j1, 'Saved Ravi', 'contact', `+${D}1`);
  await up(A, j1, 'Profile Ravi', 'profile', `+${D}1`);
  let r = await nameOf(c1.id);
  assert('profile name does not overwrite a saved contact name', r.display_name === 'Saved Ravi' && r.display_name_source === 'contact');

  // Legitimate saved-contact rename is allowed
  await up(A, j1, 'Ravi Kumar', 'contact', `+${D}1`);
  r = await nameOf(c1.id);
  assert('saved contact rename is applied', r.display_name === 'Ravi Kumar');

  // Approved policy: an existing meaningful profile name is preserved; a later profile name does not replace it
  const j2 = `${D}2@s.whatsapp.net`;
  const c2 = await up(A, j2, 'Profile One', 'profile', `+${D}2`);
  await up(A, j2, 'Profile Two', 'profile', `+${D}2`);
  r = await nameOf(c2.id);
  assert('profile name does not overwrite an existing profile name', r.display_name === 'Profile One' && r.display_name_source === 'profile');
  await up(A, j2, 'Saved Two', 'contact', `+${D}2`);
  r = await nameOf(c2.id);
  assert('saved contact replaces a profile name', r.display_name === 'Saved Two' && r.display_name_source === 'contact');

  // Placeholders (verified phone text or JID) are never stored as names
  const j3 = `${D}3@s.whatsapp.net`;
  const c3 = await up(A, j3, `+${D}3`, 'contact', `+${D}3`);
  r = await nameOf(c3.id);
  assert('phone-number placeholder is never stored as a name', r.display_name === null && r.display_name_source === null);

  // Legacy row: name with NULL source is treated conservatively (profile cannot overwrite)
  const j4 = `${D}4@s.whatsapp.net`;
  const legacy = (await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id, phone_number, display_name, contact_type) VALUES ($1,$2,$3,'Legacy Name','individual') RETURNING id`, [A, j4, `+${D}4`])).rows[0];
  await up(A, j4, 'Profile Overwrite', 'profile', `+${D}4`);
  r = await nameOf(legacy.id);
  assert('legacy name with unknown source is not overwritten by a profile name', r.display_name === 'Legacy Name');
  await up(A, j4, 'Saved Legacy', 'contact', `+${D}4`);
  r = await nameOf(legacy.id);
  assert('legacy name may still be replaced by a saved contact name', r.display_name === 'Saved Legacy' && r.display_name_source === 'contact');

  // Batch upsert honors the same rule
  const j5 = `${D}5@s.whatsapp.net`;
  await CustomerModel.upsertBatch(A, [{ whatsappId: j5, phoneNumber: `+${D}5`, displayName: 'Saved Five', displayNameSource: 'contact' }]);
  await CustomerModel.upsertBatch(A, [{ whatsappId: j5, phoneNumber: `+${D}5`, displayName: 'Profile Five', displayNameSource: 'profile' }]);
  const b5 = (await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [A, j5])).rows[0];
  r = await nameOf(b5.id);
  assert('batch upsert: profile name never overwrites saved name', r.display_name === 'Saved Five');

  // Live path: saved contact name beats a later pushName and is kept
  const j6 = `${D}6@s.whatsapp.net`;
  await up(A, j6, 'Saved Six', 'contact', `+${D}6`);
  await MessageHandler.persistMessage({ salespersonId: A, salespersonName: 'x', salespersonPhone: '+0', socket: null }, {
    remoteJid: j6, customerPhone: `+${D}6`, isFromMe: false, messageId: `${RUN}-n6`, messageType: 'text', text: 'hi',
    timestamp: new Date().toISOString(), isGroup: false, isLid: false, participantJid: null, participantName: null, pushName: 'Push Six',
  }, null, { isLive: true });
  const c6 = (await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [A, j6])).rows[0];
  r = await nameOf(c6.id);
  assert('live pushName does not overwrite a saved contact name', r.display_name === 'Saved Six');

  // Consolidation keeps the higher-priority name (profile dup must not beat saved canonical; saved dup beats profile canonical)
  const pnA = `${D}7@s.whatsapp.net`;
  const lidA = `${RUN}7@lid`;
  const pnCust = await up(A, pnA, 'Profile Canon', 'profile', `+${D}7`);
  const lidCust = (await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id, lid_jid, display_name, display_name_source, contact_type) VALUES ($1,$2,$2,'Saved Dup','contact','individual') RETURNING id`, [A, lidA])).rows[0];
  await db.query('INSERT INTO lid_mappings (salesperson_id, lid_jid, phone_jid) VALUES ($1,$2,$3)', [A, lidA, pnA]);
  await db.query('UPDATE customers SET phone_number=$2 WHERE id=$1', [lidCust.id, `+${D}7`]);
  await IC.reconcileLidMapping(A, lidA, pnA);
  r = await nameOf(pnCust.id);
  assert('consolidation: saved duplicate name beats profile canonical name', r.display_name === 'Saved Dup' && r.display_name_source === 'contact');

  // Salesperson isolation: same JID in B is an independent row with its own name
  const bc = await up(B, j1, 'Other Tenant', 'contact', `+${D}1`);
  r = await nameOf(c1.id);
  assert('salesperson isolation: B name does not change A customer', r.display_name === 'Ravi Kumar' && bc.id !== c1.id);
}

(async () => {
  try { await run(); } catch (err) { console.error('[Phase11D.5] error:', err.message); process.exitCode = 1; }
  finally {
    if (spIds.length) await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [spIds]).catch(() => {});
    await db.pool.end().catch(() => {});
  }
  process.exit(summarize() && !process.exitCode ? 0 : 1);
})();
