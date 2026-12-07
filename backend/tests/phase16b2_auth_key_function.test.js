/**
 * Phase 16B.2: strict-revision key batch as one parameterized function call. DB-free: db.query and db.withTransaction
 * are stubbed. Run: node tests/phase16b2_auth_key_function.test.js
 * Real PostgreSQL behaviour (locks, rollback, concurrent transfer and reset) is covered by phase16b2_auth_key_integration.test.js.
 */
const assert = require('assert');
const db = require('../src/config/db');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const SP = '88888888-8888-4888-8888-888888888888';
const WRITER = 'writer-16b2';
const payload = (s) => Buffer.from(s, 'utf8');
const batch = {
  upserts: [{ keyName: 'session-a', encryptedPayload: payload('A') }, { keyName: 'session-b', encryptedPayload: payload('B') }],
  deletes: ['pre-key-old'],
  accountEpoch: 2,
  revision: 7,
  writerId: WRITER,
};

// Stubs. Every test restores the originals in finally.
const realQuery = db.query;
const realWithTransaction = db.withTransaction;
function stub(queryImpl, txImpl) {
  db.query = queryImpl;
  db.withTransaction = txImpl || (async () => { throw new Error('transaction not expected'); });
}
function restore() {
  db.query = realQuery;
  db.withTransaction = realWithTransaction;
}

(async () => {
  console.log('\n--- Function path (one statement, no transaction) ---');

  await check('strict batch issues exactly one database call with the expected parameter order', async () => {
    const calls = [];
    stub(async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ result: { upserted: 2, deleted: 1, accountEpoch: 2, revision: 7 } }] };
    });
    try {
      const out = await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch);
      assert.strictEqual(calls.length, 1, `expected one call, got ${calls.length}`);
      assert.ok(/whatsapp_apply_auth_key_mutations\(/.test(calls[0].sql), 'calls the migration 013 function');
      const p = calls[0].params;
      assert.strictEqual(p[0], SP);
      assert.strictEqual(p[1], WRITER, 'writer id is the owner being fenced');
      assert.strictEqual(p[2], 2, 'account epoch');
      assert.strictEqual(p[3], 7, 'revision');
      assert.deepStrictEqual(p[4], ['creds', 'session-a', 'session-b', 'pre-key-old'], 'lock list matches the legacy lock set');
      assert.deepStrictEqual(p[5], ['session-a', 'session-b']);
      assert.ok(Buffer.isBuffer(p[6][0]) && p[6][0].equals(payload('A')), 'payload passed as encrypted bytes');
      assert.deepStrictEqual(p[7], ['pre-key-old']);
      assert.strictEqual(out.dbPath, 'function');
      assert.strictEqual(out.upserted, 2);
      assert.strictEqual(out.deleted, 1);
    } finally { restore(); }
  });

  await check('function path never opens a transaction from the application', async () => {
    let txCalls = 0;
    stub(async () => ({ rows: [{ result: { upserted: 0, deleted: 0 } }] }), async () => { txCalls++; });
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch);
      assert.strictEqual(txCalls, 0);
    } finally { restore(); }
  });

  await check('non-strict (legacy, unrevisioned) batch keeps the transactional path', async () => {
    let fnCalls = 0;
    let txCalls = 0;
    stub(async (sql) => { if (/whatsapp_apply_auth_key_mutations/.test(sql)) fnCalls++; return { rows: [] }; },
      async (fn) => { txCalls++; return { result: { upserted: 2, deleted: 0 } }; });
    try {
      const out = await WhatsAppAuthModel.applyKeyMutationsBatch(SP, { upserts: batch.upserts, writerId: WRITER });
      assert.strictEqual(fnCalls, 0, 'legacy batch never calls the strict function');
      assert.strictEqual(txCalls, 1);
      assert.strictEqual(out.dbPath, 'transactional');
    } finally { restore(); }
  });

  await check('transactionalOnly forces the legacy transactional path (used for benchmarking)', async () => {
    let fnCalls = 0;
    stub(async (sql) => { if (/whatsapp_apply_auth_key_mutations/.test(sql)) fnCalls++; return { rows: [] }; },
      async () => ({ result: { upserted: 2, deleted: 1, dbPath: undefined } }));
    try {
      const out = await WhatsAppAuthModel.applyKeyMutationsBatch(SP, { ...batch, transactionalOnly: true });
      assert.strictEqual(fnCalls, 0);
      assert.strictEqual(out.dbPath, 'transactional');
    } finally { restore(); }
  });

  console.log('\n--- Error mapping (distinguishes stale from deferred) ---');

  for (const [sqlstate, code] of [['AW401', 'STALE_AUTH_WRITE'], ['AW402', 'AUTH_OWNERSHIP_UNVERIFIED']]) {
    await check(`SQLSTATE ${sqlstate} maps to ${code}`, async () => {
      stub(async () => { const e = new Error(`server message ${sqlstate}`); e.code = sqlstate; throw e; });
      try {
        await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch).then(
          () => assert.fail('should reject'),
          (err) => { assert.strictEqual(err.code, code); assert.ok(err.message.includes(sqlstate)); }
        );
      } finally { restore(); }
    });
  }

  await check('other database errors are rethrown unchanged (not mapped to a stale or deferred code)', async () => {
    stub(async () => { const e = new Error('connection terminated'); e.code = '57P01'; throw e; });
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch).then(
        () => assert.fail('should reject'),
        (err) => assert.strictEqual(err.code, '57P01')
      );
    } finally { restore(); }
  });

  await check('an undefined function raised inside the body is rethrown, not treated as missing migration 013', async () => {
    let txCalls = 0;
    stub(async () => { const e = new Error('function other_helper(integer) does not exist'); e.code = '42883'; throw e; },
      async () => { txCalls++; return { result: {} }; });
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch).then(
        () => assert.fail('should reject'),
        (err) => assert.strictEqual(err.code, '42883')
      );
      assert.strictEqual(txCalls, 0, 'no silent fallback to the transactional path');
    } finally { restore(); }
  });

  console.log('\n--- Rollback safety (migration 013 not applied) ---');

  await check('missing function (42883) falls back to the legacy transaction and stays there', async () => {
    let fnAttempts = 0;
    let txCalls = 0;
    stub(async (sql) => {
      if (/whatsapp_apply_auth_key_mutations/.test(sql)) {
        fnAttempts++;
        const e = new Error('function whatsapp_apply_auth_key_mutations(uuid, character varying, bigint, bigint, character varying[], character varying[], bytea[], character varying[]) does not exist');
        e.code = '42883';
        throw e;
      }
      return { rows: [] };
    }, async () => { txCalls++; return { result: { upserted: 2, deleted: 1 } }; });
    try {
      const first = await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch);
      const second = await WhatsAppAuthModel.applyKeyMutationsBatch(SP, batch);
      assert.strictEqual(fnAttempts, 1, 'function is probed once, then skipped');
      assert.strictEqual(txCalls, 2);
      assert.strictEqual(first.dbPath, 'transactional');
      assert.strictEqual(second.dbPath, 'transactional');
    } finally { restore(); }
  });

  console.log(`\n  Phase 16B.2 DB-free results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
