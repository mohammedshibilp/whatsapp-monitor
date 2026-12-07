const os = require('os');
const crypto = require('crypto');
const db = require('../../config/db');
const config = require('../../config/env');
const perfLogger = require('../../utils/perfLogger');
const { opaqueAccountId, elapsedSince } = require('./syncDiagnostics');
const HistorySyncJobModel = require('../../models/historySyncJobModel');
const MediaDownloadJobModel = require('../../models/mediaDownloadJobModel');
const WhatsAppSessionModel = require('../../models/whatsappSessionModel');
const SalespersonModel = require('../../models/salespersonModel');
const { historySyncQueue } = require('./HistorySyncQueue');

const { INSTANCE_ID } = require('./instanceIdentity');

class DurableSyncCoordinator {
  constructor() {
    this.instanceId = INSTANCE_ID;
    this.activeWorkers = 0;
    this.activePromises = new Set();
    this.shuttingDown = false;
    this.pumpScheduled = false;
    this.retryWakeTimer = null;
    this.retentionTimer = null;
    this.handlers = {
      compactPayload: null,
      executeChunk: null,
      resolveSessionContext: null,
      onProgressUpdate: null,
    };
    this.metrics = {
      chunksStaged: 0,
      chunksDeduplicated: 0,
      chunksRejectedCapacity: 0,
      chunksRejectedDbError: 0,
      messagesStaged: 0,
      messagesRejectedUnstaged: 0,
      jobsRecoveredOnStartup: 0,
      jobsQuarantined: 0,
      jobsCompleted: 0,
      jobsRetried: 0,
      jobsFailed: 0,
      mediaJobsRecovered: 0,
      lastRecoveryDurationMs: 0,
    };
  }

  setHandlers(handlers = {}) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  getInstanceId() {
    return this.instanceId;
  }

  /**
   * Stage an eligible compacted history payload durably into PostgreSQL BEFORE acknowledging acceptance.
   * Never silently drops eligible work; returns accepted=false explicitly if DB unavailable or capacity full.
   */
  async stageHistoryChunk(context, compactedPayload, options = {}) {
    const salespersonId = context?.salespersonId;
    if (!salespersonId || !compactedPayload) {
      return { accepted: false, durable: false, reason: 'invalid_input' };
    }
    if (this.shuttingDown) {
      return { accepted: false, durable: false, reason: 'shutting_down' };
    }

    const accountEpoch = Number(context.accountEpoch || 1);
    const pairedJid = context.pairedJid || (typeof context.getPairedJid === 'function' ? context.getPairedJid() : null) || null;
    const socketGeneration = context.socketGeneration ?? null;
    const eligibleCount = Array.isArray(compactedPayload.eligibleEntries) ? compactedPayload.eligibleEntries.length : 0;

    try {
      const res = await HistorySyncJobModel.stageJob({
        salespersonId,
        accountEpoch,
        pairedJid,
        socketGeneration,
        compactedPayload,
        dedupKey: options.dedupKey || null,
        chunkOrder: compactedPayload.chunkOrder ?? null,
        limitsOverride: options.limitsOverride || {},
      });

      if (!res.accepted) {
        if (res.reason === 'durable_capacity_exceeded' || res.reason === 'account_capacity_exceeded') {
          this.metrics.chunksRejectedCapacity++;
        } else {
          this.metrics.chunksRejectedDbError++;
        }
        this.metrics.messagesRejectedUnstaged += eligibleCount;
        perfLogger.logPerf('wa.durable.stage_rejected', {
          salespersonId,
          reason: res.reason,
          eligibleCount,
          activeJobs: res.activeJobs,
          activeBytes: res.activeBytes,
        });
        return {
          accepted: false,
          durable: false,
          overflow: Boolean(res.overflow),
          reason: res.reason,
          rejectedUnstagedMessages: eligibleCount,
          activeJobs: res.activeJobs,
          activeBytes: res.activeBytes,
        };
      }

      if (res.duplicate) {
        this.metrics.chunksDeduplicated++;
      } else {
        this.metrics.chunksStaged++;
        this.metrics.messagesStaged += eligibleCount;
      }

      perfLogger.logPerf('wa.durable.staged', {
        salespersonId,
        jobId: res.job?.id || null,
        duplicate: Boolean(res.duplicate),
        eligibleCount,
        accountEpoch,
        activeJobs: res.activeJobs,
        storagePressurePct: res.storagePressurePct ?? null,
        highWaterActive: Boolean(res.highWaterActive),
      });

      this.triggerPump();

      return {
        accepted: true,
        durable: true,
        duplicate: Boolean(res.duplicate),
        job: res.job,
        jobId: res.job?.id || null,
        highWaterActive: Boolean(res.highWaterActive),
        storagePressurePct: res.storagePressurePct ?? 0,
      };
    } catch (err) {
      this.metrics.chunksRejectedDbError++;
      this.metrics.messagesRejectedUnstaged += eligibleCount;
      perfLogger.logPerf('wa.durable.stage_error', {
        salespersonId,
        eligibleCount,
        error: err.message,
      });
      return {
        accepted: false,
        durable: false,
        reason: db.isConnectionError?.(err) ? 'db_unavailable' : 'durable_stage_error',
        error: err.message,
        rejectedUnstagedMessages: eligibleCount,
      };
    }
  }

  /**
   * Recover unfinished durable history & media jobs on backend startup without blocking HTTP liveness.
   */
  async recoverOnStartup({ quarantineMismatched = true, autoStartPump = true } = {}) {
    const startAt = Date.now();
    if (!db.getStatus().connected) {
      return { skipped: true, reason: 'db_not_connected', reconciledCount: 0, quarantinedCount: 0 };
    }

    const historyRec = await HistorySyncJobModel.reconcileExpiredLeases();
    const mediaRec = await MediaDownloadJobModel.reconcileExpiredLeasesAndTtl();
    let quarantinedCount = 0;

    if (quarantineMismatched) {
      // Check sessions whose epoch or paired_jid moved past unfinished jobs
      const sessRes = await db.query(
        `SELECT DISTINCT ws.salesperson_id, ws.account_epoch, ws.paired_jid, ws.status
         FROM whatsapp_sessions ws
         WHERE EXISTS (
           SELECT 1 FROM history_sync_jobs j
           WHERE j.salesperson_id = ws.salesperson_id
             AND j.status IN ('pending', 'processing', 'retry_wait')
         );`
      );
      for (const s of sessRes.rows || []) {
        if (s.status === 'Disconnected') {
          quarantinedCount += await HistorySyncJobModel.quarantineObsoleteJobs(s.salesperson_id, {
            reason: 'session_disconnected_before_recovery',
          });
        } else {
          quarantinedCount += await HistorySyncJobModel.quarantineObsoleteJobs(s.salesperson_id, {
            minValidEpoch: Number(s.account_epoch || 1),
            validPairedJid: s.paired_jid || null,
            reason: 'stale_account_epoch_or_jid',
          });
        }
      }
    }

    const pendingStats = await HistorySyncJobModel.getQueueStats();
    this.metrics.jobsRecoveredOnStartup += pendingStats.pendingJobs + pendingStats.retryWaitJobs;
    this.metrics.jobsQuarantined += quarantinedCount;
    this.metrics.lastRecoveryDurationMs = Date.now() - startAt;

    perfLogger.logPerf('wa.durable.startup_recovered', {
      instanceId: this.instanceId,
      reconciledLeases: historyRec.reconciledCount,
      mediaLeasesReconciled: mediaRec.leasesReconciledCount,
      mediaTtlExpired: mediaRec.ttlExpiredCount,
      quarantinedCount,
      pendingJobs: pendingStats.pendingJobs,
      retryWaitJobs: pendingStats.retryWaitJobs,
      durationMs: this.metrics.lastRecoveryDurationMs,
    });

    if (autoStartPump && (pendingStats.pendingJobs > 0 || pendingStats.retryWaitJobs > 0)) {
      this.triggerPump();
    }

    this._ensureRetentionTimer();

    return {
      skipped: false,
      reconciledCount: historyRec.reconciledCount,
      mediaReconciled: mediaRec,
      quarantinedCount,
      pendingJobs: pendingStats.pendingJobs,
      retryWaitJobs: pendingStats.retryWaitJobs,
      durationMs: this.metrics.lastRecoveryDurationMs,
    };
  }

  _ensureRetentionTimer() {
    // Destructive retention is off unless the operator opts in explicitly (see docs/PHASE_14_OPERATIONS.md section 8).
    if (process.env.WA_DESTRUCTIVE_RETENTION_ENABLED !== 'true') return;
    if (this.retentionTimer || this.shuttingDown) return;
    this.retentionTimer = setInterval(() => {
      if (this.shuttingDown || !db.getStatus().connected) return;
      HistorySyncJobModel.pruneCompletedRetention({ confirmDestructive: true }).catch(() => {});
    }, 60 * 60 * 1000);
    if (typeof this.retentionTimer.unref === 'function') {
      this.retentionTimer.unref();
    }
  }

  triggerPump() {
    if (this.shuttingDown || this.pumpScheduled) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this._pumpWorkers();
    });
  }

  _scheduleRetryWakeup() {
    if (this.shuttingDown || this.retryWakeTimer) return;
    this.retryWakeTimer = setTimeout(() => {
      this.retryWakeTimer = null;
      if (!this.shuttingDown) {
        this._pumpWorkers();
      }
    }, 500);
    if (typeof this.retryWakeTimer.unref === 'function') {
      this.retryWakeTimer.unref();
    }
  }

  _pumpWorkers() {
    if (this.shuttingDown || !db.getStatus().connected) return;
    const maxWorkers = config.queues?.historyWorkerConcurrency ?? 2;

    while (this.activeWorkers < maxWorkers) {
      this.activeWorkers++;
      const promise = this._claimAndRunOne().finally(() => {
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.activePromises.delete(promise);
      });
      this.activePromises.add(promise);
    }
  }

  async _claimAndRunOne() {
    const leaseMs = config.queues?.durableJobLeaseMs ?? 60000;
    while (!this.shuttingDown && db.getStatus().connected) {
      let claimed = null;
      try {
        claimed = await HistorySyncJobModel.claimNextJob(this.instanceId, { leaseMs });
      } catch (claimErr) {
        perfLogger.logPerf('wa.durable.claim_error', { error: claimErr.message });
        if (db.isConnectionError?.(claimErr)) {
          this._scheduleRetryWakeup();
        }
        return;
      }

      if (!claimed) {
        // Check if retry_wait jobs exist waiting on next_retry_at
        try {
          const stats = await HistorySyncJobModel.getQueueStats();
          if (stats.retryWaitJobs > 0 && !this.shuttingDown) {
            this._scheduleRetryWakeup();
          }
        } catch {
          // Ignore stats probe error
        }
        return;
      }

      await this._executeClaimedJob(claimed, leaseMs);
    }
  }

  async _executeClaimedJob(job, leaseMs) {
    perfLogger.logPerf('wa.durable.job_claimed', {
      acct: opaqueAccountId(job.salesperson_id),
      jobId: job.id,
      attempt: job.attempt_count ?? null,
      jobAgeMs: elapsedSince(job.created_at ? new Date(job.created_at).getTime() : null),
    });
    const executeFn = this.handlers.executeChunk;
    if (typeof executeFn !== 'function') {
      await HistorySyncJobModel.markRetryOrFailed(job.id, this.instanceId, 'No executeChunk handler registered', {
        forceFailed: false,
      }).catch(() => {});
      return;
    }

    try {
      // Verify current session epoch & paired identity fencing BEFORE committing anything
      const dbSess = await WhatsAppSessionModel.findBySalespersonId(job.salesperson_id);

      // Missing session row is TEMPORARY (never treated as epoch 1, which would bypass the fence).
      // Release the job for bounded retry; it is not quarantined or completed.
      if (!dbSess) {
        perfLogger.logPerf('wa.durable.session_row_missing', {
          salespersonId: job.salesperson_id,
          jobId: job.id,
          attempt: job.attempt_count,
        });
        const missingRow = await HistorySyncJobModel.markRetryOrFailed(job.id, this.instanceId, 'session_row_missing', {}).catch(() => null);
        if (missingRow?.status === 'failed') await this._reportJobFailure(job, 'session_row_missing');
        this.metrics.jobsRetried++;
        return;
      }

      const currentEpoch = Number(dbSess.account_epoch || 1);
      const currentPairedJid = dbSess.paired_jid || null;

      if (Number(job.account_epoch || 1) < currentEpoch || (job.paired_jid && currentPairedJid && job.paired_jid !== currentPairedJid)) {
        perfLogger.logPerf('wa.durable.stale_job_rejected', {
          salespersonId: job.salesperson_id,
          jobId: job.id,
          jobEpoch: Number(job.account_epoch || 1),
          currentEpoch,
        });
        await db.query(
          `UPDATE history_sync_jobs
           SET status = 'quarantined',
               worker_owner = NULL,
               lease_expires_at = NULL,
               encrypted_payload = NULL,
               payload_pruned_at = CURRENT_TIMESTAMP,
               last_error = 'stale_account_epoch_or_paired_jid',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND worker_owner = $2;`,
          [job.id, this.instanceId]
        );
        this.metrics.jobsQuarantined++;
        return;
      }

      const compacted = HistorySyncJobModel.decryptPayload(job.encrypted_payload);
      const repRow = await SalespersonModel.findById(job.salesperson_id);
      let resolvedCtx = typeof this.handlers.resolveSessionContext === 'function'
        ? this.handlers.resolveSessionContext(job.salesperson_id)
        : null;
      // An in-memory session is only used when it belongs to the same epoch and paired account as the DB.
      // Otherwise the job runs with DB-fenced context only (no socket) and the batch fence still applies.
      if (resolvedCtx && (
        Number(resolvedCtx.accountEpoch || 1) !== currentEpoch ||
        (resolvedCtx.pairedJid && currentPairedJid && resolvedCtx.pairedJid !== currentPairedJid) ||
        (job.salesperson_id !== resolvedCtx.salespersonId && resolvedCtx.salespersonId)
      )) {
        perfLogger.logPerf('wa.durable.session_context_mismatch', {
          salespersonId: job.salesperson_id,
          jobId: job.id,
        });
        resolvedCtx = null;
      }

      const execContext = {
        salespersonId: job.salesperson_id,
        salespersonName: resolvedCtx?.salespersonName || repRow?.name || 'Salesperson',
        salespersonPhone: resolvedCtx?.salespersonPhone || repRow?.phone_number || '',
        socket: resolvedCtx?.socket || null,
        socketGeneration: resolvedCtx?.socketGeneration ?? job.socket_generation ?? null,
        pairedJid: currentPairedJid || job.paired_jid || null,
        accountEpoch: currentEpoch,
        getPairedJid: resolvedCtx?.getPairedJid || (() => currentPairedJid || job.paired_jid || null),
        isSocketCurrent: resolvedCtx?.isSocketCurrent || null,
      };

      const leaseRenewInterval = Math.max(250, Math.floor(leaseMs / 3));
      const leaseTimer = setInterval(() => {
        HistorySyncJobModel.renewLease(job.id, this.instanceId, leaseMs).catch(() => {});
      }, leaseRenewInterval);
      if (typeof leaseTimer.unref === 'function') {
        leaseTimer.unref();
      }

      let finalizedInTx = false;
      try {
        const result = await executeFn(execContext, compacted, {
          jobId: job.id,
          recoveredAttempt: job.attempt_count,
          durableJobId: job.id,
          workerOwner: this.instanceId,
          checkAborted: () => this.shuttingDown,
          yieldBetweenBatches: () => historySyncQueue.liveCoordinator.yieldIfLivePending({
            checkAborted: () => this.shuttingDown,
          }),
          onBeforeBatchTx: async (txClient) => {
            await HistorySyncJobModel.assertActiveLeaseFence(
              job.id,
              this.instanceId,
              job.account_epoch,
              txClient,
              job.paired_jid || null
            );
          },
          onFinalBatchCommit: async (txClient, totals) => {
            finalizedInTx = true;
            await HistorySyncJobModel.markCompleted(
              job.id,
              this.instanceId,
              {
                committedCount: totals.messagesSaved,
                duplicateCount: totals.messagesSkippedDuplicate,
                failedCount: totals.failedRowsCount,
              },
              txClient
            );
          },
        });

        if (result?.aborted && this.shuttingDown) {
          // Put cleanly back to retry_wait so next restart picks up without consuming failure budget permanently
          await HistorySyncJobModel.markRetryOrFailed(job.id, this.instanceId, 'Interrupted by shutdown', {
            backoffMs: 0,
          }).catch(() => {});
          return;
        }

        if (!finalizedInTx) {
          await db.withBackgroundTransaction(async (txClient) => {
            await HistorySyncJobModel.assertActiveLeaseFence(
              job.id,
              this.instanceId,
              job.account_epoch,
              txClient,
              job.paired_jid || null
            );
            await HistorySyncJobModel.markCompleted(
              job.id,
              this.instanceId,
              {
                committedCount: result?.messagesSaved || 0,
                duplicateCount: result?.messagesSkippedDuplicate || 0,
                failedCount: result?.failedRows || 0,
              },
              txClient
            );
          });
        }

        this.metrics.jobsCompleted++;
      } finally {
        clearInterval(leaseTimer);
      }
    } catch (err) {
      if (err?.code === 'STALE_JOB_LEASE') {
        perfLogger.logPerf('wa.durable.stale_lease_fenced', {
          salespersonId: job.salesperson_id,
          jobId: job.id,
          workerOwner: this.instanceId,
          error: err.message,
        });
        return;
      }
      const updated = await HistorySyncJobModel.markRetryOrFailed(job.id, this.instanceId, err.message).catch(() => null);
      if (updated?.status === 'failed') {
        this.metrics.jobsFailed++;
        await this._reportJobFailure(job, err.message);
      } else {
        this.metrics.jobsRetried++;
      }
      perfLogger.logPerf('wa.durable.job_error', {
        salespersonId: job.salesperson_id,
        jobId: job.id,
        attempt: job.attempt_count,
        status: updated?.status || 'unknown',
        error: err.message,
      });
    }
  }

  /**
   * Exhausted retries must be visible: sync status becomes 'Synchronization failed' (never a success state).
   */
  async _reportJobFailure(job, errorMessage) {
    try {
      const MessageHandler = require('./MessageHandler');
      const status = 'Synchronization failed';
      const progress = {
        error: String(errorMessage || 'history job failed').slice(0, 200),
        historyCoverage: 'partial',
        historySyncCompleted: false,
        failedJobs: 1,
        lastSyncAt: new Date().toISOString(),
      };
      await WhatsAppSessionModel.updateSyncStatus(job.salesperson_id, status, progress).catch(() => {});
      MessageHandler.getEventBus().emit('sync:progress', {
        type: 'sync_progress',
        salespersonId: job.salesperson_id,
        status,
        historySyncCompleted: false,
        historyCoverage: 'partial',
        progress,
        timestamp: new Date().toISOString(),
      });
      perfLogger.logPerf('wa.durable.job_failed_visible', { salespersonId: job.salesperson_id, jobId: job.id });
    } catch {
      // Visibility is best-effort; the job itself is already marked failed
    }
  }

  /**
   * Wait until all currently pending/processing durable jobs for a salesperson (or globally) drain.
   */
  async drain({ timeoutMs = 15000, salespersonId = null } = {}) {
    this.triggerPump();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (db.getStatus().connected) {
        const stats = await HistorySyncJobModel.getQueueStats(salespersonId);
        if (stats.pendingJobs === 0 && stats.processingJobs === 0 && stats.retryWaitJobs === 0 && this.activeWorkers === 0) {
          return true;
        }
      } else if (this.activeWorkers === 0) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  /**
   * Graceful shutdown: stop claiming new jobs, wait up to graceMs for active transactions
   * to commit/release cleanly, leaving unfinished jobs safely staged for startup recovery.
   */
  async shutdown({ graceMs = 4000 } = {}) {
    this.shuttingDown = true;
    if (this.retryWakeTimer) {
      clearTimeout(this.retryWakeTimer);
      this.retryWakeTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }

    const activeCount = this.activePromises.size;
    let drainedCleanly = true;
    if (activeCount > 0) {
      const allDone = Promise.allSettled(Array.from(this.activePromises));
      const timedOut = await Promise.race([
        allDone.then(() => false),
        new Promise((resolve) => setTimeout(() => resolve(true), graceMs)),
      ]);
      drainedCleanly = !timedOut;
    }
    return { activeWorkersWaited: activeCount, drainedCleanly };
  }

  resetForTests() {
    this.shuttingDown = false;
    if (this.retryWakeTimer) {
      clearTimeout(this.retryWakeTimer);
      this.retryWakeTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    this.pumpScheduled = false;
    this.activeWorkers = 0;
    this.activePromises.clear();
  }

  getMetrics() {
    return {
      instanceId: this.instanceId,
      activeWorkers: this.activeWorkers,
      shuttingDown: this.shuttingDown,
      ...this.metrics,
    };
  }
}

module.exports = {
  DurableSyncCoordinator,
  durableSyncCoordinator: new DurableSyncCoordinator(),
};
