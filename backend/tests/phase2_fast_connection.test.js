/**
 * Phase 2 Verification Suite: Fast QR Pairing & WhatsApp Connection Optimization
 *
 * Strictly labeled MOCKED + INTEGRATION verification (in-memory store + mocked Baileys sockets).
 * Covers all 20 required scenarios:
 *  1. Fresh QR pairing
 *  2. Existing valid session reconnect
 *  3. Single authentication initialization
 *  4. Concurrent connection requests for the same salesperson
 *  5. Version cache hit
 *  6. Version lookup failure fallback
 *  7. Fast restartRequired (515) handling (<100ms scheduling)
 *  8. Required credential persistence before socket restart
 *  9. Repeated 515 restart loop protection
 * 10. Network failure reconnect backoff
 * 11. Confirmed logout handling
 * 12. Explicit authorized session reset (refreshQRCode / forceReset)
 * 13. QR SSE delivery during slow metadata DB writes
 * 14. Connected SSE delivery during slow metadata DB writes + state distinction
 * 15. Stale socket event protection
 * 16. Out-of-order session metadata persistence
 * 17. Database persistence failure & retry reconciliation
 * 18. Multiple salesperson session isolation
 * 19. Existing history synchronization regression
 * 20. Existing incoming & outgoing live message regression
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const baileys = require('@whiskeysockets/baileys');

const db = require('../src/config/db');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');
const ConnectionManager = require('../src/services/whatsapp/ConnectionManager');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const { acquireFixtureLease, releaseFixtureLeases } = require('./helpers/workerLease');
const WhatsAppAuthModel = require('../src/models/whatsappAuthModel');
const SalespersonModel = require('../src/models/salespersonModel');
const MessageModel = require('../src/models/messageModel');

const { DisconnectReason, DEFAULT_CONNECTION_CONFIG } = baileys;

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
    this.listenersRemoved = false;
  }
  end() {
    this.ended = true;
  }
}

function makeFakeAuthFactory({ initiallyPaired = false, onInit = null, onSaveCreds = null, onClear = null, corrupt = false } = {}) {
  const store = new Map();
  return async (sessionDir, _customKey, salespersonId) => {
    if (onInit) onInit(salespersonId);

    if (!store.has(salespersonId)) {
      const creds = corrupt
        ? { broken: true }
        : {
            noiseKey: { private: Buffer.from('noise-priv'), public: Buffer.from('noise-pub') },
            signedIdentityKey: { private: Buffer.from('id-priv'), public: Buffer.from('id-pub') },
            me: initiallyPaired ? { id: '15550001111@s.whatsapp.net', name: 'Paired Rep' } : undefined,
          };
      store.set(salespersonId, creds);
    }

    const creds = store.get(salespersonId);
    const state = { creds, keys: { get: async () => ({}), set: async () => {} } };

    return {
      state,
      saveCreds: async () => {
        if (onSaveCreds) await onSaveCreds(salespersonId, state.creds);
      },
      clearSession: async () => {
        store.delete(salespersonId);
        if (onClear) await onClear(salespersonId);
      },
      _setPaired(jid) {
        state.creds.me = { id: jid, name: 'Paired Rep' };
      },
    };
  };
}

async function seedMockSalesperson(name = 'Phase2 Test Rep') {
  const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`;
  const rep = await SalespersonModel.create({ name, phoneNumber: phone });
  // Authorized fixture: this worker holds the account lease before any message is persisted for it
  await acquireFixtureLease(rep.id);
  return rep;
}

async function runPhase2Tests() {
  console.log('\n======================================================================');
  console.log('  Phase 2 Verification Suite: Fast QR Pairing & Connection Optimization');
  console.log('  (Mocked Baileys Sockets + In-Memory Store Integration)');
  console.log('======================================================================\n');

  await db.testConnection();
  const createdIds = [];
  const tempRoot = path.resolve(__dirname, '../storage/test_phase2_sessions');

  // Keep originals to restore after mocked DB latency/failure tests
  const origUpsertSession = WhatsAppSessionModel.upsertSession;
  const origSpUpdate = SalespersonModel.update;

  try {
    // ======================================================================
    // 1 & 3. Fresh QR pairing + Single authentication initialization
    // ======================================================================
    console.log('--- Group A: Fresh QR Pairing & Single Auth Init ---');
    const sp1 = await seedMockSalesperson('Rep Fresh QR');
    createdIds.push(sp1.id);

    let authInitCount1 = 0;
    const spawnedSockets1 = [];
    BaileysWhatsAppProvider.resetSharedVersionCache();

    const provider1 = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 300,
      useSharedVersionCache: true,
      fetchVersionFn: async () => ({ version: [2, 3000, 1043999999], isLatest: true }),
      useAuthStateFn: makeFakeAuthFactory({ initiallyPaired: false, onInit: () => authInitCount1++ }),
      makeSocketFn: () => {
        const sock = new MockSocket();
        spawnedSockets1.push(sock);
        setTimeout(() => {
          sock.ev.emit('connection.update', { qr: '2@FAST_QR_SAMPLE_PAYLOAD_1==' });
        }, 10);
        return sock;
      },
    });

    const tStartQR = Date.now();
    const res1 = await provider1.initiateConnection(sp1);
    const qrElapsed = Date.now() - tStartQR;
    await provider1.waitForDatabaseSync(sp1.id);

    assert('1. Fresh QR pairing returns Waiting for QR Scan with qrCode', res1.status === 'Waiting for QR Scan' && res1.qrCode === '2@FAST_QR_SAMPLE_PAYLOAD_1==');
    assert('1b. QR returned promptly via event wait without 1200ms fixed stall', qrElapsed < 300, `elapsed=${qrElapsed}ms`);
    assert('3. Single auth initialization called exactly once', authInitCount1 === 1, `calls=${authInitCount1}`);
    await provider1.shutdownAll();

    // ======================================================================
    // 2. Existing valid session reconnect (reuses valid creds, no wipe, 1 init)
    // ======================================================================
    console.log('\n--- Group B: Valid Session Reconnect & Concurrent Dedup ---');
    const sp2 = await seedMockSalesperson('Rep Reconnect');
    createdIds.push(sp2.id);

    let authInitCount2 = 0;
    let clearCalledCount2 = 0;
    const spawnedSockets2 = [];

    const provider2 = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 200,
      fetchVersionFn: async () => ({ version: [2, 3000, 1043999999], isLatest: true }),
      useAuthStateFn: makeFakeAuthFactory({
        initiallyPaired: true,
        onInit: () => authInitCount2++,
        onClear: () => clearCalledCount2++,
      }),
      makeSocketFn: () => {
        const sock = new MockSocket();
        spawnedSockets2.push(sock);
        setTimeout(() => {
          sock.ev.emit('connection.update', { connection: 'open' });
        }, 15);
        return sock;
      },
    });

    // Fire 3 concurrent connection requests simultaneously for the same salesperson
    const [c1, c2, c3] = await Promise.all([
      provider2.initiateConnection(sp2),
      provider2.initiateConnection(sp2),
      provider2.initiateConnection(sp2),
    ]);
    await provider2.waitForDatabaseSync(sp2.id);

    assert('2. Existing valid session reconnects directly to Connected without QR', c1.status === 'Connected' && c1.qrCode === null);
    assert('2b. Valid credentials were never cleared on normal reconnect', clearCalledCount2 === 0);
    assert('4. Concurrent connection requests triggered only 1 auth init', authInitCount2 === 1, `calls=${authInitCount2}`);
    assert('4b. Concurrent connection requests spawned only 1 socket', spawnedSockets2.length === 1, `sockets=${spawnedSockets2.length}`);
    assert('4c. All concurrent callers received identical Connected result', c2.status === 'Connected' && c3.status === 'Connected');
    await provider2.shutdownAll();

    // ======================================================================
    // 5 & 6. Version cache hit, single-flight & failure fallback
    // ======================================================================
    console.log('\n--- Group C: WhatsApp Version Cache & Failure Fallback ---');
    BaileysWhatsAppProvider.resetSharedVersionCache();
    let remoteVersionFetchCalls = 0;

    const providerV1 = new BaileysWhatsAppProvider({
      fetchVersionFn: async () => {
        remoteVersionFetchCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return { version: [2, 3000, 1044000001], isLatest: true };
      },
    });
    const providerV2 = new BaileysWhatsAppProvider({
      fetchVersionFn: async () => {
        remoteVersionFetchCalls++;
        return { version: [2, 3000, 1044000002], isLatest: true };
      },
    });

    // Single-flight simultaneous calls share 1 fetch, then second provider hits shared cache
    const [vA, vB] = await Promise.all([providerV1.getLatestVersion(), providerV2.getLatestVersion()]);
    const vC = await providerV2.getLatestVersion();
    assert('5. Shared version cache + single-flight made only 1 HTTP fetch', remoteVersionFetchCalls === 1, `calls=${remoteVersionFetchCalls}`);
    assert('5b. Cached version matches across instances', JSON.stringify(vA) === JSON.stringify([2, 3000, 1044000001]) && JSON.stringify(vB) === JSON.stringify(vC));

    // Warm-up failure fallback without hardcoding arbitrary literals
    BaileysWhatsAppProvider.resetSharedVersionCache();
    const failingProvider = new BaileysWhatsAppProvider({
      versionTimeoutMs: 50,
      fetchVersionFn: async () => {
        throw new Error('GitHub raw 503');
      },
    });
    const fallbackVer = await failingProvider.getLatestVersion();
    assert(
      '6. Version lookup failure falls back cleanly to installed Baileys DEFAULT_CONNECTION_CONFIG.version',
      JSON.stringify(fallbackVer) === JSON.stringify(DEFAULT_CONNECTION_CONFIG.version)
    );

    // ======================================================================
    // 7, 8, 9, 10. Fast 515 restartRequired, creds flush, loop guard & network backoff
    // ======================================================================
    console.log('\n--- Group D: Fast 515 restartRequired, Creds Flush & Backoff ---');
    const sp3 = await seedMockSalesperson('Rep 515 Restart');
    createdIds.push(sp3.id);

    const eventsLog = [];
    let credsSavedPromiseCompleted = false;
    let socketSpawnCount3 = 0;

    const provider3 = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 200,
      useAuthStateFn: makeFakeAuthFactory({
        initiallyPaired: false,
        onSaveCreds: async () => {
          eventsLog.push('creds_save_start');
          await new Promise((r) => setTimeout(r, 25));
          credsSavedPromiseCompleted = true;
          eventsLog.push('creds_save_done');
        },
      }),
      makeSocketFn: () => {
        socketSpawnCount3++;
        eventsLog.push(`socket_spawn_${socketSpawnCount3}`);
        return new MockSocket();
      },
    });

    await provider3.initiateConnection(sp3);
    const ctx3 = provider3.activeSessions.get(sp3.id);
    const firstSocket = ctx3.socket;

    // Emit QR first, then simulate pairing 515 restartRequired
    await provider3.handleConnectionUpdate(ctx3, { qr: '2@PAIRING_QR_3==' });
    const t515Start = Date.now();
    await provider3.handleConnectionUpdate(ctx3, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
    });
    // Wait briefly for 0ms setTimeout restart callback
    await new Promise((r) => setTimeout(r, 40));
    const restartElapsed = Date.now() - t515Start;

    assert('7. 515 restartRequired restarts socket fast (<200ms, no 2000ms backoff)', socketSpawnCount3 === 2 && restartElapsed < 200, `spawns=${socketSpawnCount3}, elapsed=${restartElapsed}ms`);
    assert('7b. 515 does NOT count as network reconnectAttempts', ctx3.reconnectAttempts === 0 && ctx3.restartAttempts === 1);
    assert('7c. Old socket was safely closed/disposed', firstSocket.ended === true);
    assert('8. Creds persistence completed BEFORE replacement socket spawned', credsSavedPromiseCompleted && eventsLog.indexOf('creds_save_done') < eventsLog.indexOf('socket_spawn_2'), eventsLog.join(' -> '));

    // Simulate failed creds persistence before 515 -> must NOT restart or claim durable pairing
    const spCredErr = await seedMockSalesperson('Rep Cred Fail');
    createdIds.push(spCredErr.id);
    let credErrSpawns = 0;
    const providerCredErr = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 50,
      useAuthStateFn: makeFakeAuthFactory({
        onSaveCreds: async () => {
          throw new Error('Disk read-only failure');
        },
      }),
      makeSocketFn: () => {
        credErrSpawns++;
        return new MockSocket();
      },
    });
    await providerCredErr.initiateConnection(spCredErr);
    const ctxErr = providerCredErr.activeSessions.get(spCredErr.id);
    await providerCredErr.handleConnectionUpdate(ctxErr, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert('8b. Credential persistence failure aborts 515 restart and marks Error (durablyPaired=false)', credErrSpawns === 1 && ctxErr.status === 'Error' && ctxErr.durablyPaired === false);
    await providerCredErr.shutdownAll();

    // 9. Repeated 515 loop protection
    for (let i = 0; i < 6; i++) {
      if (ctx3.status === 'Error') break;
      await provider3.handleConnectionUpdate(ctx3, {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
      });
      await new Promise((r) => setTimeout(r, 15));
    }
    assert('9. Repeated 515 loop triggers bounded Error cutoff (stops restarting)', ctx3.status === 'Error' && ctx3.restartAttempts > 5);

    // 10. Generic network failure preserves reconnectAttempts & backoff (non-zero timer)
    ctx3.status = 'Connecting';
    ctx3.reconnectAttempts = 0;
    const spawnsBeforeNetErr = socketSpawnCount3;
    await provider3.handleConnectionUpdate(ctx3, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost || 408 } } },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert('10. Network failure increments reconnectAttempts & delays via backoff (>40ms)', ctx3.reconnectAttempts === 1 && socketSpawnCount3 === spawnsBeforeNetErr);
    await provider3.shutdownAll();

    // ======================================================================
    // 11 & 12. Confirmed logout + Explicit authorized reset (refreshQRCode)
    // ======================================================================
    console.log('\n--- Group E: Confirmed Logout & Explicit Session Reset ---');
    const sp4 = await seedMockSalesperson('Rep Logout Reset');
    createdIds.push(sp4.id);
    let clearedLogout = 0;
    let initLogoutCalls = 0;

    const provider4 = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 50,
      useAuthStateFn: makeFakeAuthFactory({
        initiallyPaired: true,
        onInit: () => initLogoutCalls++,
        onClear: () => clearedLogout++,
      }),
      makeSocketFn: () => new MockSocket(),
    });
    await provider4.initiateConnection(sp4);
    const ctx4 = provider4.activeSessions.get(sp4.id);
    await provider4.handleConnectionUpdate(ctx4, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await provider4.waitForDatabaseSync(sp4.id);
    assert('11. Confirmed 401 loggedOut clears credentials and sets Disconnected', clearedLogout === 1 && ctx4.status === 'Disconnected');

    // Explicit authorized reset via refreshQRCode
    await provider4.refreshQRCode(sp4.id);
    assert('12. Explicit refreshQRCode resets credentials cleanly & spawns new socket', initLogoutCalls === 2);
    await provider4.shutdownAll();

    // ======================================================================
    // 13, 14, 15, 16, 17. Slow DB SSE speed, Stale socket guard, Out-of-order & Retry recovery
    // ======================================================================
    console.log('\n--- Group F: Non-Blocking SSE, Stale Guard & DB Out-of-Order / Retry ---');
    const sp5 = await seedMockSalesperson('Rep Slow DB SSE');
    createdIds.push(sp5.id);

    const dbWritesOrder = [];
    let failFirstDbCall = true;
    WhatsAppSessionModel.upsertSession = async (payload) => {
      if (payload.salespersonId === sp5.id) {
        if (failFirstDbCall) {
          failFirstDbCall = false;
          throw new Error('Simulated transient Postgres timeout');
        }
        // Artificial 200ms slow DB latency
        await new Promise((r) => setTimeout(r, 200));
        dbWritesOrder.push(payload.status);
      }
      return origUpsertSession.call(WhatsAppSessionModel, payload);
    };

    const bus = MessageHandler.getEventBus();
    const receivedSSE = [];
    const sseListener = (evt) => {
      if (evt.salespersonId === sp5.id) {
        receivedSSE.push({ status: evt.status, at: Date.now(), syncStatus: evt.syncStatus, credentialsPersisted: evt.credentialsPersisted, durablyPaired: evt.durablyPaired });
      }
    };
    bus.on('connection:status', sseListener);

    const provider5 = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 50,
      useAuthStateFn: makeFakeAuthFactory({ initiallyPaired: false }),
      makeSocketFn: () => new MockSocket(),
    });
    await provider5.initiateConnection(sp5);
    const ctx5 = provider5.activeSessions.get(sp5.id);
    const realSocketGen1 = ctx5.socket;

    // 13. Emit QR while DB is slow (200ms) -> SSE must arrive immediately (<50ms)
    const tQrSse = Date.now();
    await provider5.handleConnectionUpdate(ctx5, { qr: '2@SLOW_DB_QR==' }, { socket: realSocketGen1, generation: 1 });
    const qrSseMs = Date.now() - tQrSse;

    // 14. Mark cred paired + emit Connected while earlier DB write is still sleeping -> SSE must arrive immediately
    ctx5.authState._setPaired('15550005555@s.whatsapp.net');
    ctx5.credentialsPersisted = true;
    const tOpenSse = Date.now();
    await provider5.handleConnectionUpdate(ctx5, { connection: 'open' }, { socket: realSocketGen1, generation: 1 });
    const openSseMs = Date.now() - tOpenSse;

    // 15. Stale socket event (wrong generation / old socket) must be ignored
    await provider5.handleConnectionUpdate(ctx5, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }, { socket: new MockSocket(), generation: 0 });

    // Wait for slow DB + retries to flush completely
    await provider5.waitForDatabaseSync(sp5.id);
    bus.removeListener('connection:status', sseListener);

    const qrEvt = receivedSSE.find((e) => e.status === 'Waiting for QR Scan');
    const openEvt = receivedSSE.find((e) => e.status === 'Connected');
    assert('13. QR SSE emitted immediately despite 200ms slow DB', Boolean(qrEvt) && qrSseMs < 50, `qrSseMs=${qrSseMs}`);
    assert('14. Connected SSE emitted immediately despite 200ms slow DB', Boolean(openEvt) && openSseMs < 50, `openSseMs=${openSseMs}`);
    assert('14b. Connected does NOT report history sync complete on open (syncStatus=Waiting for history)', openEvt?.syncStatus === 'Waiting for history' && ctx5.historySyncCompleted === false);
    assert('15. Stale socket close event was ignored (status remained Connected)', ctx5.status === 'Connected');
    assert('16. Out-of-order / final DB state converged cleanly to Connected without old QR overwriting last', dbWritesOrder[dbWritesOrder.length - 1] === 'Connected', `writes=${dbWritesOrder.join(' -> ')}`);
    assert('17. DB persistence failure recovered cleanly via bounded retry & reconciled', ctx5.dbSyncStatus === 'synced' && ctx5.lastDbSyncError === null);
    await provider5.shutdownAll();

    // Restore original model methods before Part 18–20
    WhatsAppSessionModel.upsertSession = origUpsertSession;
    SalespersonModel.update = origSpUpdate;

    // ======================================================================
    // 18. Multiple salesperson session isolation
    // ======================================================================
    console.log('\n--- Group G: Multi-Salesperson Isolation & History/Message Regressions ---');
    const spA = await seedMockSalesperson('Isolation Rep A');
    const spB = await seedMockSalesperson('Isolation Rep B');
    createdIds.push(spA.id, spB.id);

    const providerMulti = new BaileysWhatsAppProvider({
      storageRoot: tempRoot,
      initialQRWaitMs: 50,
      useAuthStateFn: makeFakeAuthFactory({ initiallyPaired: false }),
      makeSocketFn: () => new MockSocket(),
    });
    await Promise.all([providerMulti.initiateConnection(spA), providerMulti.initiateConnection(spB)]);
    const ctxA = providerMulti.activeSessions.get(spA.id);
    const ctxB = providerMulti.activeSessions.get(spB.id);
    await providerMulti.handleConnectionUpdate(ctxA, { qr: '2@QR_A==' });
    await providerMulti.handleConnectionUpdate(ctxB, { connection: 'open' });
    assert('18. Salesperson A & B maintain strictly isolated states', ctxA.status === 'Waiting for QR Scan' && ctxB.status === 'Connected');
    await providerMulti.shutdownAll();

    // ======================================================================
    // 19 & 20. Existing 72h History Sync & Live Incoming/Outgoing Regressions
    // ======================================================================
    // shutdownAll() releases this worker's lease (production behavior). Re-acquire it through the normal path
    // before simulating authorized persistence.
    await acquireFixtureLease(spA.id);
    const repCtx = { salespersonId: spA.id, salespersonName: spA.name, salespersonPhone: spA.phone_number };
    const nowSec = Math.floor(Date.now() / 1000);
    await MessageHandler.processBackgroundHistorySync(repCtx, {
      chats: [{ id: '15551234567@s.whatsapp.net', name: 'Phase2 Hist Client' }],
      contacts: [{ id: '15551234567@s.whatsapp.net', name: 'Phase2 Hist Client' }],
      messages: [
        { key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: false, id: 'P2_HIST_RECENT' }, message: { conversation: 'Recent history msg' }, messageTimestamp: nowSec - 3600 },
        { key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: false, id: 'P2_HIST_OLD' }, message: { conversation: 'Old 5d msg' }, messageTimestamp: nowSec - 5 * 86400 },
      ],
    });
    const recentSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(spA.id, 'P2_HIST_RECENT');
    const oldSaved = await MessageModel.findBySalespersonAndWhatsAppMessageId(spA.id, 'P2_HIST_OLD');
    assert('19. Existing 72h history pipeline saves recent and drops >72h messages', Boolean(recentSaved) && oldSaved === null);

    await MessageHandler.handleMessagesUpsert(repCtx, {
      type: 'notify',
      messages: [
        { key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: false, id: 'P2_LIVE_IN' }, message: { conversation: 'Live incoming' }, messageTimestamp: nowSec },
        { key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: true, id: 'P2_LIVE_OUT' }, message: { conversation: 'Live outgoing' }, messageTimestamp: nowSec },
      ],
    });
    const liveIn = await MessageModel.findBySalespersonAndWhatsAppMessageId(spA.id, 'P2_LIVE_IN');
    const liveOut = await MessageModel.findBySalespersonAndWhatsAppMessageId(spA.id, 'P2_LIVE_OUT');
    assert('20. Existing live incoming & outgoing messages still persist intact', liveIn?.direction === 'incoming' && liveOut?.direction === 'outgoing');
  } catch (err) {
    console.error('[FATAL PHASE 2 TEST ERROR]:', err);
    failed++;
  } finally {
    WhatsAppSessionModel.upsertSession = origUpsertSession;
    SalespersonModel.update = origSpUpdate;
    await releaseFixtureLeases();
    for (const id of createdIds) {
      await db.query('DELETE FROM messages WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM customers WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;', [id]).catch(() => {});
      await db.query('DELETE FROM salespersons WHERE id = $1;', [id]).catch(() => {});
    }
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    BaileysWhatsAppProvider.resetSharedVersionCache();

    console.log('\n======================================================================');
    console.log(`  Phase 2 Test Results: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================================\n');
    process.exit(failed > 0 ? 1 : 0);
  }
}

runPhase2Tests();
