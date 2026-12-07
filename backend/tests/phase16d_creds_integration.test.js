/**
 * Phase 16D: real PostgreSQL integration for durable credentials persistence (saveCreds -> persistCredsDurable).
 * Approved isolated database only: whatsapp_monitor_phase10f_test on localhost:5432. Aborts before any write otherwise.
 * Run through: node scripts/testing/runApprovedDb.js --manifest <file>
 *   (or node --require tests/helpers/approvedDbPreload.js tests/phase16d_creds_integration.test.js)
 */
process.env.SESSION_ENCRYPTION_KEY = process.env.SESSION_ENCRYPTION_KEY || 'phase16d-synthetic-session-key-0123456789abcdef';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../src/config/db');
const Migrator = require('../src/db/migrator');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const { useEncryptedAuthState, CRED_FILENAME, sanitizeFilename } = require('../src/services/whatsapp/encryptedAuthState');
const { INSTANCE_ID } = require('../src/services/whatsapp/instanceIdentity');
const { acquireFixtureLease, releaseFixtureLeases } = require('./helpers/workerLease');

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
const CRED_KEY = sanitizeFilename(CRED_FILENAME);
const PHONE = '15550016001';
let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};
const payload = (s) => Buffer.from(s, 'utf8');

// Statement counter at the wire level: every Client.query is one round trip.
let statements = 0;
const BaseClient = require('pg/lib/client');
const origClientQuery = BaseClient.prototype.query;
BaseClient.prototype.query = function countedQuery(...args) {
  statements++;
  return origClientQuery.apply(this, args);
};
const countStatements = async (fn) => {
  const before = statements;
  const out = await fn();
  return { out, count: statements - before };
};

async function credsRow(sp) {
  const r = await db.query(
    'SELECT encrypted_payload, account_epoch, revision, writer_id FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2',
    [sp, CRED_KEY]
  );
  return r.rows[0] || null;
}
async function setSession(sp, fields) {
  const keys = Object.keys(fields);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await db.query(`UPDATE whatsapp_sessions SET ${sets} WHERE salesperson_id = $1`, [sp, ...keys.map((k) => fields[k])]);
}
const created = [];
const dirs = [];
async function fixture(name) {
  const sp = await SalespersonModel.create({ name, phoneNumber: `+1555${Math.floor(1000000 + Math.random() * 9000000)}` });
  created.push(sp.id);
  await acquireFixtureLease(sp.id);
  return sp.id;
}
async function newAuth(sp) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase16d-int-'));
  dirs.push(dir);
  return useEncryptedAuthState(dir, null, sp);
}
function setPhone(auth, tag) {
  auth.state.creds.me = { id: `${PHONE}${tag}@s.whatsapp.net` };
}
async function expectReject(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.strictEqual(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return;
  }
  assert.fail(`expected ${code}, save was accepted`);
}

(async () => {
  // 0. Verify the resolved database before any write.
  const who = await db.query('SELECT current_database() AS db, inet_server_port() AS port');
  if (who.rows[0].db !== APPROVED_DB) {
    console.error(`[ApprovedDbGuard] Refusing to run: connected to "${who.rows[0].db}", not ${APPROVED_DB}.`);
    process.exit(2);
  }
  console.log(`  Resolved database: ${who.rows[0].db} on port ${who.rows[0].port}`);
  await Migrator.runMigrations();

  try {
    console.log('\n--- Successful durable save and statement count ---');

    await check('successful creds save: one database statement, durable row written, metrics report durable', async () => {
      const sp = await fixture('16D Save');
      const auth = await newAuth(sp);
      setPhone(auth, 'a');
      const { count } = await countStatements(() => auth.saveCreds());
      assert.strictEqual(count, 1, `one statement per creds save, got ${count}`);
      const row = await credsRow(sp);
      assert.ok(row, 'creds row exists');
      assert.strictEqual(row.writer_id, INSTANCE_ID);
      assert.ok(!row.encrypted_payload.toString('utf8').includes(PHONE), 'stored payload is encrypted');
      assert.strictEqual(auth.getMetrics().durableCredsVerified, true);
    });

    await check('restart recovery: a fresh state with an empty disk reads the durable creds back from PostgreSQL', async () => {
      const sp = await fixture('16D Restart');
      const first = await newAuth(sp);
      setPhone(first, 'r');
      await first.saveCreds();
      const second = await newAuth(sp);
      assert.strictEqual(second.state.creds.me?.id, `${PHONE}r@s.whatsapp.net`, 'creds restored from the durable store');
      assert.strictEqual(second.getMetrics().durableCredsVerified, true, 'restored creds are seeded as durable');
    });

    console.log('\n--- Stale revision, ownership transfer, epoch reset ---');

    await check('stale revision: a newer durable creds row wins; the older save is rejected and never reported durable', async () => {
      const sp = await fixture('16D Stale Rev');
      const auth = await newAuth(sp);
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: CRED_KEY, encryptedPayload: payload('newer-writer') }],
        deletes: [], accountEpoch: 1, revision: 500, writerId: INSTANCE_ID,
      });
      setPhone(auth, 'stale');
      await expectReject(auth.saveCreds(), 'STALE_AUTH_WRITE');
      assert.strictEqual(auth.getMetrics().durableCredsVerified, false, 'stale save is not durable');
      assert.strictEqual((await credsRow(sp)).encrypted_payload.toString(), 'newer-writer', 'durable row unchanged');
    });

    await check('ownership transfer: another live owner fences the save (STALE) and it is not durable', async () => {
      const sp = await fixture('16D Transfer');
      const auth = await newAuth(sp);
      await setSession(sp, {
        owner_instance_id: 'other-worker-16d',
        owner_lease_expires_at: new Date(Date.now() + 3600000),
      });
      setPhone(auth, 'xfer');
      await expectReject(auth.saveCreds(), 'STALE_AUTH_WRITE');
      assert.strictEqual(auth.getMetrics().durableCredsVerified, false);
      assert.ok(!(await credsRow(sp))?.encrypted_payload?.toString?.().includes(PHONE), 'no creds written under the foreign owner');
    });

    await check('expired own lease: save is deferred (AUTH_OWNERSHIP_UNVERIFIED), not durable, and the stored row is unchanged', async () => {
      const sp = await fixture('16D Expired');
      const auth = await newAuth(sp);
      const before = await credsRow(sp);
      await setSession(sp, { owner_lease_expires_at: new Date(Date.now() - 60000) });
      setPhone(auth, 'exp');
      await expectReject(auth.saveCreds(), 'AUTH_OWNERSHIP_UNVERIFIED');
      assert.strictEqual(auth.getMetrics().durableCredsVerified, false);
      const after = await credsRow(sp);
      assert.deepStrictEqual(after?.encrypted_payload, before?.encrypted_payload, 'deferred write did not change the durable row');
    });

    await check('account epoch reset: a save carrying the old epoch is fenced (STALE) and not durable', async () => {
      const sp = await fixture('16D Epoch');
      const auth = await newAuth(sp);
      await setSession(sp, { account_epoch: 2 });
      setPhone(auth, 'epoch');
      await expectReject(auth.saveCreds(), 'STALE_AUTH_WRITE');
      assert.strictEqual(auth.getMetrics().durableCredsVerified, false);
    });

    console.log('\n--- Failure and retry ---');

    await check('database failure: nothing durable is reported, the row is unchanged, and a retry succeeds', async () => {
      const sp = await fixture('16D Retry');
      const auth = await newAuth(sp);
      const before = await credsRow(sp);
      const realBatch = WhatsAppAuthModel.applyKeyMutationsBatch;
      let injected = 0;
      WhatsAppAuthModel.applyKeyMutationsBatch = async (...args) => {
        if (injected++ === 0) {
          const e = new Error('injected non-transient failure');
          e.code = '23502';
          throw e;
        }
        return realBatch.apply(WhatsAppAuthModel, args);
      };
      try {
        setPhone(auth, 'fail');
        await expectReject(auth.saveCreds(), '23502');
        assert.strictEqual(auth.getMetrics().durableCredsVerified, false, 'failed save is not durable');
        assert.deepStrictEqual((await credsRow(sp))?.encrypted_payload, before?.encrypted_payload, 'no partial write');
        await auth.saveCreds();
      } finally {
        WhatsAppAuthModel.applyKeyMutationsBatch = realBatch;
      }
      assert.strictEqual(auth.getMetrics().durableCredsVerified, true, 'retry is durable');
      const restored = await newAuth(sp);
      assert.strictEqual(restored.state.creds.me?.id, `${PHONE}fail@s.whatsapp.net`, 'restart after retry restores the retried creds');
    });

    console.log('\n--- Statement comparison: function path versus legacy transaction ---');

    await check('creds batch statement count: function path = 1, legacy transactional path = 4 (same payload)', async () => {
      const sp = await fixture('16D Compare');
      const payloadBuf = payload('compare-payload');
      const fn = await countStatements(() => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'cmp-fn', encryptedPayload: payloadBuf }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      }));
      const legacy = await countStatements(() => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'cmp-legacy', encryptedPayload: payloadBuf }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID, transactionalOnly: true,
      }));
      assert.strictEqual(fn.count, 1);
      assert.strictEqual(legacy.count, 4);
      console.log(`    statements: function=${fn.count} legacy=${legacy.count}`);
    });
  } finally {
    BaseClient.prototype.query = origClientQuery;
    await releaseFixtureLeases();
    if (created.length) {
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = ANY($1::uuid[])', [created]);
      await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [created]);
    }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n  Phase 16D integration results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error(`  [FAIL] unexpected: ${err.message}`);
  process.exit(1);
});
