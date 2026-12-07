/**
 * Phase 10F integration harness. MUST be required before any application module.
 * Pins every connection to the isolated database and aborts if the resolved configuration
 * points anywhere else (main, test, or Supabase/production-like hosts).
 */
const TARGET_DB = 'whatsapp_monitor_phase10f_test';
const TARGET_HOST = 'localhost';
const TARGET_PORT = 5432;

// Pin before config is loaded; blank DATABASE_URL prevents any URL-based fallback
process.env.DB_NAME = TARGET_DB;
process.env.DB_HOST = TARGET_HOST;
process.env.DB_PORT = String(TARGET_PORT);
process.env.DATABASE_URL = '';
process.env.DB_SSL = 'false';

const cfg = require('../../src/config/env');

function assertIsolatedTarget() {
  const d = cfg.db;
  const ok = d.database === TARGET_DB && d.host === TARGET_HOST && Number(d.port) === TARGET_PORT && !/supabase|pooler/i.test(d.host);
  if (!ok) {
    console.error('[Phase10F] ABORT: resolved database configuration is not the isolated test database.');
    process.exit(2);
  }
}
assertIsolatedTarget();

/** Confirms the live connection is the isolated database before any write. */
async function verifyLiveConnection(pool) {
  const { rows } = await pool.query('SELECT current_database() AS db, inet_server_port() AS port');
  if (rows[0].db !== TARGET_DB) {
    throw new Error(`Live connection is "${rows[0].db}", expected "${TARGET_DB}"`);
  }
  return rows[0];
}

let passed = 0;
let failed = 0;
function assert(name, condition, details = '') {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name} ${details}`);
    failed++;
  }
}
function summarize() {
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  return failed === 0;
}

module.exports = { cfg, TARGET_DB, assert, summarize, verifyLiveConnection, assertIsolatedTarget };
