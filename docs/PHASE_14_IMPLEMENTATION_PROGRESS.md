# Phase 14 Implementation Progress (Architecture V2)

Base commit: 8544dab. All changes are uncommitted. Nothing was pushed, deployed or migrated.
Reference audit: `docs/PHASE_13_ARCHITECTURE_AUDIT.md` (defect IDs D-01 to D-32).

## Safety and test environment

- Approved test DB only: `localhost:5432/whatsapp_monitor_phase10f_test` (guard fingerprint `d9879af5c2d7`).
- `backend/.env` points at the default `whatsapp_monitor` database. Early in the session I ran
  `reliability`, `auth` and `productionAudit` without a DB override, so they connected to that default DB.
  The `reliability` failure there was `column ws.account_epoch does not exist`, which indicates that DB is
  missing migration 008. Whether those runs wrote any rows was not checked. Review that DB before relying on it.
- All later DB-dependent runs used `DB_NAME=whatsapp_monitor_phase10f_test`. `phase14_atomic_live_persistence`
  and the benchmark call `assertSafeTestDatabase()` before any write.
- Synthetic rows are cleaned up by salesperson ID. One leftover `Test Salesperson` (+15550000000), created by
  the Phase 11 test during my first run, was removed. The eight existing Synthetic Rep rows were not touched.

## Completed

| Area | Defect IDs | Change | Evidence |
|---|---|---|---|
| Secrets and config | D-19, D-30, D-31 (config part) | Production fails closed on missing, default or short JWT, session key, admin password or DB password. `assertProductionConfig()` runs before listen. Example env files use placeholders. | Config checks; `productionAudit` |
| Append (offline) loss | D-06 | `append` messages are staged in the encrypted spool with `isLive:false`. Replay honors the flag. Legacy records without the flag replay as live. Staging failure plus DB failure reports an incomplete capture and retries in memory. | `phase14_append_recovery` 4/4 |
| Spool availability | D-25 (partial) | `stage()` refuses when storage is unavailable (cached 5 s check), so the explicit fallback runs. | `liveSpoolPhase10D3` |
| Spool accounting | D-04, D-24 | Incremental pending-byte accounting (rescan at most every 60 s). Quarantine is reported separately and no longer blocks staging. Retention is not automatic. | `liveSpoolPhase10D3` T6 updated; spool bench |
| Spool replay | D-05 | Due index per account: records known not due are not decrypted. | Spool bench (warm listDue) |
| Atomic live persistence | D-03, D-17 (partial) | Direct text runs in one transaction: one-statement identity lock, customer resolve/upsert, then one statement for conversation upsert with monotonic preview guard plus message insert. Groups use the same statement without a transaction. Mock/offline path keeps the old sequence. | `phase14_atomic_live_persistence` 6/6; live bench |
| Background DB admission | D-17 (partial) | History batches and job finalization use `withBackgroundTransaction`, capped at `WA_DB_BACKGROUND_MAX` (default 4 of 10), so live persistence keeps the rest. Pool stats available via `getPoolStats()`. | Code review; not load-tested |
| Connection recovery | D-11 | After reconnect exhaustion, paired accounts get capped exponential backoff (15 s doubling, 5 min cap, ±20% jitter), reusing `reconnectTimer` so existing teardown paths cancel it. Backoff resets on open. | `phase14_connection_recovery` 8/8 |
| Public health | D-18, D-31 | Public `/health` pings the DB at most every 5 s (single-flight). `fresh=1` works only with an admin token. Health paths are no longer exempt from the rate limiter. | `phase7` health checks pass |
| TLS | D-20 (partial) | `DB_SSL_CA_FILE` or `DB_SSL_CA` enables verification. `DB_SSL_REJECT_UNAUTHORIZED=true` uses the system trust store. An unreadable CA file throws. Without these, the legacy unverified connection is kept and logged as unverified. | Config states checked |
| Privacy logs | D-21 (partial) | Pipeline, customer-failure, group-metadata and persist logs use opaque IDs (`src/utils/privacy.js`). | Code review |
| SSE limits | D-12 | `WA_SSE_MAX_STREAMS` (default 15, unchanged) and `WA_SSE_MAX_STREAMS_PER_USER` (default 6). Per-user 429 is `TOO_MANY_USER_STREAMS`. | `phase7` SSE checks pass |
| Dead config and pin | D-23, Baileys pin | Removed `WA_HISTORY_LIVE_YIELD_MS`, no remaining references. Baileys pinned to `7.0.0-rc14` (no upgrade). | Config load |
| Buffer comment | D-01 (comment only) | Corrected the comment: Baileys buffers live notify messages too. No flush added. | Code review |
| Auth key persistence | D-02 (partial) | Strict path reads owner row and key locks in one statement, with the same epoch, owner and revision checks in the same order. Disk mirror writes capped at 8 concurrent; the DB batch stays awaited before disk. | `authKeysSetBench`; `phase6` 32/32; `auth` 17/17; `phase14_atomic` 6/6 |
| Test database hygiene | n/a | `reliability` passes 49/49 on the approved DB. `phase11c3` stub updated to the atomic contract. `liveSpoolPhase10D3` T6 updated to the D-24 policy. | Test runs |

## Measured (local approved test DB, synthetic workload, not WhatsApp latency)

| Metric | Before | After |
|---|---|---|
| Statements per direct text message | 10 | 7 |
| Pool checkouts per message | 3 | 1 |
| Persist p50 / p95 (60 to 100 msgs) | 30.7 / 43.2 ms | 19.7 to 20.8 / 26.4 to 31.2 ms |
| Spool stage p50 / p95, 2,000 backlog, 300 stages | 62.3 / 76.0 ms | 2.7 to 3.7 / 4.0 to 5.5 ms |
| Spool listDue, cold / warm (2,000 not due) | 37.2 ms | 6.3 to 15.2 / 3.8 to 5.3 ms |
| Auth `keys.set` p50 / p95 (60 calls, 3 keys each) | 27.8 / 50.8 ms | 19.7 to 20.9 / 23.3 to 25.1 ms (one outlier run at 117 ms p95) |
| Auth `keys.set` DB / disk per call | DB about 16.9 ms, disk about 5.2 ms | DB about 13 to 14 ms, disk about 6 ms |

The target of 3 to 4 round trips is not achieved. Remaining statements: BEGIN, COMMIT, identity lock, identity lookup and customer upsert (7 total).

## Test results (approved DB, `DB_NAME` override)

Passing: `phase14_atomic_live_persistence` 6/6, `phase14_append_recovery` 4/4, `phase14_connection_recovery` 8/8,
`phase11d` 8/8, `customerIdentityReconciliation` 16/16, `phase11c3` (updated), `liveIngestionPhase10D` 10/10,
`liveSpoolPhase10D2` 20/20, `liveSpoolPhase10D3` 37/37 (T6 updated), `messages` 58/58, `nameResolution` 11/11,
`initialSelectionAndParticipants` 14/14, `baileys` 41/41, `phase11g2_socket_lifecycle` 47/47,
`ownershipRevocation` 15/15, `phase12f` 9/9, `sessionRecoveryLeases` 18/18, `durableSessionContext` 16/16,
`historySyncPipeline` 23/23, `phase12_fast_qr_and_sync` 31/31, `reliability` 49/49, `auth` 17/17.
Frontend: `vite build` passes.

Known failures, identical on baseline code (not caused by this work):
- `phase11_identity_and_realtime`: 25 passed, 17 failed (same on stashed baseline).
- `phase7_sse_and_health` check 46-50 (live priority, 72 h cutoff): fails on baseline too.
- `phase7b_auth_durability_integration`: 10 passed, 1 failed. Check 11 writes as `worker-epoch-2` after an epoch bump with no live lease. The single-key owner fence (HEAD lines 171-180, unchanged by this work) rejects it with `AUTH_OWNERSHIP_UNVERIFIED`. The test predates the Phase 11I fence, so the test expectation is outdated. It needs a live lease set up before the write. Not fixed yet.
- `productionAudit`: expects DB name `whatsapp_monitor` or `whatsapp_monitor_test`; fails when the approved DB is used. This is expected and is not a regression.

## Continuation checkpoint (B to H, partial)

Approved DB only (`whatsapp_monitor_phase10f_test`, guard fingerprint `d9879af5c2d7`). Nothing committed, pushed, deployed or migrated. No session, secret or data was changed.

### B. Authentication (D-02)

- Phase 7B check 11 confirmed failing on a clean HEAD worktree with the same `AUTH_OWNERSHIP_UNVERIFIED` error. Cause: the fixture writes after an epoch bump with no live lease. The fence is not weakened. The fixture now acquires a live lease (check 10b). Added negative checks: lapsed lease gives `AUTH_OWNERSHIP_UNVERIFIED` (11b), a live foreign lease gives `STALE_AUTH_WRITE` (11c), and rejected writes leave the revision unchanged (11d). Phase 7B is 17/17. A check-13 lease-state leak from the fixture was also fixed.
- New `tests/phase14_auth_keys_durability.test.js`: 16/16. Covers DB outage (rejects, nothing in DB, disk or cache), recovery, restart, lost disk mirror restored from DB, ownership loss, lapsed lease, and re-acquired lease.
- Strict path: owner row and key locks are read in one statement (`OWNER_AND_KEY_LOCK_SQL`), same fence order and error codes.
- 117 ms p95 outlier investigated with per-call diagnostics (`authKeysSetBench` now prints the five slowest calls with DB and disk split). Slow calls were DB-dominated (17 to 67 ms DB, 4 to 10 ms disk). Three runs gave p50 11.8 to 20.9 ms and p95 17.5 to 36 ms. The outlier is DB commit variance on this local machine, not the disk path. Not a code fix.
- Disk writes: already bounded (8 concurrent). Not moved off the awaited path, because the awaited durable write is required. No further change.
- Recovery rules documented in `docs/PHASE_14_OPERATIONS.md` section 1.

### C. Live DB (D-03, D-17)

- Measured current direct text path with `livePersistBench` and a model-call counter: BEGIN, identity lock, LID lookup, identity matches, customer upsert, message CTE, COMMIT = 7 statements, 1 checkout.
- Folded the display-name UPDATE into the message statement (`nm` CTE, same WHERE guard). Verified with the atomic, identity, messages, and ingestion suites. This path is hit only for a cross-row canonical match, so it does not change the common statement count.
- Not done: folding customer upsert into the message statement. It is possible, but it needs the identity SQL restructured and media registration reordered. Estimated 7 to 6.
- Not reachable without a change in lock semantics: 3 to 4 round trips. A single autocommit statement cannot hold the advisory lock and read a snapshot after it, so concurrent PN/LID dedupe could miss a row. The safe route is a PL/pgSQL function (one call, fresh snapshot per statement). That needs a migration. Needs your decision before it is written.
- Resource isolation: background DB work is capped by `WA_DB_BACKGROUND_MAX` (default 4, of 10). No separate live pool. Not load-tested.

### D. Spool (D-04, D-05, D-24, D-25)

- New `stageAsync()` for the live hot path: file write, fsync, rename and directory fsync run on the libuv threadpool, and the call resolves only after all of them. Capacity is reserved before the await, with in-flight bytes tracked separately, so concurrent stages cannot overshoot the 128 MB cap. `stage()` remains synchronous for tests and tools. `_stageLiveMessage` now awaits it.
- Verified: D3 37/37, D2 20/20, `phase14_append_recovery` 4/4, `liveIngestionPhase10D` 10/10.
- D2 change: after a DB outage, the failed attempt sets a retry backoff (D-24, 4 s for the first failure). The test's immediate replay therefore saw nothing due. The test now polls replay for up to 10 s until the records arrive. This is a timing change in the test, not a weakened check.
- isLive:false rollback: documented in `docs/PHASE_14_OPERATIONS.md` section 3. Old code replays flagged append records as live. The drain procedure is documented.
- Not done: a startup index rebuild test, and a crash-injection test (kill between stage and DB write). Both are open.

### E. Baileys diagnostics (D-01, D-10, D-26)

- Not started in this continuation. Earlier work: the buffering comment was corrected, and no flush was added. Open: buffer duration, accountSyncCounter survival, offline notifications, transport vs monitoring state, stale-socket report.

### F. History and scheduling (D-07, D-09, D-15, D-16, D-22, D-28)

- Not started in this continuation. Open as listed below.

### G. SSE and frontend (D-13, D-27, D-32)

- Server-side salesperson scope: `GET /api/whatsapp/live-stream?salespersonId=<uuid>` (admin only). Each event handler checks scope. Malformed value returns `400 INVALID_SALESPERSON_FILTER` before a slot is taken. Without the parameter, behavior is unchanged. Automated scoped-stream test not written yet. The unscoped path is covered by the phase7 SSE checks.
- Reconnect hint is jittered 3 to 8 s.
- Configurable direct SSE was already present: `VITE_SSE_BASE_URL`, falling back to the API base URL (proxy path). No production switch.
- Open: `Last-Event-ID` replay and missed-event reconciliation (D-13). Stream ticket still in the query string (D-32). Frontend browser tests (mobile, reconnect, progressive history) not run.
- `frontend` production build passes (`npm run build`).

### H. Security and operations

- Dependency review (read-only `npm audit --omit=dev`): 1 high, `ws` 8.0.0 to 8.22.2, through the pinned Baileys rc14. Not applied. Owner decision needed (npm override after Baileys compatibility test, or wait for Baileys).
- Documented: TLS prerequisites, DATABASE_URL and production secret validation, key-rotation instructions (no key changed), privacy and retention status, backup and restore, deploy and rollback. See `docs/PHASE_14_OPERATIONS.md`.
- Open: D-14 (`messages.update` edits and revokes still not handled), D-29 (migration drift guard), D-21 (some log lines still show identifiers).

### Test results this continuation (approved DB)

- `phase14_auth_keys_durability` 16/16 (new)
- `phase7b_auth_durability_integration` 17/17 (was 10/11 on baseline and current)
- `phase6_auth_persistence` 32/32; `auth` 17/17
- `phase14_atomic_live_persistence` 6/6; `phase14_append_recovery` 4/4; `phase14_connection_recovery` 8/8
- `liveSpoolPhase10D2` 20/20 (after the bounded replay polling); `liveSpoolPhase10D3` 37/37
- `liveIngestionPhase10D` 10/10; `messages` 58/58; `customerIdentityReconciliation` 16/16; `phase11c3` passes
- `phase7_sse_and_health` 15 passed, check 46–50 fails (same known baseline failure)
- Frontend `npm run build` passes

Full configured list (24 files, original HEAD `test` script, run through the approved-DB guard), final run:
- Pass: dbConfig, migration, auth, salespersons, persistence, whatsapp, baileys, messages, chatViewer, reliability 49/49, productionAudit 37/37, pilotVerification 45/45, cleanDataAudit, phase11 42/42, phase12 31/31, historySyncPipeline 23/23, upgradeVerification 15/15, phase2 25/25, phase3 29/29, phase4 41/41, phase5 58/58, phase6 76/76, phase7 49/49.
- Fail: `phase13_pwa_and_responsive` 70 passed, 2 failed ("Hides conversation list on mobile when chat is active", "Hides chat on mobile when in conversation list view"). The frontend has no diff from HEAD, so this predates this work. Not investigated.
- Fixture and test changes in this continuation (each with a reason in the test file): phase7b (live lease for the post-reset writer, negative checks, lease reset before check 13); phase7 and phase11 (first-connection gate disabled, since those checks cover live priority and identity, and the gate is covered by its own suite); phase11 (unique phone per run, since the phone index is unique); productionAudit and pilotVerification (accept the approved DB name); reliability (retry hint checked as a 3–8 s range); liveSpoolPhase10D2 (bounded replay polling after the outage backoff).
- Note: `npm test` is broken by my earlier change: the `test` script now runs the runner, which reads its file list from the `test` script itself and finds none. Restoring the file list into a separate script is a follow-up.

### Benchmarks (synthetic, local approved DB; not WhatsApp latency)

| Metric | Before | After this continuation |
|---|---|---|
| `keys.set` p50 / p95 (60 calls, 3 keys) | 27.8 / 50.8 ms | 11.8 to 20.9 / 17.5 to 36 ms over three runs |
| Direct text statements per message | 10 (earlier) → 7 | 7 (fold affects cross-row path only) |
| Spool stage | sync fsync on event loop | `stageAsync` off the loop; latency not separately measured |

### Not done in this continuation (for the next session)

1. C: PL/pgSQL persist function (needs migration decision) to reach 3–4 round trips. Or fold customer upsert (7 to 6).
2. D: startup index rebuild test; crash-injection test between stage and DB write.
3. E: Baileys diagnostics (buffer, accountSyncCounter, offline notifications, stale-socket report).
4. F: rejected history chunks as explicit gaps; compaction off the event loop; lease renewal batching; read-only status polling; unified media scheduling; media 404 retry protection; live-first scheduling.
5. G: `Last-Event-ID` replay or reconciliation; stream ticket out of query string; browser tests (mobile, reconnect, progressive history); scoped-stream automated test.
6. H: D-14 edits and revokes; D-29 migration drift guard; remaining D-21 log redaction; `ws` decision.
7. I: Phase 11 identity (17 failures) and Phase 7 46–50 investigation; two-account concurrency; DB outage plus spool restart; benchmarks for 1, 5, 10 accounts. Note: `productionAudit` still expects the default DB names.

## Blocker-resolution continuation (approved: migration, ws override, runner fix, mobile fix)

Approved DB only. Production not touched. Nothing committed, pushed or deployed.

### Test infrastructure
- `npm test` now runs `scripts/testing/runApprovedDb.js` with the manifest `backend/tests/manifest.json` (30 files). It fails on zero files, missing files, duplicate entries, a file with no pass marker, or any failed file. It runs every file and does not stop at the first failure.
- Fixture changes, each with a comment in the test file: phase4 routes background transactions through the patchable entry point (history now uses `withBackgroundTransaction`; deadlock and permanent-failure checks still pass). phase13 mobile checks now assert the current slide classes and their `lg:` desktop overrides (behavior unchanged; string checks only, see browser note). phase11c3 disables the one-round-trip function because its checks use model stubs. phase11 uses a unique phone per run.
- Not weakened: the PUSH_NAME check in phase4 (41–45) still fails. It also fails on clean HEAD (27/28 pass there too). The test expects a PUSH_NAME to overwrite an existing profile-sourced name; the code fills only missing names. This is a product rule decision for you.

### Dependency security (ws)
- Installed vulnerable: `ws` 8.22.2 under `@whiskeysockets/baileys@7.0.0-rc14`. Advisory GHSA-37g9-w4hg-h9qr (memory exhaustion via unbounded automatic pong responses), range 8.0.0 to 8.22.2, minimum patched 8.23.0.
- Applied: `"overrides": {"@whiskeysockets/baileys": {"ws": "8.23.0"}}` (scoped to Baileys' dependency only). Lockfile diff: only `node_modules/ws` 8.22.2 to 8.23.0 and the root override metadata.
- Verified: `npm audit --omit=dev` reports 0 vulnerabilities; loopback WebSocket echo works on 8.23.0; `baileys.test.js` passes. Baileys not upgraded.
- npm printed a notice that some postinstall scripts (e.g. protobufjs) were not run. Not investigated further.

### Migrations (D-29)
- `011_direct_message_persist_function.sql` (additive): `wa_persist_direct_message(...)`. Applied on the approved DB only. Verified SECURITY INVOKER (not elevated), fixed `search_path = public, pg_temp`.
- Mirror drift: `database/migrations` was missing 009 and 010. Mirrored 009, 010, 011. `tests/migrationTreeDrift.test.js` (DB-free, 6/6) fails if the trees differ.
- Rollback: `DROP FUNCTION wa_persist_direct_message(...)`. The app falls back automatically on SQLSTATE 42883.

### C. Direct persistence fast path
- Function: one call acquires the caller's identity advisory locks (same order as `acquireIdentityLocks`), checks the account epoch (`stale`), resolves the verified LID mapping, and checks identity candidates. It writes only when the identity is unambiguous (`ok` or `duplicate`). If the identity is ambiguous or keyed elsewhere, it returns `fallback` with nothing written. The existing transactional path then runs.
- Integrated for direct text messages (not groups, not LID-only chats without a phone, not media). Customer upsert, conversation upsert (monotonic preview) and message insert are reproduced inside the function, using the same rules as the existing SQL.
- Tests: `tests/phase14_persist_function.test.js`, 15/15 on the approved DB. Covers: new contact, duplicate, profile-does-not-overwrite-contact, monotonic preview, LID-keyed fallback without writes, stale epoch rejection, 10 concurrent first messages producing one customer, and parity with the transactional path.
- Round trips (benchmark `livePersistBench`, 60 messages, approved DB, same run):
  - Function path: 1 client statement, 1 pool checkout, p50 2.4 / 2.5 ms, p95 3.7 ms (two runs).
  - Legacy path (forced fallback): 7 client statements, 1 checkout, p50 7.5 ms, p95 10.4 to 13.2 ms.
  - Inside the function, 7 SQL statements run in the database (lock, epoch, LID lookup, match count, customer upsert, conversation upsert, message insert). These are server-side and do not cost network round trips.
- Gap: the function does not check the lease owner for message writes. The existing message path does not check it either. Epoch fencing is enforced. Adding a lease check is a behavior decision.
- Not yet measured: the fallback path cost (function call plus legacy path).

### Not done in this continuation
- E (Baileys diagnostics): not implemented. `isBuffering()` is sampled in existing diagnostics. Baileys does not emit buffer transitions as events, so a measurement needs sampling. No manual flush was added.
- B: the startup and crash-injection tests for the spool; the quarantine-in-cap change is not done.
- D: index-rebuild test, crash-injection test, and quarantine counted inside the physical disk limit are not done.
- F: all items (history gap records, compaction off the event loop, lease batching, read-only status, media recovery consolidation, media 404 loops).
- G: `Last-Event-ID` replay or reconciliation; the stream ticket still in the query string (residual risk: EventSource cannot send headers; the ticket is short-lived and scoped); media 404 loops; browser tests. No browser tool was available in this session, so mobile checks remain source-string checks.
- H: message update and revoke handling (D-14); remaining log redaction (D-21); TLS prerequisites are documented, not verified against production.
- I: two-account concurrency, DB outage with spool restart, reconnection after exhaustion, and 1/5/10-account benchmarks were not run in this pass. Production readiness is not established.

## Remaining work and blockers

- **D-03 / D-17:** reach 3 to 4 round trips. Needs a bounded identity cache with invalidation, and folding BEGIN/COMMIT. Separate pools for live and background are not done. Only admission control is in place.
- **D-04:** group-commit or async fsync for spool staging. Stage still does synchronous fsync (about 3 ms).
- **D-02 (partial):** owner row and key locks now come from one statement on the strict path. Remaining: a DB-outage test for `keys.set`, and a documented disk-mirror vs DB-authoritative recovery rule.
- **D-10:** `Connected` is still set on `open` even when credential persistence failed.
- **D-14:** `messages.update` (edits, revokes) is not handled. Document as unsupported or add a listener.
- **D-07:** rejected history chunks are not re-requested or staged.
- **D-09, D-15, D-16:** live priority at the DB and auth layers, event-loop offload for history compaction, and lease batching are not done.
- **D-22:** media still has two pipelines.
- **D-13, D-27:** server-side salesperson filter and `Last-Event-ID` replay are not done.
- **D-28:** the modal still polls `/status` every 4 s.
- **D-29:** migration trees are not consolidated.
- **D-32:** the stream ticket is still in the query string.
- **D-20 full:** production connectivity stays unverified until a CA or `DB_SSL_REJECT_UNAUTHORIZED` is configured. This is a deployment prerequisite.
- **Section 12:** privacy notices, retention, export and deletion, and backup and restore documentation are not written.
- **Section 11:** `npm audit` was not run.
- **Section 14:** browser tests, multi-account load tests (1, 5, 10 accounts) and QR and scan latency were not measured.

## Checkpoint 1 and 2 (name policy, message fencing) — session 3

Approved DB only (`whatsapp_monitor_phase10f_test`). Nothing committed, pushed or deployed.

### 1. Name policy (done)
- Saved contact > meaningful profile name > PUSH_NAME (fills missing/placeholder only) > verified phone / Unknown number.
- Removed the profile-over-profile replacement in `nameReplaceableSql` and migration 011's function (now 012).
- Expectation updated: `phase4` 41–45 (PUSH_NAME preserves the existing meaningful name), `integration/phase11d5_names` (profile does not overwrite profile).
- New `tests/phase14_name_policy.test.js` 18/18 (positive and negative).
- `phase4` 28/28.

### 2. Message write fencing (partly done)
- Migration `012_message_writer_fencing.sql` (src and `database/migrations` mirrored; drift test passes). Replaces the 16-arg function with an 18-arg one (adds `p_owner_instance_id`, `p_paired_jid`). Applied to the approved DB.
- Shared rule in `src/services/whatsapp/messageWriterFence.js`. Permanent: `stale` (stale_epoch, paired_jid_mismatch, lease_held_elsewhere incl. admin_revoked) -> `STALE_MESSAGE_WRITE`, never retried; spool record quarantined. Retryable: `uncertain` (lease_not_held, epoch_unknown, paired_jid_unknown, epoch_ahead) -> `MESSAGE_OWNERSHIP_UNVERIFIED`, spool record kept with backoff not counted toward exhaustion.
- Legacy path: session row locked FOR SHARE inside the transaction before any identity or message write. Groups now also run in a transaction.
- Replay: fenced records quarantined; uncertain records backed off.
- `tests/phase14_message_fencing.test.js` 33/33 (pure rule, function and legacy parity, expiry, transfer, revocation, epoch, paired JID, replay-by-owner, transfer-during-writes invariant, spool classification).
- Missing epoch defaults to 1 at the call sites (same convention as the spool stage).

### Open: full manifest run is red (26/32 files)
- Cause: six suites write live messages for accounts that never acquired a lease, so the strict rule (`lease_not_held`) correctly defers them. Files: `reliability`, `pilotVerification`, `phase12_fast_qr_and_sync`, `historySyncPipeline`, `phase2_fast_connection`, `phase5_background_queue`.
- Decision needed: (a) fix fixtures to take a lease as `INSTANCE_ID` (consistent with the auth fence; recommended), or (b) treat an unowned session as writable for messages (matches session-upsert convention, but weaker than the auth fence).
- Not done: sections 3–8 of the Phase 14 request.

## Session 4: ownership fixtures, ownership verification, Baileys sync health, spool durability

Approved DB only. Nothing committed, pushed or deployed. No production access.

### A. Six fixture files (fixed, not weakened)
- Shared helper `tests/helpers/workerLease.js`: fixtures take the real worker lease through `WhatsAppSessionModel.acquireSessionLease(sp, INSTANCE_ID)` and release it through `releaseFixtureLeases()` in cleanup. Unowned sessions still cannot write.
- `phase2_fast_connection` (29/29): `shutdownAll()` releases the lease (production behavior), so the fixture re-acquires before the isolation checks.
- `phase5_background_queue` (39/39), `phase12_fast_qr_and_sync` (31/31), `historySyncPipeline` (23/23), `reliability` (49/49).
- `pilotVerification` (45/45): the pilot's contexts now carry the durable account epoch, read from the session as the live context does. The earlier failure was a stale epoch 1 after the disconnect bumped the epoch, not a lease problem.
- Missing, expired, foreign and revoked ownership tests still exist and are unchanged (`phase14_message_fencing`, `phase14_auth_keys_durability`).

### B. Ownership verification
- Replay classification corrected: `lease_held_elsewhere` (foreign owner or `admin_revoked`) no longer quarantines. The record is kept with backoff and replays when the legitimate owner holds the lease. Only `stale_epoch` and `paired_jid_mismatch` quarantine. Lapsed lease (`lease_not_held`) keeps the record with backoff.
- `phase14_message_fencing` 44/44, including deterministic row-lock barriers: a transfer held in an open transaction makes the writer wait (verified via `pg_stat_activity` lock waiter), then the writer is rejected after the commit, on both optimized and legacy paths. An in-flight writer also holds up a transfer. Transfer before persistence rejects on both paths. The current owner recovers a retained record exactly once.

### C1. Baileys sync health (checkpoint E)
- `src/services/whatsapp/syncHealth.js`: `deriveSyncState` (transport_disconnected, degraded, monitoring_inactive, monitoring_active_history_pending, monitoring_active), `BufferHoldSampler` (bounded, cancellable, sampled estimates with stated resolution, no flush), `observeOfflineNotifications` (read-only listener on `CB:ib,,offline`, reads the count attribute), `accountSyncCounter` read from creds.
- Provider: observers attach per socket generation on open; sampler runs only while history is pending and stops on teardown or history completion; snapshot fields added to the existing `session_snapshot` diagnostic. `WA_BUFFER_SAMPLING=false` disables the sampler.
- No manual buffer flush. No protocol change. The provider file keeps its CRLF line endings.
- `phase14_sync_health` 27/27 (DB-free, injected clocks and EventEmitter).
- Limitation: Baileys does not emit buffer transitions, so hold durations are sampled estimates (resolution = sample interval), not exact timings.

### C2. Spool durability (checkpoint D)
- Physical accounting: `_reserveCapacity` counts pending + quarantine + in-flight against the 128 MB cap. Quarantine is never deleted automatically, so a full quarantine refuses staging with an explicit `SPOOL_FULL`. This supersedes the earlier D-24 policy; `liveSpoolPhase10D3` T6 is updated. `usage()` reports `physicalBytes` and `inflightBytes`.
- `phase14_spool_durability` 24/24: quarantine accounting; 12 concurrent async stages against a 4-record cap give exactly 4 acks, files match acks, bytes never exceed the cap; restart index rebuild; crash injection at write, file fsync, rename and directory fsync, each matched on the record's own path (the availability probe is not the target). Each case ends with no ack, at most one complete record, and no temp file. A complete temp file left by a crash before rename is promoted at restart; a truncated one is quarantined. DB-backed: commit-before-removal replays to exactly one message; a removal failure surfaces, keeps the record, and the next replay removes it with no duplicate.
- Not covered: process kill (real SIGKILL) between steps. Injection simulates the failure and the restart. Real kill tests need a child-process harness; not done.

### Not done (sections C3–C7) — superseded by Session 5 below
- C3 history gap tracking and live-first scheduling (D-07, D-09, D-15, D-16, D-22, D-28).
- C4 media recovery and repeated 404 prevention (D-22).
- C5 SSE `Last-Event-ID` replay or reconciliation (D-13, D-32).
- C6 security, TLS prerequisites, operational documentation (D-14, D-21, D-29; `npm audit` is clean at last check).
- C7 browser verification (no browser tool available in this session; mobile checks remain source-string checks) and 1/5/10-account benchmarks.

### Full manifest
- See the run result reported with this session. Failures are reported as they are, not hidden.

## Session 5: C3 to C7 (completed in one pass)

Approved DB only (`whatsapp_monitor_phase10f_test`). No production access, no migrations, no secret rotation, no data deleted, nothing committed, pushed or deployed. Existing WhatsApp sessions and the 72-hour window, the 3 initial historical individual customers and unlimited live customers are unchanged.

### C3 History and scheduling
| Item | Status | Change | Evidence |
|---|---|---|---|
| Explicit history gap tracking | Done | Rejected chunks set `historyGaps` (unrecovered chunks and messages, recovered chunks, last reason, time) in sync progress. | `phase14_history_gaps` |
| No false "Synchronization completed" | Done | Completion is blocked while a gap is unrecovered, and when the durable backlog cannot be verified (DB down or stats query failed). | `phase14_history_gaps`; manifest |
| Recover rejected chunks | Done, in-process only | Bounded retry: 5 attempts, 2 s base exponential, max 8 pending chunks; stale socket abandons the retry. A process restart loses the chunk, so the gap stays partial. | `phase14_history_gaps` (success, exhaustion, stale socket) |
| Event-loop blocking from history | Measured, not reduced | `_compactHistoryPayload` is still synchronous per chunk. Event-loop p99 during the synthetic run stayed under 3.5 ms, but this bench does not include large history payloads. Not claimed as fixed. | `multiAccountBench` |
| Capacity reserved for live/auth/ownership | Existing (not changed) | Background transactions are capped at `WA_DB_BACKGROUND_MAX` (4 of 10). At 10 accounts the pool still saturated (see C7). | `multiAccountBench` |
| Fair multi-account scheduling | Existing (not changed) | History queue picks jobs round-robin across accounts (`roundRobinCursor`). | code review |
| Batch lease renewals | Not done (decision) | Renewals are one small upsert per account every lease/3 (about 15 s): about 0.7 per second at 10 accounts. Batching would blur the per-account epoch and owner check for little gain. | code review |
| Read-only status polling | Done | `ConnectionManager.getStatus` no longer writes the session or salesperson row. The provider persists transitions through its fenced queue. | `phase14_history_gaps` (no-write check); manifest |

### C4 Media reliability
| Item | Status | Change | Evidence |
|---|---|---|---|
| Distinguish pending, available, failed, unavailable | Done | Conversation messages return `media_state`, derived in SQL from the attachment path and the latest download job status. The old frontend check (`media_file_path` starting with `pending_`) was never true because the query did not return that column. | SQL validated with `EXPLAIN` and `findByConversationId` on approved DB (no matching rows, so state values were not exercised) |
| Prevent repeated 404 and ticket loops | Done | Bubbles do not request tickets for pending or unavailable media. A failed ticket or element load is remembered for 60 s, so remounts do not repeat it. | frontend build; browser suites pass; no dedicated media browser test |
| Consolidate durable media recovery | Partly | Live media is enqueued after commit, and durable `media_download_jobs` recover it on restart. The in-memory queue remains the worker. The two code paths are not merged. | code review |
| Preserve media files and references | Done (no change) | No file or reference changed. | n/a |
| Keep media off the live critical path | Done (existing) | Enqueue happens after the message is committed and is non-blocking. | code review |

### C5 SSE reliability
| Item | Status | Change | Evidence |
|---|---|---|---|
| Stable event IDs | Done | `<bootId>:<seq>` in the SSE `id:` line and in `eventId`. The same ID is sent to every stream. | `phase14_sse_replay` |
| Bounded replay | Done | 500-record in-process window (`WA_SSE_REPLAY_MAX_EVENTS`). Replay honours the salesperson scope. Historical batches are not replayed. | `phase14_sse_replay` |
| Missed events and process restarts | Done | Replay outcomes other than a replay send `reconcile_required` with a reason (`server_restarted`, `window_exceeded`, `invalid`). The frontend refetches. | `phase14_sse_replay` |
| Frontend resume | Done | `sseManager` records the last ID and sends `lastEventId` on reconnect (EventSource cannot set headers on the custom reconnect). It clears the ID on a server reconcile or manual disconnect. | frontend build; `phase12g` browser test |
| Authorized scope filtering | Preserved | Replay uses the same scope filter as live delivery. | `phase14_sse_replay` (scope check) |
| Reconnect storms | Preserved | Server retry hint is jittered 3 to 8 s. Client backoff is 1 s base, 15 s cap, jittered. | code review |
| One EventSource per tab, direct SSE and proxy fallback | Preserved | No change to the singleton or the `VITE_SSE_BASE_URL` fallback. | code review |
| Redact scoped tickets from logs | Verified | Morgan and error logs use `redactUrl`, which removes the `ticket` value. The helper is covered by a test; the log wiring is not. The ticket stays in the query string (D-32). | `phase14_sse_replay` (redaction check) |

Two existing tests parsed SSE frames by requiring `data:` as the first line. They now find the `data:` line in each frame, because the SSE format allows an `id:` line first: `chatViewer` (76/76) and `reliability` (49/49).

### C6 Security and operations
| Item | Status | Change |
|---|---|---|
| Remaining sensitive log redaction | Done (with exceptions) | Baileys and message-handler logs used the staff name in about 28 lines. They now use the opaque account ID. The media-access audit line dropped the file name. The admin username is still logged. D-21 is closed for the listed log paths. |
| TLS prerequisites and safe verification | Documented | Runbook section 6 now has read-only verification steps (`openssl s_client -starttls postgres`, startup log). No production host was contacted. |
| Migration consistency | Verified | `migrationTreeDrift` passes in the manifest. No new migration this session. |
| Backup, rollback, privacy, retention, key rotation | Documented | Runbook sections 8 to 12, updated for this session. |
| Destructive retention disabled | Fixed | An hourly job (`DurableSyncCoordinator`) ran `pruneCompletedRetention`, which deletes completed history job audit rows and clears their encrypted payloads. It is now off unless `WA_DESTRUCTIVE_RETENTION_ENABLED=true`, and the method refuses without `confirmDestructive`. The runbook said retention was disabled, but the timer was running. |
| Unresolved audit defects | Documented | See "Open items" below. |

### C7 Final verification
- Frontend production build: `npm run build` passes.
- Browser suites (existing Playwright infrastructure, synthetic mock server, `DIST_DIR=dist`): `phase11a-mobile` 75/75, `phase11b-layout` 135/135, `phase11c3-sidebar` 20/20, `phase12g-history-sse` 11/11. Mobile scrolling, back navigation, live updates and progressive history are covered by these suites.
  - One fix in `phase11b-layout`: the back-arrow size check now allows 0.5 px. WebKit measured 43.99999 px for a button with `min-w-[44px] min-h-[44px]`. The CSS was not changed.
- Full manifest (`npm test`, 36 files, two added this session): **36/36 passed, exit 0**.
- Synthetic benchmark (`backend/scripts/bench/multiAccountBench.js`, 40 live messages per account, 40 background transactions per account, spool staging concurrently). **Synthetic, not WhatsApp latency.**

| Accounts | Wall ms | Live msg/s | Live persist p50 / p95 / p99 ms | Spool stage p50 / p95 ms | Background op p50 / p95 ms | Pool max waiting / max total (max 10) | Event-loop delay p50 / p99 / max ms |
|---|---|---|---|---|---|---|---|
| 1 | 191 | 209 | 2.79 / 3.87 / 7.01 | 3.37 / 5.65 | 4.51 / 5.94 | 0 / 2 | 1.04 / 2.23 / 2.48 |
| 5 | 500 | 400 | 5.37 / 7.09 / 44.59 | 8.15 / 20.59 | 10.23 / 28.23 | 0 / 9 | 1.18 / 2.99 / 4.28 |
| 10 | 784 | 510 | 8.24 / 12.75 / 54.58 | 12.11 / 23.23 | 11.66 / 48.20 | 4 / 10 | 1.09 / 2.95 / 4.07 |

- At 10 accounts the pool saturated (10 of 10 checkouts in use, up to 4 callers waiting). Live persistence latency therefore includes pool waiting. This is the main capacity finding. Background admission (4 of 10) limits history work, but live work and background work still share the pool.
- Not covered by the benchmark: real history payloads (large `messaging-history.set` batches), media download load, and two real accounts on a live socket.
- Each run cleans up its synthetic salesperson, session, customer, conversation and message rows.

### Open items (genuine limitations, not fixed)
- D-14: `messages.update` (edits and revokes) is still not handled. Document as unsupported or add a listener. Not changed.
- D-22: the in-memory media queue and the durable media jobs are still two code paths.
- D-32: the stream ticket is still in the URL query string (EventSource cannot set headers). Redaction is in place.
- D-28: the modal still polls `/status` every 4 s. The polling is now read-only, but the frequency is unchanged.
- Chunk recovery is in-process only. A restart loses rejected chunks and leaves the account partial until a new history sync.
- Lease renewals are not batched (decision above).
- History compaction is still synchronous per chunk.
- Live identity merges (Phase 11D) delete duplicate customer rows during normal ingestion. This is existing design, not retention, but it is a deletion operators should know about.
- `ws` override and the Baileys pin are unchanged from earlier sessions (see section H).
- The media browser test does not exist. Media fixes are covered by the frontend build and SQL checks only.
- The SSE replay window is process memory. Operators must accept that a restart forces reconcile.
- `PHASE_14_OPERATIONS.md` section 3 (isLive rollback) and the earlier open items are unchanged.

### Files changed this session
- Backend: `src/services/whatsapp/ConnectionManager.js`, `src/services/whatsapp/MessageHandler.js` (CRLF kept), `src/services/whatsapp/BaileysWhatsAppProvider.js` (log lines only), `src/services/whatsapp/DurableSyncCoordinator.js` (retention gate), `src/models/historySyncJobModel.js` (retention gate), `src/models/messageModel.js` (`media_state`), `src/routes/whatsappRoutes.js` (replay and stable IDs), `src/utils/sseReplayBuffer.js` (new), `src/controllers/mediaController.js` (audit log), `tests/manifest.json`, `tests/chatViewer.test.js`, `tests/reliability.test.js` (SSE frame parser only), `tests/phase14_history_gaps.test.js` (new), `tests/phase14_sse_replay.test.js` (new), `scripts/bench/multiAccountBench.js` (new).
- Frontend: `src/components/chat/MessageBubble.jsx`, `src/services/sseManager.js`, `src/services/api.js`, `tests/browser/phase11b-layout.mjs` (tolerance only).
- Docs: `docs/PHASE_14_OPERATIONS.md` (sections 6, 7, 8, new 14), this file.
