/**
 * Phase 11C.3 targeted browser tests: real-time conversation sidebar updates.
 * Covers ordering, timestamps, previews, duplicates, out-of-order events, other-rep isolation,
 * stale API refetch, and mobile list scroll preservation. Synthetic data only (tests/browser/mockServer.mjs).
 * Run: DIST_DIR=<built dist> node tests/browser/phase11c3-sidebar.mjs   (from the frontend directory)
 */
import path from 'path';
import { chromium, devices } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5088;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve('dist');
const REP = '11111111-1111-4111-8111-111111111111';
const OTHER_REP = '22222222-2222-4222-8222-222222222222';

let passed = 0;
let failed = 0;
function check(label, ok, details = '') {
  if (ok) {
    console.log(`  [PASS] ${label}`);
    passed++;
  } else {
    console.log(`  [FAIL] ${label} ${details}`);
    failed++;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timeLabel = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

async function openPage(browser, opts) {
  const ctx = await browser.newContext(opts.context);
  await ctx.addInitScript(() => localStorage.setItem('wm_auth_token', 'synthetic-token'));
  const page = await ctx.newPage();
  await page.goto(`${BASE}/conversations`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
  await page.waitForSelector('text=Synthetic Customer 40', { state: 'attached', timeout: 15000 });
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${BASE}/__push`, { method: 'POST', body: JSON.stringify({ type: 'noop' }) }).then((r) => r.json());
    if (res.pushed >= 1) break;
    await sleep(100);
  }
  return { ctx, page };
}

const listEl = (page) => page.locator('text=Customer Contacts').locator('xpath=../following-sibling::div[1]');
const rows = (page) => listEl(page).locator('button');
// Match the name span exactly (row textContent also contains the time, so substring matching is unreliable)
const rowFor = (page, n) => listEl(page).locator('button').filter({ has: page.locator('span', { hasText: new RegExp(`^Synthetic Customer ${n}$`) }) });
const topName = async (page) => ((await rows(page).first().innerText()).match(/Synthetic Customer \d+/) || [''])[0];
const topText = async (page) => rows(page).first().innerText();

// Live push in the same shape the backend emits for a persisted message
async function push({ salespersonId = REP, customerNum, text, ts, direction = 'incoming', isNewCustomer = false, n }) {
  const cid = `cust-${customerNum}`;
  const convId = `conv-${customerNum}`;
  const customer = {
    id: cid,
    salesperson_id: salespersonId,
    conversation_id: convId,
    whatsapp_id: `1555999${String(customerNum).padStart(4, '0')}@s.whatsapp.net`,
    phone_number: `+1555999${String(customerNum).padStart(4, '0')}`,
    display_name: `Synthetic Customer ${customerNum}`,
    contact_type: 'individual',
    last_message_at: ts,
    last_message_preview: text,
  };
  const conversation = { id: convId, customer_id: cid, last_message_at: ts, last_message_preview: text };
  const message = {
    id: `c3-${n}`,
    whatsapp_message_id: `c3-wa-${n}`,
    conversation_id: convId,
    salesperson_id: salespersonId,
    customer_id: cid,
    direction,
    message_type: 'text',
    message_text: text,
    message_timestamp: ts,
    created_at: ts,
  };
  await fetch(`${BASE}/__push`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'new_message',
      salespersonId,
      customerId: cid,
      conversationId: convId,
      messageId: message.id,
      whatsappMessageId: message.whatsapp_message_id,
      direction,
      isHistorical: false,
      isNewCustomer,
      data: { customer, conversation, message },
      customer,
      conversation,
      message,
    }),
  });
}

async function runDesktop(browser) {
  console.log('\nDesktop [chromium 1440x900]');
  const { ctx, page } = await openPage(browser, { context: { viewport: { width: 1440, height: 900 } } });
  try {
    check('initial newest conversation is at the top', (await topName(page)) === 'Synthetic Customer 40', await topName(page));

    // Incoming live message to a bottom-of-list conversation: moves to top, shows new time and preview
    const ts1 = new Date().toISOString();
    await push({ customerNum: 1, text: 'SYNTH_LIVE_ONE', ts: ts1, n: 1 });
    await sleep(600);
    check('incoming live message moves its conversation to the top', (await topName(page)) === 'Synthetic Customer 1', await topName(page));
    const t1 = await topText(page);
    check('latest preview updates immediately', t1.includes('SYNTH_LIVE_ONE'), t1);
    check('sidebar timestamp updates to the message time', t1.toLowerCase().includes(timeLabel(ts1).toLowerCase()), `${t1} expected ${timeLabel(ts1)}`);

    // Duplicate event: same message delivered twice must not duplicate or reorder
    await push({ customerNum: 1, text: 'SYNTH_LIVE_ONE', ts: ts1, n: 1 });
    await sleep(600);
    check('duplicate live event does not duplicate the row', (await rowFor(page, 1).count()) === 1, `count=${await rowFor(page, 1).count()}`);
    check('duplicate live event keeps the top position', (await topName(page)) === 'Synthetic Customer 1');

    // Out-of-order: an older history-style event must not revert newer metadata
    await push({ customerNum: 1, text: 'SYNTH_OLD', ts: '2026-01-01T00:00:00.000Z', n: 2 });
    await sleep(600);
    const t1b = await topText(page);
    check('older event does not overwrite a newer preview', t1b.includes('SYNTH_LIVE_ONE') && !t1b.includes('SYNTH_OLD'), t1b);
    check('older event does not move the conversation down', (await topName(page)) === 'Synthetic Customer 1');

    // Outgoing message updates the conversation too
    const ts2 = new Date(Date.now() + 1000).toISOString();
    await push({ customerNum: 2, text: 'SYNTH_OUT', ts: ts2, direction: 'outgoing', n: 3 });
    await sleep(600);
    check('outgoing message moves its conversation to the top', (await topName(page)) === 'Synthetic Customer 2', await topName(page));
    check('outgoing message updates the preview', (await topText(page)).includes('SYNTH_OUT'));

    // New live conversation is added automatically
    const ts3 = new Date(Date.now() + 2000).toISOString();
    await push({ customerNum: 41, text: 'SYNTH_NEW', ts: ts3, isNewCustomer: true, n: 4 });
    await sleep(600);
    check('new live conversation appears at the top', (await topName(page)) === 'Synthetic Customer 41', await topName(page));
    check('new live conversation is listed once', (await rowFor(page, 41).count()) === 1);

    // Salesperson isolation: another rep's event never appears in this list
    await push({ salespersonId: OTHER_REP, customerNum: 43, text: 'SYNTH_OTHER_REP', ts: new Date(Date.now() + 3000).toISOString(), n: 5 });
    await sleep(600);
    check('another salesperson\'s conversation is not shown', (await rowFor(page, 43).count()) === 0);

    // Stale API response: refetch the list (search) after live updates; live values must survive
    await listEl(page).locator('xpath=..').locator('input').first().fill('Synthetic');
    await sleep(900);
    // The mock returns fixture timestamps (older than the live events), so live values must win after refetch
    check('refetch keeps the newest live conversation on top', (await topName(page)) === 'Synthetic Customer 2', await topName(page));
    check('refetch does not revert the live preview', (await rowFor(page, 2).innerText()).includes('SYNTH_OUT'));
    check('refetch does not revert an earlier live preview', (await rowFor(page, 1).innerText()).includes('SYNTH_LIVE_ONE'));
  } finally {
    await ctx.close();
  }
}

async function runMobile(browser) {
  console.log('\nMobile [chromium iPhone 13] list scroll preservation');
  const device = devices['iPhone 13'];
  const { ctx, page } = await openPage(browser, { context: { ...device } });
  try {
    await listEl(page).evaluate((el) => (el.scrollTop = 600));
    await sleep(300);
    const before = await listEl(page).evaluate((el) => el.scrollTop);
    check('mobile list is scrolled down before live update', before > 300, `scrollTop=${before}`);
    await push({ customerNum: 20, text: 'SYNTH_MOBILE', ts: new Date().toISOString(), n: 6 });
    await sleep(700);
    const after = await listEl(page).evaluate((el) => el.scrollTop);
    check('live update keeps the mobile list scroll position', Math.abs(after - before) <= 4, `before=${before} after=${after}`);
    check('live update does not scroll the page', (await page.evaluate(() => window.scrollY)) === 0);
    check('reordered conversation is at the top of the list', (await topName(page)) === 'Synthetic Customer 20', await topName(page));
  } finally {
    await ctx.close();
  }
}

async function main() {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  const browser = await chromium.launch({ headless: true });
  try {
    await runDesktop(browser);
    await runMobile(browser);
  } catch (err) {
    failed++;
    console.log(`  [FAIL] unexpected error: ${err.message.split('\n')[0]}`);
  } finally {
    await browser.close();
    server.close();
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

main();
