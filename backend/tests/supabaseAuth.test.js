/**
 * Offline tests: Supabase Auth access-token verification, administrator mapping, revocation, and scoped tickets.
 * No database, no network. Keys are generated locally and admin lookups are stubbed.
 * Run: node tests/supabaseAuth.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.SUPABASE_URL = 'https://test-project.supabase.co';
delete process.env.SUPABASE_JWT_SECRET;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-test-ticket-secret-0123456789abcdef';

const { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } = require('jose');
const jwt = require('jsonwebtoken');
const AdminUserModel = require('../src/models/adminUserModel');
const middleware = require('../src/middleware/authMiddleware');
const { verifySupabaseAccessToken, setKeySetForTests } = require('../src/services/auth/supabaseAuth');

const ISSUER = 'https://test-project.supabase.co/auth/v1';
const AUTH_USER_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_USER_ID = '99999999-8888-4777-8666-555555555555';
const ADMIN_ROW = {
  id: 1,
  username: 'admin',
  email: 'admin@example.test',
  full_name: 'Administrator',
  role: 'admin',
  is_active: true,
  session_version: 1,
  auth_user_id: AUTH_USER_ID,
  auth_revoked_at: null,
  last_login: null,
};

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

// --- Stubbed admin store -------------------------------------------------------------------------
let linkedRow = { ...ADMIN_ROW };
let byIdRow = { ...ADMIN_ROW };
AdminUserModel.findByAuthUserId = async (sub) => (sub === AUTH_USER_ID ? linkedRow : null);
AdminUserModel.findById = async (id) => (Number(id) === 1 && byIdRow.is_active ? byIdRow : null);

function resetRows() {
  linkedRow = { ...ADMIN_ROW };
  byIdRow = { ...ADMIN_ROW };
}

// --- Key material -----------------------------------------------------------------------------
let signingKey;
let keySet;
let rogueKey;

async function setupKeys() {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwk.kid = 'test-kid-1';
  jwk.alg = 'ES256';
  keySet = createLocalJWKSet({ keys: [jwk] });
  setKeySetForTests(keySet);
  rogueKey = (await generateKeyPair('ES256')).privateKey;
}

async function supabaseToken({
  sub = AUTH_USER_ID,
  iss = ISSUER,
  aud = 'authenticated',
  role = 'authenticated',
  expiresIn = '1h',
  iatSeconds,
  key = signingKey,
  kid = 'test-kid-1',
} = {}) {
  const jwtBuilder = new SignJWT({ role, email: 'admin@example.test' })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setSubject(sub)
    .setIssuer(iss)
    .setAudience(aud);
  if (iatSeconds !== undefined) {
    jwtBuilder.setIssuedAt(iatSeconds);
    jwtBuilder.setExpirationTime(iatSeconds + 3600);
  } else {
    jwtBuilder.setIssuedAt();
    jwtBuilder.setExpirationTime(expiresIn);
  }
  return jwtBuilder.sign(key);
}

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  res.redirect = () => res;
  return res;
}

async function runMiddleware(fn, req) {
  const res = fakeRes();
  let nextCalled = false;
  await fn(req, res, (err) => {
    if (err) throw err;
    nextCalled = true;
  });
  return { res, nextCalled };
}

async function main() {
  await setupKeys();
  console.log('--- Supabase Auth offline tests ---');

  await check('valid Supabase token for a linked active admin resolves to numeric admin id 1', async () => {
    resetRows();
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken(), { keySet });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.user.id, 1, 'numeric admin id is preserved');
    assert.strictEqual(result.user.role, 'admin');
  });

  await check('wrong issuer is rejected (401 TOKEN_INVALID)', async () => {
    const result = await middleware.resolveAdminFromAccessToken(
      await supabaseToken({ iss: 'https://evil.example/auth/v1' }),
      { keySet }
    );
    assert.strictEqual(result.status, 401);
    assert.strictEqual(result.code, 'TOKEN_INVALID');
  });

  await check('wrong audience is rejected', async () => {
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken({ aud: 'anon' }), { keySet });
    assert.strictEqual(result.code, 'TOKEN_INVALID');
  });

  await check('token signed by an unknown key is rejected', async () => {
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken({ key: rogueKey }), { keySet });
    assert.strictEqual(result.code, 'TOKEN_INVALID');
  });

  await check('expired token returns TOKEN_EXPIRED', async () => {
    const past = Math.floor(Date.now() / 1000) - 7200;
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken({ iatSeconds: past }), { keySet });
    assert.strictEqual(result.code, 'TOKEN_EXPIRED');
    assert.strictEqual(result.status, 401);
  });

  await check('valid Supabase user with no administrator row is rejected (403 ADMIN_NOT_AUTHORIZED)', async () => {
    resetRows();
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken({ sub: OTHER_USER_ID }), { keySet });
    assert.strictEqual(result.status, 403);
    assert.strictEqual(result.code, 'ADMIN_NOT_AUTHORIZED');
  });

  await check('linked row without role admin is rejected', async () => {
    resetRows();
    linkedRow.role = 'viewer';
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken(), { keySet });
    assert.strictEqual(result.code, 'ADMIN_NOT_AUTHORIZED');
  });

  await check('deactivated linked admin is rejected (403 ADMIN_DEACTIVATED)', async () => {
    resetRows();
    linkedRow.is_active = false;
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken(), { keySet });
    assert.strictEqual(result.code, 'ADMIN_DEACTIVATED');
  });

  await check('token issued before logout revocation is rejected (SESSION_REVOKED)', async () => {
    resetRows();
    const issuedAt = Math.floor(Date.now() / 1000) - 600;
    linkedRow.auth_revoked_at = new Date((issuedAt + 300) * 1000);
    const result = await middleware.resolveAdminFromAccessToken(await supabaseToken({ iatSeconds: issuedAt }), { keySet });
    assert.strictEqual(result.code, 'SESSION_REVOKED');
  });

  await check('token issued after revocation is accepted', async () => {
    resetRows();
    const revokedAt = Math.floor(Date.now() / 1000) - 600;
    linkedRow.auth_revoked_at = new Date(revokedAt * 1000);
    const result = await middleware.resolveAdminFromAccessToken(
      await supabaseToken({ iatSeconds: revokedAt + 120 }),
      { keySet }
    );
    assert.strictEqual(result.ok, true);
  });

  await check('backend HS256 ticket is not accepted as an access token', async () => {
    resetRows();
    const ticket = middleware.createMediaTicket('a1b2c3d4-0000-4000-8000-000000000000', { id: 1, session_version: 1 });
    const result = await middleware.resolveAdminFromAccessToken(ticket, { keySet });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'TOKEN_INVALID');
  });

  await check('authenticateToken rejects a scoped ticket sent as Bearer with SCOPED_TOKEN_RESTRICTED', async () => {
    resetRows();
    const ticket = middleware.createStreamTicket({ id: 1, session_version: 1 });
    const req = { headers: { authorization: `Bearer ${ticket}` } };
    // The verifier used by the middleware is the real one; this token fails it, then the scope check fires.
    const { res, nextCalled } = await runMiddleware(middleware.authenticateToken, req);
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.body.code, 'SCOPED_TOKEN_RESTRICTED');
  });

  await check('media ticket is accepted only for its bound media id', async () => {
    resetRows();
    const mediaId = 'a1b2c3d4-0000-4000-8000-000000000001';
    const ticket = middleware.createMediaTicket(mediaId, { id: 1, session_version: 1 });
    const ok = await runMiddleware(middleware.verifyMediaTicket, {
      params: { mediaId },
      query: { ticket },
      headers: {},
    });
    assert.strictEqual(ok.nextCalled, true);
    assert.strictEqual(ok.res.statusCode, 200);

    const other = await runMiddleware(middleware.verifyMediaTicket, {
      params: { mediaId: 'a1b2c3d4-0000-4000-8000-000000000002' },
      query: { ticket },
      headers: {},
    });
    assert.strictEqual(other.nextCalled, false);
    assert.strictEqual(other.res.body.code, 'MEDIA_TICKET_MISMATCH');
  });

  await check('media ticket with a stale session version is rejected (SESSION_REVOKED)', async () => {
    resetRows();
    const mediaId = 'a1b2c3d4-0000-4000-8000-000000000003';
    const ticket = middleware.createMediaTicket(mediaId, { id: 1, session_version: 1 });
    byIdRow.session_version = 2;
    const { nextCalled, res } = await runMiddleware(middleware.verifyMediaTicket, {
      params: { mediaId },
      query: { ticket },
      headers: {},
    });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.body.code, 'SESSION_REVOKED');
  });

  await check('a Supabase token presented as a media ticket is rejected', async () => {
    resetRows();
    const { nextCalled, res } = await runMiddleware(middleware.verifyMediaTicket, {
      params: { mediaId: 'a1b2c3d4-0000-4000-8000-000000000004' },
      query: { ticket: await supabaseToken() },
      headers: {},
    });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.body.code, 'MEDIA_TICKET_INVALID');
  });

  await check('stream ticket is accepted for the live stream and a media ticket is not', async () => {
    resetRows();
    const streamTicket = middleware.createStreamTicket({ id: 1, session_version: 1 });
    const ok = await runMiddleware(middleware.verifyStreamTicket, { query: { ticket: streamTicket }, headers: {} });
    assert.strictEqual(ok.nextCalled, true);

    const mediaTicket = middleware.createMediaTicket('a1b2c3d4-0000-4000-8000-000000000005', { id: 1, session_version: 1 });
    const wrong = await runMiddleware(middleware.verifyStreamTicket, { query: { ticket: mediaTicket }, headers: {} });
    assert.strictEqual(wrong.nextCalled, false);
    assert.strictEqual(wrong.res.body.code, 'INVALID_TICKET_SCOPE');
  });

  await check('Supabase Bearer token opens the live stream for a linked admin', async () => {
    resetRows();
    const { nextCalled, res } = await runMiddleware(middleware.verifyStreamTicket, {
      query: {},
      headers: { authorization: `Bearer ${await supabaseToken()}` },
    });
    assert.strictEqual(nextCalled, true, `expected pass-through, got ${res.statusCode}`);
  });

  await check('Bearer token for an unlinked user is refused on the live stream', async () => {
    resetRows();
    const { nextCalled, res } = await runMiddleware(middleware.verifyStreamTicket, {
      query: {},
      headers: { authorization: `Bearer ${await supabaseToken({ sub: OTHER_USER_ID })}` },
    });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.body.code, 'ADMIN_NOT_AUTHORIZED');
  });

  await check('verifySupabaseAccessToken refuses HS256 when no legacy secret is configured', async () => {
    const hs = jwt.sign({ sub: AUTH_USER_ID, role: 'authenticated', aud: 'authenticated', iss: ISSUER }, process.env.JWT_SECRET);
    await assert.rejects(() => verifySupabaseAccessToken(hs, { keySet }), (err) => err.code === 'TOKEN_INVALID');
  });

  await check('no UUID literal is hardcoded in application code or migrations', async () => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const files = [
      path.resolve(__dirname, '../src/services/auth/supabaseAuth.js'),
      path.resolve(__dirname, '../src/middleware/authMiddleware.js'),
      path.resolve(__dirname, '../src/models/adminUserModel.js'),
      path.resolve(__dirname, '../src/db/migrations/017_supabase_auth_link_and_data_api_lockdown.sql'),
    ];
    for (const file of files) {
      assert.ok(!uuid.test(fs.readFileSync(file, 'utf8')), `UUID literal found in ${path.basename(file)}`);
    }
  });

  console.log(`\n  Supabase auth offline results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
