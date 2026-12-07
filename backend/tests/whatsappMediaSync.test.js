/**
 * Offline tests: initial customer selection (3 customers, hundreds of messages each), live gate release, saved-name
 * hints, sticker/audio/image media with a mocked R2 client, media ticket redirect headers, failed-media requeue.
 * No database and no network. Stubs replace DB models and the R2 client.
 * Run: node tests/whatsappMediaSync.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.WA_INITIAL_CUSTOMER_LIMIT = '3';
process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-test-ticket-secret-0123456789abcdef';

const express = require('express');
const realFetch = globalThis.fetch;
const db = require('../src/config/db');
const config = require('../src/config/env');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
const CustomerModel = require('../src/models/customerModel');
const MediaModel = require('../src/models/mediaModel');
const MediaDownloadJobModel = require('../src/models/mediaDownloadJobModel');
const AdminUserModel = require('../src/models/adminUserModel');
const MediaService = require('../src/services/media/mediaService');
const { setMediaStorageProviderForTests } = require('../src/services/media/mediaStorageProvider');
const { createMediaTicket } = require('../src/middleware/authMiddleware');
const mediaRoutes = require('../src/routes/mediaRoutes');

// Offline guard: any real database query fails the run instead of connecting
db.query = async (sql) => {
  throw new Error(`database access attempted in offline test: ${String(sql).slice(0, 60)}`);
};

// Media is stored in R2 in production: select the R2 provider (the client itself is the fake below)
config.mediaStorage.provider = 'r2';
config.mediaStorage.r2 = { accountId: 'offline', accessKeyId: 'offline', secretAccessKey: 'offline', bucket: 'offline', signedUrlTtlSeconds: 300 };

const SP = 'sp-offline-1';
const NOW = Date.now();
const HOUR = 60 * 60 * 1000;

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

// --- In-memory whatsapp_sessions selection store ------------------------------------------------
let selectionStore = null;
WhatsAppSessionModel.getInitialCustomerSelection = async () => selectionStore;
WhatsAppSessionModel.claimInitialCustomerSelection = async (sp, candidate) => {
  if (!selectionStore) selectionStore = candidate;
  return selectionStore;
};
WhatsAppSessionModel.replaceInitialCustomerSelection = async (sp, expected, next) => {
  if (JSON.stringify(selectionStore) !== JSON.stringify(expected)) return null;
  selectionStore = next;
  return next;
};
WhatsAppSessionModel.setInitialCustomerSelection = async (sp, value) => {
  selectionStore = value;
};
CustomerModel.hasIndividualCustomers = async () => false;

function message(jid, ageMs, idx) {
  return { rawMsg: { key: { remoteJid: jid, id: `${jid}-${idx}` } }, ts: Math.floor((NOW - ageMs) / 1000) };
}
function sessionState() {
  return { lidToPn: new Map(), pnToLid: new Map() };
}

// --- Mocked R2 client ---------------------------------------------------------------------------
const uploads = [];
const failingKeys = new Set();
const fakeStorage = {
  async putObject(key, buffer, contentType) {
    if (failingKeys.has(key)) throw new Error('simulated R2 outage');
    uploads.push({ key, size: buffer.length, contentType });
  },
  async signedGetUrl(key, { contentType, fileName }) {
    return `https://r2.signed.example.test/${key}?ct=${encodeURIComponent(contentType)}&name=${encodeURIComponent(fileName)}`;
  },
  async deleteObject() {},
};
setMediaStorageProviderForTests(fakeStorage);

const records = new Map();
MediaModel.findById = async (id) => records.get(id) || null;
MediaModel.findByChecksum = async () => null;
MediaModel.updateDownloadedFile = async (id, fields) => {
  const row = { id, ...fields, revoked_at: null, storage_provider: fields.storageProvider || 'r2', storage_key: fields.storageKey };
  records.set(id, row);
  return row;
};

const MEDIA_ID = '3f2c1a7e-1b2d-4c3e-8f9a-0b1c2d3e4f50';

async function main() {
  console.log('--- WhatsApp media and history sync offline tests ---');

  // 1. Initial selection: three customers with hundreds of messages each; 4th and 5th excluded from history only
  await check('initial import keeps every message of the first three individual customers (no per-chat cap)', async () => {
    selectionStore = null;
    const entries = [];
    const names = ['A', 'B', 'C', 'D', 'E'];
    names.forEach((n, i) => {
      const jid = `91900000000${i}@s.whatsapp.net`;
      for (let m = 0; m < 400; m++) entries.push(message(jid, (i * 3600 + m * 60) * 1000, m)); // all within 72h
    });
    entries.push(message('120363000000000001@g.us', 60 * 1000, 0)); // group: never a candidate
    const kept = await MessageHandler._applyInitialCustomerLimit(SP, entries, sessionState());
    const keptJids = new Set(kept.map((e) => e.rawMsg.key.remoteJid));
    assert.deepStrictEqual([...keptJids].sort(), ['919000000000@s.whatsapp.net', '919000000001@s.whatsapp.net', '919000000002@s.whatsapp.net']);
    assert.strictEqual(kept.length, 3 * 400, 'every message of the three customers must be kept');
    assert.strictEqual(selectionStore.selectedJids.length, 3);
  });

  await check('selection grows across chunks until the limit and never beyond it', async () => {
    selectionStore = null;
    const chunk1 = [message('919100000001@s.whatsapp.net', HOUR, 1), message('919100000002@s.whatsapp.net', 2 * HOUR, 2)];
    const chunk2 = [message('919100000003@s.whatsapp.net', 3 * HOUR, 3), message('919100000004@s.whatsapp.net', 4 * HOUR, 4)];
    await MessageHandler._applyInitialCustomerLimit(SP, chunk1, sessionState());
    const kept2 = await MessageHandler._applyInitialCustomerLimit(SP, chunk2, sessionState());
    assert.deepStrictEqual(kept2.map((e) => e.rawMsg.key.remoteJid), ['919100000003@s.whatsapp.net']);
    assert.strictEqual(selectionStore.selectedJids.length, 3);
  });

  // 2. Completed selection: later history and live customers are never limited
  await check('after the initial run completes, new individuals are never limited and the gate is open', async () => {
    selectionStore = { status: 'completed', limit: 3, selectedJids: ['x@s.whatsapp.net'], decidedAt: new Date().toISOString() };
    const entries = [message('919200000001@s.whatsapp.net', HOUR, 1), message('919200000002@s.whatsapp.net', HOUR, 2)];
    const kept = await MessageHandler._applyInitialCustomerLimit(SP, entries, sessionState());
    assert.strictEqual(kept.length, 2);
    assert.strictEqual(await MessageHandler._initialImportPending(SP), false);
  });

  // 3. Partial history never keeps the contact gate closed forever
  await check('a pending import blocks contact row creation only inside the lock window', async () => {
    selectionStore = { status: 'pending', limit: 3, selectedJids: [], decidedAt: new Date().toISOString() };
    assert.strictEqual(await MessageHandler._initialImportPending(SP), true);
  });

  await check('a pending import that never completed releases the contact gate after the lock window', async () => {
    selectionStore = { status: 'pending', limit: 3, selectedJids: [], decidedAt: new Date(NOW - 11 * 60 * 1000).toISOString() };
    assert.strictEqual(await MessageHandler._initialImportPending(SP), false);
    assert.strictEqual(MessageHandler.initialImportLockExpired(selectionStore), true);
  });

  // 4. Saved contact names are kept for live messages, and never invented
  await check('saved contact names from live events are cached for later messages', async () => {
    const stored = MessageHandler.rememberContactHints(SP, [
      { id: '919876543210@s.whatsapp.net', notify: 'Ravi Kumar' },
      { id: '2222222222222@lid', lid: '2222222222222@lid', name: 'Priya Nair' },
    ]);
    assert.strictEqual(stored, 2);
    assert.strictEqual(MessageHandler.sessionContactHint(SP, '919876543210@s.whatsapp.net').displayName, 'Ravi Kumar');
    assert.strictEqual(MessageHandler.sessionContactHint(SP, '2222222222222@lid').displayName, 'Priya Nair');
  });

  await check('phone-number-only contacts never produce a name (no invented names)', async () => {
    MessageHandler.rememberContactHints(SP, [
      { id: '919800000000@s.whatsapp.net' },
      { id: '919800000001@s.whatsapp.net', name: '919800000001' },
      { id: 'status@broadcast', name: 'Status' },
    ]);
    assert.strictEqual(MessageHandler.sessionContactHint(SP, '919800000000@s.whatsapp.net'), null);
    assert.strictEqual(MessageHandler.sessionContactHint(SP, '919800000001@s.whatsapp.net'), null);
    assert.strictEqual(MessageHandler.sessionContactHint(SP, 'status@broadcast'), null);
  });

  // 5. Sticker descriptor (previously never registered)
  await check('sticker messages register a webp media descriptor that can be downloaded', async () => {
    const d = MessageHandler.buildMediaDescriptor(
      { message: { stickerMessage: { mimetype: 'image/webp', fileLength: '4321', mediaKey: Buffer.from('k'), url: 'https://mmg.example.test/x', directPath: '/v/x' } } },
      'STICKER1'
    );
    assert.ok(d, 'sticker produced no media descriptor');
    assert.strictEqual(d.mimeType, 'image/webp');
    assert.strictEqual(d.filePath, 'pending_STICKER1.webp');
    assert.strictEqual(d.canDownloadRealMedia, true);
  });

  // 6. Mocked R2: image, voice note and sticker uploads; retries overwrite the same key
  await check('image, voice note and sticker are uploaded to a deterministic private R2 key', async () => {
    uploads.length = 0;
    const cases = [
      ['img-1', Buffer.from('jpegbytes'), 'photo.jpg', 'image/jpeg'],
      ['aud-1', Buffer.from('opusbytes'), 'audio_aud-1.ogg', 'audio/ogg; codecs=opus'],
      ['stk-1', Buffer.from('webpbytes'), 'sticker_stk-1.webp', 'image/webp'],
    ];
    for (const [id, buf, name, mime] of cases) {
      records.set(id, { id, file_path: `pending_${id}`, mime_type: mime, revoked_at: null });
      const saved = await MediaService.saveBufferForExistingRecord(id, buf, name, mime);
      assert.strictEqual(saved.storage_provider, 'r2');
      assert.strictEqual(saved.storage_key, `media/${id}`);
    }
    assert.deepStrictEqual(uploads.map((u) => u.key), ['media/img-1', 'media/aud-1', 'media/stk-1']);
    assert.strictEqual(uploads[1].contentType, 'audio/ogg; codecs=opus');
    assert.strictEqual(uploads[2].contentType, 'image/webp');
  });

  await check('a retried upload reuses the same object key (no duplicate object)', async () => {
    uploads.length = 0;
    records.set('retry-1', { id: 'retry-1', file_path: 'pending_retry-1', mime_type: 'image/jpeg', revoked_at: null });
    await MediaService.saveBufferForExistingRecord('retry-1', Buffer.from('a'), 'a.jpg', 'image/jpeg');
    await MediaService.saveBufferForExistingRecord('retry-1', Buffer.from('a'), 'a.jpg', 'image/jpeg');
    assert.deepStrictEqual(uploads.map((u) => u.key), ['media/retry-1', 'media/retry-1']);
  });

  await check('an R2 outage leaves the attachment pending for a later retry (nothing written locally)', async () => {
    records.set('down-1', { id: 'down-1', file_path: 'pending_down-1', mime_type: 'image/jpeg', revoked_at: null });
    failingKeys.add('media/down-1');
    try {
      await assert.rejects(
        () => MediaService.saveBufferForExistingRecord('down-1', Buffer.from('a'), 'a.jpg', 'image/jpeg'),
        (err) => err.code === 'OBJECT_UPLOAD_FAILED'
      );
      assert.strictEqual(records.get('down-1').file_path, 'pending_down-1');
    } finally {
      failingKeys.delete('media/down-1');
    }
  });

  // 7. Media ticket authorization and cross-origin embedding (R2 redirect)
  const app = express();
  app.use('/api/media', mediaRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/media/${MEDIA_ID}`;

  await check('media responses allow cross-origin embedding (CORP) while still requiring authorization', async () => {
    const res = await realFetch(base);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  });

  await check('a valid media ticket is redirected to a short-lived R2 signed URL with the CORP header', async () => {
    AdminUserModel.findById = async () => ({ id: 1, role: 'admin', is_active: true, session_version: 1 });
    MediaService.getMediaForStreaming = async () => ({
      record: { id: MEDIA_ID, mime_type: 'audio/ogg; codecs=opus', file_name: 'voice.ogg' },
      provider: 'r2',
      storageKey: `media/${MEDIA_ID}`,
    });
    MediaService.signedUrlFor = async (media) => fakeStorage.signedGetUrl(media.storageKey, { contentType: media.record.mime_type, fileName: media.record.file_name });
    const ticket = createMediaTicket(MEDIA_ID, { id: 1, session_version: 1 });
    const res = await realFetch(`${base}?ticket=${encodeURIComponent(ticket)}`, { redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    const location = res.headers.get('location');
    assert.ok(location.startsWith('https://r2.signed.example.test/'), 'redirect must point at the signed R2 URL');
    assert.ok(location.includes(encodeURIComponent('audio/ogg; codecs=opus')));
    assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
  });

  server.closeAllConnections();
  server.close();

  // 8. Failed download jobs are re-queued safely, keeping encrypted metadata
  await check('failed non-expired download jobs for an account are re-queued without touching uploaded media', async () => {
    const captured = [];
    const guard = db.query;
    db.query = async (sql, params) => {
      captured.push({ sql, params });
      return { rows: [{ media_id: 'm1' }, { media_id: 'm2' }] };
    };
    try {
      const count = await MediaDownloadJobModel.requeueFailedForSalesperson(SP, { limit: 50 });
      assert.strictEqual(count, 2);
      const sql = captured[0].sql;
      assert.ok(sql.includes("status = 'failed'"), 'must select only failed jobs');
      assert.ok(sql.includes('encrypted_download_meta IS NOT NULL'), 'must keep jobs that can still be decrypted');
      assert.ok(sql.includes('expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP'), 'must skip expired jobs');
      assert.ok(!/\bDELETE\b/i.test(sql) && !/\bmedia_attachments\b/i.test(sql), 'must not delete or change uploaded media rows');
      assert.deepStrictEqual(captured[0].params, [SP, 50, 3]);
    } finally {
      db.query = guard;
    }
  });

  console.log(`\n  WhatsApp media/sync offline results: ${passed} passed, ${failed} failed`);
  // Natural exit: a forced process.exit trips a libuv handle assertion on Windows while sockets are closing
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
