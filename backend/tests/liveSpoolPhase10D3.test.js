/**
 * Phase 10D.3 targeted tests (DB-free): tmp recovery, record completeness, fsync usage, recursive storage
 * accounting, Railway volume checks, encryption key validation, encryption at rest and replay ownership.
 * Uses isolated temp directories and stubbed database access only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { LiveMessageSpool, setLiveSpool } = require('../src/services/whatsapp/LiveMessageSpool');
const sessionCrypto = require('../src/services/whatsapp/sessionCrypto');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

let passed = 0;
let failed = 0;
function assert(name, condition, details = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name} ${details}`);
    failed++;
  }
}

const TEST_SECRET = 'test-only-live-spool-key-0123456789-abcdef';
const ACCT = '11111111-1111-4111-8111-111111111111';
const ACCT_B = '22222222-2222-4222-8222-222222222222';
const SAVED_ENV = {
  LIVE_SPOOL_ENCRYPTION_KEY: process.env.LIVE_SPOOL_ENCRYPTION_KEY,
  SESSION_ENCRYPTION_KEY: process.env.SESSION_ENCRYPTION_KEY,
  RAILWAY_ENVIRONMENT: process.env.RAILWAY_ENVIRONMENT,
  RAILWAY_VOLUME_MOUNT_PATH: process.env.RAILWAY_VOLUME_MOUNT_PATH,
};
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'spool-10d3-'));
let counter = 0;
function freshDir() {
  counter++;
  const dir = path.join(ROOT, `case-${counter}`, 'spool');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function spoolFor(dir, extra = {}) {
  return new LiveMessageSpool({ dir, enabled: true, maxBytes: 5 * 1024 * 1024, requireVolume: false, ...extra });
}
function rawMsg(id, { jid = '9100000000@s.whatsapp.net' } = {}) {
  return { key: { id, remoteJid: jid, fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'hello-secret-text' }, pushName: 'C' };
}
function key() {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(TEST_SECRET), Buffer.from('whatsapp-monitor-live-spool-v1'), Buffer.from('aes-256-gcm-live-spool'), 32));
}
function encryptRecord(obj) {
  return sessionCrypto.encrypt(Buffer.from(JSON.stringify(obj), 'utf8'), key());
}
function completeRecord(id, salespersonId, extra = {}) {
  return { id, salespersonId, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg(`M-${id.slice(0, 8)}`), createdAt: new Date().toISOString(), attempts: 0, nextAttemptAt: 0, ...extra };
}
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name);
}

function setKeyEnv(secret) {
  process.env.LIVE_SPOOL_ENCRYPTION_KEY = secret;
  delete process.env.SESSION_ENCRYPTION_KEY;
}

function stubHandler() {
  const persisted = [];
  const stubState = { sess: { account_epoch: 1, paired_jid: null }, persistFail: false };
  db.getStatus = () => ({ connected: true });
  WhatsAppSessionModel.updateSyncStatus = async () => {};
  WhatsAppSessionModel.findBySalespersonId = async () => stubState.sess;
  MessageHandler.persistMessage = async (ctx, normalized) => {
    if (stubState.persistFail) throw new Error('simulated outage');
    persisted.push({ salespersonId: ctx.salespersonId, messageId: normalized.messageId });
    return { customer: { id: 'c' }, conversation: { id: 'v' }, message: { id: 'm', whatsapp_message_id: normalized.messageId, direction: 'incoming', message_timestamp: new Date().toISOString() } };
  };
  return { persisted, stubState };
}

async function run() {
  try {
    setKeyEnv(TEST_SECRET);

    // T1: leftover valid .tmp is promoted and replayable exactly once
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      const id = spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T1') });
      fs.renameSync(path.join(dir, ACCT, `${id}.spool`), path.join(dir, ACCT, `${id}.tmp`));
      const r = spool.recoverLeftovers();
      assert('T1 valid leftover .tmp is promoted', r.promoted === 1 && r.quarantined === 0, JSON.stringify(r));
      const due = spool.listDue();
      assert('T1 promoted record is due for replay', due.length === 1 && due[0].id === id);
      assert('T1 no .tmp left after promotion', !files(path.join(dir, ACCT)).some((f) => f.endsWith('.tmp')));
    }

    // T2: undecryptable .tmp is quarantined to corrupt/, not replayed, not deleted
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      fs.mkdirSync(path.join(dir, ACCT), { recursive: true });
      fs.writeFileSync(path.join(dir, ACCT, 'deadbeef-0000-4000-8000-000000000000.tmp'), crypto.randomBytes(64));
      const r = spool.recoverLeftovers();
      assert('T2 undecryptable .tmp is quarantined', r.quarantined === 1 && r.promoted === 0, JSON.stringify(r));
      assert('T2 quarantined file is kept under corrupt/', fs.existsSync(path.join(dir, 'corrupt', ACCT)) && files(path.join(dir, 'corrupt', ACCT)).length === 1);
      assert('T2 nothing is replayable from the bad .tmp', spool.listDue().length === 0);
    }

    // T3: decryptable but incomplete .tmp (no rawMsg key) is quarantined
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      fs.mkdirSync(path.join(dir, ACCT), { recursive: true });
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      fs.writeFileSync(path.join(dir, ACCT, `${id}.tmp`), encryptRecord(completeRecord(id, ACCT, { rawMsg: { message: {} } })));
      const r = spool.recoverLeftovers();
      assert('T3 incomplete leftover record is quarantined', r.quarantined === 1 && r.promoted === 0, JSON.stringify(r));
    }

    // T4: duplicate id (tmp and spool share an id) yields a single record, the newer tmp contents
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      const id = spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T4') });
      const newer = { ...completeRecord(id, ACCT), attempts: 5 };
      fs.writeFileSync(path.join(dir, ACCT, `${id}.tmp`), encryptRecord(newer));
      const r = spool.recoverLeftovers();
      const spoolFiles = files(path.join(dir, ACCT)).filter((f) => f.endsWith('.spool'));
      assert('T4 duplicate tmp does not create a second record', r.promoted === 1 && spoolFiles.length === 1 && spoolFiles[0] === `${id}.spool`, JSON.stringify({ r, spoolFiles }));
      assert('T4 the newer tmp contents replace the older record', spool.listDue()[0]?.attempts === 5);
    }

    // T5: a .spool whose id or account does not match its location is never replayed
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      fs.mkdirSync(path.join(dir, ACCT), { recursive: true });
      const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      fs.writeFileSync(path.join(dir, ACCT, `${id}.spool`), encryptRecord(completeRecord(id, ACCT_B)));
      assert('T5 record filed under the wrong account is not replayed', spool.listDue().length === 0);
      assert('T5 mismatched record is quarantined, not deleted', files(path.join(dir, 'corrupt', ACCT)).length === 1);
    }

    // T6 (Phase 14 checkpoint D, supersedes the earlier D-24 policy): quarantine counts in PHYSICAL accounting and
    // therefore against the cap. Quarantine is never deleted automatically, so a full quarantine refuses staging
    // explicitly (SPOOL_FULL) rather than exceeding the disk budget. Temporary files also count.
    {
      const dir = freshDir();
      const spool = new LiveMessageSpool({ dir, enabled: true, maxBytes: 4096, requireVolume: false });
      fs.mkdirSync(path.join(dir, 'corrupt', ACCT), { recursive: true });
      fs.writeFileSync(path.join(dir, 'corrupt', ACCT, 'big.bin'), Buffer.alloc(4000));
      let code = null;
      try {
        spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T6') });
      } catch (err) {
        code = err.code;
      }
      assert('T6 quarantined bytes consume the physical cap: staging refuses explicitly (SPOOL_FULL)', code === 'SPOOL_FULL', `code=${code}`);
      assert('T6 quarantine bytes reported separately and included in physical bytes',
        spool.usage().quarantineBytes >= 4000 && spool.usage().physicalBytes >= 4000);
      const dir2 = freshDir();
      const spool2 = new LiveMessageSpool({ dir: dir2, enabled: true, maxBytes: 4096, requireVolume: false });
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'leftover.tmp'), Buffer.alloc(4000));
      let code2 = null;
      try {
        spool2.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T6b') });
      } catch (err) {
        code2 = err.code;
      }
      assert('T6 top-level temp files count toward the pending limit', code2 === 'SPOOL_FULL', `code=${code2}`);
      assert('T6 accounting includes top-level temp files', spool2._bytesUsed() >= 4000);
    }

    // T7: Railway volume checks (realpath) when RAILWAY_ENVIRONMENT is set
    {
      const mount = path.join(ROOT, 'volume-mount');
      fs.mkdirSync(mount, { recursive: true });
      process.env.RAILWAY_VOLUME_MOUNT_PATH = mount;
      const inside = new LiveMessageSpool({ dir: path.join(mount, 'live-spool'), enabled: true, requireVolume: true });
      assert('T7 spool inside the volume mount is available', inside.status().available === true, JSON.stringify(inside.status()));
      const outside = new LiveMessageSpool({ dir: path.join(ROOT, 'elsewhere'), enabled: true, requireVolume: true });
      assert('T7 spool outside the volume mount is rejected', outside.status().reason === 'dir_outside_volume', JSON.stringify(outside.status()));
      const sibling = new LiveMessageSpool({ dir: mount + '-evil', enabled: true, requireVolume: true });
      assert('T7 sibling path sharing the prefix is rejected', sibling.status().reason === 'dir_outside_volume', JSON.stringify(sibling.status()));
      delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
      const unset = new LiveMessageSpool({ dir: path.join(mount, 'live-spool'), enabled: true, requireVolume: true });
      assert('T7 unset mount path is reported as not configured', unset.status().reason === 'volume_not_configured');
      process.env.RAILWAY_VOLUME_MOUNT_PATH = path.join(ROOT, 'does-not-exist');
      const missing = new LiveMessageSpool({ dir: path.join(mount, 'live-spool'), enabled: true, requireVolume: true });
      assert('T7 missing mount directory is reported', missing.status().reason === 'volume_mount_missing');
      delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    }

    // T8: encryption key validation, without exposing the secret
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      delete process.env.LIVE_SPOOL_ENCRYPTION_KEY;
      delete process.env.SESSION_ENCRYPTION_KEY;
      const missing = spool.status();
      assert('T8 missing key is reported as encryption_key_missing', missing.reason === 'encryption_key_missing', JSON.stringify(missing));
      const shortSecret = 'short-secret-value';
      setKeyEnv(shortSecret);
      const short = spool.status();
      assert('T8 short key is rejected', short.reason === 'encryption_key_invalid');
      setKeyEnv('whatsapp_monitor_aes_256_gcm_session_key_secret_2025');
      const insecure = spool.status();
      assert('T8 known insecure default is rejected', insecure.reason === 'encryption_key_invalid');
      assert('T8 stage refuses to write without a valid key', (() => {
        try {
          spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T8') });
          return false;
        } catch (err) {
          return err.code === 'encryption_key_invalid';
        }
      })());
      assert('T8 status output never contains the secret', !JSON.stringify([missing, short, insecure]).includes(shortSecret));
      setKeyEnv(TEST_SECRET);
      assert('T8 valid key is accepted', spool.status().available === true, JSON.stringify(spool.status()));
    }

    // T9: records are encrypted at rest
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      const id = spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T9') });
      const bytes = fs.readFileSync(path.join(dir, ACCT, `${id}.spool`));
      assert('T9 plaintext message text is not present on disk', !bytes.includes('hello-secret-text'));
    }

    // T10: durability calls — file fsync is issued on stage and on directory sync after rename
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      const originalFsync = fs.fsyncSync;
      let fsyncCalls = 0;
      fs.fsyncSync = (fd) => {
        fsyncCalls++;
        return originalFsync(fd);
      };
      try {
        spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T10') });
      } finally {
        fs.fsyncSync = originalFsync;
      }
      assert('T10 stage issues file and directory fsync', fsyncCalls >= 2, `fsyncCalls=${fsyncCalls}`);
    }

    // T11: replay ownership — stale epoch, mismatched paired JID, and null paired JID with a bound account
    {
      const { persisted, stubState } = stubHandler();
      const dir = freshDir();
      const spool = spoolFor(dir);
      setLiveSpool(spool);
      const staleId = spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: '1@s.whatsapp.net', rawMsg: rawMsg('STALE') });
      stubState.sess = { account_epoch: 2, paired_jid: '1@s.whatsapp.net' };
      await MessageHandler.replayLiveSpool();
      assert('T11 stale account epoch is not committed', !persisted.some((p) => p.messageId === 'STALE'));
      assert('T11 stale account epoch is quarantined', !files(path.join(dir, ACCT)).includes(`${staleId}.spool`));

      persisted.length = 0;
      const nullPairId = spool.stage({ salespersonId: ACCT, accountEpoch: 2, pairedJid: null, rawMsg: rawMsg('NULLPAIR') });
      stubState.sess = { account_epoch: 2, paired_jid: '1@s.whatsapp.net' };
      await MessageHandler.replayLiveSpool();
      assert('T11 record without paired JID is rejected when the account is paired', !persisted.some((p) => p.messageId === 'NULLPAIR'));
      assert('T11 unpaired-record rejection quarantines the file', !files(path.join(dir, ACCT)).includes(`${nullPairId}.spool`));

      persisted.length = 0;
      const okId = spool.stage({ salespersonId: ACCT, accountEpoch: 2, pairedJid: '1@s.whatsapp.net', rawMsg: rawMsg('OK1') });
      await MessageHandler.replayLiveSpool();
      assert('T11 matching epoch and paired JID is committed', persisted.some((p) => p.messageId === 'OK1'));
      assert('T11 committed record is removed only after persistence', !files(path.join(dir, ACCT)).includes(`${okId}.spool`));

      persisted.length = 0;
      stubState.persistFail = true;
      const retryId = spool.stage({ salespersonId: ACCT, accountEpoch: 2, pairedJid: '1@s.whatsapp.net', rawMsg: rawMsg('RETRY') });
      await MessageHandler.replayLiveSpool();
      stubState.persistFail = false;
      assert('T11 failed commit keeps the record for later replay', files(path.join(dir, ACCT)).includes(`${retryId}.spool`));
      setLiveSpool(null);
    }

    // T12: markAttempt keeps the record intact and does not leave temp files
    {
      const dir = freshDir();
      const spool = spoolFor(dir);
      const id = spool.stage({ salespersonId: ACCT, accountEpoch: 1, pairedJid: null, rawMsg: rawMsg('T12') });
      const rec = spool.listDue()[0];
      spool.markAttempt(rec);
      // Backoff after one attempt is 4s; a probe far in the future sees the record again
      const after = spool.listDue(Date.now() + 600000)[0];
      assert('T12 attempt is recorded and record stays intact', after?.id === id && after.attempts === 1);
      assert('T12 no temp file left after attempt write', !files(path.join(dir, ACCT)).some((f) => f.endsWith('.tmp')));
    }
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    for (const [name, value] of Object.entries(SAVED_ENV)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      fs.rmSync(ROOT, { recursive: true, force: true });
    } catch {
      // temp cleanup is best effort
    }
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
