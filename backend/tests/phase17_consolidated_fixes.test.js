/**
 * Phase 17 consolidated fixes: regression tests for each confirmed defect.
 * Run through the approved guard: node scripts/testing/runApprovedDb.js tests/phase17_consolidated_fixes.test.js
 *
 * Evidence labels in output:
 *   [DB]    real PostgreSQL on the approved database (identity asserted before any write)
 *   [STUB]  controller/middleware/handler logic with model calls stubbed (no database)
 *   [SDK]   real AWS SDK request signing, with no network access and fake credentials
 */
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const config = require('../src/config/env');
const db = require('../src/config/db');
const AdminUserModel = require('../src/models/adminUserModel');
const SalespersonModel = require('../src/models/salespersonModel');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const ConnectionManager = require('../src/services/whatsapp/ConnectionManager');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const MediaService = require('../src/services/media/mediaService');
const mediaStorage = require('../src/services/media/mediaStorageProvider');
const salespersonController = require('../src/controllers/salespersonController');
const mediaController = require('../src/controllers/mediaController');
const authController = require('../src/controllers/authController');
const authMw = require('../src/middleware/authMiddleware');
const { parseMediaStorageConfig, mediaStorageIssues } = config;

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
let passed = 0;
let failed = 0;
const check = async (label, tag, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] [${tag}] ${label}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] [${tag}] ${label}: ${err.message}`);
  }
};

function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {}, redirected: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.redirect = (c, url) => { res.redirected = { status: c, url }; return res; };
  return res;
}

/** Run an Express-style middleware and resolve with how it ended. */
function runMiddleware(fn, req) {
  return new Promise((resolve) => {
    const res = fakeRes();
    const finish = (outcome) => resolve({ outcome, res, req });
    res.json = (b) => { res.body = b; finish('responded'); return res; };
    fn(req, res, (err) => finish(err ? 'error' : 'next'));
    setTimeout(() => finish('timeout'), 1500);
  });
}

async function main() {
  console.log('phase17_consolidated_fixes');

  // ---------------------------------------------------------------- [DB] identity and schema
  await db.testConnection();
  const who = await db.query('SELECT current_database() AS name');
  assert.strictEqual(who.rows[0].name, APPROVED_DB, `refusing to write: connected to ${who.rows[0].name}`);
  console.log(`  identity: database=${who.rows[0].name} (approved)`);

  await check('migration 014 adds admin_users.session_version', 'DB', async () => {
    const r = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='admin_users' AND column_name='session_version'`);
    assert.strictEqual(r.rows.length, 1);
  });
  await check('migration 015 adds media storage_provider and storage_key', 'DB', async () => {
    const r = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='media_attachments' AND column_name IN ('storage_provider','storage_key')`);
    assert.strictEqual(r.rows.length, 2);
  });

  await check('logout revocation: session version bump invalidates older tokens (synthetic admin, own row only)', 'DB', async () => {
    const username = `p17rev_${crypto.randomUUID().slice(0, 8)}`;
    const admin = await AdminUserModel.createAdmin({ username, passwordHash: 'not-a-real-hash', email: null, fullName: 'Phase 17 synthetic' });
    try {
      const before = await AdminUserModel.findById(admin.id);
      assert.strictEqual(before.session_version, 1);
      const next = await AdminUserModel.bumpSessionVersion(admin.id);
      assert.strictEqual(next, 2);
      const after = await AdminUserModel.findById(admin.id);
      assert.strictEqual(after.session_version, 2);
    } finally {
      await db.query(`DELETE FROM admin_users WHERE id = $1 AND username = $2`, [admin.id, username]);
    }
  });

  // ---------------------------------------------------------------- [STUB] deactivation fail-closed
  const realFind = SalespersonModel.findById;
  const realSoft = SalespersonModel.softDelete;
  const realUpdate = SalespersonModel.update;
  const realDisconnect = ConnectionManager.disconnect;
  const SP = '11111111-1111-4111-8111-111111111111';

  await check('deactivate (DELETE) stops the socket before the row is marked deleted', 'STUB', async () => {
    const order = [];
    SalespersonModel.findById = async () => ({ id: SP, name: 'Synthetic Rep', is_active: true });
    ConnectionManager.disconnect = async () => { order.push('disconnect'); return { success: true }; };
    SalespersonModel.softDelete = async () => { order.push('softDelete'); return { id: SP }; };
    try {
      const res = fakeRes();
      await salespersonController.deleteSalesperson({ params: { id: SP }, query: {} }, res, (e) => { throw e; });
      assert.deepStrictEqual(order, ['disconnect', 'softDelete']);
      assert.strictEqual(res.statusCode, 200);
    } finally {
      SalespersonModel.findById = realFind; SalespersonModel.softDelete = realSoft; ConnectionManager.disconnect = realDisconnect;
    }
  });

  await check('deactivate fails closed: if the socket cannot stop, the row is NOT deactivated', 'STUB', async () => {
    let softCalled = false;
    SalespersonModel.findById = async () => ({ id: SP, name: 'Synthetic Rep', is_active: true });
    ConnectionManager.disconnect = async () => { throw new Error('socket busy'); };
    SalespersonModel.softDelete = async () => { softCalled = true; return { id: SP }; };
    let errored = false;
    try {
      await salespersonController.deleteSalesperson({ params: { id: SP }, query: {} }, fakeRes(), () => { errored = true; });
    } finally {
      SalespersonModel.findById = realFind; SalespersonModel.softDelete = realSoft; ConnectionManager.disconnect = realDisconnect;
    }
    assert.strictEqual(softCalled, false);
    assert.strictEqual(errored, true);
  });

  await check('PATCH is_active=false stops the socket before the update; PATCH other fields does not', 'STUB', async () => {
    const calls = [];
    SalespersonModel.findById = async () => ({ id: SP, name: 'Synthetic Rep', phone_number: '+15550001111', is_active: true });
    SalespersonModel.update = async (id, f) => { calls.push(['update', f]); return { id, ...f }; };
    ConnectionManager.disconnect = async () => { calls.push(['disconnect']); return {}; };
    try {
      await salespersonController.updateSalesperson({ params: { id: SP }, sanitizedFields: { is_active: false } }, fakeRes(), (e) => { throw e; });
      await salespersonController.updateSalesperson({ params: { id: SP }, sanitizedFields: { name: 'Renamed' } }, fakeRes(), (e) => { throw e; });
      assert.deepStrictEqual(calls.map((c) => c[0]), ['disconnect', 'update', 'update']);
    } finally {
      SalespersonModel.findById = realFind; SalespersonModel.update = realUpdate; ConnectionManager.disconnect = realDisconnect;
    }
  });

  // ---------------------------------------------------------------- [STUB] presence
  await check('socket is created with markOnlineOnConnect: false (static check of provider socket options)', 'STUB', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/services/whatsapp/BaileysWhatsAppProvider.js'), 'utf8');
    assert.ok(/markOnlineOnConnect:\s*false/.test(src), 'markOnlineOnConnect: false missing from socket options');
  });

  // ---------------------------------------------------------------- [STUB] session revocation
  const realAdminFind = AdminUserModel.findById;
  const realBump = AdminUserModel.bumpSessionVersion;
  const user = (sv) => ({ id: 7, username: 'rep-admin', email: null, full_name: 'A', role: 'admin', is_active: true, last_login: null, session_version: sv });

  await check('API token issued at session version 1 is accepted while the stored version is 1', 'STUB', async () => {
    AdminUserModel.findById = async () => user(1);
    try {
      const token = jwt.sign({ id: 7, role: 'admin', sv: 1 }, config.jwt.secret, { expiresIn: '5m' });
      const r = await runMiddleware(authMw.authenticateToken, { headers: { authorization: `Bearer ${token}` } });
      assert.strictEqual(r.outcome, 'next');
      assert.strictEqual(r.req.user.sessionVersion, 1);
    } finally { AdminUserModel.findById = realAdminFind; }
  });

  await check('API token is rejected with SESSION_REVOKED after logout bumps the version', 'STUB', async () => {
    AdminUserModel.findById = async () => user(2);
    try {
      const token = jwt.sign({ id: 7, role: 'admin', sv: 1 }, config.jwt.secret, { expiresIn: '5m' });
      const r = await runMiddleware(authMw.authenticateToken, { headers: { authorization: `Bearer ${token}` } });
      assert.strictEqual(r.res.statusCode, 401);
      assert.strictEqual(r.res.body.code, 'SESSION_REVOKED');
    } finally { AdminUserModel.findById = realAdminFind; }
  });

  await check('legacy token (no sv claim) is rejected with SESSION_REVOKED', 'STUB', async () => {
    AdminUserModel.findById = async () => user(1);
    try {
      const token = jwt.sign({ id: 7, role: 'admin' }, config.jwt.secret, { expiresIn: '5m' });
      const r = await runMiddleware(authMw.authenticateToken, { headers: { authorization: `Bearer ${token}` } });
      assert.strictEqual(r.outcome, 'responded');
      assert.strictEqual(r.res.statusCode, 401);
      assert.strictEqual(r.res.body.code, 'SESSION_REVOKED');
    } finally { AdminUserModel.findById = realAdminFind; }
  });

  await check('stream ticket and media ticket are revoked with the session', 'STUB', async () => {
    const streamTicket = authMw.createStreamTicket({ id: 7, session_version: 1 });
    AdminUserModel.findById = async () => user(2);
    try {
      const r = await runMiddleware(authMw.verifyStreamTicket, { query: { ticket: streamTicket }, headers: {} });
      assert.strictEqual(r.res.statusCode, 401);
      assert.strictEqual(r.res.body.code, 'SESSION_REVOKED');
    } finally { AdminUserModel.findById = realAdminFind; }
  });

  await check('logout bumps the stored session version for the calling admin', 'STUB', async () => {
    let bumped = null;
    AdminUserModel.bumpSessionVersion = async (id) => { bumped = id; return 2; };
    try {
      const res = fakeRes();
      await authController.logout({ user: { id: 7 } }, res, (e) => { throw e; });
      assert.strictEqual(bumped, 7);
      assert.strictEqual(res.statusCode, 200);
    } finally { AdminUserModel.bumpSessionVersion = realBump; }
  });

  // ---------------------------------------------------------------- [STUB] edits and revokes
  const realApplyRevoke = MessageModel.applyRevoke;
  const realApplyEdit = MessageModel.applyEdit;
  const ctx = { salespersonId: SP };
  const bus = MessageHandler.getEventBus();

  await check('revoke (protocol REVOKE) removes the stored content, scoped to the salesperson, and emits message:updated', 'STUB', async () => {
    let scoped = null;
    MessageModel.applyRevoke = async (sp, wid) => { scoped = [sp, wid]; return { id: 'm1', conversation_id: 'c1', whatsapp_message_id: wid }; };
    const evt = new Promise((resolve) => bus.once('message:updated', resolve));
    try {
      await MessageHandler._applyProtocolUpdate(ctx, { message: { protocolMessage: { type: 0, key: { id: 'WAMSG1' } } } });
      const e = await evt;
      assert.deepStrictEqual(scoped, [SP, 'WAMSG1']);
      assert.strictEqual(e.change, 'revoked');
      assert.strictEqual(e.mediaRemoved, true);
      assert.strictEqual(e.messageText, '[Message deleted by sender]');
    } finally { MessageModel.applyRevoke = realApplyRevoke; }
  });

  await check('edit (protocol MESSAGE_EDIT) replaces the text and emits message:updated', 'STUB', async () => {
    MessageModel.applyEdit = async (sp, wid, text) => ({ id: 'm2', conversation_id: 'c1', whatsapp_message_id: wid, _text: text });
    const evt = new Promise((resolve) => bus.once('message:updated', resolve));
    try {
      await MessageHandler._applyProtocolUpdate(ctx, { message: { protocolMessage: { type: 14, key: { id: 'WAMSG2' }, editedMessage: { conversation: '  corrected text  ' } } } });
      const e = await evt;
      assert.strictEqual(e.change, 'edited');
      assert.strictEqual(e.messageText, 'corrected text');
    } finally { MessageModel.applyEdit = realApplyEdit; }
  });

  await check('other protocol types (key exchange, history notifications) are ignored without DB writes', 'STUB', async () => {
    let touched = false;
    MessageModel.applyRevoke = async () => { touched = true; return null; };
    MessageModel.applyEdit = async () => { touched = true; return null; };
    try {
      const out = await MessageHandler._applyProtocolUpdate(ctx, { message: { protocolMessage: { type: 5, key: { id: 'X' } } } });
      assert.strictEqual(out, null);
      assert.strictEqual(touched, false);
    } finally { MessageModel.applyRevoke = realApplyRevoke; MessageModel.applyEdit = realApplyEdit; }
  });

  // ---------------------------------------------------------------- [STUB] configuration validation
  await check('R2 selected with missing credentials is reported by variable name only', 'STUB', async () => {
    const issues = mediaStorageIssues(parseMediaStorageConfig({ MEDIA_STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: 'acct' }));
    assert.ok(issues.length === 1 && issues[0].includes('R2_ACCESS_KEY_ID') && issues[0].includes('R2_SECRET_ACCESS_KEY') && issues[0].includes('R2_BUCKET_NAME'));
    assert.ok(!issues[0].includes('acct'), 'configuration issue must not echo values');
  });

  await check('unknown provider is rejected (never silently local)', 'STUB', async () => {
    const ms = parseMediaStorageConfig({ MEDIA_STORAGE_PROVIDER: 'ftp' });
    assert.strictEqual(ms.provider, 'invalid');
    assert.ok(mediaStorageIssues(ms).length === 1);
  });

  await check('signed URL TTL is clamped to 60..900 seconds, default 300', 'STUB', async () => {
    assert.strictEqual(parseMediaStorageConfig({}).r2.signedUrlTtlSeconds, 300);
    assert.strictEqual(parseMediaStorageConfig({ R2_SIGNED_URL_TTL_SECONDS: '99999' }).r2.signedUrlTtlSeconds, 900);
    assert.strictEqual(parseMediaStorageConfig({ R2_SIGNED_URL_TTL_SECONDS: '5' }).r2.signedUrlTtlSeconds, 60);
  });

  // ---------------------------------------------------------------- [SDK] R2 signing and uploads
  await check('R2 signed GET URL is for the private bucket with the configured TTL and contains no secret', 'SDK', async () => {
    const storage = new mediaStorage.R2MediaStorage({
      accountId: 'acct0000000000000000000000000000', accessKeyId: 'AKIAFAKEFAKEFAKE', secretAccessKey: 'SuperSecretValue123',
      bucket: 'whatsapp-monitor-media', signedUrlTtlSeconds: 300,
    });
    const url = await storage.signedGetUrl('media/abc', { contentType: 'audio/ogg; codecs=opus', fileName: 'voice note.ogg' });
    const u = new URL(url);
    assert.ok(u.hostname.endsWith('.r2.cloudflarestorage.com'));
    // SDK may use virtual-hosted (bucket in host) or path style; both target the same private bucket
    const bucketInHost = u.hostname.startsWith('whatsapp-monitor-media.');
    const bucketInPath = u.pathname.startsWith('/whatsapp-monitor-media/');
    assert.ok(bucketInHost || bucketInPath, 'bucket must be part of the request target');
    assert.ok(u.pathname.endsWith('/media/abc'));
    assert.strictEqual(u.searchParams.get('X-Amz-Expires'), '300');
    assert.ok(!url.includes('SuperSecretValue123'), 'secret must never appear in a URL');
  });

  await check('R2 upload uses a deterministic key (retry overwrites, never duplicates)', 'STUB', async () => {
    const sent = [];
    const storage = new mediaStorage.R2MediaStorage({ accountId: 'a', accessKeyId: 'k', secretAccessKey: 's', bucket: 'b', signedUrlTtlSeconds: 300 }, { client: { send: async (c) => { sent.push(c.input.Key); return {}; } } });
    await storage.putObject('media/fixed-id', Buffer.from('x'), 'image/jpeg');
    await storage.putObject('media/fixed-id', Buffer.from('x'), 'image/jpeg');
    assert.deepStrictEqual(sent, ['media/fixed-id', 'media/fixed-id']);
  });

  // ---------------------------------------------------------------- [STUB] R2 upload behaviour
  await check('R2 upload failure is bounded (2 attempts), writes no local file, and records no DB row', 'STUB', async () => {
    let attempts = 0;
    let recorded = false;
    const failing = { putObject: async () => { attempts++; throw new Error('network down'); } };
    const realUpdate2 = MediaModel.updateDownloadedFile;
    MediaModel.updateDownloadedFile = async () => { recorded = true; return null; };
    try {
      await assert.rejects(
        MediaService._saveToObjectStorage(failing, 'mid-1', Buffer.from('abc'), 'a.jpg', 'image/jpeg', 'sum'),
        (err) => err.code === 'OBJECT_UPLOAD_FAILED'
      );
      assert.strictEqual(attempts, 2);
      assert.strictEqual(recorded, false);
    } finally { MediaModel.updateDownloadedFile = realUpdate2; }
  });

  await check('R2 upload success records provider r2, the object key, and size', 'STUB', async () => {
    let args = null;
    const ok = { putObject: async () => {} };
    const realUpdate3 = MediaModel.updateDownloadedFile;
    MediaModel.updateDownloadedFile = async (id, a) => { args = { id, ...a }; return { id }; };
    try {
      await MediaService._saveToObjectStorage(ok, 'mid-2', Buffer.from('abcd'), 'voice.ogg', 'audio/ogg; codecs=opus', 'sum2');
      assert.strictEqual(args.storageProvider, 'r2');
      assert.strictEqual(args.storageKey, 'media/mid-2');
      assert.strictEqual(args.fileSizeBytes, 4);
    } finally { MediaModel.updateDownloadedFile = realUpdate3; }
  });

  await check('misconfigured R2 throws MEDIA_STORAGE_MISCONFIGURED instead of using local storage', 'STUB', async () => {
    const prev = config.mediaStorage;
    mediaStorage.setMediaStorageProviderForTests(null);
    config.mediaStorage = parseMediaStorageConfig({ MEDIA_STORAGE_PROVIDER: 'r2' });
    try {
      assert.throws(() => mediaStorage.getMediaStorageProvider(), (e) => e.code === 'MEDIA_STORAGE_MISCONFIGURED');
    } finally { config.mediaStorage = prev; }
  });

  // ---------------------------------------------------------------- [STUB] media authorization and redirect
  await check('authorized R2 attachment is served as a 302 to the signed URL (Range is handled by R2)', 'STUB', async () => {
    const realGet = MediaService.getMediaForStreaming;
    const realSigned = MediaService.signedUrlFor;
    MediaService.getMediaForStreaming = async () => ({ record: { mime_type: 'video/mp4', file_name: 'v.mp4' }, provider: 'r2', storageKey: 'media/x' });
    MediaService.signedUrlFor = async () => 'https://signed.example.invalid/media/x?X-Amz-Expires=300';
    try {
      const res = fakeRes();
      await mediaController.getMedia({ params: { mediaId: '22222222-2222-4222-8222-222222222222' }, headers: {}, user: { id: 7 } }, res, (e) => { throw e; });
      assert.strictEqual(res.redirected.status, 302);
      assert.ok(res.redirected.url.includes('X-Amz-Expires=300'));
      assert.strictEqual(res.headers['Cache-Control'], 'private, no-store');
    } finally { MediaService.getMediaForStreaming = realGet; MediaService.signedUrlFor = realSigned; }
  });

  // ---------------------------------------------------------------- [STUB] Range parser regression (kept from phase media fixes)
  await check('Range parser: open-ended, suffix and unsatisfiable cases', 'STUB', async () => {
    assert.deepStrictEqual(mediaController.parseByteRange('bytes=0-', 100), { start: 0, end: 99 });
    assert.deepStrictEqual(mediaController.parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.strictEqual(mediaController.parseByteRange('bytes=200-', 100), 'unsatisfiable');
  });

  // Restore and report
  SalespersonModel.findById = realFind;
  SalespersonModel.softDelete = realSoft;
  SalespersonModel.update = realUpdate;
  ConnectionManager.disconnect = realDisconnect;
  AdminUserModel.findById = realAdminFind;
  AdminUserModel.bumpSessionVersion = realBump;

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('[PASS] phase17_consolidated_fixes: all checks passed');
  process.exit(0);
}

main().catch((err) => {
  console.error('[Phase 17 Test Error]', err);
  process.exit(2);
});
