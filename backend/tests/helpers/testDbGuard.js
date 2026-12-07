const crypto = require('crypto');
const config = require('../../src/config/env');

// The only database the targeted integration tests may write to. Never fall back to the default DB.
const APPROVED_TEST_DATABASE = 'whatsapp_monitor_phase10f_test';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const FORBIDDEN_HOST_RE = /supabase\.com|pooler|railway|amazonaws\.com|render\.com|neon\.tech|prod/i;

/**
 * Enforces the approved isolated test database before any destructive test writes.
 * Throws if the requested name is not the approved DB, or if the configured DB/host is unexpected.
 * Never prints passwords or full connection URLs.
 */
function assertSafeTestDatabase({ requiredDatabase = APPROVED_TEST_DATABASE } = {}) {
  if (requiredDatabase !== APPROVED_TEST_DATABASE) {
    throw new Error(`[TestDBGuard] Only "${APPROVED_TEST_DATABASE}" may be used by tests.`);
  }
  const host = String(config.db.host || '').trim();
  const port = Number(config.db.port || 5432);
  const database = String(config.db.database || '').trim();
  const rawUrl = String(config.db.url || process.env.DATABASE_URL || '');

  if (config.env === 'production') {
    throw new Error('[TestDBGuard] Refusing to run destructive test when NODE_ENV=production.');
  }
  if (!LOCAL_HOSTS.has(host.toLowerCase()) || FORBIDDEN_HOST_RE.test(host) || FORBIDDEN_HOST_RE.test(rawUrl)) {
    throw new Error(`[TestDBGuard] Refusing non-local or cloud database host "${host}".`);
  }
  if (database !== APPROVED_TEST_DATABASE) {
    throw new Error(
      `[TestDBGuard] Refusing destructive test on database "${database}". Set DB_NAME=${APPROVED_TEST_DATABASE} (no default fallback).`
    );
  }

  return {
    host,
    port,
    database,
    user: config.db.user,
    safe: true,
    fingerprint: crypto.createHash('sha256').update(`${host}:${port}/${database}`).digest('hex').slice(0, 12),
  };
}

module.exports = { assertSafeTestDatabase, APPROVED_TEST_DATABASE };
