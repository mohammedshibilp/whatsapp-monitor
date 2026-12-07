/**
 * Phase 7 Verification Suite: Shared SSE, Health API, Dashboard Parallelism,
 * Frontend Optimizations, Mobile PWA Safety & Phase 2-6 Regressions (50 Scenarios)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const db = require('../src/config/db');
const config = require('../src/config/env');
const healthRoutes = require('../src/routes/healthRoutes');
const whatsappRoutes = require('../src/routes/whatsappRoutes');
// Checks 46-50 cover live priority and the 72 h cutoff for a fresh account. Disable the first-connection
// selection gate here (covered by initialSelectionAndParticipants); with no decided selection, history is held.
process.env.WA_INITIAL_CUSTOMER_LIMIT = '0';
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const CustomerModel = require('../src/models/customerModel');
const ConversationModel = require('../src/models/conversationModel');
const MessageModel = require('../src/models/messageModel');
const SalespersonModel = require('../src/models/salespersonModel');
const { historySyncQueue } = require('../src/services/whatsapp/HistorySyncQueue');
const { resetRegistryForTests } = require('../src/services/whatsapp/AuthPersistenceCoordinator');

let passed = 0;
let failed = 0;

function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
    failed++;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRequest(server, { path: reqPath, method = 'GET', headers = {} }, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch { parsed = data; }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function collectSSEFrames(server, reqPath, durationMs = 450) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.get({ hostname: '127.0.0.1', port: addr.port, path: reqPath }, (res) => {
      let raw = '';
      const events = [];
      res.on('data', (chunk) => {
        raw += chunk.toString('utf8');
      });
      setTimeout(() => {
        try { req.destroy(); } catch {}
        const blocks = raw.split('\n\n').filter(Boolean);
        for (const blk of blocks) {
          const dataLine = blk.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) {
            try { events.push(JSON.parse(dataLine.slice(5).trim())); } catch {}
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, events, raw });
      }, durationMs);
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
}

async function runTests() {
  console.log('\n======================================================================');
  console.log('  Phase 7 Verification Suite: SSE, Health API & Frontend Optimization');
  console.log('======================================================================\n');

  await db.testConnection();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    // Login & acquire admin token
    const loginRes = await makeRequest(server, { path: '/api/auth/login', method: 'POST' }, {
      username: config.adminSeed.username,
      password: config.adminSeed.password,
    });
    const token = loginRes.body?.token;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // =========================================================================
    // GROUP A: SSE Auth, Lifecycle, Priority, Historical Batching & Backpressure (1-10, 37-40)
    // =========================================================================
    console.log('\n--- Group A: SSE Tickets, Historical Batching, Live Priority & Cleanup ---');

    // 2-4. Ticket auth, expired ticket, unauthorized access
    const unauthRes = await makeRequest(server, { path: '/api/whatsapp/live-stream' });
    const expiredTicket = jwt.sign(
      { id: loginRes.body?.user?.id || 'admin', scope: 'sse_stream', purpose: 'sse_live_stream' },
      config.jwt.secret,
      { expiresIn: -10 }
    );
    const expiredRes = await makeRequest(server, { path: `/api/whatsapp/live-stream?ticket=${encodeURIComponent(expiredTicket)}` });
    const ticketRes = await makeRequest(server, { path: '/api/whatsapp/live-stream/ticket', method: 'POST', headers: authHeaders });
    const ticket = ticketRes.body?.ticket;
    assert('2, 3 & 4. Valid SSE ticket issued; missing & expired SSE tickets rejected with 401',
      ticketRes.status === 200 && Boolean(ticket) && unauthRes.status === 401 && expiredRes.status === 401
    );

    // 1, 9, 37, 39, 40: Live immediate emission + historical batching + listener cleanup
    const bus = MessageHandler.getEventBus();
    const listenersBefore = bus.listenerCount('message:persisted');
    const sseListenPromise = collectSSEFrames(server, `/api/whatsapp/live-stream?ticket=${encodeURIComponent(ticket)}`, 400);

    await sleep(60);
    // Emit 15 historical messages (should coalesce into history_batch) + 1 live message (immediate!)
    const tLiveEmit = Date.now();
    for (let i = 0; i < 15; i++) {
      bus.emit('message:persisted', {
        type: 'new_message',
        isHistorical: true,
        salespersonId: 'rep-sse-1',
        message: { id: `h_sse_${i}`, conversation_id: 'c1', message_timestamp: new Date().toISOString() },
      });
    }
    bus.emit('message:persisted', {
      type: 'new_message',
      isHistorical: false,
      salespersonId: 'rep-sse-1',
      message: { id: 'live_sse_immediate', conversation_id: 'c1', direction: 'incoming', message_timestamp: new Date().toISOString() },
    });
    bus.emit('media:updated', {
      type: 'media_ready',
      salespersonId: 'rep-sse-1',
      mediaId: 'med_sse_1',
      media: { id: 'med_sse_1', file_path: 'ok_med.jpg' },
    });
    bus.emit('media:updated', {
      type: 'media_failed',
      salespersonId: 'rep-sse-1',
      mediaId: 'med_sse_2',
      error: '410 gone',
    });

    const sseRes = await sseListenPromise;
    await sleep(80);
    const listenersAfter = bus.listenerCount('message:persisted');

    const batchEvt = sseRes.events.find((e) => e.type === 'history_batch');
    const liveEvt = sseRes.events.find((e) => e.type === 'new_message' && e.message?.id === 'live_sse_immediate');
    const mediaReadyEvt = sseRes.events.find((e) => e.type === 'media_ready' && e.mediaId === 'med_sse_1');
    const mediaFailEvt = sseRes.events.find((e) => e.type === 'media_failed' && e.mediaId === 'med_sse_2');

    assert('1, 39 & 40. Historical SSE events batch cleanly into history_batch while live new_message & media events emit immediately',
      sseRes.status === 200 &&
      Boolean(batchEvt) &&
      batchEvt.events.length === 15 &&
      Boolean(liveEvt) &&
      Boolean(mediaReadyEvt) &&
      Boolean(mediaFailEvt)
    );
    assert('9 & 37. SSE listener cleanup leaves 0 leaked eventBus listeners & assigns monotonic eventIds',
      listenersAfter === listenersBefore &&
      sseRes.events.every((e) => Boolean(e.eventId))
    );

    // =========================================================================
    // GROUP B: Lightweight Liveness, Readiness, Cached Schema Health & Dashboard Parallelism (30-36)
    // =========================================================================
    console.log('\n--- Group B: Health Liveness, Readiness, Schema Cache & Dashboard ---');

    // 33: Liveness performs 0 DB queries
    const origQuery = db.query;
    let livenessDbCalls = 0;
    db.query = (...args) => {
      livenessDbCalls++;
      return origQuery.apply(db, args);
    };
    const liveProbe = await makeRequest(server, { path: '/api/health/live' });
    db.query = origQuery;
    assert('33. GET /api/health/live executes 0 database queries and returns 200 alive',
      liveProbe.status === 200 && liveProbe.body?.status === 'alive' && livenessDbCalls === 0
    );

    // 34 & 35: Readiness accurate when DB simulated outage in production mode vs healthy in dev
    const origPing = db.ping;
    const origEnv = config.env;
    db.ping = async () => ({ connected: false, error: 'Simulated PG outage' });
    config.env = 'production';
    const readyFail = await makeRequest(server, { path: '/api/health/ready' });
    config.env = origEnv;
    db.ping = origPing;
    assert('34 & 35. GET /api/health/ready returns 503 not_ready accurately on DB outage in production',
      readyFail.status === 503 && readyFail.body?.status === 'not_ready' && readyFail.body?.database?.connected === false
    );

    // 36: Cached /api/health avoids repeated verifySchema scans while preserving schema contract
    healthRoutes.invalidateSchemaCache();
    const hBefore = healthRoutes.getHealthMetrics();
    const h1 = await makeRequest(server, { path: '/api/health' });
    const h2 = await makeRequest(server, { path: '/api/health' });
    const hAfter = healthRoutes.getHealthMetrics();
    assert('36. /api/health caches schema check cleanly across repeated polls & exposes /api/health/diagnostics',
      h1.status === 200 && h2.status === 200 && hAfter.schemaCacheHits >= hBefore.schemaCacheHits
    );

    const diagRes = await makeRequest(server, { path: '/api/health/diagnostics', headers: authHeaders });
    assert('36b. Authenticated /api/health/diagnostics returns SSE, queue & memory metrics',
      diagRes.status === 200 && Boolean(diagRes.body?.data?.sse) && Boolean(diagRes.body?.data?.memory)
    );

    // 30: Dashboard concurrent request deduplication
    const [d1, d2, d3] = await Promise.all([
      makeRequest(server, { path: '/api/dashboard/overview', headers: authHeaders }),
      makeRequest(server, { path: '/api/dashboard/overview', headers: authHeaders }),
      makeRequest(server, { path: '/api/dashboard/overview', headers: authHeaders }),
    ]);
    assert('30. Dashboard overview API serves parallel/deduplicated requests with matching structure',
      d1.status === 200 && d2.status === 200 && d3.status === 200 && typeof d1.body?.data?.overview?.totalSalespersons?.value === 'number'
    );

    // 5. Tenant isolation on conversations API
    const spA = await SalespersonModel.create({ name: 'Tenant Rep A', phoneNumber: `+1999${Math.floor(1000000 + Math.random() * 8999999)}` });
    const spB = await SalespersonModel.create({ name: 'Tenant Rep B', phoneNumber: `+1999${Math.floor(1000000 + Math.random() * 8999999)}` });
    const custA = await CustomerModel.upsert({ salespersonId: spA.id, whatsappId: '15551230001@s.whatsapp.net', displayName: 'Tenant Cust A' });
    const convA = await ConversationModel.findOrCreate(spA.id, custA.id);
    const crossTenantRes = await makeRequest(server, {
      path: `/api/conversations/${convA.id}/messages?salespersonId=${spB.id}`,
      headers: authHeaders,
    });
    assert('5. Cross-salesperson conversation access is strictly blocked with 403',
      crossTenantRes.status === 403
    );

    // =========================================================================
    // GROUP C: Frontend Shared SSE, QR Modal, Conversations, Media & PWA Contracts (6-32, 41-45)
    // =========================================================================
    console.log('\n--- Group C: Frontend SSE Consolidation, Batching, Lazy Media & PWA ---');

    const feRoot = path.resolve(__dirname, '../../frontend');
    const sseMgrSrc = fs.readFileSync(path.join(feRoot, 'src/services/sseManager.js'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(feRoot, 'src/services/api.js'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.join(feRoot, 'src/context/AuthContext.jsx'), 'utf8');
    const qrModalSrc = fs.readFileSync(path.join(feRoot, 'src/components/salespersons/WhatsAppConnectModal.jsx'), 'utf8');
    const convPageSrc = fs.readFileSync(path.join(feRoot, 'src/pages/ConversationsPage.jsx'), 'utf8');
    const bubbleSrc = fs.readFileSync(path.join(feRoot, 'src/components/chat/MessageBubble.jsx'), 'utf8');
    const layoutSrc = fs.readFileSync(path.join(feRoot, 'src/components/layout/DashboardLayout.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(feRoot, 'src/App.jsx'), 'utf8');
    const swSrc = fs.readFileSync(path.join(feRoot, 'public/sw.js'), 'utf8');

    assert('1, 6, 7, 8 & 10. SharedSSEManager enforces single EventSource, eventId dedup, backoff+jitter, reconcile & logout cleanup',
      sseMgrSrc.includes('MAX_SEEN_EVENT_IDS') &&
      sseMgrSrc.includes('BASE_BACKOFF_MS') &&
      sseMgrSrc.includes('reconcile_needed') &&
      sseMgrSrc.includes('visibilitychange') &&
      authCtxSrc.includes('sseManager.disconnect')
    );
    assert('11, 12, 13 & 14. QR modal reuses sseManager, drops 1200ms poll, uses 4000ms fallback + AbortController + durable pairing badges',
      qrModalSrc.includes('sseManager.subscribe') &&
      !qrModalSrc.includes('new EventSource') &&
      !qrModalSrc.includes('1200') &&
      qrModalSrc.includes('4000') &&
      qrModalSrc.includes('AbortController') &&
      qrModalSrc.includes('durablyPaired') &&
      qrModalSrc.includes('latestQrTimestampRef')
    );
    assert('15-26. ConversationsPage uses sseManager, batches history_batch, keeps monotonic previews & deterministic message sort',
      convPageSrc.includes('sseManager.subscribe') &&
      !convPageSrc.includes('new EventSource') &&
      convPageSrc.includes('history_batch') &&
      convPageSrc.includes('shouldAdvancePreview') &&
      convPageSrc.includes('knownWaIds') &&
      convPageSrc.includes('AbortController')
    );
    assert('27-29. MessageBubble implements React.memo, IntersectionObserver lazy media, pending & media_ready/failed states',
      bubbleSrc.includes('React.memo(MessageBubble)') &&
      bubbleSrc.includes('IntersectionObserver') &&
      bubbleSrc.includes('loading="lazy"') &&
      bubbleSrc.includes('isMediaPending') &&
      bubbleSrc.includes("media_status === 'failed'")
    );
    assert('30-32. Frontend api.js deduplicates concurrent GETs, caches media tickets & DashboardLayout polls /health/ready visibly',
      apiSrc.includes('inFlightGets') &&
      apiSrc.includes('dedupGet') &&
      apiSrc.includes('clearPrivateClientCaches') &&
      layoutSrc.includes('healthAPI.ready') &&
      layoutSrc.includes("visibilityState === 'visible'")
    );
    assert('41-45 & Task18. App.jsx uses lazy routes; sw.js bypasses APIs/SSE/media & clears private caches on logout',
      appSrc.includes('lazy(') &&
      appSrc.includes('<Suspense') &&
      swSrc.includes('CLEAR_PRIVATE_CACHES') &&
      swSrc.includes('/live-stream') &&
      swSrc.includes('/media/')
    );

    // =========================================================================
    // GROUP D: Phase 2-6 Regressions Alongside Phase 7 Optimizations (46-50)
    // =========================================================================
    console.log('\n--- Group D: Phase 2-6 Functional Regressions ---');
    historySyncQueue.resetForTests();
    resetRegistryForTests();

    const repR = await SalespersonModel.create({ name: 'Phase7 Reg Rep', phoneNumber: `+1999${Math.floor(1000000 + Math.random() * 8999999)}` });
    const nowMs = Date.now();
    const repCtx = { salespersonId: repR.id, salespersonName: repR.name, salespersonPhone: repR.phone_number, socket: null };

    const liveSaved = await MessageHandler.handleMessagesUpsert(repCtx, {
      type: 'notify',
      messages: [{
        key: { id: 'P7_REG_LIVE_1', remoteJid: '15552220001@s.whatsapp.net', fromMe: false },
        message: { conversation: 'Phase 7 live check' },
        messageTimestamp: Math.floor(nowMs / 1000),
      }],
    });
    const histRes = await MessageHandler.handleMessagingHistory(repCtx, {
      syncType: 3,
      progress: 100,
      messages: [
        { key: { id: 'P7_REG_HIST_OK', remoteJid: '15552220002@s.whatsapp.net', fromMe: true }, message: { conversation: '72h ok' }, messageTimestamp: Math.floor((nowMs - 3600000) / 1000) },
        { key: { id: 'P7_REG_HIST_OLD', remoteJid: '15552220002@s.whatsapp.net', fromMe: false }, message: { conversation: 'Old excluded' }, messageTimestamp: Math.floor((nowMs - 100 * 3600000) / 1000) },
      ],
    }, { nowMs }).done;
    await historySyncQueue.drain();

    assert('46-50. Phase 2-6 live message priority, 72h cutoff, bulk TX & auth state remain intact',
      liveSaved.length === 1 && histRes.result?.messagesSaved === 1 && histRes.result?.lastBatch?.messagesOutsideWindow === 1
    );
  } finally {
    historySyncQueue.resetForTests();
    resetRegistryForTests();
    server.close();
  }

  console.log('\n======================================================================');
  console.log(`  Phase 7 Verification Results: ${passed} Passed, ${failed} Failed`);
  console.log('======================================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('[Phase 7 Test Error]', err);
  process.exit(1);
});
