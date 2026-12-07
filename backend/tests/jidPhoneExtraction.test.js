/**
 * JID -> phone extraction (DB-free, pure unit checks).
 * Run: node tests/jidPhoneExtraction.test.js
 * Guards the confirmed defect where a bare group identifier (e.g. 1203630xxxx-1600000000@g.us) was
 * reduced to digits and treated as a direct phone contact.
 */
const assert = require('assert');
const { phoneFromPnJid } = require('../src/utils/phoneUtils');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

console.log('jidPhoneExtraction');

check('accepts individual PN JIDs', () => {
  assert.strictEqual(phoneFromPnJid('917736916485@s.whatsapp.net'), '+917736916485');
  assert.strictEqual(phoneFromPnJid('917736916485:12@s.whatsapp.net'), '+917736916485');
  assert.strictEqual(phoneFromPnJid('15550001111@c.us'), '+15550001111');
});

check('rejects group JIDs, including hyphenated group identifiers', () => {
  assert.strictEqual(phoneFromPnJid('120363012345678901@g.us'), null);
  assert.strictEqual(phoneFromPnJid('917736916485-1600000000@g.us'), null);
  assert.strictEqual(phoneFromPnJid('917736916485-1600000000'), null);
});

check('never interprets raw LIDs, broadcasts or status as phones', () => {
  assert.strictEqual(phoneFromPnJid('123456789012345@lid'), null);
  assert.strictEqual(phoneFromPnJid('123456789012@broadcast'), null);
  assert.strictEqual(phoneFromPnJid('status@broadcast'), null);
});

check('rejects malformed or out-of-range digit runs', () => {
  assert.strictEqual(phoneFromPnJid('12345@s.whatsapp.net'), null);
  assert.strictEqual(phoneFromPnJid('1234567890123456@s.whatsapp.net'), null);
  assert.strictEqual(phoneFromPnJid(''), null);
  assert.strictEqual(phoneFromPnJid(null), null);
  assert.strictEqual(phoneFromPnJid(undefined), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('[PASS] jidPhoneExtraction: all checks passed');
