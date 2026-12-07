/**
 * Offline tests: POST /api/auth/login (username -> linked Supabase Auth account -> signInWithPassword).
 * No database and no network. The admin store and the Supabase HTTP call are stubbed; the real router, rate limiter,
 * validator, controller and Supabase service run.
 * Run: node tests/supabaseLogin.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_offline_test_key';
delete process.env.SUPABASE_JWT_SECRET;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-test-ticket-secret-0123456789abcdef';

const express = require('express');
const realFetch = globalThis.fetch;
const AdminUserModel = require('../src/models/adminUserModel');
const config = require('../src/config/env');
const authRoutes = require('../src/routes/authRoutes');

const AUTH_USER_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_USER_ID = '99999999-8888-4777-8666-555555555555';
const PASSWORD = 'Correct-Horse-Battery-9';
const ACCESS_TOKEN = 'eyJhbGciOiJFUzI1NiJ9.offline-access-token.signature';
const REFRESH_TOKEN = 'offline-refresh-token-value';
const REGISTERED_EMAIL = 'registered-admin@example.test';

const ADMIN_ROW = {
  id: 1,
  username: 'admin',
  email: REGISTERED_EMAIL,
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

// --- Stubs --------------------------------------------------------------------------------------
let adminRow = null;
let lastLoginCalls = 0;
AdminUserModel.findByUsername = async (username) =>
  adminRow && String(username).toLowerCase() === String(adminRow.username).toLowerCase() ? adminRow : null;
AdminUserModel.updateLastLogin = async () => {
  lastLoginCalls++;
};

// Supabase password grant stub: the reply and the call record are set per test
let supabaseReply = null;
let supabaseCalls = [];
globalThis.fetch = async (url, init = {}) => {
  supabaseCalls.push({ url: String(url), init });
  if (supabaseReply instanceof Error) throw supabaseReply;
  return new Response(JSON.stringify(supabaseReply.body), {
    status: supabaseReply.status,
    headers: { 'Content-Type': 'application/json' },
  });
};

function successReply(userId = AUTH_USER_ID) {
  return {
    status: 200,
    body: {
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: userId, email: REGISTERED_EMAIL },
    },
  };
}

function resetStubs() {
  adminRow = { ...ADMIN_ROW };
  lastLoginCalls = 0;
  supabaseCalls = [];
  supabaseReply = successReply();
}

// --- Server -------------------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use((err, req, res, _next) => res.status(500).json({ success: false, message: 'Internal error' }));

const server = app.listen(0, '127.0.0.1');
let port = null;

// Uses the real fetch via the captured reference (globalThis.fetch is stubbed for Supabase calls)
async function postLogin(body) {
  const res = await realFetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json, text };
}

async function main() {
  await new Promise((resolve) => server.once('listening', resolve));
  port = server.address().port;
  console.log('--- Supabase login offline tests ---');
  const validBody = { username: 'admin', password: PASSWORD };

  // 1-2. Input validation happens before any lookup or Supabase call
  resetStubs();
  await check('empty body is rejected with 400 and never reaches Supabase', async () => {
    const r = await postLogin({});
    assert.strictEqual(r.status, 400);
    assert.strictEqual(supabaseCalls.length, 0);
  });

  await check('password shorter than 6 characters is rejected with 400', async () => {
    const r = await postLogin({ username: 'admin', password: '12345' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(supabaseCalls.length, 0);
  });

  // 3-8. Every refusal returns one generic response and never calls Supabase when no linked admin exists
  const refusals = {};

  resetStubs();
  adminRow = null;
  await check('unknown username returns the generic 401 without calling Supabase', async () => {
    const r = await postLogin({ username: 'nobody', password: PASSWORD });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.message, 'Invalid username or password.');
    assert.strictEqual(supabaseCalls.length, 0);
    refusals.unknown = r.text;
  });

  resetStubs();
  adminRow.is_active = false;
  await check('inactive administrator returns the generic 401 without calling Supabase', async () => {
    const r = await postLogin(validBody);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(supabaseCalls.length, 0);
    refusals.inactive = r.text;
  });

  resetStubs();
  adminRow.auth_user_id = null;
  await check('unlinked administrator returns the generic 401 without calling Supabase', async () => {
    const r = await postLogin(validBody);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(supabaseCalls.length, 0);
    refusals.unlinked = r.text;
  });

  resetStubs();
  adminRow.role = 'viewer';
  await check('linked row without role admin returns the generic 401 without calling Supabase', async () => {
    const r = await postLogin(validBody);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(supabaseCalls.length, 0);
    refusals.notAdmin = r.text;
  });

  resetStubs();
  supabaseReply = { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid login credentials' } };
  await check('wrong password (Supabase rejects) returns the generic 401', async () => {
    const r = await postLogin({ username: 'admin', password: 'Wrong-Password-123' });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.message, 'Invalid username or password.');
    refusals.wrongPassword = r.text;
  });

  resetStubs();
  supabaseReply = successReply(OTHER_USER_ID);
  await check('Supabase account that is not the linked UUID is refused with the generic 401 and no tokens', async () => {
    const r = await postLogin(validBody);
    assert.strictEqual(r.status, 401);
    assert.ok(!r.text.includes(ACCESS_TOKEN) && !r.text.includes(REFRESH_TOKEN));
    assert.strictEqual(lastLoginCalls, 0);
    refusals.uuidMismatch = r.text;
  });

  await check('all refusal responses are byte-identical (no account enumeration)', async () => {
    const values = Object.values(refusals);
    assert.ok(values.length >= 5, 'expected refusal cases to have run');
    for (const v of values) assert.strictEqual(v, values[0]);
    assert.ok(!values[0].includes(REGISTERED_EMAIL), 'refusal body must not contain the registered email');
  });

  // 9. Supabase outage: server-side failure, not an account-specific answer
  resetStubs();
  supabaseReply = new Error('socket hang up');
  await check('Supabase network failure returns 503 without revealing the account state', async () => {
    const r = await postLogin(validBody);
    assert.strictEqual(r.status, 503);
    assert.ok(!r.text.includes(REGISTERED_EMAIL));
  });

  // 10. Success path and the exact Supabase request
  resetStubs();
  let loginResponse;
  await check('valid credentials return tokens, update last login and call Supabase with the publishable key', async () => {
    loginResponse = await postLogin(validBody);
    assert.strictEqual(loginResponse.status, 200);
    assert.strictEqual(loginResponse.body.token, ACCESS_TOKEN);
    assert.strictEqual(loginResponse.body.refreshToken, REFRESH_TOKEN);
    assert.strictEqual(loginResponse.body.user.username, 'admin');
    assert.strictEqual(lastLoginCalls, 1);
    assert.strictEqual(supabaseCalls.length, 1);
    const call = supabaseCalls[0];
    assert.strictEqual(call.url, 'https://test-project.supabase.co/auth/v1/token?grant_type=password');
    assert.strictEqual(call.init.headers.apikey, 'sb_publishable_offline_test_key');
    assert.ok(!call.init.headers.Authorization, 'no bearer header may be sent to the password grant');
    const sent = JSON.parse(call.init.body);
    assert.deepStrictEqual(Object.keys(sent).sort(), ['email', 'password']);
    assert.strictEqual(sent.email, REGISTERED_EMAIL);
  });

  await check('success response does not expose the email, password or password hash', async () => {
    assert.ok(!loginResponse.text.includes(REGISTERED_EMAIL));
    assert.ok(!loginResponse.text.includes(PASSWORD));
    assert.ok(!loginResponse.text.includes('password'));
  });

  // 11. Secrets never reach the logs
  await check('password and tokens are never written to the console during login', async () => {
    const captured = [];
    const original = {};
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      original[level] = console[level];
      console[level] = (...args) => captured.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    }
    try {
      resetStubs();
      await postLogin(validBody);
      resetStubs();
      supabaseReply = { status: 400, body: {} };
      await postLogin({ username: 'admin', password: 'Wrong-Password-123' });
    } finally {
      for (const level of Object.keys(original)) console[level] = original[level];
    }
    const joined = captured.join('\n');
    assert.ok(!joined.includes(PASSWORD) && !joined.includes('Wrong-Password-123'), 'password logged');
    assert.ok(!joined.includes(ACCESS_TOKEN) && !joined.includes(REFRESH_TOKEN), 'token logged');
  });

  // 12. Production configuration requires the publishable key
  await check('production configuration reports a missing publishable key', async () => {
    const savedEnv = config.env;
    const savedKey = config.supabase.publishableKey;
    try {
      config.env = 'production';
      config.supabase.publishableKey = '';
      const issues = config.validateProductionConfig().join(' ');
      assert.ok(issues.includes('SUPABASE_PUBLISHABLE_KEY'), 'missing publishable key not reported');
    } finally {
      config.env = savedEnv;
      config.supabase.publishableKey = savedKey;
    }
  });

  // 13. Rate limiting (run last: the limiter is shared by every request in this process)
  await check('login is rate limited after 20 attempts per window (429)', async () => {
    resetStubs();
    adminRow = null;
    let limited = null;
    for (let i = 0; i < 30 && !limited; i++) {
      const r = await postLogin({ username: 'nobody', password: PASSWORD });
      if (r.status === 429) limited = r;
    }
    assert.ok(limited, 'no 429 observed');
    assert.strictEqual(limited.body.message, 'Too many login attempts. Please try again after 15 minutes.');
  });

  console.log(`\n  Supabase login offline results: ${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  server.close();
  process.exit(1);
});
