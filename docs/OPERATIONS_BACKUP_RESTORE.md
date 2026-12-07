# Backup and restore procedures

Scope: Supabase PostgreSQL (system of record), the Railway 500 MB volume (encrypted live spool and bounded
temporary files), and Cloudflare R2 (private media objects when `MEDIA_STORAGE_PROVIDER=r2`).

Status legend: **verify** means the item must be checked in the provider dashboard or with the owner. This
repository cannot confirm platform settings.

## 1. Database (Supabase PostgreSQL)

**Backups**
- Supabase provides platform backups. Retention and point-in-time recovery depend on the plan. **verify** the
  plan's retention window and whether point-in-time recovery is enabled.
- Take an explicit logical dump before any schema migration (see section 4).

**Logical dump (manual)**
- Use a read-only role, or the owner's connection string from the Supabase dashboard. Never paste credentials into
  shell history or into committed files. Supply them through an environment variable.
- Command pattern (run from a trusted workstation, output stored encrypted):
  `pg_dump --format=custom --no-owner --file=whatsapp-monitor-YYYYMMDD.dump "$DATABASE_URL"`
- Verify the dump: `pg_restore --list whatsapp-monitor-YYYYMMDD.dump > /dev/null` must succeed.

**Restore (never directly over production without owner approval)**
1. Create an empty target database (for example a new Supabase project or a local scratch database).
2. `pg_restore --no-owner --dbname="$TARGET_DATABASE_URL" whatsapp-monitor-YYYYMMDD.dump`
3. Run the backend migrator against the restored target to confirm it is at the expected migration level.
4. Smoke-test with the approved test flow before pointing the backend at it.

## 2. Live spool and encryption material

- The live spool on the Railway volume holds encrypted pending message records. It is a recovery buffer, not the
  system of record. Once messages are committed to PostgreSQL, the spool data is redundant.
- Encryption keys (`SESSION_ENCRYPTION_KEY`, `LIVE_SPOOL_ENCRYPTION_KEY`) are stored only in Railway environment
  variables. Back them up in the owner's password manager. Losing them makes spool and session data unreadable.
- Do not copy `/data/pgdata` or `/data/certs`. Those paths are not modified by application tasks.

## 3. Media (R2 or local volume)

- **R2:** objects are private and keyed `media/<attachment-id>`. Object versioning and lifecycle rules are **verify**
  in the Cloudflare dashboard. Any retention or deletion rule must be approved before it is enabled.
- **Local volume:** `WA_MEDIA_STORAGE_DIR` contents are not included in database backups. Copy them with the Railway
  volume tooling, or migrate to R2 before relying on them.

### 3a. Access revocation and signed-URL validity (R2)

- A private R2 object is reached only through a server-issued presigned GET. The default lifetime is
  `R2_SIGNED_URL_TTL_SECONDS=300`, clamped to 60..900 seconds.
- **A signed URL cannot be revoked early.** After logout or password change, a URL already issued stays valid until
  it expires, at most 900 seconds. Revocation stops new URLs, new tickets and open live streams immediately.
- Revoked attachments (`media_attachments.revoked_at`) get no new URL and cannot be restored by a queued download.
  Their objects are **retained, not deleted**, pending an approved deletion policy.
- Account purge (`DELETE ?purge=true`) deletes the stored objects; this is an explicit admin action.

## 4. Before any migration or deployment

1. Take a logical dump (section 1) and record its checksum.
2. Confirm the restore test in section 1 succeeded for that dump.
3. Apply the additive migration. Do not run destructive migrations without explicit approval.
4. Keep the dump until the new release is verified.

## 5. Recovery checklist

- [ ] Platform backup window and point-in-time recovery confirmed (**verify**).
- [ ] A logical dump was taken and restored to a scratch database in the last release cycle.
- [ ] Encryption keys are recorded in the password manager.
- [ ] R2 versioning or lifecycle settings are documented (**verify**).
- [ ] The restore procedure was rehearsed by the operator who will run it.
