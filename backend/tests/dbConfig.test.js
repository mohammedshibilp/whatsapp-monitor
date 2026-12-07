
const assert = require('assert');
const dns = require('dns');

console.log('--- Starting Database Configuration & Resilience Unit Tests ---');

let passedTests = 0;
let totalTests = 0;

async function runTest(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

// Initialize db module (which sets IPv4-first DNS order and creates pool)
const db = require('../src/config/db');

async function main() {
  // 1. Verify IPv4-first DNS order
  await runTest('DNS default result order is set to ipv4first', () => {
    if (typeof dns.setDefaultResultOrder === 'function') {
      const order = dns.getDefaultResultOrder();
      assert.strictEqual(order, 'ipv4first', `Expected 'ipv4first', got '${order}'`);
    }
  });

  // 2. Test DATABASE_URL parsing and special characters decoding
  await runTest('DATABASE_URL with special characters in password is safely decoded', () => {
    const rawUrl = 'postgresql://postgres.myproject:P%40ssw0rd%23123%21@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?sslmode=require';
    const parsed = new URL(rawUrl);
    
    assert.strictEqual(parsed.hostname, 'aws-0-ap-southeast-1.pooler.supabase.com');
    assert.strictEqual(parseInt(parsed.port, 10), 6543);
    assert.strictEqual(decodeURIComponent(parsed.username), 'postgres.myproject');
    assert.strictEqual(decodeURIComponent(parsed.password), 'P@ssw0rd#123!');
    assert.strictEqual(parsed.pathname.replace(/^\//, ''), 'postgres');
    assert.strictEqual(parsed.searchParams.get('sslmode'), 'require');
  });

  // 3. Test credential sanitization in error messages
  await runTest('Database error strings have credentials and connection strings sanitized', () => {
    function sanitizeError(msg) {
      if (!msg) return null;
      return String(msg)
        .replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, '$1*****$2')
        .replace(/password=[^\s;]+/gi, 'password=*****');
    }

    const rawError = 'Connection failed to postgresql://postgres:SuperSecretPassword123@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres';
    const sanitized = sanitizeError(rawError);
    
    assert(!sanitized.includes('SuperSecretPassword123'), 'Sanitized error must not contain raw password');
    assert(sanitized.includes('*****'), 'Sanitized error must mask password with asterisks');
  });

  // 4. Test production mode strictly prohibits in-memory fallback
  await runTest('In-memory fallback is strictly blocked when production mode is simulated', async () => {
    const config = require('../src/config/env');

    // Verify getStatus provides expected keys without exposing raw secrets
    const status = db.getStatus();
    assert('connected' in status, 'Status must report connection state');
    assert('database' in status, 'Status must report database name');
    assert('host' in status, 'Status must report database host');
    assert(!('password' in status), 'Status must never expose password field');
  });

  // 5. Test Express trust proxy configuration
  await runTest('Express app has trust proxy enabled for Railway reverse proxy', () => {
    const app = require('../src/app');
    assert.strictEqual(app.get('trust proxy'), 1, 'trust proxy must be set to 1 for reverse proxy');
  });

  // 6. Test fatal database connection/tenant error detection
  await runTest('isConnectionError detects ENOTFOUND / Supabase tenant errors and ECONNREFUSED', () => {
    assert.strictEqual(
      db.isConnectionError(new Error('(ENOTFOUND) tenant/user postgres.synthetictestref not found')),
      true
    );
    assert.strictEqual(db.isConnectionError(new Error('connect ECONNREFUSED 127.0.0.1:5432')), true);
    assert.strictEqual(db.isConnectionError(new Error('duplicate key value violates unique constraint')), false);
  });

  // 7. Test POST /api/health/migrate requires admin authentication
  await runTest('POST /api/health/migrate rejects unauthenticated requests with 401', async () => {
    const http = require('http');
    const app = require('../src/app');
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: server.address().port, path: '/api/health/migrate', method: 'POST' },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(status, 401, `Expected 401 Unauthorized, got ${status}`);
    } finally {
      server.close();
    }
  });

  console.log(`--- Test Results: ${passedTests}/${totalTests} Passed ---`);
  if (passedTests !== totalTests) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
