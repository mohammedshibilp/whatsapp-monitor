/**
 * Phase 18: database-boundary fence for inactive salespersons (migration 016).
 * Run through the approved guard: node scripts/testing/runApprovedDb.js tests/phase18_inactive_fence.test.js
 *
 * [DB] real PostgreSQL on the approved database only (identity asserted before any write).
 * Deterministic race: connection A holds the SHARE lock taken by a write; connection B deactivates the salesperson
 * and must block until A commits; any write started after deactivation must raise SQLSTATE WM001.
 */
const assert = require('assert');
const db = require('../src/config/db');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const MediaService = require('../src/services/media/mediaService');
const SalespersonModel = require('../src/models/salespersonModel');
const AdminUserModel = require('../src/models/adminUserModel');
const ConnectionManager = require('../src/services/whatsapp/ConnectionManager');
const whatsappController = require('../src/controllers/whatsappController');
const salespersonController = require('../src/controllers/salespersonController');
const authController = require('../src/controllers/authController');
const sseRegistry = require('../src/services/sseStreamRegistry');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const {
  isPermanentFenceCode,
  isInactiveAccountCode,
  STALE_MESSAGE_WRITE,
} = require('../src/services/whatsapp/messageWriterFence');

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const check = async (label, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] [DB] ${label}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] [DB] ${label}: ${err.message}`);
  }
};

const checkStub = async (label, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] [STUB] ${label}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] [STUB] ${label}: ${err.message}`);
  }
};

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

async function newSalesperson(tag) {
  const phone = `+9990${Date.now() % 10000000}${tag}`.slice(0, 30);
  const r = await db.query(
    `INSERT INTO salespersons (name, phone_number, is_active, connection_status)
     VALUES ($1, $2, true, 'Not Connected') RETURNING id`,
    [`phase18 fence synthetic ${tag}`, phone]
  );
  return r.rows[0].id;
}

async function newCustomer(client, spId, tag) {
  const r = await client.query(
    `INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2) RETURNING id`,
    [spId, `phase18-${tag}-${Date.now()}@s.whatsapp.net`]
  );
  return r.rows[0].id;
}

async function main() {
  console.log('phase18_inactive_fence');
  await db.testConnection();
  const who = await db.query('SELECT current_database() AS name');
  assert.strictEqual(who.rows[0].name, APPROVED_DB, `refusing to write: connected to ${who.rows[0].name}`);
  console.log(`  identity: database=${who.rows[0].name} (approved)`);

  await check('migration 016 installs the fence trigger on all four tables', async () => {
    const r = await db.query(`
      SELECT event_object_table AS t FROM information_schema.triggers
      WHERE trigger_name LIKE 'trg_fence_inactive_%' GROUP BY event_object_table ORDER BY 1`);
    const tables = r.rows.map((x) => x.t);
    assert.deepStrictEqual(tables, ['conversations', 'customers', 'messages', 'whatsapp_auth_keys']);
  });

  await check('migration 016 adds monitoring authorization and media revoked_at columns', async () => {
    const r = await db.query(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE (table_name='salespersons' AND column_name IN ('monitoring_authorized_at','monitoring_authorized_by'))
         OR (table_name='media_attachments' AND column_name='revoked_at')`);
    assert.strictEqual(r.rows.length, 3);
  });

  // ---- Race A: a write holds the share lock, deactivation must wait for it, then later writes are fenced.
  await check('race: deactivation waits for an in-flight write, then later writes raise WM001', async () => {
    const spId = await newSalesperson('a');
    const A = await db.pool.connect();
    const B = await db.pool.connect();
    try {
      await A.query('BEGIN');
      const custId = await newCustomer(A, spId, 'race-a');        // A holds FOR SHARE on the salesperson row

      await B.query('BEGIN');
      let deactivated = false;
      const deactivation = B.query('UPDATE salespersons SET is_active = false WHERE id = $1', [spId])
        .then(() => { deactivated = true; });
      await sleep(400);
      assert.strictEqual(deactivated, false, 'deactivation must block while the write is in flight');

      await A.query('COMMIT');                                    // write committed while still active
      await deactivation;
      await B.query('COMMIT');
      assert.strictEqual(deactivated, true, 'deactivation completes after the write commits');

      // Write attempted after deactivation: must be rejected by the database, not by application code.
      await assert.rejects(
        db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2)`, [spId, `late-${Date.now()}@s.whatsapp.net`]),
        (err) => err.code === 'WM001'
      );
      assert.ok(custId, 'pre-deactivation write committed');
    } finally {
      await A.query('ROLLBACK').catch(() => {});
      await B.query('ROLLBACK').catch(() => {});
      A.release();
      B.release();
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);  // own synthetic row only (cascades)
    }
  });

  // ---- Race B: deactivation commits first; an in-flight write that started afterwards must be fenced.
  await check('race: write that starts after deactivation commits is rejected on every fenced table', async () => {
    const spId = await newSalesperson('b');
    try {
      await db.query('UPDATE salespersons SET is_active = false WHERE id = $1', [spId]);
      const cust = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2) RETURNING id`,
        [spId, `after-${Date.now()}@s.whatsapp.net`]).catch((e) => e);
      assert.strictEqual(cust.code, 'WM001', 'customers insert fenced');

      // A customer row cannot be created for the inactive account, so the other tables are checked with a
      // row that predates deactivation: the fence must reject new conversations and messages for it too.
      const spId2 = await newSalesperson('b2');
      try {
        const c2 = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2) RETURNING id`,
          [spId2, `pre-${Date.now()}@s.whatsapp.net`]);
        await db.query('UPDATE salespersons SET is_active = false WHERE id = $1', [spId2]);
        const conv = await db.query(`INSERT INTO conversations (salesperson_id, customer_id) VALUES ($1, $2) RETURNING id`,
          [spId2, c2.rows[0].id]).catch((e) => e);
        assert.strictEqual(conv.code, 'WM001', 'conversation insert fenced');
        const msg = await db.query(
          `INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_timestamp)
           VALUES (gen_random_uuid(), $1, $2, $3, 'incoming', now())`,
          [spId2, c2.rows[0].id, `m-${Date.now()}`]).catch((e) => e);
        assert.strictEqual(msg.code, 'WM001', 'message insert fenced');
      } finally {
        await db.query('DELETE FROM salespersons WHERE id = $1', [spId2]);
      }

      const keyErr = await db.query(
        `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload) VALUES ($1, $2, $3)`,
        [spId, `phase18-${Date.now()}`, Buffer.from('x')]
      ).catch((e) => e);
      assert.strictEqual(keyErr.code, 'WM001', 'auth key insert fenced');
    } finally {
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);
    }
  });

  await check('reactivation lifts the fence (fence is state-based, not a permanent tombstone)', async () => {
    const spId = await newSalesperson('c');
    try {
      await db.query('UPDATE salespersons SET is_active = false WHERE id = $1', [spId]);
      await db.query('UPDATE salespersons SET is_active = true WHERE id = $1', [spId]);
      const r = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2) RETURNING id`,
        [spId, `react-${Date.now()}@s.whatsapp.net`]);
      assert.strictEqual(r.rows.length, 1);
    } finally {
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);
    }
  });

  await check('WM001 is permanent and is classified as inactive account (not a stale fence)', async () => {
    assert.strictEqual(isInactiveAccountCode('WM001'), true);
    assert.strictEqual(isPermanentFenceCode('WM001'), true);
    assert.strictEqual(isPermanentFenceCode(STALE_MESSAGE_WRITE), true);
    assert.strictEqual(isInactiveAccountCode(STALE_MESSAGE_WRITE), false);
  });

  // ---- Item 4 [DB]: edit and revoke against real rows, preview updated only when the message is the latest
  await check('edit and revoke update the conversation preview only for the latest message; revoked media is blocked', async () => {
    const spId = await newSalesperson('d');
    let mediaId = null;
    try {
      const cust = await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2) RETURNING id`,
        [spId, `rev-${Date.now()}@s.whatsapp.net`]);
      const custId = cust.rows[0].id;
      const conv = await db.query(
        `INSERT INTO conversations (salesperson_id, customer_id, last_message_preview) VALUES ($1, $2, 'latest text') RETURNING id`,
        [spId, custId]);
      const convId = conv.rows[0].id;
      const media = await db.query(
        `INSERT INTO media_attachments (file_name, file_path, mime_type) VALUES ('p.jpg', 'x/p.jpg', 'image/jpeg') RETURNING id`);
      mediaId = media.rows[0].id;
      const oldId = `old-${Date.now()}`;
      const newId = `new-${Date.now()}`;
      await db.query(
        `INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type, message_text, media_id, message_timestamp)
         VALUES ($1, $2, $3, $4, 'incoming', 'image', 'caption', $5, now() - interval '1 minute')`,
        [convId, spId, custId, oldId, mediaId]);
      await db.query(
        `INSERT INTO messages (conversation_id, salesperson_id, customer_id, whatsapp_message_id, direction, message_type, message_text, message_timestamp)
         VALUES ($1, $2, $3, $4, 'incoming', 'text', 'latest text', now())`,
        [convId, spId, custId, newId]);

      const preview = async () => (await db.query('SELECT last_message_preview FROM conversations WHERE id = $1', [convId])).rows[0].last_message_preview;

      await MessageModel.applyEdit(spId, newId, 'edited latest');
      assert.strictEqual(await preview(), 'edited latest', 'editing the latest message updates the preview');

      await MessageModel.applyEdit(spId, oldId, 'edited older');
      assert.strictEqual(await preview(), 'edited latest', 'editing an older message leaves the preview unchanged');

      await MessageModel.applyRevoke(spId, oldId);
      const mediaRow = await db.query('SELECT revoked_at FROM media_attachments WHERE id = $1', [mediaId]);
      assert.ok(mediaRow.rows[0].revoked_at, 'revoke marks the attachment revoked');
      assert.strictEqual(await preview(), 'edited latest', 'revoking an older message leaves the preview unchanged');

      // Revoked attachment: no stream, no signed URL, and a queued download cannot restore it
      assert.strictEqual(await MediaService.getMediaForStreaming(mediaId), null, 'revoked media is not served');
      const restored = await MediaModel.updateDownloadedFile(mediaId, { fileName: 'p.jpg', filePath: 'y/p.jpg', mimeType: 'image/jpeg', fileSizeBytes: 3, checksum: 'abc' });
      assert.strictEqual(restored, null, 'queued download cannot restore a revoked attachment');

      await MessageModel.applyRevoke(spId, newId);
      assert.strictEqual(await preview(), '[Message deleted by sender]', 'revoking the latest message replaces the preview');
    } finally {
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);   // cascades to customers, conversations, messages
      if (mediaId) await db.query('DELETE FROM media_attachments WHERE id = $1', [mediaId]);
    }
  });

  // ---- Item 2 [STUB]: monitoring authorization gate and recorded withdrawal
  await checkStub('connect is refused without recorded monitoring authorization (no socket started)', async () => {
    const realFind = SalespersonModel.findById;
    const realInit = ConnectionManager.initiateConnection;
    let started = false;
    SalespersonModel.findById = async () => ({ id: 's1', is_active: true, monitoring_authorized_at: null });
    ConnectionManager.initiateConnection = async () => { started = true; return {}; };
    try {
      const res = fakeRes();
      await whatsappController.connect({ params: { salespersonId: 's1' } }, res, (e) => { throw e; });
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(res.body.code, 'MONITORING_NOT_AUTHORIZED');
      assert.strictEqual(started, false);
    } finally { SalespersonModel.findById = realFind; ConnectionManager.initiateConnection = realInit; }
  });

  await checkStub('connect proceeds once authorization is recorded', async () => {
    const realFind = SalespersonModel.findById;
    const realInit = ConnectionManager.initiateConnection;
    SalespersonModel.findById = async () => ({ id: 's1', is_active: true, monitoring_authorized_at: new Date() });
    ConnectionManager.initiateConnection = async () => ({ status: 'Initializing' });
    try {
      const res = fakeRes();
      await whatsappController.connect({ params: { salespersonId: 's1' } }, res, (e) => { throw e; });
      assert.strictEqual(res.statusCode, 200);
    } finally { SalespersonModel.findById = realFind; ConnectionManager.initiateConnection = realInit; }
  });

  await checkStub('withdrawing authorization stops the socket before the withdrawal is recorded', async () => {
    const order = [];
    const realFind = SalespersonModel.findById;
    const realSet = SalespersonModel.setMonitoringAuthorization;
    const realDisconnect = ConnectionManager.disconnect;
    SalespersonModel.findById = async () => ({ id: 's1' });
    SalespersonModel.setMonitoringAuthorization = async () => { order.push('record'); return { id: 's1' }; };
    ConnectionManager.disconnect = async () => { order.push('disconnect'); };
    try {
      const res = fakeRes();
      await salespersonController.setMonitoringAuthorization({ params: { id: 's1' }, body: { authorized: false }, user: { id: 'u1' } }, res, (e) => { throw e; });
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(order, ['disconnect', 'record']);
    } finally {
      SalespersonModel.findById = realFind; SalespersonModel.setMonitoringAuthorization = realSet; ConnectionManager.disconnect = realDisconnect;
    }
  });

  await checkStub('authorization requires a written basis of at least 10 characters', async () => {
    const res = fakeRes();
    await salespersonController.setMonitoringAuthorization({ params: { id: 's1' }, body: { authorized: true, basis: 'short' }, user: { id: 'u1' } }, res, (e) => { throw e; });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.code, 'AUTHORIZATION_BASIS_REQUIRED');
  });

  // ---- Item 3 [STUB]: revocation closes open streams; password change and logout revoke the session
  await checkStub('closeAllForUser ends every open stream for that user only, and unregister is idempotent', async () => {
    let closedA = 0; let closedB = 0; let closedOther = 0;
    const unA = sseRegistry.registerStream('u-rev', () => { closedA++; });
    sseRegistry.registerStream('u-rev', () => { closedB++; });
    sseRegistry.registerStream('u-other', () => { closedOther++; });
    assert.strictEqual(sseRegistry.closeAllForUser('u-rev'), 2);
    assert.strictEqual(closedA, 1);
    assert.strictEqual(closedB, 1);
    assert.strictEqual(closedOther, 0);
    unA();
    unA();
    assert.strictEqual(sseRegistry.openStreamCount('u-rev'), 0);
    sseRegistry.closeAllForUser('u-other');
  });

  await checkStub('password change bumps session_version, closes streams and asks the client to sign in again', async () => {
    let bumped = null;
    let streamClosed = false;
    const realFind = AdminUserModel.findByIdWithPassword;
    const realVerify = AdminUserModel.verifyPassword;
    const realHash = AdminUserModel.hashPassword;
    const realUpdate = AdminUserModel.updatePassword;
    const realBump = AdminUserModel.bumpSessionVersion;
    AdminUserModel.findByIdWithPassword = async () => ({ id: 'pw-user', password_hash: 'h' });
    AdminUserModel.verifyPassword = async () => true;
    AdminUserModel.hashPassword = async () => 'new-hash';
    AdminUserModel.updatePassword = async () => {};
    AdminUserModel.bumpSessionVersion = async (id) => { bumped = id; return 2; };
    const unregister = sseRegistry.registerStream('pw-user', () => { streamClosed = true; });
    try {
      const res = fakeRes();
      await authController.changePassword({ user: { id: 'pw-user' }, body: { currentPassword: 'old-password-1', newPassword: 'new-password-22' } }, res, (e) => { throw e; });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.reauthenticate, true);
      assert.strictEqual(bumped, 'pw-user');
      assert.strictEqual(streamClosed, true);
    } finally {
      unregister();
      AdminUserModel.findByIdWithPassword = realFind; AdminUserModel.verifyPassword = realVerify;
      AdminUserModel.hashPassword = realHash; AdminUserModel.updatePassword = realUpdate; AdminUserModel.bumpSessionVersion = realBump;
    }
  });

  await checkStub('logout bumps session_version and closes that user\'s streams', async () => {
    let bumped = null;
    let streamClosed = false;
    const realBump = AdminUserModel.bumpSessionVersion;
    AdminUserModel.bumpSessionVersion = async (id) => { bumped = id; return 3; };
    const unregister = sseRegistry.registerStream('lo-user', () => { streamClosed = true; });
    try {
      const res = fakeRes();
      await authController.logout({ user: { id: 'lo-user' } }, res, (e) => { throw e; });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(bumped, 'lo-user');
      assert.strictEqual(streamClosed, true);
    } finally {
      unregister();
      AdminUserModel.bumpSessionVersion = realBump;
    }
  });

  // ---- Item 5 [STUB]: view-once and disappearing media are never unwrapped or stored
  await checkStub('view-once and disappearing media are not unwrapped; disappearing text still is', async () => {
    const unwrap = MessageHandler.unwrapMessageContent;
    const image = { imageMessage: { mimetype: 'image/jpeg', url: 'x' } };
    assert.ok(unwrap(image).imageMessage, 'plain media is unwrapped as before');
    assert.deepStrictEqual(unwrap({ viewOnceMessageV2: { message: image } }), {}, 'view-once media is not unwrapped');
    assert.deepStrictEqual(unwrap({ viewOnceMessage: { message: image } }), {}, 'legacy view-once is not unwrapped');
    assert.deepStrictEqual(unwrap({ ephemeralMessage: { message: image } }), {}, 'disappearing media is not stored');
    const eph = unwrap({ ephemeralMessage: { message: { conversation: 'hello' } } });
    assert.strictEqual(eph.conversation, 'hello', 'disappearing text keeps its text');
  });

  // ---- Item 7 [DB]: initial history selection is decided before live traffic, so live customers cannot disable the cap
  await check('first connection: a live customer created before history does not disable the 3-customer cap', async () => {
    const spId = await newSalesperson('e');
    try {
      await db.query(`INSERT INTO whatsapp_sessions (salesperson_id) VALUES ($1)`, [spId]);
      const decided = await MessageHandler.ensureInitialSelectionDecided(spId);
      assert.strictEqual(decided.status, 'pending', 'first connection is decided before the socket starts');

      // Live traffic creates a customer before the first history chunk
      await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2)`,
        [spId, `live-${Date.now()}@s.whatsapp.net`]);

      const now = Date.now();
      const entries = [1, 2, 3, 4, 5].map((i) => ({
        rawMsg: { key: { remoteJid: `hist${i}-${Date.now()}@s.whatsapp.net` } },
        ts: Math.floor((now - i * 60000) / 1000),   // all within the last hours; i=1 is the most recent
      }));
      const sessionState = { lidToPn: new Map(), pnToLid: new Map() };
      const kept = await MessageHandler._applyInitialCustomerLimit(spId, entries, sessionState);
      assert.strictEqual(kept.length, 3, 'exactly the 3 most recent individuals are kept');
      const keptJids = kept.map((e) => e.rawMsg.key.remoteJid);
      assert.deepStrictEqual(keptJids, entries.slice(0, 3).map((e) => e.rawMsg.key.remoteJid));

      const sel = await WhatsAppSessionModel.getInitialCustomerSelection(spId);
      assert.strictEqual(sel.status, 'pending');
      assert.strictEqual(sel.selectedJids.length, 3);
    } finally {
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);
    }
  });

  await check('existing salesperson with individual customers is marked skipped_existing_customers (not capped)', async () => {
    const spId = await newSalesperson('f');
    try {
      await db.query(`INSERT INTO whatsapp_sessions (salesperson_id) VALUES ($1)`, [spId]);
      await db.query(`INSERT INTO customers (salesperson_id, whatsapp_id) VALUES ($1, $2)`,
        [spId, `old-${Date.now()}@s.whatsapp.net`]);
      const decided = await MessageHandler.ensureInitialSelectionDecided(spId);
      assert.strictEqual(decided.status, 'skipped_existing_customers');
      // Idempotent: a second call returns the stored decision unchanged
      const again = await MessageHandler.ensureInitialSelectionDecided(spId);
      assert.strictEqual(again.status, 'skipped_existing_customers');
    } finally {
      await db.query('DELETE FROM salespersons WHERE id = $1', [spId]);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('[PASS] phase18_inactive_fence: all checks passed');
  process.exit(0);
}

main().catch((err) => {
  console.error('[Phase 18 Test Error]', err);
  process.exit(2);
});
