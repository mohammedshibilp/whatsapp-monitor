/**
 * Phase 12E: during the pending first-connection import, only selectedJids may create customer rows
 * from chat/contact metadata. Synthetic random salesperson; approved test DB only.
 */
const crypto = require('crypto');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase();
const db = require('../src/config/db');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const CustomerModel = require('../src/models/customerModel');

let passed = 0;
let failed = 0;
function assert(name, cond) {
  if (cond) { passed++; console.log(`  [PASS] ${name}`); } else { failed++; console.log(`  [FAIL] ${name}`); }
}

(async () => {
  const salespersonId = crypto.randomUUID();
  const phone = '+1555' + String(Math.floor(1000000 + Math.random() * 8999999));
  const jidSelected = `${String(Math.floor(1e10 + Math.random() * 8e9))}@s.whatsapp.net`;
  const jidOther = `${String(Math.floor(1e10 + Math.random() * 8e9))}@s.whatsapp.net`;
  try {
    await db.testConnection();
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, 'Gate Test Rep', $2, true, 'Connected')`,
      [salespersonId, phone]
    );
    await WhatsAppSessionModel.upsertSession({ salespersonId, status: 'Connected', syncStatus: 'Initial sync pending' });
    await WhatsAppSessionModel.claimInitialCustomerSelection(salespersonId, {
      status: 'pending',
      limit: 3,
      selectedJids: [jidSelected],
      decidedAt: new Date().toISOString(),
    });

    const context = { salespersonId, salespersonName: 'Gate Test Rep', socket: null };
    await MessageHandler.handleChatsUpsert(context, [
      { id: jidSelected, name: 'Selected' },
      { id: jidOther, name: 'Other' },
    ]);
    await MessageHandler.handleContactsUpsert(context, [
      { id: jidOther, name: 'Other' },
    ]);

    const selectedRow = await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, jidSelected);
    const otherRow = await CustomerModel.findBySalespersonAndWhatsAppId(salespersonId, jidOther);
    assert('selected JID passes the pending import gate and gets a customer row', Boolean(selectedRow));
    assert('non-selected JID is still blocked during the pending import', !otherRow);
  } catch (err) {
    failed++;
    console.log(`  [FAIL] unexpected error: ${err.code || ''} ${err.message}`);
  } finally {
    await db.query('DELETE FROM customers WHERE salesperson_id = $1', [salespersonId]).catch(() => {});
    await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [salespersonId]).catch(() => {});
    await db.query('DELETE FROM salespersons WHERE id = $1', [salespersonId]).catch(() => {});
  }
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
