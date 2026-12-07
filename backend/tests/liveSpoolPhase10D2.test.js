/**
 * Phase 10D.2 targeted tests (DB-free): encrypted persistent live-message spool.
 * Uses isolated temp directories; all PostgreSQL access and WhatsApp sockets are stubbed.
 */
// Phase 10D.3: the spool requires an explicit key (no implicit default). Test-only value.
process.env.LIVE_SPOOL_ENCRYPTION_KEY = 'test-only-live-spool-key-0123456789-abcdef';
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../src/config/db');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const { durableSyncCoordinator } = require('../src/services/whatsapp/DurableSyncCoordinator');
const { mediaDownloadQueue } = require('../src/services/whatsapp/MediaDownloadQueue');
const { LiveMessageSpool, setLiveSpool } = require('../src/services/whatsapp/LiveMessageSpool');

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

const REP_A = '11111111-1111-4111-8111-111111111111';
const REP_B = '22222222-2222-4222-8222-222222222222';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let dbDown = false;

// Failed attempts during an outage set a retry backoff (D-24); recovery is verified by replaying until the records arrive, bounded at 10 s.
async function replayUntil(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await MessageHandler.replayLiveSpool();
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return predicate();
}
let sessionEpoch = { [REP_A]: 1, [REP_B]: 1 };
const persisted = [];
const persistAttempts = [];
const events = [];
const statuses = [];
const media = [];

function stub() {
  db.getStatus = () => ({ connected: true });
  WhatsAppSessionModel.updateSyncStatus = async (id, status) => statuses.push({ id, status });
  WhatsAppSessionModel.findBySalespersonId = async (id) => ({ salesperson_id: id, account_epoch: sessionEpoch[id] || 1, paired_jid: null });
  MessageHandler.persistMessageWithRetry = async (ctx, n, raw, _max, opts) => MessageHandler.persistMessage(ctx, n, raw, opts);
  MessageHandler.persistMessage = async (ctx, normalized, raw) => {
    persistAttempts.push({ salespersonId: ctx.salespersonId, messageId: normalized.messageId, isFromMe: normalized.isFromMe });
    if (dbDown) throw new Error('simulated database outage');
    persisted.push({ salespersonId: ctx.salespersonId, messageId: normalized.messageId, isFromMe: normalized.isFromMe });
    return {
      customer: { id: `c-${ctx.salespersonId.slice(0, 4)}` },
      conversation: { id: `v-${ctx.salespersonId.slice(0, 4)}` },
      message: { id: `m-${normalized.messageId}`, whatsapp_message_id: normalized.messageId, direction: normalized.direction, message_timestamp: new Date().toISOString() },
      pendingMediaDownload: raw?.message?.imageMessage ? { mediaId: `med-${normalized.messageId}`, rawMsg: raw, fileName: 'x.jpg', mimeType: 'image/jpeg' } : undefined,
    };
  };
  const bus = MessageHandler.getEventBus();
  bus.on('message:persisted', (e) => events.push(e));
  bus.on('sync:progress', (e) => statuses.push({ id: e.salespersonId, status: e.status }));
  mediaDownloadQueue.enqueue = (job) => {
    media.push(job);
    return { accepted: true };
  };
}

function msg(id, text, { fromMe = false, jid = '9100000000@s.whatsapp.net', image = false } = {}) {
  return {
    key: { id, remoteJid: jid, fromMe },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: image ? { imageMessage: { caption: text } } : { conversation: text },
    pushName: 'Customer',
  };
}

function ctxFor(id, socket = null) {
  return { salespersonId: id, salespersonName: `Rep ${id.slice(0, 2)}`, salespersonPhone: '+10000000000', socket, socketGeneration: socket ? 1 : null, accountEpoch: 1, historySyncMode: 'recent' };
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

async function run() {
  stub();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-spool-'));
  const dir = path.join(root, 'live-spool');
  const spool = new LiveMessageSpool({ dir, enabled: true, maxBytes: 4 * 1024 * 1024, requireVolume: false });
  setLiveSpool(spool);
  try {
    // 1. PostgreSQL outage: message is staged on disk, not acknowledged, then recovered
    dbDown = true;
    persisted.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('OUT_1', 'hello-outage')] });
    assert('T1 during outage the live message is staged on disk', walk(path.join(dir, REP_A)).some((f) => f.endsWith('.spool')));
    dbDown = false;
    const committed = await MessageHandler.replayLiveSpool();
    assert('T1 after DB recovery the staged message is committed', committed === 1 && persisted.some((p) => p.messageId === 'OUT_1' && p.salespersonId === REP_A));
    assert('T1 staged record is removed only after commit', walk(path.join(dir, REP_A)).filter((f) => f.endsWith('.spool')).length === 0);

    // 2. Restart: pending record survives a new process (new spool instance on the same volume)
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('RESTART_1', 'before-restart')] });
    dbDown = false;
    setLiveSpool(new LiveMessageSpool({ dir, enabled: true, maxBytes: 4 * 1024 * 1024, requireVolume: false }));
    persisted.length = 0;
    await MessageHandler.replayLiveSpool();
    assert('T2 pending message survives a simulated backend restart and is replayed', persisted.some((p) => p.messageId === 'RESTART_1'));

    // 3. Duplicate replay prevention: a committed record is never replayed again
    persisted.length = 0;
    await MessageHandler.replayLiveSpool();
    assert('T3 duplicate replay does not persist a committed message again', persisted.length === 0);

    // 4. Two simultaneous accounts recover independently and never cross
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('ACC_A', 'a-text')] });
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [msg('ACC_B', 'b-text')] });
    dbDown = false;
    persisted.length = 0;
    events.length = 0;
    await replayUntil(() => persisted.some((p) => p.messageId === 'ACC_A') && persisted.some((p) => p.messageId === 'ACC_B'));
    const a = persisted.find((p) => p.messageId === 'ACC_A');
    const b = persisted.find((p) => p.messageId === 'ACC_B');
    assert('T4 two accounts each recover their own message', a?.salespersonId === REP_A && b?.salespersonId === REP_B);
    assert('T4 SSE events carry the owning salesperson only', events.some((e) => e.salespersonId === REP_A && e.whatsappMessageId === 'ACC_A') && events.some((e) => e.salespersonId === REP_B && e.whatsappMessageId === 'ACC_B') && !events.some((e) => e.salespersonId === REP_A && e.whatsappMessageId === 'ACC_B'));

    // 5. Incoming and outgoing messages are both recovered with direction preserved
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('IN_1', 'incoming'), msg('OUT_2', 'outgoing', { fromMe: true })] });
    dbDown = false;
    persisted.length = 0;
    await replayUntil(() => persisted.some((p) => p.messageId === 'IN_1') && persisted.some((p) => p.messageId === 'OUT_2'));
    assert('T5 incoming message is recovered as incoming', persisted.some((p) => p.messageId === 'IN_1' && p.isFromMe === false));
    assert('T5 outgoing message is recovered as outgoing', persisted.some((p) => p.messageId === 'OUT_2' && p.isFromMe === true));

    // 6. Media is scheduled after replay when a live socket exists
    dbDown = true;
    media.length = 0;
    const socket = { id: 'sock-a' };
    durableSyncCoordinator.setHandlers({
      resolveSessionContext: (id) => (id === REP_A ? { salespersonName: 'Rep A', salespersonPhone: '+1', socket, socketGeneration: 1, accountEpoch: 1, isSocketCurrent: () => true } : null),
    });
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A, socket), { type: 'notify', messages: [msg('IMG_1', 'photo', { image: true })] });
    dbDown = false;
    await MessageHandler.replayLiveSpool();
    assert('T6 media download is scheduled after replay', media.some((j) => j.whatsappMessageId === 'IMG_1' && j.salespersonId === REP_A));
    durableSyncCoordinator.setHandlers({ resolveSessionContext: () => null });

    // 7. Stale account epoch is rejected: quarantined, never persisted, reported explicitly
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('STALE_1', 'old-session')] });
    dbDown = false;
    sessionEpoch[REP_A] = 2;
    persisted.length = 0;
    statuses.length = 0;
    await MessageHandler.replayLiveSpool();
    sessionEpoch[REP_A] = 1;
    assert('T7 stale-epoch record is not persisted', !persisted.some((p) => p.messageId === 'STALE_1'));
    assert('T7 stale-epoch record is quarantined (kept), not deleted', walk(path.join(dir, 'rejected')).some((f) => f.includes('STALE_1') || f.endsWith('.spool')) || walk(path.join(dir, 'rejected')).length > 0);
    assert('T7 stale-epoch rejection is reported', statuses.some((s) => s.status === 'Live message capture incomplete'));

    // 8. Disk full and unavailable volume are reported explicitly, never claimed as safe
    const tiny = new LiveMessageSpool({ dir: path.join(root, 'tiny'), enabled: true, maxBytes: 8, requireVolume: false });
    setLiveSpool(tiny);
    dbDown = true;
    statuses.length = 0;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [msg('FULL_1', 'no-space')] });
    dbDown = false;
    assert('T8 disk/capacity exhaustion is reported as incomplete capture', statuses.some((s) => s.id === REP_B && s.status === 'Live message capture incomplete'));
    const blockerFile = path.join(root, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x');
    const unavailable = new LiveMessageSpool({ dir: path.join(blockerFile, 'spool'), enabled: true, requireVolume: false });
    assert('T8 unavailable volume is detected and not treated as durable', unavailable.status().available === false && unavailable.status().reason === 'dir_unavailable');
    const noVolume = new LiveMessageSpool({ dir: path.join(root, 'ephemeral'), enabled: true, requireVolume: true });
    const prevEnv = process.env.RAILWAY_VOLUME_MOUNT_PATH;
    delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    assert('T8 missing Railway volume configuration is detected', noVolume.status().reason === 'volume_not_configured');
    if (prevEnv !== undefined) process.env.RAILWAY_VOLUME_MOUNT_PATH = prevEnv;

    // 9. Encrypted at rest: plaintext never appears on disk
    setLiveSpool(spool);
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_A), { type: 'notify', messages: [msg('ENC_1', 'SECRET-PLAINTEXT-MARKER')] });
    dbDown = false;
    const files = walk(path.join(dir, REP_A)).filter((f) => f.endsWith('.spool'));
    const raw = files.map((f) => fs.readFileSync(f)).map((b) => b.toString('latin1'));
    assert('T9 spool file is encrypted (no plaintext message content on disk)', files.length === 1 && !raw[0].includes('SECRET-PLAINTEXT-MARKER') && !raw[0].includes('ENC_1'));
    await MessageHandler.replayLiveSpool();

    // 10. Corrupt record is quarantined (kept for inspection); other accounts still recover
    const corruptFile = path.join(dir, REP_A, 'deadbeef.spool');
    fs.writeFileSync(corruptFile, Buffer.from('not-a-valid-encrypted-record-at-all'));
    dbDown = true;
    await MessageHandler.handleMessagesUpsert(ctxFor(REP_B), { type: 'notify', messages: [msg('AFTER_CORRUPT', 'b-still-ok')] });
    dbDown = false;
    persisted.length = 0;
    await MessageHandler.replayLiveSpool();
    assert('T10 corrupt record is moved aside, not deleted', walk(path.join(dir, 'corrupt')).some((f) => f.includes('deadbeef')));
    assert('T10 corrupt record does not block another account', persisted.some((p) => p.messageId === 'AFTER_CORRUPT' && p.salespersonId === REP_B));

    // 11. Retry backoff: a failed record is not retried before its next attempt time
    const rec = spool.stage({ salespersonId: REP_B, accountEpoch: 1, pairedJid: null, rawMsg: msg('BACKOFF_1', 'later') });
    const listed = spool.listDue();
    const target = listed.find((r) => r.id === rec);
    spool.markAttempt(target);
    assert('T11 failed record waits for its backoff before replay', !spool.listDue().some((r) => r.id === rec));
  } catch (err) {
    failed++;
    console.error('  [FAIL] unexpected error:', err);
  } finally {
    setLiveSpool(null);
    fs.rmSync(root, { recursive: true, force: true });
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

run();
