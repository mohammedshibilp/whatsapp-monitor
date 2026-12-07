/**
 * Media pipeline regression checks (DB-free, pure helpers).
 * Run through the approved runner: node scripts/testing/runApprovedDb.js tests/mediaPipelineFixes.test.js
 * Covers: HTTP Range parsing (Safari/iOS audio), wrapped media unwrapping, and the live SSE media state.
 */
const assert = require('assert');
const MediaController = require('../src/controllers/mediaController');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};

const parse = MediaController.parseByteRange;
const SIZE = 1000;

console.log('mediaPipelineFixes');

check('open-ended range (bytes=0-) covers the whole file', () => {
  assert.deepStrictEqual(parse('bytes=0-', SIZE), { start: 0, end: 999 });
});

check('explicit range is inclusive and clamped to file size', () => {
  assert.deepStrictEqual(parse('bytes=100-199', SIZE), { start: 100, end: 199 });
  assert.deepStrictEqual(parse('bytes=900-5000', SIZE), { start: 900, end: 999 });
});

check('suffix range (bytes=-200) returns the last 200 bytes', () => {
  assert.deepStrictEqual(parse('bytes=-200', SIZE), { start: 800, end: 999 });
  assert.deepStrictEqual(parse('bytes=-5000', SIZE), { start: 0, end: 999 });
});

check('start beyond the file, zero suffix and inverted ranges are unsatisfiable', () => {
  assert.strictEqual(parse('bytes=1000-', SIZE), 'unsatisfiable');
  assert.strictEqual(parse('bytes=-0', SIZE), 'unsatisfiable');
  assert.strictEqual(parse('bytes=500-100', SIZE), 'unsatisfiable');
});

check('non-bytes units and multi-range headers are ignored (full response)', () => {
  assert.strictEqual(parse('items=0-1', SIZE), null);
  assert.strictEqual(parse('bytes=0-1,5-9', SIZE), null);
  assert.strictEqual(parse('bytes=-', SIZE), null);
});

const { unwrapMessageContent, liveMessagePayload } = MessageHandler;

check('disappearing voice note is not unwrapped (media is not stored)', () => {
  const wrapped = { ephemeralMessage: { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } } } };
  const content = unwrapMessageContent(wrapped);
  assert.strictEqual(content.audioMessage, undefined, 'disappearing media must not be unwrapped');

});

check('view-once v2 image is not unwrapped (media is not stored)', () => {
  const content = unwrapMessageContent({ viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } });
  assert.strictEqual(content.imageMessage, undefined, 'view-once media must not be unwrapped');
});

check('plain content passes through unchanged', () => {
  const plain = { conversation: 'hello' };
  assert.deepStrictEqual(unwrapMessageContent(plain), plain);
  assert.strictEqual(unwrapMessageContent(null), null);
});

const persistedBase = {
  message: { id: 'm1', media_id: 'med-1', message_type: 'audio', direction: 'incoming' },
};

check('live pending media carries media_state=pending and metadata', () => {
  const out = liveMessagePayload({
    ...persistedBase,
    pendingMediaDownload: { mediaId: 'med-1' },
    mediaMeta: { fileName: 'audio_x.ogg', mimeType: 'audio/ogg; codecs=opus' },
  });
  assert.strictEqual(out.media_state, 'pending');
  assert.strictEqual(out.media_file_name, 'audio_x.ogg');
  assert.strictEqual(out.media_mime_type, 'audio/ogg; codecs=opus');
});

check('media that cannot be downloaded is reported unavailable, not pending', () => {
  const out = liveMessagePayload({ ...persistedBase, pendingMediaDownload: null, mediaMeta: null });
  assert.strictEqual(out.media_state, 'unavailable');
});

check('text messages are returned unchanged (no media fields added)', () => {
  const text = { message: { id: 'm2', media_id: null, message_text: 'hi' } };
  assert.strictEqual(liveMessagePayload(text), text.message);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('[PASS] mediaPipelineFixes: all checks passed');
