const db = require('../config/db');

// A failed job is re-queued on reconnect at most this many times; after that it stays failed (no endless retries).
const MAX_RECOVERY_REQUEUES = 3;
const config = require('../config/env');
const sessionCrypto = require('../services/whatsapp/sessionCrypto');

function getMediaDurableLimits(overrides = {}) {
  const q = config.queues || {};
  return {
    maxJobs: overrides.maxJobs ?? q.durableMediaMaxJobs ?? 2000,
    ttlHours: overrides.ttlHours ?? q.durableMediaTtlHours ?? 168,
    leaseMs: overrides.leaseMs ?? q.durableJobLeaseMs ?? 60000,
    maxAttempts: overrides.maxAttempts ?? Math.max(1, (q.mediaMaxRetries ?? 2) + 2),
  };
}

/**
 * Strip bulky buffers and serialize ONLY minimal Baileys download pointer metadata
 * (message key + directPath/mediaKey/url/fileSha256/fileEncSha256) under AES-256-GCM.
 */
function buildMinimalMediaMeta(rawMsg) {
  if (!rawMsg) return null;
  return {
    key: rawMsg.key
      ? {
          id: rawMsg.key.id,
          remoteJid: rawMsg.key.remoteJid,
          fromMe: Boolean(rawMsg.key.fromMe),
          participant: rawMsg.key.participant || undefined,
        }
      : null,
    messageTimestamp: rawMsg.messageTimestamp || null,
    message: rawMsg.message || null,
  };
}

class MediaDownloadJobModel {
  static encryptDownloadMeta(rawMsg) {
    const minimal = buildMinimalMediaMeta(rawMsg);
    if (!minimal) return null;
    return sessionCrypto.encrypt(Buffer.from(JSON.stringify(minimal), 'utf8'));
  }

  static decryptDownloadMeta(encryptedBuf) {
    if (!encryptedBuf) return null;
    const buf = Buffer.isBuffer(encryptedBuf) ? encryptedBuf : Buffer.from(encryptedBuf);
    const plain = sessionCrypto.decrypt(buf);
    return JSON.parse(plain.toString('utf8'));
  }

  static async upsertJobsBatch(jobs = [], client = null, limitsOverride = {}) {
    if (!Array.isArray(jobs) || jobs.length === 0) return { stagedCount: 0, rejectedCount: 0 };
    const limits = getMediaDurableLimits(limitsOverride);

    const runUpsert = async (txClient) => {
      if (!txClient?.isMockTxClient) {
        await db.query(
          `SELECT pg_advisory_xact_lock(hashtext('wa_durable_media_cap'));`,
          [],
          txClient
        );
      }

      const activeCountRes = await db.query(
        `SELECT COUNT(*)::int AS active_jobs
         FROM media_download_jobs
         WHERE status IN ('pending', 'processing', 'retry_wait');`,
        [],
        txClient
      );
    const currentActive = Number(activeCountRes.rows[0]?.active_jobs || 0);
    const availableSlots = Math.max(0, limits.maxJobs - currentActive);
    const acceptedJobs = jobs.slice(0, availableSlots);
    const rejectedCount = Math.max(0, jobs.length - acceptedJobs.length);

    if (acceptedJobs.length === 0) {
      return { stagedCount: 0, rejectedCount };
    }

    const mediaIds = [];
    const salespersonIds = [];
    const conversationIds = [];
    const messageIds = [];
    const whatsappMessageIds = [];
    const accountEpochs = [];
    const pairedJids = [];
    const priorities = [];
    const fileNames = [];
    const mimeTypes = [];
    const maxAttemptsArr = [];
    const metas = [];
    const ttlHoursArr = [];

    for (const j of acceptedJobs) {
      mediaIds.push(j.mediaId);
      salespersonIds.push(j.salespersonId);
      conversationIds.push(j.conversationId || null);
      messageIds.push(j.messageId || null);
      whatsappMessageIds.push(String(j.whatsappMessageId || j.mediaId).slice(0, 255));
      accountEpochs.push(Number(j.accountEpoch || 1));
      pairedJids.push(j.pairedJid ? String(j.pairedJid).slice(0, 120) : null);
      priorities.push(j.priority === 'live' ? 'live' : 'history');
      fileNames.push(j.fileName ? String(j.fileName).slice(0, 255) : null);
      mimeTypes.push(j.mimeType ? String(j.mimeType).slice(0, 100) : null);
      maxAttemptsArr.push(Number(j.maxAttempts || limits.maxAttempts));
      metas.push(j.rawMsg ? this.encryptDownloadMeta(j.rawMsg) : null);
      ttlHoursArr.push(Number(limits.ttlHours));
    }

    const res = await db.query(
      `INSERT INTO media_download_jobs (
         media_id, salesperson_id, conversation_id, message_id, whatsapp_message_id,
         account_epoch, paired_jid, priority, file_name, mime_type, status, max_attempts,
         encrypted_download_meta, expires_at
       )
       SELECT
         v.media_id, v.salesperson_id, v.conversation_id, v.message_id, v.whatsapp_message_id,
         v.account_epoch, v.paired_jid, v.priority, v.file_name, v.mime_type, 'pending', v.max_attempts,
         v.encrypted_download_meta, CURRENT_TIMESTAMP + (v.ttl_hours * INTERVAL '1 hour')
       FROM UNNEST(
         $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::varchar[],
         $6::bigint[], $7::varchar[], $8::varchar[], $9::varchar[], $10::varchar[],
         $11::int[], $12::bytea[], $13::bigint[]
       ) AS v(
         media_id, salesperson_id, conversation_id, message_id, whatsapp_message_id,
         account_epoch, paired_jid, priority, file_name, mime_type, max_attempts,
         encrypted_download_meta, ttl_hours
       )
       ON CONFLICT (media_id) DO NOTHING
       RETURNING id, media_id;`,
      [
        mediaIds,
        salespersonIds,
        conversationIds,
        messageIds,
        whatsappMessageIds,
        accountEpochs,
        pairedJids,
        priorities,
        fileNames,
        mimeTypes,
        maxAttemptsArr,
        metas,
        ttlHoursArr,
      ],
      txClient
    );

      return {
        stagedCount: res.rowCount || 0,
        rejectedCount,
      };
    };

    if (client) return runUpsert(client);
    const wrapped = await db.withTransaction(runUpsert);
    return wrapped.result;
  }

  /**
   * Load pending/recoverable media jobs for a connected salesperson session on restart/reconnect.
   */
  /**
   * Re-queue failed (non-expired) download jobs for an account so a reconnect retries them. Only the job state is
   * reset; the encrypted metadata is kept. Retried uploads reuse the deterministic object key (media/<mediaId>),
   * so a retry overwrites the same R2 object instead of creating a duplicate.
   * @returns {Promise<number>} jobs re-queued
   */
  static async requeueFailedForSalesperson(salespersonId, { limit = 250 } = {}) {
    const res = await db.query(
      `UPDATE media_download_jobs
       SET status = 'pending',
           attempt_count = 0,
           recovery_attempts = recovery_attempts + 1,
           next_retry_at = NULL,
           worker_owner = NULL,
           lease_expires_at = NULL
       WHERE id IN (
         SELECT id FROM media_download_jobs
         WHERE salesperson_id = $1
           AND status = 'failed'
           AND recovery_attempts < $3
           AND encrypted_download_meta IS NOT NULL
           AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
         ORDER BY created_at ASC
         LIMIT $2
       )
       RETURNING media_id;`,
      [salespersonId, limit, MAX_RECOVERY_REQUEUES]
    );
    return res.rows.length;
  }

  static async listRecoverableForSalesperson(salespersonId, { accountEpoch = null, limit = 250 } = {}) {
    await this.reconcileExpiredLeasesAndTtl();
    const params = [salespersonId, limit];
    const epochClause = accountEpoch ? (params.push(accountEpoch), `AND account_epoch = $3`) : '';
    const res = await db.query(
      `SELECT id, media_id, salesperson_id, conversation_id, message_id, whatsapp_message_id,
              account_epoch, paired_jid, priority, file_name, mime_type, status, attempt_count,
              max_attempts, encrypted_download_meta, expires_at, created_at
       FROM media_download_jobs
       WHERE salesperson_id = $1
         AND status IN ('pending', 'retry_wait')
         AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
         AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
         ${epochClause}
       ORDER BY CASE WHEN priority = 'live' THEN 0 ELSE 1 END, created_at ASC
       LIMIT $2;`,
      params
    );
    return res.rows || [];
  }

  static async reconcileExpiredLeasesAndTtl() {
    const expiredTtl = await db.query(
      `UPDATE media_download_jobs
       SET status = 'expired',
           worker_owner = NULL,
           lease_expires_at = NULL,
           encrypted_download_meta = NULL,
           last_error = COALESCE(last_error, 'Media download metadata expired'),
           updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('pending', 'processing', 'retry_wait')
         AND expires_at IS NOT NULL
         AND expires_at <= CURRENT_TIMESTAMP
       RETURNING id, media_id;`
    );
    const expiredLeases = await db.query(
      `UPDATE media_download_jobs
       SET status = CASE WHEN attempt_count >= max_attempts THEN 'failed' ELSE 'retry_wait' END,
           next_retry_at = CASE WHEN attempt_count >= max_attempts THEN NULL ELSE CURRENT_TIMESTAMP END,
           worker_owner = NULL,
           lease_expires_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at < CURRENT_TIMESTAMP)
       RETURNING id, media_id;`
    );
    return {
      ttlExpiredCount: expiredTtl.rowCount || 0,
      leasesReconciledCount: expiredLeases.rowCount || 0,
    };
  }

  static async claimJobByMediaId(mediaId, workerOwner, leaseMs = null) {
    const ms = leaseMs ?? getMediaDurableLimits().leaseMs;
    const res = await db.query(
      `UPDATE media_download_jobs
       SET status = 'processing',
           worker_owner = $2,
           lease_expires_at = CURRENT_TIMESTAMP + ($3::bigint * INTERVAL '1 millisecond'),
           attempt_count = attempt_count + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE media_id = $1
         AND (
           status IN ('pending', 'retry_wait')
           OR (status = 'processing' AND lease_expires_at < CURRENT_TIMESTAMP)
         )
         AND attempt_count < max_attempts
       RETURNING *;`,
      [mediaId, workerOwner, ms]
    );
    return res.rows[0] || null;
  }

  static async markCompletedByMediaId(mediaId, workerOwner = null, client = null) {
    const params = workerOwner ? [mediaId, workerOwner] : [mediaId];
    const ownerClause = workerOwner ? `AND (worker_owner = $2 OR worker_owner IS NULL)` : '';
    const res = await db.query(
      `UPDATE media_download_jobs
       SET status = 'completed',
           worker_owner = NULL,
           lease_expires_at = NULL,
           next_retry_at = NULL,
           last_error = NULL,
           completed_at = CURRENT_TIMESTAMP,
           encrypted_download_meta = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE media_id = $1 ${ownerClause}
       RETURNING id, media_id, status;`,
      params,
      client
    );
    return res.rows[0] || null;
  }

  static async markFailedOrExpiredByMediaId(mediaId, { expired = false, error = null } = {}) {
    const safeErr = String(error || 'Media download unavailable').slice(0, 500);
    const res = await db.query(
      `UPDATE media_download_jobs
       SET status = CASE
             WHEN $2::boolean THEN 'expired'
             WHEN attempt_count >= max_attempts THEN 'failed'
             ELSE 'retry_wait'
           END,
           next_retry_at = CASE
             WHEN $2::boolean OR attempt_count >= max_attempts THEN NULL
             ELSE CURRENT_TIMESTAMP + INTERVAL '5 seconds'
           END,
           worker_owner = NULL,
           lease_expires_at = NULL,
           encrypted_download_meta = CASE WHEN $2::boolean OR attempt_count >= max_attempts THEN NULL ELSE encrypted_download_meta END,
           last_error = $3,
           updated_at = CURRENT_TIMESTAMP
       WHERE media_id = $1
       RETURNING id, media_id, status, attempt_count, max_attempts;`,
      [mediaId, Boolean(expired), safeErr]
    );
    return res.rows[0] || null;
  }

  static async getPendingStats(salespersonId = null) {
    const params = [];
    const where = salespersonId ? (params.push(salespersonId), 'WHERE salesperson_id = $1') : '';
    const res = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('pending', 'processing', 'retry_wait'))::int AS pending_media,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_media,
         COUNT(*) FILTER (WHERE status IN ('failed', 'expired'))::int AS failed_or_expired_media
       FROM media_download_jobs
       ${where};`,
      params
    );
    const r = res.rows[0] || {};
    return {
      pendingMedia: Number(r.pending_media || 0),
      completedMedia: Number(r.completed_media || 0),
      failedOrExpiredMedia: Number(r.failed_or_expired_media || 0),
    };
  }
}

module.exports = MediaDownloadJobModel;
