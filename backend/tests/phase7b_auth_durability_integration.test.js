/**
 * Phase 7B: Authentication Durability, Clock-Independent Revision Ordering,
 * Epoch Isolation & Worker Lease Fencing — Real PostgreSQL Integration Suite
 *
 * Strictly executes against isolated non-production `whatsapp_monitor_phase10f_test`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BufferJSON } = require('@whiskeysockets/baileys');

process.env.DB_REQUIRE_REAL = 'true';

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const config = require('../src/config/env');
const SalespersonModel = require('../src/models/salespersonModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const sessionCrypto = require('../src/services/whatsapp/sessionCrypto');
const { useEncryptedAuthState, sanitizeFilename } = require('../src/services/whatsapp/encryptedAuthState');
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

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 7B Auth Durability & Revision Ordering Integration Suite');
  console.log('======================================================================\n');

  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });
  console.log(`[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);

  const conn = await db.testConnection();
  if (!conn.connected) {
    console.error('[FATAL] PostgreSQL connection failed:', conn.error);
    process.exit(1);
  }

  const sandboxDir = path.resolve(__dirname, `../storage/test_p7b_auth_${Date.now()}`);
  fs.mkdirSync(sandboxDir, { recursive: true });
  const createdRepIds = [];

  const seedRep = async (label) => {
    const rep = await SalespersonModel.create({
      name: label,
      phoneNumber: `+1777${String(Math.floor(1000000 + Math.random() * 8999999))}`,
    });
    createdRepIds.push(rep.id);
    return rep;
  };

  try {
    // 1. Default coalescing disabled (Task 12 safety default)
    const freshAuthCfg = config.parseAuthPersistenceConfig();
    assert('1. Optional auth coalescing defaults to DISABLED (WA_AUTH_COALESCE_ENABLED=false)', freshAuthCfg.coalesceEnabled === false);

    // 2. Revision persistence, AES-256-GCM encryption at rest & Signal key deletion
    const repA = await seedRep('P7B Auth Rep A');
    const dirA = path.join(sandboxDir, repA.id);
    resetRegistryForTests();

    const authA = await useEncryptedAuthState(dirA, null, repA.id, { accountEpoch: 1, writerId: 'worker-A-1' });
    authA.state.creds.me = { id: '17770001111@s.whatsapp.net', name: 'Rep A Paired' };
    authA.state.creds.accountSyncCounter = 1;
    await authA.saveCreds();

    // Verify immediate persistence of accountSyncCounter (no coalesce window loss) & processedHistoryMessages
    authA.state.creds.processedHistoryMessages = [{ key: { id: 'HIST_1' }, messageTimestamp: 1700000000 }];
    await authA.saveCreds();

    const dbCredsMeta1 = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, 'creds');
    const metaFiles = fs.readdirSync(dirA).filter((f) => f.endsWith('.enc'));
    const plaintextLeak = fs.readdirSync(dirA).some((f) => f.endsWith('.json') || f.endsWith('.txt'));
    assert(
      '2. Creds revision persisted immediately in PostgreSQL & disk (.enc + .meta.enc encrypted, 0 plaintext)',
      dbCredsMeta1.revision >= 2 &&
        dbCredsMeta1.accountEpoch === 1 &&
        Buffer.isBuffer(dbCredsMeta1.encryptedPayload) &&
        !dbCredsMeta1.encryptedPayload.toString('utf8').includes('17770001111') &&
        metaFiles.includes('creds.enc') &&
        metaFiles.includes('creds.meta.enc') &&
        !plaintextLeak
    );

    // Signal key upsert + deletion + BufferJSON preservation
    await authA.state.keys.set({
      'pre-key': {
        '10': { public: Buffer.from('pubkey10'), private: Buffer.from('privkey10') },
        '11': { public: Buffer.from('pubkey11'), private: Buffer.from('privkey11') },
      },
    });
    const preKey10BeforeDel = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, sanitizeFilename('pre-key-10'));
    assert('3. Signal pre-key-10 persisted cleanly with monotonic revision', preKey10BeforeDel.revision >= 3);

    await authA.state.keys.set({ 'pre-key': { '10': null } });
    const preKey10AfterDel = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, sanitizeFilename('pre-key-10'));
    assert(
      '4. Signal key deletion removes key from PostgreSQL and encrypted disk',
      preKey10AfterDel.encryptedPayload === null && !fs.existsSync(path.join(dirA, `${sanitizeFilename('pre-key-10')}.enc`))
    );

    // 3. Database write boundary rejects stale revisions
    const stalePayload = sessionCrypto.encrypt(JSON.stringify({ stale: true }, BufferJSON.replacer));
    let staleRejectedDb = false;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repA.id, 'creds', stalePayload, {
        accountEpoch: 1,
        revision: 1,
        writerId: 'zombie-writer',
      });
    } catch (e) {
      staleRejectedDb = e.code === 'STALE_AUTH_WRITE';
    }
    assert('5. PostgreSQL write boundary rejects lower revision with STALE_AUTH_WRITE', staleRejectedDb);

    let staleSignalBatchRejected = false;
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(repA.id, {
        upserts: [{ keyName: sanitizeFilename('pre-key-11'), encryptedPayload: stalePayload }],
        deletes: [],
        accountEpoch: 1,
        revision: 1,
        writerId: 'zombie-batch-writer',
      });
    } catch (e) {
      staleSignalBatchRejected = e.code === 'STALE_AUTH_WRITE';
    }
    assert('6. PostgreSQL transactional Signal batch rejects stale revision cleanly', staleSignalBatchRejected);

    // 4. Clock-skew resistance: Local file mtime 10 years in FUTURE vs DB updated_at 10 years in PAST!
    const newerCreds = {
      ...authA.state.creds,
      me: { id: '17770001111@s.whatsapp.net', name: 'Rep A ClockSkew Winner' },
      accountSyncCounter: 42,
    };
    const newerEnc = sessionCrypto.encrypt(JSON.stringify(newerCreds, BufferJSON.replacer));
    await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repA.id, 'creds', newerEnc, {
      accountEpoch: 1,
      revision: 99,
      writerId: 'worker-clockskew-authoritative',
    });
    // Force PostgreSQL updated_at into distant past (2015) while local disk mtime is set into 2036!
    await db.query(`UPDATE whatsapp_auth_keys SET updated_at = '2015-01-01T00:00:00Z' WHERE salesperson_id = $1 AND key_name = 'creds';`, [repA.id]);
    const tenYearsFuture = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(dirA, 'creds.enc'), tenYearsFuture, tenYearsFuture);

    resetRegistryForTests();
    const loadedSkew = await useEncryptedAuthState(dirA, null, repA.id);
    assert(
      '7. Clock-skew resistance: DB higher revision (99, updated_at=2015) beats stale disk (rev<99, mtime=+10yr)',
      loadedSkew.state.creds.accountSyncCounter === 42 && loadedSkew.state.creds.me?.name === 'Rep A ClockSkew Winner'
    );

    // Next write after restart monotonically advances above DB maxRevision (99 -> 100+)
    loadedSkew.state.creds.accountSyncCounter = 43;
    await loadedSkew.saveCreds();
    const afterSkewMeta = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, 'creds');
    assert('8. Restart initializes monotonic revision cleanly above previous DB max (rev >= 100)', afterSkewMeta.revision >= 100);

    // 5. Concurrent updates stay strictly serialized & consistent
    await Promise.all([
      loadedSkew.state.keys.set({ session: { 'peer1': { r: 1 } } }),
      loadedSkew.state.keys.set({ session: { 'peer2': { r: 2 } } }),
      (async () => {
        loadedSkew.state.creds.accountSyncCounter = 44;
        await loadedSkew.saveCreds();
      })(),
    ]);
    const loadedKeys = await loadedSkew.state.keys.get('session', ['peer1', 'peer2']);
    assert('9. Concurrent auth creds & Signal updates preserve both peers consistently', loadedKeys.peer1?.r === 1 && loadedKeys.peer2?.r === 2);

    // 6. Account epoch bumping & zombie epoch / cross-tenant isolation
    const bumped = await WhatsAppSessionModel.bumpAccountEpoch(repA.id, { clearPairedJid: true });
    assert('10. Account reset bumps account_epoch atomically', bumped.accountEpoch >= 2);
    loadedSkew.coordinator.advanceAccountEpoch(bumped.accountEpoch);

    // Fixture fix: the authorized post-reset writer must hold a live lease (Phase 11I ownership fence).
    const epochLease = await WhatsAppSessionModel.acquireSessionLease(repA.id, 'worker-epoch-2', 60000);
    assert('10b. Authorized post-reset writer acquires a live lease before writing', epochLease.acquired === true);

    const newEpochCreds = { ...loadedSkew.state.creds, me: { id: '17779990000@s.whatsapp.net' }, accountSyncCounter: 1 };
    const newEpochBuf = sessionCrypto.encrypt(JSON.stringify(newEpochCreds, BufferJSON.replacer));
    await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repA.id, 'creds', newEpochBuf, {
      accountEpoch: bumped.accountEpoch,
      revision: 1,
      writerId: 'worker-epoch-2',
    });

    // Zombie worker from epoch 1 attempts overwrite with high revision 9999 -> rejected because accountEpoch=1 < 2!
    let zombieEpochRejected = false;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repA.id, 'creds', stalePayload, {
        accountEpoch: 1,
        revision: 9999,
        writerId: 'zombie-epoch-1',
      });
    } catch (e) {
      zombieEpochRejected = e.code === 'STALE_AUTH_WRITE';
    }
    assert('11. Stale account_epoch write with high revision rejected by newer account_epoch', zombieEpochRejected);

    // Negative ownership checks: a write with no lease, or while another instance holds a live lease, must be rejected and leave the row unchanged.
    const beforeNeg = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, 'creds');
    const negWrite = async (writerId) => {
      try {
        await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repA.id, 'creds', stalePayload, {
          accountEpoch: bumped.accountEpoch,
          revision: 100000,
          writerId,
        });
        return null;
      } catch (e) {
        return e.code;
      }
    };
    // Lapsed lease (no live owner): writer must be refused as unverified
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1;`, [repA.id]);
    const noLeaseCode = await negWrite('worker-epoch-2');
    assert('11b. Writer with lapsed lease rejected (AUTH_OWNERSHIP_UNVERIFIED)', noLeaseCode === 'AUTH_OWNERSHIP_UNVERIFIED');
    // Another instance holds a live lease: writer must be refused as stale
    await db.query(`UPDATE whatsapp_sessions SET owner_instance_id = 'worker-foreign-live', owner_lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '60 seconds' WHERE salesperson_id = $1;`, [repA.id]);
    const foreignCode = await negWrite('worker-epoch-2');
    assert('11c. Writer rejected while another instance holds a live lease (STALE_AUTH_WRITE)', foreignCode === 'STALE_AUTH_WRITE');
    const afterNeg = await WhatsAppAuthModel.getEncryptedKeyWithMeta(repA.id, 'creds');
    assert('11d. Rejected ownership attempts leave the stored creds revision unchanged', afterNeg.revision === beforeNeg.revision);
    // Restore: expire the foreign lease, then re-acquire for the authorized writer
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1;`, [repA.id]);
    await WhatsAppSessionModel.acquireSessionLease(repA.id, 'worker-epoch-2', 60000);

    // 7. Corrupted local disk heals cleanly from DB
    fs.writeFileSync(path.join(dirA, 'creds.enc'), Buffer.from('corrupt_payload_123'));
    fs.writeFileSync(path.join(dirA, 'creds.meta.enc'), Buffer.from('corrupt_meta_123'));
    resetRegistryForTests();
    const healed = await useEncryptedAuthState(dirA, null, repA.id);
    assert('12. Corrupted disk creds.enc & meta self-heal from authoritative PostgreSQL epoch/revision', healed.state.creds.me?.id === '17779990000@s.whatsapp.net');

    // 8. Worker ownership lease fencing across competing instances
    // Release the post-reset writer lease from check 10b so this check starts with no live owner
    await WhatsAppSessionModel.releaseSessionLease(repA.id, 'worker-epoch-2');
    const leaseA = await WhatsAppSessionModel.acquireSessionLease(repA.id, 'replica-instance-A', 30000);
    const leaseB = await WhatsAppSessionModel.acquireSessionLease(repA.id, 'replica-instance-B', 30000);
    await WhatsAppSessionModel.releaseSessionLease(repA.id, 'replica-instance-A');
    const leaseBAfterRelease = await WhatsAppSessionModel.acquireSessionLease(repA.id, 'replica-instance-B', 30000);
    assert(
      '13. Single-worker PostgreSQL ownership lease blocks rival instance until released/expired',
      leaseA.acquired === true && leaseB.acquired === false && leaseBAfterRelease.acquired === true
    );
  } catch (err) {
    console.error('[FATAL P7B AUTH TEST]:', err);
    failed++;
  } finally {
    for (const id of createdRepIds) {
      await db.query('DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1;', [id]).catch(() => {});
    }
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });

    console.log('\n======================================================================');
    console.log(`  Phase 7B Auth Durability Results: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================================\n');
    await db.pool.end().catch(() => {});
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
