/**
 * Phase 11D: direct-chat identity gate (no database required; CustomerModel methods are stubbed).
 * Verifies that PN/LID chats for one verified phone resolve to one canonical row, that display names
 * are never used for matching, and that salesperson scope is passed through.
 */
const assert = require('assert');
const CustomerModel = require('../src/models/customerModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

const SP_A = '11111111-1111-4111-8111-111111111111';
const SP_B = '22222222-2222-4222-8222-222222222222';
const PN = '919876543210@s.whatsapp.net';
const LID = '123456789012345@lid';
const PHONE = '+919876543210';

const original = {
  findIdentityMatches: CustomerModel.findIdentityMatches,
  adoptWhatsAppId: CustomerModel.adoptWhatsAppId,
};
let calls = [];
function stub({ matches = [], adopted = null }) {
  calls = [];
  CustomerModel.findIdentityMatches = async (sp, ids) => {
    calls.push({ sp, ids });
    return matches;
  };
  CustomerModel.adoptWhatsAppId = async (sp, id, jid) => {
    calls.push({ adopt: { sp, id, jid } });
    return adopted;
  };
}
const row = (over) => ({ id: 'c1', salesperson_id: SP_A, whatsapp_id: PN, phone_number: PHONE, lid_jid: null, contact_type: 'individual', created_at: '2026-01-01T00:00:00Z', ...over });
const gate = (sp, input) => MessageHandler._resolveDirectCustomerForMessage(sp, input);

async function run() {
  let passed = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      console.log(`  [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.message}`);
      process.exitCode = 1;
    } finally {
      CustomerModel.findIdentityMatches = original.findIdentityMatches;
      CustomerModel.adoptWhatsAppId = original.adoptWhatsAppId;
    }
  };

  await check('LID chat reuses the phone-keyed row instead of creating a second customer', async () => {
    stub({ matches: [row({})] });
    const r = await gate(SP_A, { remoteJid: LID, lidJid: LID, cleanPhone: PHONE });
    assert.strictEqual(r.id, 'c1');
    assert.strictEqual(calls.filter((c) => c.adopt).length, 0, 'must not re-key the PN row to a LID');
  });

  await check('PN chat adopts a LID-keyed row with the same verified phone', async () => {
    stub({ matches: [row({ id: 'c2', whatsapp_id: LID, lid_jid: LID })], adopted: row({ id: 'c2' }) });
    const r = await gate(SP_A, { remoteJid: PN, lidJid: null, cleanPhone: PHONE });
    assert.strictEqual(r, null, 'adopted row is keyed by the PN, so upsert updates it in place');
    assert.strictEqual(calls.find((c) => c.adopt).adopt.id, 'c2');
  });

  await check('ambiguous candidates prefer the PN row and never fall through to a new row', async () => {
    stub({ matches: [row({ id: 'lidrow', whatsapp_id: LID }), row({ id: 'pnrow', created_at: '2026-02-01T00:00:00Z' })] });
    const r = await gate(SP_A, { remoteJid: LID, lidJid: LID, cleanPhone: PHONE });
    assert.strictEqual(r.id, 'pnrow');
  });

  await check('no verified match returns null so the caller creates the row', async () => {
    stub({ matches: [] });
    assert.strictEqual(await gate(SP_A, { remoteJid: LID, lidJid: LID, cleanPhone: null }), null);
  });

  await check('exact same-key row is updated in place (no alternate row)', async () => {
    stub({ matches: [row({})] });
    assert.strictEqual(await gate(SP_A, { remoteJid: PN, cleanPhone: PHONE }), null);
  });

  await check('salesperson isolation: lookups are scoped to the requesting salesperson only', async () => {
    stub({ matches: [] });
    await gate(SP_B, { remoteJid: PN, cleanPhone: PHONE });
    assert.strictEqual(calls[0].sp, SP_B);
  });

  await check('a display name alone never matches a customer', async () => {
    stub({ matches: [] });
    const r = await gate(SP_A, { remoteJid: LID, lidJid: LID, cleanPhone: null });
    assert.strictEqual(r, null);
    assert.deepStrictEqual(Object.keys(calls[0].ids).sort(), ['lidJid', 'phoneNumber', 'whatsappId']);
  });

  await check('group JIDs are classified as groups and are never phone-derived', async () => {
    assert.strictEqual(CustomerModel.sanitizeDisplayName('120363000000000000@g.us', null, '120363000000000000@g.us'), null);
  });

  console.log(`\nPhase 11D identity tests: ${passed} passed`);
}

run();
