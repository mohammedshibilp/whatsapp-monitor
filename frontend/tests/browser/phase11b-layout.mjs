/**
 * Phase 11B targeted browser tests: iPhone/PWA layout stabilization.
 *
 * Covers: safe-area handling (simulated by rewriting env(safe-area-inset-*) in the served CSS),
 * the mobile compact header and menu, the single-panel conversation workspace with only its panels
 * scrolling, body scroll lock, 44px touch targets, long-URL wrapping, and the desktop layout.
 *
 * Runs on Chromium and WebKit (iPhone 13 emulation). Uses synthetic data via tests/browser/mockServer.mjs.
 * Build first, then run from the frontend directory:
 *   npx vite build --outDir <dir> && DIST_DIR=<dir> node tests/browser/phase11b-layout.mjs
 */
import path from 'path';
import { chromium, webkit, devices } from 'playwright';
import { startMockServer } from './mockServer.mjs';

const PORT = 5077;
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve('dist');
const SSE_SALESPERSON = '11111111-1111-4111-8111-111111111111';

// Simulated device matrix. iPhone insets follow iPhone 13 portrait (status bar 47px, home indicator 34px).
const MOBILE_CASES = [
  { name: 'iPhone 13', device: devices['iPhone 13'], insets: { top: 47, bottom: 34, left: 0, right: 0 }, browsers: ['chromium', 'webkit'] },
  { name: 'Pixel 5 (no insets)', device: devices['Pixel 5'], insets: { top: 0, bottom: 0, left: 0, right: 0 }, browsers: ['chromium'] },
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
async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(50);
  }
  return false;
}

// Replace env(safe-area-inset-*) in the built CSS with simulated values. Selectors are escaped in Tailwind
// output, so only the declaration values are rewritten.
async function simulateSafeArea(ctx, insets) {
  await ctx.route(/\.css(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(
      /env\(safe-area-inset-(top|bottom|left|right)(,[^)]*)?\)/g,
      (_, side) => `${insets[side]}px`
    );
    await route.fulfill({ status: 200, contentType: 'text/css', body });
  });
}

async function openApp(browser, { device, insets }, route, browserName) {
  // WebKit has no mouse.wheel in mobile emulation, so it runs with the same iPhone viewport and UA, non-mobile
  const emulation = browserName === 'webkit' ? { ...device, isMobile: false, hasTouch: false } : { ...device };
  const ctx = await browser.newContext(emulation);
  // Home-screen PWA: iOS sets navigator.standalone, which hides the in-browser install banner
  await ctx.addInitScript(() => {
    Object.defineProperty(window.navigator, 'standalone', { get: () => true, configurable: true });
    localStorage.setItem('wm_auth_token', 'synthetic-token');
  });
  await simulateSafeArea(ctx, insets);
  const page = await ctx.newPage();
  await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

async function openConversations(browser, cfg, browserName) {
  const { ctx, page } = await openApp(browser, cfg, '/conversations', browserName);
  await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
  await page.waitForSelector('text=Synthetic Customer 40', { state: 'attached', timeout: 15000 });
  return { ctx, page };
}

const listEl = (page) => page.locator('text=Customer Contacts').locator('xpath=../following-sibling::div[1]');
const listPanel = (page) => page.locator('text=Customer Contacts').locator('xpath=ancestor::div[contains(@class,"translate-x")][1]');
const msgEl = (page) => page.locator('text=Secure session').locator('xpath=ancestor::div[contains(@class,"overflow-y-auto")][1]');
const chatPanel = (page) => page.locator('text=Secure session').locator('xpath=ancestor::div[contains(@class,"EFEAE2")][1]');
const chatHeader = (page) => page.locator('button[aria-label="Back to conversation list"]').locator('xpath=ancestor::div[contains(@class,"h-16")][1]');
const backBtn = (page) => page.locator('button[aria-label="Back to conversation list"]');
const menuBtn = (page) => page.locator('button[aria-label="Open navigation menu"]:visible');

async function scrollInfo(loc) {
  return loc.evaluate((el) => ({ top: el.scrollTop, client: el.clientHeight, height: el.scrollHeight }));
}
async function panelOnScreen(loc, vw) {
  return loc.evaluate((el, vw) => {
    const r = el.getBoundingClientRect();
    return getComputedStyle(el).visibility === 'visible' && r.left < vw - 1 && r.right > 1;
  }, vw);
}
async function aimAtCenter(page, loc) {
  const bb = await loc.boundingBox();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
}
// True when the element at the button's centre is the button itself (nothing overlays it)
async function isHittable(page, aria) {
  const bb = await page.locator(`button[aria-label="${aria}"]:visible`).boundingBox();
  if (!bb) return false;
  return page.evaluate(
    ([x, y, label]) => {
      const el = document.elementFromPoint(x, y);
      return !!el && !!el.closest(`button[aria-label="${label}"]`);
    },
    [bb.x + bb.width / 2, bb.y + bb.height / 2, aria]
  );
}
const inViewport = (b, vw, vh) => b && b.x >= -1 && b.y >= -1 && b.x + b.width <= vw + 1 && b.y + b.height <= vh + 1;

async function waitForSSE(page) {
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
    salesperson_id: SSE_SALESPERSON,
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
      salespersonId: SSE_SALESPERSON,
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

// ---------------------------------------------------------------------------
async function runMobile(browser, browserName, cfg) {
  const { name, insets } = cfg;
  const label = `[${browserName} ${name}]`;
  const { device } = cfg;
  const vw = device.viewport.width;
  const vh = device.viewport.height;
  console.log(`\nMobile ${label} ${vw}x${vh} insets(top ${insets.top}, bottom ${insets.bottom})`);

  // 1. Conversations workspace: fills the viewport, page never scrolls
  const { ctx, page } = await openConversations(browser, cfg, browserName);
  try {
    const html = await page.evaluate(() => ({
      lock: document.documentElement.classList.contains('app-workspace-lock'),
      sh: document.documentElement.scrollHeight,
      ih: window.innerHeight,
      rootH: document.querySelector('.app-workspace')?.getBoundingClientRect().height,
    }));
    check(`${label} body scroll lock is active on the workspace`, html.lock);
    check(`${label} workspace height matches the visible viewport`, Math.abs(html.rootH - html.ih) <= 2, JSON.stringify(html));
    await page.evaluate(() => window.scrollTo(0, 300));
    check(`${label} window cannot be scrolled while workspace is open`, (await page.evaluate(() => window.scrollY)) === 0);
    check(`${label} no page-level vertical overflow`, html.sh <= html.ih + 2, JSON.stringify(html));

    // 2. Compact header: no global header, hamburger + rep selector, no sync banner
    check(`${label} global dashboard header is hidden on mobile conversations`, !(await page.locator('header').isVisible()));
    const menuBox = await menuBtn(page).boundingBox();
    check(`${label} menu button is at least 44x44`, menuBox && menuBox.width >= 44 && menuBox.height >= 44, JSON.stringify(menuBox));
    check(`${label} menu button sits below the status bar inset`, menuBox && menuBox.y >= insets.top, JSON.stringify(menuBox));
    check(`${label} menu button is inside the viewport`, inViewport(menuBox, vw, vh));
    check(`${label} menu button is not covered by other content`, await isHittable(page, 'Open navigation menu'));
    check(`${label} rep selector is visible in the compact header`, await page.locator('select').first().isVisible());
    check(`${label} green sync banner is removed on mobile`, !(await page.locator('text=72h Sync:').isVisible()) && !(await page.locator('text=Live Monitoring Active').isVisible()));

    // Menu opens and closes the sidebar overlay with working touch targets
    const sidebarX = async () => (await page.locator('aside').boundingBox()).x;
    check(`${label} sidebar is off-screen before opening`, (await sidebarX()) < -100);
    await menuBtn(page).click();
    await sleep(450);
    check(`${label} menu opens the sidebar overlay`, (await sidebarX()) >= -1);
    const closeBox = await page.locator('button[aria-label="Close sidebar navigation"]').boundingBox();
    check(`${label} sidebar close button is at least 44x44`, closeBox && closeBox.width >= 44 && closeBox.height >= 44);
    await page.locator('button[aria-label="Close sidebar navigation"]').click();
    await sleep(450);
    check(`${label} sidebar closes again`, (await sidebarX()) < -100);

    // 3. Customer list scrolls independently, page does not move
    await aimAtCenter(page, listEl(page));
    const listBefore = await scrollInfo(listEl(page));
    check(`${label} customer list overflows its container`, listBefore.height > listBefore.client + 20, JSON.stringify(listBefore));
    await page.mouse.wheel(0, 400);
    await sleep(400);
    const listAfter = await scrollInfo(listEl(page));
    check(`${label} customer list scrolls`, listAfter.top > 100, JSON.stringify(listAfter));
    check(`${label} list scroll leaves the page at top`, (await page.evaluate(() => window.scrollY)) === 0);

    // 4. Open a conversation: single panel, header with back arrow + customer name, header fixed
    await page.locator('button').filter({ has: page.locator('span', { hasText: /^Synthetic Customer 15$/ }) }).first().click();
    await waitFor(() => panelOnScreen(chatPanel(page), vw), 2000);
    const savedListTop = (await scrollInfo(listEl(page))).top;
    check(`${label} selecting a customer opens the chat full width`, await panelOnScreen(chatPanel(page), vw));
    check(`${label} list leaves the screen while chat is open`, !(await panelOnScreen(listPanel(page), vw)));
    check(`${label} rep selector and menu are hidden while chat is open`, !(await page.locator('select').first().isVisible()) && !(await menuBtn(page).isVisible()));
    check(`${label} live stream connects`, await waitForSSE(page));

    const back = await backBtn(page).boundingBox();
    // CSS sets min-w/min-h 44px. WebKit reports 43.99999px from layout-unit rounding, so allow 0.5px.
    check(`${label} back arrow is at least 44x44 and inside the viewport`, back && back.width >= 43.5 && back.height >= 43.5 && inViewport(back, vw, vh), JSON.stringify(back));
    check(`${label} back arrow is clickable`, await isHittable(page, 'Back to conversation list'));
    const hdr = await chatHeader(page).boundingBox();
    check(`${label} chat header sits below the status bar inset`, hdr && hdr.y >= insets.top - 1 && hdr.y < insets.top + 4, JSON.stringify(hdr));
    const name = await chatHeader(page).locator('text=/Synthetic Customer 15/').first().isVisible();
    check(`${label} chat header shows the customer name`, name);

    // Message area scrolls; header and page stay put
    const msgs = await scrollInfo(msgEl(page));
    check(`${label} message area overflows and is scrollable`, msgs.height > msgs.client + 50, JSON.stringify(msgs));
    check(`${label} conversation opens at the latest message`, msgs.height - msgs.top - msgs.client < 8, JSON.stringify(msgs));
    const hdrTopBefore = hdr.y;
    await aimAtCenter(page, msgEl(page));
    await page.mouse.wheel(0, -500);
    await sleep(400);
    const msgsUp = await scrollInfo(msgEl(page));
    check(`${label} message area scrolls up to older text`, msgsUp.top < msgs.top - 100, JSON.stringify({ before: msgs.top, after: msgsUp.top }));
    check(`${label} chat header does not move while messages scroll`, Math.abs((await chatHeader(page).boundingBox()).y - hdrTopBefore) < 1);
    check(`${label} message scroll does not move the page`, (await page.evaluate(() => window.scrollY)) === 0);

    // New message while reading older text keeps the reader's position
    await pushNewMessage('conv-15', 'cust-15', 'SYNTHETIC_WHILE_READING', 1);
    await sleep(700);
    const stayed = await scrollInfo(msgEl(page));
    check(`${label} new message does not jump a reader away from older text`, Math.abs(stayed.top - msgsUp.top) <= 4, JSON.stringify({ was: msgsUp.top, now: stayed.top }));

    // Near the bottom: new messages auto-scroll
    await msgEl(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sleep(300);
    await pushNewMessage('conv-15', 'cust-15', 'SYNTHETIC_AT_BOTTOM', 2);
    await sleep(700);
    const atBottom = await scrollInfo(msgEl(page));
    check(`${label} new message auto-scrolls when near the bottom`, atBottom.height - atBottom.top - atBottom.client < 8, JSON.stringify(atBottom));

    // Long unbroken URL and long text must wrap, not overflow horizontally
    const longUrl = 'https://example.com/synthetic/' + 'segment'.repeat(60);
    await pushNewMessage('conv-15', 'cust-15', longUrl, 3);
    await sleep(700);
    const overflow = await page.evaluate(() => ({
      docSw: document.documentElement.scrollWidth,
      docCw: document.documentElement.clientWidth,
    }));
    check(`${label} long URL does not cause horizontal page overflow`, overflow.docSw <= overflow.docCw + 1, JSON.stringify(overflow));
    const msgAreaOverflow = await msgEl(page).evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    check(`${label} long URL does not overflow the message area horizontally`, msgAreaOverflow);

    // Contact details stay hidden on mobile until requested
    check(`${label} contact details column hidden on mobile`, !(await page.locator('h3:has-text("Customer Details")').isVisible().catch(() => false)));

    // Back returns to the list and keeps its scroll position
    await backBtn(page).click();
    await sleep(400);
    check(`${label} back arrow returns to the customer list`, await panelOnScreen(listPanel(page), vw));
    check(`${label} menu is visible again in the list view`, await menuBtn(page).isVisible());
    const listBack = await scrollInfo(listEl(page));
    check(`${label} customer list keeps its scroll position after back`, Math.abs(listBack.top - savedListTop) <= 4, JSON.stringify({ savedListTop, now: listBack.top }));
  } finally {
    await ctx.close();
  }
}

// Non-workspace pages keep normal page scrolling; the header safe-area is applied once, at the header
async function runMobileOtherPage(browser, browserName, cfg) {
  const { name, insets, device } = cfg;
  const label = `[${browserName} ${name} /salespersons]`;
  const { ctx, page } = await openApp(browser, cfg, '/salespersons', browserName);
  try {
    await page.waitForSelector('header', { timeout: 15000 });
    await sleep(500);
    const header = await page.locator('header').boundingBox();
    check(`${label} header starts below the status bar inset`, header && header.y === 0 && (await page.locator('header').evaluate((el) => parseFloat(getComputedStyle(el).paddingTop))) === insets.top, JSON.stringify(header));
    check(`${label} header height includes the inset plus 64px`, header && Math.abs(header.height - (64 + insets.top)) <= 1, JSON.stringify(header));
    check(`${label} menu is clickable below the status bar`, await isHittable(page, 'Open navigation menu'));
    check(`${label} page does not lock scroll outside conversations`, !(await page.evaluate(() => document.documentElement.classList.contains('app-workspace-lock'))));
  } finally {
    await ctx.close();
  }
}

async function runDesktop(browser) {
  console.log('\nDesktop [chromium 1440x900]');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => localStorage.setItem('wm_auth_token', 'synthetic-token'));
  const page = await ctx.newPage();
  try {
    await page.goto(`${BASE}/conversations`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Customer Contacts', { timeout: 15000 });
    await page.waitForSelector('text=Synthetic Customer 40', { state: 'attached', timeout: 15000 });
    await sleep(300);
    check('desktop header is visible with 64px height', (await page.locator('header').boundingBox())?.height === 64);
    check('desktop menu button is hidden', !(await menuBtn(page).isVisible()));
    check('desktop list and conversation are side by side', (await listPanel(page).boundingBox()).x < (await chatPanel(page).boundingBox()).x);
    check('desktop status/sync bar is visible', await page.locator('text=72h Sync:').isVisible());
    check('desktop page is not scroll-locked', (await page.evaluate(() => getComputedStyle(document.documentElement).overflow)) !== 'hidden');
    check('desktop back arrow is hidden', !(await backBtn(page).isVisible()));
  } finally {
    await ctx.close();
  }
}

async function runBrowser(launcher, browserName) {
  const browser = await launcher.launch({ headless: true });
  try {
    for (const cfg of MOBILE_CASES) {
      if (!cfg.browsers.includes(browserName)) continue;
      await runMobile(browser, browserName, cfg);
      await runMobileOtherPage(browser, browserName, cfg);
    }
    if (browserName === 'chromium') await runDesktop(browser);
  } finally {
    await browser.close();
  }
}

async function main() {
  const server = await startMockServer({ port: PORT, distDir: DIST });
  try {
    for (const [name, launcher] of [['chromium', chromium], ['webkit', webkit]]) {
      console.log(`\n=== ${name} ===`);
      try {
        await runBrowser(launcher, name);
      } catch (err) {
        failed++;
        console.log(`  [FAIL] ${name} could not run: ${err.message.split('\n')[0]}`);
      }
    }
  } finally {
    server.close();
    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  }
}

main();
