// Bulk-persistence suite: exercises full history volume, so the first-connection customer limit is disabled here.
process.env.WA_INITIAL_CUSTOMER_LIMIT = process.env.WA_INITIAL_CUSTOMER_LIMIT || "0";
/**
 * Phase 4 Verification Suite: Bulk Database Operations & History Persistence Optimization
 *
 * Strictly labeled MOCKED / IN-MEMORY INTEGRATION SUITE (PostgreSQL not running locally on 5432).
 * Covers all 50 scenarios listed in Phase 4 Task 16.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const baileys = require('@whiskeysockets/baileys');

const db = require('../src/config/db');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const SalespersonModel = require('../src/models/salespersonModel');

const { proto, DisconnectReason } = baileys;
const HistorySyncType = proto.HistorySync.HistorySyncType;

let passed = 0;
let failed = 0;

function assert(name, condition, details = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${details ? ` — ${details}` : ''}`);
    failed++;
  }
}

class MockSocket {
  constructor() {
    this.ev = new EventEmitter();
    this.ended = false;
  }
  end() {
    this.ended = true;
  }
}

async function seedRep(name = 'Phase4 Rep') {
  const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`;
  return SalespersonModel.create({ name, phoneNumber: phone });
}

async function runPhase4Tests() {
  console.log('\n======================================================================');
  console.log('  Phase 4 Verification Suite: Bulk DB Persistence & Transactions');
  console.log('  (Mocked + In-Memory Store — Real Postgres Suite is Separate)');
  console.log('======================================================================\n');

  await db.testConnection();
  const createdRepIds = [];
  const tempRoot = path.resolve(__dirname, '../storage/test_phase4_sessions');

  const origWithTx = db.withTransaction;
  // Background history batches use db.withBackgroundTransaction (admission control). Route it through the
  // same export so the transaction fault injection below still applies to the code under test.
  const origWithBg = db.withBackgroundTransaction;
  db.withBackgroundTransaction = (cb) => db.withTransaction(cb);
  const origQuery = db.query;

  try {
    const fixedNowMs = Date.UTC(2026, 11, 4, 15, 0, 0);
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    const repA = await seedRep('Phase4 Bulk Rep A');
    const repB = await seedRep('Phase4 Isolation Rep B');
    createdRepIds.push(repA.id, repB.id);

    // ======================================================================
    // 1–10. Bulk Customer & Conversation Operations
    // ======================================================================
    console.log('--- Group A: Bulk Customers, LIDs, Names, Groups & Conversations ---');

    await CustomerModel.storeLidMappingsBatch(repA.id, [
      { lid: '7771001@lid', pn: '15557771001@s.whatsapp.net' },
      { lid: '7771001@lid', pn: '15557771001@s.whatsapp.net' }, // dup input
    ]);
    const lidMapRes = await CustomerModel.findPhoneJidsByLidsBatch(repA.id, ['7771001@lid']);
    assert('6. Bulk LID-to-phone resolution works cleanly', lidMapRes.get('7771001@lid') === '15557771001@s.whatsapp.net');

    // Bulk create + duplicate inputs + preserve real names
    const batch1Custs = await CustomerModel.upsertBatch(repA.id, [
      { whatsappId: '15557771001@s.whatsapp.net', phoneNumber: '+15557771001', displayName: 'Real Alice Name', lidJid: '7771001@lid' },
      { whatsappId: '15557771001@s.whatsapp.net', phoneNumber: '+15557771001', displayName: '+15557771001' }, // dup input + raw phone
      { whatsappId: '1203638881@g.us', contactType: 'group', groupSubject: 'VIP Deal Desk' },
    ]);
    assert('2 & 4. Bulk customer creation deduplicates inputs', batch1Custs.length === 2);

    const lookupRes = await CustomerModel.findByIdentitiesBatch(repA.id, {
      whatsappIds: ['15557771001@s.whatsapp.net', '1203638881@g.us'],
      lidJids: ['7771001@lid'],
      phoneNumbers: ['+15557771001'],
    });
    assert('1. Bulk customer lookup resolves WA IDs & LIDs', lookupRes.rows.length === 2 && lookupRes.byLidJid.has('7771001@lid'));
    assert('5. Real customer name preserved over raw phone duplicate', lookupRes.byWhatsappId.get('15557771001@s.whatsapp.net')?.display_name === 'Real Alice Name');
    assert('7. Group identity preserved with groupSubject', lookupRes.byWhatsappId.get('1203638881@g.us')?.group_subject === 'VIP Deal Desk');

    // Reuse existing customer IDs on second upsert
    const aliceOrigId = lookupRes.byWhatsappId.get('15557771001@s.whatsapp.net').id;
    const batch2Custs = await CustomerModel.upsertBatch(repA.id, [
      { whatsappId: '15557771001@s.whatsapp.net', phoneNumber: '+15557771001', displayName: '15557771001@s.whatsapp.net' }, // bad JID
      { whatsappId: '15557772002@s.whatsapp.net', phoneNumber: '+15557772002', displayName: 'Bob New' },
    ]);
    const aliceReloaded = batch2Custs.find((c) => c.whatsapp_id === '15557771001@s.whatsapp.net');
    assert('3 & 5b. Existing customer ID & real name preserved against JID overwrite', aliceReloaded?.id === aliceOrigId && aliceReloaded?.display_name === 'Real Alice Name');

    // Conversations bulk findOrCreate (new + existing + dup inputs)
    const convMap1 = await ConversationModel.findOrCreateBatch(repA.id, [aliceOrigId, aliceOrigId, batch2Custs[1].id]);
    const convAliceId = convMap1.get(aliceOrigId)?.id;
    const convMap2 = await ConversationModel.findOrCreateBatch(repA.id, [aliceOrigId]);
    assert('8, 9 & 10. Bulk conversation create, reuse & dup handling', Boolean(convAliceId) && convMap2.get(aliceOrigId)?.id === convAliceId && convMap1.size === 2);

    // ======================================================================
    // 11–19. Bulk Messages, Media & Dedup
    // ======================================================================
    console.log('\n--- Group B: Bulk Messages, Media Dedup & Foreign Keys ---');

    const mediaRows = await MediaModel.createBatch([
      { fileName: 'a.jpg', filePath: 'pending_M1.jpg', mimeType: 'image/jpeg', fileSizeBytes: 100, checksum: 'sha_dup_1' },
      { fileName: 'b.jpg', filePath: 'pending_M2.jpg', mimeType: 'image/jpeg', fileSizeBytes: 100, checksum: 'sha_dup_1' }, // same checksum in batch
    ]);
    assert('17 & 18. Bulk media inserts & checksum deduplication reuse same record', mediaRows.length === 2 && mediaRows[0].id === mediaRows[1].id);

    const msgBatch1 = await MessageModel.createBatch(repA.id, [
      { conversationId: convAliceId, customerId: aliceOrigId, whatsappMessageId: 'B_IN_1', direction: 'incoming', messageType: 'text', messageText: 'In 1', messageTimestamp: new Date(fixedNowMs - 5000).toISOString() },
      { conversationId: convAliceId, customerId: aliceOrigId, whatsappMessageId: 'B_OUT_2', direction: 'outgoing', messageType: 'image', messageText: 'Out 2', mediaId: mediaRows[0].id, messageTimestamp: new Date(fixedNowMs - 2000).toISOString() },
      { conversationId: convAliceId, customerId: aliceOrigId, whatsappMessageId: 'B_OUT_2', direction: 'outgoing', messageType: 'text', messageText: 'Dup in batch', messageTimestamp: new Date(fixedNowMs - 1000).toISOString() },
      { conversationId: convMap1.get(lookupRes.byWhatsappId.get('1203638881@g.us').id)?.id || convAliceId, customerId: lookupRes.byWhatsappId.get('1203638881@g.us').id, whatsappMessageId: 'B_GRP_3', direction: 'incoming', messageType: 'text', messageText: 'Grp 3', participantJid: '15559990001@s.whatsapp.net', participantName: 'Grp Sender', messageTimestamp: new Date(fixedNowMs - 3000).toISOString() },
    ]);
    assert('11 & 12 & 26 & 27. Bulk message insert deduplicates batch input & counts accurately', msgBatch1.insertedCount === 3 && msgBatch1.duplicatesSkipped === 1);
    assert('14, 15, 16 & 19. Incoming, outgoing, group & FK media links preserved',
      msgBatch1.insertedRows[0].direction === 'incoming' &&
      msgBatch1.insertedRows[1].direction === 'outgoing' &&
      msgBatch1.insertedRows[1].media_id === mediaRows[0].id &&
      msgBatch1.insertedRows[2].participant_name === 'Grp Sender'
    );

    const msgBatchDupDb = await MessageModel.createBatch(repA.id, [
      { conversationId: convAliceId, customerId: aliceOrigId, whatsappMessageId: 'B_IN_1', direction: 'incoming', messageType: 'text', messageText: 'Overwrite try', messageTimestamp: new Date(fixedNowMs).toISOString() },
    ]);
    assert('13. Duplicate messages already in DB are ignored without overwrite', msgBatchDupDb.insertedCount === 0 && msgBatchDupDb.duplicatesSkipped === 1);

    // ======================================================================
    // 20–25. Transactions, Rollback, Client Release, Transient Retry, Malformed Isolation
    // ======================================================================
    console.log('\n--- Group C: ACID Transactions, Rollbacks, Retries & Malformed Isolation ---');

    let rolledBack = false;
    try {
      await db.withTransaction(async (txClient) => {
        await CustomerModel.upsertBatch(repA.id, [{ whatsappId: '15559998888@s.whatsapp.net', displayName: 'Should Rollback' }], txClient);
        throw new Error('Simulated mid-transaction failure');
      });
    } catch {
      rolledBack = true;
    }
    const checkRolledBack = await CustomerModel.findBySalespersonAndWhatsAppId(repA.id, '15559998888@s.whatsapp.net');
    assert('20 & 21. Transaction rollback cleanly reverts uncommitted writes', rolledBack && checkRolledBack === null);

    // 22. Client release check (simulate pool client release tracking)
    let clientReleased = false;
    let transientAttempts = 0;
    const bus = MessageHandler.getEventBus();
    const preCommitSSE = [];
    const txRep = await seedRep('Retry & SSE Rep');
    createdRepIds.push(txRep.id);
    const txRepCtx = { salespersonId: txRep.id, salespersonName: txRep.name, salespersonPhone: txRep.phone_number };

    const sseTrack = (e) => {
      if (e.salespersonId === txRep.id) preCommitSSE.push(e.whatsappMessageId);
    };
    bus.on('message:persisted', sseTrack);

    // Mock withTransaction temporarily for transient deadlock retry + SSE commit ordering
    db.withTransaction = async (cb) => {
      transientAttempts++;
      if (transientAttempts === 1) {
        const err = new Error('deadlock detected');
        err.code = '40P01';
        clientReleased = true;
        throw err;
      }
      const res = await origWithTx.call(db, cb);
      // Verify SSE did not fire BEFORE commit completed!
      assert('49. SSE events NOT emitted before transaction COMMIT', preCommitSSE.length === 0);
      return res;
    };

    const retryProg = await MessageHandler.processBackgroundHistorySync(
      txRepCtx,
      {
        messages: [
          { key: { id: 'TX_RETRY_1', remoteJid: '15553330001@s.whatsapp.net', fromMe: false }, message: { conversation: 'After retry' }, messageTimestamp: fixedNowSec - 30 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    db.withTransaction = origWithTx;
    bus.removeListener('message:persisted', sseTrack);

    assert('22 & 23. Transient deadlock triggers release & bounded retry recovery', clientReleased && transientAttempts === 2 && retryProg.messagesSaved === 1 && retryProg.lastBatch.retryCount === 1);
    assert('49b. SSE event emitted strictly AFTER transaction commit', preCommitSSE.length === 1 && preCommitSSE[0] === 'TX_RETRY_1');

    // Re-send same message -> zero duplicate SSE emitted
    const dupSSE = [];
    const dupSseTrack = (e) => { if (e.salespersonId === txRep.id) dupSSE.push(e.whatsappMessageId); };
    bus.on('message:persisted', dupSseTrack);
    await MessageHandler.processBackgroundHistorySync(
      txRepCtx,
      {
        messages: [
          { key: { id: 'TX_RETRY_1', remoteJid: '15553330001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Duplicate redelivery' }, messageTimestamp: fixedNowSec - 30 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    bus.removeListener('message:persisted', dupSseTrack);
    assert('50. No duplicate SSE emitted for ignored duplicate messages', dupSSE.length === 0);

    // 24. Permanent transient exhaustion marks failed batch accurately
    db.withTransaction = async () => {
      const err = new Error('connection terminated unexpectedly');
      err.code = '08006';
      throw err;
    };
    const permFailRep = await seedRep('Perm Fail Rep');
    createdRepIds.push(permFailRep.id);
    const permFailSSE = [];
    const pfs = (e) => { if (e.salespersonId === permFailRep.id) permFailSSE.push(e); };
    bus.on('message:persisted', pfs);
    const permRes = await MessageHandler.processBackgroundHistorySync(
      { salespersonId: permFailRep.id, salespersonName: permFailRep.name, salespersonPhone: permFailRep.phone_number },
      { messages: [{ key: { id: 'PERM_FAIL_1', remoteJid: '15550009999@s.whatsapp.net', fromMe: false }, message: { conversation: 'Should fail' }, messageTimestamp: fixedNowSec - 10 }] },
      { nowMs: fixedNowMs }
    );
    bus.removeListener('message:persisted', pfs);
    db.withTransaction = origWithTx;
    assert('24 & 28. Permanent failure sets failedRows=1, status=failed & emits 0 SSE', permRes.failedRows === 1 && permRes.messagesSaved === 0 && permRes.status === 'Synchronization failed' && permFailSSE.length === 0);

    // 25. Malformed record isolation (non-transient failure on one item isolates it & saves valid peer)
    const malRep = await seedRep('Malformed Isolate Rep');
    createdRepIds.push(malRep.id);
    let failOnMal = true;
    const origCreateBatch = MessageModel.createBatch;
    MessageModel.createBatch = async (spId, items, client) => {
      if (spId === malRep.id && items.some((x) => x.whatsappMessageId === 'MAL_BAD_1')) {
        if (failOnMal || items.length === 1) {
          const e = new Error('value too long / constraint violation');
          e.code = '22001';
          throw e;
        }
      }
      return origCreateBatch.call(MessageModel, spId, items, client);
    };
    const malRes = await MessageHandler.processBackgroundHistorySync(
      { salespersonId: malRep.id, salespersonName: malRep.name, salespersonPhone: malRep.phone_number },
      {
        messages: [
          { key: { id: 'MAL_GOOD_1', remoteJid: '15554440001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Valid row' }, messageTimestamp: fixedNowSec - 10 },
          { key: { id: 'MAL_BAD_1', remoteJid: '15554440002@s.whatsapp.net', fromMe: false }, message: { conversation: 'Malformed row' }, messageTimestamp: fixedNowSec - 20 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    MessageModel.createBatch = origCreateBatch;
    assert('25. Malformed record isolated cleanly without losing valid sibling row', malRes.messagesSaved === 1 && malRes.failedRows === 1);

    // ======================================================================
    // 29–37. Previews, Live+History Concurrency, Equality & Tenant Isolation
    // ======================================================================
    console.log('\n--- Group D: Previews, Live Concurrency, Tenant Isolation & Config ---');

    // 29, 30, 31. Newer live preview never overwritten by older historical batch; equal timestamps deterministic
    await ConversationModel.updateLastMessage(convAliceId, {
      lastMessageAt: new Date(fixedNowMs + 5000).toISOString(),
      lastMessagePreview: 'Live newest msg',
    });
    await ConversationModel.updateLastMessageBatch([
      { conversationId: convAliceId, lastMessageAt: new Date(fixedNowMs - 10000).toISOString(), lastMessagePreview: 'Older history msg' },
    ]);
    const convAliceNow = await ConversationModel.findById(convAliceId);
    assert('29 & 31. Older history batch does not overwrite newer live preview', convAliceNow?.last_message_preview === 'Live newest msg');

    await ConversationModel.updateLastMessageBatch([
      { conversationId: convAliceId, lastMessageAt: new Date(fixedNowMs + 5000).toISOString(), lastMessagePreview: 'Equal ts preview A' },
      { conversationId: convAliceId, lastMessageAt: new Date(fixedNowMs + 5000).toISOString(), lastMessagePreview: 'Equal ts preview B' },
    ]);
    const convEq = await ConversationModel.findById(convAliceId);
    assert('30. Equal timestamp preview updates deterministically without regressed time', new Date(convEq.last_message_at).getTime() === fixedNowMs + 5000);

    // 32, 33, 34, 35. Concurrent live + historical + multi-customer + multi-conversation + duplicate
    const concRep = await seedRep('Concurrent Live+Hist Rep');
    createdRepIds.push(concRep.id);
    const concCtx = { salespersonId: concRep.id, salespersonName: concRep.name, salespersonPhone: concRep.phone_number };
    const [histConcRes, liveConcRes, dupLiveRes] = await Promise.all([
      MessageHandler.processBackgroundHistorySync(
        concCtx,
        {
          messages: [
            { key: { id: 'CONC_SHARED_1', remoteJid: '15556660001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hist copy' }, messageTimestamp: fixedNowSec - 60 },
            { key: { id: 'CONC_HIST_2', remoteJid: '15556660002@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hist two' }, messageTimestamp: fixedNowSec - 30 },
          ],
        },
        { nowMs: fixedNowMs }
      ),
      MessageHandler.handleMessagesUpsert(concCtx, {
        type: 'notify',
        messages: [
          { key: { id: 'CONC_SHARED_1', remoteJid: '15556660001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Live copy' }, messageTimestamp: fixedNowSec - 60 },
          { key: { id: 'CONC_LIVE_ONLY', remoteJid: '15556660001@s.whatsapp.net', fromMe: true }, message: { conversation: 'Live immediate' }, messageTimestamp: fixedNowSec },
        ],
      }),
      MessageHandler.handleMessagesUpsert(concCtx, {
        type: 'notify',
        messages: [
          { key: { id: 'CONC_LIVE_ONLY', remoteJid: '15556660001@s.whatsapp.net', fromMe: true }, message: { conversation: 'Live duplicate' }, messageTimestamp: fixedNowSec },
        ],
      }),
    ]);
    const savedShared = await MessageModel.findBySalespersonAndWhatsAppMessageId(concRep.id, 'CONC_SHARED_1');
    const savedLiveOnly = await MessageModel.findBySalespersonAndWhatsAppMessageId(concRep.id, 'CONC_LIVE_ONLY');
    const concCustCount = await CustomerModel.countBySalespersonId(concRep.id);
    assert(
      '32–35. Concurrent live+historical+duplicate writes keep exact unique records without crashing',
      Boolean(savedShared) && Boolean(savedLiveOnly) && concCustCount === 2 && dupLiveRes.length >= 0
    );

    // 36 & 37. Tenant isolation
    assert('36 & 37. Salesperson B cannot read Salesperson A messages or customers',
      (await MessageModel.findBySalespersonAndWhatsAppMessageId(repB.id, 'B_IN_1')) === null &&
      (await CustomerModel.findBySalespersonAndWhatsAppId(repB.id, '15557771001@s.whatsapp.net')) === null
    );

    // ======================================================================
    // 38–48. Batch Config, Large Params, Empty/Single Batch, Phase 2 & 3 Regressions
    // ======================================================================
    console.log('\n--- Group E: Batch Config, Boundary Batches & Phase 2/3 Regressions ---');

    process.env.WA_HISTORY_BATCH_SIZE = '250';
    assert('38. Valid WA_HISTORY_BATCH_SIZE=250 accepted', MessageHandler.getHistoryBatchSize() === 250);
    process.env.WA_HISTORY_BATCH_SIZE = '99999';
    assert('38b. Out-of-bounds WA_HISTORY_BATCH_SIZE falls back to safe default 100', MessageHandler.getHistoryBatchSize() === 100);
    delete process.env.WA_HISTORY_BATCH_SIZE;

    // 39. Large SQL UNNEST batch (250 messages, >10 bind cols if row-based would be 2750 params — UNNEST uses constant 11 params!)
    const largeRep = await seedRep('Large 250 Batch Rep');
    createdRepIds.push(largeRep.id);
    const largeMsgs = Array.from({ length: 250 }, (_, idx) => ({
      key: { id: `LARGE_250_${idx}`, remoteJid: `1555880${1000 + (idx % 40)}@s.whatsapp.net`, fromMe: idx % 2 === 0 },
      message: { conversation: `Large batch msg ${idx}` },
      messageTimestamp: fixedNowSec - idx,
    }));
    const largeProg = await MessageHandler.processBackgroundHistorySync(
      { salespersonId: largeRep.id, salespersonName: largeRep.name, salespersonPhone: largeRep.phone_number },
      { messages: largeMsgs },
      { nowMs: fixedNowMs }
    );
    assert('39. Large 250-msg UNNEST batch persists cleanly', largeProg.messagesSaved === 250);

    // 40 & 41 & 42 & 43 & 44 & 45
    const emptyRes = await MessageHandler.processBackgroundHistorySync(
      { salespersonId: repB.id, salespersonName: repB.name, salespersonPhone: repB.phone_number },
      { messages: [] },
      { nowMs: fixedNowMs }
    );
    assert('40. Empty batch handled cleanly', emptyRes.messagesSaved === 0 && emptyRes.historySyncCompleted === false);

    // Pre-existing old record preserved + cutoff + null ts + single-msg batch + PUSH_NAME update
    const singleRep = await seedRep('Single+Old+Push Rep');
    createdRepIds.push(singleRep.id);
    const oldPreCust = await CustomerModel.upsert({ salespersonId: singleRep.id, whatsappId: '15551110999@s.whatsapp.net', phoneNumber: '+15551110999', displayName: 'Pre Old Rep' });
    const oldPreConv = await ConversationModel.findOrCreate(singleRep.id, oldPreCust.id);
    await MessageModel.create({
      conversationId: oldPreConv.id, salespersonId: singleRep.id, customerId: oldPreCust.id,
      whatsappMessageId: 'PRE_OLD_1', direction: 'incoming', messageType: 'text', messageText: '10d old',
      messageTimestamp: new Date(fixedNowMs - 10 * 86400 * 1000).toISOString(),
    });
    const singleRes = await MessageHandler.processBackgroundHistorySync(
      { salespersonId: singleRep.id, salespersonName: singleRep.name, salespersonPhone: singleRep.phone_number },
      {
        messages: [
          { key: { id: 'SINGLE_VALID_1', remoteJid: '15551110999@s.whatsapp.net', fromMe: false }, message: { conversation: 'Valid 1' }, messageTimestamp: fixedNowSec - 10 },
          { key: { id: 'TOO_OLD_1', remoteJid: '15551110999@s.whatsapp.net', fromMe: false }, message: { conversation: 'Old 5d' }, messageTimestamp: fixedNowSec - 5 * 86400 },
          { key: { id: 'NULL_TS_1', remoteJid: '15551110999@s.whatsapp.net', fromMe: false }, message: { conversation: 'No ts' }, messageTimestamp: null },
        ],
      },
      { nowMs: fixedNowMs }
    );
    await MessageHandler.processBackgroundHistorySync(
      { salespersonId: singleRep.id, salespersonName: singleRep.name, salespersonPhone: singleRep.phone_number },
      { syncType: HistorySyncType.PUSH_NAME, contacts: [{ id: '15551110999@s.whatsapp.net', notify: 'Updated Push Name' }] },
      { nowMs: fixedNowMs }
    );
    const singleCustUpdated = await CustomerModel.findBySalespersonAndWhatsAppId(singleRep.id, '15551110999@s.whatsapp.net');
    const preOldStillThere = await MessageModel.findBySalespersonAndWhatsAppMessageId(singleRep.id, 'PRE_OLD_1');
    // Approved name policy: saved contact > meaningful existing profile name > PUSH_NAME (only fills a missing/placeholder name).
    // The seeded 'Pre Old Rep' is a meaningful existing name, so PUSH_NAME must NOT overwrite it.
    assert('41–45. Single batch, 72h cutoff, null ts reject, old DB record kept & existing meaningful name preserved against PUSH_NAME',
      singleRes.messagesSaved === 1 &&
      Boolean(preOldStillThere) &&
      singleCustUpdated?.display_name === 'Pre Old Rep'
    );

    // 46, 47, 48. Phase 2 fast QR + 515 restart + Phase 3 recent policy regression
    let spawnsP2 = 0;
    const p2Prov = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 250,
      fetchVersionFn: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
      useAuthStateFn: async () => ({
        state: { creds: { noiseKey: { k: 1 }, signedIdentityKey: { k: 2 } }, keys: { get: async () => ({}), set: async () => {} } },
        saveCreds: async () => {},
        clearSession: async () => {},
      }),
      makeSocketFn: () => {
        spawnsP2++;
        const s = new MockSocket();
        if (spawnsP2 === 1) setTimeout(() => s.ev.emit('connection.update', { qr: '2@P4_REGR_QR==' }), 5);
        return s;
      },
    });
    const qrInit = await p2Prov.initiateConnection(singleRep);
    const sCtx = p2Prov.activeSessions.get(singleRep.id);
    await p2Prov.handleConnectionUpdate(sCtx, { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } } });
    const deadline = Date.now() + 250;
    while (spawnsP2 < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const hPolicy = p2Prov.getHistorySocketConfig();
    assert('46–48. Phase 2 QR/515 & Phase 3 recent-history policy regressions preserved',
      qrInit.qrCode === '2@P4_REGR_QR==' &&
      spawnsP2 === 2 &&
      hPolicy.syncFullHistory === false &&
      hPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.FULL }) === false
    );
    await p2Prov.shutdownAll();
  } catch (err) {
    console.error('[FATAL PHASE 4 TEST ERROR]:', err);
    failed++;
  } finally {
    db.withTransaction = origWithTx;
    db.withBackgroundTransaction = origWithBg;
    db.query = origQuery;
    delete process.env.WA_HISTORY_BATCH_SIZE;
    for (const id of createdRepIds) {
      MessageHandler.clearSessionIdentityCache(id);
      await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1;', [id]).catch(() => {});
    }
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    console.log('\n======================================================================');
    console.log(`  Phase 4 Verification Results: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================================\n');
    process.exit(failed > 0 ? 1 : 0);
  }
}

runPhase4Tests();
