const crypto = require('crypto');
const db = require('../config/db');
const config = require('../config/env');
const sessionCrypto = require('../services/whatsapp/sessionCrypto');

function buildChunkDedupKey(compactedPayload, explicitKey = null) {
  if (explicitKey) return String(explicitKey).slice(0, 128);
  const entries = Array.isArray(compactedPayload?.eligibleEntries) ? compactedPayload.eligibleEntries : [];
  const sampleIds = [];
  for (let i = 0; i < entries.length; i++) {
    const id = entries[i]?.rawMsg?.key?.id;
    if (id) sampleIds.push(id);
  }
  const summary = JSON.stringify({
    syncType: compactedPayload?.syncType ?? null,
    progress: compactedPayload?.progress ?? null,
    count: entries.length,
    ids: sampleIds,
    contactsCount: Array.isArray(compactedPayload?.contacts) ? compactedPayload.contacts.length : 0,
    chatsCount: Array.isArray(compactedPayload?.chats) ? compactedPayload.chats.length : 0,
  });
  return crypto.createHash('sha256').update(summary, 'utf8').digest('hex');
}

function getDurableLimits(overrides = {}) {
  const q = config.queues || {};
  return {
    maxJobs: overrides.maxJobs ?? q.durableQueueMaxJobs ?? 2000,
    maxBytes: overrides.maxBytes ?? q.durableQueueMaxBytes ?? 134217728,
    perAccountMaxJobs: overrides.perAccountMaxJobs ?? q.durableQueuePerAccountMaxJobs ?? 400,
    perAccountMaxBytes: overrides.perAccountMaxBytes ?? q.durableQueuePerAccountMaxBytes ?? 50331648,
    highWaterPct: overrides.highWaterPct ?? q.durableQueueHighWaterPct ?? 80,
    lowWaterPct: overrides.lowWaterPct ?? q.durableQueueLowWaterPct ?? 50,
    leaseMs: overrides.leaseMs ?? q.durableJobLeaseMs ?? 60000,
    maxAttempts: overrides.maxAttempts ?? q.durableJobMaxAttempts ?? 5,
    retentionHours: overrides.retentionHours ?? q.durableCompletedRetentionHours ?? 24,
  };
}

class HistorySyncJobModel {
  static buildChunkDedupKey(compactedPayload, explicitKey = null) {
    return buildChunkDedupKey(compactedPayload, explicitKey);
  }

  static encryptPayload(compactedPayload) {
    const json = JSON.stringify(compactedPayload);
    return sessionCrypto.encrypt(Buffer.from(json, 'utf8'));
  }

  static decryptPayload(encryptedBuffer) {
    if (!encryptedBuffer) return null;
    const buf = Buffer.isBuffer(encryptedBuffer) ? encryptedBuffer : Buffer.from(encryptedBuffer);
    const plain = sessionCrypto.decrypt(buf);
    return JSON.parse(plain.toString('utf8'));
  }

  /**
   * Atomically inspect active durable backlog usage and stage an encrypted compacted payload.
   * Refuses silently dropping accepted chunks; rejects explicitly when durable storage bounds are exhausted
   * or when PostgreSQL is unavailable.
   */
  static async stageJob(
    {
      salespersonId,
      accountEpoch = 1,
      pairedJid = null,
      socketGeneration = null,
      compactedPayload,
      dedupKey = null,
      chunkOrder = null,
      maxAttempts = null,
      limitsOverride = {},
    },
    client = null
  ) {
    if (!salespersonId || !compactedPayload) {
      return { accepted: false, reason: 'invalid_stage_input' };
    }

    const limits = getDurableLimits(limitsOverride);
    const chunkDedupKey = buildChunkDedupKey(compactedPayload, dedupKey);
    const encryptedPayload = this.encryptPayload(compactedPayload);
    const payloadSizeBytes = encryptedPayload.length;
    const eligibleCount = Array.isArray(compactedPayload.eligibleEntries) ? compactedPayload.eligibleEntries.length : 0;
    const messagesReceived = Number(compactedPayload.preFiltered?.messagesReceived ?? eligibleCount);

    const run = async (txClient) => {
      if (!txClient?.isMockTxClient) {
        await db.query(
          `SELECT pg_advisory_xact_lock(hashtext('wa_durable_stage_cap'));`,
          [],
          txClient
        );
      }

      const statsRes = await db.query(
        `SELECT COUNT(*)::int AS active_jobs, COALESCE(SUM(payload_size_bytes), 0)::bigint AS active_bytes
         FROM history_sync_jobs
         WHERE status IN ('pending', 'processing', 'retry_wait');`,
        [],
        txClient
      );
      const activeJobs = Number(statsRes.rows[0]?.active_jobs || 0);
      const activeBytes = Number(statsRes.rows[0]?.active_bytes || 0);

      // Check idempotent duplicate before rejecting on capacity so redeliveries succeed cleanly
      const dupRes = await db.query(
        `SELECT id, status, eligible_count, committed_count
         FROM history_sync_jobs
         WHERE salesperson_id = $1 AND account_epoch = $2 AND chunk_dedup_key = $3
         LIMIT 1;`,
        [salespersonId, accountEpoch, chunkDedupKey],
        txClient
      );
      if (dupRes.rows.length > 0) {
        return {
          accepted: true,
          duplicate: true,
          durable: true,
          job: dupRes.rows[0],
          activeJobs,
          activeBytes,
        };
      }

      // Per-account cap: one salesperson's backlog cannot consume the shared global capacity.
      const accountRes = await db.query(
        `SELECT COUNT(*)::int AS account_jobs, COALESCE(SUM(payload_size_bytes), 0)::bigint AS account_bytes
         FROM history_sync_jobs
         WHERE salesperson_id = $1 AND status IN ('pending', 'processing', 'retry_wait');`,
        [salespersonId],
        txClient
      );
      const accountJobs = Number(accountRes.rows[0]?.account_jobs || 0);
      const accountBytes = Number(accountRes.rows[0]?.account_bytes || 0);
      if (accountJobs + 1 > limits.perAccountMaxJobs || accountBytes + payloadSizeBytes > limits.perAccountMaxBytes) {
        return {
          accepted: false,
          overflow: true,
          durable: false,
          reason: 'account_capacity_exceeded',
          activeJobs,
          activeBytes,
          payloadSizeBytes,
          maxJobs: limits.perAccountMaxJobs,
          maxBytes: limits.perAccountMaxBytes,
        };
      }

      if (activeJobs + 1 > limits.maxJobs || activeBytes + payloadSizeBytes > limits.maxBytes) {
        return {
          accepted: false,
          overflow: true,
          durable: false,
          reason: 'durable_capacity_exceeded',
          activeJobs,
          activeBytes,
          payloadSizeBytes,
          maxJobs: limits.maxJobs,
          maxBytes: limits.maxBytes,
        };
      }

      const insertRes = await db.query(
        `INSERT INTO history_sync_jobs (
           salesperson_id, account_epoch, paired_jid, socket_generation, chunk_dedup_key,
           sync_type, chunk_order, status, max_attempts, messages_received, eligible_count,
           payload_size_bytes, encrypted_payload
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11, $12)
         ON CONFLICT (salesperson_id, account_epoch, chunk_dedup_key) DO NOTHING
         RETURNING id, salesperson_id, account_epoch, paired_jid, chunk_dedup_key, status,
                   attempt_count, max_attempts, messages_received, eligible_count, payload_size_bytes, created_at;`,
        [
          salespersonId,
          accountEpoch,
          pairedJid || null,
          socketGeneration ?? null,
          chunkDedupKey,
          compactedPayload.syncType ?? null,
          chunkOrder ?? compactedPayload.chunkOrder ?? null,
          maxAttempts ?? limits.maxAttempts,
          messagesReceived,
          eligibleCount,
          payloadSizeBytes,
          encryptedPayload,
        ],
        txClient
      );

      if (insertRes.rows.length === 0) {
        const refetched = await db.query(
          `SELECT id, status, eligible_count, committed_count FROM history_sync_jobs
           WHERE salesperson_id = $1 AND account_epoch = $2 AND chunk_dedup_key = $3 LIMIT 1;`,
          [salespersonId, accountEpoch, chunkDedupKey],
          txClient
        );
        return {
          accepted: true,
          duplicate: true,
          durable: true,
          job: refetched.rows[0] || null,
          activeJobs,
          activeBytes,
        };
      }

      const nextActiveJobs = activeJobs + 1;
      const nextActiveBytes = activeBytes + payloadSizeBytes;
      const storagePressurePct = Math.round(
        Math.max((nextActiveJobs / limits.maxJobs) * 100, (nextActiveBytes / limits.maxBytes) * 100) * 10
      ) / 10;

      return {
        accepted: true,
        duplicate: false,
        durable: true,
        job: insertRes.rows[0],
        activeJobs: nextActiveJobs,
        activeBytes: nextActiveBytes,
        highWaterActive: storagePressurePct >= limits.highWaterPct,
        storagePressurePct,
      };
    };

    if (client) return run(client);
    const wrapped = await db.withTransaction(run);
    return wrapped.result;
  }

  /**
   * Atomically claim the next runnable job using FOR UPDATE SKIP LOCKED while guaranteeing:
   * - Single active history job per salesperson_id
   * - Safe expired-lease takeover for crashed workers
   * - Monotonic attempt_count increment
   */
  static async claimNextJob(workerOwner, { leaseMs = null, salespersonId = null } = {}) {
    const effectiveLeaseMs = leaseMs ?? getDurableLimits().leaseMs;

    const wrapped = await db.withTransaction(async (txClient) => {
      const skippedRepIds = [];

      for (let guardIter = 0; guardIter < 50; guardIter++) {
        const pickParams = [skippedRepIds];
        let repFilter = '';
        if (salespersonId) {
          pickParams.push(salespersonId);
          repFilter = 'AND s.id = $2';
        }

        // Phase 1: Lock at most ONE eligible salesperson row (POST-LIMIT) so workers on
        // distinct reps run in parallel while never colliding on the same rep.
        const repRes = await db.query(
          `SELECT s.id AS salesperson_id
           FROM salespersons s
           WHERE NOT (s.id = ANY($1::uuid[]))
             ${repFilter}
             AND EXISTS (
               SELECT 1 FROM history_sync_jobs j
               WHERE j.salesperson_id = s.id
                 AND (
                   j.status = 'pending'
                   OR (j.status = 'retry_wait' AND (j.next_retry_at IS NULL OR j.next_retry_at <= CURRENT_TIMESTAMP))
                   OR (j.status = 'processing' AND j.lease_expires_at < CURRENT_TIMESTAMP)
                 )
                 AND j.attempt_count < j.max_attempts
             )
             AND NOT EXISTS (
               SELECT 1 FROM history_sync_jobs active
               WHERE active.salesperson_id = s.id
                 AND active.status = 'processing'
                 AND active.lease_expires_at >= CURRENT_TIMESTAMP
             )
           ORDER BY (
             SELECT COALESCE(MAX(j3.updated_at), TIMESTAMP '1970-01-01')
             FROM history_sync_jobs j3
             WHERE j3.salesperson_id = s.id
               AND j3.status IN ('processing', 'completed')
           ) ASC NULLS FIRST,
           (
             SELECT MIN(j2.created_at)
             FROM history_sync_jobs j2
             WHERE j2.salesperson_id = s.id
               AND (
                 j2.status = 'pending'
                 OR (j2.status = 'retry_wait' AND (j2.next_retry_at IS NULL OR j2.next_retry_at <= CURRENT_TIMESTAMP))
                 OR (j2.status = 'processing' AND j2.lease_expires_at < CURRENT_TIMESTAMP)
               )
               AND j2.attempt_count < j2.max_attempts
           ) ASC NULLS LAST
           LIMIT 1
           FOR NO KEY UPDATE OF s SKIP LOCKED;`,
          pickParams,
          txClient
        );

        if (repRes.rows.length === 0) {
          return null;
        }

        const pickedSalespersonId = repRes.rows[0].salesperson_id;

        // Phase 2: Under the exclusive per-rep lock and fresh READ COMMITTED snapshot,
        // verify 1-active-per-rep invariant and claim oldest runnable chunk.
        const claimRes = await db.query(
          `WITH candidate AS (
             SELECT j.id
             FROM history_sync_jobs j
             WHERE j.salesperson_id = $3
               AND (
                 j.status = 'pending'
                 OR (j.status = 'retry_wait' AND (j.next_retry_at IS NULL OR j.next_retry_at <= CURRENT_TIMESTAMP))
                 OR (j.status = 'processing' AND j.lease_expires_at < CURRENT_TIMESTAMP)
               )
               AND j.attempt_count < j.max_attempts
               AND NOT EXISTS (
                 SELECT 1 FROM history_sync_jobs active
                 WHERE active.salesperson_id = $3
                   AND active.status = 'processing'
                   AND active.lease_expires_at >= CURRENT_TIMESTAMP
                   AND active.id <> j.id
               )
             ORDER BY
               CASE WHEN j.status = 'processing' THEN 0 ELSE 1 END,
               j.created_at ASC
             LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
           )
           UPDATE history_sync_jobs target
           SET
             status = 'processing',
             worker_owner = $1,
             lease_expires_at = CURRENT_TIMESTAMP + ($2::bigint * INTERVAL '1 millisecond'),
             attempt_count = target.attempt_count + 1,
             updated_at = CURRENT_TIMESTAMP
           FROM candidate
           WHERE target.id = candidate.id
           RETURNING target.*;`,
          [workerOwner, effectiveLeaseMs, pickedSalespersonId],
          txClient
        );

        if (claimRes.rows.length > 0) {
          return claimRes.rows[0];
        }

        // Another worker committed between Phase 1 snapshot and lock acquisition; try next rep.
        skippedRepIds.push(pickedSalespersonId);
      }

      return null;
    });

    return wrapped.result;
  }

  /**
   * Lock the active history_sync_jobs row inside a batch transaction and verify this worker
   * still holds an unexpired lease at the current session account_epoch.
   * Prevents a worker whose lease expired from committing obsolete batches after takeover or epoch reset.
   */
  static async assertActiveLeaseFence(jobId, workerOwner, expectedEpoch = null, client = null, expectedPairedJid = null) {
    const res = await db.query(
      `SELECT j.id, j.account_epoch
       FROM history_sync_jobs j
       LEFT JOIN whatsapp_sessions ws ON ws.salesperson_id = j.salesperson_id
       WHERE j.id = $1
         AND j.status = 'processing'
         AND j.worker_owner = $2
         AND j.lease_expires_at >= CURRENT_TIMESTAMP
         AND ($3::bigint IS NULL OR (ws.salesperson_id IS NOT NULL AND COALESCE(ws.account_epoch, 1) = $3::bigint))
         AND ($4::varchar IS NULL OR ws.paired_jid IS NULL OR ws.paired_jid = $4::varchar)
       FOR UPDATE OF j;`,
      [
        jobId,
        workerOwner,
        expectedEpoch !== null && expectedEpoch !== undefined ? Number(expectedEpoch) : null,
        expectedPairedJid || null,
      ],
      client
    );

    if (res.rowCount === 0) {
      const staleErr = new Error(
        `Worker "${workerOwner}" lost active lease or epoch fence on history job "${jobId}"; aborting transaction.`
      );
      staleErr.code = 'STALE_JOB_LEASE';
      throw staleErr;
    }
    return res.rows[0];
  }

  /**
   * Mark a claimed job as completed inside the same PostgreSQL transaction as its final commit.
   * Clears encrypted_payload immediately while retaining audit counts boundedly.
   */
  static async markCompleted(jobId, workerOwner, stats = {}, client = null) {
    const res = await db.query(
      `UPDATE history_sync_jobs
       SET
         status = 'completed',
         committed_count = $3,
         duplicate_count = $4,
         failed_count = $5,
         worker_owner = NULL,
         lease_expires_at = NULL,
         next_retry_at = NULL,
         last_error = NULL,
         completed_at = CURRENT_TIMESTAMP,
         encrypted_payload = NULL,
         payload_pruned_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
         AND status = 'processing'
         AND worker_owner = $2
         AND (lease_expires_at IS NULL OR lease_expires_at >= CURRENT_TIMESTAMP)
       RETURNING id, salesperson_id, status, committed_count, duplicate_count, failed_count, completed_at;`,
      [
        jobId,
        workerOwner,
        Number(stats.committedCount || 0),
        Number(stats.duplicateCount || 0),
        Number(stats.failedCount || 0),
      ],
      client
    );
    if (res.rowCount === 0) {
      const staleErr = new Error(
        `Cannot mark history job "${jobId}" completed: worker "${workerOwner}" no longer holds an active unexpired lease.`
      );
      staleErr.code = 'STALE_JOB_LEASE';
      throw staleErr;
    }
    return res.rows[0];
  }

  /**
   * Renew lease for long-running chunk processing without releasing ownership.
   */
  static async renewLease(jobId, workerOwner, leaseMs = null) {
    const ms = leaseMs ?? getDurableLimits().leaseMs;
    const res = await db.query(
      `UPDATE history_sync_jobs
       SET lease_expires_at = CURRENT_TIMESTAMP + ($3::bigint * INTERVAL '1 millisecond'),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'processing' AND worker_owner = $2
       RETURNING id, lease_expires_at;`,
      [jobId, workerOwner, ms]
    );
    return res.rows[0] || null;
  }

  /**
   * Transition a failed attempt into bounded exponential retry_wait or permanent failed status.
   */
  static async markRetryOrFailed(jobId, workerOwner, errorMessage, { forceFailed = false, backoffMs = null } = {}) {
    const safeErr = String(errorMessage || 'Unknown processing error').slice(0, 1000);
    const res = await db.query(
      `UPDATE history_sync_jobs
       SET
         status = CASE
           WHEN $3::boolean OR attempt_count >= max_attempts THEN 'failed'
           ELSE 'retry_wait'
         END,
         next_retry_at = CASE
           WHEN $3::boolean OR attempt_count >= max_attempts THEN NULL
           ELSE CURRENT_TIMESTAMP + (COALESCE($4::bigint, LEAST(60000, 1000 * POWER(2, LEAST(attempt_count, 5)))) * INTERVAL '1 millisecond')
         END,
         worker_owner = NULL,
         lease_expires_at = NULL,
         last_error = $5,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'processing' AND worker_owner = $2
       RETURNING id, salesperson_id, status, attempt_count, max_attempts, next_retry_at, last_error;`,
      [jobId, workerOwner, Boolean(forceFailed), backoffMs, safeErr]
    );
    return res.rows[0] || null;
  }

  /**
   * Quarantine obsolete jobs belonging to a prior account epoch or different paired JID.
   */
  static async quarantineObsoleteJobs(salespersonId, { minValidEpoch = null, validPairedJid = null, reason = 'stale_account_epoch' } = {}, client = null) {
    const clauses = [];
    const params = [salespersonId, reason];
    if (minValidEpoch !== null && minValidEpoch !== undefined) {
      params.push(minValidEpoch);
      clauses.push(`account_epoch < $${params.length}`);
    }
    if (validPairedJid) {
      params.push(validPairedJid);
      clauses.push(`(paired_jid IS NOT NULL AND paired_jid <> $${params.length})`);
    }
    if (clauses.length === 0) {
      // Quarantine all unfinished work for explicit reset/logout
      const allRes = await db.query(
        `UPDATE history_sync_jobs
         SET status = 'quarantined',
             worker_owner = NULL,
             lease_expires_at = NULL,
             encrypted_payload = NULL,
             payload_pruned_at = COALESCE(payload_pruned_at, CURRENT_TIMESTAMP),
             last_error = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE salesperson_id = $1 AND status IN ('pending', 'processing', 'retry_wait')
         RETURNING id;`,
        [salespersonId, reason],
        client
      );
      return allRes.rowCount || 0;
    }

    const res = await db.query(
      `UPDATE history_sync_jobs
       SET status = 'quarantined',
           worker_owner = NULL,
           lease_expires_at = NULL,
           encrypted_payload = NULL,
           payload_pruned_at = COALESCE(payload_pruned_at, CURRENT_TIMESTAMP),
           last_error = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE salesperson_id = $1
         AND status IN ('pending', 'processing', 'retry_wait')
         AND (${clauses.join(' OR ')})
       RETURNING id;`,
      params,
      client
    );
    return res.rowCount || 0;
  }

  /**
   * Startup reconciliation: recover expired processing leases back to retry_wait or failed cleanly.
   */
  static async reconcileExpiredLeases() {
    const recovered = await db.query(
      `UPDATE history_sync_jobs
       SET
         status = CASE WHEN attempt_count >= max_attempts THEN 'failed' ELSE 'retry_wait' END,
         next_retry_at = CASE WHEN attempt_count >= max_attempts THEN NULL ELSE CURRENT_TIMESTAMP END,
         worker_owner = NULL,
         lease_expires_at = NULL,
         last_error = COALESCE(last_error, 'Recovered after worker lease expiration/restart'),
         updated_at = CURRENT_TIMESTAMP
       WHERE status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at < CURRENT_TIMESTAMP)
       RETURNING id, salesperson_id, status;`
    );
    const list = recovered.rows || [];
    return {
      reconciledCount: list.length,
      recoveredToRetry: list.filter((r) => r.status === 'retry_wait').length,
      markedFailed: list.filter((r) => r.status === 'failed').length,
      rows: list,
    };
  }

  /**
   * Get accurate durable job & counter summary for a salesperson or globally.
   */
  static _queueAggregateSelect() {
    return `COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_jobs,
         COUNT(*) FILTER (WHERE status = 'processing')::int AS processing_jobs,
         COUNT(*) FILTER (WHERE status = 'retry_wait')::int AS retry_wait_jobs,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_jobs,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_jobs,
         COUNT(*) FILTER (WHERE status = 'quarantined')::int AS quarantined_jobs,
         COALESCE(SUM(eligible_count), 0)::bigint AS staged_messages,
         COALESCE(SUM(committed_count), 0)::bigint AS committed_messages,
         COALESCE(SUM(duplicate_count), 0)::bigint AS duplicate_messages,
         COALESCE(SUM(failed_count), 0)::bigint AS failed_messages,
         COALESCE(SUM(payload_size_bytes) FILTER (WHERE status IN ('pending', 'processing', 'retry_wait')), 0)::bigint AS active_bytes`;
  }

  static async getQueueStats(salespersonId = null) {
    const params = [];
    const where = salespersonId ? (params.push(salespersonId), 'WHERE salesperson_id = $1') : '';
    const res = await db.query(
      `SELECT ${this._queueAggregateSelect()}
       FROM history_sync_jobs
       ${where};`,
      params
    );
    return this._mapQueueStatsRow(res.rows[0] || {});
  }

  /**
   * Queue stats and pending-media stats in ONE round trip (completion path).
   * @returns {Promise<{ queue: Object, media: { pendingMedia: number, completedMedia: number, failedOrExpiredMedia: number } }>}
   */
  static async getQueueAndMediaStats(salespersonId = null) {
    const params = [];
    const where = salespersonId ? (params.push(salespersonId), 'WHERE salesperson_id = $1') : '';
    const res = await db.query(
      `WITH q AS (
         SELECT ${this._queueAggregateSelect()}
         FROM history_sync_jobs
         ${where}
       ), m AS (
         SELECT
           COUNT(*) FILTER (WHERE status IN ('pending', 'processing', 'retry_wait'))::int AS pending_media,
           COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_media,
           COUNT(*) FILTER (WHERE status IN ('failed', 'expired'))::int AS failed_or_expired_media
         FROM media_download_jobs
         ${where}
       )
       SELECT q.*, m.pending_media, m.completed_media, m.failed_or_expired_media
       FROM q CROSS JOIN m;`,
      params
    );
    const r = res.rows[0] || {};
    return {
      queue: this._mapQueueStatsRow(r),
      media: {
        pendingMedia: Number(r.pending_media || 0),
        completedMedia: Number(r.completed_media || 0),
        failedOrExpiredMedia: Number(r.failed_or_expired_media || 0),
      },
    };
  }

  static _mapQueueStatsRow(r) {
    return {
      pendingJobs: Number(r.pending_jobs || 0),
      processingJobs: Number(r.processing_jobs || 0),
      retryWaitJobs: Number(r.retry_wait_jobs || 0),
      completedJobs: Number(r.completed_jobs || 0),
      failedJobs: Number(r.failed_jobs || 0),
      quarantinedJobs: Number(r.quarantined_jobs || 0),
      stagedMessages: Number(r.staged_messages || 0),
      committedMessages: Number(r.committed_messages || 0),
      duplicateMessages: Number(r.duplicate_messages || 0),
      failedMessages: Number(r.failed_messages || 0),
      activeBytes: Number(r.active_bytes || 0),
    };
  }

  /**
   * Enforce bounded retention policy: strip any lingering payloads on completed/quarantined jobs
   * and purge ancient completed audit rows older than retentionHours. Never deletes active/retrying jobs
   * and never touches committed conversations/messages.
   */
  static async pruneCompletedRetention({ retentionHours = null, confirmDestructive = false } = {}) {
    // Destructive retention is disabled by default. Deletion runs only when the caller explicitly confirms it.
    if (confirmDestructive !== true) {
      return { skipped: true, reason: 'destructive_retention_disabled', payloadsCleared: 0, auditRowsPurged: 0 };
    }
    const hours = retentionHours ?? getDurableLimits().retentionHours;
    const prunedPayloads = await db.query(
      `UPDATE history_sync_jobs
       SET encrypted_payload = NULL,
           payload_pruned_at = COALESCE(payload_pruned_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('completed', 'quarantined') AND encrypted_payload IS NOT NULL;`
    );
    const purgedAuditRows = await db.query(
      `DELETE FROM history_sync_jobs
       WHERE status IN ('completed', 'quarantined')
         AND completed_at IS NOT NULL
         AND completed_at < CURRENT_TIMESTAMP - ($1::bigint * INTERVAL '1 hour')
       RETURNING id;`,
      [hours]
    );
    return {
      payloadsCleared: prunedPayloads.rowCount || 0,
      auditRowsPurged: purgedAuditRows.rowCount || 0,
    };
  }
}

module.exports = HistorySyncJobModel;
