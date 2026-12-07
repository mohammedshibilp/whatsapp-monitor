# Phase 14 Operations Runbook

Status: draft written during Phase 14 implementation. Nothing here has been run against production.
Audience: the engineer who deploys, rolls back, or operates the backend.

## 1. Recovery rules: DB-authoritative vs disk mirror

| Data | Authoritative copy | Local copy | Rule |
|---|---|---|---|
| Signal and creds keys (`whatsapp_auth_keys`) | PostgreSQL | Encrypted files in the session dir | DB first. A `keys.set` resolves only after the DB commit. Disk is written after that and is a mirror. A lost or corrupt file is restored from the DB on the next start. Disk write failures are logged and tolerated when a salesperson ID is set. |
| Live message capture (`LiveMessageSpool`) | The spool until the DB commit succeeds | Encrypted `.spool` file | Stage (fsync + rename + dir fsync) before the DB write. Remove only after a successful DB commit. Replay is idempotent (`ON CONFLICT DO NOTHING`). Never auto-deleted. |
| Customers, conversations, messages | PostgreSQL | None | No local copy. |

Stale or foreign writes are rejected by the account epoch, the revision, and the lease owner check. Rejected writes never fall back to disk.

## 2. keys.set behavior under failure (verified)

Test: `backend/tests/phase14_auth_keys_durability.test.js` (16 checks on the approved DB).

- DB outage: `keys.set` rejects. The key is not in the DB, not on disk, and not in the in-memory cache.
- Recovery: the retried write commits to the DB and to disk.
- Restart: a fresh registry reloads from the DB. A deleted disk mirror is restored from the DB.
- Ownership loss to a live foreign lease: `STALE_AUTH_WRITE`, nothing written.
- Lapsed own lease: `AUTH_OWNERSHIP_UNVERIFIED`, deferred, nothing written.
- Writer re-acquires the lease: the write commits.

## 3. Spool-drain and rollback compatibility (isLive:false)

- Records written by this version carry `isLive: true|false`. Records written before the flag existed have no flag and replay as live.
- Older code ignores the flag and replays every record as live. Rolling back therefore keeps capture, but historical append (offline catch-up) records may replay with live priority.
- Procedure before a rollback to pre-Phase 14 code:
  1. Check `GET /api/whatsapp/sync-status/:id` or the spool usage diagnostics. Note the pending count per account.
  2. Let the running version drain the spool: keep the process up until pending is 0 or only quarantined items remain.
  3. If the spool cannot drain, do not delete files. Move them aside for manual replay and record the account IDs.
- Quarantine folders (`rejected/`, `corrupt/`) are never deleted automatically. Review them manually.

## 4. Spool capacity

- Cap: 128 MB (`maxBytes`). Pending bytes are tracked incrementally and include in-flight writes, so concurrent stages cannot overshoot the cap.
- When full, `SPOOL_FULL` is returned. The message is then persisted directly or reported as an incomplete capture. It is never reported as synchronized.
- Hot-path staging runs off the event loop (`stageAsync`) and still waits for fsync before the DB write.

## 5. Database connections and budget

- Pool max is 10 (`pg`). Background work (history batches and job finalization) is capped at `WA_DB_BACKGROUND_MAX` (default 4, range 1 to 8) through `withBackgroundTransaction`. Live persistence keeps the remaining connections.
- `getPoolStats()` reports the pool state.
- Not done: separate pools per workload. Admission control only.

## 6. TLS and DATABASE_URL (production prerequisites)

Production startup (`assertProductionConfig()`, before the HTTP listener, migrations and session recovery) refuses to boot unless PostgreSQL TLS is verified. Refused cases: plaintext (no TLS), `sslmode=disable`, `DB_SSL_REJECT_UNAUTHORIZED=false`, and any unverified TLS. Error text names the variable, never a URL, password or host.

Verified TLS is selected by exactly one of these (no fallback):
- `DB_SSL_CA_FILE`: path to a PEM CA bundle inside the container. An unreadable file stops boot.
- `DB_SSL_CA`: PEM text. Literal `\n` sequences are converted to newlines, which is the usual way to paste a PEM into Railway.
- `DB_SSL_REJECT_UNAUTHORIZED=true`: system trust store only. Use this only if the openssl check in item 1 passes without a CA file.
- `DATABASE_URL` with `sslmode=verify-full` or `sslmode=verify-ca`: verified against the system trust store, unless a CA setting above is given.

Not verified (allowed in development and test only): `DB_SSL=true`, `sslmode=require`, or a `supabase`/`pooler` host with no verification setting.

Conflicts fail at startup, so an explicit setting can never be weakened silently:
- `sslmode=disable` together with `DB_SSL=true` or any CA/verify setting.
- `DB_SSL_REJECT_UNAUTHORIZED=false` together with a CA setting or `sslmode=verify-*`.

Only the resolved setting reaches pg. Every `ssl*` query parameter is stripped from the URL before the pool is built, so a URL cannot override it. Hostname verification stays on (no `checkServerIdentity` override).

### Railway configuration (exact)
Set these on the backend service. Do not deploy until all items are complete.
1. `NODE_ENV=production`
2. `DATABASE_URL` for the session pooler on port 5432 (not 6543 for this check), with `sslmode=verify-full`. Keep the password only in the URL or in `DB_PASSWORD`. Do not put it in logs.
3. One verification setting:
   - Preferred: `DB_SSL_CA` set to the pooler's CA PEM text. Use `\n` for line breaks.
   - Or `DB_SSL_REJECT_UNAUTHORIZED=true`, only if the system-store check in item 4 passes.
4. Before setting anything, run from the operator's machine (no production credentials are sent):
   `"Q" | openssl s_client -starttls postgres -connect <pooler-host>:5432 -servername <pooler-host> -CAfile <ca.pem> -verify_return_error -brief`
   It must end with `Verify return code: 0 (ok)`. If it passes without `-CAfile`, the trust-store option is also valid.
5. Do not set `DB_SSL_REJECT_UNAUTHORIZED=false` or `DB_SSL=false`.
6. Confirm the other production secrets (`JWT_SECRET`, `SESSION_ENCRYPTION_KEY`, `ADMIN_PASSWORD`, `DB_PASSWORD` or URL password) pass the existing validator.
7. Start the service and check the log. The line `[DB TLS]` must not appear, and startup must not print `Refusing to start in production`.

### Verification steps (operator)
- Run the openssl check above. This sends no application credentials.
- After the first boot, confirm the startup log has no unverified-TLS warning and `/api/health` reports connected.
- Not verified in this phase: no production host was contacted. Production TLS status is unknown until the steps above are run by the operator.

## 7. SSE stream scope and reconnect

- `GET /api/whatsapp/live-stream?salespersonId=<uuid>` (admin only) restricts events to one account. Without the parameter, behavior is unchanged. A malformed value returns `400 INVALID_SALESPERSON_FILTER` before any stream slot is used.
- The server sends a jittered `retry` hint (3 to 8 s) to avoid reconnect storms. The frontend reconnects with exponential backoff (1 s base, 15 s cap, jitter).
- Stable event IDs: each live event has the ID `<bootId>:<sequence>`. It is sent in the SSE `id:` line and as `eventId` in the payload. The ID is the same for every stream that receives the event.
- Replay: on reconnect the client sends `Last-Event-ID` (header) or `lastEventId` (query, used by the frontend). The server replays the missed live events from a bounded in-memory window (`WA_SSE_REPLAY_MAX_EVENTS`, default 500), filtered by the stream's salesperson scope. Historical batches are not replayed.
- Replay outcomes other than a replay are sent as `reconcile_required` with a reason, and the frontend refetches:
  - `server_restarted`: the ID is from an earlier process boot.
  - `window_exceeded`: the client is older than the retained window, or more than 500 events are missing.
  - `invalid`: the header is malformed.
- The window lives in process memory. A restart resets it, which is why a restart always produces `server_restarted` for old IDs.
- Direct SSE: the frontend reads `VITE_SSE_BASE_URL`. If unset, it uses the API base URL (proxy path). No production routing switch was made.
- The stream ticket is still passed in the query string (D-32), because `EventSource` cannot set headers. Request URLs are logged through `redactUrl`, which removes the `ticket` value from the access log and error messages. Do not log raw URLs for this route.

## 8. Privacy, retention and audit

- Logs use opaque identifiers (`opaqueId`, `id_` plus 10 hex characters of SHA-256) for chat and message IDs in pipeline, customer-failure, group-metadata and persist logs. Other log lines may still show identifiers; treat logs as sensitive until the remaining D-21 items are closed.
- Retention: destructive retention is disabled by default. Before this phase, an hourly job deleted completed history job audit rows and cleared their encrypted payloads. That job now runs only when `WA_DESTRUCTIVE_RETENTION_ENABLED=true`, and the deletion also requires an explicit `confirmDestructive` argument. Without both, the call returns `skipped`. No automatic deletion of messages, media, spool or quarantine data.
- Identity merges: live persistence merges verified duplicate customers (LID to phone) and deletes the duplicate customer row after moving its references (Phase 11D design). This is not retention, but it is a deletion. Operators should know it happens during normal ingestion.
- Log redaction: pipeline, customer-failure, group-metadata, persist and Baileys session logs use opaque account and message IDs. Staff names and media file names were removed from log lines in this phase. The admin username is still written to the media-access audit line.
- Export and deletion for a data subject: not implemented. Use SQL under a documented change, with a backup taken first (see section 9).
- Consent and privacy notices: not written here. These are legal and product decisions outside this runbook.

## 9. Backup and restore

- Take a logical backup of the production database before any deployment that changes schema or auth data.
- Back up the encrypted session directory and the spool volume together with the database. The spool can hold messages not yet committed to the DB.
- Restore test: restore into a non-production database first. Run `backend/tests/phase14_auth_keys_durability.test.js` and the spool tests against it, using the approved-DB guard pattern.

## 10. Encryption key rotation (instructions only; no key was changed)

- Keys: `SESSION_ENCRYPTION_KEY` (sessions and auth) and `LIVE_SPOOL_ENCRYPTION_KEY` (spool, derived via HKDF).
- Rotating either key makes existing encrypted auth data and spool records unreadable. Do not rotate in place.
- Procedure: (1) drain the spool (section 3); (2) confirm DB auth rows decrypt with the current key; (3) plan a re-encryption job that reads with the old key and writes with the new key, with a backup taken first; (4) only then change the secret in the platform. Keep the old key until verification passes.

## 11. Dependency review

- `npm audit --omit=dev` (read-only, nothing changed): 1 high, `ws` 8.0.0 to 8.22.2. It comes from the pinned `@whiskeysockets/baileys@7.0.0-rc14`. A fixed `ws` exists.
- Not applied. Options, for a decision by the owner: (a) add an npm `overrides` entry for `ws` to a fixed version after compatibility testing with Baileys; (b) wait for a Baileys release that updates `ws`.
- Baileys stays pinned exactly.

## 12. Deploy and rollback (for the owner to approve)

Deploy:
1. Confirm production secrets pass `assertProductionConfig()` (the server exits otherwise).
2. Confirm TLS prerequisites (section 6).
3. Take a database backup and a spool/session backup (section 9).
4. Deploy the backend. Migrations are not included in this change set and none were run.
5. Watch `/api/health`, the pool stats, the spool usage, and the live-stream connection count.

Rollback:
1. Drain the spool (section 3) before reverting code.
2. Revert the backend build. Do not delete the spool or session directories.
3. If auth writes fail after rollback, check epoch and owner rows before any manual change.

## 13. Known limits and open items

See `docs/PHASE_14_IMPLEMENTATION_PROGRESS.md` for the defect-by-defect status, measurements and blockers.

## 14. Phase 14 C3 to C5 operator notes

### History gaps and completion (C3)
- A history chunk that cannot be staged is recorded as an explicit gap (`historyGaps` in the sync progress: `unrecoveredChunks`, `unrecoveredMessages`, `recoveredChunks`, `lastReason`, `lastAt`, `backlogVerified`).
- Each rejected chunk is retried in-process up to 5 times with exponential backoff (2 s base, `WA_HISTORY_GAP_RETRY_BASE_MS` overrides it). Success clears that chunk's gap. A stale socket, a full retry queue (8 pending chunks) or exhausted attempts leave the gap recorded.
- A process restart loses the in-memory chunk and its retry payload. The gap counters are persisted in `sync_progress.historyGaps` when a chunk is rejected and when a retry recovers one. After a restart, an unrecovered gap is rehydrated from that row, so the next sync cannot report `Synchronization completed`. The gap does not clear on its own: the account stays `Synchronization partially completed` until the lost history is resynced. There is no automatic clear path yet. This is a known limit that needs an operator decision.
- `Synchronization completed` is never reported while a gap is unrecovered, or while the durable backlog cannot be verified (DB down or stats query failed).

### Status polling (C3)
- `GET /api/whatsapp/status/:id` and `/sync-status/:id` are read-only. A status change is persisted by the provider through its ordered, fenced write queue, not by the GET path.

### Lease renewal and scheduling (C3)
- Each account renews its own lease every lease/3 (about 15 s). At 10 accounts that is about 0.7 renewals per second. Renewals are not batched: each one carries its own epoch and owner check, and batching would weaken that per-account fence for little gain.
- The history queue picks jobs round-robin across accounts (`roundRobinCursor`).

### Media (C4)
- Conversation messages now include `media_state`: `available`, `pending`, `failed` or `unavailable` (derived from the attachment path and the download job status).
- Bubbles do not request a ticket for `pending` or `unavailable` media. A media load failure (ticket error or element error) is remembered for 60 s, so remounts do not repeat the same 404 and ticket request.
- Media download runs outside the persistence path: it is enqueued after the message is committed, and durable jobs in `media_download_jobs` recover it after a restart.

### Event IDs and replay (C5)
- See section 7. The replay window is process-local. Operators who need longer windows must accept the memory cost: about 500 small JSON payloads by default.

### Verification
- Test files: `tests/phase14_history_gaps.test.js` and `tests/phase14_sse_replay.test.js`. Both are DB-free. The SSE test mounts the real route on an ephemeral port.
