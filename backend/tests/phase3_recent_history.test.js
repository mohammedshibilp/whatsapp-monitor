// Phase 3 history-policy suite: exercises full history volume, so the first-connection customer limit is disabled here.
process.env.WA_INITIAL_CUSTOMER_LIMIT = process.env.WA_INITIAL_CUSTOMER_LIMIT || "0";
/**
 * Phase 3 Verification Suite: Restricted 72-Hour WhatsApp History Synchronization
 *
 * Strictly labeled MOCKED + IN-MEMORY STORE integration suite (local Postgres unavailable on localhost:5432).
 * Verifies all 40 scenarios required by Phase 3 Task 12.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const baileys = require('@whiskeysockets/baileys');

const config = require('../src/config/env');
const db = require('../src/config/db');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const MediaModel = require('../src/models/mediaModel');
const MediaService = require('../src/services/media/mediaService');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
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

async function seedRep(name = 'Phase3 Rep') {
  const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`;
  return SalespersonModel.create({ name, phoneNumber: phone });
}

async function runPhase3Tests() {
  console.log('\n======================================================================');
  console.log('  Phase 3 Verification Suite: Restricted 72-Hour History Sync');
  console.log('  (Mocked Baileys + In-Memory Store — Live Postgres Blocked Locally)');
  console.log('======================================================================\n');

  await db.testConnection();
  const createdRepIds = [];
  const tempRoot = path.resolve(__dirname, '../storage/test_phase3_sessions');

  const origEnvMode = process.env.WA_HISTORY_SYNC_MODE;
  const origEnvHours = process.env.WA_HISTORY_SYNC_HOURS;

  try {
    // ======================================================================
    // 1–4. History Policy Configuration & HistorySyncType Filtering
    // ======================================================================
    console.log('--- Group A: History Sync Policy & Payload Types ---');
    delete process.env.WA_HISTORY_SYNC_MODE;
    delete process.env.WA_HISTORY_SYNC_HOURS;

    const recentProvider = new BaileysWhatsAppProvider();
    const recentPolicy = recentProvider.getHistorySocketConfig();
    assert('1. Default history mode is "recent" with 72h window', MessageHandler.getHistorySyncMode() === 'recent' && MessageHandler.getHistorySyncHours() === 72);
    assert('1b. Recent mode sets syncFullHistory: false', recentPolicy.syncFullHistory === false && recentPolicy.mode === 'recent');

    const compatProvider = new BaileysWhatsAppProvider({ historySyncMode: 'compatibility' });
    const compatPolicy = compatProvider.getHistorySocketConfig();
    assert('2. Compatibility mode sets syncFullHistory: true', compatPolicy.syncFullHistory === true && compatPolicy.mode === 'compatibility');

    assert(
      '3. Recent mode accepts INITIAL_BOOTSTRAP, RECENT, PUSH_NAME, NON_BLOCKING_DATA',
      recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.INITIAL_BOOTSTRAP }) === true &&
        recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.RECENT }) === true &&
        recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.PUSH_NAME }) === true &&
        recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.NON_BLOCKING_DATA }) === true
    );
    assert(
      '4. Recent mode rejects INITIAL_STATUS_V3, FULL, ON_DEMAND',
      recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.INITIAL_STATUS_V3 }) === false &&
        recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.FULL }) === false &&
        recentPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.ON_DEMAND }) === false
    );
    assert(
      '4b. Compatibility mode still rejects INITIAL_STATUS_V3 while accepting FULL/ON_DEMAND',
      compatPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.INITIAL_STATUS_V3 }) === false &&
        compatPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.FULL }) === true &&
        compatPolicy.shouldSyncHistoryMessage({ syncType: HistorySyncType.ON_DEMAND }) === true
    );

    // ======================================================================
    // 5–14. Timestamp Parsing & Exact 72-Hour Controlled Clock Cutoff
    // ======================================================================
    console.log('\n--- Group B: Timestamp Normalization & 72h Boundary (Controlled Clock) ---');
    const fixedNowMs = Date.UTC(2026, 11, 4, 12, 0, 0); // 2026-12-04T12:00:00Z
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    const cutoffMs = fixedNowMs - 72 * 60 * 60 * 1000;
    const cutoffSec = Math.floor(cutoffMs / 1000);

    assert('5. Parses Unix seconds to ms', MessageHandler.parseHistoricalTimestampMs(fixedNowSec, { nowMs: fixedNowMs }) === fixedNowMs);
    assert('6. Parses Unix ms accurately', MessageHandler.parseHistoricalTimestampMs(fixedNowMs - 5000, { nowMs: fixedNowMs }) === fixedNowMs - 5000);
    const longMock = { low: fixedNowSec >>> 0, high: 0, unsigned: true, toNumber: () => fixedNowSec };
    assert('7. Parses Protobuf Long (.toNumber) accurately', MessageHandler.parseHistoricalTimestampMs(longMock, { nowMs: fixedNowMs }) === fixedNowMs);
    const plainLongObj = { low: fixedNowSec >>> 0, high: 0, unsigned: true };
    assert('7b. Parses plain serialized Long {low,high} accurately', MessageHandler.parseHistoricalTimestampMs(plainLongObj, { nowMs: fixedNowMs }) === fixedNowMs);
    assert('8. Parses numeric string timestamp', MessageHandler.parseHistoricalTimestampMs(String(fixedNowSec), { nowMs: fixedNowMs }) === fixedNowMs);
    assert(
      '9. Rejects missing timestamps (null/undefined/empty/0) as null instead of Date.now()',
      MessageHandler.parseHistoricalTimestampMs(null, { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs(undefined, { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs('', { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs(0, { nowMs: fixedNowMs }) === null
    );
    assert(
      '10. Rejects invalid timestamps (NaN, alpha, negative, year-1970 junk)',
      MessageHandler.parseHistoricalTimestampMs('not-a-ts', { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs(-100, { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs(123, { nowMs: fixedNowMs }) === null &&
        MessageHandler.parseHistoricalTimestampMs({ low: -1, high: -1, unsigned: false }, { nowMs: fixedNowMs }) === null
    );
    const farFutureSec = Math.floor(Date.UTC(2035, 0, 1) / 1000);
    assert('11. Rejects unreasonable far-future timestamps cleanly', MessageHandler.parseHistoricalTimestampMs(farFutureSec, { nowMs: fixedNowMs }) === null);

    const repCut = await seedRep('Cutoff Boundary Rep');
    createdRepIds.push(repCut.id);
    const repCutCtx = { salespersonId: repCut.id, salespersonName: repCut.name, salespersonPhone: repCut.phone_number };

    await MessageHandler.processBackgroundHistorySync(
      repCutCtx,
      {
        messages: [
          { key: { id: 'MSG_EXACT_72H', remoteJid: '15551110001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Exact cutoff' }, messageTimestamp: cutoffSec },
          { key: { id: 'MSG_OLDER_72H', remoteJid: '15551110001@s.whatsapp.net', fromMe: false }, message: { conversation: '1s too old' }, messageTimestamp: cutoffSec - 1 },
          { key: { id: 'MSG_NEWER_72H', remoteJid: '15551110001@s.whatsapp.net', fromMe: false }, message: { conversation: '1s inside' }, messageTimestamp: cutoffSec + 1 },
          { key: { id: 'MSG_NULL_TS', remoteJid: '15551110001@s.whatsapp.net', fromMe: false }, message: { conversation: 'Null ts' }, messageTimestamp: null },
        ],
      },
      { nowMs: fixedNowMs }
    );

    const exactSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(repCut.id, 'MSG_EXACT_72H');
    const olderSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(repCut.id, 'MSG_OLDER_72H');
    const newerSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(repCut.id, 'MSG_NEWER_72H');
    const nullSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(repCut.id, 'MSG_NULL_TS');

    assert('12. Message at exact 72-hour cutoff IS included', Boolean(exactSaved));
    assert('13. Message older than 72 hours (cutoff - 1s) IS excluded', olderSaved === null);
    assert('14. Message newer than cutoff IS included (and null ts rejected)', Boolean(newerSaved) && nullSaved === null);

    // ======================================================================
    // 15–21. Empty / Old-Only / Unrelated Contacts -> Zero DB Writes & Zero Media Ops
    // ======================================================================
    console.log('\n--- Group C: Zero Unnecessary DB/Media Ops on Excluded History ---');
    const repEmpty = await seedRep('Zero Ops Rep');
    createdRepIds.push(repEmpty.id);
    const repEmptyCtx = { salespersonId: repEmpty.id, salespersonName: repEmpty.name, salespersonPhone: repEmpty.phone_number };

    const emptyProg = await MessageHandler.processBackgroundHistorySync(repEmptyCtx, { messages: [], chats: [], contacts: [] }, { nowMs: fixedNowMs });
    assert('15. Empty history payload completes cleanly without error & does not mark full sync complete', emptyProg.status === 'No recent messages (partial)' && emptyProg.historySyncCompleted === false);

    // Spy DB & media calls
    let custUpserts = 0;
    let convCreates = 0;
    let msgCreates = 0;
    let mediaCreates = 0;
    let mediaDownloads = 0;
    const origCustUpsert = CustomerModel.upsert;
    const origCustUpsertBatch = CustomerModel.upsertBatch;
    const origConvFindOrCreate = ConversationModel.findOrCreate;
    const origConvFindOrCreateBatch = ConversationModel.findOrCreateBatch;
    const origMsgCreate = MessageModel.create;
    const origMsgCreateBatch = MessageModel.createBatch;
    const origMediaCreate = MediaModel.create;
    const origMediaCreateBatch = MediaModel.createBatch;
    const origDownloadMedia = MediaService.downloadBaileysMedia;

    CustomerModel.upsert = async (arg) => { custUpserts++; return origCustUpsert.call(CustomerModel, arg); };
    CustomerModel.upsertBatch = async (spId, entries, cl) => { custUpserts += entries.length; return origCustUpsertBatch.call(CustomerModel, spId, entries, cl); };
    ConversationModel.findOrCreate = async (a, b) => { convCreates++; return origConvFindOrCreate.call(ConversationModel, a, b); };
    ConversationModel.findOrCreateBatch = async (spId, cids, cl) => { convCreates += cids.length; return origConvFindOrCreateBatch.call(ConversationModel, spId, cids, cl); };
    MessageModel.create = async (arg) => { msgCreates++; return origMsgCreate.call(MessageModel, arg); };
    MessageModel.createBatch = async (spId, items, cl) => { const r = await origMsgCreateBatch.call(MessageModel, spId, items, cl); msgCreates += r.insertedCount; return r; };
    MediaModel.create = async (arg) => { mediaCreates++; return origMediaCreate.call(MediaModel, arg); };
    MediaModel.createBatch = async (items, cl) => { mediaCreates += items.length; return origMediaCreateBatch.call(MediaModel, items, cl); };
    MediaService.downloadBaileysMedia = async (...args) => { mediaDownloads++; return origDownloadMedia.apply(MediaService, args); };

    const manyContacts = Array.from({ length: 250 }, (_, i) => ({ id: `1666000${1000 + i}@s.whatsapp.net`, name: `Old Contact ${i}` }));
    const manyChats = Array.from({ length: 250 }, (_, i) => ({ id: `1666000${1000 + i}@s.whatsapp.net`, name: `Old Chat ${i}` }));
    const oldMediaMessages = Array.from({ length: 20 }, (_, i) => ({
      key: { id: `OLD_MEDIA_${i}`, remoteJid: `1666000${1000 + i}@s.whatsapp.net`, fromMe: false },
      message: { imageMessage: { caption: 'Old photo', mimetype: 'image/jpeg', url: 'https://example.com/old.jpg', mediaKey: Buffer.from('abc') } },
      messageTimestamp: cutoffSec - 86400 - i,
    }));

    await MessageHandler.processBackgroundHistorySync(
      repEmptyCtx,
      { messages: oldMediaMessages, contacts: manyContacts, chats: manyChats, syncType: HistorySyncType.RECENT, progress: 50 },
      { nowMs: fixedNowMs }
    );

    assert('16 & 18. History containing only old messages performs ZERO message inserts', msgCreates === 0);
    assert('19. Old-only history creates ZERO unrelated customers', custUpserts === 0);
    assert('20. Old-only history creates ZERO unrelated conversations', convCreates === 0);
    assert('21. Old excluded historical media performs ZERO media metadata inserts or downloads', mediaCreates === 0 && mediaDownloads === 0);

    // 17. Large history mostly unrelated contacts: 2 eligible msgs + 500 unrelated contacts
    custUpserts = 0; convCreates = 0; msgCreates = 0; mediaCreates = 0;
    const mixedContacts = [
      { id: '17770001111@s.whatsapp.net', name: 'Active Alice' },
      ...manyContacts,
    ];
    await MessageHandler.processBackgroundHistorySync(
      repEmptyCtx,
      {
        contacts: mixedContacts,
        chats: [{ id: '17770001111@s.whatsapp.net', name: 'Active Alice' }, ...manyChats],
        messages: [
          { key: { id: 'ELIG_1', remoteJid: '17770001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Recent 1' }, messageTimestamp: fixedNowSec - 60 },
          ...oldMediaMessages,
        ],
      },
      { nowMs: fixedNowMs }
    );
    CustomerModel.upsert = origCustUpsert;
    CustomerModel.upsertBatch = origCustUpsertBatch;
    ConversationModel.findOrCreate = origConvFindOrCreate;
    ConversationModel.findOrCreateBatch = origConvFindOrCreateBatch;
    MessageModel.create = origMsgCreate;
    MessageModel.createBatch = origMsgCreateBatch;
    MediaModel.create = origMediaCreate;
    MediaModel.createBatch = origMediaCreateBatch;
    MediaService.downloadBaileysMedia = origDownloadMedia;

    const totalCustForRepEmpty = await CustomerModel.countBySalespersonId(repEmpty.id);
    assert('17. Mostly-unrelated chunk persists ONLY relevant customer (1 customer, not 251)', totalCustForRepEmpty === 1 && msgCreates === 1);

    // ======================================================================
    // 22–27. Metadata-Only PUSH_NAME, Split Order, LID, Name Preservation, Groups
    // ======================================================================
    console.log('\n--- Group D: Identity Resolution, Split Events & Groups ---');
    const repId = await seedRep('Identity Split Rep');
    createdRepIds.push(repId.id);
    const repIdCtx = { salespersonId: repId.id, salespersonName: repId.name, salespersonPhone: repId.phone_number };

    // 23. Contact metadata delivered BEFORE message event (must cache without creating unrelated rows!)
    await MessageHandler.processBackgroundHistorySync(
      repIdCtx,
      {
        syncType: HistorySyncType.PUSH_NAME,
        contacts: [
          { id: '18880001111@s.whatsapp.net', notify: 'Pre-Loaded Sarah' },
          { id: '18889999999@s.whatsapp.net', notify: 'Unrelated Nobody' },
        ],
      },
      { nowMs: fixedNowMs }
    );
    assert('22 & 23. Metadata-only PUSH_NAME creates 0 rows for unrelated contacts', (await CustomerModel.countBySalespersonId(repId.id)) === 0);

    // Now message arrives WITHOUT pushName for 18880001111 -> should pick up Pre-Loaded Sarah!
    await MessageHandler.processBackgroundHistorySync(
      repIdCtx,
      {
        messages: [
          { key: { id: 'SPLIT_BEFORE_MSG', remoteJid: '18880001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hi there' }, messageTimestamp: fixedNowSec - 120 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    const sarahCust = await CustomerModel.findBySalespersonAndWhatsAppId(repId.id, '18880001111@s.whatsapp.net');
    assert('23b. Contact metadata delivered BEFORE message resolved real name "Pre-Loaded Sarah"', sarahCust?.display_name === 'Pre-Loaded Sarah');

    // 24. Message arrives FIRST with LID & no name, THEN PUSH_NAME + LID mapping arrives AFTER!
    await MessageHandler.processBackgroundHistorySync(
      repIdCtx,
      {
        lidPnMappings: [{ lid: '999000111@lid', pn: '18880002222@s.whatsapp.net' }],
        messages: [
          { key: { id: 'LID_HIST_MSG', remoteJid: '999000111@lid', fromMe: false }, message: { conversation: 'From LID user' }, messageTimestamp: fixedNowSec - 90 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    const mappedPnCheck = await CustomerModel.findPhoneJidByLid(repId.id, '999000111@lid');
    assert('25. LID-to-phone mapping persisted for eligible LID message', mappedPnCheck === '18880002222@s.whatsapp.net');

    await MessageHandler.processBackgroundHistorySync(
      repIdCtx,
      {
        syncType: HistorySyncType.PUSH_NAME,
        contacts: [{ id: '999000111@lid', notify: 'Post-Loaded David', lid: '999000111@lid', phoneNumber: '18880002222@s.whatsapp.net' }],
      },
      { nowMs: fixedNowMs }
    );
    const davidCust = await CustomerModel.findBySalespersonAndWhatsAppId(repId.id, '999000111@lid');
    assert('24. Contact metadata delivered AFTER message updates existing customer name', davidCust?.display_name === 'Post-Loaded David');

    // 26. Existing customer name preservation (raw phone or JID never overwrites real name)
    await CustomerModel.upsert({
      salespersonId: repId.id,
      whatsappId: '18880001111@s.whatsapp.net',
      phoneNumber: '+18880001111',
      displayName: '+18880001111',
      contactType: 'individual',
    });
    const sarahAfterBadName = await CustomerModel.findBySalespersonAndWhatsAppId(repId.id, '18880001111@s.whatsapp.net');
    assert('26. Existing customer real name preserved against raw phone/JID overwrite', sarahAfterBadName?.display_name === 'Pre-Loaded Sarah');

    // 27. Group conversation handling
    await MessageHandler.processBackgroundHistorySync(
      repIdCtx,
      {
        chats: [{ id: '1203630999@g.us', name: 'Sales VIP Group' }],
        messages: [
          {
            key: { id: 'GRP_MSG_1', remoteJid: '1203630999@g.us', fromMe: false, participant: '18880003333@s.whatsapp.net' },
            message: { conversation: 'Group update' },
            messageTimestamp: fixedNowSec - 30,
            pushName: 'Group Sender',
          },
        ],
      },
      { nowMs: fixedNowMs }
    );
    const grpCust = await CustomerModel.findBySalespersonAndWhatsAppId(repId.id, '1203630999@g.us');
    const grpMsg = await MessageModel.findBySalespersonAndWhatsAppMessageId(repId.id, 'GRP_MSG_1');
    assert('27. Group conversation preserves group subject & participant info', grpCust?.group_subject === 'Sales VIP Group' && grpMsg?.participant_name === 'Group Sender');

    // ======================================================================
    // 28–35. Newest-First, Dedup, Preview Protection, Live Msgs, Recovery, Retention, Isolation
    // ======================================================================
    console.log('\n--- Group E: Ordering, Previews, Live Immunity & Multi-Rep Isolation ---');
    const repOrd = await seedRep('Order Preview Rep');
    const repIso = await seedRep('Isolation Rep B');
    createdRepIds.push(repOrd.id, repIso.id);
    const repOrdCtx = { salespersonId: repOrd.id, salespersonName: repOrd.name, salespersonPhone: repOrd.phone_number };
    const repIsoCtx = { salespersonId: repIso.id, salespersonName: repIso.name, salespersonPhone: repIso.phone_number };

    // Pre-insert an existing older DB record (>72h) to confirm 34: zero deletion of older existing records!
    const oldCustPre = await CustomerModel.upsert({ salespersonId: repOrd.id, whatsappId: '19990001111@s.whatsapp.net', phoneNumber: '+19990001111', displayName: 'Legacy Customer' });
    const oldConvPre = await ConversationModel.findOrCreate(repOrd.id, oldCustPre.id);
    await MessageModel.create({
      conversationId: oldConvPre.id,
      salespersonId: repOrd.id,
      customerId: oldCustPre.id,
      whatsappMessageId: 'EXISTING_10_DAYS_AGO',
      direction: 'incoming',
      messageType: 'text',
      messageText: 'Older preserved DB record',
      messageTimestamp: new Date(fixedNowMs - 10 * 86400 * 1000).toISOString(),
    });

    const persistedOrder = [];
    const orderBusListener = (evt) => {
      if (evt.salespersonId === repOrd.id && evt.whatsappMessageId?.startsWith('ORD_')) {
        persistedOrder.push(evt.whatsappMessageId);
      }
    };
    MessageHandler.getEventBus().on('message:persisted', orderBusListener);

    await MessageHandler.processBackgroundHistorySync(
      repOrdCtx,
      {
        messages: [
          { key: { id: 'ORD_OLDEST_IN_72H', remoteJid: '19990001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Oldest in window' }, messageTimestamp: fixedNowSec - 3600 },
          { key: { id: 'ORD_NEWEST_IN_72H', remoteJid: '19990001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Newest preview!' }, messageTimestamp: fixedNowSec - 10 },
          { key: { id: 'ORD_NEWEST_IN_72H', remoteJid: '19990001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Newest preview!' }, messageTimestamp: fixedNowSec - 10 },
        ],
      },
      { nowMs: fixedNowMs }
    );
    MessageHandler.getEventBus().removeListener('message:persisted', orderBusListener);

    const convAfterOrder = await ConversationModel.findById(oldConvPre.id);
    assert('28. Historical messages persisted newest-first', persistedOrder[0] === 'ORD_NEWEST_IN_72H' && persistedOrder[1] === 'ORD_OLDEST_IN_72H', persistedOrder.join(','));
    assert('29. Duplicate historical message IDs prevented cleanly', persistedOrder.length === 2);
    assert('30. Older historical message did NOT overwrite newer conversation preview', convAfterOrder?.last_message_preview === 'Newest preview!');

    // 31 & 32 & 33. Live incoming/outgoing & offline/reconnect recovery never filtered by 72h cutoff
    await MessageHandler.handleMessagesUpsert(repOrdCtx, {
      type: 'notify',
      messages: [
        { key: { id: 'LIVE_IN_RECOVERY', remoteJid: '19990001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Incoming live/offline' }, messageTimestamp: fixedNowSec - 5 * 86400 },
        { key: { id: 'LIVE_OUT_CURRENT', remoteJid: '19990001111@s.whatsapp.net', fromMe: true }, message: { conversation: 'Outgoing live' }, messageTimestamp: fixedNowSec },
      ],
    });
    const liveIn = await MessageModel.findBySalespersonAndWhatsAppMessageId(repOrd.id, 'LIVE_IN_RECOVERY');
    const liveOut = await MessageModel.findBySalespersonAndWhatsAppMessageId(repOrd.id, 'LIVE_OUT_CURRENT');
    const olderPreserved = await MessageModel.findBySalespersonAndWhatsAppMessageId(repOrd.id, 'EXISTING_10_DAYS_AGO');
    assert('31 & 33. Live incoming & offline recovery persisted regardless of age', Boolean(liveIn) && liveIn.direction === 'incoming');
    assert('32. Live outgoing message persisted intact', Boolean(liveOut) && liveOut.direction === 'outgoing');
    assert('34. Existing older database records preserved (no auto deletion)', Boolean(olderPreserved));

    // 35. Multiple salesperson isolation
    const crossRepMsg = await MessageModel.findBySalespersonAndWhatsAppMessageId(repIso.id, 'ORD_NEWEST_IN_72H');
    assert('35. Salesperson isolation strictly prevents cross-tenant leakage', crossRepMsg === null);

    // ======================================================================
    // 36–40. Phase 2 Regressions & Honest Partial/Complete Sync Status
    // ======================================================================
    console.log('\n--- Group F: Phase 2 Connection Regressions & Sync Completion Semantics ---');
    const repP2 = await seedRep('Phase2+3 Regression Rep');
    createdRepIds.push(repP2.id);

    let credsSavedOnRestart = false;
    let spawnCountP2 = 0;
    const p2Provider = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 150,
      useSharedVersionCache: false,
      fetchVersionFn: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
      useAuthStateFn: async (_dir, _k, spId) => ({
        state: { creds: { noiseKey: { k: 1 }, signedIdentityKey: { k: 2 } }, keys: { get: async () => ({}), set: async () => {} } },
        saveCreds: async () => { credsSavedOnRestart = true; },
        clearSession: async () => {},
      }),
      makeSocketFn: () => {
        spawnCountP2++;
        const s = new MockSocket();
        if (spawnCountP2 === 1) {
          setTimeout(() => s.ev.emit('connection.update', { qr: '2@P3_FAST_QR==' }), 10);
        }
        return s;
      },
    });

    const p2Conn = await p2Provider.initiateConnection(repP2);
    assert('36. Phase 2 fast QR pairing regression preserved', p2Conn.status === 'Waiting for QR Scan' && p2Conn.qrCode === '2@P3_FAST_QR==');

    const p2Ctx = p2Provider.activeSessions.get(repP2.id);
    const oldSock = p2Ctx.socket;
    await p2Provider.handleConnectionUpdate(p2Ctx, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert('37 & 38. Phase 2 fast 515 restart + pre-restart creds persistence preserved', spawnCountP2 === 2 && credsSavedOnRestart === true && p2Ctx.reconnectAttempts === 0);

    // 39. Stale socket guard regression
    await p2Provider.handleConnectionUpdate(p2Ctx, { connection: 'open' });
    await p2Provider.handleConnectionUpdate(p2Ctx, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }, { socket: oldSock, generation: 1 });
    assert('39. Phase 2 stale socket protection regression preserved', p2Ctx.status === 'Connected');
    await p2Provider.shutdownAll();

    // 40. Accurate partial vs complete sync status (bootstrap chunk stays partial; RECENT progress=100 marks completed)
    const repStatus = await seedRep('Sync Status Accuracy Rep');
    createdRepIds.push(repStatus.id);
    const repStatusCtx = { salespersonId: repStatus.id, salespersonName: repStatus.name, salespersonPhone: repStatus.phone_number };

    const bootstrapProg = await MessageHandler.processBackgroundHistorySync(
      repStatusCtx,
      {
        syncType: HistorySyncType.INITIAL_BOOTSTRAP,
        progress: 100,
        messages: [{ key: { id: 'BOOT_1', remoteJid: '14440001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Bootstrap msg' }, messageTimestamp: fixedNowSec - 60 }],
      },
      { nowMs: fixedNowMs }
    );
    const recentDoneProg = await MessageHandler.processBackgroundHistorySync(
      repStatusCtx,
      {
        syncType: HistorySyncType.RECENT,
        progress: 100,
        messages: [{ key: { id: 'REC_2', remoteJid: '14440001111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Recent final msg' }, messageTimestamp: fixedNowSec - 30 }],
      },
      { nowMs: fixedNowMs }
    );
    assert(
      '40. Bootstrap chunk reports partial & non-complete; RECENT progress=100 marks complete without counter regression',
      bootstrapProg.historySyncCompleted === false &&
        bootstrapProg.historyCoverage === 'partial' &&
        recentDoneProg.historySyncCompleted === true &&
        recentDoneProg.historyCoverage === 'complete' &&
        recentDoneProg.messagesSaved === 2 &&
        recentDoneProg.messagesSaved >= bootstrapProg.messagesSaved
    );
  } catch (err) {
    console.error('[FATAL PHASE 3 TEST ERROR]:', err);
    failed++;
  } finally {
    if (origEnvMode !== undefined) process.env.WA_HISTORY_SYNC_MODE = origEnvMode; else delete process.env.WA_HISTORY_SYNC_MODE;
    if (origEnvHours !== undefined) process.env.WA_HISTORY_SYNC_HOURS = origEnvHours; else delete process.env.WA_HISTORY_SYNC_HOURS;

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
    console.log(`  Phase 3 Test Results: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================================\n');
    process.exit(failed > 0 ? 1 : 0);
  }
}

runPhase3Tests();
