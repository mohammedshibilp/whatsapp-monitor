const config = require('../../config/env');
const perfLogger = require('../../utils/perfLogger');

/**
 * Bounded, priority-aware background queue for Baileys encrypted media downloads.
 * Keeps live message DB persistence non-blocking by committing pending metadata first
 * and downloading binaries asynchronously with 'live' priority ahead of 'history'.
 */
class MediaDownloadQueue {
  constructor(overrides = {}) {
    this.liveQueue = [];
    this.historyQueue = [];
    this.inFlightKeys = new Set();
    this.sessionEpochs = new Map();
    this.sessionGenerations = new Map();
    this.activeWorkers = 0;
    this.activeJobPromises = new Set();
    this.consecutiveLivePicked = 0;
    this.shuttingDown = false;
    this.scheduleTimer = null;
    this.jobSeq = 0;

    this.metrics = {
      enqueued: 0,
      liveEnqueued: 0,
      historyEnqueued: 0,
      deduplicated: 0,
      completed: 0,
      failed: 0,
      timedOut: 0,
      retries: 0,
      staleDiscarded: 0,
      overflowDropped: 0,
      peakPendingJobs: 0,
    };

    this.handlers = {
      downloadAndSave: null,
      onReady: null,
      onFailed: null,
    };

    this.configOverrides = { ...overrides };
  }

  getSettings() {
    const base = config.queues || {};
    return {
      workerConcurrency: this.configOverrides.workerConcurrency ?? base.mediaWorkerConcurrency ?? 2,
      maxJobs: this.configOverrides.maxJobs ?? base.mediaQueueMaxJobs ?? 500,
      downloadTimeoutMs: this.configOverrides.downloadTimeoutMs ?? base.mediaDownloadTimeoutMs ?? 15000,
      maxRetries: this.configOverrides.maxRetries ?? base.mediaMaxRetries ?? 2,
      starvationMaxConsecutiveLive: this.configOverrides.starvationMaxConsecutiveLive ?? 8,
      shutdownGraceMs: this.configOverrides.shutdownGraceMs ?? base.shutdownGraceMs ?? 4000,
    };
  }

  configure(overrides = {}) {
    this.configOverrides = { ...this.configOverrides, ...overrides };
  }

  setHandlers(handlers = {}) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  _getEpoch(salespersonId) {
    return this.sessionEpochs.get(salespersonId) || 1;
  }

  bindSessionGeneration(salespersonId, socketGeneration) {
    if (!salespersonId || socketGeneration === undefined || socketGeneration === null) return;
    const prev = this.sessionGenerations.get(salespersonId);
    if (prev !== undefined && prev !== socketGeneration) {
      this.cancelSalesperson(salespersonId, 'superseded_generation');
    }
    this.sessionGenerations.set(salespersonId, socketGeneration);
  }

  cancelSalesperson(salespersonId, reason = 'cancelled') {
    if (!salespersonId) return 0;
    const nextEpoch = this._getEpoch(salespersonId) + 1;
    this.sessionEpochs.set(salespersonId, nextEpoch);

    let cleared = 0;
    const filterQueue = (arr) => {
      const kept = [];
      for (const job of arr) {
        if (job.salespersonId === salespersonId) {
          cleared++;
          job.cancelled = true;
          this.inFlightKeys.delete(job.dedupKey);
          job.resolveDone?.({ status: 'cancelled', reason });
        } else {
          kept.push(job);
        }
      }
      return kept;
    };

    this.liveQueue = filterQueue(this.liveQueue);
    this.historyQueue = filterQueue(this.historyQueue);
    return cleared;
  }

  _buildDedupKey(jobInput) {
    if (jobInput.mediaId) return `media:${jobInput.mediaId}`;
    return `msg:${jobInput.salespersonId}:${jobInput.whatsappMessageId || jobInput.messageId || Math.random()}`;
  }

  /**
   * Enqueue a media download task. Live messages receive strict priority over historical items.
   */
  enqueue(jobInput) {
    if (!jobInput || !jobInput.salespersonId || !jobInput.mediaId) {
      return { accepted: false, reason: 'invalid_job', done: Promise.resolve({ status: 'invalid' }) };
    }

    if (this.shuttingDown) {
      return { accepted: false, reason: 'shutting_down', done: Promise.resolve({ status: 'shutting_down' }) };
    }

    const dedupKey = this._buildDedupKey(jobInput);
    if (this.inFlightKeys.has(dedupKey)) {
      this.metrics.deduplicated++;
      perfLogger.logPerf('wa.media.deduplicated', {
        salespersonId: jobInput.salespersonId,
        mediaId: jobInput.mediaId,
        priority: jobInput.priority || 'history',
      });
      return { accepted: false, deduplicated: true, done: Promise.resolve({ status: 'deduplicated' }) };
    }

    if (jobInput.socketGeneration !== undefined && jobInput.socketGeneration !== null) {
      this.bindSessionGeneration(jobInput.salespersonId, jobInput.socketGeneration);
    }

    const settings = this.getSettings();
    const priority = jobInput.priority === 'live' ? 'live' : 'history';
    const pendingTotal = this.liveQueue.length + this.historyQueue.length;

    if (pendingTotal >= settings.maxJobs) {
      if (priority === 'live' && this.historyQueue.length > 0) {
        // Evict oldest lower-priority historical media download to keep room for live media
        const evicted = this.historyQueue.shift();
        if (evicted) {
          evicted.cancelled = true;
          this.inFlightKeys.delete(evicted.dedupKey);
          this.metrics.overflowDropped++;
          evicted.resolveDone?.({ status: 'evicted_for_live' });
        }
      } else {
        this.metrics.overflowDropped++;
        perfLogger.logPerf('wa.media.overflow', {
          salespersonId: jobInput.salespersonId,
          mediaId: jobInput.mediaId,
          priority,
          pendingTotal,
          maxJobs: settings.maxJobs,
        });
        return { accepted: false, overflow: true, reason: 'media_queue_full', done: Promise.resolve({ status: 'overflow' }) };
      }
    }

    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const epoch = this._getEpoch(jobInput.salespersonId);
    const job = {
      id: `mjob_${++this.jobSeq}`,
      dedupKey,
      priority,
      salespersonId: jobInput.salespersonId,
      conversationId: jobInput.conversationId || null,
      messageId: jobInput.messageId || null,
      whatsappMessageId: jobInput.whatsappMessageId || null,
      mediaId: jobInput.mediaId,
      rawMsg: jobInput.rawMsg,
      socket: jobInput.socket,
      fileName: jobInput.fileName,
      mimeType: jobInput.mimeType,
      socketGeneration: jobInput.socketGeneration ?? null,
      isSocketCurrent: jobInput.isSocketCurrent || null,
      epoch,
      enqueuedAt: Date.now(),
      attempts: 0,
      cancelled: false,
      done,
      resolveDone,
    };

    this.inFlightKeys.add(dedupKey);
    if (priority === 'live') {
      this.liveQueue.push(job);
      this.metrics.liveEnqueued++;
    } else {
      this.historyQueue.push(job);
      this.metrics.historyEnqueued++;
    }
    this.metrics.enqueued++;
    this.metrics.peakPendingJobs = Math.max(
      this.metrics.peakPendingJobs,
      this.liveQueue.length + this.historyQueue.length
    );

    perfLogger.logPerf('wa.media.enqueued', {
      salespersonId: job.salespersonId,
      mediaId: job.mediaId,
      priority,
      liveQueueDepth: this.liveQueue.length,
      historyQueueDepth: this.historyQueue.length,
    });

    this._scheduleDispatch();

    return {
      accepted: true,
      jobId: job.id,
      priority,
      dedupKey,
      done,
    };
  }

  isJobStale(job) {
    if (!job || job.cancelled || this.shuttingDown) return true;
    if (this._getEpoch(job.salespersonId) !== job.epoch) return true;
    if (
      job.socketGeneration !== null &&
      job.socketGeneration !== undefined &&
      this.sessionGenerations.has(job.salespersonId) &&
      this.sessionGenerations.get(job.salespersonId) !== job.socketGeneration
    ) {
      return true;
    }
    if (typeof job.isSocketCurrent === 'function') {
      try {
        if (!job.isSocketCurrent()) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  _pickNextJob(settings) {
    const hasLive = this.liveQueue.length > 0;
    const hasHistory = this.historyQueue.length > 0;
    if (!hasLive && !hasHistory) return null;

    // Prioritize live jobs while preventing total starvation of waiting history media jobs
    if (hasLive && (!hasHistory || this.consecutiveLivePicked < settings.starvationMaxConsecutiveLive)) {
      this.consecutiveLivePicked++;
      return this.liveQueue.shift();
    }

    if (hasHistory) {
      this.consecutiveLivePicked = 0;
      return this.historyQueue.shift();
    }

    this.consecutiveLivePicked = 0;
    return this.liveQueue.shift();
  }

  _scheduleDispatch() {
    if (this.shuttingDown || this.scheduleTimer) return;
    this.scheduleTimer = setImmediate(() => {
      this.scheduleTimer = null;
      this._dispatchWorkers();
    });
  }

  _dispatchWorkers() {
    if (this.shuttingDown) return;
    const settings = this.getSettings();

    while (this.activeWorkers < settings.workerConcurrency) {
      const job = this._pickNextJob(settings);
      if (!job) break;

      this.activeWorkers++;
      const promise = this._executeJob(job, settings).finally(() => {
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.inFlightKeys.delete(job.dedupKey);
        this.activeJobPromises.delete(promise);
        if (!this.shuttingDown) {
          this._dispatchWorkers();
        }
      });
      this.activeJobPromises.add(promise);
    }
  }

  async _executeJob(job, settings) {
    if (this.isJobStale(job)) {
      this.metrics.staleDiscarded++;
      perfLogger.logPerf('wa.media.stale_discarded', {
        salespersonId: job.salespersonId,
        mediaId: job.mediaId,
        priority: job.priority,
      });
      job.resolveDone({ status: 'stale_discarded' });
      return;
    }

    const downloadFn = this.handlers.downloadAndSave;
    if (typeof downloadFn !== 'function') {
      job.resolveDone({ status: 'no_handler' });
      return;
    }

    const maxAttempts = 1 + (settings.maxRetries ?? 2);
    let lastError = null;
    let timedOut = false;

    while (job.attempts < maxAttempts) {
      if (this.isJobStale(job)) {
        this.metrics.staleDiscarded++;
        job.resolveDone({ status: 'stale_discarded' });
        return;
      }

      job.attempts++;
      const attemptStartedAt = Date.now();
      try {
        const result = await this._runWithTimeout(
          () => downloadFn(job),
          settings.downloadTimeoutMs
        );

        if (this.isJobStale(job)) {
          this.metrics.staleDiscarded++;
          job.resolveDone({ status: 'stale_discarded' });
          return;
        }

        if (result && result.savedRecord) {
          this.metrics.completed++;
          perfLogger.logPerf('wa.media.completed', {
            salespersonId: job.salespersonId,
            mediaId: job.mediaId,
            priority: job.priority,
            attempts: job.attempts,
            waitMs: attemptStartedAt - job.enqueuedAt,
            durationMs: Date.now() - attemptStartedAt,
          });
          if (typeof this.handlers.onReady === 'function') {
            await Promise.resolve(this.handlers.onReady(job, result.savedRecord)).catch(() => {});
          }
          job.resolveDone({ status: 'ready', mediaRecord: result.savedRecord });
          return;
        }

        lastError = new Error(result?.reason || 'Empty or unavailable media buffer');
        if (result?.nonRetryable) {
          break;
        }
      } catch (err) {
        lastError = err;
        if (err?.code === 'MEDIA_DOWNLOAD_TIMEOUT') {
          timedOut = true;
          this.metrics.timedOut++;
        }
      }

      if (job.attempts < maxAttempts && !this.isJobStale(job)) {
        this.metrics.retries++;
        await new Promise((r) => setTimeout(r, 150 * job.attempts));
      }
    }

    this.metrics.failed++;
    perfLogger.logPerf(timedOut ? 'wa.media.timed_out' : 'wa.media.failed', {
      salespersonId: job.salespersonId,
      mediaId: job.mediaId,
      priority: job.priority,
      attempts: job.attempts,
      error: lastError?.message || 'download_failed',
    });

    if (typeof this.handlers.onFailed === 'function' && !this.isJobStale(job)) {
      await Promise.resolve(this.handlers.onFailed(job, lastError)).catch(() => {});
    }
    job.resolveDone({ status: 'failed', error: lastError?.message || 'download_failed' });
  }

  async _runWithTimeout(fn, timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`Media download timed out after ${timeoutMs}ms`);
            err.code = 'MEDIA_DOWNLOAD_TIMEOUT';
            reject(err);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async drain(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.liveQueue.length === 0 && this.historyQueue.length === 0 && this.activeWorkers === 0) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return false;
  }

  async shutdown(options = {}) {
    const settings = this.getSettings();
    const graceMs = options.graceMs ?? settings.shutdownGraceMs;
    this.shuttingDown = true;

    if (this.scheduleTimer) {
      clearImmediate(this.scheduleTimer);
      this.scheduleTimer = null;
    }

    let droppedQueued = 0;
    for (const q of [this.liveQueue, this.historyQueue]) {
      for (const job of q) {
        job.cancelled = true;
        this.inFlightKeys.delete(job.dedupKey);
        job.resolveDone?.({ status: 'shutdown' });
        droppedQueued++;
      }
    }
    this.liveQueue = [];
    this.historyQueue = [];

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

    perfLogger.logPerf('wa.media.shutdown_drain', {
      droppedQueuedJobs: droppedQueued,
      activeJobsWaited: activeBefore,
      drainedCleanly,
      graceMs,
    });

    return { droppedQueued, activeJobsWaited: activeBefore, drainedCleanly };
  }

  resetForTests() {
    if (this.scheduleTimer) {
      clearImmediate(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    for (const q of [this.liveQueue, this.historyQueue]) {
      for (const job of q) {
        job.cancelled = true;
        job.resolveDone?.({ status: 'reset' });
      }
    }
    this.liveQueue = [];
    this.historyQueue = [];
    this.inFlightKeys.clear();
    this.sessionEpochs.clear();
    this.sessionGenerations.clear();
    this.activeWorkers = 0;
    this.activeJobPromises.clear();
    this.consecutiveLivePicked = 0;
    this.shuttingDown = false;
    this.configOverrides = {};
    this.metrics = {
      enqueued: 0,
      liveEnqueued: 0,
      historyEnqueued: 0,
      deduplicated: 0,
      completed: 0,
      failed: 0,
      timedOut: 0,
      retries: 0,
      staleDiscarded: 0,
      overflowDropped: 0,
      peakPendingJobs: 0,
    };
  }

  getMetrics() {
    return {
      ...this.metrics,
      activeWorkers: this.activeWorkers,
      liveQueueDepth: this.liveQueue.length,
      historyQueueDepth: this.historyQueue.length,
      pendingJobs: this.liveQueue.length + this.historyQueue.length,
      shuttingDown: this.shuttingDown,
    };
  }
}

module.exports = {
  MediaDownloadQueue,
  mediaDownloadQueue: new MediaDownloadQueue(),
};
