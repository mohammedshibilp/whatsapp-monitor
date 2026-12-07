/**
 * Fail-closed database guard, loaded with `node --require` BEFORE any test or application module.
 * Forces the approved test database and wraps pg.Pool / pg.Client so that any other target throws
 * before a socket is opened or any SQL runs. Loaded only by scripts/testing/runApprovedDb.js.
 */
const APPROVED_DB = 'whatsapp_monitor_phase10f_test';
const APPROVED_HOSTS = new Set(['localhost', '127.0.0.1']);

process.env.DB_NAME = APPROVED_DB;
process.env.DB_HOST = 'localhost';
process.env.DB_PORT = '5432';
// dotenv never overrides an existing key, so an empty DATABASE_URL keeps .env URLs out of the test run
process.env.DATABASE_URL = '';

function assertApproved(opts, source) {
  const host = String(opts.host || 'localhost');
  const port = Number(opts.port || 5432);
  const ok =
    opts.database === APPROVED_DB &&
    APPROVED_HOSTS.has(host) &&
    port === 5432 &&
    !opts.connectionString &&
    !(typeof opts.connectionString === 'string');
  if (!ok) {
    throw new Error(`[ApprovedDbGuard] Refusing ${source} to "${opts.database}" on ${host}:${port}. Only ${APPROVED_DB} on localhost:5432 is allowed.`);
  }
}

const pg = require('pg');
const OrigPool = pg.Pool;
const OrigClient = pg.Client;

pg.Pool = class GuardedPool extends OrigPool {
  constructor(opts = {}) {
    assertApproved(opts, 'pool');
    super(opts);
  }
};
pg.Client = class GuardedClient extends OrigClient {
  constructor(opts = {}) {
    assertApproved(typeof opts === 'string' ? { connectionString: opts } : opts, 'client');
    super(opts);
  }
};
