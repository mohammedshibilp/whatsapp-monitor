/**
 * Phase 8 Verification Suite:
 * - Task 2: Legacy Pre-008 Schema -> Migration 008 Compatibility, Locking & Encrypted Session Recovery
 * - Task 3: Atomic Concurrent Capacity Enforcement, Expired-Lease Multi-Batch Worker Fencing & Post-Clear Auth Epoch Fencing
 * - Task 15: Health Endpoint Rate-Limiter Bypass & Readiness Semantics
 *
 * Strictly executes against isolated local PostgreSQL databases (`whatsapp_monitor_mig008_audit` & `whatsapp_monitor_phase10f_test`).
 * Never touches `whatsapp_monitor` or remote production hosts.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');

process.env.DB_REQUIRE_REAL = 'true';
if (!process.env.DB_NAME) {
  process.env.DB_NAME = 'whatsapp_monitor_phase10f_test';
}

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const config = require('../src/config/env');
const app = require('../src/app');
const sessionCrypto = require('../src/services/whatsapp/sessionCrypto');
const SalespersonModel = require('../src/models/salespersonModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const HistorySyncJobModel = require('../src/models/historySyncJobModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const { useEncryptedAuthState, sanitizeFilename } = require('../src/services/whatsapp/encryptedAuthState');
const { resetRegistryForTests } = require('../src/services/whatsapp/AuthPersistenceCoordinator');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');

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

function makeTextMsg({ id, chat = '15558880001@s.whatsapp.net', text = 'Msg', tsMs }) {
  return {
    key: { id, remoteJid: chat, fromMe: false },
    messageTimestamp: Math.floor(tsMs / 1000),
    pushName: 'Phase8 Contact',
    message: { conversation: text },
  };
}

async function runLegacyMigrationAudit() {
  console.log('\n--- Part 1: Migration 008 Legacy Compatibility & Encrypted Session Recovery ---');
  const tempDbName = 'whatsapp_monitor_mig008_audit';
  const adminPool = new Pool({
    host: config.db.host || 'localhost',
    port: config.db.port || 5432,
    user: config.db.user || 'postgres',
    password: config.db.password,
    database: 'postgres',
  });

  // Safety check: only localhost allowed for temp DB creation/drop
  if (!['localhost', '127.0.0.1', '::1'].includes(String(config.db.host || 'localhost').toLowerCase())) {
    await adminPool.end();
    throw new Error('Refusing temporary migration audit DB creation on non-localhost PostgreSQL host.');
  }

  let migPool = null;
  const tmpSessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-mig008-'));

  try {
    await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid();`, [tempDbName]);
    await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName};`);
    await adminPool.query(`CREATE DATABASE ${tempDbName};`);

    migPool = new Pool({
      host: config.db.host || 'localhost',
      port: config.db.port || 5432,
      user: config.db.user || 'postgres',
      password: config.db.password,
      database: tempDbName,
    });

    // Apply ONLY pre-008 production schema (001..007 + phase11, WITHOUT 008!)
    const migrationsDir = path.resolve(__dirname, '../src/db/migrations');
    const pre008Files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && !f.startsWith('008_'))
      .sort();

    // Create update_updated_at_column + admin_users (001) + all 002..007 + phase11
    await migPool.query(`
      CREATE EXTENSION IF NOT EXISTS "pgcrypto";
      CREATE OR REPLACE FUNCTION update_updated_at_column()
      RETURNS TRIGGER AS $$
      BEGIN
          NEW.updated_at = CURRENT_TIMESTAMP;
          RETURN NEW;
      END;
      $$ language 'plpgsql';
      CREATE TABLE IF NOT EXISTS admin_users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        email VARCHAR(150),
        full_name VARCHAR(150),
        role VARCHAR(50) NOT NULL DEFAULT 'admin',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        last_login TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    for (const file of pre008Files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await migPool.query(sql);
    }

    // Seed realistic pre-008 production salesperson + Connected whatsapp_sessions + encrypted creds & Signal keys
    const repInsert = await migPool.query(
      `INSERT INTO salespersons (name, phone_number, connection_status, is_active)
       VALUES ('Legacy Prod Rep', '+919876543210', 'Connected', true)
       RETURNING id, name, phone_number;`
    );
    const legacyRep = repInsert.rows[0];

    await migPool.query(
      `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo, sync_status, last_connected_at)
       VALUES ($1, 'Connected', 'baileys', false, 'Synchronization completed', CURRENT_TIMESTAMP);`,
      [legacyRep.id]
    );

    const legacyCreds = initAuthCreds();
    legacyCreds.me = { id: '919876543210:4@s.whatsapp.net', name: 'Legacy Prod Rep' };
    legacyCreds.accountSyncCounter = 7;
    legacyCreds.registered = true;

    const preKey1 = { public: Buffer.from('legacy-pub-key-01'), private: Buffer.from('legacy-priv-key-01') };
    const sigSession = { _sessions: { base1: { currentRatchet: { ephemeralKeyPair: { pubKey: Buffer.from('ratchet-pub') } } } } };
    const appSyncKey = { keyData: Buffer.from('legacy-app-state-sync-secret-32b'), timestamp: 1700000000 };

    const encCreds = sessionCrypto.encrypt(JSON.stringify(legacyCreds, BufferJSON.replacer));
    const encPreKey = sessionCrypto.encrypt(JSON.stringify(preKey1, BufferJSON.replacer));
    const encSession = sessionCrypto.encrypt(JSON.stringify(sigSession, BufferJSON.replacer));
    const encAppKey = sessionCrypto.encrypt(JSON.stringify(appSyncKey, BufferJSON.replacer));

    for (const [kName, buf] of [
      ['creds', encCreds],
      [sanitizeFilename('pre-key-1'), encPreKey],
      [sanitizeFilename('session-15551234567@s.whatsapp.net'), encSession],
      [sanitizeFilename('app-state-sync-key-AAAA'), encAppKey],
    ]) {
      await migPool.query(
        `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload) VALUES ($1, $2, $3);`,
        [legacyRep.id, kName, buf]
      );
    }

    // Apply Migration 008 inside transaction & measure DDL execution/lock duration
    const mig008Sql = fs.readFileSync(path.join(migrationsDir, '008_phase7b_durable_recovery.sql'), 'utf8');
    const t0 = Date.now();
    await migPool.query('BEGIN');
    await migPool.query(mig008Sql);
    await migPool.query('COMMIT');
    const mig008DurationMs = Date.now() - t0;

    // Re-apply Migration 008 a second time to prove idempotency
    let secondRunClean = false;
    try {
      await migPool.query('BEGIN');
      await migPool.query(mig008Sql);
      await migPool.query('COMMIT');
      secondRunClean = true;
    } catch (e) {
      await migPool.query('ROLLBACK').catch(() => {});
      console.error('Idempotency error:', e.message);
    }

    assert(
      `1. Migration 008 applies cleanly on legacy schema in ${mig008DurationMs}ms (<500ms) and is 100% idempotent`,
      mig008DurationMs < 500 && secondRunClean
    );

    const migratedAuthRows = await migPool.query(
      `SELECT key_name, account_epoch, revision, writer_id FROM whatsapp_auth_keys WHERE salesperson_id = $1 ORDER BY key_name;`,
      [legacyRep.id]
    );
    const migratedSessRow = await migPool.query(
      `SELECT status, account_epoch, paired_jid, owner_instance_id, owner_lease_expires_at FROM whatsapp_sessions WHERE salesperson_id = $1;`,
      [legacyRep.id]
    );

    assert(
      '2. Legacy whatsapp_auth_keys & whatsapp_sessions receive safe defaults (epoch=1, revision=1, null leases)',
      migratedAuthRows.rows.length === 4 &&
        migratedAuthRows.rows.every((r) => Number(r.account_epoch) === 1 && Number(r.revision) === 1 && r.writer_id === null) &&
        Number(migratedSessRow.rows[0]?.account_epoch) === 1 &&
        migratedSessRow.rows[0]?.paired_jid === null &&
        migratedSessRow.rows[0]?.owner_instance_id === null &&
        migratedSessRow.rows[0]?.owner_lease_expires_at === null
    );

    // Temporarily route `db.query` / `db.withTransaction` through `migPool` to verify actual app recovery on empty disk!
    const origDbQuery = db.query;
    const origWithTx = db.withTransaction;
    db.query = (text, params, client) => (client ? client.query(text, params) : migPool.query(text, params));
    db.withTransaction = async (cb) => {
      const cl = await migPool.connect();
      try {
        await cl.query('BEGIN');
        const result = await cb(cl, { poolAcquireDurationMs: 0 });
        await cl.query('COMMIT');
        return { result, meta: { isRealPostgres: true } };
      } catch (e) {
        await cl.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        cl.release();
      }
    };

    try {
      resetRegistryForTests();
      let spawnedWithoutQr = false;
      const provider = new BaileysWhatsAppProvider({
        storageRoot: tmpSessionRoot,
        fetchVersionFn: async () => [2, 3000, 1],
        useSharedVersionCache: false,
        makeSocketFn: () => {
          spawnedWithoutQr = true;
          const EventEmitter = require('events');
          const ev = new EventEmitter();
          return { ev, end: () => {} };
        },
      });

      const recovered = await provider.recoverSession(legacyRep);
      // Allow async paired_jid backfill query to settle
      await new Promise((r) => setTimeout(r, 40));

      const activeCtx = provider.activeSessions.get(legacyRep.id);
      const restoredPreKey = await activeCtx.authState.state.keys.get('pre-key', ['1']);
      const restoredAppKey = await activeCtx.authState.state.keys.get('app-state-sync-key', ['AAAA']);

      // Verify subsequent saveCreds advances revision cleanly from 1 -> >=2
      activeCtx.authState.state.creds.accountSyncCounter = 8;
      await activeCtx.authState.saveCreds();
      const postSaveMeta = await WhatsAppAuthModel.getEncryptedKeyWithMeta(legacyRep.id, 'creds');
      const backfilledSess = await WhatsAppSessionModel.findBySalespersonId(legacyRep.id);

      assert(
        '3. Legacy pre-008 encrypted session recovers on empty disk without QR, restores Signal keys, backfills paired_jid & advances revision',
        recovered === true &&
          spawnedWithoutQr === true &&
          activeCtx.qrCode === null &&
          activeCtx.authState.state.creds.me?.id === '919876543210:4@s.whatsapp.net' &&
          Buffer.isBuffer(restoredPreKey['1']?.private) &&
          restoredPreKey['1'].private.toString('utf8') === 'legacy-priv-key-01' &&
          Buffer.isBuffer(restoredAppKey['AAAA']?.keyData) &&
          backfilledSess?.paired_jid === '919876543210:4@s.whatsapp.net' &&
          Boolean(backfilledSess?.owner_instance_id) &&
          postSaveMeta.revision >= 2
      );

      await provider.shutdownAll();
      const afterShutdownSess = await WhatsAppSessionModel.findBySalespersonId(legacyRep.id);
      assert(
        '4. Graceful shutdownAll() releases whatsapp_sessions owner_instance_id lease immediately for zero-delay rolling restart',
        afterShutdownSess?.owner_instance_id === null && afterShutdownSess?.owner_lease_expires_at === null
      );
    } finally {
      db.query = origDbQuery;
      db.withTransaction = origWithTx;
      resetRegistryForTests();
    }
  } finally {
    fs.rmSync(tmpSessionRoot, { recursive: true, force: true });
    if (migPool) await migPool.end().catch(() => {});
    await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid();`, [tempDbName]).catch(() => {});
    await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName};`).catch(() => {});
    await adminPool.end().catch(() => {});
  }
}

async function runPhase8CorrectnessAudit() {
  console.log('\n======================================================================');
  console.log('  Phase 8 Migration Compatibility, Lease Fencing & Security Suite');
  console.log('======================================================================');

  const guard = assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });
  console.log(`[TestDBGuard] Verified isolated database: ${guard.host}:${guard.port}/${guard.database}`);

  const conn = await db.testConnection();
  if (!conn.connected) {
    console.error('[FATAL] PostgreSQL connection failed:', conn.error);
    process.exit(1);
  }

  await runLegacyMigrationAudit();

  console.log('\n--- Part 2: Durable Queue Correctness, Expired-Lease Fencing & Auth Epoch Boundary ---');
  const createdRepIds = [];
  const nowMs = Date.now();
  const recentTs = nowMs - 1800 * 1000;

  const seedRep = async (name) => {
    const rep = await SalespersonModel.create({
      name,
      phoneNumber: `+1666${String(Math.floor(1000000 + Math.random() * 8999999))}`,
    });
    const pairedJid = `1666${rep.id.slice(0, 6)}@s.whatsapp.net`;
    await WhatsAppSessionModel.upsertSession({
      salespersonId: rep.id,
      status: 'Connected',
      provider: 'baileys',
      isDemo: false,
      accountEpoch: 1,
      pairedJid,
    });
    createdRepIds.push(rep.id);
    return { ...rep, pairedJid };
  };

  try {
    // 5. Atomic Concurrent Capacity Enforcement (`pg_advisory_xact_lock`)
    // Clear any stray active jobs first in isolated test DB
    await db.query(`DELETE FROM history_sync_jobs WHERE status IN ('pending', 'processing', 'retry_wait');`);
    const repCap = await seedRep('P8 Atomic Cap Rep');
    const concurrentStages = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const compacted = MessageHandler._compactHistoryPayload(
          { salespersonId: repCap.id },
          { syncType: 3, messages: [makeTextMsg({ id: `CAP_CONC_${idx}`, tsMs: recentTs + idx * 1000 })] },
          { nowMs }
        );
        return HistorySyncJobModel.stageJob({
          salespersonId: repCap.id,
          accountEpoch: 1,
          pairedJid: repCap.pairedJid,
          compactedPayload: compacted,
          dedupKey: `conc_cap_${idx}`,
          limitsOverride: { maxJobs: 3, maxBytes: 10 * 1024 * 1024 },
        });
      })
    );
    const acceptedCount = concurrentStages.filter((r) => r.accepted).length;
    const rejectedCount = concurrentStages.filter((r) => !r.accepted && r.reason === 'durable_capacity_exceeded').length;
    const dbCapActive = await db.query(`SELECT COUNT(*)::int AS cnt FROM history_sync_jobs WHERE salesperson_id = $1 AND status = 'pending';`, [repCap.id]);
    assert(
      '5. Concurrent durable stageJob calls enforce maxJobs=3 atomically without race overshoot (3 accepted, 7 rejected)',
      acceptedCount === 3 && rejectedCount === 7 && Number(dbCapActive.rows[0].cnt) === 3
    );
    await db.query(`DELETE FROM history_sync_jobs WHERE salesperson_id = $1;`, [repCap.id]);

    // 6. Stale Worker Exceeding Its Lease Cannot Commit Obsolete Batches After Takeover
    const repFence = await seedRep('P8 Lease Fence Rep');
    const fenceMsgs = Array.from({ length: 150 }, (_, i) =>
      makeTextMsg({ id: `FENCE_MSG_${i}`, text: `Fence payload ${i}`, tsMs: recentTs + i * 100 })
    );
    const fenceCompacted = MessageHandler._compactHistoryPayload(
      { salespersonId: repFence.id },
      { syncType: 3, progress: 100, messages: fenceMsgs },
      { nowMs }
    );
    const stagedFence = await HistorySyncJobModel.stageJob({
      salespersonId: repFence.id,
      accountEpoch: 1,
      pairedJid: repFence.pairedJid,
      compactedPayload: fenceCompacted,
    });

    // Worker A claims with short 80ms lease, then stalls past expiration
    const claimA = await HistorySyncJobModel.claimNextJob('stale-worker-A', {
      leaseMs: 80,
      salespersonId: repFence.id,
    });
    await new Promise((r) => setTimeout(r, 120));

    // Worker B reclaims the expired job with a valid 30s lease!
    const claimB = await HistorySyncJobModel.claimNextJob('fresh-worker-B', {
      leaseMs: 30000,
      salespersonId: repFence.id,
    });

    // Stale Worker A wakes up and attempts to execute the multi-batch job using its expired ownership!
    let staleWorkerAFenced = false;
    try {
      await MessageHandler._executeCompactedHistorySync(
        { salespersonId: repFence.id, salespersonName: repFence.name, accountEpoch: 1, pairedJid: repFence.pairedJid },
        fenceCompacted,
        {
          jobId: stagedFence.job.id,
          workerOwner: 'stale-worker-A',
          onBeforeBatchTx: async (txClient) => {
            await HistorySyncJobModel.assertActiveLeaseFence(stagedFence.job.id, 'stale-worker-A', 1, txClient);
          },
          onFinalBatchCommit: async (txClient, totals) => {
            await HistorySyncJobModel.markCompleted(stagedFence.job.id, 'stale-worker-A', { committedCount: totals.messagesSaved }, txClient);
          },
        }
      );
    } catch (e) {
      staleWorkerAFenced = e.code === 'STALE_JOB_LEASE';
    }

    const countAfterStaleA = await db.query(`SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;`, [repFence.id]);

    // Now Worker B executes legitimately and completes cleanly!
    await MessageHandler._executeCompactedHistorySync(
      { salespersonId: repFence.id, salespersonName: repFence.name, accountEpoch: 1, pairedJid: repFence.pairedJid },
      fenceCompacted,
      {
        jobId: stagedFence.job.id,
        workerOwner: 'fresh-worker-B',
        onBeforeBatchTx: async (txClient) => {
          await HistorySyncJobModel.assertActiveLeaseFence(stagedFence.job.id, 'fresh-worker-B', 1, txClient);
        },
        onFinalBatchCommit: async (txClient, totals) => {
          await HistorySyncJobModel.markCompleted(stagedFence.job.id, 'fresh-worker-B', { committedCount: totals.messagesSaved }, txClient);
        },
      }
    );
    const countAfterFreshB = await db.query(`SELECT COUNT(*)::int AS cnt FROM messages WHERE salesperson_id = $1;`, [repFence.id]);
    const finalFenceJob = await db.query(`SELECT status, committed_count FROM history_sync_jobs WHERE id = $1;`, [stagedFence.job.id]);

    assert(
      '6. Expired-lease Worker A is fenced inside batch tx (0 obsolete commits); replacement Worker B commits all 150 msgs with 0 duplicates',
      Boolean(claimA) &&
        Boolean(claimB) &&
        staleWorkerAFenced === true &&
        Number(countAfterStaleA.rows[0].cnt) === 0 &&
        Number(countAfterFreshB.rows[0].cnt) === 150 &&
        finalFenceJob.rows[0]?.status === 'completed' &&
        Number(finalFenceJob.rows[0]?.committed_count) === 150
    );

    // 7. Post-Reset / Post-Clear Zombie Auth Epoch Write Fenced at PostgreSQL Transaction Boundary
    const repAuth = await seedRep('P8 Zombie Auth Fence Rep');
    await WhatsAppSessionModel.bumpAccountEpoch(repAuth.id, { clearPairedJid: true }); // epoch -> 2
    await WhatsAppSessionModel.bumpAccountEpoch(repAuth.id, { clearPairedJid: true }); // epoch -> 3
    await WhatsAppAuthModel.clearAllForSalesperson(repAuth.id); // whatsapp_auth_keys is NOW EMPTY (0 rows!)

    const zombieEnc = sessionCrypto.encrypt(JSON.stringify({ zombie: true }));
    let zombieCredsRejected = false;
    let zombieBatchRejected = false;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(repAuth.id, 'creds', zombieEnc, {
        accountEpoch: 1,
        revision: 999,
        writerId: 'zombie-epoch1-creds',
      });
    } catch (e) {
      zombieCredsRejected = e.code === 'STALE_AUTH_WRITE';
    }

    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(repAuth.id, {
        upserts: [
          { keyName: sanitizeFilename('pre-key-77'), encryptedPayload: zombieEnc },
          { keyName: sanitizeFilename('pre-key-78'), encryptedPayload: zombieEnc },
        ],
        deletes: [],
        accountEpoch: 2,
        revision: 999,
        writerId: 'zombie-epoch2-batch',
      });
    } catch (e) {
      zombieBatchRejected = e.code === 'STALE_AUTH_WRITE';
    }

    const strayAuthRows = await db.query(`SELECT COUNT(*)::int AS cnt FROM whatsapp_auth_keys WHERE salesperson_id = $1;`, [repAuth.id]);
    assert(
      '7. Zombie auth creds & Signal batches from prior account_epoch are rejected at PostgreSQL tx boundary even when whatsapp_auth_keys is empty',
      zombieCredsRejected === true && zombieBatchRejected === true && Number(strayAuthRows.rows[0].cnt) === 0
    );

    // 8. Rival Provider Instance Blocked by Active Session Lease
    const repRival = await seedRep('P8 Rival Lease Rep');
    await WhatsAppSessionModel.acquireSessionLease(repRival.id, 'rival-node-instance-99', 45000);
    const tmpRivalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-rival-'));
    try {
      const localProvider = new BaileysWhatsAppProvider({
        storageRoot: tmpRivalDir,
        fetchVersionFn: async () => [2, 3000, 1],
        useSharedVersionCache: false,
      });
      const initBlocked = await localProvider.initiateConnection(repRival, { forceReset: false });
      assert(
        '8. BaileysWhatsAppProvider refuses competing socket creation when another active worker holds whatsapp_sessions lease',
        initBlocked.success === false && initBlocked.errorCode === 'SESSION_LEASE_HELD'
      );

      // 8b. Explicit reset ALSO respects active worker ownership lease & fails closed without bumping epoch!
      const epochBeforeResetBlock = Number((await WhatsAppSessionModel.findBySalespersonId(repRival.id))?.account_epoch || 1);
      const resetBlocked = await localProvider.initiateConnection(repRival, { forceReset: true });
      const epochAfterResetBlock = Number((await WhatsAppSessionModel.findBySalespersonId(repRival.id))?.account_epoch || 1);
      assert(
        '10. Explicit reset (forceReset:true) refuses connection & skips epoch bump when rival worker holds lease',
        resetBlocked.success === false &&
          resetBlocked.errorCode === 'SESSION_LEASE_HELD' &&
          epochAfterResetBlock === epochBeforeResetBlock
      );
    } finally {
      await WhatsAppSessionModel.releaseSessionLease(repRival.id, 'rival-node-instance-99');
      fs.rmSync(tmpRivalDir, { recursive: true, force: true });
    }

    // 11. Lease DB Failure Must Fail Closed (no acquired:true fallback) + Lost Renewal Stops Obsolete Socket
    const repLeaseFail = await seedRep('P8 Lease FailClosed Rep');
    const origAcq = WhatsAppSessionModel.acquireSessionLease;
    const tmpFailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-fail-'));
    try {
      const EventEmitter = require('events');
      let endedCount = 0;
      const failProvider = new BaileysWhatsAppProvider({
        storageRoot: tmpFailDir,
        sessionLeaseMs: 450,
        fetchVersionFn: async () => [2, 3000, 1],
        useSharedVersionCache: false,
        makeSocketFn: () => ({ ev: new EventEmitter(), end: () => { endedCount++; } }),
      });

      WhatsAppSessionModel.acquireSessionLease = async () => {
        throw new Error('SIMULATED_LEASE_DB_FAILURE');
      };
      const dbErrConnect = await failProvider.initiateConnection(repLeaseFail, { forceReset: false });
      const recBlocked = await failProvider.recoverSession({
        id: repLeaseFail.id,
        name: repLeaseFail.name,
        phone_number: repLeaseFail.phone_number,
      });
      assert(
        '11. Lease DB failure fails closed on both initiateConnection (SESSION_LEASE_DB_ERROR) and recoverSession (false)',
        dbErrConnect.success === false &&
          dbErrConnect.errorCode === 'SESSION_LEASE_DB_ERROR' &&
          recBlocked === false &&
          !failProvider.activeSessions.has(repLeaseFail.id)
      );

      // Acquire normally then lose ownership on renewal -> obsolete socket stopped & removed from activeSessions!
      WhatsAppSessionModel.acquireSessionLease = origAcq;
      await failProvider.initiateConnection(repLeaseFail, { forceReset: false });
      await WhatsAppSessionModel.acquireSessionLease(repLeaseFail.id, 'external-takeover-worker', 45000);
      await db.query(
        `UPDATE whatsapp_sessions SET owner_instance_id = 'external-takeover-worker', owner_lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '45 seconds' WHERE salesperson_id = $1;`,
        [repLeaseFail.id]
      );
      await new Promise((r) => setTimeout(r, 350));
      assert(
        '12. Failed/rejected lease renewal evicts active session & disposes obsolete socket safely',
        endedCount >= 1 && !failProvider.activeSessions.has(repLeaseFail.id)
      );
      await failProvider.shutdownAll();
    } finally {
      WhatsAppSessionModel.acquireSessionLease = origAcq;
      fs.rmSync(tmpFailDir, { recursive: true, force: true });
    }

    // 9. Health Endpoints Bypass General Rate Limiter (/api/health/live & /api/health/ready)
    const prevEnv = config.env;
    config.env = 'production';
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const getHeaders = (reqPath) =>
        new Promise((resolve, reject) => {
          http
            .get({ hostname: '127.0.0.1', port: server.address().port, path: reqPath }, (res) => {
              res.resume();
              res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
            })
            .on('error', reject);
        });
      const liveRes = await getHeaders('/api/health/live');
      const readyRes = await getHeaders('/api/health/ready');
      assert(
        '9. /api/health/live and /api/health/ready return 200 and bypass IP rate limiter in production mode',
        liveRes.status === 200 &&
          readyRes.status === 200 &&
          liveRes.headers['ratelimit-limit'] === undefined &&
          readyRes.headers['ratelimit-limit'] === undefined
      );
    } finally {
      config.env = prevEnv;
      server.close();
    }
  } finally {
    await durableSyncCoordinator.shutdown({ graceMs: 1000 }).catch(() => {});
    for (const repId of createdRepIds) {
      await db.query('DELETE FROM history_sync_jobs WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM media_download_jobs WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM conversations WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1;', [repId]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1;', [repId]).catch(() => {});
    }
    await db.pool.end().catch(() => {});
  }

  console.log('\n======================================================================');
  console.log(`  Phase 8 Correctness & Migration Results: ${passed} Passed, ${failed} Failed`);
  console.log('======================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

runPhase8CorrectnessAudit().catch((err) => {
  console.error('[PHASE 8 SUITE FATAL]:', err);
  process.exit(1);
});
