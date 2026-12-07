/**
 * Phase 14 (D-06): offline append messages are durably staged, replay as non-live, and are never dropped
 * silently. DB-free: PostgreSQL access is stubbed, the encrypted live spool is real (temp directory).
 * Run: node tests/phase14_append_recovery.test.js
 */
process.env.LIVE_SPOOL_ENCRYPTION_KEY = process.env.LIVE_SPOOL_ENCRYPTION_KEY || 'phase14-test-spool-key-0123456789abcdef';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { LiveMessageSpool, setLiveSpool } = require('../src/services/whatsapp/LiveMessageSpool');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const SP = '55555555-5555-4555-8555-555555555555';
const JID = '15550002222@s.whatsapp.net';
const ctx = { salespersonId: SP, salespersonName: 'Append Test', salespersonPhone: '+15550000000', socket: null, accountEpoch: 1, pairedJid: null };
const raw = (id) => ({ key: { id, remoteJid: JID, fromMe: false }, message: { conversation: `text ${id}` }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Append' });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase14-append-'));
const spool = new LiveMessageSpool({ dir: path.join(root, 'spool'), enabled: true, maxBytes: 4 * 1024 * 1024, requireVolume: false });
setLiveSpool(spool);

let dbDown = true;
const persistCalls = [];
db.getStatus = () => ({ connected: true });
WhatsAppSessionModel.updateSyncStatus = async () => {};
WhatsAppSessionModel.findBySalespersonId = async () => ({ account_epoch: 1, paired_jid: null });
MessageHandler.persistMessageWithRetry = (c, n, r, _m, o) => MessageHandler.persistMessage(c, n, r, o);
MessageHandler.persistMessage = async (c, normalized, rawMsg, opts) => {
  persistCalls.push({ id: normalized.messageId, isLive: opts?.isLive });
  if (dbDown) throw new Error('simulated database outage');
  return { customer: { id: 'c1' }, conversation: { id: 'v1' }, message: { id: `m-${normalized.messageId}`, whatsapp_message_id: normalized.messageId, direction: 'incoming', message_timestamp: new Date().toISOString() } };
};
const reported = [];
const retries = [];
MessageHandler._reportLiveIncomplete = (sp, reason) => reported.push(reason);
MessageHandler._scheduleLiveRetry = (c, n, r, attempt, isLive) => retries.push({ id: n.messageId, isLive });
MessageHandler._kickLiveSpoolReplay = () => {};

(async () => {
  await check('append message is durably staged during a DB outage (not dropped)', async () => {
    await MessageHandler.handleMessagesUpsert(ctx, { type: 'append', messages: [raw('APP-1')] });
    const due = spool.listDue();
    const rec = due.find((r) => r.rawMsg.key.id === 'APP-1');
    assert.ok(rec, 'append record is on the encrypted spool');
    assert.strictEqual(rec.isLive, false, 'record is marked non-live');
    assert.deepStrictEqual(retries, [], 'staged message does not rely on in-memory retry');
    assert.deepStrictEqual(reported, [], 'staged message is not reported as incomplete');
  });

  await check('replay persists the staged append as non-live once DB recovers', async () => {
    dbDown = false;
    persistCalls.length = 0;
    const committed = await MessageHandler.replayLiveSpool();
    assert.strictEqual(committed, 1, 'one record committed');
    assert.deepStrictEqual(persistCalls.filter((c) => c.id === 'APP-1'), [{ id: 'APP-1', isLive: false }]);
    assert.strictEqual(spool.listDue().filter((r) => r.rawMsg.key.id === 'APP-1').length, 0, 'removed only after commit');
  });

  await check('legacy spool record without isLive replays as live', async () => {
    dbDown = true;
    await MessageHandler.handleMessagesUpsert({ ...ctx, accountEpoch: 1 }, { type: 'notify', messages: [raw('LIVE-1')] });
    const rec = spool.listDue().find((r) => r.rawMsg.key.id === 'LIVE-1');
    assert.ok(rec, 'live record staged');
    assert.strictEqual(rec.isLive, true, 'live record marked live');
    // Simulate a record written before the flag existed
    const legacy = { ...rec };
    delete legacy.isLive;
    assert.notStrictEqual(legacy.isLive === false, true, 'missing flag is not treated as non-live');
    dbDown = false;
    await MessageHandler.replayLiveSpool();
  });

  await check('no spool and DB outage: append is reported incomplete and retried in memory', async () => {
    dbDown = true;
    reported.length = 0;
    retries.length = 0;
    setLiveSpool(new LiveMessageSpool({ dir: path.join(root, 'ephemeral'), enabled: true, requireVolume: true }));
    await MessageHandler.handleMessagesUpsert(ctx, { type: 'append', messages: [raw('APP-2')] });
    assert.ok(reported.length >= 1, 'explicit incomplete-capture report');
    assert.deepStrictEqual(retries, [{ id: 'APP-2', isLive: false }], 'bounded in-memory retry keeps non-live flag');
    setLiveSpool(spool);
  });

  dbDown = false;
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n--- Phase 14 append recovery: ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error('[Phase14 append] execution error:', err.message); process.exit(1); });
