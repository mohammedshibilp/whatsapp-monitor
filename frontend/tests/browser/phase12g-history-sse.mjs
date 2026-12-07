/**
 * Phase 12G browser test: mocked history_batch / new_message SSE events during "Waiting for history".
 * Verifies immediate conversation visibility without refresh, no duplicates, newest-first ordering,
 * and the new sync status labels. Synthetic data only (tests/browser/mockServer.mjs).
 * Run: DIST_DIR=<built dist> node tests/browser/phase12g-history-sse.mjs   (from the frontend directory)
 */
import path from 'path';
import { chromium } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5090;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve('dist');
const REP = '11111111-1111-4111-8111-111111111111';

let passed = 0;
let failed = 0;
function check(label, ok, details = '') {
  if (ok) { console.log(`  [PASS] ${label}`); passed++; } else { console.log(`  [FAIL] ${label} ${details}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pushEvent(evt) {
  const res = await fetch(`${BASE}/__push`, { method: 'POST', body: JSON.stringify(evt) }).then((r) => r.json());
  return res.pushed;
}

// Historical conversation in the same shape the backend emits (isHistorical: true, within 72h)
function historicalEvent(n, ts, text) {
  const cid = `cust-${n}`;
  const convId = `conv-${n}`;
  const customer = {
    id: cid, salesperson_id: REP, conversation_id: convId,
    whatsapp_id: `1555777${String(n).padStart(4, '0')}@s.whatsapp.net`,
    phone_number: `+1555777${String(n).padStart(4, '0')}`,
    display_name: `Synthetic Customer ${n}`, contact_type: 'individual',
    last_message_at: ts, last_message_preview: text,
  };
  const conversation = { id: convId, customer_id: cid, last_message_at: ts, last_message_preview: text };
  const message = {
    id: `h12g-${n}-${ts}`, whatsapp_message_id: `h12g-wa-${n}-${ts}`, conversation_id: convId,
    salesperson_id: REP, customer_id: cid, direction: 'incoming', message_type: 'text',
    message_text: text, message_timestamp: ts, created_at: ts,
  };
  return {
    type: 'new_message', salespersonId: REP, customerId: cid, conversationId: convId,
    isHistorical: true, data: { customer, conversation, message }, customer, conversation, message,
  };
}

const listEl = (page) => page.locator('text=Customer Contacts').locator('xpath=../following-sibling::div[1]');
const rowFor = (page, n) =>
  listEl(page).locator('button').filter({ has: page.locator('span', { hasText: new RegExp(`^Synthetic Customer ${n}$`) }) });
const topName = async (page) => ((await listEl(page).locator('button').first().innerText()).match(/Synthetic Customer \d+/) || [''])[0];

(async () => {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => localStorage.setItem('wm_auth_token', 'synthetic-token'));
    const page = await ctx.newPage();
    await page.goto(`${BASE}/conversations`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
    await page.waitForSelector('text=Synthetic Customer 40', { state: 'attached', timeout: 15000 });
    for (let i = 0; i < 60 && (await pushEvent({ type: 'noop' })) < 1; i++) await sleep(100);

    // Pending history: sync label is accurate, not the old misleading text
    await pushEvent({ type: 'connection_status', salespersonId: REP, status: 'Connected', syncStatus: 'Waiting for history', qrCode: null });
    await page.waitForSelector('text=Waiting for history', { timeout: 10000 });
    check('status label "Waiting for history" renders', true);
    check('old "Initial sync pending" label is not shown', (await page.locator('text=Initial sync pending').count()) === 0);

    // history_batch: two selected historical conversations, newest one last in the batch
    const batch = { type: 'history_batch', events: [historicalEvent(41, '2026-12-05T10:00:00.000Z', 'Older chat'), historicalEvent(42, '2026-12-06T09:00:00.000Z', 'Newest chat')] };
    await pushEvent(batch);
    await rowFor(page, 41).waitFor({ state: 'visible', timeout: 10000 });
    await rowFor(page, 42).waitFor({ state: 'visible', timeout: 10000 });
    check('historical conversation 41 appears without refresh', (await rowFor(page, 41).count()) === 1);
    check('historical conversation 42 appears without refresh', (await rowFor(page, 42).count()) === 1);
    check('newest-first ordering (42 above 41)', (await topName(page)) === 'Synthetic Customer 42');

    // Duplicate delivery of the same batch and a repeated single event must not duplicate rows
    await pushEvent(batch);
    await pushEvent(historicalEvent(42, '2026-12-06T09:00:00.000Z', 'Newest chat'));
    await sleep(400);
    check('duplicate batch does not duplicate conversation 41', (await rowFor(page, 41).count()) === 1);
    check('duplicate event does not duplicate conversation 42', (await rowFor(page, 42).count()) === 1);

    // Status transitions render the new labels
    for (const label of ['Receiving history', 'Processing history', 'Waiting for history (delayed)']) {
      await pushEvent({ type: 'connection_status', salespersonId: REP, status: 'Connected', syncStatus: label, qrCode: null });
      await page.waitForSelector(`text=${label}`, { timeout: 10000 });
      check(`status label "${label}" renders`, true);
    }
    await pushEvent({ type: 'sync_progress', salespersonId: REP, status: 'Synchronization completed', historySyncCompleted: true });
    await page.waitForSelector('text=Synchronization completed', { timeout: 10000 });
    check('status label "Synchronization completed" renders', true);
  } catch (err) {
    failed++;
    console.log(`  [FAIL] unexpected error: ${err.message.split('\n')[0]}`);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
