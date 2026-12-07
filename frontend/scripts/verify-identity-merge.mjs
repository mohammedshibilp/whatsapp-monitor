/**
 * Phase 11D.5 browser verification: PN/LID duplicate consolidation delivered over SSE.
 * Serves the built app with `vite preview`, mocks /api with Playwright routes (synthetic data only),
 * replaces EventSource with a controllable fake, and emits the same customer_updated payload the
 * backend publishes after a merge. Checks sidebar, selected conversation, preview/timestamp,
 * salesperson isolation, and a mobile viewport.
 */
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 4173;
const BASE = `http://localhost:${PORT}`;
const SP_A = '11111111-1111-4111-8111-111111111111';
const SP_B = '22222222-2222-4222-8222-222222222222';

const state = {
  customers: {
    [SP_A]: [
      { id: 'c-canon', salesperson_id: SP_A, whatsapp_id: '9190@s.whatsapp.net', phone_number: '+9190', display_name: 'Ravi Canon', contact_type: 'individual', conversation_id: 'cv-canon', last_message_at: '2026-05-01T10:00:00Z', last_message_preview: 'Canonical latest', created_at: '2026-01-01T00:00:00Z' },
      { id: 'c-dup', salesperson_id: SP_A, whatsapp_id: '123@lid', phone_number: null, display_name: 'Obsolete Entry', contact_type: 'individual', conversation_id: 'cv-dup', last_message_at: '2026-04-01T10:00:00Z', last_message_preview: 'old dup preview', created_at: '2026-02-01T00:00:00Z' },
    ],
    [SP_B]: [
      { id: 'c-b', salesperson_id: SP_B, whatsapp_id: '9190@s.whatsapp.net', phone_number: '+9190', display_name: 'Tenant B Ravi', contact_type: 'individual', conversation_id: 'cv-b', last_message_at: '2026-05-02T10:00:00Z', last_message_preview: 'Tenant B preview', created_at: '2026-01-01T00:00:00Z' },
    ],
  },
  messages: {
    'cv-canon': [{ id: 'm1', conversation_id: 'cv-canon', direction: 'incoming', message_type: 'text', message_text: 'canon msg', message_timestamp: '2026-05-01T10:00:00Z' }],
    'cv-dup': [{ id: 'm2', conversation_id: 'cv-dup', direction: 'incoming', message_type: 'text', message_text: 'dup msg', message_timestamp: '2026-04-01T10:00:00Z' }],
    'cv-b': [{ id: 'm3', conversation_id: 'cv-b', direction: 'incoming', message_type: 'text', message_text: 'tenant b msg', message_timestamp: '2026-05-02T10:00:00Z' }],
  },
};

const requested = [];
const ok = (data) => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });

async function mockApi(route) {
  const url = new URL(route.request().url());
  const p = url.pathname;
  if (p === '/api/auth/me') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, user: { id: 'u1', username: 'admin', role: 'admin' } }) });
  if (p === '/api/whatsapp/live-stream/ticket') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, ticket: 't1' }) });
  if (p === '/api/salespersons') return route.fulfill(ok([
    { id: SP_A, name: 'Rep A', phone_number: '+1', is_active: true, connection_status: 'Connected' },
    { id: SP_B, name: 'Rep B', phone_number: '+2', is_active: true, connection_status: 'Connected' },
  ]));
  let m = p.match(/^\/api\/salespersons\/([^/]+)\/customers$/);
  if (m) return route.fulfill(ok(state.customers[m[1]] || []));
  m = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
  if (m) requested.push(m[1]);
  if (m) return route.fulfill(ok(state.messages[m[1]] || []));
  if (p.startsWith('/api/whatsapp/status')) return route.fulfill(ok({ status: 'Connected', sync_status: 'idle' }));
  return route.fulfill(ok([]));
}

const FAKE_SSE = `
  class FakeEventSource {
    constructor(url) { this.url = url; this.readyState = 0; (window.__es = window.__es || []).push(this);
      setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen({}); }, 0); }
    close() { this.readyState = 2; }
    addEventListener() {} removeEventListener() {}
  }
  window.EventSource = FakeEventSource;
  window.__emit = (obj) => (window.__es || []).forEach((es) => es.onmessage && es.onmessage({ data: JSON.stringify(obj) }));
`;

function startPreview() {
  const proc = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--port', String(PORT), '--strictPort'], { cwd: process.cwd(), stdio: 'ignore' });
  return proc;
}
async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('preview server did not start');
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${cond ? '' : ` ${detail}`}`);
}

async function main() {
  const preview = startPreview();
  let browser;
  try {
    await waitFor(BASE);
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript((code) => {
      localStorage.setItem('wm_auth_token', 'test-token');
      localStorage.setItem('wm_user_data', JSON.stringify({ id: 'u1', username: 'admin', role: 'admin' }));
      // eslint-disable-next-line no-eval
      eval(code);
    }, FAKE_SSE);
    await context.route('**/api/**', mockApi);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(`${BASE}/conversations?salespersonId=${SP_A}&conversationId=cv-dup`);
    await page.getByText('dup msg').first().waitFor({ timeout: 15000 });
    check('before merge: obsolete sidebar entry and its conversation are shown', (await page.getByText('Obsolete Entry').count()) > 0);

    // Salesperson isolation: a merge for rep B must not touch rep A's sidebar
    await page.evaluate(() => window.__emit({ type: 'customer_updated', salespersonId: '22222222-2222-4222-8222-222222222222', customerId: 'c-b', mergedCustomerId: 'c-dup', conversationId: 'cv-b', mergedConversationId: 'cv-dup', data: { id: 'c-b', display_name: 'Tenant B Ravi', conversation_id: 'cv-b' } }));
    await page.waitForTimeout(300);
    check('isolation: merge for another salesperson leaves rep A sidebar unchanged', (await page.getByText('Obsolete Entry').count()) > 0);

    // Backend state after commit + SSE for rep A
    state.messages['cv-canon'] = [...state.messages['cv-canon'], ...state.messages['cv-dup']];
    delete state.messages['cv-dup'];
    state.customers[SP_A] = state.customers[SP_A].filter((c) => c.id !== 'c-dup');
    state.customers[SP_A][0] = { ...state.customers[SP_A][0], last_message_at: '2026-05-01T10:00:00Z', last_message_preview: 'Canonical latest' };
    await page.evaluate((spA) => window.__emit({
      type: 'customer_updated', salespersonId: spA, customerId: 'c-canon', mergedCustomerId: 'c-dup',
      conversationId: 'cv-canon', mergedConversationId: 'cv-dup',
      data: { id: 'c-canon', salesperson_id: spA, display_name: 'Ravi Canon', phone_number: '+9190', conversation_id: 'cv-canon', last_message_at: '2026-05-01T10:00:00Z', last_message_preview: 'Canonical latest' },
    }), SP_A);

    await page.getByText('Obsolete Entry').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    check('after merge: obsolete sidebar entry disappears without refresh', (await page.getByText('Obsolete Entry').count()) === 0);
    check('after merge: canonical entry shows the saved name', (await page.getByText('Ravi Canon').count()) > 0);
    await page.waitForTimeout(500);
    check('after merge: selected conversation reloads from the surviving conversation', requested.includes('cv-canon'), `requested=${requested.join(',')}`);
    check('after merge: merged messages are visible in the selected conversation', (await page.getByText('dup msg').count()) > 0);
    check('after merge: latest preview is the canonical preview', (await page.getByText('Canonical latest').count()) > 0);
    check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));

    // Mobile viewport: layout still renders and messages remain visible
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    check('mobile viewport: merged conversation still shows its messages', (await page.getByText('dup msg').count()) > 0 || (await page.getByText('canon msg').count()) > 0);

    await page.screenshot({ path: 'scripts/identity-merge-mobile.png' });
  } finally {
    if (browser) await browser.close();
    preview.kill();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nBrowser identity merge: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('[browser verify] error:', err.message);
  process.exit(1);
});
