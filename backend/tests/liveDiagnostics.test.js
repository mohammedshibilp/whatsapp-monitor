/**
 * Live diagnostics (PERF_DIAGNOSTICS) targeted tests: gating, whitelist sanitization, and privacy.
 * Run: node tests/liveDiagnostics.test.js
 */
const assert = require('assert');

function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines;
}

// Disabled by default: nothing is emitted
delete process.env.PERF_DIAGNOSTICS;
let liveDiag = require('../src/utils/liveDiagnostics');
assert.strictEqual(liveDiag.isEnabled(), false);
assert.deepStrictEqual(captureLogs(() => liveDiag.diag('upsert_received', { cid: 'abc' })), []);

// Enabled: whitelisted fields only; forbidden content never appears
process.env.PERF_DIAGNOSTICS = 'true';
delete require.cache[require.resolve('../src/utils/liveDiagnostics')];
liveDiag = require('../src/utils/liveDiagnostics');
const SECRET_TEXT = 'hello from a private customer';
const PHONE = '+15551234567';
const JID = '15551234567@s.whatsapp.net';
const lines = captureLogs(() =>
  liveDiag.diag('msg_accepted', {
    cid: liveDiag.newCorrelationId(),
    sp: '11111111-1111-4111-8111-111111111111',
    direction: 'incoming',
    messageType: 'text',
    text: SECRET_TEXT,
    phone: PHONE,
    remoteJid: JID,
    key: 'ENCRYPTION_KEY_VALUE',
  })
);
assert.strictEqual(lines.length, 1);
const line = lines[0];
assert.ok(line.startsWith('[LiveDiag] '), 'prefix');
const payload = JSON.parse(line.slice('[LiveDiag] '.length));
assert.strictEqual(payload.event, 'msg_accepted');
assert.match(payload.cid, /^[0-9a-f]{12}$/, 'opaque correlation id');
assert.strictEqual(payload.sp, '11111111', 'salesperson id truncated');
assert.strictEqual(payload.direction, 'incoming');
for (const forbidden of ['text', 'phone', 'remoteJid', 'key']) {
  assert.ok(!(forbidden in payload), `forbidden field "${forbidden}" must be dropped`);
}
assert.ok(!line.includes(SECRET_TEXT) && !line.includes(PHONE) && !line.includes('s.whatsapp.net') && !line.includes('ENCRYPTION_KEY_VALUE'), 'no content, phone, JID or key in output');

// Values that are not enum-like tokens (e.g. free text smuggled into an allowed key) are dropped
const tokenLines = captureLogs(() => liveDiag.diag('msg_skipped', { reason: 'hello there, +15551234567', count: 3 }));
const tokenPayload = JSON.parse(tokenLines[0].slice('[LiveDiag] '.length));
assert.ok(!('reason' in tokenPayload), 'free-text reason dropped');
assert.strictEqual(tokenPayload.count, 3);

// Non-UUID salesperson values are not logged at all
const spLines = captureLogs(() => liveDiag.diag('session_snapshot', { sp: '+15551234567' }));
assert.ok(!spLines[0].includes('15551234567'), 'phone-like salesperson value never logged');

// Timestamps: marks are in-memory and age computation is safe when unset
liveDiag.mark('11111111-1111-4111-8111-111111111111', 'lastLiveEventAt');
assert.ok(liveDiag.ageMs(liveDiag.getMarks('11111111-1111-4111-8111-111111111111').lastLiveEventAt) >= 0);
assert.strictEqual(liveDiag.ageMs(undefined), undefined);

console.log('liveDiagnostics tests passed');
