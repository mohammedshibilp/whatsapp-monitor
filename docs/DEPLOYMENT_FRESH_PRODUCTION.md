# Fresh production deployment (no data migration)

Scope: a new Supabase PostgreSQL project (Singapore), Cloudflare R2 (private media), a new Railway service with a persistent volume (Singapore, $5 plan), and a new Vercel frontend. The GitHub repository is the source. No old production data, media, customers, salespersons or WhatsApp sessions are carried over.

Placeholders are written as `<...>`. Never paste real values into this file, into git, or into chat. Set them only in the platform dashboards.

## 0. Order of operations

1. Supabase project and CA certificate.
2. Cloudflare R2 bucket and API token.
3. Railway service, volume, variables, first deploy (migrations run at boot).
4. Verify the backend and the first admin login.
5. Vercel frontend, with the Railway URL and the CORS origin.
6. Final checks (section 8).

## 1. Supabase (Singapore)

1. Create a new project in region **Singapore (ap-southeast-1)**. Choose a strong database password and store it in your password manager.
2. Project Settings > Database > Connection string: copy the **Session pooler** or **Transaction pooler** URI (port 6543). Replace `[YOUR-PASSWORD]` with the password, URL-encoded. Use it as `DATABASE_URL` with `sslmode=verify-full`.
3. Project Settings > Database > SSL/TLS: download the **root CA certificate** (PEM). Railway needs it for verified TLS:
   - Preferred: keep the PEM on the Railway volume at `/data/certs/supabase-ca.pem` and set `DB_SSL_CA_FILE=/data/certs/supabase-ca.pem`.
   - Alternative: set `DB_SSL_CA` to the PEM with newlines written as `\n`.
4. Backups: check the plan's retention and point-in-time recovery under **verify** (see `docs/OPERATIONS_BACKUP_RESTORE.md`). Do not enable any restore or deletion job.
5. Do not run any SQL by hand. The backend applies migrations 001 to 016 on first boot, and records nothing it does not verify.

## 2. Cloudflare R2 (private media)

1. Create a bucket, for example `<private-bucket-name>`, in the account that owns the Railway secrets.
2. Keep the bucket **private**. Do not enable public access, a public `r2.dev` URL, or a custom public domain.
3. Create an R2 API token with **Object Read & Write** scoped to this bucket only. Record:
   - Account ID (`R2_ACCOUNT_ID`), Access key ID (`R2_ACCESS_KEY_ID`), Secret access key (`R2_SECRET_ACCESS_KEY`).
4. Versioning and lifecycle: **verify** in the dashboard. No lifecycle deletion rule may be enabled without owner approval.
5. Limits to know:
   - The backend rejects files over **100 MB** per attachment (`MAX_FILE_SIZE_BYTES`).
   - The presigned GET lifetime is `R2_SIGNED_URL_TTL_SECONDS` (default 300 s, clamped 60–900 s). A URL already issued cannot be revoked early.
   - Upload retries are bounded (2 attempts). A failed upload leaves the attachment unavailable, not a local copy.

## 3. Railway (backend, Singapore, $5 plan)

1. New project > Deploy from GitHub repo > select the repository.
2. Service settings:
   - **Root directory**: `backend`
   - **Start command**: `node src/server.js` (the `start` script)
   - **Region**: Southeast Asia (Singapore)
   - **Replicas**: **1**. The volume attaches to one instance, and the WhatsApp session lease assumes a single owner.
   - **Health check path**: `/api/health/ready`
3. Volume: add a volume mounted at **`/data`**, size at least **500 MB** on the current plan (it holds the encrypted live spool, session credentials, certificate file and bounded temporary files). Do not mount the volume over the application code.
4. Variables: paste every line from `backend/.env.production.example` into the service Variables, replacing each placeholder. Required names are listed in section 5.
5. Deploy. On first boot the server:
   - refuses to start if any production variable is missing, default or weak, or if media storage is not `r2`;
   - runs all migrations, then verifies the schema and the admin row;
   - exits with a non-zero code if migrations, schema verification or the database connection fail, so Railway shows a failed deploy instead of a degraded service.
6. Do not set `ADMIN_PASSWORD` to the local development value. The admin row is created once, from `ADMIN_*`, only if no admin exists.

## 4. Vercel (frontend)

1. New project > Import the same GitHub repository.
2. Settings:
   - **Root directory**: `frontend`
   - **Build command**: `npm run build`; **Output directory**: `dist`
3. Environment Variables (Production):
   - `VITE_API_BASE_URL=https://<railway-backend-domain>/api` (the Railway public domain; a build-time value, so redeploy after changing it).
4. `frontend/vercel.json` contains a placeholder rewrite destination `https://replace-with-railway-backend-domain.invalid/api/:path*`. **Replace it** with `https://<railway-backend-domain>/api/:path*` before the first production deploy. The placeholder is deliberately invalid so an unreplaced value fails loudly.
5. Note the Vercel production URL. It must match `CORS_ORIGIN` on Railway (section 5). Add a custom domain to both if you use one.

## 5. Required environment variables (Railway)

| Name | Required | Value / rule |
|---|---|---|
| `NODE_ENV` | yes | `production` |
| `CORS_ORIGIN` | yes | Vercel production origin(s), comma-separated |
| `JWT_SECRET` | yes | `openssl rand -hex 32`, at least 32 characters |
| `JWT_EXPIRES_IN` | no | default `24h` |
| `DATABASE_URL` | yes | Supabase pooler URI, `sslmode=verify-full` |
| `DB_SSL_CA_FILE` or `DB_SSL_CA` | yes | verified TLS for Supabase (section 1) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_EMAIL`, `ADMIN_FULL_NAME` | yes (first boot) | initial admin; rotate the password after first login |
| `WHATSAPP_PROVIDER` | yes | `baileys` |
| `SESSION_ENCRYPTION_KEY` | yes | `openssl rand -hex 32`. Back it up: losing it makes stored sessions unreadable |
| `LIVE_SPOOL_ENCRYPTION_KEY` | no | separate spool key; if unset a derived key is used |
| `WA_SESSION_STORAGE_DIR` | yes | `/data/sessions` (persistent volume) |
| `WA_LIVE_SPOOL_DIR` | yes | `/data/live-spool` (persistent volume) |
| `WA_LIVE_SPOOL_ENABLED` | no | `true` |
| `WA_LIVE_SPOOL_MAX_MB` | no | `128` (recommended) |
| `MEDIA_STORAGE_PROVIDER` | yes | `r2` (production refuses `local`) |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | yes | section 2 |
| `R2_SIGNED_URL_TTL_SECONDS` | no | `300` (60–900) |
| `WA_DESTRUCTIVE_RETENTION_ENABLED` | no | leave unset (must not be `true` without owner approval) |

Railway sets `PORT` and `RAILWAY_ENVIRONMENT`; do not set them yourself. The remaining tuning variables in the template have safe defaults and are optional.

## 6. First-run verification

1. `GET https://<railway-backend-domain>/api/health/ready` returns OK. A failed boot shows in the Railway deploy log as one of the explicit production messages above.
2. Log in from the Vercel URL with `ADMIN_USERNAME` and `ADMIN_PASSWORD`. Then change the password in Settings. This revokes all other sessions.
3. Check the dashboard shows zero salespersons, zero customers and zero conversations. Nothing should be seeded.
4. Create one salesperson. Do **not** connect or monitor until the account owner's authorization is recorded (`POST /api/salespersons/:id/monitoring-authorization`, or the consent panel in the connect dialog). Existing accounts from any old system must be authorized the same way.
5. Pair a real WhatsApp account only after step 4, and record the outcome in your operations log.

## 7. What is deliberately not automated

- No seed data, demo salespersons or test customers are created in production. `seed.js`, `seedSalesperson.js` and `cleanTestData.js` are manual developer scripts and are not run at boot.
- No destructive retention or deletion job runs. Revoked media is retained, not deleted.
- No Railway, Supabase or Cloudflare dashboard setting is verified by the repository. Items marked **verify** must be checked in each dashboard.

## 8. Final checks before go-live

- [ ] Supabase is in Singapore, the pooler URI uses `verify-full`, and the CA is set.
- [ ] The R2 bucket is private, and the token is limited to that bucket.
- [ ] Railway has one replica, a `/data` volume, and every variable in section 5.
- [ ] `vercel.json` placeholder replaced; `VITE_API_BASE_URL` set for Production.
- [ ] `CORS_ORIGIN` equals the Vercel production origin.
- [ ] The admin password was changed after first login.
- [ ] No old deployment hostname is referenced anywhere in the deployed configuration.
