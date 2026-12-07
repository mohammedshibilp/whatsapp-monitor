const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');

// Load environment variables from .env file (support both root and backend directory)
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

// Safe URL parsing for DATABASE_URL with percent-decoded credentials
function parseDatabaseUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : 5432,
      database: parsed.pathname ? parsed.pathname.replace(/^\//, '') : 'postgres',
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      sslmode: (parsed.searchParams.get('sslmode') || '').toLowerCase() || null,
      hostTlsHint: rawUrl.includes('supabase') || rawUrl.includes('pooler'),
    };
  } catch {
    return null;
  }
}

// pg lets connectionString values override an explicit `ssl` option, so a URL sslmode could silently weaken TLS.
// Every ssl* query parameter is removed before a URL is handed to pg. TLS comes only from resolveDbTls().
// An unparseable URL returns null, so no URL is passed to pg at all.
function stripSslParams(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('ssl')) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const parsedDbUrl = parseDatabaseUrl(process.env.DATABASE_URL);

const TLS_VERIFY_MODES = new Set(['verify-ca', 'verify-full']);
const TLS_REQUIRE_MODES = new Set(['require', 'verify-ca', 'verify-full']);

/**
 * PostgreSQL TLS resolution (D-20, Phase 15B). Pure: it reads only the env object it is given, so it runs without a DB.
 *
 * Verified (rejectUnauthorized true, hostname checked by pg):
 *   DB_SSL_CA_FILE (PEM file), DB_SSL_CA (PEM text, literal \n allowed), DB_SSL_REJECT_UNAUTHORIZED=true (system store),
 *   DATABASE_URL sslmode=verify-ca or verify-full (system store, unless a CA setting is given).
 * Unverified (legacy, development and test only): TLS on through DB_SSL=true, sslmode=require, or the supabase/pooler hints.
 *
 * Throws with a sanitized message (no URL, password, host or file path) on an unreadable CA file and on contradictory
 * settings, so an explicit setting can never be weakened silently.
 * Returns `issues` that production startup must reject: plaintext and unverified TLS.
 */
function resolveDbTls(env = process.env, isProduction = false) {
  const url = parseDatabaseUrl(env.DATABASE_URL);
  const urlMode = url?.sslmode || null;
  const caFile = env.DB_SSL_CA_FILE || '';
  const caPem = env.DB_SSL_CA || '';
  const rejectSetting = (env.DB_SSL_REJECT_UNAUTHORIZED || '').toLowerCase();
  const hasCa = Boolean(caFile || caPem);
  const urlVerifies = TLS_VERIFY_MODES.has(urlMode);
  const explicitVerify = hasCa || rejectSetting === 'true';

  if (urlMode === 'disable' && (explicitVerify || env.DB_SSL === 'true')) {
    throw new Error('[Config] DATABASE_URL sslmode=disable conflicts with an explicit PostgreSQL TLS setting. Remove one of them.');
  }
  if (rejectSetting === 'false' && (hasCa || urlVerifies)) {
    throw new Error('[Config] DB_SSL_REJECT_UNAUTHORIZED=false conflicts with a CA setting or a verifying DATABASE_URL sslmode. Remove one of them.');
  }

  const hostHint = Boolean(url?.hostTlsHint) || /supabase|pooler/.test(env.DB_HOST || '');
  const enabled =
    env.DB_SSL === 'true' || explicitVerify || TLS_REQUIRE_MODES.has(urlMode) || (urlMode !== 'disable' && hostHint);

  const issues = [];
  if (!enabled) {
    if (isProduction) {
      issues.push('PostgreSQL TLS is disabled. Production requires verified TLS (docs/PHASE_14_OPERATIONS.md section 6).');
    }
    return { ssl: false, verified: null, issues };
  }

  let ssl;
  let verified;
  if (caFile) {
    let ca;
    try {
      ca = fs.readFileSync(caFile, 'utf8');
    } catch {
      throw new Error('[Config] DB_SSL_CA_FILE is set but cannot be read. Refusing to fall back to unverified TLS.');
    }
    ssl = { ca, rejectUnauthorized: true };
    verified = true;
  } else if (caPem) {
    ssl = { ca: caPem.replace(/\\n/g, String.fromCharCode(10)), rejectUnauthorized: true };
    verified = true;
  } else if (rejectSetting === 'true' || urlVerifies) {
    ssl = { rejectUnauthorized: true };
    verified = true;
  } else {
    ssl = { rejectUnauthorized: false };
    verified = false;
  }

  if (!verified && isProduction) {
    issues.push(
      'PostgreSQL TLS is not verified. Set DB_SSL_CA_FILE, DB_SSL_CA or DB_SSL_REJECT_UNAUTHORIZED=true (docs/PHASE_14_OPERATIONS.md section 6).'
    );
  }
  return { ssl, verified, issues };
}
const dbTls = resolveDbTls(process.env, (process.env.NODE_ENV || 'development') === 'production');

// Production never falls back to built-in secrets. Development/test keep convenience defaults.
const IS_PRODUCTION = (process.env.NODE_ENV || 'development') === 'production';
const DEV_JWT_SECRET = 'dev_jwt_secret_whatsapp_monitor_phase1';
const DEV_SESSION_KEY = 'whatsapp_monitor_aes_256_gcm_session_key_secret_2025';
const MIN_SECRET_LENGTH = 32;

// Supabase Auth issues the admin access tokens; this project only needs the public project URL to verify them.
// SUPABASE_JWT_SECRET is optional and only for legacy projects that still sign with an HS256 secret.
// The backend uses the PUBLISHABLE key only (password sign-in and public key checks). Never a service-role key.
const supabaseConfig = {
  url: String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
  publishableKey: String(process.env.SUPABASE_PUBLISHABLE_KEY || '').trim(),
  jwtSecret: String(process.env.SUPABASE_JWT_SECRET || '').trim(),
};

const VALID_HISTORY_SYNC_MODES = ['recent', 'compatibility'];

function parseHistorySyncConfig() {
  const rawMode = (process.env.WA_HISTORY_SYNC_MODE || 'recent').trim().toLowerCase();
  const mode = VALID_HISTORY_SYNC_MODES.includes(rawMode) ? rawMode : 'recent';
  if (process.env.WA_HISTORY_SYNC_MODE && !VALID_HISTORY_SYNC_MODES.includes(rawMode)) {
    console.warn(`[Config] Invalid WA_HISTORY_SYNC_MODE="${process.env.WA_HISTORY_SYNC_MODE}", falling back to "recent".`);
  }

  let hours = 72;
  if (process.env.WA_HISTORY_SYNC_HOURS !== undefined && process.env.WA_HISTORY_SYNC_HOURS !== '') {
    const parsedHours = parseInt(process.env.WA_HISTORY_SYNC_HOURS, 10);
    if (Number.isFinite(parsedHours) && parsedHours > 0 && parsedHours <= 8760) {
      hours = parsedHours;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_SYNC_HOURS="${process.env.WA_HISTORY_SYNC_HOURS}", falling back to 72.`);
    }
  } else if (process.env.HISTORY_SYNC_DAYS !== undefined && process.env.HISTORY_SYNC_DAYS !== '') {
    const parsedDays = parseInt(process.env.HISTORY_SYNC_DAYS, 10);
    if (Number.isFinite(parsedDays) && parsedDays > 0 && parsedDays <= 365) {
      hours = parsedDays * 24;
    }
  }

  let batchSize = 100;
  if (process.env.WA_HISTORY_BATCH_SIZE !== undefined && process.env.WA_HISTORY_BATCH_SIZE !== '') {
    const parsedBatch = parseInt(process.env.WA_HISTORY_BATCH_SIZE, 10);
    if (Number.isFinite(parsedBatch) && parsedBatch >= 1 && parsedBatch <= 500) {
      batchSize = parsedBatch;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_BATCH_SIZE="${process.env.WA_HISTORY_BATCH_SIZE}", falling back to 100.`);
    }
  }

  return {
    mode,
    hours,
    batchSize,
    maxFutureSkewMs: 5 * 60 * 1000,
    syncFullHistory: mode === 'compatibility',
  };
}

function parseIntInRange(envName, fallback, min, max) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
    return parsed;
  }
  console.warn(`[Config] Invalid ${envName}="${raw}", falling back to ${fallback}.`);
  return fallback;
}

function parseQueueConfig() {
  const maxPendingBytesMb = parseIntInRange('WA_HISTORY_QUEUE_MAX_MB', 32, 1, 256);
  const explicitBytes = process.env.WA_HISTORY_QUEUE_MAX_BYTES;
  let maxPendingBytes = maxPendingBytesMb * 1024 * 1024;
  if (explicitBytes !== undefined && explicitBytes !== '') {
    const parsedBytes = parseInt(explicitBytes, 10);
    if (Number.isFinite(parsedBytes) && parsedBytes >= 65536 && parsedBytes <= 268435456) {
      maxPendingBytes = parsedBytes;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_QUEUE_MAX_BYTES="${explicitBytes}", falling back to ${maxPendingBytes}.`);
    }
  }

  const highWaterPct = parseIntInRange('WA_HISTORY_QUEUE_HIGH_WATER_PCT', 80, 30, 95);
  const lowWaterPctRaw = parseIntInRange('WA_HISTORY_QUEUE_LOW_WATER_PCT', 50, 10, 90);
  const lowWaterPct = Math.min(lowWaterPctRaw, Math.max(10, highWaterPct - 10));

  return {
    historyWorkerConcurrency: parseIntInRange('WA_HISTORY_WORKER_CONCURRENCY', 2, 1, 8),
    historyMaxActivePerSession: parseIntInRange('WA_HISTORY_MAX_ACTIVE_PER_SESSION', 1, 1, 2),
    historyQueueMaxChunks: parseIntInRange('WA_HISTORY_QUEUE_MAX_CHUNKS', 32, 2, 500),
    historyQueueMaxMessages: parseIntInRange('WA_HISTORY_QUEUE_MAX_MESSAGES', 25000, 50, 250000),
    historyQueueMaxBytes: maxPendingBytes,
    historyQueueHighWaterPct: highWaterPct,
    historyQueueLowWaterPct: lowWaterPct,
    historyStarvationMaxWaitMs: parseIntInRange('WA_HISTORY_STARVATION_MAX_WAIT_MS', 5000, 200, 60000),
    mediaWorkerConcurrency: parseIntInRange('WA_MEDIA_WORKER_CONCURRENCY', 2, 1, 8),
    mediaQueueMaxJobs: parseIntInRange('WA_MEDIA_QUEUE_MAX_JOBS', 500, 10, 10000),
    mediaDownloadTimeoutMs: parseIntInRange('WA_MEDIA_DOWNLOAD_TIMEOUT_MS', 15000, 500, 120000),
    mediaMaxRetries: parseIntInRange('WA_MEDIA_MAX_RETRIES', 2, 0, 5),
    shutdownGraceMs: parseIntInRange('WA_SHUTDOWN_GRACE_MS', 4000, 250, 25000),
    durableQueueMaxJobs: parseIntInRange('WA_DURABLE_QUEUE_MAX_JOBS', 2000, 10, 50000),
    durableQueueMaxBytes: parseIntInRange('WA_DURABLE_QUEUE_MAX_BYTES', 134217728, 65536, 1073741824),
    durableQueueHighWaterPct: parseIntInRange('WA_DURABLE_QUEUE_HIGH_WATER_PCT', 80, 30, 95),
    durableQueueLowWaterPct: parseIntInRange('WA_DURABLE_QUEUE_LOW_WATER_PCT', 50, 10, 90),
    durableJobLeaseMs: parseIntInRange('WA_DURABLE_JOB_LEASE_MS', 60000, 1000, 600000),
    durableJobMaxAttempts: parseIntInRange('WA_DURABLE_JOB_MAX_ATTEMPTS', 5, 1, 20),
    durableCompletedRetentionHours: parseIntInRange('WA_DURABLE_COMPLETED_RETENTION_HOURS', 24, 1, 720),
    durableMediaMaxJobs: parseIntInRange('WA_DURABLE_MEDIA_MAX_JOBS', 2000, 10, 50000),
    durableMediaTtlHours: parseIntInRange('WA_DURABLE_MEDIA_TTL_HOURS', 168, 1, 720),
    sessionLeaseMs: parseIntInRange('WA_SESSION_LEASE_MS', 45000, 2000, 300000),
  };
}

function parseBooleanFlag(envName, fallback) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  console.warn(`[Config] Invalid boolean ${envName}="${raw}", falling back to ${fallback}.`);
  return fallback;
}

function parseAuthPersistenceConfig() {
  const coalesceMs = parseIntInRange('WA_AUTH_COALESCE_MS', 100, 0, 2000);
  const maxFlushDelayMsRaw = parseIntInRange('WA_AUTH_MAX_FLUSH_DELAY_MS', 500, 20, 5000);
  const maxFlushDelayMs = Math.max(coalesceMs, maxFlushDelayMsRaw);
  return {
    coalesceEnabled: parseBooleanFlag('WA_AUTH_COALESCE_ENABLED', false),
    coalesceMs,
    maxFlushDelayMs,
    maxRetries: parseIntInRange('WA_AUTH_MAX_RETRIES', 2, 0, 5),
    flushTimeoutMs: parseIntInRange('WA_AUTH_FLUSH_TIMEOUT_MS', 5000, 200, 30000),
    maxPendingWritesPerSession: parseIntInRange('WA_AUTH_MAX_PENDING_WRITES', 128, 8, 2048),
  };
}

const historySyncConfig = parseHistorySyncConfig();
const queueConfig = parseQueueConfig();
const authPersistenceConfig = parseAuthPersistenceConfig();

/**
 * Media storage. MEDIA_STORAGE_PROVIDER=local (default, existing behaviour) or r2 (Cloudflare R2, private bucket).
 * An invalid or incomplete configuration is reported and never silently replaced by local storage.
 * Credentials are read here only and are never logged.
 */
const MEDIA_PROVIDERS = ['local', 'r2'];
function parseMediaStorageConfig(env = process.env) {
  const raw = String(env.MEDIA_STORAGE_PROVIDER || 'local').trim().toLowerCase();
  const ttl = parseInt(env.R2_SIGNED_URL_TTL_SECONDS || '300', 10);
  return {
    provider: MEDIA_PROVIDERS.includes(raw) ? raw : 'invalid',
    r2: {
      accountId: String(env.R2_ACCOUNT_ID || '').trim(),
      accessKeyId: String(env.R2_ACCESS_KEY_ID || '').trim(),
      secretAccessKey: String(env.R2_SECRET_ACCESS_KEY || ''),
      bucket: String(env.R2_BUCKET_NAME || '').trim(),
      signedUrlTtlSeconds: Number.isFinite(ttl) ? Math.min(900, Math.max(60, ttl)) : 300,
    },
  };
}

/** Configuration problems as messages that name variables only (never values). */
function mediaStorageIssues(ms) {
  const issues = [];
  if (ms.provider === 'invalid') {
    issues.push('MEDIA_STORAGE_PROVIDER must be "local" or "r2".');
  }
  if (ms.provider === 'r2') {
    const missing = [];
    if (!ms.r2.accountId) missing.push('R2_ACCOUNT_ID');
    if (!ms.r2.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
    if (!ms.r2.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
    if (!ms.r2.bucket) missing.push('R2_BUCKET_NAME');
    if (missing.length) issues.push(`R2 media storage requires ${missing.join(', ')}.`);
  }
  return issues;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  mediaStorage: parseMediaStorageConfig(),
  port: parseInt(process.env.PORT || '5000', 10),
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  jwt: {
    secret: process.env.JWT_SECRET || (IS_PRODUCTION ? '' : DEV_JWT_SECRET),
    expiresIn: process.env.JWT_EXPIRES_IN || '24h',
  },
  db: {
    host: parsedDbUrl?.host || process.env.DB_HOST || 'localhost',
    port: parsedDbUrl?.port || parseInt(process.env.DB_PORT || '5432', 10),
    database: parsedDbUrl?.database || process.env.DB_NAME || 'whatsapp_monitor',
    user: parsedDbUrl?.user || process.env.DB_USER || 'postgres',
    password: parsedDbUrl?.password || process.env.DB_PASSWORD || (IS_PRODUCTION ? '' : 'postgres'),
    ssl: dbTls.ssl,
    sslVerified: dbTls.verified,
    tlsIssues: dbTls.issues,
    url: process.env.DATABASE_URL || null,
    urlWithoutSslParams: stripSslParams(process.env.DATABASE_URL || null),
  },
  supabase: supabaseConfig,
  // Row label and contact for the first administrator on an empty database. Login is Supabase Auth, not this row.
  adminSeed: {
    username: process.env.ADMIN_USERNAME || 'admin',
    email: process.env.ADMIN_EMAIL || 'admin@whatsappmonitor.local',
    fullName: process.env.ADMIN_FULL_NAME || 'Super Admin',
  },
  sessionEncryptionKey: process.env.SESSION_ENCRYPTION_KEY || (IS_PRODUCTION ? '' : DEV_SESSION_KEY),
  whatsappProvider: process.env.WHATSAPP_PROVIDER || 'baileys',
  historySyncDays: Math.max(1, Math.round(historySyncConfig.hours / 24)),
  historySync: historySyncConfig,
  parseHistorySyncConfig,
  queues: queueConfig,
  parseQueueConfig,
  authPersistence: authPersistenceConfig,
  parseAuthPersistenceConfig,
  validateProductionConfig: () => {
    const issues = [];
    if (config.env !== 'production') return issues;

    const insecureJwtSecrets = [DEV_JWT_SECRET, 'whatsapp_monitor_jwt_secret_dev_key_phase1_testing_only_2025'];
    if (!config.jwt.secret) {
      issues.push('JWT_SECRET is missing. Set a secure random string of at least 32 characters.');
    } else if (insecureJwtSecrets.includes(config.jwt.secret) || config.jwt.secret.length < MIN_SECRET_LENGTH) {
      issues.push('JWT_SECRET is default or shorter than 32 characters. Set a secure random value.');
    }

    if (!config.sessionEncryptionKey) {
      issues.push('SESSION_ENCRYPTION_KEY is missing. Set a unique secure key of at least 32 characters.');
    } else if (config.sessionEncryptionKey === DEV_SESSION_KEY || config.sessionEncryptionKey.length < MIN_SECRET_LENGTH) {
      issues.push('SESSION_ENCRYPTION_KEY is default or shorter than 32 characters. Set a unique secure key.');
    }

    if (!/^https:\/\/[^/\s]+$/.test(config.supabase.url)) {
      issues.push('SUPABASE_URL is missing or invalid. Set the https://<project-ref>.supabase.co project URL.');
    }
    if (!config.supabase.publishableKey) {
      issues.push('SUPABASE_PUBLISHABLE_KEY is missing. Set the project publishable key (used by POST /api/auth/login).');
    }
    if (config.supabase.jwtSecret && config.supabase.jwtSecret.length < MIN_SECRET_LENGTH) {
      issues.push('SUPABASE_JWT_SECRET is shorter than 32 characters.');
    }

    if (!parsedDbUrl?.password && !process.env.DB_PASSWORD) {
      issues.push('Database password is missing. Set DATABASE_URL with credentials or DB_PASSWORD.');
    }
    issues.push(...config.db.tlsIssues);
    issues.push(...mediaStorageIssues(config.mediaStorage));
    // Encrypted WhatsApp credentials and the live spool must live on the persistent volume, never on ephemeral disk.
    if (!process.env.WA_SESSION_STORAGE_DIR) {
      issues.push('WA_SESSION_STORAGE_DIR is missing. Point it at the persistent volume (for example /data/sessions).');
    }
    if (!process.env.WA_LIVE_SPOOL_DIR) {
      issues.push('WA_LIVE_SPOOL_DIR is missing. Point it at the persistent volume (for example /data/live-spool).');
    }
    // Fresh production architecture: private Cloudflare R2 only. Local disk media is not a production option.
    if (config.mediaStorage.provider !== 'r2') {
      issues.push('MEDIA_STORAGE_PROVIDER must be "r2" in production (local media storage is for development only).');
    }
    return issues;
  },
  parseMediaStorageConfig,
  mediaStorageIssues,
  /** Throws before any listener or worker starts when production secrets are missing, default or weak. */
  assertProductionConfig: () => {
    const issues = config.validateProductionConfig();
    if (issues.length > 0) {
      const err = new Error(`Refusing to start in production: ${issues.join(' ')}`);
      err.code = 'PRODUCTION_CONFIG_INVALID';
      throw err;
    }
    return true;
  },
  isProduction: IS_PRODUCTION,
};

config.resolveDbTls = resolveDbTls;
config.stripSslParams = stripSslParams;
module.exports = config;

