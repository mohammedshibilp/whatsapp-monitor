/**
 * Phase 15A browser test: media ticket requests in the conversation view.
 *  - pending media never requests a ticket
 *  - unavailable media never requests a ticket
 *  - a media 404 does not repeat requests during the cooldown (conversation remount)
 *  - available media loads normally
 *  - live text updates are unaffected
 * Synthetic data only. Media and conversation endpoints are answered by Playwright routes.
 * Build the bundle against the mock API, never against production:
 *   VITE_API_BASE_URL=http://127.0.0.1:5091/api npx vite build --outDir <scratch dir>
 * Run: DIST_DIR=<scratch dir> node tests/browser/phase15-media-tickets.mjs   (from the frontend directory)
 */
import path from 'path';
import { chromium } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5091;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve('dist');
const REP = '11111111-1111-4111-8111-111111111111';
const CONV = 'conv-1';
const OTHER_CONV = 'conv-2';

// 1x1 PNG, served as the "available" media file
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let passed = 0;
let failed = 0;
function check(label, ok, details = '') {
  if (ok) { console.log(`  [PASS] ${label}`); passed++; } else { console.log(`  [FAIL] ${label} ${details}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MEDIA = {
  pending: 'media-pending',
  unavailable: 'media-unavailable',
  missing: 'media-missing', // ticket issues, but the file returns 404
  ok: 'media-ok',
};

const ts = (min) => new Date(Date.UTC(2026, 0, 1, 9, min)).toISOString();
const base = (id, text, minute, type = 'text') => ({
  id,
  whatsapp_message_id: `wa-${id}`,
  conversation_id: CONV,
  salesperson_id: REP,
  customer_id: 'cust-1',
  direction: 'incoming',
  message_type: type,
  message_text: text,
  message_timestamp: ts(minute),
  created_at: ts(minute),
});
const imageMsg = (key, mediaId, state, minute, extra = {}) => ({
  ...base(`m-${key}`, `caption ${key}`, minute, 'image'),
  media_id: mediaId,
  media_state: state,
  media_mime_type: 'image/png',
  media_file_name: `${key}.png`,
  ...extra,
});
const conversationMessages = () => [
  base('m-text', 'Synthetic text before media', 1),
  imageMsg('pending', MEDIA.pending, 'pending', 2, { media_file_path: 'pending_media-pending' }),
  imageMsg('unavailable', MEDIA.unavailable, 'unavailable', 3),
  imageMsg('missing', MEDIA.missing, 'available', 4),
  imageMsg('ok', MEDIA.ok, 'available', 5),
];

// Counters of real network requests, keyed by media id.
const ticketRequests = {};
const fileRequests = {};
const bump = (map, key) => { map[key] = (map[key] || 0) + 1; };
const count = (map, key) => map[key] || 0;

const rowFor = (page, n) => page.locator('button').filter({ has: page.locator('span', { hasText: new RegExp(`^Synthetic Customer ${n}$`) }) });

async function openCustomer(page, n) {
  await rowFor(page, n).first().click();
}

(async () => {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => localStorage.setItem('wm_auth_token', 'synthetic-token'));
    const page = await ctx.newPage();

    // Conversation 1 carries the media fixtures. Other conversations use the mock's text messages.
    await page.route(/\/conversations\/conv-1\/messages/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ success: true, data: conversationMessages(), pagination: { page: 1, limit: 20, total: 5, totalPages: 1 } }),
      })
    );

    // Ticket requests: count every real POST. Pending and unavailable must never reach this handler.
    await page.route(/\/media\/[^/?]+\/ticket(\?|$)/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').slice(-2)[0];
      bump(ticketRequests, id);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ success: true, mediaId: id, ticket: `ticket-${id}` }),
      });
    });

    // File requests: the "missing" file returns 404, the "ok" file returns a PNG.
    await page.route(/\/media\/[^/?]+(\?|$)/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      bump(fileRequests, id);
      if (id === MEDIA.ok) {
        return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: PNG });
      }
      return route.fulfill({ status: 404, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{"success":false}' });
    });

    await page.goto(`${BASE}/conversations`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
    await page.waitForSelector('text=Synthetic Customer 2', { state: 'attached', timeout: 15000 });

    await openCustomer(page, 1);
    await page.waitForSelector('text=Synthetic text before media', { timeout: 10000 });
    await page.waitForSelector('text=Pending media download...', { timeout: 10000 });
    await page.waitForSelector('text=Image unavailable', { timeout: 10000 });
    await page.waitForFunction(() => {
      const img = document.querySelector('img[alt="WhatsApp Image Attachment"][src*="media-ok"]');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 10000 });
    await sleep(400);

    // Pending and unavailable media: no ticket requests at all
    check('pending media does not request a ticket', count(ticketRequests, MEDIA.pending) === 0, `(${count(ticketRequests, MEDIA.pending)} requests)`);
    check('unavailable media does not request a ticket', count(ticketRequests, MEDIA.unavailable) === 0, `(${count(ticketRequests, MEDIA.unavailable)} requests)`);
    check('pending media does not request the file', count(fileRequests, MEDIA.pending) === 0);
    check('unavailable media does not request the file', count(fileRequests, MEDIA.unavailable) === 0);

    // Available media loads normally: one ticket, one file, image rendered
    check('available media requests exactly one ticket', count(ticketRequests, MEDIA.ok) === 1, `(${count(ticketRequests, MEDIA.ok)})`);
    const okLoaded = await page.evaluate(() => {
      const img = document.querySelector('img[alt="WhatsApp Image Attachment"][src*="media-ok"]');
      return Boolean(img && img.naturalWidth > 0);
    });
    check('available media renders the image', okLoaded);

    // Media 404: one ticket and one failed file request, then the bubble shows the unavailable state
    check('404 media requests a ticket once on first render', count(ticketRequests, MEDIA.missing) === 1, `(${count(ticketRequests, MEDIA.missing)})`);
    check('404 media file was requested once', count(fileRequests, MEDIA.missing) === 1, `(${count(fileRequests, MEDIA.missing)})`);

    // Cooldown: leave the conversation and come back so every bubble remounts
    const ticketsBefore = { ...ticketRequests };
    const filesBefore = { ...fileRequests };
    await openCustomer(page, 2);
    await page.waitForSelector('text=Synthetic message 1 for Synthetic Customer 2', { timeout: 10000 });
    await openCustomer(page, 1);
    await page.waitForSelector('text=Synthetic text before media', { timeout: 10000 });
    // The 404 bubble's own caption proves it remounted, not just the unavailable fixture.
    await page.waitForSelector('text=caption missing', { timeout: 10000 });
    await page.waitForSelector('text=Image unavailable', { timeout: 10000 });
    await sleep(1200);
    check('404 media does not repeat the ticket request during cooldown', count(ticketRequests, MEDIA.missing) === count(ticketsBefore, MEDIA.missing), `(${count(ticketRequests, MEDIA.missing)} vs ${count(ticketsBefore, MEDIA.missing)})`);
    check('404 media does not repeat the file request during cooldown', count(fileRequests, MEDIA.missing) === count(filesBefore, MEDIA.missing), `(${count(fileRequests, MEDIA.missing)} vs ${count(filesBefore, MEDIA.missing)})`);
    check('pending and unavailable stay at zero tickets after remount', count(ticketRequests, MEDIA.pending) === 0 && count(ticketRequests, MEDIA.unavailable) === 0);

    // Live text update: appears in the open conversation without touching media requests
    const liveMsg = base('m-live', 'Live text update after media', 6);
    await fetch(`${BASE}/__push`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'new_message', salespersonId: REP, customerId: 'cust-1', conversationId: CONV, isHistorical: false,
        data: { customer: { id: 'cust-1', salesperson_id: REP, conversation_id: CONV, display_name: 'Synthetic Customer 1' }, conversation: { id: CONV, customer_id: 'cust-1' }, message: liveMsg },
        message: liveMsg,
      }),
    });
    const liveVisible = await page.waitForSelector('text=Live text update after media', { timeout: 5000 }).then(() => true).catch(() => false);
    check('live text update renders without a refresh', liveVisible);
    check('live text update does not trigger media ticket requests', count(ticketRequests, MEDIA.pending) === 0 && count(ticketRequests, MEDIA.unavailable) === 0);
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
