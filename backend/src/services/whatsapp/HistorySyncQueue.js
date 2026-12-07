const config = require('../../config/env');
const perfLogger = require('../../utils/perfLogger');

/**
 * Estimates the approximate in-memory byte footprint of a compacted history payload
 * without throwing on Buffers, Longs, or circular structures.
 */
function estimatePayloadBytes(compactedPayload) {
  if (!compactedPayload) return 0;
  let bytes = 256;
  const msgs = compactedPayload.eligibleEntries || compactedPayload.messages || [];
  for (let i = 0; i < msgs.length; i++) {
    const item = msgs[i];
    const raw = item?.rawMsg || item;
    bytes += 320;
    const text =
      raw?.message?.conversation ||
      raw?.message?.extendedTextMessage?.text ||
      raw?.message?.imageMessage?.caption ||
      raw?.message?.documentMessage?.fileName ||
      raw?.message?.videoMessage?.caption ||
      '';
    if (typeof text === 'string') {
      bytes += text.length * 2;
    }
  }
  const contacts = compactedPayload.contacts || [];
  const chats = compactedPayload.chats || [];
  const lidMappings = compactedPayload.lidPnMappings || [];
  bytes += contacts.length * 160 + chats.length * 140 + lidMappings.length * 96;
  return bytes;
}

/**
 * Coordinates scheduling priority between live WhatsApp message bursts and background history batches.
 * Never aborts an open database transaction; pauses history ONLY between committed batches or queued chunks
 * while guaranteeing bounded starvation protection so background history cannot be starved forever.
 */
class LivePriorityCoordinator {
  constructor() {
    this.activeLiveCount = 0;
    this.waiters = new Set();
    this.totalLiveOperations = 0;
    this.totalLiveWaitMs = 0;
  }

  beginLiveOperation() {
    this.activeLiveCount++;
    this.totalLiveOperations++;
    const startedAt = Date.now();
    let ended = false;
    return () => {
      if (ended) return 0;
      ended = true;
      const durationMs = Date.now() - startedAt;
      this.totalLiveWaitMs += durationMs;
      this.activeLiveCount = Math.max(0, this.activeLiveCount - 1);
      if (this.activeLiveCount === 0) {
        const currentWaiters = Array.from(this.waiters);
        this.waiters.clear();
        for (const resolve of currentWaiters) {
          resolve();
        }
      }
      return durationMs;
    };
  }

  hasActiveLiveWork() {
    return this.activeLiveCount > 0;
  }

  /**
   * Yield execution between history batches whenever live traffic is active,
   * bounded by maxStarvationWaitMs so history still makes steady forward progress.
   */
  async yieldIfLivePending(options = {}) {
    const maxStarvationWaitMs = options.maxStarvationWaitMs ?? 5000;
    const checkAborted = options.checkAborted;

    if (!this.hasActiveLiveWork()) {
      await new Promise((resolve) => setImmediate(resolve));
      return { yielded: false, waitMs: 0 };
    }

    const waitStartedAt = Date.now();
    while (this.hasActiveLiveWork()) {
      if (typeof checkAborted === 'function' && checkAborted()) {
        return { yielded: true, waitMs: Date.now() - waitStartedAt, aborted: true };
      }

      const elapsed = Date.now() - waitStartedAt;
      const remaining = maxStarvationWaitMs - elapsed;
      if (remaining <= 0) {
        break;
      }

      const sliceMs = Math.min(remaining, 25);
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(onDone);
          resolve();
        }, sliceMs);
        const onDone = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.add(onDone);
      });
    }

    return {
      yielded: true,
      waitMs: Date.now() - waitStartedAt,
      starvationCapHit: Date.now() - waitStartedAt >= maxStarvationWaitMs,
    };
  }

  getMetrics() {
    return {
      activeLiveCount: this.activeLiveCount,
      totalLiveOperations: this.totalLiveOperations,
    };
  }

  reset() {
    this.activeLiveCount = 0;
    const currentWaiters = Array.from(this.waiters);
    this.waiters.clear();
    for (const resolve of currentWaiters) resolve();
    this.totalLiveOperations = 0;
    this.totalLiveWaitMs = 0;
  }
}

/**
 * Bounded, fair, per-salesperson FIFO scheduler for Baileys historical synchronization payloads.
 */
class HistorySyncQueue {
  constructor(overrides = {}) {
    this.liveCoordinator = new LivePriorityCoordinator();
    this.sessions = new Map();
    this.sessionOrder = [];
    this.roundRobinCursor = 0;
    this.activeWorkers = 0;
    this.activeJobPromises = new Set();
    this.shuttingDown = false;
    this.highWaterActive = false;
    this.scheduleTimer = null;
    this.jobSeq = 0;

    this.metrics = {
      enqueuedChunks: 0,
      completedChunks: 0,
      failedChunks: 0,
      staleDiscardedChunks: 0,
      overflowChunks: 0,
      droppedMessages: 0,
      retries: 0,
      highWaterTransitions: 0,
      lowWaterTransitions: 0,
      peakPendingChunks: 0,
      peakPendingMessages: 0,
      peakPendingBytes: 0,
    };

    this.handlers = {
      compactPayload: null,
      processChunk: null,
      onOverflow: null,
      onFailure: null,
    };

    this.configOverrides = { ...overrides };
  }

  getSettings() {
    const base = config.queues || {};
    return {
      workerConcurrency: this.configOverrides.workerConcurrency ?? base.historyWorkerConcurrency ?? 2,
      maxActivePerSession: this.configOverrides.maxActivePerSession ?? base.historyMaxActivePerSession ?? 1,
      maxPendingChunks: this.configOverrides.maxPendingChunks ?? base.historyQueueMaxChunks ?? 32,
      maxPendingMessages: this.configOverrides.maxPendingMessages ?? base.historyQueueMaxMessages ?? 25000,
      maxPendingBytes: this.configOverrides.maxPendingBytes ?? base.historyQueueMaxBytes ?? 32 * 1024 * 1024,
      highWaterPct: this.configOverrides.highWaterPct ?? base.historyQueueHighWaterPct ?? 80,
      lowWaterPct: this.configOverrides.lowWaterPct ?? base.historyQueueLowWaterPct ?? 50,
      starvationMaxWaitMs: this.configOverrides.starvationMaxWaitMs ?? base.historyStarvationMaxWaitMs ?? 5000,
      shutdownGraceMs: this.configOverrides.shutdownGraceMs ?? base.shutdownGraceMs ?? 4000,
    };
  }

  configure(overrides = {}) {
    this.configOverrides = { ...this.configOverrides, ...overrides };
  }

  setHandlers(handlers = {}) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  _getOrCreateSession(salespersonId) {
    let session = this.sessions.get(salespersonId);
    if (!session) {
      session = {
        salespersonId,
        epoch: 1,
        socketGeneration: null,
        pairedJid: null,
        queue: [],
        activeJobs: 0,
        pendingMessages: 0,
        pendingBytes: 0,
        overflowCount: 0,
        droppedChunks: 0,
        droppedMessages: 0,
        completedChunks: 0,
        failedChunks: 0,
        overflowed: false,
      };
      this.sessions.set(salespersonId, session);
      this.sessionOrder.push(salespersonId);
    }
    return session;
  }

  /**
   * Bind latest socket generation & paired JID so prior socket chunks become stale immediately on reconnect/reset.
   */
  bindSessionIdentity(salespersonId, { socketGeneration = null, pairedJid = null } = {}) {
    if (!salespersonId) return;
    const session = this._getOrCreateSession(salespersonId);
    if (socketGeneration !== null && socketGeneration !== undefined) {
      session.socketGeneration = socketGeneration;
    }
    if (pairedJid) {
      session.pairedJid = pairedJid;
    }
  }

  /**
   * Reset queue state & monotonic counters for a fresh QR connect or explicit session reset.
   */
  resetSession(salespersonId, options = {}) {
    if (!salespersonId) return;
    this.cancelSalesperson(salespersonId, options.reason || 'session_reset');
    const session = this._getOrCreateSession(salespersonId);
    session.overflowCount = 0;
    session.droppedChunks = 0;
    session.droppedMessages = 0;
    session.completedChunks = 0;
    session.failedChunks = 0;
    session.overflowed = false;
    if (options.socketGeneration !== undefined) {
      session.socketGeneration = options.socketGeneration;
    }
    if (options.pairedJid !== undefined) {
      session.pairedJid = options.pairedJid;
    }
  }

  /**
   * Cancel queued and in-flight work for a salesperson (disconnect, logout, purge, account swap).
   */
  cancelSalesperson(salespersonId, reason = 'cancelled') {
    if (!salespersonId) return 0;
    const session = this.sessions.get(salespersonId);
    if (!session) return 0;

    session.epoch++;
    const clearedChunks = session.queue.length;
    if (clearedChunks > 0) {
      for (const job of session.queue) {
        job.cancelled = true;
        job.resolveDone?.({ status: 'cancelled', reason });
      }
      session.queue = [];
    }
    session.pendingMessages = 0;
    session.pendingBytes = 0;
    this._updateWatermarkState();

    if (clearedChunks > 0) {
      perfLogger.logPerf('wa.queue.cancelled', {
        salespersonId,
        reason,
        clearedChunks,
        epoch: session.epoch,
      });
    }
    return clearedChunks;
  }

  getGlobalTotals() {
    let pendingChunks = 0;
    let pendingMessages = 0;
    let pendingBytes = 0;
    for (const session of this.sessions.values()) {
      pendingChunks += session.queue.length;
      pendingMessages += session.pendingMessages;
      pendingBytes += session.pendingBytes;
    }
    return { pendingChunks, pendingMessages, pendingBytes };
  }

  _updateWatermarkState() {
    const settings = this.getSettings();
    const { pendingChunks, pendingMessages, pendingBytes } = this.getGlobalTotals();

    this.metrics.peakPendingChunks = Math.max(this.metrics.peakPendingChunks, pendingChunks);
    this.metrics.peakPendingMessages = Math.max(this.metrics.peakPendingMessages, pendingMessages);
    this.metrics.peakPendingBytes = Math.max(this.metrics.peakPendingBytes, pendingBytes);

    const utilizationPct = Math.max(
      settings.maxPendingChunks > 0 ? (pendingChunks / settings.maxPendingChunks) * 100 : 0,
      settings.maxPendingMessages > 0 ? (pendingMessages / settings.maxPendingMessages) * 100 : 0,
      settings.maxPendingBytes > 0 ? (pendingBytes / settings.maxPendingBytes) * 100 : 0
    );

    if (!this.highWaterActive && utilizationPct >= settings.highWaterPct) {
      this.highWaterActive = true;
      this.metrics.highWaterTransitions++;
      perfLogger.logPerf('wa.queue.backpressure_high', {
        pendingChunks,
        pendingMessages,
        pendingBytes,
        utilizationPct: Math.round(utilizationPct * 10) / 10,
      });
    } else if (this.highWaterActive && utilizationPct <= settings.lowWaterPct) {
      this.highWaterActive = false;
      this.metrics.lowWaterTransitions++;
      perfLogger.logPerf('wa.queue.backpressure_low', {
        pendingChunks,
        pendingMessages,
        pendingBytes,
        utilizationPct: Math.round(utilizationPct * 10) / 10,
      });
    }

    return { pendingChunks, pendingMessages, pendingBytes, utilizationPct };
  }

  /**
   * Compact and enqueue a Baileys historical payload synchronously before holding it in memory.
   */
  enqueue(context, historyData, options = {}) {
    const salespersonId = context?.salespersonId;
    if (!salespersonId) {
      return { accepted: false, reason: 'missing_salesperson', done: Promise.resolve({ status: 'rejected' }) };
    }

    if (this.shuttingDown) {
      return { accepted: false, reason: 'shutting_down', done: Promise.resolve({ status: 'shutting_down' }) };
    }

    const session = this._getOrCreateSession(salespersonId);

    // Track socket generation / paired JID consistently if passed on context
    if (context.socketGeneration !== undefined && context.socketGeneration !== null) {
      if (session.socketGeneration !== null && session.socketGeneration !== context.socketGeneration) {
        // New socket generation supersedes older queued chunks for this salesperson
        this.cancelSalesperson(salespersonId, 'superseded_generation');
      }
      session.socketGeneration = context.socketGeneration;
    }
    if (context.pairedJid) {
      if (session.pairedJid && session.pairedJid !== context.pairedJid) {
        this.cancelSalesperson(salespersonId, 'paired_jid_changed');
      }
      session.pairedJid = context.pairedJid;
    }

    // Immediate pre-queue compaction: strip >72h messages, protocols, broadcasts, and heavy unused fields
    const compactFn = options.compactPayload || this.handlers.compactPayload;
    const compacted = typeof compactFn === 'function'
      ? compactFn(context, historyData, options)
      : {
          eligibleEntries: Array.isArray(historyData?.messages)
            ? historyData.messages.map((rawMsg) => ({ rawMsg, ts: 0 }))
            : [],
          contacts: Array.isArray(historyData?.contacts) ? historyData.contacts : [],
          chats: Array.isArray(historyData?.chats) ? historyData.chats : [],
          lidPnMappings: Array.isArray(historyData?.lidPnMappings) ? historyData.lidPnMappings : [],
          syncType: historyData?.syncType,
          progress: historyData?.progress,
          preFiltered: {
            messagesReceived: Array.isArray(historyData?.messages) ? historyData.messages.length : 0,
            messagesWithinWindow: Array.isArray(historyData?.messages) ? historyData.messages.length : 0,
            messagesOutsideWindow: 0,
            messagesInvalidTimestamp: 0,
            unsupportedMessagesSkipped: 0,
            mediaOperationsAvoided: 0,
          },
          runNowMs: options.nowMs ?? Date.now(),
        };

    const settings = this.getSettings();
    const totals = this.getGlobalTotals();
    let eligibleCount = Array.isArray(compacted.eligibleEntries) ? compacted.eligibleEntries.length : 0;
    let estimatedBytes = estimatePayloadBytes(compacted);
    let trimmedMessages = 0;

    // Backpressure check against bounded caps
    const exceedsChunks = totals.pendingChunks + 1 > settings.maxPendingChunks;
    const exceedsMsgs = totals.pendingMessages + eligibleCount > settings.maxPendingMessages;
    const exceedsBytes = totals.pendingBytes + estimatedBytes > settings.maxPendingBytes;

    if (exceedsChunks || exceedsMsgs || exceedsBytes) {
      // Attempt partial tail-shedding ONLY when chunk slot is free and some messages still fit within budget
      const msgRoom = Math.max(0, settings.maxPendingMessages - totals.pendingMessages);
      const bytesRoom = Math.max(0, settings.maxPendingBytes - totals.pendingBytes);
      const canPartialFit = !exceedsChunks && eligibleCount > 0 && msgRoom > 0 && bytesRoom >= 512;

      if (canPartialFit) {
        // Eligible messages were already sorted newest-first in compaction; retain newest messages up to budget
        let keepCount = Math.min(eligibleCount, msgRoom);
        const avgMsgBytes = Math.max(256, Math.ceil(estimatedBytes / Math.max(1, eligibleCount)));
        const maxMsgsByBytes = Math.floor(Math.max(0, bytesRoom - 512) / avgMsgBytes);
        keepCount = Math.min(keepCount, maxMsgsByBytes);

        if (keepCount > 0) {
          trimmedMessages = eligibleCount - keepCount;
          compacted.eligibleEntries = compacted.eligibleEntries.slice(0, keepCount);
          eligibleCount = keepCount;
          estimatedBytes = estimatePayloadBytes(compacted);
          compacted.overflowTrimmedMessages = trimmedMessages;
          session.overflowed = true;
          session.overflowCount++;
          session.droppedMessages += trimmedMessages;
          this.metrics.droppedMessages += trimmedMessages;
          this.metrics.overflowChunks++;

          perfLogger.logPerf('wa.queue.overflow', {
            salespersonId,
            policy: 'partial_trim',
            keptMessages: keepCount,
            droppedMessages: trimmedMessages,
            pendingChunks: totals.pendingChunks,
            pendingMessages: totals.pendingMessages,
          });

          this._notifyOverflow(context, {
            policy: 'partial_trim',
            droppedChunks: session.droppedChunks,
            droppedMessages: session.droppedMessages,
            keptMessages: keepCount,
          });
        } else {
          return this._shedIncomingChunk(context, session, compacted, totals, settings);
        }
      } else {
        return this._shedIncomingChunk(context, session, compacted, totals, settings);
      }
    }

    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      id: `hjob_${++this.jobSeq}`,
      salespersonId,
      epoch: session.epoch,
      socketGeneration: context.socketGeneration ?? null,
      pairedJid: context.pairedJid ?? session.pairedJid ?? null,
      context,
      compacted,
      options,
      eligibleCount,
      estimatedBytes,
      trimmedMessages,
      enqueuedAt: Date.now(),
      attempts: 0,
      cancelled: false,
      done,
      resolveDone,
    };

    session.queue.push(job);
    session.pendingMessages += eligibleCount;
    session.pendingBytes += estimatedBytes;
    this.metrics.enqueuedChunks++;
    const wm = this._updateWatermarkState();

    perfLogger.logPerf('wa.queue.enqueued', {
      salespersonId,
      jobId: job.id,
      syncType: compacted.syncType ?? null,
      rawMessages: compacted.preFiltered?.messagesReceived ?? eligibleCount,
      compactedMessages: eligibleCount,
      estimatedBytes,
      sessionQueueDepth: session.queue.length,
      globalPendingChunks: wm.pendingChunks,
      globalPendingMessages: wm.pendingMessages,
      globalPendingBytes: wm.pendingBytes,
    });

    this._scheduleDispatch();

    return {
      accepted: true,
      trimmed: trimmedMessages > 0,
      trimmedMessages,
      jobId: job.id,
      queueDepth: wm.pendingChunks,
      sessionQueueDepth: session.queue.length,
      estimatedBytes,
      done,
    };
  }

  _shedIncomingChunk(context, session, compacted, totals, settings) {
    const droppedMsgs = Array.isArray(compacted.eligibleEntries) ? compacted.eligibleEntries.length : 0;
    session.overflowed = true;
    session.overflowCount++;
    session.droppedChunks++;
    session.droppedMessages += droppedMsgs;
    this.metrics.overflowChunks++;
    this.metrics.droppedMessages += droppedMsgs;

    perfLogger.logPerf('wa.queue.overflow', {
      salespersonId: session.salespersonId,
      policy: 'shed_chunk',
      droppedMessages: droppedMsgs,
      pendingChunks: totals.pendingChunks,
      maxPendingChunks: settings.maxPendingChunks,
      pendingMessages: totals.pendingMessages,
      maxPendingMessages: settings.maxPendingMessages,
      pendingBytes: totals.pendingBytes,
      maxPendingBytes: settings.maxPendingBytes,
    });

    this._notifyOverflow(context, {
      policy: 'shed_chunk',
      droppedChunks: session.droppedChunks,
      droppedMessages: session.droppedMessages,
      droppedChunkMessages: droppedMsgs,
    });

    return {
      accepted: false,
      overflow: true,
      reason: 'queue_capacity_exceeded',
      droppedMessages: droppedMsgs,
      done: Promise.resolve({ status: 'overflow_shed', droppedMessages: droppedMsgs }),
    };
  }

  _notifyOverflow(context, overflowDetails) {
    if (typeof this.handlers.onOverflow === 'function') {
      Promise.resolve(this.handlers.onOverflow(context, overflowDetails)).catch((err) => {
        console.warn('[HistorySyncQueue] Overflow notification notice:', err.message);
      });
    }
  }

  isJobStale(job) {
    if (!job || job.cancelled || this.shuttingDown) return true;
    const session = this.sessions.get(job.salespersonId);
    if (!session || session.epoch !== job.epoch) return true;

    if (
      job.socketGeneration !== null &&
      job.socketGeneration !== undefined &&
      session.socketGeneration !== null &&
      session.socketGeneration !== job.socketGeneration
    ) {
      return true;
    }

    if (typeof job.context?.isSocketCurrent === 'function') {
      try {
        if (!job.context.isSocketCurrent()) return true;
      } catch {
        return true;
      }
    }

    if (job.pairedJid && session.pairedJid && job.pairedJid !== session.pairedJid) {
      return true;
    }

    if (job.pairedJid && typeof job.context?.getPairedJid === 'function') {
      const currentPaired = job.context.getPairedJid();
      if (currentPaired && currentPaired !== job.pairedJid) {
        return true;
      }
    }

    return false;
  }

  _pickNextRunnableJob(settings) {
    const n = this.sessionOrder.length;
    if (n === 0) return null;

    for (let offset = 0; offset < n; offset++) {
      const idx = (this.roundRobinCursor + offset) % n;
      const salespersonId = this.sessionOrder[idx];
      const session = this.sessions.get(salespersonId);
      if (!session || session.queue.length === 0) continue;
      if (session.activeJobs >= settings.maxActivePerSession) continue;

      // Dequeue oldest chunk for this salesperson (strict FIFO per rep)
      const job = session.queue.shift();
      session.pendingMessages = Math.max(0, session.pendingMessages - job.eligibleCount);
      session.pendingBytes = Math.max(0, session.pendingBytes - job.estimatedBytes);
      this._updateWatermarkState();

      // Advance cursor to next salesperson so no single rep monopolizes global workers
      this.roundRobinCursor = (idx + 1) % n;
      return { session, job };
    }

    return null;
  }

  _scheduleDispatch() {
    if (this.shuttingDown || this.scheduleTimer) return;
    this.scheduleTimer = setImmediate(() => {
      this.scheduleTimer = null;
      this._dispatchAvailableWorkers();
    });
  }

  _dispatchAvailableWorkers() {
    if (this.shuttingDown) return;
    const settings = this.getSettings();

    while (this.activeWorkers < settings.workerConcurrency) {
      const picked = this._pickNextRunnableJob(settings);
      if (!picked) break;

      const { session, job } = picked;
      session.activeJobs++;
      this.activeWorkers++;

      const workerPromise = this._runWorkerJob(session, job, settings)
        .finally(() => {
          session.activeJobs = Math.max(0, session.activeJobs - 1);
          this.activeWorkers = Math.max(0, this.activeWorkers - 1);
          this.activeJobPromises.delete(workerPromise);
          if (!this.shuttingDown) {
            this._dispatchAvailableWorkers();
          }
        });

      this.activeJobPromises.add(workerPromise);
    }
  }

  async _runWorkerJob(session, job, settings) {
    if (this.isJobStale(job)) {
      this.metrics.staleDiscardedChunks++;
      perfLogger.logPerf('wa.queue.stale_discarded', {
        salespersonId: job.salespersonId,
        jobId: job.id,
        reason: 'pre_execution_stale',
      });
      job.resolveDone({ status: 'stale_discarded' });
      return;
    }

    const waitMs = Date.now() - job.enqueuedAt;
    const processFn = job.options?.processChunk || this.handlers.processChunk;
    if (typeof processFn !== 'function') {
      job.resolveDone({ status: 'no_processor' });
      return;
    }

    const maxAttempts = 2; // Initial try + 1 bounded retry for transient DB connectivity drops
    while (job.attempts < maxAttempts) {
      if (this.isJobStale(job)) {
        this.metrics.staleDiscardedChunks++;
        job.resolveDone({ status: 'stale_discarded' });
        return;
      }

      job.attempts++;
      try {
        const result = await processFn(job.context, job.compacted, {
          ...job.options,
          jobId: job.id,
          queueWaitMs: waitMs,
          sessionOverflowed: session.overflowed,
          sessionDroppedMessages: session.droppedMessages,
          sessionDroppedChunks: session.droppedChunks,
          checkAborted: () => this.isJobStale(job),
          yieldBetweenBatches: () =>
            this.liveCoordinator.yieldIfLivePending({
              maxStarvationWaitMs: settings.starvationMaxWaitMs,
              checkAborted: () => this.isJobStale(job),
            }),
        });

        if (this.isJobStale(job) && result?.aborted) {
          this.metrics.staleDiscardedChunks++;
          job.resolveDone({ status: 'stale_discarded', partialResult: result });
          return;
        }

        session.completedChunks++;
        this.metrics.completedChunks++;
        job.resolveDone({ status: 'completed', result });
        return;
      } catch (err) {
        const isTransient =
          err?.code === 'ECONNRESET' ||
          err?.code === 'ETIMEDOUT' ||
          err?.code === 'ECONNREFUSED' ||
          err?.code === '40001' ||
          err?.code === '40P01' ||
          err?.code === '53300';

        if (isTransient && job.attempts < maxAttempts && !this.isJobStale(job)) {
          this.metrics.retries++;
          perfLogger.logPerf('wa.queue.retry', {
            salespersonId: job.salespersonId,
            jobId: job.id,
            attempt: job.attempts,
            error: err.message,
          });
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }

        session.failedChunks++;
        this.metrics.failedChunks++;
        perfLogger.logPerf('wa.queue.failed', {
          salespersonId: job.salespersonId,
          jobId: job.id,
          attempts: job.attempts,
          error: err.message,
        });

        if (typeof this.handlers.onFailure === 'function') {
          await Promise.resolve(this.handlers.onFailure(job.context, err, job)).catch(() => {});
        }
        job.resolveDone({ status: 'failed', error: err.message });
        return;
      }
    }
  }

  /**
   * Wait briefly for queued work to drain (helpful in deterministic tests).
   */
  async drain(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const totals = this.getGlobalTotals();
      if (totals.pendingChunks === 0 && this.activeWorkers === 0) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return false;
  }

  /**
   * Graceful shutdown: stop accepting new jobs, clear unstarted queue items,
   * and wait bounded grace for active batch transactions to complete cleanly.
   */
  async shutdown(options = {}) {
    const settings = this.getSettings();
    const graceMs = options.graceMs ?? settings.shutdownGraceMs;
    this.shuttingDown = true;

    if (this.scheduleTimer) {
      clearImmediate(this.scheduleTimer);
      this.scheduleTimer = null;
    }

    let droppedQueued = 0;
    for (const session of this.sessions.values()) {
      session.epoch++;
      for (const job of session.queue) {
        job.cancelled = true;
        job.resolveDone?.({ status: 'shutdown' });
        droppedQueued++;
      }
      session.queue = [];
      session.pendingMessages = 0;
      session.pendingBytes = 0;
    }
    this._updateWatermarkState();

    const activeBefore = this.activeJobPromises.size;
    let drainedCleanly = true;
    if (activeBefore > 0) {
      const allDone = Promise.allSettled(Array.from(this.activeJobPromises));
      const timedOut = await Promise.race([
        allDone.then(() => false),
        new Promise((resolve) => setTimeout(() => resolve(true), graceMs)),
      ]);
      drainedCleanly = !timedOut;
    }

    perfLogger.logPerf('wa.queue.shutdown_drain', {
      droppedQueuedChunks: droppedQueued,
      activeJobsWaited: activeBefore,
      drainedCleanly,
      graceMs,
    });

    return { droppedQueued, activeJobsWaited: activeBefore, drainedCleanly };
  }

  /**
   * Reset all queue state cleanly (intended for automated tests).
   */
  resetForTests() {
    if (this.scheduleTimer) {
      clearImmediate(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    for (const session of this.sessions.values()) {
      for (const job of session.queue) {
        job.cancelled = true;
        job.resolveDone?.({ status: 'reset' });
      }
    }
    this.sessions.clear();
    this.sessionOrder = [];
    this.roundRobinCursor = 0;
    this.activeWorkers = 0;
    this.activeJobPromises.clear();
    this.shuttingDown = false;
    this.highWaterActive = false;
    this.configOverrides = {};
    this.liveCoordinator.reset();
    this.metrics = {
      enqueuedChunks: 0,
      completedChunks: 0,
      failedChunks: 0,
      staleDiscardedChunks: 0,
      overflowChunks: 0,
      droppedMessages: 0,
      retries: 0,
      highWaterTransitions: 0,
      lowWaterTransitions: 0,
      peakPendingChunks: 0,
      peakPendingMessages: 0,
      peakPendingBytes: 0,
    };
  }

  getMetrics() {
    const totals = this.getGlobalTotals();
    return {
      ...this.metrics,
      activeWorkers: this.activeWorkers,
      pendingChunks: totals.pendingChunks,
      pendingMessages: totals.pendingMessages,
      pendingBytes: totals.pendingBytes,
      highWaterActive: this.highWaterActive,
      shuttingDown: this.shuttingDown,
      live: this.liveCoordinator.getMetrics(),
      activeSessions: this.sessions.size,
    };
  }
}

module.exports = {
  HistorySyncQueue,
  LivePriorityCoordinator,
  estimatePayloadBytes,
  historySyncQueue: new HistorySyncQueue(),
};
