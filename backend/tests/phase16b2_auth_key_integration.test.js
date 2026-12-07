/**
 * Phase 16B.2: real PostgreSQL integration for the single-call strict key batch (migration 013).
 * Approved isolated database only: whatsapp_monitor_phase10f_test on localhost:5432. Aborts before any write otherwise.
 * Run through: node scripts/testing/runApprovedDb.js --manifest <file>  (or node --require tests/helpers/approvedDbPreload.js tests/phase16b2_auth_key_integration.test.js)
 */
const assert = require('assert');
const pg = require('pg');
const db = require('../src/config/db');
const Migrator = require('../src/db/migrator');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const { INSTANCE_ID } = require('../src/services/whatsapp/instanceIdentity');
const { acquireFixtureLease, releaseFixtureLeases } = require('./helpers/workerLease');

const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};
const payload = (s) => Buffer.from(s, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Statement counter at the wire level: every Client.query is one round trip to the server.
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

async function keyRow(sp, name) {
  const r = await db.query(
    'SELECT encrypted_payload, account_epoch, revision, writer_id FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2',
    [sp, name]
  );
  return r.rows[0] || null;
}
async function setSession(sp, fields) {
  const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 2}`).join(', ');
  await db.query(`UPDATE whatsapp_sessions SET ${sets} WHERE salesperson_id = $1`, [sp, ...Object.values(fields)]);
}
async function expectCode(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.strictEqual(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return;
  }
  assert.fail(`expected ${code}, batch was accepted`);
}

const created = [];
async function fixture(name) {
  const sp = await SalespersonModel.create({ name, phoneNumber: `+1555${Math.floor(1000000 + Math.random() * 9000000)}` });
  created.push(sp.id);
  await acquireFixtureLease(sp.id);
  return sp.id;
}

(async () => {
  // 0. Verify the resolved database before any write.
  const who = await db.query('SELECT current_database() AS db, inet_server_port() AS port');
  if (who.rows[0].db !== APPROVED_DB) {
    console.error(`[ApprovedDbGuard] Refusing to run: connected to "${who.rows[0].db}", not ${APPROVED_DB}.`);
    process.exit(2);
  }
  console.log(`  Resolved database: ${who.rows[0].db} on port ${who.rows[0].port}`);

  // 1. Apply migration 013 to the approved test database (idempotent; other migrations already recorded).
  await Migrator.runMigrations();
  const fn = await db.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'whatsapp_apply_auth_key_mutations'");
  assert.strictEqual(fn.rows[0].n, 1, 'migration 013 function exists');

  try {
    console.log('\n--- Valid batches and one call per batch ---');

    await check('valid mixed batch: one statement, upserts and delete applied, rows correct', async () => {
      const sp = await fixture('Batch Valid');
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'up', encryptedPayload: payload('v1') }],
        deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      });
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'del', encryptedPayload: payload('d1') }],
        deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      });
      const { out, count } = await countStatements(() => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [
          { keyName: 'up', encryptedPayload: payload('v2') },
          { keyName: 'new', encryptedPayload: payload('n2') },
        ],
        deletes: ['del'],
        accountEpoch: 1, revision: 2, writerId: INSTANCE_ID,
      }));
      assert.strictEqual(count, 1, `one database call per strict batch, got ${count}`);
      assert.strictEqual(out.dbPath, 'function');
      assert.strictEqual(out.upserted, 2);
      assert.strictEqual(out.deleted, 1);
      assert.strictEqual((await keyRow(sp, 'up')).encrypted_payload.toString(), 'v2');
      assert.strictEqual((await keyRow(sp, 'up')).revision, '2');
      assert.strictEqual((await keyRow(sp, 'new')).writer_id, INSTANCE_ID);
      assert.strictEqual(await keyRow(sp, 'del'), null);
    });

    await check('single-key strict write also uses one call', async () => {
      const sp = await fixture('Batch Single');
      const { out, count } = await countStatements(() => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'solo', encryptedPayload: payload('s1') }],
        deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      }));
      assert.strictEqual(count, 1);
      assert.strictEqual(out.dbPath, 'function');
      assert.ok(await keyRow(sp, 'solo'));
    });

    console.log('\n--- Stale epoch / revision (permanent) ---');

    await check('stale revision is rejected and nothing changes', async () => {
      const sp = await fixture('Stale Rev');
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'k', encryptedPayload: payload('r2') }], deletes: [], accountEpoch: 1, revision: 2, writerId: INSTANCE_ID,
      });
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'k', encryptedPayload: payload('old') }, { keyName: 'other', encryptedPayload: payload('o') }],
        deletes: [], accountEpoch: 1, revision: 2, writerId: INSTANCE_ID,
      }), 'STALE_AUTH_WRITE');
      assert.strictEqual((await keyRow(sp, 'k')).encrypted_payload.toString(), 'r2');
      assert.strictEqual(await keyRow(sp, 'other'), null, 'no partial write from the rejected batch');
    });

    await check('stale session epoch is rejected (account reset already happened)', async () => {
      const sp = await fixture('Stale Epoch');
      await setSession(sp, { account_epoch: 3 });
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'e', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 2, revision: 1, writerId: INSTANCE_ID,
      }), 'STALE_AUTH_WRITE');
      assert.strictEqual(await keyRow(sp, 'e'), null);
    });

    console.log('\n--- Wrong, expired, missing or revoked owner ---');

    await check('wrong owner (another live worker holds the lease) is stale', async () => {
      const sp = await fixture('Wrong Owner');
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'w', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: 'other-worker-16b2',
      }), 'STALE_AUTH_WRITE');
      assert.strictEqual(await keyRow(sp, 'w'), null);
    });

    await check('expired own lease is deferred (AUTH_OWNERSHIP_UNVERIFIED), not stale', async () => {
      const sp = await fixture('Expired Lease');
      await setSession(sp, { owner_lease_expires_at: new Date(Date.now() - 60000) });
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'x', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      }), 'AUTH_OWNERSHIP_UNVERIFIED');
    });

    await check('revoked owner marker held live is stale', async () => {
      const sp = await fixture('Revoked Owner');
      await setSession(sp, {
        owner_instance_id: 'admin_revoked',
        owner_lease_expires_at: new Date(Date.now() + 3600000),
      });
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'r', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      }), 'STALE_AUTH_WRITE');
    });

    await check('missing session row (non-lease-managed account) is not owner-fenced', async () => {
      const sp = await fixture('No Session');
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [sp]);
      const out = await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'n', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: 'anyone',
      });
      assert.strictEqual(out.upserted, 1);
    });

    console.log('\n--- Atomic rollback and concurrency ---');

    await check('partial failure rolls the whole batch back (NOT NULL violation after a valid upsert)', async () => {
      const sp = await fixture('Rollback');
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'ok', encryptedPayload: payload('a1') }, { keyName: 'keep', encryptedPayload: payload('k1') }],
        deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
      });
      await assert.rejects(
        WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
          upserts: [{ keyName: 'ok', encryptedPayload: payload('a2') }, { keyName: 'bad', encryptedPayload: null }],
          deletes: ['keep'], accountEpoch: 1, revision: 2, writerId: INSTANCE_ID,
        }),
        (err) => err.code === '23502'
      );
      assert.strictEqual((await keyRow(sp, 'ok')).encrypted_payload.toString(), 'a1', 'upsert before the failure was rolled back');
      assert.ok(await keyRow(sp, 'keep'), 'delete in the same batch was not applied');
    });

    await check('concurrent lease transfer: a batch waiting on the session row is rejected after the transfer commits', async () => {
      const sp = await fixture('Lease Transfer');
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "UPDATE whatsapp_sessions SET owner_instance_id = 'new-owner-16b2', owner_lease_expires_at = CURRENT_TIMESTAMP + interval '1 hour' WHERE salesperson_id = $1",
          [sp]
        );
        const pending = WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
          upserts: [{ keyName: 'lt', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
        }).then(() => 'accepted', (err) => err.code);
        await sleep(300);
        await client.query('COMMIT');
        assert.strictEqual(await pending, 'STALE_AUTH_WRITE');
      } finally {
        client.release();
      }
      assert.strictEqual(await keyRow(sp, 'lt'), null);
    });

    await check('concurrent account reset: a batch with the old epoch waits and is fenced after the bump commits', async () => {
      const sp = await fixture('Account Reset');
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE whatsapp_sessions SET account_epoch = account_epoch + 1 WHERE salesperson_id = $1', [sp]);
        const pending = WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
          upserts: [{ keyName: 'rs', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID,
        }).then(() => 'accepted', (err) => err.code);
        await sleep(300);
        await client.query('COMMIT');
        assert.strictEqual(await pending, 'STALE_AUTH_WRITE');
      } finally {
        client.release();
      }
      assert.strictEqual(await keyRow(sp, 'rs'), null);
    });

    await check('replayed identical batch is rejected at the database boundary (no duplicate apply)', async () => {
      const sp = await fixture('Replay');
      const batch = { upserts: [{ keyName: 'rp', encryptedPayload: payload('x') }], deletes: [], accountEpoch: 1, revision: 4, writerId: INSTANCE_ID };
      await WhatsAppAuthModel.applyKeyMutationsBatch(sp, batch);
      await expectCode(WhatsAppAuthModel.applyKeyMutationsBatch(sp, batch), 'STALE_AUTH_WRITE');
    });

    console.log('\n--- Equivalence with the legacy transactional path ---');

    await check('function and transactional paths produce the same rows and counts for the same batch', async () => {
      const a = await fixture('Equiv Function');
      const b = await fixture('Equiv Legacy');
      const seed = (sp) => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'q', encryptedPayload: payload('q1') }, { keyName: 'd', encryptedPayload: payload('d1') }],
        deletes: [], accountEpoch: 1, revision: 1, writerId: INSTANCE_ID, transactionalOnly: true,
      });
      await seed(a);
      await seed(b);
      const batch = (sp, transactionalOnly) => WhatsAppAuthModel.applyKeyMutationsBatch(sp, {
        upserts: [{ keyName: 'q', encryptedPayload: payload('q2') }],
        deletes: ['d'], accountEpoch: 1, revision: 2, writerId: INSTANCE_ID, transactionalOnly,
      });
      const fnOut = await batch(a, false);
      const legacyOut = await batch(b, true);
      assert.strictEqual(fnOut.upserted, legacyOut.upserted);
      assert.strictEqual(fnOut.deleted, legacyOut.deleted);
      assert.strictEqual(fnOut.dbPath, 'function');
      assert.strictEqual(legacyOut.dbPath, 'transactional');
      assert.strictEqual((await keyRow(a, 'q')).encrypted_payload.toString(), (await keyRow(b, 'q')).encrypted_payload.toString());
      assert.strictEqual(await keyRow(a, 'd'), null);
      assert.strictEqual(await keyRow(b, 'd'), null);
    });
  } finally {
    await releaseFixtureLeases();
    if (created.length) {
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = ANY($1::uuid[])', [created]);
      await db.query('DELETE FROM salespersons WHERE id = ANY($1::uuid[])', [created]);
    }
    BaseClient.prototype.query = origClientQuery;
  }

  console.log(`\n  Phase 16B.2 integration results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error(`  [FAIL] unexpected: ${err.message}`);
  process.exit(1);
});
