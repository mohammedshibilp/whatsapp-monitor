/**
 * Phase 15B: PostgreSQL TLS resolution and production enforcement. DB-free: resolveDbTls() is pure,
 * and the production startup check runs in a child process with TLS settings cleared. Run: node tests/phase15b_db_tls.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('../src/config/env');

const { resolveDbTls, stripSslParams } = config;
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const PW = 'pw-secret-xyz-15b';
const HOST = 'db.example.internal';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase15b-'));
const caPath = path.join(tmp, 'ca.pem');
fs.writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nTEST-ONLY\n-----END CERTIFICATE-----\n');
const url = (query = '') => `postgresql://app:${PW}@${HOST}:5432/whatsapp_monitor${query}`;

// Production with no TLS settings must be rejected.
check('production plaintext (no TLS settings) is rejected', () => {
  const r = resolveDbTls({ DATABASE_URL: url() }, true);
  assert.strictEqual(r.ssl, false);
  assert.ok(r.issues.some((i) => /TLS is disabled/.test(i)), 'plaintext issue reported');
});

check('production sslmode=disable is rejected', () => {
  const r = resolveDbTls({ DATABASE_URL: url('?sslmode=disable') }, true);
  assert.strictEqual(r.ssl, false);
  assert.ok(r.issues.length > 0);
});

// Unverified TLS in production must be rejected; development keeps it for compatibility.
check('production unverified TLS (DB_SSL=true only) is rejected', () => {
  const r = resolveDbTls({ DB_SSL: 'true', DB_HOST: HOST }, true);
  assert.strictEqual(r.verified, false);
  assert.strictEqual(r.ssl.rejectUnauthorized, false);
  assert.ok(r.issues.some((i) => /not verified/.test(i)));
});

check('production sslmode=require (unverified) is rejected', () => {
  const r = resolveDbTls({ DATABASE_URL: url('?sslmode=require') }, true);
  assert.strictEqual(r.verified, false);
  assert.ok(r.issues.some((i) => /not verified/.test(i)));
});

check('development unverified TLS is allowed and reports no issues', () => {
  const r = resolveDbTls({ DB_SSL: 'true' }, false);
  assert.strictEqual(r.verified, false);
  assert.deepStrictEqual(r.issues, []);
});

// System trust store and custom CA are both verified.
check('system trust store (DB_SSL_REJECT_UNAUTHORIZED=true) is verified with hostname checks', () => {
  const r = resolveDbTls({ DB_SSL_REJECT_UNAUTHORIZED: 'true', DATABASE_URL: url() }, true);
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.ssl.rejectUnauthorized, true);
  assert.strictEqual(r.ssl.ca, undefined, 'no custom CA set');
  assert.deepStrictEqual(r.issues, []);
});

check('custom CA file (DB_SSL_CA_FILE) is verified and loads the PEM', () => {
  const r = resolveDbTls({ DB_SSL_CA_FILE: caPath, DATABASE_URL: url() }, true);
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.ssl.rejectUnauthorized, true);
  assert.ok(r.ssl.ca.includes('TEST-ONLY'));
  assert.deepStrictEqual(r.issues, []);
});

check('custom CA PEM text (DB_SSL_CA) converts literal \\n to newlines', () => {
  const r = resolveDbTls({ DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----' }, true);
  assert.strictEqual(r.verified, true);
  assert.ok(r.ssl.ca.includes('\nABC\n'));
  assert.ok(!r.ssl.ca.includes('\\n'));
});

check('unreadable CA file throws without fallback and without leaking the path', () => {
  const missing = path.join(tmp, 'missing-ca.pem');
  assert.throws(
    () => resolveDbTls({ DB_SSL_CA_FILE: missing }, true),
    (err) => /cannot be read/.test(err.message) && !err.message.includes(missing) && !err.message.includes(tmp)
  );
});

// verify-ca and verify-full in the URL are verified (system store). Detection must not depend on sslmode=require.
check('URL sslmode=verify-full is detected as verified', () => {
  const r = resolveDbTls({ DATABASE_URL: url('?sslmode=verify-full') }, true);
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.ssl.rejectUnauthorized, true);
  assert.deepStrictEqual(r.issues, []);
});

check('URL sslmode=verify-ca is detected as verified', () => {
  const r = resolveDbTls({ DATABASE_URL: url('?sslmode=verify-ca') }, true);
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.ssl.rejectUnauthorized, true);
  assert.deepStrictEqual(r.issues, []);
});

check('URL sslmode=verify-full on a non-supabase host turns TLS on (was plaintext before Phase 15B)', () => {
  const r = resolveDbTls({ DATABASE_URL: url('?sslmode=verify-full') }, false);
  assert.notStrictEqual(r.ssl, false);
});

// Conflicting settings must fail loudly, never weaken silently.
check('URL sslmode=disable with an explicit CA throws', () => {
  assert.throws(() => resolveDbTls({ DATABASE_URL: url('?sslmode=disable'), DB_SSL_CA_FILE: caPath }, true), /conflicts/);
});

check('URL sslmode=disable with DB_SSL=true throws', () => {
  assert.throws(() => resolveDbTls({ DATABASE_URL: url('?sslmode=disable'), DB_SSL: 'true' }, false), /conflicts/);
});

check('URL sslmode=verify-full with DB_SSL_REJECT_UNAUTHORIZED=false throws', () => {
  assert.throws(() => resolveDbTls({ DATABASE_URL: url('?sslmode=verify-full'), DB_SSL_REJECT_UNAUTHORIZED: 'false' }, true), /conflicts/);
});

check('CA file with DB_SSL_REJECT_UNAUTHORIZED=false throws', () => {
  assert.throws(() => resolveDbTls({ DB_SSL_CA_FILE: caPath, DB_SSL_REJECT_UNAUTHORIZED: 'false' }, true), /conflicts/);
});

// Connection-string SSL parameters are stripped so pg cannot override the resolved TLS config.
check('stripSslParams removes every ssl* query parameter and keeps the rest', () => {
  const out = stripSslParams(url('?sslmode=disable&sslrootcert=/x.pem&application_name=monitor'));
  assert.ok(!/sslmode|sslrootcert/i.test(out), 'ssl params removed');
  assert.ok(out.includes('application_name=monitor'), 'other params kept');
});

check('stripSslParams returns null for an unparseable URL', () => {
  assert.strictEqual(stripSslParams('not a url :: '), null);
});

// Local development and the isolated test DB keep working without TLS.
check('local test DB without TLS settings stays plaintext with no issues in non-production', () => {
  const r = resolveDbTls({ DB_HOST: 'localhost', DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/whatsapp_monitor_phase10f_test' }, false);
  assert.strictEqual(r.ssl, false);
  assert.deepStrictEqual(r.issues, []);
});

// Sanitized errors: no password, host or URL in conflict messages.
check('conflict errors do not echo the URL, password or host', () => {
  try {
    resolveDbTls({ DATABASE_URL: url('?sslmode=disable'), DB_SSL: 'true' }, false);
    assert.fail('expected throw');
  } catch (err) {
    assert.ok(!err.message.includes(PW) && !err.message.includes(HOST) && !err.message.includes('postgresql://'));
  }
});

// Startup enforcement: production must refuse before any listener, migration or recovery runs.
check('production startup refuses plaintext before anything else (child process, sanitized output)', () => {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: '',
    DB_HOST: HOST,
    DB_PASSWORD: PW,
    DB_SSL: '',
    DB_SSL_CA_FILE: '',
    DB_SSL_CA: '',
    DB_SSL_REJECT_UNAUTHORIZED: '',
    JWT_SECRET: 'a'.repeat(40),
    SESSION_ENCRYPTION_KEY: 'b'.repeat(40),
    ADMIN_PASSWORD: 'Strong-Test-Pass-42',
  };
  const script = "try { require('./src/config/env').assertProductionConfig(); console.log('STARTED'); } catch (e) { console.log('REFUSED ' + e.code + ' ' + e.message); }";
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8' });
  assert.ok(/REFUSED PRODUCTION_CONFIG_INVALID/.test(r.stdout), `expected refusal, got: ${r.stdout} ${r.stderr}`);
  assert.ok(/TLS is disabled/.test(r.stdout), 'TLS reason reported');
  assert.ok(!r.stdout.includes(PW), 'password not printed');
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n  Phase 15B DB TLS results: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
