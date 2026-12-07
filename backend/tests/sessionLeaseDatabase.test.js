/**
 * Phase 11I.1 — real PostgreSQL lease and recovery-eligibility verification.
 * Isolated database only: whatsapp_monitor_phase10f_test (guarded). No production access.
 *
 * Verifies with real SQL:
 * 1. Expired lease is acquired.
 * 2. Unexpired lease held by another owner is rejected and left unchanged.
 * 3. Concurrent acquisition allows exactly one owner.
 * 4. Previous owner cannot renew after takeover, and its release does not clear the new owner.
 * 5. Recovery eligibility (LEFT JOIN query): inactive, deleted and disconnected accounts are excluded or
 *    flagged; five eligible accounts are attempted independently through the real query.
 * 6. Stored Connected without a live socket is reported Recovering/Disconnected, and the stored row is not changed.
 *
 * Run: DB_NAME=whatsapp_monitor_phase10f_test NODE_ENV=test node tests/sessionLeaseDatabase.test.js
 */

const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const db = require('../src/config/db');
const Migrator = require('../src/db/migrator');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const { INSTANCE_ID } = require('../src/services/whatsapp/instanceIdentity');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');

let passed = 0;
let failed = 0;
function assert(name, condition) {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}`);
    failed++;
  }
}

MessageHandler.startLiveSpoolReplay = () => {};

async function createAccount({ status = 'Connected', isActive = true, deleted = false, owner = null, leaseSql = 'NULL' } = {}) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status, deleted_at)
     VALUES ($1, 'lease-test', $2, $3, 'Connected', ${deleted ? 'CURRENT_TIMESTAMP' : 'NULL'})`,
    [id, `+9188${Math.floor(10000000 + Math.random() * 89999999)}`, isActive]
  );
  await db.query(
    `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo, owner_instance_id, owner_lease_expires_at, last_connected_at)
     VALUES ($1, $2, 'baileys', false, $3, ${leaseSql}, CURRENT_TIMESTAMP)`,
    [id, status, owner]
  );
  return id;
}

async function row(id) {
  return (await db.query('SELECT owner_instance_id, status FROM whatsapp_sessions WHERE salesperson_id = $1', [id])).rows[0];
}

async function run() {
  await db.testConnection();
  await Migrator.runMigrations();
  const created = [];
  const originalRecoverOnStartup = durableSyncCoordinator.recoverOnStartup;
  durableSyncCoordinator.recoverOnStartup = async () => {};

  try {
    // ---- 1. Expired lease is acquired -------------------------------------------------------
    const expired = await createAccount({ owner: 'old-worker', leaseSql: "CURRENT_TIMESTAMP - INTERVAL '1 minute'" });
    created.push(expired);
    const taken = await WhatsAppSessionModel.acquireSessionLease(expired, 'new-worker', 45000);
    assert('L1 expired lease is acquired by a new owner', taken.acquired === true && (await row(expired)).owner_instance_id === 'new-worker');

    // ---- 2. Unexpired foreign lease rejected ------------------------------------------------
    const held = await createAccount({ owner: 'other-worker', leaseSql: "CURRENT_TIMESTAMP + INTERVAL '1 minute'" });
    created.push(held);
    const rejected = await WhatsAppSessionModel.acquireSessionLease(held, 'me-worker', 45000);
    assert('L2 unexpired lease held by another owner is rejected', rejected.acquired === false && (await row(held)).owner_instance_id === 'other-worker');

    // ---- 3. Concurrent acquisition: exactly one owner ---------------------------------------
    const race = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(race);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => WhatsAppSessionModel.acquireSessionLease(race, `racer-${i}`, 45000))
    );
    const winners = results.filter((r) => r.acquired);
    const stored = (await row(race)).owner_instance_id;
    assert('L3 eight concurrent acquisitions yield exactly one owner', winners.length === 1 && winners[0].ownerInstanceId === stored);

    // ---- 4. Previous owner fenced after takeover --------------------------------------------
    const fence = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(fence);
    await WhatsAppSessionModel.acquireSessionLease(fence, 'worker-A', 45000);
    // Simulate A's lease lapsing, then B takes over
    await db.query("UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1", [fence]);
    const bTakes = await WhatsAppSessionModel.acquireSessionLease(fence, 'worker-B', 45000);
    const aRenew = await WhatsAppSessionModel.acquireSessionLease(fence, 'worker-A', 45000);
    await WhatsAppSessionModel.releaseSessionLease(fence, 'worker-A');
    const afterFence = await row(fence);
    assert('L4 new owner takes over an expired lease', bTakes.acquired === true);
    assert('L4 previous owner cannot renew after takeover', aRenew.acquired === false);
    assert('L4 previous owner release does not clear the new owner', afterFence.owner_instance_id === 'worker-B');

    // ---- 5. Recovery eligibility through the real LEFT JOIN query ---------------------------
    const eligible = [];
    for (let i = 0; i < 5; i++) eligible.push(await createAccount({ owner: null, leaseSql: 'NULL' }));
    const inactive = await createAccount({ isActive: false });
    const deleted = await createAccount({ deleted: true });
    const disconnected = await createAccount({ status: 'Disconnected' });
    created.push(...eligible, inactive, deleted, disconnected);

    const ours = new Set([...eligible, inactive, deleted, disconnected]);
    const rows = (await WhatsAppSessionModel.findActiveSessions()).filter((r) => ours.has(r.salesperson_id));
    const predicate = (r) => r.salesperson_found && r.salesperson_is_active && r.salesperson_not_deleted;
    assert('E1 query returns only Connected rows (disconnected excluded at SQL level)', !rows.some((r) => r.salesperson_id === disconnected));
    assert('E2 inactive and deleted Connected rows are returned but flagged ineligible', rows.filter((r) => !predicate(r)).length === 2);
    assert('E3 exactly five accounts satisfy the eligibility predicate', rows.filter(predicate).length === 5);

    const provider = new BaileysWhatsAppProvider({ storageRoot: path.join(os.tmpdir(), 'wm-phase11i1-db') });
    const attempted = [];
    provider._recoverSessionDetailed = async (sp) => {
      attempted.push(sp.id);
      const lease = await provider._acquireVerifiedSessionLease(sp.id);
      return lease.ok ? { outcome: 'connected' } : { outcome: 'skipped', reason: 'lease_blocked' };
    };
    const summary = await provider.recoverAllSessions();
    // Summary counts are global to the isolated DB (leftover rows from earlier runs), so assert per-account attempts only.
    assert('E4 five eligible accounts are attempted independently against real leases', eligible.every((id) => attempted.includes(id)) && summary.attempted >= 5);
    assert('E4 inactive and deleted accounts are never attempted', !attempted.includes(inactive) && !attempted.includes(deleted));

    // ---- 6. Stored Connected is not live monitoring -----------------------------------------
    const statusAccount = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(statusAccount);
    provider._recoveryPassDone = false;
    const recovering = await provider.getConnectionStatus(statusAccount);
    assert('S1 stored Connected with recovery pending reports Recovering', recovering.status === 'Recovering' && recovering.transportConnected === false);
    provider._recoveryPassDone = true;
    const disc = await provider.getConnectionStatus(statusAccount);
    assert('S2 stored Connected with no pending recovery reports Disconnected', disc.status === 'Disconnected' && disc.derived === true);
    assert('S3 stored row keeps Connected (eligibility preserved, no DB write)', (await row(statusAccount)).status === 'Connected');

    // ---- 7. Write fencing after takeover (real SQL) ------------------------------------------
    const wf = await createAccount({ owner: 'worker-A', leaseSql: "CURRENT_TIMESTAMP - INTERVAL '1 second'" });
    created.push(wf);
    const bTake = await WhatsAppSessionModel.acquireSessionLease(wf, 'worker-B', 45000);
    const staleUpsert = await WhatsAppSessionModel.upsertSession({
      salespersonId: wf, status: 'Disconnected', provider: 'baileys', isDemo: false, fenceOwnerInstanceId: 'worker-A',
    });
    const staleUpdate = await WhatsAppSessionModel.updateStatus(wf, 'Disconnected', null, 'worker-A');
    assert('W1 new owner acquires after expiry', bTake.acquired === true);
    assert('W2 stale owner upsertSession fenced out (no row returned)', staleUpsert === null);
    assert('W3 stale owner updateStatus fenced out (no row returned)', staleUpdate === null);
    assert('W4 stale owner writes leave stored status unchanged', (await row(wf)).status === 'Connected');
    const ownerUpdate = await WhatsAppSessionModel.updateStatus(wf, 'Disconnected', null, 'worker-B');
    assert('W5 current owner writes succeed', ownerUpdate !== null && (await row(wf)).status === 'Disconnected');
    await WhatsAppSessionModel.updateStatus(wf, 'Connecting', null, 'worker-B');
    await WhatsAppSessionModel.updateStatus(wf, 'Connected', null, 'worker-B');
    assert('W6 owner walks Disconnected -> Connecting -> Connected (reconnect path)', (await row(wf)).status === 'Connected');

    // Epoch fence: a reset bumps the epoch; a write carrying the old epoch is rejected even by the lease owner
    await WhatsAppSessionModel.bumpAccountEpoch(wf, { clearPairedJid: true });
    const oldEpochWrite = await WhatsAppSessionModel.upsertSession({
      salespersonId: wf, status: 'Disconnected', provider: 'baileys', isDemo: false, accountEpoch: 1, fenceOwnerInstanceId: 'worker-B',
    });
    const storedAfterOld = (await row(wf)).status;
    const newEpochWrite = await WhatsAppSessionModel.upsertSession({
      salespersonId: wf, status: 'Disconnected', provider: 'baileys', isDemo: false, accountEpoch: 2, fenceOwnerInstanceId: 'worker-B',
    });
    assert('W7 write with pre-reset epoch rejected after reset', oldEpochWrite === null && storedAfterOld === 'Connected');
    assert('W8 write with current epoch accepted', newEpochWrite !== null && (await row(wf)).status === 'Disconnected');

    // ---- 8. Ownership fencing: lifecycle disconnect, default fence, sync status, lapsed owner -
    const ob = await createAccount({ owner: 'worker-A', leaseSql: "CURRENT_TIMESTAMP - INTERVAL '1 second'" });
    created.push(ob);
    await WhatsAppSessionModel.acquireSessionLease(ob, 'worker-B', 45000);
    const staleDisc = await WhatsAppSessionModel.markDisconnected(ob, { fenceOwnerInstanceId: 'worker-A' });
    assert('M1 stale lifecycle markDisconnected cannot clear another worker lease', staleDisc === null && (await row(ob)).owner_instance_id === 'worker-B');
    const defaultFenced = await WhatsAppSessionModel.updateStatus(ob, 'Disconnected');
    assert('M2 omitted fence defaults to this worker (cannot bypass)', defaultFenced === null);
    assert('M3 stale updateSyncStatus fenced by another worker live lease', (await WhatsAppSessionModel.updateSyncStatus(ob, 'x', null, 'worker-A')) === null);
    assert('M4 owner updateSyncStatus succeeds', (await WhatsAppSessionModel.updateSyncStatus(ob, 'y', null, 'worker-B')) !== null);
    const adminDisc = await WhatsAppSessionModel.markDisconnected(ob);
    assert('M5 admin disconnect of a foreign-owned account revokes the lease (owner must evict)', adminDisc !== null && (await row(ob)).status === 'Disconnected' && (await row(ob)).owner_instance_id === 'admin_revoked');

    const lapsed = await createAccount({ owner: 'worker-A', leaseSql: "CURRENT_TIMESTAMP + INTERVAL '1 minute'" });
    created.push(lapsed);
    await db.query("UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1", [lapsed]);
    assert('L1 owner whose lease lapsed (no takeover) cannot write session status', (await WhatsAppSessionModel.updateStatus(lapsed, 'Disconnected', null, 'worker-A')) === null && (await row(lapsed)).status === 'Connected');

    // ---- 9. Auth writes after takeover (same epoch, higher revision) -------------------------
    const au = await createAccount({ owner: 'worker-A', leaseSql: "CURRENT_TIMESTAMP - INTERVAL '1 second'" });
    created.push(au);
    await WhatsAppSessionModel.acquireSessionLease(au, 'worker-B', 45000);
    await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(au, 'creds', Buffer.from('b-rev6'), { accountEpoch: 1, revision: 6, writerId: 'worker-B' });
    let staleCode = null;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(au, 'creds', Buffer.from('a-rev9'), { accountEpoch: 1, revision: 9, writerId: 'worker-A' });
    } catch (e) { staleCode = e.code; }
    const credRow = (await db.query("SELECT encrypted_payload, revision FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = 'creds'", [au])).rows[0];
    assert('A1 same-epoch stale writer with higher revision rejected after takeover', staleCode === 'STALE_AUTH_WRITE');
    assert('A2 stored credentials keep the new owner revision', Number(credRow.revision) === 6 && credRow.encrypted_payload.toString() === 'b-rev6');

    let batchCode = null;
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(au, { upserts: [{ keyName: 'k1', encryptedPayload: Buffer.from('a') }, { keyName: 'k2', encryptedPayload: Buffer.from('a') }], accountEpoch: 1, revision: 9, writerId: 'worker-A' });
    } catch (e) { batchCode = e.code; }
    let legacyBatchCode = null;
    try {
      await WhatsAppAuthModel.applyKeyMutationsBatch(au, { upserts: [{ keyName: 'k1', encryptedPayload: Buffer.from('a') }, { keyName: 'k2', encryptedPayload: Buffer.from('a') }], writerId: 'worker-A' });
    } catch (e) { legacyBatchCode = e.code; }
    assert('A3 stale strict batch rejected after takeover', batchCode === 'STALE_AUTH_WRITE');
    assert('A4 stale legacy (non-revisioned) batch rejected after takeover', legacyBatchCode === 'STALE_AUTH_WRITE');

    let defaultWriterCode = null;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(au, 'creds', Buffer.from('x'), { accountEpoch: 1, revision: 10 });
    } catch (e) { defaultWriterCode = e.code; }
    assert('A5 omitted writer defaults to this process and cannot bypass the owner fence', defaultWriterCode === 'STALE_AUTH_WRITE');

    // Positive path: the coordinator's writer id is the lease owner id, so the owner's own writes persist.
    const own = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(own);
    await WhatsAppSessionModel.acquireSessionLease(own, INSTANCE_ID, 45000);
    const ownWrite = await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(own, 'creds', Buffer.from('own'), { accountEpoch: 1, revision: 1 });
    assert('A6 lease owner persists credentials with default writer id (writer = owner)', ownWrite && ownWrite.persisted === true);

    // ---- 10. Admin disconnect during deployment overlap; eviction trigger; no stale Connected --
    const rv = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(rv);
    await WhatsAppSessionModel.acquireSessionLease(rv, 'worker-OLD', 45000);
    const revoked = await WhatsAppSessionModel.markDisconnected(rv, { localOwnerInstanceId: 'worker-NEW' });
    assert('O1 admin disconnect from a non-owner revokes the old owner lease', revoked !== null && (await row(rv)).owner_instance_id === 'admin_revoked' && (await row(rv)).status === 'Disconnected');
    assert('O2 old owner renewal is refused, which triggers its socket eviction', (await WhatsAppSessionModel.acquireSessionLease(rv, 'worker-OLD', 45000)).acquired === false);
    assert('O3 stale Connected write cannot restore status after admin disconnect', (await WhatsAppSessionModel.updateStatus(rv, 'Connected', null, 'worker-OLD')) === null && (await row(rv)).status === 'Disconnected');
    assert('O3 stale upsert cannot restore Connected after admin disconnect', (await WhatsAppSessionModel.upsertSession({ salespersonId: rv, status: 'Connected', provider: 'baileys', isDemo: false, fenceOwnerInstanceId: 'worker-OLD' })) === null);
    let oldAuthCode = null;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(rv, 'creds', Buffer.from('old'), { accountEpoch: 1, revision: 3, writerId: 'worker-OLD' });
    } catch (e) { oldAuthCode = e.code; }
    assert('O4 old owner auth write after revocation is refused as stale', oldAuthCode === 'STALE_AUTH_WRITE');

    const selfDis = await createAccount({ owner: null, leaseSql: 'NULL' });
    created.push(selfDis);
    await WhatsAppSessionModel.acquireSessionLease(selfDis, INSTANCE_ID, 45000);
    await WhatsAppSessionModel.markDisconnected(selfDis, { localOwnerInstanceId: INSTANCE_ID });
    assert('O5 owner-initiated disconnect releases its own lease (no revocation marker)', (await row(selfDis)).owner_instance_id === null);

    // ---- 11. Auth writes need valid ownership; deferral, safe persistence after renewal, independence ----
    const ex = await createAccount({ owner: INSTANCE_ID, leaseSql: "CURRENT_TIMESTAMP - INTERVAL '1 second'" });
    created.push(ex);
    let exCode = null;
    try {
      await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(ex, 'creds', Buffer.from('e1'), { accountEpoch: 1, revision: 1, writerId: INSTANCE_ID });
    } catch (e) { exCode = e.code; }
    const exRows = (await db.query("SELECT 1 FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = 'creds'", [ex])).rows.length;
    assert('D1 auth write during expired lease is deferred (not persisted, not stale)', exCode === 'AUTH_OWNERSHIP_UNVERIFIED' && exRows === 0);

    const ind = await createAccount({ owner: INSTANCE_ID, leaseSql: "CURRENT_TIMESTAMP + INTERVAL '1 minute'" });
    created.push(ind);
    const indWrite = await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(ind, 'creds', Buffer.from('ind'), { accountEpoch: 1, revision: 1, writerId: INSTANCE_ID });
    assert('D2 independent second account persists while the first is deferred', indWrite.persisted === true);

    const renewedOwn = await WhatsAppSessionModel.acquireSessionLease(ex, INSTANCE_ID, 45000);
    assert('D3 same worker renews its own lapsed lease', renewedOwn.acquired === true);
    const replayed = await WhatsAppAuthModel.upsertEncryptedKeyWithRevision(ex, 'creds', Buffer.from('e1'), { accountEpoch: 1, revision: 1, writerId: INSTANCE_ID });
    assert('D4 safe persistence after valid renewal', replayed.persisted === true);
  } catch (err) {
    console.error('Unexpected error:', err);
    failed++;
  } finally {
    durableSyncCoordinator.recoverOnStartup = originalRecoverOnStartup;
    for (const id of created) await db.query('DELETE FROM salespersons WHERE id = $1', [id]).catch(() => {});
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    await db.pool?.end?.().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
