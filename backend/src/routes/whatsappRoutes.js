const express = require('express');
const {
  connect,
  getStatus,
  getSyncStatus,
  getQRCode,
  refreshQRCode,
  disconnect,
} = require('../controllers/whatsappController');
const MessageHandler = require('../services/whatsapp/MessageHandler');
const {
  authenticateToken,
  createStreamTicket,
  verifyStreamTicket,
} = require('../middleware/authMiddleware');
const { validateUUIDParam } = require('../middleware/validateSalesperson');
const { registerStream } = require('../services/sseStreamRegistry');

const router = express.Router();

// Track active SSE client connections for memory management and leak prevention
const activeSSEClients = new Set();
// D-12: configurable global and per-user stream limits (defaults preserve the previous global cap of 15)
function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}
const MAX_CONCURRENT_SSE_CLIENTS = clampInt(process.env.WA_SSE_MAX_STREAMS, 15, 1, 500);
const MAX_SSE_STREAMS_PER_USER = clampInt(process.env.WA_SSE_MAX_STREAMS_PER_USER, 6, 1, 100);
const sseStreamsByUser = new Map();
const HISTORY_BATCH_WINDOW_MS = 40;
const HISTORY_BATCH_MAX_ITEMS = 50;
const MAX_SLOW_CLIENT_DROPS = 200;

const sseMetrics = {
  connectionsOpened: 0,
  connectionsClosed: 0,
  eventsSent: 0,
  liveEventsSent: 0,
  historyBatchesSent: 0,
  historicalEventsCoalesced: 0,
  slowClientDrops: 0,
  backpressureReconciliations: 0,
  replayedEvents: 0,
  replayReconciliations: 0,
};

// Stable, bounded replay for reconnecting streams. Each live event is recorded once at process level, so it is
// retained even when no stream is open. Historical batches are not recorded: a client that missed history
// receives reconcile_required instead.
const { SSEReplayBuffer } = require('../utils/sseReplayBuffer');
const sseReplay = new SSEReplayBuffer();
const sseEventSalesperson = (p) => p?.salespersonId || p?.message?.salesperson_id || p?.payload?.salespersonId || null;
const toWirePayload = {
  'message:persisted': (d) => (d.type ? d : { type: 'new_message', payload: d }),
  'media:updated': (d) => d,
  'message:updated': (d) => d,
  'customer:updated': (d) => d,
  'connection:status': (d) => d,
  'sync:progress': (d) => d,
};
const recordLiveEvent = (eventName, original) => {
  if (!original || typeof original !== 'object') return null;
  if (eventName === 'message:persisted' && original.isHistorical) return null;
  return sseReplay.record(original, sseEventSalesperson(original), (id) => ({
    ...toWirePayload[eventName](original),
    eventId: id,
  }));
};
for (const eventName of Object.keys(toWirePayload)) {
  MessageHandler.getEventBus().on(eventName, (original) => recordLiveEvent(eventName, original));
}

/**
 * POST /api/whatsapp/live-stream/ticket
 * Generates a short-lived (2 min) scoped ticket for establishing an SSE live stream
 */
router.post('/live-stream/ticket', authenticateToken, (req, res) => {
  const ticket = createStreamTicket(req.user);
  return res.status(200).json({
    success: true,
    ticket,
    expiresInSeconds: 120, // 2 minutes
  });
});

/**
 * GET /api/whatsapp/live-stream
 * Real-time live update stream (Server-Sent Events) with live priority, historical batching,
 * slow-client backpressure protection, heartbeat lag telemetry & clean listener teardown.
 */
router.get('/live-stream', verifyStreamTicket, (req, res) => {
  // Prevent unbounded connection hoarding (global cap, then a per-user cap so one user cannot take every slot)
  if (activeSSEClients.size >= MAX_CONCURRENT_SSE_CLIENTS) {
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_STREAMS',
      message: 'Too many concurrent live-stream connections. Please close unused tabs.',
    });
  }
  const streamUserKey = String(req.user?.id || 'anonymous');
  if ((sseStreamsByUser.get(streamUserKey) || 0) >= MAX_SSE_STREAMS_PER_USER) {
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_USER_STREAMS',
      message: 'Too many live-stream connections for this account. Please close unused tabs.',
    });
  }

  // Optional server-side salesperson scope (admin only, already enforced above). Without it, behavior is unchanged.
  const rawScope = req.query?.salespersonId;
  const scopeSalespersonId = typeof rawScope === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawScope)
    ? rawScope.toLowerCase()
    : null;
  if (rawScope !== undefined && !scopeSalespersonId) {
    return res.status(400).json({ success: false, code: 'INVALID_SALESPERSON_FILTER', message: 'salespersonId must be a UUID.' });
  }
  const eventSalesperson = (p) => p?.salespersonId || p?.message?.salesperson_id || p?.payload?.salespersonId || null;
  const inScope = (p) => !scopeSalespersonId || eventSalesperson(p) === scopeSalespersonId;

  // Set SSE response headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  // Inform EventSource client how long to wait before auto-reconnecting after a network drop
  // Jittered reconnect hint (3-8 s) so clients dropped together (e.g. deploy restart) do not reconnect in lockstep
  res.write(`retry: ${3000 + Math.floor(Math.random() * 5000)}\n\n`);

  const clientId = `sse_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  activeSSEClients.add(clientId);
  sseStreamsByUser.set(streamUserKey, (sseStreamsByUser.get(streamUserKey) || 0) + 1);
  // Logout or password change closes this stream (session revocation, see sseStreamRegistry)
  const unregisterStream = registerStream(streamUserKey, () => res.end());
  sseMetrics.connectionsOpened++;

  let eventSeq = 0;
  let cleanedUp = false;
  let backpressureBlocked = false;
  let droppedDuringBackpressure = 0;
  let historicalBuffer = [];
  let historicalFlushTimer = null;

  const eventBus = MessageHandler.getEventBus();
  const perfLogger = require('../utils/perfLogger');

  const MAX_BUFFERED_HIST_ON_DRAIN = 1000;

  const safeWriteEvent = (payload, { isHistorical = false, streamId = null } = {}) => {
    if (cleanedUp || res.writableEnded || res.destroyed) return false;

    const severelyBackedUp = typeof res.writableLength === 'number' && res.writableLength > 512 * 1024;
    if ((backpressureBlocked && isHistorical) || severelyBackedUp) {
      droppedDuringBackpressure++;
      sseMetrics.slowClientDrops++;
      if (droppedDuringBackpressure >= MAX_SLOW_CLIENT_DROPS) {
        cleanup();
        try {
          res.end();
        } catch {
          // Ignore close error
        }
      }
      return false;
    }

    try {
      const seqId = `${clientId}_${++eventSeq}`;
      const enriched = payload.eventId ? payload : { ...payload, eventId: seqId };
      // A recorded live event carries its stable ID in the SSE `id:` field, so EventSource sends Last-Event-ID.
      const idLine = streamId ? `id: ${streamId}\n` : '';
      const ok = res.write(`${idLine}data: ${JSON.stringify(enriched)}\n\n`);
      sseMetrics.eventsSent++;
      if (!isHistorical) {
        sseMetrics.liveEventsSent++;
      }
      if (!ok) {
        backpressureBlocked = true;
      }
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  // Initial connected handshake event
  safeWriteEvent({ type: 'connected', timestamp: new Date().toISOString() });
  // Replay what a reconnecting client missed. Runs synchronously with listener registration below, so no event
  // can fall between the replay snapshot and live delivery.
  {
    const rawLastEventId = req.get('last-event-id') || (typeof req.query?.lastEventId === 'string' ? req.query.lastEventId : null);
    const replay = sseReplay.replayFor(rawLastEventId, (rec) => !scopeSalespersonId || rec.salespersonId === scopeSalespersonId);
    if (replay.status === 'replay') {
      for (const rec of replay.events) {
        safeWriteEvent(rec.wire, { isHistorical: false, streamId: rec.id });
      }
      sseMetrics.replayedEvents += replay.events.length;
    } else if (replay.status !== 'none') {
      // server_restarted, window_exceeded or invalid: the client cannot prove continuity, so it must reconcile.
      sseMetrics.replayReconciliations++;
      safeWriteEvent({ type: 'reconcile_required', reason: replay.status, timestamp: new Date().toISOString() });
    }
  }

  const flushHistoricalBuffer = () => {
    if (historicalFlushTimer) {
      clearTimeout(historicalFlushTimer);
      historicalFlushTimer = null;
    }
    if (historicalBuffer.length === 0 || cleanedUp) return;

    // Wait for socket drain if currently backpressured instead of discarding batches prematurely
    if (backpressureBlocked) {
      return;
    }

    let chunksWritten = 0;
    while (historicalBuffer.length > 0 && !cleanedUp && !backpressureBlocked && chunksWritten < 5) {
      const batchItems = historicalBuffer.splice(0, HISTORY_BATCH_MAX_ITEMS);
      const sent = safeWriteEvent(
        {
          type: 'history_batch',
          count: batchItems.length,
          events: batchItems,
          timestamp: new Date().toISOString(),
        },
        { isHistorical: true }
      );
      if (sent) {
        sseMetrics.historyBatchesSent++;
        sseMetrics.historicalEventsCoalesced += batchItems.length;
        chunksWritten++;
      } else {
        // Put unsent batch back onto front if backpressured right before write
        historicalBuffer.unshift(...batchItems);
        break;
      }
    }

    if (historicalBuffer.length > 0 && !cleanedUp && !backpressureBlocked) {
      // Yield to event loop so any pending live messages write first, then continue flushing remaining batches
      historicalFlushTimer = setTimeout(flushHistoricalBuffer, 0);
    }
  };

  const onDrain = () => {
    backpressureBlocked = false;
    if (droppedDuringBackpressure > 0 && !cleanedUp) {
      const dropped = droppedDuringBackpressure;
      droppedDuringBackpressure = 0;
      sseMetrics.backpressureReconciliations++;
      safeWriteEvent({
        type: 'reconcile_required',
        reason: 'stream_backpressure',
        droppedCount: dropped,
        timestamp: new Date().toISOString(),
      });
    }
    if (historicalBuffer.length > 0 && !cleanedUp) {
      flushHistoricalBuffer();
    }
  };
  res.on('drain', onDrain);

  // Live events are written with their stable record ID (id: line and eventId), shared by every stream.
  const writeLive = (eventName, original) => {
    const rec = recordLiveEvent(eventName, original);
    if (!rec) return false;
    return safeWriteEvent(rec.wire, { isHistorical: false, streamId: rec.id });
  };
  const onMessagePersisted = (persistedData) => {
    if (!inScope(persistedData)) return;
    const payload = persistedData.type ? persistedData : { type: 'new_message', payload: persistedData };
    if (persistedData?.isHistorical) {
      if (cleanedUp) return;
      if (historicalBuffer.length >= MAX_BUFFERED_HIST_ON_DRAIN) {
        historicalBuffer.shift();
        droppedDuringBackpressure++;
        sseMetrics.slowClientDrops++;
      }
      historicalBuffer.push(payload);
      if (historicalBuffer.length >= HISTORY_BATCH_MAX_ITEMS && !backpressureBlocked) {
        flushHistoricalBuffer();
      } else if (!historicalFlushTimer) {
        historicalFlushTimer = setTimeout(flushHistoricalBuffer, HISTORY_BATCH_WINDOW_MS);
      }
      return;
    }

    // Immediate zero-delay delivery for live incoming/outgoing messages
    console.log(`[SSE Broadcast][${clientId}] Pushing new_message event for rep ${persistedData.salespersonId || persistedData.message?.salesperson_id}`);
    writeLive('message:persisted', persistedData);
  };

  const onMediaUpdated = (mediaData) => {
    if (!inScope(mediaData)) return;
    writeLive('media:updated', mediaData);
  };

  const onCustomerUpdated = (customerData) => {
    if (!inScope(customerData)) return;
    console.log(`[SSE Broadcast][${clientId}] Pushing customer_updated event for rep ${customerData.salespersonId}`);
    writeLive('customer:updated', customerData);
  };

  const onConnectionStatus = (statusData) => {
    if (!inScope(statusData)) return;
    console.log(`[SSE Broadcast][${clientId}] Pushing connection_status event for rep ${statusData.salespersonId}: ${statusData.status}`);
    writeLive('connection:status', statusData);
  };

  const onSyncProgress = (progressData) => {
    if (!inScope(progressData)) return;
    if (progressData?.historySyncCompleted) {
      flushHistoricalBuffer();
    }
    console.log(`[SSE Broadcast][${clientId}] Pushing sync_progress event for rep ${progressData.salespersonId}: ${progressData.status}`);
    writeLive('sync:progress', progressData);
  };

  eventBus.on('message:persisted', onMessagePersisted);
  eventBus.on('media:updated', onMediaUpdated);
  eventBus.on('customer:updated', onCustomerUpdated);
  eventBus.on('connection:status', onConnectionStatus);
  eventBus.on('sync:progress', onSyncProgress);

  // Keep connection open through intermediate proxies with periodic heartbeat comment + lag telemetry
  let lastHeartbeatAt = Date.now();
  const heartbeatIntervalMs = 15000;
  const heartbeat = setInterval(() => {
    if (cleanedUp || res.writableEnded || res.destroyed) {
      clearInterval(heartbeat);
      return;
    }
    try {
      const now = Date.now();
      const heartbeatLagMs = Math.max(0, now - lastHeartbeatAt - heartbeatIntervalMs);
      lastHeartbeatAt = now;
      res.write(': heartbeat\n\n');
      perfLogger.logPerf('sse.heartbeat', { clientId, heartbeatLagMs, activeClients: activeSSEClients.size });
    } catch {
      clearInterval(heartbeat);
    }
  }, heartbeatIntervalMs);

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(heartbeat);
    if (historicalFlushTimer) {
      clearTimeout(historicalFlushTimer);
      historicalFlushTimer = null;
    }
    historicalBuffer = [];
    activeSSEClients.delete(clientId);
    unregisterStream();
    const userStreams = (sseStreamsByUser.get(streamUserKey) || 1) - 1;
    if (userStreams > 0) sseStreamsByUser.set(streamUserKey, userStreams);
    else sseStreamsByUser.delete(streamUserKey);
    sseMetrics.connectionsClosed++;
    res.removeListener('drain', onDrain);
    eventBus.removeListener('message:persisted', onMessagePersisted);
    eventBus.removeListener('media:updated', onMediaUpdated);
    eventBus.removeListener('customer:updated', onCustomerUpdated);
    eventBus.removeListener('connection:status', onConnectionStatus);
    eventBus.removeListener('sync:progress', onSyncProgress);
  };

  req.on('close', cleanup);
  req.on('end', cleanup);
  res.on('error', cleanup);
});

router.getSSEMetrics = () => ({
  activeClients: activeSSEClients.size,
  maxConcurrentClients: MAX_CONCURRENT_SSE_CLIENTS,
  ...sseMetrics,
});

// Enforce admin authentication on connection lifecycle endpoints
router.use(authenticateToken);

// WhatsApp connection lifecycle endpoints
router.post('/connect/:salespersonId', validateUUIDParam, connect);
router.get('/status/:salespersonId', validateUUIDParam, getStatus);
router.get('/sync-status/:salespersonId', validateUUIDParam, getSyncStatus);
router.get('/qr/:salespersonId', validateUUIDParam, getQRCode);
router.post('/refresh-qr/:salespersonId', validateUUIDParam, refreshQRCode);
router.post('/disconnect/:salespersonId', validateUUIDParam, disconnect);

module.exports = router;
