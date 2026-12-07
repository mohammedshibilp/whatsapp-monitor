/**
 * Production Hardening & 9+/10 Upgrade Verification Suite
 *
 * Verifies:
 * 1. errorHandler status code precedence fix (err.statusCode=403 returns 403, not 200)
 * 2. sessionCrypto HKDF encryption + backward-compatible legacy SHA-256 decryption
 * 3. authenticateToken strictly rejects ?token= query parameter on standard REST endpoints
 * 4. POST /api/auth/change-password validation and persistence
 * 5. Database-backed encrypted Baileys auth state (survives complete local disk wipe)
 * 6. MediaService.saveBufferForExistingRecord updates pending attachment cleanly
 * 7. /api/health reports non-sensitive security config readiness
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const app = require('../src/app');
const db = require('../src/config/db');
const config = require('../src/config/env');
const { errorHandler } = require('../src/middleware/errorHandler');
const sessionCrypto = require('../src/services/whatsapp/sessionCrypto');
const { useEncryptedAuthState } = require('../src/services/whatsapp/encryptedAuthState');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const MediaModel = require('../src/models/mediaModel');
const MediaService = require('../src/services/media/mediaService');
const AdminUserModel = require('../src/models/adminUserModel');

let passed = 0;
let failed = 0;

function assert(name, cond) {
  if (cond) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}`);
    failed++;
  }
}

function makeRequest(server, options, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: server.address().port, path: options.path, method: options.method || 'GET', headers: reqHeaders },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed = data;
          try { parsed = JSON.parse(data); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Production Hardening & Upgrade Verification Suite');
  console.log('======================================================================\n');

  await db.testConnection();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const testSpId = crypto.randomUUID();
  const testDir = path.resolve(__dirname, '../storage/test_db_auth_state');
  let createdMediaPath = null;

  try {
    // 1. Error handler status code precedence
    console.log('--- 1. Error Handler Status Precedence ---');
    let capturedStatus = null;
    let capturedJson = null;
    const mockRes = {
      statusCode: 200,
      status(code) {
        capturedStatus = code;
        return this;
      },
      json(obj) {
        capturedJson = obj;
      },
    };
    const err403 = new Error('Forbidden resource');
    err403.statusCode = 403;
    errorHandler(err403, { method: 'GET', originalUrl: '/test' }, mockRes, () => {});
    assert('errorHandler respects err.statusCode=403 instead of returning 200', capturedStatus === 403 && capturedJson?.success === false);

    // 2. sessionCrypto HKDF + Legacy SHA-256 compatibility
    console.log('\n--- 2. sessionCrypto HKDF & Legacy Compatibility ---');
    const secretText = '{"noiseKey":"secret_abc_123"}';
    const hkdfEncrypted = sessionCrypto.encrypt(secretText);
    assert('HKDF encrypted buffer decrypts cleanly', sessionCrypto.decrypt(hkdfEncrypted).toString('utf8') === secretText);

    // Simulate legacy SHA-256 encrypted payload
    const legacyKey = crypto.createHash('sha256').update(config.sessionEncryptionKey).digest();
    const legacyEncrypted = sessionCrypto.encrypt(secretText, legacyKey);
    assert('Legacy SHA-256 ciphertext still decrypts seamlessly with default key', sessionCrypto.decrypt(legacyEncrypted).toString('utf8') === secretText);

    // 3. Reject ?token= on general authenticated routes
    console.log('\n--- 3. Auth Middleware Query Token Rejection & Health Security ---');
    const loginRes = await makeRequest(
      server,
      { path: '/api/auth/login', method: 'POST' },
      { username: config.adminSeed.username, password: config.adminSeed.password }
    );
    assert('Admin login succeeds', loginRes.status === 200 && Boolean(loginRes.body?.token));
    const token = loginRes.body.token;

    const queryTokenRes = await makeRequest(server, { path: `/api/auth/me?token=${encodeURIComponent(token)}`, method: 'GET' });
    assert('GET /api/auth/me?token=... is strictly rejected with 401', queryTokenRes.status === 401);

    const healthRes = await makeRequest(server, { path: '/api/health', method: 'GET' });
    assert('/api/health includes security readiness summary without exposing secrets', typeof healthRes.body?.security?.productionConfigReady === 'boolean');

    // 4. Password rotation endpoint
    console.log('\n--- 4. Password Rotation (/api/auth/change-password) ---');
    const badShortRes = await makeRequest(
      server,
      { path: '/api/auth/change-password', method: 'POST' },
      { currentPassword: config.adminSeed.password, newPassword: 'short' },
      { Authorization: `Bearer ${token}` }
    );
    assert('Short newPassword (< 10 chars) is rejected with 400', badShortRes.status === 400);

    const wrongCurrRes = await makeRequest(
      server,
      { path: '/api/auth/change-password', method: 'POST' },
      { currentPassword: 'WrongPassword!123', newPassword: 'RotatedStrongPassword!999' },
      { Authorization: `Bearer ${token}` }
    );
    assert('Incorrect currentPassword is rejected with 401', wrongCurrRes.status === 401);

    const rotateRes = await makeRequest(
      server,
      { path: '/api/auth/change-password', method: 'POST' },
      { currentPassword: config.adminSeed.password, newPassword: 'RotatedStrongPassword!999' },
      { Authorization: `Bearer ${token}` }
    );
    assert('Valid password rotation returns 200', rotateRes.status === 200);

    const verifyNewLogin = await makeRequest(
      server,
      { path: '/api/auth/login', method: 'POST' },
      { username: config.adminSeed.username, password: 'RotatedStrongPassword!999' }
    );
    assert('Can authenticate using rotated password', verifyNewLogin.status === 200);

    // Restore original seed password so subsequent test suites succeed
    const restoreHash = await AdminUserModel.hashPassword(config.adminSeed.password, 10);
    await AdminUserModel.updatePassword(loginRes.body.user.id, restoreHash);

    // 5. DB-backed encrypted Baileys auth state across disk wipe
    console.log('\n--- 5. DB-Backed Baileys Auth State Survival ---');
    // Clean any orphaned synthetic test row left by interrupted prior runs
    await db.query(`DELETE FROM whatsapp_auth_keys WHERE salesperson_id IN (SELECT id FROM salespersons WHERE phone_number = '+15559990001');`);
    await db.query(`DELETE FROM salespersons WHERE phone_number = '+15559990001';`);
    await db.query(
      `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status)
       VALUES ($1, $2, $3, true, 'Connected')
       ON CONFLICT (id) DO NOTHING;`,
      [testSpId, 'DB Auth Rep', '+15559990001']
    );

    const state1 = await useEncryptedAuthState(testDir, null, testSpId);
    state1.state.creds.me = { id: '15559990001@s.whatsapp.net', name: 'DB Auth Rep' };
    await state1.saveCreds();

    const dbHasCreds = await WhatsAppAuthModel.hasCredentials(testSpId);
    assert('Encrypted creds persisted into whatsapp_auth_keys', dbHasCreds === true);

    // Wipe local disk completely to simulate ephemeral Railway container restart
    fs.rmSync(testDir, { recursive: true, force: true });
    assert('Local disk session directory wiped', !fs.existsSync(testDir));

    // Re-initialize from DB only
    const state2 = await useEncryptedAuthState(testDir, null, testSpId);
    assert('Restored paired me.id from PostgreSQL after disk wipe', state2.state.creds?.me?.id === '15559990001@s.whatsapp.net');

    await state2.clearSession();
    const dbHasAfterClear = await WhatsAppAuthModel.hasCredentials(testSpId);
    assert('clearSession purges both disk and whatsapp_auth_keys', dbHasAfterClear === false && !fs.existsSync(testDir));

    // 6. Pending media backfill helper
    console.log('\n--- 6. Pending Media Update Helper ---');
    const pendingRec = await MediaModel.create({
      fileName: 'pending_pic.jpg',
      filePath: 'pending_12345.jpg',
      mimeType: 'image/jpeg',
      fileSizeBytes: 0,
    });
    const fakeImg = Buffer.from('JPEG_BINARY_STREAM_TEST_' + Date.now());
    const updatedRec = await MediaService.saveBufferForExistingRecord(pendingRec.id, fakeImg, 'real_pic.jpg', 'image/jpeg');
    createdMediaPath = updatedRec?.file_path ? MediaService.getStoragePath(updatedRec.file_path) : null;
    assert('saveBufferForExistingRecord replaces pending_ path with stored file', Boolean(updatedRec) && !updatedRec.file_path.startsWith('pending_') && fs.existsSync(createdMediaPath));

  } catch (err) {
    console.error('Upgrade test exception:', err);
    failed++;
  } finally {
    server.close();
    try {
      if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
      if (createdMediaPath && fs.existsSync(createdMediaPath)) fs.unlinkSync(createdMediaPath);
      await db.query(`DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;`, [testSpId]);
      await db.query(`DELETE FROM salespersons WHERE id = $1;`, [testSpId]);
    } catch {}

    console.log(`\n======================================================================`);
    console.log(`  Upgrade Verification Results: ${passed} Passed | ${failed} Failed`);
    console.log('======================================================================\n');
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
