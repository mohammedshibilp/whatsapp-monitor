/**
 * Phase 11A targeted browser tests: mobile single-panel chat navigation, scrolling, live updates,
 * and the desktop three-column layout. Uses synthetic data via tests/browser/mockServer.mjs.
 * Run: node tests/browser/phase11a-mobile.mjs   (from the frontend directory)
 */
import { chromium } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5055;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = 'C:/Users/shibil/AppData/Local/Temp/claude/s/122555109685/scratchpad/dist-test';
const MOBILE = [
  { w: 360, h: 800 },
  { w: 390, h: 844 },
  { w: 412, h: 915 },
];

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

async function openConversations(browser, viewport, { mobile }) {
  const ctx = await browser.newContext({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
  });
  await ctx.addInitScript(() => localStorage.setItem('wm_auth_token', 'synthetic-token'));
  const page = await ctx.newPage();
  await page.goto(`${BASE}/conversations`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
  // Measure only after the customer list has fully loaded (last synthetic customer rendered)
  await page.waitForSelector('text=Synthetic Customer 40', { state: 'attached', timeout: 15000 });
  return { ctx, page };
}

// Locators: list and chat panels are found through stable text anchors
const listEl = (page) => page.locator('text=Customer Contacts').locator('xpath=../following-sibling::div[1]');
const listPanel = (page) => page.locator('text=Customer Contacts').locator('xpath=ancestor::div[contains(@class,"translate-x")][1]');
const msgEl = (page) => page.locator('text=Secure session').locator('xpath=ancestor::div[contains(@class,"overflow-y-auto")][1]');
const chatPanel = (page) => page.locator('text=Secure session').locator('xpath=ancestor::div[contains(@class,"EFEAE2")][1]');
const backBtn = (page) => page.locator('button[aria-label="Back to conversation list"]');

async function scrollInfo(loc) {
  return loc.evaluate((el) => ({ top: el.scrollTop, client: el.clientHeight, height: el.scrollHeight }));
}
async function panelOnScreen(loc, vw) {
  return loc.evaluate((el, vw) => {
    const r = el.getBoundingClientRect();
    const vis = getComputedStyle(el).visibility === 'visible';
    return vis && r.left < vw - 1 && r.right > 1;
  }, vw);
}
// Wheel events must target the panel under test, not whatever sits at a fixed screen point
async function aimAtCenter(page, loc) {
  const bb = await loc.boundingBox();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
}

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(50);
  }
  return false;
}

async function waitForSSE(page) {
  // Probe the mock's push endpoint until the stream has a connected client
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${BASE}/__push`, { method: 'POST', body: JSON.stringify({ type: 'noop' }) }).then((r) => r.json());
    if (res.pushed >= 1) return true;
    await sleep(100);
  }
  return false;
}

async function pushNewMessage(conversationId, customerId, text, n) {
  const ts = new Date().toISOString();
  const message = {
    id: `live-${n}`,
    whatsapp_message_id: `live-wa-${n}`,
    conversation_id: conversationId,
    salesperson_id: '11111111-1111-4111-8111-111111111111',
    customer_id: customerId,
    direction: 'incoming',
    message_type: 'text',
    message_text: text,
    message_timestamp: ts,
    created_at: ts,
  };
  const customer = { id: customerId, display_name: 'Synthetic Customer', conversation_id: conversationId, last_message_at: ts, last_message_preview: text };
  const conversation = { id: conversationId, last_message_at: ts, last_message_preview: text };
  await fetch(`${BASE}/__push`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'new_message',
      salespersonId: '11111111-1111-4111-8111-111111111111',
      customerId,
      conversationId,
      messageId: message.id,
      whatsappMessageId: message.whatsapp_message_id,
      direction: 'incoming',
      isHistorical: false,
      data: { customer, conversation, message },
      customer,
      conversation,
      message,
    }),
  });
}

async function runMobile(browser, { w, h }) {
  const label = `[${w}x${h}]`;
  console.log(`\nMobile ${label}`);
  const { ctx, page } = await openConversations(browser, { width: w, height: h }, { mobile: true });
  try {
    // Initial state: customer list full width, chat hidden off-screen
    check(`${label} initial view shows the customer list`, await panelOnScreen(listPanel(page), w));
    check(`${label} chat panel is not shown initially`, !(await panelOnScreen(chatPanel(page), w)));

    // Customer list scrolls independently
    const list = await scrollInfo(listEl(page));
    check(`${label} customer list overflows its container`, list.height > list.client + 20, JSON.stringify(list));
    await aimAtCenter(page, listEl(page));
    await page.mouse.wheel(0, 400);
    await sleep(400);
    const listAfter = await scrollInfo(listEl(page));
    check(`${label} customer list scrolls with touch-style wheel`, listAfter.top > 100, JSON.stringify(listAfter));
    check(`${label} customer list scroll does not move the page`, (await page.evaluate(() => window.scrollY)) === 0);

    // Open a customer: full-width conversation with a visible back arrow.
    // Record the list offset at the moment of selection (the tap itself may scroll the item into view).
    await page.locator('button').filter({ has: page.locator('span', { hasText: /^Synthetic Customer 15$/ }) }).first().click();
    await waitFor(() => panelOnScreen(chatPanel(page), w), 2000);
    const savedListTop = (await scrollInfo(listEl(page))).top;
    check(`${label} selecting a customer opens the conversation full width`, await panelOnScreen(chatPanel(page), w));
    check(`${label} list panel leaves the screen when chat is open`, !(await panelOnScreen(listPanel(page), w)));
    check(`${label} live stream connects`, await waitForSSE(page));
    const back = await backBtn(page).boundingBox();
    check(`${label} back arrow is visible inside the viewport`, back && back.width >= 40 && back.x >= 0 && back.x + back.width <= w && back.y >= 0 && back.y + back.height <= h, JSON.stringify(back));
    const header = await page.locator('button[aria-label="Back to conversation list"]').evaluate((el) => el.parentElement.parentElement.getBoundingClientRect().toJSON());
    check(`${label} chat header is fixed at the top of the conversation`, header.top >= 0 && header.top < 80 && header.height <= 70, JSON.stringify(header));

    // Page itself must not scroll or overflow horizontally
    const pageMetrics = await page.evaluate(() => ({ sy: window.scrollY, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, sh: document.documentElement.scrollHeight, ih: window.innerHeight }));
    check(`${label} no horizontal overflow`, pageMetrics.sw <= pageMetrics.cw + 1, JSON.stringify(pageMetrics));
    check(`${label} page does not scroll vertically`, pageMetrics.sh <= pageMetrics.ih + 2 && pageMetrics.sy === 0, JSON.stringify(pageMetrics));

    // Message area is independently scrollable and opens at the latest message
    const msgs = await scrollInfo(msgEl(page));
    check(`${label} message area overflows and is scrollable`, msgs.height > msgs.client + 50, JSON.stringify(msgs));
    check(`${label} conversation opens at the latest message`, msgs.height - msgs.top - msgs.client < 8, JSON.stringify(msgs));
    await aimAtCenter(page, msgEl(page));
    await page.mouse.wheel(0, -500);
    await sleep(400);
    const msgsUp = await scrollInfo(msgEl(page));
    check(`${label} message area scrolls up to read older text`, msgsUp.top < msgs.top - 100, JSON.stringify({ before: msgs.top, after: msgsUp.top }));
    check(`${label} message scroll does not move the page`, (await page.evaluate(() => window.scrollY)) === 0);

    // New message while reading older text keeps the reading position
    const readingTop = msgsUp.top;
    await pushNewMessage('conv-15', 'cust-15', 'SYNTHETIC_WHILE_READING', 1);
    await sleep(700);
    const stayed = await scrollInfo(msgEl(page));
    check(`${label} new message does not jump the reader away`, Math.abs(stayed.top - readingTop) <= 4, JSON.stringify({ readingTop, stayed: stayed.top }));
    check(`${label} new message is shown without refresh`, (await page.locator('text=SYNTHETIC_WHILE_READING').count()) >= 1);

    // Near the bottom: new message auto-scrolls
    await msgEl(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sleep(300);
    await pushNewMessage('conv-15', 'cust-15', 'SYNTHETIC_AT_BOTTOM', 2);
    await sleep(700);
    const atBottom = await scrollInfo(msgEl(page));
    check(`${label} new message auto-scrolls when already near the bottom`, atBottom.height - atBottom.top - atBottom.client < 8, JSON.stringify(atBottom));

    // Contact details: hidden on mobile until requested
    check(`${label} contact details pane is hidden on mobile`, !(await page.locator('text=Contact Details').first().isVisible().catch(() => false)));
    await page.locator('button:has(svg.lucide-info):visible').first().click();
    await sleep(400);
    check(`${label} contact details open on demand`, await page.locator('h3:has-text("Customer Details")').isVisible());
    await page.locator('button[aria-label="Close details"]').click();
    await sleep(300);

    // Back returns to the list without losing its scroll position
    await backBtn(page).click();
    await sleep(400);
    check(`${label} back arrow returns to the customer list`, await panelOnScreen(listPanel(page), w));
    const listBack = await scrollInfo(listEl(page));
    check(`${label} customer list keeps its scroll position after back`, Math.abs(listBack.top - savedListTop) <= 4, JSON.stringify({ savedListTop, listBack: listBack.top }));
  } finally {
    await ctx.close();
  }
}

async function runDesktop(browser) {
  console.log('\nDesktop [1440x900]');
  const { ctx, page } = await openConversations(browser, { width: 1440, height: 900 }, { mobile: false });
  try {
    await waitFor(() => panelOnScreen(chatPanel(page), 1440), 3000);
    check('desktop shows the list and the conversation side by side', (await panelOnScreen(listPanel(page), 1440)) && (await panelOnScreen(chatPanel(page), 1440)));
    const lr = await listPanel(page).boundingBox();
    const cr = await chatPanel(page).boundingBox();
    check('desktop list sits to the left of the conversation', lr && cr && lr.x < cr.x, JSON.stringify({ lr, cr }));
    check('desktop shows the contact details column', await page.locator('text=Contact Details').first().isVisible());
    check('desktop back arrow is hidden', !(await backBtn(page).isVisible()));
    const ws = await page.locator('text=Customer Contacts').locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]').boundingBox();
    check('desktop workspace keeps its bounded height', ws && ws.height <= 821 && ws.height >= 500, JSON.stringify(ws));
    const sw = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    check('desktop has no horizontal overflow', sw);
  } finally {
    await ctx.close();
  }
}

async function main() {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  const browser = await chromium.launch({ channel: 'chrome', headless: true }).catch(() => chromium.launch({ channel: 'msedge', headless: true }));
  try {
    for (const vp of MOBILE) await runMobile(browser, vp);
    await runDesktop(browser);
  } catch (err) {
    failed++;
    console.log('  [FAIL] unexpected error:', err.message.split('\n')[0]);
  } finally {
    await browser.close();
    server.close();
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

main();
