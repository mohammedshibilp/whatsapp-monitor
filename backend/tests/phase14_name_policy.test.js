/**
 * Phase 14 checkpoint 1: approved customer name policy, on the approved isolated DB ONLY.
 *
 * Policy: saved contact names have highest priority. A meaningful existing profile name is preserved. PUSH_NAME
 * fills missing or placeholder names only. Verified phone and "Unknown number" are fallbacks, never stored names.
 * Positive cases prove legitimate updates still apply. Negative cases prove ordinary incoming messages and
 * PUSH_NAME events cannot overwrite a saved name or an existing meaningful profile name.
 */
const crypto = require('crypto');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const CustomerModel = require('../src/models/customerModel');
const MessageModel = require('../src/models/messageModel');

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
    [id, `p14-name ${label}`, `+1778${String(Math.floor(1000000 + Math.random() * 8999999))}`]
  );
  created.push(id);
  return id;
}
const JID = (n) => `1555017${String(n).padStart(4, '0')}@s.whatsapp.net`;
const PH = (n) => `+1555017${String(n).padStart(4, '0')}`;

const up = (sp, n, name, source) => CustomerModel.upsert({
  salespersonId: sp, whatsappId: JID(n), phoneNumber: PH(n), displayName: name, displayNameSource: source,
});
async function nameOf(sp, n) {
  const r = await db.query(
    'SELECT display_name, display_name_source FROM customers WHERE salesperson_id = $1 AND whatsapp_id = $2',
    [sp, JID(n)]
  );
  return r.rows[0] || null;
}
/** Ordinary incoming message through the one-round-trip function (the production live path). */
function incoming(sp, n, name, source, msgId) {
  return MessageModel.persistDirectViaFunction({
    salespersonId: sp, remoteJid: JID(n), lidJid: null, phone: PH(n), displayName: name, displayNameSource: source,
    lockKeys: [`phone:${PH(n)}`, `jid:${JID(n)}`], accountEpoch: null, ownerInstanceId: null, pairedJid: null,
    messageId: msgId, direction: 'incoming', messageType: 'text', messageText: 'x', participantJid: null,
    participantName: null, messageTimestamp: new Date(Date.now() - 1000), preview: 'x',
  });
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 checkpoint 1: customer name policy');
  console.log('======================================================================\n');
  assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

  try {
    const sp = await newRep('policy');

    // ---- Positive ----
    console.log('--- Positive: legitimate updates apply ---');
    await up(sp, 1, 'Saved Ravi', 'contact');
    await up(sp, 1, 'Saved Ravi Renamed', 'contact');
    assert('P1. A saved contact rename replaces the saved name', (await nameOf(sp, 1)).display_name === 'Saved Ravi Renamed');

    await up(sp, 2, PH(2), 'profile');
    assert('P2. Placeholder (phone number) is never stored as a name', (await nameOf(sp, 2)).display_name !== PH(2));
    await up(sp, 2, 'Profile Name', 'profile');
    assert('P3. A profile name fills a placeholder', (await nameOf(sp, 2)).display_name === 'Profile Name');

    await up(sp, 3, null, 'profile');
    const id3 = (await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [sp, JID(3)])).rows[0].id;
    await CustomerModel.fillMissingDisplayName(sp, id3, 'Push Filled', PH(3), null, 'profile');
    assert('P4. PUSH_NAME (fillMissingDisplayName) fills a missing name', (await nameOf(sp, 3)).display_name === 'Push Filled');

    const r5 = await incoming(sp, 5, 'Fresh Profile', 'profile', 'P14NAME_5');
    assert('P5. First incoming message stores its profile name (new contact)', r5.status === 'ok' && r5.customer.display_name === 'Fresh Profile');

    await up(sp, 6, 'Saved Six', 'contact');
    const r6 = await incoming(sp, 6, 'Contact Says Six', 'contact', 'P14NAME_6');
    assert('P6. A saved-contact source through the function replaces the stored name', r6.customer.display_name === 'Contact Says Six');

    // ---- Negative: saved names are never overwritten by ordinary incoming messages ----
    console.log('\n--- Negative: saved contact name protected ---');
    await up(sp, 10, 'Saved Ten', 'contact');
    await up(sp, 10, 'Profile Ten', 'profile');
    assert('N1. Profile name via upsert does not overwrite a saved name', (await nameOf(sp, 10)).display_name === 'Saved Ten' && (await nameOf(sp, 10)).display_name_source === 'contact');

    const r10 = await incoming(sp, 10, 'Profile Ten Again', 'profile', 'P14NAME_10');
    assert('N2. Ordinary incoming message (function) does not overwrite a saved name', r10.customer.display_name === 'Saved Ten');

    const row10 = await nameOf(sp, 10);
    await CustomerModel.upsertBatch(sp, [{ whatsappId: JID(10), phoneNumber: PH(10), displayName: 'Batch Profile', displayNameSource: 'profile' }]);
    assert('N3. Batch upsert (history/PUSH_NAME) does not overwrite a saved name', (await nameOf(sp, 10)).display_name === row10.display_name);

    const custId10 = (await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [sp, JID(10)])).rows[0].id;
    await CustomerModel.fillMissingDisplayName(sp, custId10, 'Push Ten', PH(10), null, 'profile');
    assert('N4. PUSH_NAME does not overwrite a saved name', (await nameOf(sp, 10)).display_name === 'Saved Ten');
    await CustomerModel.applyDisplayName(sp, custId10, 'Profile Direct', 'profile', PH(10));
    assert('N5. Profile direct update does not overwrite a saved name', (await nameOf(sp, 10)).display_name === 'Saved Ten');

    // ---- Negative: meaningful existing profile names are preserved ----
    console.log('\n--- Negative: meaningful existing profile name preserved ---');
    await up(sp, 20, 'Profile Twenty', 'profile');
    await up(sp, 20, 'Profile Twenty Changed', 'profile');
    assert('N6. Profile name via upsert does not overwrite an existing profile name', (await nameOf(sp, 20)).display_name === 'Profile Twenty');

    const r20 = await incoming(sp, 20, 'Profile Changed Via Message', 'profile', 'P14NAME_20');
    assert('N7. Ordinary incoming message does not overwrite an existing profile name', r20.customer.display_name === 'Profile Twenty');

    const custId20 = (await db.query('SELECT id FROM customers WHERE salesperson_id=$1 AND whatsapp_id=$2', [sp, JID(20)])).rows[0].id;
    await CustomerModel.fillMissingDisplayName(sp, custId20, 'Push Twenty', PH(20), null, 'profile');
    assert('N8. PUSH_NAME does not overwrite an existing profile name', (await nameOf(sp, 20)).display_name === 'Profile Twenty');
    await CustomerModel.applyDisplayName(sp, custId20, 'Direct Twenty', 'profile', PH(20));
    assert('N9. Profile direct update does not overwrite an existing profile name', (await nameOf(sp, 20)).display_name === 'Profile Twenty');

    // ---- Fallbacks: verified phone and Unknown number are never stored as names ----
    console.log('\n--- Fallbacks ---');
    await up(sp, 30, 'Unknown number', 'profile');
    const r30 = await incoming(sp, 30, PH(30), 'profile', 'P14NAME_30');
    assert('F2. A phone-number name is not stored (existing name kept or placeholder)',
      r30.customer.display_name !== PH(30));
    assert('F3. Sanitizer rejects phone and JID names', CustomerModel.sanitizeDisplayName(PH(30), PH(30), JID(30)) === null && CustomerModel.sanitizeDisplayName(JID(30), PH(30), JID(30)) === null);

    // ---- Contact rename can still happen after a profile was stored (saved names are the highest priority) ----
    await up(sp, 40, 'Profile Forty', 'profile');
    await up(sp, 40, 'Saved Forty', 'contact');
    assert('P7. Saved contact replaces a stored profile name', (await nameOf(sp, 40)).display_name === 'Saved Forty');
  } finally {
    for (const id of created) {
      await db.query('DELETE FROM messages WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM conversations WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1', [id]).catch(() => {});
    }
  }

  console.log(`\n  Phase 14 name policy Results: ${passed} Passed, ${failed} Failed`);
  return failed === 0;
}

runTests()
  .then(async (ok) => {
    console.log(ok ? '  [PASS] name policy suite' : '  [FAIL] name policy suite');
    await db.pool?.end?.().catch(() => {});
    process.exit(ok ? 0 : 1);
  })
  .catch(async (err) => {
    console.error('Test error:', err);
    await db.pool?.end?.().catch(() => {});
    process.exit(1);
  });
