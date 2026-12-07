/**
 * Phase 14 (D-02): keys.set durability under DB outage, recovery, restart and ownership loss.
 * Approved test DB only (guard + preload). Creates and removes only its own synthetic salesperson.
 */
const fs = require('fs');
const path = require('path');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const SalespersonModel = require('../src/models/salespersonModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const { useEncryptedAuthState } = require('../src/services/whatsapp/encryptedAuthState');
const { resetRegistryForTests } = require('../src/services/whatsapp/AuthPersistenceCoordinator');

let passed = 0;
let failed = 0;
function assert(name, cond, detail = '') {
  if (cond) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

const WRITER = 'p14-keys-writer';
const OPTS = { accountEpoch: 1, writerId: WRITER };

async function keyRowExists(salespersonId, keyName) {
  const r = await db.query(
    'SELECT 1 FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2;',
    [salespersonId, keyName]
  );
  return r.rowCount > 0;
}

// Key files are named "<category>-<id>" after sanitizeFilename; the test only checks existence by suffix.
function diskHas(dir, suffix) {
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).some((f) => f.includes(suffix) && f.endsWith('.enc') && !f.endsWith('.meta.enc'));
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 D-02: keys.set outage / recovery / restart / ownership-loss');
  console.log('======================================================================\n');
  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });
  console.log(`[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);
  const conn = await db.testConnection();
  if (!conn.connected) {
    console.error('[FATAL] PostgreSQL connection failed:', conn.error);
    process.exit(1);
  }

  const dir = path.resolve(__dirname, `../storage/test_p14_keys_${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const rep = await SalespersonModel.create({
    name: 'P14 Keys Synthetic Rep',
    phoneNumber: `+1778${String(Math.floor(1000000 + Math.random() * 8999999))}`,
  });
  const sp = rep.id;
  const originalBatch = WhatsAppAuthModel.applyKeyMutationsBatch.bind(WhatsAppAuthModel);

  try {
    // Lease for the writer so the owner fence accepts writes
    const lease = await WhatsAppSessionModel.acquireSessionLease(sp, WRITER, 120000);
    assert('0. Writer acquires a live lease for the synthetic account', lease.acquired === true);

    // 1. Baseline durable write
    let st = await useEncryptedAuthState(dir, null, sp, OPTS);
    await st.state.keys.set({ session: { k1: { r: 1 } } });
    assert('1. Baseline keys.set commits to PostgreSQL', await keyRowExists(sp, 'session-k1'));
    assert('1b. Baseline keys.set mirrors to disk', diskHas(dir, 'session-k1'));

    // 2. DB outage: keys.set must reject, and neither DB nor disk nor cache may show the key
    WhatsAppAuthModel.applyKeyMutationsBatch = async () => {
      const e = new Error('connect ECONNREFUSED simulated outage');
      e.code = 'ECONNREFUSED';
      throw e;
    };
    let outageErr = null;
    try {
      await st.state.keys.set({ session: { k2: { r: 2 } } });
    } catch (e) {
      outageErr = e;
    }
    WhatsAppAuthModel.applyKeyMutationsBatch = originalBatch;
    assert('2. keys.set rejects during DB outage (no silent success)', outageErr !== null, 'resolved during outage');
    assert('2b. Failed write is not in PostgreSQL', !(await keyRowExists(sp, 'session-k2')));
    assert('2c. Failed write is not on disk', !diskHas(dir, 'session-k2'));
    const cachedOutage = await st.state.keys.get('session', ['k2']);
    assert('2d. Failed write is not visible in the in-memory cache', !cachedOutage?.k2);

    // 3. Recovery: the same write succeeds once the DB is back
    await st.state.keys.set({ session: { k2: { r: 2 } } });
    assert('3. Retry after recovery commits to PostgreSQL', await keyRowExists(sp, 'session-k2'));
    assert('3b. Retry after recovery mirrors to disk', diskHas(dir, 'session-k2'));

    // 4. Restart: a fresh registry reloads both keys from the authoritative DB
    resetRegistryForTests();
    st = await useEncryptedAuthState(dir, null, sp, OPTS);
    const afterRestart = await st.state.keys.get('session', ['k1', 'k2']);
    assert('4. Restart reloads both keys', afterRestart.k1?.r === 1 && afterRestart.k2?.r === 2);

    // 5. Disk mirror lost: DB is authoritative, so the key is restored from PostgreSQL after restart
    for (const f of fs.readdirSync(dir)) {
      if (f.includes('session-k1')) fs.unlinkSync(path.join(dir, f));
    }
    resetRegistryForTests();
    st = await useEncryptedAuthState(dir, null, sp, OPTS);
    const fromDb = await st.state.keys.get('session', ['k1']);
    assert('5. Lost disk mirror restored from PostgreSQL after restart', fromDb.k1?.r === 1);

    // 6. Ownership loss: a live foreign lease fences the write (STALE_AUTH_WRITE), DB unchanged
    await db.query(
      `UPDATE whatsapp_sessions SET owner_instance_id = 'p14-foreign', owner_lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '60 seconds' WHERE salesperson_id = $1;`,
      [sp]
    );
    let foreignCode = null;
    try {
      await st.state.keys.set({ session: { k3: { r: 3 } } });
    } catch (e) {
      foreignCode = e.code || e.message;
    }
    assert('6. Ownership lost to a live foreign lease rejects keys.set (STALE_AUTH_WRITE)', foreignCode === 'STALE_AUTH_WRITE', `got ${foreignCode}`);
    assert('6b. Fenced write is not in PostgreSQL', !(await keyRowExists(sp, 'session-k3')));

    // 7. Lapsed own lease: write is deferred (AUTH_OWNERSHIP_UNVERIFIED), not committed
    await db.query(
      `UPDATE whatsapp_sessions SET owner_instance_id = $2, owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1;`,
      [sp, WRITER]
    );
    let lapsedCode = null;
    try {
      await st.state.keys.set({ session: { k3: { r: 3 } } });
    } catch (e) {
      lapsedCode = e.code || e.message;
    }
    assert('7. Lapsed own lease defers keys.set (AUTH_OWNERSHIP_UNVERIFIED)', lapsedCode === 'AUTH_OWNERSHIP_UNVERIFIED', `got ${lapsedCode}`);
    assert('7b. Deferred write is not in PostgreSQL', !(await keyRowExists(sp, 'session-k3')));

    // 8. Lease restored to this writer: the same write now commits
    await WhatsAppSessionModel.acquireSessionLease(sp, WRITER, 120000);
    await st.state.keys.set({ session: { k3: { r: 3 } } });
    assert('8. Write commits once the writer holds a live lease again', await keyRowExists(sp, 'session-k3'));
  } catch (err) {
    failed++;
    console.error('[FATAL P14 KEYS TEST]', err);
  } finally {
    WhatsAppAuthModel.applyKeyMutationsBatch = originalBatch;
    try {
      await db.query('DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;', [sp]);
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1;', [sp]);
      await db.query('DELETE FROM salespersons WHERE id = $1;', [sp]);
    } catch (cleanupErr) {
      console.error('[Cleanup warning]', cleanupErr.message);
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  console.log(`\n  Phase 14 D-02 Keys Durability Results: ${passed} Passed, ${failed} Failed`);
  await db.pool?.end?.().catch(() => {});
  process.exit(failed === 0 ? 0 : 1);
}

runTests();
