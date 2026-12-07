/**
 * Phase 16D: durable credentials persistence routing (DB-free). The model is stubbed; no database is opened.
 * Run: node tests/phase16d_creds_routing.test.js
 * The real PostgreSQL behavior (stale revisions, ownership transfer, epoch reset, restart) is in phase16d_creds_integration.test.js.
 */
process.env.SESSION_ENCRYPTION_KEY = 'phase16d-synthetic-session-key-0123456789abcdef';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const { useEncryptedAuthState, CRED_FILENAME, sanitizeFilename } = require('../src/services/whatsapp/encryptedAuthState');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const SP = '99999999-9999-4999-8999-999999999999';
const PHONE = '15550007777';
const realBatch = WhatsAppAuthModel.applyKeyMutationsBatch;
const realUpsert = WhatsAppAuthModel.upsertEncryptedKey;
const READS = ['getKeyMetadataSummary', 'getEncryptedKeyWithMeta', 'getEncryptedKeysBatch'];
const realReads = {};

// Empty-database reads: a brand-new account with no stored keys.
function emptyRead(name) {
  if (name === 'getKeyMetadataSummary') return { maxAccountEpoch: 1, maxRevision: 0, keyCount: 0 };
  if (name === 'getEncryptedKeyWithMeta') return { encryptedPayload: null, accountEpoch: 1, revision: 0, dbError: null };
  return null;
}

function restoreAll() {
  WhatsAppAuthModel.applyKeyMutationsBatch = realBatch;
  WhatsAppAuthModel.upsertEncryptedKey = realUpsert;
  for (const [name, fn] of Object.entries(realReads)) WhatsAppAuthModel[name] = fn;
}

// The failure injection and call recording are installed AFTER setup, so the initialization write
// (which may also go through the batch path) is neither counted nor failed.
async function freshState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase16d-'));
  for (const name of READS) {
    if (typeof WhatsAppAuthModel[name] !== 'function') continue;
    realReads[name] = WhatsAppAuthModel[name];
    WhatsAppAuthModel[name] = async () => emptyRead(name);
  }
  const ctx = { batch: [], upsert: 0, impl: null, dir, auth: null };
  WhatsAppAuthModel.applyKeyMutationsBatch = async (sp, opts) => {
    ctx.batch.push({ sp, opts });
    if (ctx.impl) return ctx.impl(opts);
    return { upserted: 1, deleted: 0, accountEpoch: opts.accountEpoch, revision: opts.revision, dbPath: 'function' };
  };
  WhatsAppAuthModel.upsertEncryptedKey = async () => { ctx.upsert++; return { persisted: true }; };
  ctx.auth = await useEncryptedAuthState(dir, null, SP);
  ctx.auth.state.creds.me = { id: `${PHONE}@s.whatsapp.net` };
  ctx.batch.length = 0;
  ctx.upsert = 0;
  return ctx;
}
const cleanup = (ctx) => { restoreAll(); fs.rmSync(ctx.dir, { recursive: true, force: true }); };

(async () => {
  await check('creds save routes through applyKeyMutationsBatch as one creds upsert (not the single-key transaction)', async () => {
    const ctx = await freshState();
    try {
      await ctx.auth.saveCreds();
      assert.strictEqual(ctx.batch.length, 1, 'one batch call per creds save');
      assert.strictEqual(ctx.upsert, 0, 'legacy single-key upsert is not used for creds');
      const { sp, opts } = ctx.batch[0];
      assert.strictEqual(sp, SP);
      assert.strictEqual(opts.upserts.length, 1);
      assert.strictEqual(opts.upserts[0].keyName, sanitizeFilename(CRED_FILENAME));
      assert.ok(Buffer.isBuffer(opts.upserts[0].encryptedPayload), 'payload is encrypted bytes');
      assert.deepStrictEqual(opts.deletes, []);
      assert.strictEqual(typeof opts.accountEpoch, 'number');
      assert.strictEqual(typeof opts.revision, 'number');
    } finally { cleanup(ctx); }
  });

  await check('creds payload is encrypted (plaintext phone JID absent)', async () => {
    const ctx = await freshState();
    try {
      await ctx.auth.saveCreds();
      const text = ctx.batch[0].opts.upserts[0].encryptedPayload.toString('utf8');
      assert.ok(!text.includes(PHONE), 'plaintext phone JID absent from the stored payload');
    } finally { cleanup(ctx); }
  });

  await check('stale creds write rejects with STALE_AUTH_WRITE and is never reported durable', async () => {
    const ctx = await freshState();
    ctx.impl = async () => {
      const e = new Error('Stale Signal key batch rejected (attempted epoch=1, rev=2 vs existing epoch=1, rev=5).');
      e.code = 'STALE_AUTH_WRITE';
      throw e;
    };
    try {
      await assert.rejects(ctx.auth.saveCreds(), (err) => err.code === 'STALE_AUTH_WRITE');
      assert.strictEqual(ctx.auth.getMetrics().durableCredsVerified, false, 'stale write is not durable');
    } finally { cleanup(ctx); }
  });

  await check('deferred ownership failure propagates AUTH_OWNERSHIP_UNVERIFIED (retry path) and is not durable', async () => {
    const ctx = await freshState();
    ctx.impl = async () => {
      const e = new Error('Auth write deferred: this worker does not hold a live account lease.');
      e.code = 'AUTH_OWNERSHIP_UNVERIFIED';
      throw e;
    };
    try {
      const outcome = await ctx.auth.saveCreds().then(() => 'resolved', (err) => err.code);
      assert.strictEqual(outcome, 'AUTH_OWNERSHIP_UNVERIFIED', `unexpected outcome ${outcome}`);
      assert.strictEqual(ctx.auth.getMetrics().durableCredsVerified, false, 'deferred write is not durable');
    } finally { cleanup(ctx); }
  });

  await check('persistence event carries dbPath, dbMs and queue state, with no identifiers or credential content', async () => {
    const ctx = await freshState();
    const logs = [];
    const realLog = console.log;
    process.env.PERF_DIAGNOSTICS = 'true';
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      await ctx.auth.saveCreds();
    } finally {
      console.log = realLog;
      delete process.env.PERF_DIAGNOSTICS;
      cleanup(ctx);
    }
    const line = logs.find((l) => l.includes('"event":"wa.auth.creds_db"'));
    assert.ok(line, 'wa.auth.creds_db emitted');
    const json = JSON.parse(line.slice(line.indexOf('{')));
    assert.strictEqual(json.dbPath, 'function');
    assert.strictEqual(typeof json.dbMs, 'number');
    assert.ok('queueWaitMs' in json && 'queueDepth' in json);
    assert.ok(!line.includes(PHONE) && !line.includes(SP), 'no identifiers in the event');
  });

  console.log(`\n  Phase 16D routing results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
