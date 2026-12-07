/**
 * Phase 18 browser test [MOCK]: dashboard rendering, error and retry, and logout revocation in the browser.
 *  - the dashboard shows the overview counts from /api/dashboard/overview
 *  - a failed overview shows an alert, and "Try again" recovers
 *  - logout clears the stored session and redirects to /login
 *  - after logout the old token is refused with SESSION_REVOKED (the server contract, mocked here)
 * Synthetic data only. Dashboard and auth responses are answered by Playwright routes; no database, no sockets.
 * Build the bundle against the mock API, never against production:
 *   VITE_API_BASE_URL=http://127.0.0.1:5092/api npx vite build --outDir <scratch dir>
 * Run: DIST_DIR=<scratch dir> node tests/browser/phase18-dashboard-logout.mjs   (from the frontend directory)
 */
import path from 'path';
import { chromium } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5092;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve('dist');
const OLD_TOKEN = 'synthetic-phase18-token';

const OVERVIEW = {
  totalSalespersons: 3,
  connectedAccounts: 2,
  totalCustomers: 41,
  totalConversations: 9,
};

let passed = 0;
let failed = 0;
function check(label, ok, details = '') {
  if (ok) { console.log(`  [PASS] ${label}`); passed++; } else { console.log(`  [FAIL] ${label} ${details}`); failed++; }
}

async function run() {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addInitScript((token) => {
    localStorage.setItem('wm_auth_token', token);
    localStorage.setItem('wm_user_data', JSON.stringify({ username: 'admin' }));
  }, OLD_TOKEN);

  const state = { overviewMode: 'ok', revoked: false, logoutCalls: 0 };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  // Overview cards in the shape the backend returns: one card per key, rendered from label and value
  const card = (label, value) => ({ label, value, description: label, changeType: 'neutral' });
  const overviewCards = {
    totalSalespersons: card('Total Salespersons', OVERVIEW.totalSalespersons),
    connectedAccounts: card('Connected WhatsApp Accounts', OVERVIEW.connectedAccounts),
    totalCustomers: card('Total Customers', OVERVIEW.totalCustomers),
    totalConversations: card('Total Conversations', OVERVIEW.totalConversations),
  };

  await context.route('**/api/dashboard/overview*', (route) => {
    if (state.revoked) {
      return json(route, 401, { success: false, code: 'SESSION_REVOKED', message: 'Session has been revoked. Please log in again.' });
    }
    if (state.overviewMode === 'fail') return json(route, 500, { success: false, message: 'Synthetic failure' });
    return json(route, 200, { success: true, data: { overview: overviewCards } });
  });

  await context.route('**/api/auth/logout', (route) => {
    state.logoutCalls++;
    state.revoked = true;
    return json(route, 200, { success: true, message: 'Logout successful. Client session cleared.' });
  });

  const page = await context.newPage();

  try {
    // ---- Dashboard renders overview counts
    state.overviewMode = 'ok';
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Total Customers', { exact: false }).first().waitFor({ timeout: 15000 });
    const body1 = await page.locator('body').innerText();
    check('dashboard shows the total salespersons count', body1.includes(String(OVERVIEW.totalSalespersons)));
    check('dashboard shows the connected accounts count', body1.includes(String(OVERVIEW.connectedAccounts)));
    check('dashboard shows the total customers count', body1.includes(String(OVERVIEW.totalCustomers)));
    check('dashboard shows the total conversations count', body1.includes(String(OVERVIEW.totalConversations)));

    // ---- Failed overview shows an alert; retry recovers
    state.overviewMode = 'fail';
    await page.getByRole('button', { name: 'Refresh dashboard' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'Dashboard unavailable' });
    await alert.waitFor({ timeout: 15000 });
    check('failed overview shows the unavailable alert', await alert.count() === 1);

    state.overviewMode = 'ok';
    await alert.getByRole('button', { name: 'Try again' }).click();
    await alert.waitFor({ state: 'detached', timeout: 15000 });
    check('"Try again" recovers and clears the alert', (await page.getByRole('alert').filter({ hasText: 'Dashboard unavailable' }).count()) === 0);

    // ---- Logout revokes the session in the browser
    await page.getByText('Logout', { exact: true }).first().click();
    await page.waitForURL(/\/login/, { timeout: 15000 });
    check('logout redirects to the login page', page.url().includes('/login'), page.url());
    const storedToken = await page.evaluate(() => localStorage.getItem('wm_auth_token'));
    check('logout clears the stored token', storedToken === null, `token=${storedToken}`);
    check('logout called the server exactly once', state.logoutCalls === 1, `calls=${state.logoutCalls}`);

    // The old token is refused after logout (server contract, answered by the route above)
    const refused = await page.evaluate(async ({ base, token }) => {
      const r = await fetch(`${base}/api/dashboard/overview`, { headers: { Authorization: `Bearer ${token}` } });
      const b = await r.json();
      return { status: r.status, code: b.code };
    }, { base: BASE, token: OLD_TOKEN });
    check('old token is refused with SESSION_REVOKED after logout', refused.status === 401 && refused.code === 'SESSION_REVOKED', JSON.stringify(refused));
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('[phase18-dashboard-logout] error:', err);
  process.exit(2);
});
