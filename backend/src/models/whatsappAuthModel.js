const db = require('../config/db');
const { INSTANCE_ID } = require('../services/whatsapp/instanceIdentity');
const perfLogger = require('../utils/perfLogger');

// Session row read under FOR SHARE so the epoch and lease-owner checks are atomic with the key write.
const OWNER_EPOCH_SELECT = `SELECT COALESCE(account_epoch, 1) AS account_epoch, owner_instance_id,
         (owner_lease_expires_at IS NOT NULL AND owner_lease_expires_at > CURRENT_TIMESTAMP) AS owner_live
       FROM whatsapp_sessions
       WHERE salesperson_id = $1
       LIMIT 1
       FOR SHARE;`;

// Strict revision path: owner row and key locks in ONE round trip (both inside the caller's transaction).
const OWNER_AND_KEY_LOCK_SQL = `
  WITH owner AS (
    SELECT COALESCE(account_epoch, 1) AS account_epoch, owner_instance_id,
           (owner_lease_expires_at IS NOT NULL AND owner_lease_expires_at > CURRENT_TIMESTAMP) AS owner_live
    FROM whatsapp_sessions
    WHERE salesperson_id = $1
    LIMIT 1
    FOR SHARE
  ),
  locked AS (
    SELECT key_name, COALESCE(account_epoch, 1)::bigint AS account_epoch, COALESCE(revision, 1)::bigint AS revision
    FROM whatsapp_auth_keys
    WHERE salesperson_id = $1 AND key_name = ANY($2::varchar[])
    FOR UPDATE
  )
  SELECT (SELECT COALESCE(json_agg(owner), '[]'::json) FROM owner) AS owner_rows,
         (SELECT COALESCE(json_agg(locked), '[]'::json) FROM locked) AS locked_rows;`;

// Migration 013: one parameterized call performs the whole strict-revision batch atomically (one round trip).
const KEY_BATCH_FUNCTION_SQL = 'SELECT whatsapp_apply_auth_key_mutations($1::uuid, $2::varchar, $3::bigint, $4::bigint, $5::varchar[], $6::varchar[], $7::bytea[], $8::varchar[]) AS result';
// Function RAISE SQLSTATEs mapped to the application error codes used by the coordinator.
const AUTH_FUNCTION_ERROR_CODES = { AW401: 'STALE_AUTH_WRITE', AW402: 'AUTH_OWNERSHIP_UNVERIFIED' };
const UNDEFINED_FUNCTION_SQLSTATE = '42883';
// Only "this function does not exist" means migration 013 is missing. An undefined function raised inside the body has another name.
const MISSING_AUTH_FUNCTION_MESSAGE = /function whatsapp_apply_auth_key_mutations\(/;
// Set once when migration 013 is not applied; the legacy transactional path is used from then on.
let keyBatchFunctionMissing = false;

/**
 * Auth writes require valid ownership: the writer must hold a live lease on the account.
 * - Another live owner (including an admin revocation marker): STALE_AUTH_WRITE, never retried.
 * - Own lease lapsed or no owner: AUTH_OWNERSHIP_UNVERIFIED. The caller defers the write and retries after renewal.
 * A missing session row is a non-lease-managed account, so there is nothing to fence against.
 */
function assertOwnedByWriter(sessionRow, writerId, label) {
  if (!sessionRow) return;
  if (sessionRow.owner_live && sessionRow.owner_instance_id === writerId) return;
  const foreignLive = Boolean(sessionRow.owner_live && sessionRow.owner_instance_id && sessionRow.owner_instance_id !== writerId);
  const err = new Error(
    foreignLive
      ? `Stale auth write rejected for ${label}: account lease is held by another worker.`
      : `Auth write deferred for ${label}: this worker does not hold a live account lease.`
  );
  err.code = foreignLive ? 'STALE_AUTH_WRITE' : 'AUTH_OWNERSHIP_UNVERIFIED';
  throw err;
}

class WhatsAppAuthModel {
  /**
   * Retrieve highest monotonic (account_epoch, revision) recorded in PostgreSQL for a salesperson.
   * Used on session init/recovery so new writes strictly advance without clock dependency.
   * @param {string} salespersonId
   */
  static async getKeyMetadataSummary(salespersonId) {
    if (!salespersonId) {
      return { maxAccountEpoch: 1, maxRevision: 0, hasCreds: false, dbError: null };
    }
    try {
      const result = await db.query(
        `SELECT
           COALESCE(MAX(account_epoch), 1)::bigint AS max_account_epoch,
           COALESCE(MAX(revision), 0)::bigint AS max_revision,
           BOOL_OR(key_name = 'creds') AS has_creds
         FROM whatsapp_auth_keys
         WHERE salesperson_id = $1;`,
        [salespersonId]
      );
      const row = result.rows[0] || {};
      return {
        maxAccountEpoch: Number(row.max_account_epoch || 1),
        maxRevision: Number(row.max_revision || 0),
        hasCreds: Boolean(row.has_creds),
        dbError: null,
      };
    } catch (err) {
      return { maxAccountEpoch: 1, maxRevision: 0, hasCreds: false, dbError: err };
    }
  }

  /**
   * Retrieve encrypted Baileys auth payload, clock-independent revision metadata, and DB timestamp,
   * distinguishing DB errors from empty rows.
   * @param {string} salespersonId
   * @param {string} keyName
   * @returns {Promise<{ encryptedPayload: Buffer|null, updatedAtMs: number|null, accountEpoch: number, revision: number, writerId: string|null, dbError: Error|null }>}
   */
  static async getEncryptedKeyWithMeta(salespersonId, keyName) {
    if (!salespersonId || !keyName) {
      return { encryptedPayload: null, updatedAtMs: null, accountEpoch: 0, revision: 0, writerId: null, dbError: null };
    }
    try {
      const result = await db.query(
        `SELECT encrypted_payload, updated_at, COALESCE(account_epoch, 1) AS account_epoch,
                COALESCE(revision, 1) AS revision, writer_id
         FROM whatsapp_auth_keys
         WHERE salesperson_id = $1 AND key_name = $2
         LIMIT 1;`,
        [salespersonId, keyName]
      );
      const row = result.rows[0];
      if (!row || !row.encrypted_payload) {
        return { encryptedPayload: null, updatedAtMs: null, accountEpoch: 0, revision: 0, writerId: null, dbError: null };
      }
      const buf = Buffer.isBuffer(row.encrypted_payload) ? row.encrypted_payload : Buffer.from(row.encrypted_payload);
      const updatedAtMs = row.updated_at ? new Date(row.updated_at).getTime() : null;
      return {
        encryptedPayload: buf,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
        accountEpoch: Number(row.account_epoch || 1),
        revision: Number(row.revision || 1),
        writerId: row.writer_id || null,
        dbError: null,
      };
    } catch (err) {
      return { encryptedPayload: null, updatedAtMs: null, accountEpoch: 0, revision: 0, writerId: null, dbError: err };
    }
  }

  /**
   * Retrieve encrypted Baileys auth payload from PostgreSQL
   * @param {string} salespersonId
   * @param {string} keyName
   * @returns {Promise<Buffer|null>}
   */
  static async getEncryptedKey(salespersonId, keyName) {
    const res = await this.getEncryptedKeyWithMeta(salespersonId, keyName);
    return res.encryptedPayload;
  }

  /**
   * Bulk fetch multiple encrypted Baileys keys in one SQL round trip
   * @param {string} salespersonId
   * @param {Array<string>} keyNames
   */
  static async getEncryptedKeysBatch(salespersonId, keyNames) {
    const keysMap = new Map();
    if (!salespersonId || !Array.isArray(keyNames) || keyNames.length === 0) {
      return { keys: keysMap, dbError: null };
    }
    const uniqueNames = Array.from(new Set(keyNames.filter(Boolean)));
    if (uniqueNames.length === 0) {
      return { keys: keysMap, dbError: null };
    }
    try {
      const result = await db.query(
        `SELECT key_name, encrypted_payload, updated_at,
                COALESCE(account_epoch, 1) AS account_epoch, COALESCE(revision, 1) AS revision, writer_id
         FROM whatsapp_auth_keys
         WHERE salesperson_id = $1 AND key_name = ANY($2::varchar[]);`,
        [salespersonId, uniqueNames]
      );
      for (const row of result.rows) {
        if (!row?.key_name || !row?.encrypted_payload) continue;
        const buf = Buffer.isBuffer(row.encrypted_payload) ? row.encrypted_payload : Buffer.from(row.encrypted_payload);
        const updatedAtMs = row.updated_at ? new Date(row.updated_at).getTime() : null;
        keysMap.set(row.key_name, {
          encryptedPayload: buf,
          updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
          accountEpoch: Number(row.account_epoch || 1),
          revision: Number(row.revision || 1),
          writerId: row.writer_id || null,
        });
      }
      return { keys: keysMap, dbError: null };
    } catch (err) {
      return { keys: keysMap, dbError: err };
    }
  }

  /**
   * Atomically persist encrypted auth key with PostgreSQL-enforced monotonic (account_epoch, revision) fencing.
   * Rejects stale or out-of-order writes at the database boundary regardless of wall-clock skew.
   */
  static async upsertEncryptedKeyWithRevision(
    salespersonId,
    keyName,
    encryptedPayload,
    { accountEpoch = 1, revision = 1, writerId = null, client = null } = {}
  ) {
    if (!salespersonId || !keyName || !Buffer.isBuffer(encryptedPayload)) {
      return { persisted: false, reason: 'invalid_input' };
    }
    const epochNum = Number(accountEpoch || 1);
    const revNum = Number(revision || 1);
    const writerStr = String(writerId || INSTANCE_ID).slice(0, 128);

    const runUpsert = async (txClient) => {
      const sessRes = await db.query(OWNER_EPOCH_SELECT, [salespersonId], txClient);
      const sessionEpoch = Number(sessRes.rows[0]?.account_epoch || 1);
      if (sessionEpoch > epochNum) {
        const staleErr = new Error(
          `Stale auth write rejected by session epoch fence for ${keyName} (attempted epoch=${epochNum}, active session epoch=${sessionEpoch}).`
        );
        staleErr.code = 'STALE_AUTH_WRITE';
        throw staleErr;
      }
      assertOwnedByWriter(sessRes.rows[0], writerStr, keyName);

      const result = await db.query(
        `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, account_epoch, revision, writer_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
         ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
           encrypted_payload = EXCLUDED.encrypted_payload,
           account_epoch = EXCLUDED.account_epoch,
           revision = EXCLUDED.revision,
           writer_id = EXCLUDED.writer_id,
           updated_at = CURRENT_TIMESTAMP
         WHERE whatsapp_auth_keys.account_epoch < EXCLUDED.account_epoch
            OR (whatsapp_auth_keys.account_epoch = EXCLUDED.account_epoch AND whatsapp_auth_keys.revision < EXCLUDED.revision)
         RETURNING salesperson_id, key_name, account_epoch, revision;`,
        [salespersonId, keyName, encryptedPayload, epochNum, revNum, writerStr],
        txClient
      );

      if (result.rowCount === 0) {
        const staleErr = new Error(
          `Stale auth write rejected by database boundary for ${keyName} (attempted epoch=${epochNum}, revision=${revNum}).`
        );
        staleErr.code = 'STALE_AUTH_WRITE';
        throw staleErr;
      }

      return {
        persisted: true,
        accountEpoch: Number(result.rows[0].account_epoch),
        revision: Number(result.rows[0].revision),
      };
    };

    if (client) {
      return runUpsert(client);
    }
    const wrapped = await db.withTransaction(runUpsert);
    return wrapped.result;
  }

  /**
   * Transactional bulk upsert & delete of Signal key mutations in minimal SQL round trips
   * with PostgreSQL-enforced monotonic (account_epoch, revision) fencing.
   */
  static async applyKeyMutationsBatch(
    salespersonId,
    { upserts = [], deletes = [], accountEpoch = null, revision = null, writerId = null, transactionalOnly = false } = {}
  ) {
    if (!salespersonId) return { upserted: 0, deleted: 0 };
    if (upserts.length === 0 && deletes.length === 0) return { upserted: 0, deleted: 0 };

    const useStrictRevision = accountEpoch !== null && revision !== null;
    const epochNum = Number(accountEpoch || 1);
    const revNum = Number(revision || 1);
    const writerStr = String(writerId || INSTANCE_ID).slice(0, 128);

    if (useStrictRevision && !transactionalOnly && !keyBatchFunctionMissing) {
      try {
        return await this._applyStrictKeyBatchFunction(salespersonId, { upserts, deletes, epochNum, revNum, writerStr });
      } catch (err) {
        if (err?.code !== UNDEFINED_FUNCTION_SQLSTATE || !MISSING_AUTH_FUNCTION_MESSAGE.test(String(err.message || ''))) throw err;
        if (!keyBatchFunctionMissing) {
          // One sanitized warning per process: no SQL, parameters, identifiers or key material.
          console.warn('[WhatsAppAuth] Migration 013 (whatsapp_apply_auth_key_mutations) is not applied; using the transactional key batch path.');
          perfLogger.logPerf('wa.auth.key_batch_fallback', { reason: 'migration_013_missing' });
        }
        keyBatchFunctionMissing = true; // fall through to the legacy transactional path
      }
    }

    if (upserts.length === 1 && deletes.length === 0 && useStrictRevision) {
      await this.upsertEncryptedKeyWithRevision(salespersonId, upserts[0].keyName, upserts[0].encryptedPayload, {
        accountEpoch: epochNum,
        revision: revNum,
        writerId: writerStr,
      });
      return { upserted: 1, deleted: 0, accountEpoch: epochNum, revision: revNum, dbPath: 'transactional' };
    }

    const wrapped = await db.withTransaction(async (client) => {
      // Owner fence applies to every batch, including legacy non-revisioned writes.
      // Strict path: owner row and key locks come from one statement; legacy path reads the owner only.
      const lockNames = ['creds', ...upserts.map((u) => u.keyName), ...deletes];
      let ownerRow;
      let lockedRows = [];
      if (useStrictRevision) {
        const combined = await db.query(OWNER_AND_KEY_LOCK_SQL, [salespersonId, lockNames], client);
        ownerRow = combined.rows[0]?.owner_rows?.[0];
        lockedRows = combined.rows[0]?.locked_rows || [];
      } else {
        ownerRow = (await db.query(OWNER_EPOCH_SELECT, [salespersonId], client)).rows[0];
      }
      const sessionEpoch = Number(ownerRow?.account_epoch || 1);
      if (useStrictRevision && sessionEpoch > epochNum) {
        const staleErr = new Error(
          `Stale Signal key batch rejected by session epoch fence (attempted epoch=${epochNum}, active session epoch=${sessionEpoch}).`
        );
        staleErr.code = 'STALE_AUTH_WRITE';
        throw staleErr;
      }
      assertOwnedByWriter(ownerRow, writerStr, 'Signal key batch');

      if (useStrictRevision) {
        // Lock touched salesperson auth rows and verify no newer epoch/revision already committed
        let existingEpoch = 0;
        let existingRev = 0;
        for (const r of lockedRows) {
          const e = Number(r.account_epoch || 1);
          const rev = Number(r.revision || 1);
          if (e > existingEpoch || (e === existingEpoch && rev > existingRev)) {
            existingEpoch = e;
            existingRev = rev;
          }
        }
        if (existingEpoch > epochNum || (existingEpoch === epochNum && existingRev >= revNum)) {
          const staleErr = new Error(
            `Stale Signal key batch rejected (attempted epoch=${epochNum}, rev=${revNum} vs existing epoch=${existingEpoch}, rev=${existingRev}).`
          );
          staleErr.code = 'STALE_AUTH_WRITE';
          throw staleErr;
        }
      }

      let upserted = 0;
      let deleted = 0;

      if (upserts.length > 0) {
        const names = upserts.map((u) => u.keyName);
        const payloads = upserts.map((u) => u.encryptedPayload);
        if (useStrictRevision) {
          const upRes = await db.query(
            `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, account_epoch, revision, writer_id, updated_at)
             SELECT $1, v.key_name, v.encrypted_payload, $4, $5, $6, CURRENT_TIMESTAMP
             FROM UNNEST($2::varchar[], $3::bytea[]) AS v(key_name, encrypted_payload)
             ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
               encrypted_payload = EXCLUDED.encrypted_payload,
               account_epoch = EXCLUDED.account_epoch,
               revision = EXCLUDED.revision,
               writer_id = EXCLUDED.writer_id,
               updated_at = CURRENT_TIMESTAMP
             WHERE whatsapp_auth_keys.account_epoch < EXCLUDED.account_epoch
                OR (whatsapp_auth_keys.account_epoch = EXCLUDED.account_epoch AND whatsapp_auth_keys.revision < EXCLUDED.revision)
             RETURNING key_name;`,
            [salespersonId, names, payloads, epochNum, revNum, writerStr],
            client
          );
          upserted = upRes.rowCount || 0;
          if (upserted !== upserts.length) {
            const staleErr = new Error('Concurrent newer key revision rejected Signal batch upsert.');
            staleErr.code = 'STALE_AUTH_WRITE';
            throw staleErr;
          }
        } else {
          await db.query(
            `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, updated_at)
             SELECT $1, v.key_name, v.encrypted_payload, CURRENT_TIMESTAMP
             FROM UNNEST($2::varchar[], $3::bytea[]) AS v(key_name, encrypted_payload)
             ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
               encrypted_payload = EXCLUDED.encrypted_payload,
               revision = COALESCE(whatsapp_auth_keys.revision, 0) + 1,
               updated_at = CURRENT_TIMESTAMP;`,
            [salespersonId, names, payloads],
            client
          );
          upserted = upserts.length;
        }
      }

      if (deletes.length > 0) {
        if (useStrictRevision) {
          const delRes = await db.query(
            `DELETE FROM whatsapp_auth_keys
             WHERE salesperson_id = $1
               AND key_name = ANY($2::varchar[])
               AND (account_epoch < $3 OR (account_epoch = $3 AND revision < $4));`,
            [salespersonId, deletes, epochNum, revNum],
            client
          );
          deleted = delRes.rowCount || 0;
        } else {
          await db.query(
            `DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = ANY($2::varchar[]);`,
            [salespersonId, deletes],
            client
          );
          deleted = deletes.length;
        }
      }

      return { upserted, deleted, accountEpoch: epochNum, revision: revNum };
    });

    return { ...wrapped.result, dbPath: 'transactional' };
  }

  /**
   * Strict-revision batch as ONE statement: owner fence, key locks, revision fence, upserts and deletes all run inside
   * whatsapp_apply_auth_key_mutations (migration 013). A rejected batch rolls back entirely. Encrypted payloads only.
   */
  static async _applyStrictKeyBatchFunction(salespersonId, { upserts, deletes, epochNum, revNum, writerStr }) {
    const lockKeys = ['creds', ...upserts.map((u) => u.keyName), ...deletes];
    let res;
    try {
      res = await db.query(KEY_BATCH_FUNCTION_SQL, [
        salespersonId,
        writerStr,
        epochNum,
        revNum,
        lockKeys,
        upserts.map((u) => u.keyName),
        upserts.map((u) => u.encryptedPayload),
        deletes,
      ]);
    } catch (err) {
      const mapped = AUTH_FUNCTION_ERROR_CODES[err?.code];
      if (mapped) {
        const e = new Error(err.message);
        e.code = mapped;
        throw e;
      }
      throw err;
    }
    const out = res.rows[0]?.result || {};
    return {
      upserted: Number(out.upserted || 0),
      deleted: Number(out.deleted || 0),
      accountEpoch: epochNum,
      revision: revNum,
      dbPath: 'function',
    };
  }

  /**
   * Check if persisted credentials ('creds') exist in PostgreSQL for a salesperson
   * @param {string} salespersonId
   * @returns {Promise<boolean>}
   */
  static async hasCredentials(salespersonId) {
    if (!salespersonId) return false;
    try {
      const result = await db.query(
        `SELECT 1 AS exists_flag FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = 'creds' LIMIT 1;`,
        [salespersonId]
      );
      return result.rows.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Persist encrypted Baileys auth payload into PostgreSQL (monotonically bumps revision when not supplied).
   */
  static async upsertEncryptedKey(salespersonId, keyName, encryptedPayload, meta = null) {
    if (!salespersonId || !keyName || !Buffer.isBuffer(encryptedPayload)) return;
    if (meta && meta.accountEpoch !== undefined && meta.revision !== undefined) {
      return this.upsertEncryptedKeyWithRevision(salespersonId, keyName, encryptedPayload, meta);
    }
    await db.query(
      `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, account_epoch, revision, updated_at)
       VALUES ($1, $2, $3, 1, 1, CURRENT_TIMESTAMP)
       ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
         encrypted_payload = EXCLUDED.encrypted_payload,
         revision = COALESCE(whatsapp_auth_keys.revision, 0) + 1,
         updated_at = CURRENT_TIMESTAMP;`,
      [salespersonId, keyName, encryptedPayload]
    );
  }

  /**
   * Delete a specific encrypted auth key from PostgreSQL
   */
  static async deleteEncryptedKey(salespersonId, keyName) {
    if (!salespersonId || !keyName) return;
    try {
      await db.query(
        `DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2;`,
        [salespersonId, keyName]
      );
    } catch {
      // Ignore cleanup errors
    }
  }

  /**
   * Purge all encrypted auth keys for a salesperson (e.g. logout or authorized reset).
   * Optional maxEpoch guards against a stale socket clearing keys from a newer account epoch!
   */
  static async clearAllForSalesperson(salespersonId, { maxAccountEpoch = null } = {}) {
    if (!salespersonId) return 0;
    try {
      if (maxAccountEpoch !== null && maxAccountEpoch !== undefined) {
        const res = await db.query(
          `DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND COALESCE(account_epoch, 1) <= $2;`,
          [salespersonId, Number(maxAccountEpoch)]
        );
        return res.rowCount || 0;
      }
      const res = await db.query(`DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;`, [salespersonId]);
      return res.rowCount || 0;
    } catch {
      return 0;
    }
  }
}

module.exports = WhatsAppAuthModel;
