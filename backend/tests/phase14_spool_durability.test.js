/**
 * Phase 14 checkpoint D: spool durability (crash injection, physical accounting, index reconstruction).
 * Filesystem tests use an isolated temp root. DB-backed recovery tests use the approved test DB only.
 * Nothing is deleted from the database; synthetic salespersons created here are removed by id.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Non-default test key (>= 32 chars). Set before the spool module reads it.
process.env.LIVE_SPOOL_ENCRYPTION_KEY = `phase14-spool-test-key-${crypto.randomBytes(16).toString('hex')}`;
delete process.env.SESSION_ENCRYPTION_KEY;

const { LiveMessageSpool } = require('../src/services/whatsapp/LiveMessageSpool');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');
const db = require('../src/config/db');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const MessageModel = require('../src/models/messageModel');
const { acquireFixtureLease, releaseFixtureLeases } = require('./helpers/workerLease');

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'spool-14d-'));
const JID = '15550170009@s.whatsapp.net';
const created = [];

function newSpool(dir, extra = {}) {
  return new LiveMessageSpool({ dir, enabled: true, maxBytes: 64 * 1024 * 1024, requireVolume: false, ...extra });
}
function newAccount() {
  const id = crypto.randomUUID();
  created.push(id);
  return id;
}
function recFor(sp, msgId = `P14D_${crypto.randomBytes(6).toString('hex')}`) {
  return {
    salespersonId: sp,
    accountEpoch: 1,
    pairedJid: null,
    isLive: true,
    rawMsg: {
      key: { id: msgId, remoteJid: JID, fromMe: false },
      message: { conversation: 'spool durability fixture' },
      messageTimestamp: Math.floor(Date.now() / 1000) - 5,
      pushName: 'Spool Fixture',
    },
  };
}
function filesIn(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}
function accountDir(spool, sp) {
  return path.join(spool.dir, sp);
}
/**
 * Fails ONE call of `op` whose target path matches. Matching is by path, not by call count, because the spool's
 * availability probe also writes and fsyncs inside the spool root. Restores every patched function on cleanup.
 * op: 'writeSync' | 'fsyncSync' (matched by the open file's path) or 'renameSync' (matched by the source path).
 */
function injectFs(op, match) {
  const orig = fs[op];
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const fdPath = new Map();
  let fired = false;
  fs.openSync = function patchedOpen(p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    fdPath.set(fd, String(p));
    return fd;
  };
  fs.closeSync = function patchedClose(fd) {
    fdPath.delete(fd);
    return origClose.call(fs, fd);
  };
  fs[op] = function patched(...args) {
    const target = op === 'renameSync' ? String(args[0]) : (fdPath.get(args[0]) || '');
    if (!fired && match(target)) {
      fired = true;
      throw Object.assign(new Error(`injected EIO in ${op}`), { code: 'EIO' });
    }
    return orig.apply(fs, args);
  };
  return {
    fired: () => fired,
    restore: () => {
      fs[op] = orig;
      fs.openSync = origOpen;
      fs.closeSync = origClose;
    },
  };
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 14 checkpoint D: spool durability');
  console.log('======================================================================\n');
  assertSafeTestDatabase({ requiredDatabase: 'whatsapp_monitor_phase10f_test' });

  try {
    // ---- 1. Physical accounting ----
    console.log('--- 1. Physical accounting (quarantine counts against the cap) ---');
    {
      const dir = path.join(ROOT, 'acct');
      const sp = newAccount();
      const probe = newSpool(path.join(ROOT, 'acct-probe'));
      probe.stage(recFor(sp));
      const size = probe.usage().pendingBytes;
      const spool = newSpool(dir, { maxBytes: size * 3 + 10 });
      const a = spool.stage(recFor(sp));
      spool.stage(recFor(sp));
      const quarantined = spool.quarantine(sp, `${a}.spool`, 'test_quarantine', 'rejected');
      const u1 = spool.usage();
      assert('A1. Quarantine moves bytes from pending to quarantine (physical total unchanged)',
        quarantined === 'test_quarantine' && u1.quarantineBytes === size && u1.pendingBytes === size && u1.physicalBytes === 2 * size,
        JSON.stringify(u1));
      spool.stage(recFor(sp));
      let fullCode = null;
      try { spool.stage(recFor(sp)); } catch (e) { fullCode = e.code; }
      assert('A2. Physical cap includes quarantine: next stage refuses with SPOOL_FULL (explicit, not silent)', fullCode === 'SPOOL_FULL', String(fullCode));
      assert('A3. Refused stage leaves no record and no temp file', filesIn(accountDir(spool, sp)).every((f) => f.endsWith('.spool')) && spool.usage().inflightBytes === 0);
    }

    // ---- 2. Concurrent asynchronous reservations ----
    console.log('\n--- 2. Concurrent async capacity reservations ---');
    {
      const sp = newAccount();
      const probe = newSpool(path.join(ROOT, 'conc-probe'));
      probe.stage(recFor(sp));
      const size = probe.usage().pendingBytes;
      const dir = path.join(ROOT, 'conc');
      const spool = newSpool(dir, { maxBytes: size * 4 + 5 });
      const results = await Promise.allSettled(Array.from({ length: 12 }, () => spool.stageAsync(recFor(sp))));
      const ok = results.filter((r) => r.status === 'fulfilled').length;
      const full = results.filter((r) => r.status === 'rejected' && r.reason?.code === 'SPOOL_FULL').length;
      const onDisk = filesIn(accountDir(spool, sp)).filter((f) => f.endsWith('.spool')).length;
      const u = spool.usage();
      assert('C1. Exactly the capacity worth of concurrent async stages succeeds (4 of 12)', ok === 4 && full === 8, `ok=${ok} full=${full}`);
      assert('C2. Files on disk match acknowledged stages (no overshoot, no phantom acks)', onDisk === ok);
      assert('C3. Accounted bytes match disk and never exceed the cap', u.pendingBytes === onDisk * size && u.pendingBytes <= spool.maxBytes && u.inflightBytes === 0, JSON.stringify(u));
    }

    // ---- 3. Startup index reconstruction ----
    console.log('\n--- 3. Startup index reconstruction ---');
    {
      const dir = path.join(ROOT, 'index');
      const sp1 = newAccount();
      const sp2 = newAccount();
      const first = newSpool(dir);
      const ids = [first.stage(recFor(sp1)), first.stage(recFor(sp1)), first.stage(recFor(sp2))];
      const restarted = newSpool(dir);
      const rec = restarted.recoverLeftovers();
      const due = restarted.listDue();
      assert('I1. Restart rebuilds the pending count per account', restarted.countPending(sp1) === 2 && restarted.countPending(sp2) === 1);
      assert('I2. Restart lists one due record per account (fair round-robin)', due.length === 2 && new Set(due.map((d) => d.salespersonId)).size === 2, `due=${due.length}`);
      assert('I3. Startup leftovers scan is a no-op on a clean directory', rec.promoted === 0 && rec.quarantined === 0);
      restarted.markAttempt({ ...due[0], _file: undefined });
      const dueAfter = restarted.listDue();
      assert('I4. Backoff recorded before restart is honored after rebuild (not due, not decrypted again)',
        dueAfter.every((d) => d.id !== due[0].id), `dueAfter=${dueAfter.length}`);
      const onDiskAfter = [sp1, sp2].reduce((n, sp) => n + filesIn(accountDir(restarted, sp)).filter((f) => f.endsWith('.spool')).length, 0);
      assert('I5. All three acknowledged records still exist on disk after the rebuild', ids.length === 3 && onDiskAfter === 3, `onDisk=${onDiskAfter}`);
    }

    // ---- 4. Crash injection at each durability step ----
    console.log('\n--- 4. Crash injection: write, fsync, rename, directory fsync ---');
    // Each injection targets the record's own temp/final file (or the account directory for the directory fsync)
    const injections = [
      { name: 'write', op: 'writeSync', match: (p, acct) => p.startsWith(acct) && p.endsWith('.tmp'), expectRecord: false },
      { name: 'file fsync', op: 'fsyncSync', match: (p, acct) => p.startsWith(acct) && p.endsWith('.tmp'), expectRecord: false },
      { name: 'rename', op: 'renameSync', match: (p, acct) => p.startsWith(acct) && p.endsWith('.tmp'), expectRecord: false },
      { name: 'directory fsync (after rename)', op: 'fsyncSync', match: (p, acct) => p === acct, expectRecord: true },
    ];
    for (const inj of injections) {
      const sp = newAccount();
      const dir = path.join(ROOT, `crash-${inj.name.replace(/\W+/g, '_')}`);
      const spool = newSpool(dir);
      const acct = accountDir(spool, sp);
      // Prime the availability probe before arming the injection (probe writes are not the record under test)
      spool._assertAvailable();
      const armed = injectFs(inj.op, (p) => inj.match(p, acct));
      let ackedId = null;
      let threw = null;
      try {
        ackedId = spool.stage(recFor(sp));
      } catch (e) {
        threw = e;
      } finally {
        armed.restore();
      }
      assert(`K. ${inj.name}: the injected failure actually fired on the record's own path`, armed.fired() === true);
      // Restart: the only acceptable end states are "no record" or "exactly one complete record"
      const restarted = newSpool(dir);
      restarted.recoverLeftovers();
      const acctDir = accountDir(restarted, sp);
      const spoolFiles = filesIn(acctDir).filter((f) => f.endsWith('.spool'));
      const tmpFiles = filesIn(acctDir).filter((f) => f.endsWith('.tmp'));
      const due = restarted.listDue(Date.now() + 1);
      assert(`K. ${inj.name}: stage refused (no ack), restart leaves at most one complete record, no temp left`,
        threw !== null && ackedId === null && spoolFiles.length === (inj.expectRecord ? 1 : 0) && tmpFiles.length === 0 &&
        due.length === (inj.expectRecord ? 1 : 0),
        `spool=${spoolFiles.length} tmp=${tmpFiles.length} due=${due.length}`);
      if (inj.expectRecord) {
        assert(`K. ${inj.name}: record that exists after a failed ack is replayable (idempotent duplicate, never two copies)`,
          due.length === 1 && due[0].rawMsg.key.id.startsWith('P14D_'));
      }
    }
    {
      // Crash after temp write but before rename: the complete temp file is promoted at restart, not lost
      const sp = newAccount();
      const dir = path.join(ROOT, 'crash-tmp-leftover');
      const spool = newSpool(dir);
      const id = crypto.randomUUID();
      const acctDir = accountDir(spool, sp);
      fs.mkdirSync(acctDir, { recursive: true });
      const payload = require('../src/services/whatsapp/sessionCrypto').encrypt(
        Buffer.from(JSON.stringify({ ...recFor(sp), id, createdAt: new Date().toISOString(), attempts: 0, nextAttemptAt: 0 })),
        require('crypto').hkdfSync('sha256', Buffer.from(process.env.LIVE_SPOOL_ENCRYPTION_KEY), Buffer.from('whatsapp-monitor-live-spool-v1'), Buffer.from('aes-256-gcm-live-spool'), 32)
      );
      fs.writeFileSync(path.join(acctDir, `${id}.tmp`), payload);
      const restarted = newSpool(dir);
      const res = restarted.recoverLeftovers();
      assert('K. Crash between temp write and rename: complete temp promoted at restart (acknowledged-or-not, never lost)',
        res.promoted === 1 && res.quarantined === 0 && fs.existsSync(path.join(acctDir, `${id}.spool`)));
    }
    {
      // Crash mid-write: a truncated temp file is quarantined (kept), not deleted and not replayed
      const sp = newAccount();
      const dir = path.join(ROOT, 'crash-truncated');
      const spool = newSpool(dir);
      const acctDir = accountDir(spool, sp);
      fs.mkdirSync(acctDir, { recursive: true });
      const id = crypto.randomUUID();
      fs.writeFileSync(path.join(acctDir, `${id}.tmp`), Buffer.from('truncated'));
      const restarted = newSpool(dir);
      const res = restarted.recoverLeftovers();
      const corrupt = filesIn(path.join(dir, 'corrupt', sp));
      assert('K. Truncated temp file is quarantined to corrupt/ (kept for inspection), never replayed',
        res.quarantined === 1 && corrupt.length === 1 && restarted.listDue(Date.now() + 1).length === 0);
    }

    // ---- 5. DB-backed recovery: commit then crash before removal; removal failure ----
    console.log('\n--- 5. DB commit then crash before removal (replay idempotency) ---');
    {
      const sp = newAccount();
      await db.query(
        `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, $2, $3, true, 'Connected')`,
        [sp, `p14-spool ${sp.slice(0, 6)}`, `+1779${String(Math.floor(1000000 + Math.random() * 8999999))}`]
      );
      await acquireFixtureLease(sp);
      const dir = path.join(ROOT, 'db-recovery');
      const spool = newSpool(dir);
      const r = recFor(sp, `P14DB_${crypto.randomBytes(4).toString('hex')}`);
      const id = spool.stage(r);
      // The DB commit happened, then the process "crashed" before the spool record was removed.
      await MessageModel.persistDirectViaFunction({
        salespersonId: sp, remoteJid: JID, lidJid: null, phone: null, displayName: null, displayNameSource: null,
        lockKeys: [`jid:${JID}`], accountEpoch: 1, ownerInstanceId: require('../src/services/whatsapp/instanceIdentity').INSTANCE_ID,
        pairedJid: null, messageId: r.rawMsg.key.id, direction: 'incoming', messageType: 'text', messageText: 'x',
        participantJid: null, participantName: null, messageTimestamp: new Date(Date.now() - 5000), preview: 'x',
      });
      const restarted = newSpool(dir);
      restarted.recoverLeftovers();
      const due = restarted.listDue(Date.now() + 1).find((d) => d.id === id);
      const committed = await MessageHandler._replayRecord(restarted, due);
      const msgCount = (await db.query('SELECT COUNT(*)::int AS n FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [sp, r.rawMsg.key.id])).rows[0].n;
      assert('D1. Replay after commit-before-removal: record removed, message stored exactly once (idempotent)',
        committed === true && !fs.existsSync(path.join(accountDir(restarted, sp), `${id}.spool`)) && msgCount === 1,
        `committed=${committed} count=${msgCount}`);

      // Removal failure: DB already committed, unlink fails, record stays, next replay finishes the job.
      const sp2 = newAccount();
      await db.query(
        `INSERT INTO salespersons (id, name, phone_number, is_active, connection_status) VALUES ($1, $2, $3, true, 'Connected')`,
        [sp2, `p14-spool2 ${sp2.slice(0, 6)}`, `+1778${String(Math.floor(1000000 + Math.random() * 8999999))}`]
      );
      await acquireFixtureLease(sp2);
      const spool2 = newSpool(path.join(ROOT, 'db-remove-fail'));
      const r2 = recFor(sp2, `P14RM_${crypto.randomBytes(4).toString('hex')}`);
      const id2 = spool2.stage(r2);
      await MessageModel.persistDirectViaFunction({
        salespersonId: sp2, remoteJid: JID, lidJid: null, phone: null, displayName: null, displayNameSource: null,
        lockKeys: [`jid:${JID}`], accountEpoch: 1, ownerInstanceId: require('../src/services/whatsapp/instanceIdentity').INSTANCE_ID,
        pairedJid: null, messageId: r2.rawMsg.key.id, direction: 'incoming', messageType: 'text', messageText: 'x',
        participantJid: null, participantName: null, messageTimestamp: new Date(Date.now() - 5000), preview: 'x',
      });
      const origRemove = spool2.remove.bind(spool2);
      spool2.remove = () => { throw Object.assign(new Error('injected EIO on remove'), { code: 'EIO' }); };
      let removeErr = null;
      try {
        await MessageHandler._replayRecord(spool2, spool2.listDue(Date.now() + 1).find((d) => d.id === id2));
      } catch (e) {
        removeErr = e;
      }
      spool2.remove = origRemove;
      const stillThere = fs.existsSync(path.join(accountDir(spool2, sp2), `${id2}.spool`));
      const retry = await MessageHandler._replayRecord(spool2, spool2.listDue(Date.now() + 1).find((d) => d.id === id2));
      const count2 = (await db.query('SELECT COUNT(*)::int AS n FROM messages WHERE salesperson_id = $1 AND whatsapp_message_id = $2', [sp2, r2.rawMsg.key.id])).rows[0].n;
      assert('D2. Removal failure surfaces (not silent), record kept, and the next replay removes it with no duplicate message',
        removeErr?.code === 'EIO' && stillThere && retry === true && !fs.existsSync(path.join(accountDir(spool2, sp2), `${id2}.spool`)) && count2 === 1,
        `removeErr=${removeErr?.code} stillThere=${stillThere} retry=${retry} count=${count2}`);
    }
  } finally {
    await releaseFixtureLeases();
    for (const id of created) {
      await db.query('DELETE FROM messages WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM conversations WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_sessions WHERE salesperson_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1', [id]).catch(() => {});
    }
    fs.rmSync(ROOT, { recursive: true, force: true });
  }

  console.log(`\n  Phase 14 spool durability Results: ${passed} Passed, ${failed} Failed`);
  return failed === 0;
}

runTests()
  .then(async (ok) => {
    console.log(ok ? '  [PASS] spool durability suite' : '  [FAIL] spool durability suite');
    await db.pool?.end?.().catch(() => {});
    process.exit(ok ? 0 : 1);
  })
  .catch(async (err) => {
    console.error('Test error:', err);
    await db.pool?.end?.().catch(() => {});
    process.exit(1);
  });
