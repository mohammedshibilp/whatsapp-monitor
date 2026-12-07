/**
 * Phase 16A.3: WhatsApp version resolution, 405 client-version rejection, bounded retries and QR events.
 * DB-free: the provider's database writes are stubbed and the socket factory is fake. Run: node tests/phase16a3_version_405.test.js
 */
const assert = require('assert');
const { DEFAULT_CONNECTION_CONFIG } = require('@whiskeysockets/baileys');
const BaileysWhatsAppProvider = require('../src/services/whatsapp/BaileysWhatsAppProvider');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const SP = '77777777-7777-4777-8777-777777777777';
const REMOTE_A = [2, 3000, 1100000001];
const REMOTE_B = [2, 3000, 1100000002];
const QR = '2@PHASE16A3_SYNTHETIC_QR==';
const fallbackKey = DEFAULT_CONNECTION_CONFIG.version.join('.');

// Provider with no DB writes and no real sockets. Each test passes its own version fetcher.
function makeProvider(fetchVersionFn, extra = {}) {
  const p = new BaileysWhatsAppProvider({
    useSharedVersionCache: false,
    initialQRWaitMs: 0,
    versionTimeoutMs: 50,
    forcedVersionTimeoutMs: 1000,
    fetchVersionFn,
    makeSocketFn: () => ({ ev: { on() {} }, end() {} }),
    ...extra,
  });
  p.scheduleDatabaseStateSync = () => {};
  return p;
}

function makeContext(salespersonId = SP) {
  return {
    salespersonId,
    salespersonName: 'Synthetic Rep',
    salespersonPhone: '+15550000000',
    status: 'Connecting',
    qrCode: null,
    qrExpiresAt: null,
    reconnectAttempts: 0,
    restartAttempts: 0,
    reconnectTimer: null,
    message: '',
    transportConnected: false,
  };
}

const close405 = (ctx, p) =>
  p.handleConnectionUpdate(ctx, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 405 } } } });

(async () => {
  console.log('\n--- Version resolution ---');

  await check('remote version is used and cached (no second lookup)', async () => {
    let calls = 0;
    const p = makeProvider(async () => { calls++; return { version: REMOTE_A, isLatest: true }; });
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_A);
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_A);
    assert.strictEqual(calls, 1);
    assert.strictEqual(p._currentVersionSource(), 'remote');
  });

  await check('failed lookup falls back to the installed default version without blocking the connect', async () => {
    let calls = 0;
    const p = makeProvider(async () => { calls++; throw new Error('lookup unreachable'); });
    assert.deepStrictEqual(await p.getLatestVersion(), DEFAULT_CONNECTION_CONFIG.version);
    assert.deepStrictEqual(await p.getLatestVersion(), DEFAULT_CONNECTION_CONFIG.version);
    assert.strictEqual(calls, 1, "fallback is served from cache within its TTL (connect is not delayed)");
    assert.strictEqual(p._currentVersionSource(), 'baileys_default_fallback');
    assert.strictEqual(p._lastVersionLookupError, 'lookup unreachable');
  });

  await check('lookup slower than the normal timeout is treated as a failed lookup', async () => {
    const p = makeProvider(() => new Promise((r) => setTimeout(() => r({ version: REMOTE_A, isLatest: true }), 200)));
    assert.deepStrictEqual(await p.getLatestVersion(), DEFAULT_CONNECTION_CONFIG.version);
    assert.strictEqual(p._lastVersionLookupError, 'Version lookup timeout');
  });

  await check('invalidateVersionCache forces the next connect to look up a fresh version', async () => {
    let next = REMOTE_A;
    const p = makeProvider(async () => ({ version: next, isLatest: true }));
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_A);
    next = REMOTE_B;
    p.invalidateVersionCache();
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_B);
  });

  console.log('\n--- 405 handling ---');

  await check('405 selects a newer supported version and retries once (not terminal)', async () => {
    let next = REMOTE_A;
    const p = makeProvider(async () => ({ version: next, isLatest: true }));
    const ctx = makeContext();
    ctx.lastVersionKey = REMOTE_A.join('.');
    next = REMOTE_B;
    const noUpgrade = await p._handleVersionRejected(ctx, SP);
    assert.strictEqual(noUpgrade, false);
    assert.ok(ctx.rejectedVersionKeys.has(REMOTE_A.join('.')), 'rejected version is recorded');
  });

  await check('405 with a lookup failure stops (no identical retry of the rejected fallback)', async () => {
    const p = makeProvider(async () => { throw new Error('offline'); });
    const ctx = makeContext();
    ctx.lastVersionKey = fallbackKey;
    assert.strictEqual(await p._handleVersionRejected(ctx, SP), true);
  });

  await check('405 when the fresh version was already rejected stops', async () => {
    const p = makeProvider(async () => ({ version: REMOTE_A, isLatest: true }));
    const ctx = makeContext();
    ctx.lastVersionKey = REMOTE_B.join('.');
    ctx.rejectedVersionKeys = new Set([REMOTE_A.join('.')]);
    assert.strictEqual(await p._handleVersionRejected(ctx, SP), true);
  });

  await check('405 close with no newer version: Error with accurate message, reconnect not scheduled, bounded attempts', async () => {
    let fetches = 0;
    const p = makeProvider(async () => { fetches++; throw new Error('offline'); });
    const ctx = makeContext();
    p.activeSessions.set(SP, ctx);
    ctx.lastVersionKey = fallbackKey;
    await close405(ctx, p);
    assert.strictEqual(ctx.status, 'Error');
    assert.ok(/405/.test(ctx.message) && /no newer supported version/.test(ctx.message), ctx.message);
    assert.strictEqual(ctx.reconnectTimer, null, 'no identical retry is scheduled');
    assert.strictEqual(ctx.reconnectAttempts, 5);
    assert.strictEqual(fetches, 1, 'one bounded fresh lookup, no loop');
    p.activeSessions.delete(SP);
  });

  await check('405 close with a newer version schedules exactly one reconnect', async () => {
    let next = REMOTE_A;
    const p = makeProvider(async () => ({ version: next, isLatest: true }));
    const ctx = makeContext();
    p.activeSessions.set(SP, ctx);
    ctx.lastVersionKey = REMOTE_A.join('.');
    next = REMOTE_B;
    await close405(ctx, p);
    assert.strictEqual(ctx.status, 'Connecting');
    assert.strictEqual(ctx.reconnectAttempts, 1);
    assert.ok(ctx.reconnectTimer, 'one reconnect timer');
    clearTimeout(ctx.reconnectTimer);
    p.activeSessions.delete(SP);
  });

  await check('non-405 network close keeps the existing bounded backoff and message', async () => {
    const p = makeProvider(async () => ({ version: REMOTE_A, isLatest: true }));
    const ctx = makeContext();
    p.activeSessions.set(SP, ctx);
    await p.handleConnectionUpdate(ctx, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 500 } } } });
    assert.strictEqual(ctx.reconnectAttempts, 1);
    assert.ok(!/405/.test(ctx.message));
    clearTimeout(ctx.reconnectTimer);
    p.activeSessions.delete(SP);
  });

  console.log('\n--- QR event ---');

  await check('QR event moves to Waiting for QR Scan with a stored, unexpired QR', async () => {
    const p = makeProvider(async () => ({ version: REMOTE_A, isLatest: true }));
    const ctx = makeContext();
    p.activeSessions.set(SP, ctx);
    await p.handleConnectionUpdate(ctx, { qr: QR });
    assert.strictEqual(ctx.status, 'Waiting for QR Scan');
    assert.strictEqual(ctx.qrCode, QR);
    assert.ok(Date.parse(ctx.qrExpiresAt) > Date.now(), 'expiry is in the future');
    p.activeSessions.delete(SP);
  });

  console.log('\n--- Phase 16A.6 primary resolver ---');

  await check('primary resolver is fetchLatestWaWebVersion (no 404 Baileys master constant on the normal path)', async () => {
    const { fetchLatestWaWebVersion } = require('@whiskeysockets/baileys');
    const p = new BaileysWhatsAppProvider({ useSharedVersionCache: false });
    assert.strictEqual(p.fetchVersionFn, fetchLatestWaWebVersion);
  });

  for (const [label, res] of [
    ['isLatest false', { version: REMOTE_A, isLatest: false }],
    ['missing version', { isLatest: true }],
    ['wrong length', { version: [2, 3000], isLatest: true }],
    ['non-integer revision', { version: [2, 3000, 1.5], isLatest: true }],
    ['wrong major', { version: [3, 3000, 1100000001], isLatest: true }],
    ['wrong minor', { version: [2, 2999, 1100000001], isLatest: true }],
    ['zero revision', { version: [2, 3000, 0], isLatest: true }],
    ['null response', null],
  ]) {
    await check(`invalid response (${label}) resolves to fallback and is never reported remote`, async () => {
      const p = makeProvider(async () => res);
      assert.deepStrictEqual(await p.getLatestVersion(), DEFAULT_CONNECTION_CONFIG.version);
      assert.strictEqual(p._currentVersionSource(), 'baileys_default_fallback');
      assert.ok(p._lastVersionLookupError, 'sanitized reason recorded');
    });
  }

  await check('valid remote response clears a previous lookup error', async () => {
    let fail = true;
    const p = makeProvider(async () => { if (fail) throw new Error('down'); return { version: REMOTE_A, isLatest: true }; });
    await p.getLatestVersion();
    assert.strictEqual(p._lastVersionLookupError, 'down');
    fail = false;
    p.invalidateVersionCache();
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_A);
    assert.strictEqual(p._lastVersionLookupError, null);
  });

  await check('forced 405 lookup is genuinely fresh: bypasses a cached remote version', async () => {
    let next = REMOTE_A;
    const p = makeProvider(async () => ({ version: next, isLatest: true }));
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_A);
    next = REMOTE_B;
    const ctx = makeContext();
    ctx.lastVersionKey = REMOTE_A.join('.');
    assert.strictEqual(await p._handleVersionRejected(ctx, SP), false);
    assert.deepStrictEqual(await p.getLatestVersion(), REMOTE_B);
  });

  await check('forced lookup is not served by an in-flight normal lookup started before the rejection', async () => {
    let calls = 0;
    const p = makeProvider(async () => {
      calls++;
      if (calls === 1) await new Promise((r) => setTimeout(r, 150));
      return { version: calls === 1 ? REMOTE_A : REMOTE_B, isLatest: true };
    }, { versionTimeoutMs: 1000 });
    const slow = p.getLatestVersion();
    p.invalidateVersionCache();
    const fresh = await p._refreshVersionSingleFlight(1000);
    assert.deepStrictEqual(fresh, REMOTE_B);
    assert.strictEqual(calls, 2, 'a new lookup was started');
    await slow;
  });

  await check('bounded 405 retries: a repeated identical rejection stops with no reconnect', async () => {
    let next = REMOTE_A;
    const p = makeProvider(async () => ({ version: next, isLatest: true }));
    const ctx = makeContext();
    p.activeSessions.set(SP, ctx);
    ctx.lastVersionKey = REMOTE_A.join('.');
    next = REMOTE_B;
    await close405(ctx, p);
    assert.strictEqual(ctx.reconnectAttempts, 1);
    clearTimeout(ctx.reconnectTimer);
    ctx.reconnectTimer = null;
    ctx.lastVersionKey = REMOTE_B.join('.');
    await close405(ctx, p);
    assert.strictEqual(ctx.status, 'Error', 'second identical rejection stops');
    assert.strictEqual(ctx.reconnectTimer, null);
    p.activeSessions.delete(SP);
  });

  await check('timeout: a hung resolver resolves to the fallback within the bound', async () => {
    const p = makeProvider(() => new Promise(() => {}), { versionTimeoutMs: 30 });
    const t0 = Date.now();
    assert.deepStrictEqual(await p.getLatestVersion(), DEFAULT_CONNECTION_CONFIG.version);
    assert.ok(Date.now() - t0 < 1000);
    assert.strictEqual(p._lastVersionLookupError, 'Version lookup timeout');
  });

  console.log(`\n  Phase 16A.3 version/405 results: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
