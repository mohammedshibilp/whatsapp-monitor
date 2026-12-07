/**
 * Phase 14 checkpoint 2: message write fencing (migration 012) on the approved isolated DB ONLY.
 *
 * Covers the shared decision rule (pure), the one-round-trip function, the legacy transactional path (same
 * scenarios, same outcomes), a transfer-during-writes invariant, and spool replay classification.
 * Creates and removes only its own synthetic salespersons.
 */
const crypto = require('crypto');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const MessageModel = require('../src/models/messageModel');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { INSTANCE_ID } = require('../src/services/whatsapp/instanceIdentity');
const {
  evaluateMessageWriter, fenceError, isPermanentFenceCode, STALE_MESSAGE_WRITE, MESSAGE_OWNERSHIP_UNVERIFIED, REASON,
} = require('../src/services/whatsapp/messageWriterFence');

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

const OTHER = 'p14-fence-other-worker';
const JID = '15550160001@s.whatsapp.net';
const PHONE = '+15550160001';
const created = [];
let seq = 0;

async function newRep(label) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, $2, $3, true, 'Connected')`,
    [id, `p14-fence ${label}`, `+1777${String(Math.floor(1000000 + Math.random() * 8999999))}`]
  );
  created.push(id);
  return id;
}

/** Session owned by this worker with a live lease (the production writer identity). */
async function leasedRep(label, { epoch = 1, paired = null } = {}) {
  const sp = await newRep(label);
  await WhatsAppSessionModel.acquireSessionLease(sp, INSTANCE_ID, 60000);
  await db.query(`UPDATE whatsapp_sessions SET account_epoch = $2, paired_jid = $3 WHERE salesperson_id = $1`, [sp, epoch, paired]);
  return sp;
}

function fnInput(sp, over = {}) {
  seq++;
  return {
    salespersonId: sp,
    remoteJid: JID,
    lidJid: null,
    phone: PHONE,
    displayName: 'Fence Contact',
    displayNameSource: 'profile',
    lockKeys: [`phone:${PHONE}`, `jid:${JID}`],
    accountEpoch: 1,
    ownerInstanceId: INSTANCE_ID,
    pairedJid: null,
    messageId: `P14FENCE_${seq}_${crypto.randomBytes(4).toString('hex')}`,
    direction: 'incoming',
    messageType: 'text',
    messageText: 'hello',
    participantJid: null,
    participantName: null,
    messageTimestamp: new Date(Date.now() - 1000),
    preview: 'hello',
    ...over,
  };
}

async function messageExists(sp, msgId) {
  const r = await db.query('SELECT COUNT(*)::int AS n FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [sp, msgId]);
  return r.rows[0].n > 0;
}
async function countRows(sp, table) {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE salesperson_id = $1`, [sp]);
  return r.rows[0].n;
}

/** Legacy transactional path: same scenarios, forced off the one-round-trip function. */
async function legacyWrite(sp, { epoch = 1, paired = null, msgId }) {
  const ctx = {
    salespersonId: sp, salespersonName: 'fence', salespersonPhone: '', socket: null,
    accountEpoch: epoch, pairedJid: paired, historySyncMode: 'recent',
    getPairedJid: () => paired,
  };
  const normalized = {
    remoteJid: JID, customerPhone: PHONE, isFromMe: false, messageId: msgId, messageType: 'text', text: 'hi',
    timestamp: new Date(Date.now() - 1000), isGroup: false, isLid: false, participantJid: null, participantName: null,
    direction: 'incoming', preview: 'hi',
  };
  const prevAvailable = MessageHandler._directFunctionAvailable;
  MessageHandler._directFunctionAvailable = false;
  try {
    // The writer identity is this worker (INSTANCE_ID), the same one the lease is taken with
    return await MessageHandler.persistMessage(ctx, normalized, null, { isLive: true });
  } finally {
    MessageHandler._directFunctionAvailable = prevAvailable;
  }
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 checkpoint 2: message write fencing');
  console.log('======================================================================\n');
  assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

  try {
    // ---- A. Pure decision rule ----
    console.log('--- A. Shared decision rule (pure) ---');
    const ok = { account_epoch: 2, paired_jid: 'P@s.whatsapp.net', owner_instance_id: 'me', owner_live: true };
    const w = { accountEpoch: 2, pairedJid: 'P@s.whatsapp.net', ownerInstanceId: 'me' };
    assert('A1. No session row: nothing to fence (allowed)', evaluateMessageWriter(null, w) === null);
    assert('A2. Current epoch, paired JID and live own lease: allowed', evaluateMessageWriter(ok, w) === null);
    assert('A3. Older writer epoch: stale (permanent)',
      evaluateMessageWriter(ok, { ...w, accountEpoch: 1 })?.reason === REASON.STALE_EPOCH && evaluateMessageWriter(ok, { ...w, accountEpoch: 1 }).status === 'stale');
    assert('A4. Writer epoch ahead of durable: uncertain (retry)',
      evaluateMessageWriter(ok, { ...w, accountEpoch: 3 })?.status === 'uncertain');
    assert('A5. Missing writer epoch: uncertain', evaluateMessageWriter(ok, { ...w, accountEpoch: null })?.status === 'uncertain');
    assert('A6. Paired JID mismatch: stale (permanent)',
      evaluateMessageWriter(ok, { ...w, pairedJid: 'Q@s.whatsapp.net' })?.reason === REASON.PAIRED_JID_MISMATCH);
    assert('A7. Paired JID unknown while paired: uncertain (retry)',
      evaluateMessageWriter(ok, { ...w, pairedJid: null })?.reason === REASON.PAIRED_JID_UNKNOWN);
    assert('A8. Foreign live owner (incl. admin_revoked): stale',
      evaluateMessageWriter({ ...ok, owner_instance_id: 'admin_revoked' }, w)?.reason === REASON.LEASE_HELD_ELSEWHERE);
    assert('A9. Own lease lapsed: uncertain (retry)',
      evaluateMessageWriter({ ...ok, owner_live: false }, w)?.reason === REASON.LEASE_NOT_HELD);
    assert('A10. No owner: uncertain (retry)',
      evaluateMessageWriter({ ...ok, owner_instance_id: null, owner_live: false }, w)?.status === 'uncertain');
    assert('A11. Error codes: stale -> STALE_MESSAGE_WRITE, uncertain -> MESSAGE_OWNERSHIP_UNVERIFIED',
      fenceError({ status: 'stale', reason: 'x' }).code === STALE_MESSAGE_WRITE &&
      fenceError({ status: 'uncertain', reason: 'x' }).code === MESSAGE_OWNERSHIP_UNVERIFIED &&
      isPermanentFenceCode(STALE_MESSAGE_WRITE) && !isPermanentFenceCode(MESSAGE_OWNERSHIP_UNVERIFIED));

    // ---- B. Function path: ownership, epoch, pairing, revocation, expiry ----
    console.log('\n--- B. One-round-trip function ---');
    const sp1 = await leasedRep('owner');
    const r1 = await MessageModel.persistDirectViaFunction(fnInput(sp1));
    assert('B1. Current owner writes (ok)', r1.status === 'ok' && r1.message?.whatsapp_message_id);
    const replay = await MessageModel.persistDirectViaFunction(fnInput(sp1, { messageId: r1.message.whatsapp_message_id }));
    assert('B2. Replay by the current owner is idempotent (duplicate)', replay.status === 'duplicate' && (await countRows(sp1, 'messages')) === 1);

    // Expired lease: ownership uncertain, nothing written, recoverable after renewal
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [sp1]);
    const expMsg = `P14EXP_${crypto.randomBytes(4).toString('hex')}`;
    const rExp = await MessageModel.persistDirectViaFunction(fnInput(sp1, { messageId: expMsg }));
    assert('B3. Expired lease: uncertain, nothing written', rExp.status === 'uncertain' && rExp.reason === REASON.LEASE_NOT_HELD && !(await messageExists(sp1, expMsg)));
    await WhatsAppSessionModel.acquireSessionLease(sp1, INSTANCE_ID, 60000);
    const rRenew = await MessageModel.persistDirectViaFunction(fnInput(sp1, { messageId: expMsg }));
    assert('B4. After renewal the same message is written exactly once', rRenew.status === 'ok' && (await messageExists(sp1, expMsg)));

    // Ownership transfer: lease expires, another worker takes it
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [sp1]);
    const taken = await WhatsAppSessionModel.acquireSessionLease(sp1, OTHER, 60000);
    const xferMsg = `P14XFER_${crypto.randomBytes(4).toString('hex')}`;
    const rStale = await MessageModel.persistDirectViaFunction(fnInput(sp1, { messageId: xferMsg }));
    assert('B5. Transfer completed: old owner is stale (lease_held_elsewhere), nothing written',
      taken.acquired && rStale.status === 'stale' && rStale.reason === REASON.LEASE_HELD_ELSEWHERE && !(await messageExists(sp1, xferMsg)));

    // Revoked owner: admin disconnect marks the lease admin_revoked
    const sp2 = await leasedRep('revoked');
    await WhatsAppSessionModel.markDisconnected(sp2, { localOwnerInstanceId: 'p14-admin-local' });
    const rRev = await MessageModel.persistDirectViaFunction(fnInput(sp2));
    assert('B6. Revoked owner (admin_revoked): stale, nothing written',
      rRev.status === 'stale' && rRev.reason === REASON.LEASE_HELD_ELSEWHERE && (await countRows(sp2, 'messages')) === 0);

    // Epoch change: durable epoch advances past the writer
    const sp3 = await leasedRep('epoch', { epoch: 2 });
    const rOld = await MessageModel.persistDirectViaFunction(fnInput(sp3, { accountEpoch: 1 }));
    assert('B7. Older epoch after reset: stale (stale_epoch), nothing written',
      rOld.status === 'stale' && rOld.reason === REASON.STALE_EPOCH && rOld.activeEpoch === 2 && (await countRows(sp3, 'messages')) === 0);
    const rNew = await MessageModel.persistDirectViaFunction(fnInput(sp3, { accountEpoch: 2 }));
    assert('B8. Current epoch writes (ok)', rNew.status === 'ok');
    const rAhead = await MessageModel.persistDirectViaFunction(fnInput(sp3, { accountEpoch: 3 }));
    assert('B9. Writer epoch ahead of durable: uncertain, nothing written', rAhead.status === 'uncertain' && (await countRows(sp3, 'messages')) === 1);

    // Paired JID: the account was re-paired to a different WhatsApp identity
    const sp4 = await leasedRep('paired', { paired: '111@s.whatsapp.net' });
    const rPairMis = await MessageModel.persistDirectViaFunction(fnInput(sp4, { pairedJid: '222@s.whatsapp.net' }));
    assert('B10. Paired JID mismatch: stale, nothing written', rPairMis.status === 'stale' && rPairMis.reason === REASON.PAIRED_JID_MISMATCH && (await countRows(sp4, 'messages')) === 0);
    const rPairUnk = await MessageModel.persistDirectViaFunction(fnInput(sp4, { pairedJid: null }));
    assert('B11. Paired JID unknown: uncertain (retry), nothing written', rPairUnk.status === 'uncertain' && (await countRows(sp4, 'messages')) === 0);
    const rPairOk = await MessageModel.persistDirectViaFunction(fnInput(sp4, { pairedJid: '111@s.whatsapp.net' }));
    assert('B12. Matching paired JID writes (ok)', rPairOk.status === 'ok');

    // Concurrent writes during a transfer: every outcome must match the stored state
    let invariantOk = true;
    let anyStale = false;
    for (let i = 0; i < 15; i++) {
      const spc = await leasedRep(`race${i}`);
      const writes = Array.from({ length: 4 }, () => fnInput(spc));
      const results = await Promise.all([
        ...writes.map((input) => MessageModel.persistDirectViaFunction(input)),
        db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [spc])
          .then(() => WhatsAppSessionModel.acquireSessionLease(spc, OTHER, 60000)),
      ]);
      for (let k = 0; k < writes.length; k++) {
        const res = results[k];
        const stored = await messageExists(spc, writes[k].messageId);
        if (res.status === 'ok' || res.status === 'duplicate') { if (!stored) invariantOk = false; }
        else if (res.status === 'stale' || res.status === 'uncertain') { if (stored) invariantOk = false; if (res.status === 'stale') anyStale = true; }
        else invariantOk = false;
      }
    }
    assert('B13. Concurrent writes vs transfer: every outcome matches stored state (15 rounds, 60 writes)', invariantOk);
    console.log(`  [INFO] concurrent rounds observed at least one stale (lease_held_elsewhere) outcome: ${anyStale}`);

    // ---- C. Legacy transactional path: same outcomes ----
    console.log('\n--- C. Legacy transactional path ---');
    const lp1 = await leasedRep('legacy-ok');
    const lOk = await legacyWrite(lp1, { msgId: 'P14L_OK_1' });
    assert('C1. Legacy path: current owner writes', Boolean(lOk?.message) && (await messageExists(lp1, 'P14L_OK_1')));
    const lRep = await legacyWrite(lp1, { msgId: 'P14L_OK_1' });
    assert('C2. Legacy path: replay by the current owner is idempotent', (await countRows(lp1, 'messages')) === 1 && lRep?.message === null);

    const lp2 = await leasedRep('legacy-epoch', { epoch: 2 });
    let lCode = null;
    try { await legacyWrite(lp2, { epoch: 1, msgId: 'P14L_EP' }); } catch (e) { lCode = e; }
    assert('C3. Legacy path: stale epoch throws STALE_MESSAGE_WRITE, nothing written',
      lCode?.code === STALE_MESSAGE_WRITE && lCode?.fenceReason === REASON.STALE_EPOCH && (await countRows(lp2, 'customers')) === 0 && (await countRows(lp2, 'messages')) === 0);

    const lp3 = await leasedRep('legacy-revoked');
    await WhatsAppSessionModel.markDisconnected(lp3, { localOwnerInstanceId: 'p14-admin-local' });
    let lRevErr = null;
    try { await legacyWrite(lp3, { msgId: 'P14L_REV' }); } catch (e) { lRevErr = e; }
    assert('C4. Legacy path: revoked owner throws STALE_MESSAGE_WRITE, nothing written',
      lRevErr?.code === STALE_MESSAGE_WRITE && (await countRows(lp3, 'customers')) === 0);

    const lp4 = await leasedRep('legacy-expired');
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [lp4]);
    let lExpErr = null;
    try { await legacyWrite(lp4, { msgId: 'P14L_EXP' }); } catch (e) { lExpErr = e; }
    assert('C5. Legacy path: expired lease throws MESSAGE_OWNERSHIP_UNVERIFIED (retryable), nothing written',
      lExpErr?.code === MESSAGE_OWNERSHIP_UNVERIFIED && (await countRows(lp4, 'messages')) === 0);

    const lp5 = await leasedRep('legacy-paired', { paired: '111@s.whatsapp.net' });
    let lPairErr = null;
    try { await legacyWrite(lp5, { paired: '222@s.whatsapp.net', msgId: 'P14L_PAIR' }); } catch (e) { lPairErr = e; }
    assert('C6. Legacy path: paired JID mismatch throws STALE_MESSAGE_WRITE, nothing written',
      lPairErr?.code === STALE_MESSAGE_WRITE && lPairErr?.fenceReason === REASON.PAIRED_JID_MISMATCH && (await countRows(lp5, 'messages')) === 0);

    // ---- E. Deterministic transfer ordering (row-lock barriers, both paths) ----
    console.log('\n--- E. Deterministic transfer ordering (row-lock barriers) ---');
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    // Proof that a writer is really waiting on a lock, not just slow
    async function waitForLockWaiter(timeoutMs = 5000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const r = await db.query(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        if (r.rows[0].n > 0) return true;
        await sleepMs(20);
      }
      return false;
    }
    /** Opens a transaction on its own connection and transfers the lease (uncommitted until COMMIT). */
    async function transferHeld(sp, newOwner) {
      const client = await db.pool.connect();
      await client.query('BEGIN');
      await client.query(
        `UPDATE whatsapp_sessions SET owner_instance_id = $2, owner_lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '60 seconds' WHERE salesperson_id = $1`,
        [sp, newOwner]
      );
      return client;
    }

    // E1. Optimized path: transfer in progress -> writer waits -> transfer commits -> writer is stale
    const e1 = await leasedRep('barrier-fn');
    const e1Holder = await transferHeld(e1, OTHER);
    const e1Msg = `P14E1_${crypto.randomBytes(4).toString('hex')}`;
    const e1Write = MessageModel.persistDirectViaFunction(fnInput(e1, { messageId: e1Msg }));
    const e1Blocked = await waitForLockWaiter();
    await e1Holder.query('COMMIT');
    e1Holder.release();
    const e1Res = await e1Write;
    assert('E1. Optimized path waits behind an in-progress transfer (lock waiter observed)', e1Blocked === true);
    assert('E1b. After the transfer commits, the old owner is rejected (lease_held_elsewhere), nothing written',
      e1Res.status === 'stale' && e1Res.reason === REASON.LEASE_HELD_ELSEWHERE && !(await messageExists(e1, e1Msg)));

    // E2. Legacy path: same ordering
    const e2 = await leasedRep('barrier-legacy');
    const e2Holder = await transferHeld(e2, OTHER);
    const e2Write = legacyWrite(e2, { msgId: 'P14E2_LEG' }).then(() => null, (err) => err);
    const e2Blocked = await waitForLockWaiter();
    await e2Holder.query('COMMIT');
    e2Holder.release();
    const e2Err = await e2Write;
    assert('E2. Legacy path waits behind an in-progress transfer (lock waiter observed)', e2Blocked === true);
    assert('E2b. Legacy path: after commit the old owner throws STALE_MESSAGE_WRITE, nothing written',
      e2Err?.code === STALE_MESSAGE_WRITE && e2Err?.fenceReason === REASON.LEASE_HELD_ELSEWHERE && !(await messageExists(e2, 'P14E2_LEG')));

    // E3. In-flight persistence blocks a transfer: the writer's FOR SHARE holds until it commits
    const e3 = await leasedRep('barrier-inflight');
    const e3Writer = await db.pool.connect();
    await e3Writer.query('BEGIN');
    const e3Lock = await MessageModel.lockWriterSession(e3Writer, e3);
    const e3Xfer = db.query(
      `UPDATE whatsapp_sessions SET owner_instance_id = $2, owner_lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '60 seconds' WHERE salesperson_id = $1`,
      [e3, OTHER]
    );
    const e3Blocked = await waitForLockWaiter();
    const e3Early = await Promise.race([e3Xfer.then(() => 'done'), sleepMs(200).then(() => 'pending')]);
    await e3Writer.query('COMMIT');
    e3Writer.release();
    await e3Xfer;
    const e3Owner = (await db.query('SELECT owner_instance_id FROM whatsapp_sessions WHERE salesperson_id = $1', [e3])).rows[0];
    assert('E3. In-flight writer holds the fence; the transfer waits for it (lock waiter observed, not done early)',
      e3Lock?.owner_live === true && e3Blocked === true && e3Early === 'pending');
    assert('E3b. The transfer completes only after the writer commits', e3Owner?.owner_instance_id === OTHER);

    // E4. Transfer completed before the old worker attempts persistence: both paths reject
    const e4 = await leasedRep('transfer-first');
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [e4]);
    await WhatsAppSessionModel.acquireSessionLease(e4, OTHER, 60000);
    const e4Fn = await MessageModel.persistDirectViaFunction(fnInput(e4, { messageId: 'P14E4_FN' }));
    let e4Err = null;
    try { await legacyWrite(e4, { msgId: 'P14E4_LEG' }); } catch (e) { e4Err = e; }
    assert('E4. Transfer before persistence: optimized path rejects (stale), nothing written',
      e4Fn.status === 'stale' && !(await messageExists(e4, 'P14E4_FN')));
    assert('E4b. Transfer before persistence: legacy path rejects (STALE_MESSAGE_WRITE), nothing written',
      e4Err?.code === STALE_MESSAGE_WRITE && !(await messageExists(e4, 'P14E4_LEG')));

    // ---- D. Spool replay classification (preserve records) ----
    console.log('\n--- D. Spool replay preserves fenced records ---');
    const rawFor = (id) => ({ key: { id, remoteJid: JID, fromMe: false }, message: { conversation: 'replay me' }, messageTimestamp: Math.floor(Date.now() / 1000) - 5, pushName: 'Replay' });
    const makeSpool = () => {
      const calls = { quarantine: [], markAttempt: 0, remove: 0 };
      return {
        calls,
        quarantine: (sp, file, reason, bucket) => calls.quarantine.push({ sp, file, reason, bucket }),
        markAttempt: () => { calls.markAttempt++; return 1; },
        remove: () => { calls.remove++; },
      };
    };

    const dRev = await leasedRep('replay-revoked');
    await WhatsAppSessionModel.markDisconnected(dRev, { localOwnerInstanceId: 'p14-admin-local' });
    const spoolA = makeSpool();
    const recA = { id: 'rec-a', salespersonId: dRev, accountEpoch: 1, pairedJid: null, rawMsg: rawFor('P14R_A'), isLive: true, attempts: 0, _file: 'rec-a.spool' };
    await MessageHandler._replayRecord(spoolA, recA);
    assert('D1. Replay of a revoked-owner record: NOT quarantined (valid message kept for the legitimate owner), backed off, not removed',
      spoolA.calls.quarantine.length === 0 && spoolA.calls.markAttempt === 1 && spoolA.calls.remove === 0);
    assert('D1b. The revoked worker did not write the message', !(await messageExists(dRev, 'P14R_A')));

    // D4. The legitimate owner recovers the retained record: revocation lapses, this worker takes the lease through
    // the normal path, and the same record now replays and is removed only after the commit.
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [dRev]);
    const reacquired = await WhatsAppSessionModel.acquireSessionLease(dRev, INSTANCE_ID, 60000);
    const spoolD4 = makeSpool();
    const recD4 = { ...recA, attempts: 1 };
    const committedD4 = await MessageHandler._replayRecord(spoolD4, recD4);
    assert('D4. Current owner recovers the retained record (committed, removed, nothing quarantined)',
      reacquired.acquired && committedD4 === true && spoolD4.calls.remove === 1 && spoolD4.calls.quarantine.length === 0);
    assert('D4b. Recovered message is stored exactly once', (await countRows(dRev, 'messages')) === 1 && (await messageExists(dRev, 'P14R_A')));

    const dLapse = await leasedRep('replay-lapsed');
    await db.query(`UPDATE whatsapp_sessions SET owner_lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE salesperson_id = $1`, [dLapse]);
    const spoolB = makeSpool();
    const recB = { id: 'rec-b', salespersonId: dLapse, accountEpoch: 1, pairedJid: null, rawMsg: rawFor('P14R_B'), isLive: true, attempts: 0, _file: 'rec-b.spool' };
    await MessageHandler._replayRecord(spoolB, recB);
    assert('D2. Replay with a lapsed lease: backs off (markAttempt), never quarantined, not removed',
      spoolB.calls.markAttempt === 1 && spoolB.calls.quarantine.length === 0 && spoolB.calls.remove === 0);
    assert('D3. The lapsed-lease record was not written', !(await messageExists(dLapse, 'P14R_B')));
  } finally {
    // Remove only the synthetic reps created by this test (their sessions, messages, customers, conversations)
    for (const id of created) {
      await db.query('DELETE FROM messages WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM conversations WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1', [id]).catch(() => {});
    }
  }

  console.log(`\n  Phase 14 message fencing Results: ${passed} Passed, ${failed} Failed`);
  if (failed > 0) process.exitCode = 1;
  return failed === 0;
}

runTests()
  .then(async (ok) => {
    console.log(ok ? '  [PASS] message fencing suite' : '  [FAIL] message fencing suite');
    await db.pool?.end?.().catch(() => {});
    process.exit(ok ? 0 : 1);
  })
  .catch(async (err) => {
    console.error('Test error:', err);
    await db.pool?.end?.().catch(() => {});
    process.exit(1);
  });
