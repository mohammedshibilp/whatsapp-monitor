/**
 * Offline tests: AAC/M4A voice-note variants (bounded transcoding), variant redirects, byte-range parsing, the
 * recovery cap for failed media jobs, and saved-name updates for customers that already exist.
 * No database, no network, no real ffmpeg (a fake runner stands in; one case uses a missing binary to test ENOENT).
 * Run: node tests/audioTranscodeAndMedia.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');

process.env.WA_INITIAL_CUSTOMER_LIMIT = '3';
process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-test-ticket-secret-0123456789abcdef';

const express = require('express');
const realFetch = globalThis.fetch;
const db = require('../src/config/db');
const config = require('../src/config/env');
const AudioTranscode = require('../src/services/media/audioTranscodeService');
const { setMediaStorageProviderForTests } = require('../src/services/media/mediaStorageProvider');
const MediaService = require('../src/services/media/mediaService');
const MediaModel = require('../src/models/mediaModel');
const AdminUserModel = require('../src/models/adminUserModel');
const CustomerModel = require('../src/models/customerModel');
const MediaDownloadJobModel = require('../src/models/mediaDownloadJobModel');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const MediaController = require('../src/controllers/mediaController');
const mediaRoutes = require('../src/routes/mediaRoutes');
const { createMediaTicket } = require('../src/middleware/authMiddleware');

// Any real database query fails the run
db.query = async (sql) => {
  throw new Error(`database access attempted in offline test: ${String(sql).slice(0, 60)}`);
};

config.mediaStorage.provider = 'r2';
config.mediaStorage.r2 = { accountId: 'offline', accessKeyId: 'offline', secretAccessKey: 'offline', bucket: 'offline', signedUrlTtlSeconds: 300 };

const MEDIA_ID = '3f2c1a7e-1b2d-4c3e-8f9a-0b1c2d3e4f50';
const MEDIA_ID_2 = '4a2c1a7e-1b2d-4c3e-8f9a-0b1c2d3e4f51';
const MEDIA_ID_3 = '5a2c1a7e-1b2d-4c3e-8f9a-0b1c2d3e4f52';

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

// --- Fake R2 ------------------------------------------------------------------------------------
function fakeR2() {
  const objects = new Map();
  const puts = [];
  return {
    objects,
    puts,
    async headObject(key) {
      return objects.has(key);
    },
    async getObjectBuffer(key, max) {
      const buf = objects.get(key);
      if (!buf) {
        const err = new Error('missing');
        err.name = 'NoSuchKey';
        throw err;
      }
      if (buf.length > max) {
        const err = new Error('too large');
        err.code = 'OBJECT_TOO_LARGE';
        throw err;
      }
      return buf;
    },
    async putObject(key, buffer, contentType) {
      objects.set(key, buffer);
      puts.push({ key, size: buffer.length, contentType });
    },
    async signedGetUrl(key, { contentType, fileName }) {
      return `https://r2.signed.example.test/${key}?ct=${encodeURIComponent(contentType)}&name=${encodeURIComponent(fileName)}`;
    },
    async deleteObject() {},
  };
}

// Fake ffmpeg: writes a small AAC-like output file and records the input path and concurrency
function fakeRunner({ delayMs = 0, output = Buffer.from('aac-output'), fail = false } = {}) {
  const calls = [];
  let running = 0;
  let maxRunning = 0;
  const fn = async ({ inPath, outPath }) => {
    calls.push({ inPath });
    running++;
    maxRunning = Math.max(maxRunning, running);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (fail) {
        const err = new Error('ffmpeg exited with code 1.');
        err.code = 'TRANSCODE_FAILED';
        throw err;
      }
      await fs.promises.writeFile(outPath, output);
    } finally {
      running--;
    }
  };
  return { fn, calls, maxRunning: () => maxRunning };
}

const storage = fakeR2();
setMediaStorageProviderForTests(storage);
const records = new Map();
MediaModel.findById = async (id) => records.get(id) || null;
MediaModel.findByChecksum = async () => null;
MediaModel.updateDownloadedFile = async () => null;

function resetAll() {
  storage.objects.clear();
  storage.puts.length = 0;
  AudioTranscode._resetForTests();
  AudioTranscode._setProbeForTests(true);
  delete process.env.WA_AUDIO_TRANSCODE_MAX_QUEUE;
  delete process.env.WA_AUDIO_TRANSCODE_CONCURRENCY;
}

async function main() {
  console.log('--- Audio variant and media contract offline tests ---');

  await check('only formats browsers commonly cannot play inline get a variant', async () => {
    assert.ok(AudioTranscode.needsTranscode('audio/ogg; codecs=opus'));
    assert.ok(AudioTranscode.needsTranscode('audio/opus'));
    assert.ok(AudioTranscode.needsTranscode('audio/amr'));
    assert.ok(!AudioTranscode.needsTranscode('audio/mp4'));
    assert.ok(!AudioTranscode.needsTranscode('audio/mpeg'));
    assert.ok(!AudioTranscode.needsTranscode('image/jpeg'));
  });

  await check('a variant is created at a separate key; the original object is never rewritten', async () => {
    resetAll();
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('original-ogg'));
    const runner = fakeRunner();
    AudioTranscode._setRunFfmpegForTests(runner.fn);
    const key = await AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` });
    assert.strictEqual(key, `media-aac/${MEDIA_ID}.m4a`);
    assert.deepStrictEqual(storage.puts.map((p) => [p.key, p.contentType]), [[key, 'audio/mp4']]);
    assert.strictEqual(storage.objects.get(`media/${MEDIA_ID}`).toString(), 'original-ogg');
    assert.ok(!fs.existsSync(require('path').dirname(runner.calls[0].inPath)), 'temporary files must be removed');
  });

  await check('a repeated request reuses the stored variant (no second transcode)', async () => {
    resetAll();
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('original-ogg'));
    const runner = fakeRunner();
    AudioTranscode._setRunFfmpegForTests(runner.fn);
    await AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` });
    await AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` });
    assert.strictEqual(runner.calls.length, 1);
  });

  await check('concurrency is bounded: with the default limit only one ffmpeg runs at a time', async () => {
    resetAll();
    for (const id of [MEDIA_ID, MEDIA_ID_2, MEDIA_ID_3]) storage.objects.set(`media/${id}`, Buffer.from('x'));
    const runner = fakeRunner({ delayMs: 20 });
    AudioTranscode._setRunFfmpegForTests(runner.fn);
    await Promise.all(
      [MEDIA_ID, MEDIA_ID_2, MEDIA_ID_3].map((id) => AudioTranscode.ensureAacVariant({ mediaId: id, storage, storageKey: `media/${id}` }))
    );
    assert.strictEqual(runner.maxRunning(), 1);
    assert.strictEqual(runner.calls.length, 3);
  });

  await check('a full waiting queue is refused with TRANSCODE_BUSY instead of growing', async () => {
    resetAll();
    process.env.WA_AUDIO_TRANSCODE_MAX_QUEUE = '0';
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('x'));
    storage.objects.set(`media/${MEDIA_ID_2}`, Buffer.from('x'));
    let release;
    const gate = new Promise((r) => (release = r));
    AudioTranscode._setRunFfmpegForTests(async ({ outPath }) => {
      await gate;
      await fs.promises.writeFile(outPath, Buffer.from('aac'));
    });
    const first = AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` });
    await new Promise((r) => setTimeout(r, 30));
    await assert.rejects(
      () => AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID_2, storage, storageKey: `media/${MEDIA_ID_2}` }),
      (err) => err.code === 'TRANSCODE_BUSY'
    );
    release();
    await first;
  });

  await check('a missing ffmpeg binary is reported as unavailable, not as a media failure', async () => {
    resetAll();
    process.env.WA_FFMPEG_PATH = 'definitely-missing-ffmpeg-binary-xyz';
    AudioTranscode._setProbeForTests(null);
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('x'));
    try {
      await assert.rejects(
        () => AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` }),
        (err) => err.code === 'TRANSCODE_UNAVAILABLE'
      );
    } finally {
      delete process.env.WA_FFMPEG_PATH;
    }
  });

  await check('repeated conversion failures enter a cooldown and stop running ffmpeg', async () => {
    resetAll();
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('x'));
    const runner = fakeRunner({ fail: true });
    AudioTranscode._setRunFfmpegForTests(runner.fn);
    for (let i = 0; i < AudioTranscode.FAILURE_LIMIT; i++) {
      await assert.rejects(() => AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` }), (err) => err.code === 'TRANSCODE_FAILED');
    }
    await assert.rejects(() => AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` }), (err) => err.code === 'TRANSCODE_FAILED');
    assert.strictEqual(runner.calls.length, AudioTranscode.FAILURE_LIMIT, 'no ffmpeg run during the cooldown');
  });

  await check('an oversized conversion output is rejected and nothing is uploaded', async () => {
    resetAll();
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('x'));
    AudioTranscode._setRunFfmpegForTests(fakeRunner({ output: Buffer.alloc(AudioTranscode.MAX_OUTPUT_BYTES + 1) }).fn);
    await assert.rejects(() => AudioTranscode.ensureAacVariant({ mediaId: MEDIA_ID, storage, storageKey: `media/${MEDIA_ID}` }), (err) => err.code === 'TRANSCODE_FAILED');
    assert.strictEqual(storage.puts.length, 0);
  });

  // --- HTTP contract ----------------------------------------------------------------------------
  const app = express();
  app.use('/api/media', mediaRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/media`;
  AdminUserModel.findById = async () => ({ id: 1, role: 'admin', is_active: true, session_version: 1 });
  const ticketFor = (id) => createMediaTicket(id, { id: 1, session_version: 1 });
  const getRedirect = (id, query = '') =>
    realFetch(`${base}/${id}?ticket=${encodeURIComponent(ticketFor(id))}${query}`, { redirect: 'manual' });

  const useStored = (record, storageKey) => {
    records.set(record.id, record);
    MediaService.getMediaForStreaming = async (id) =>
      records.get(id) && records.get(id).storage_provider === 'r2'
        ? { record: records.get(id), provider: 'r2', storageKey }
        : null;
  };

  await check('iOS variant request returns a signed redirect to the AAC copy with audio/mp4 and no-store', async () => {
    resetAll();
    useStored({ id: MEDIA_ID, file_name: 'voice.ogg', mime_type: 'audio/ogg; codecs=opus', storage_provider: 'r2' }, `media/${MEDIA_ID}`);
    storage.objects.set(`media/${MEDIA_ID}`, Buffer.from('x'));
    AudioTranscode._setRunFfmpegForTests(fakeRunner().fn);
    const res = await getRedirect(MEDIA_ID, '&variant=aac');
    assert.strictEqual(res.status, 302);
    const loc = res.headers.get('location');
    assert.ok(loc.includes(`media-aac/${MEDIA_ID}.m4a`), 'redirect must target the AAC copy');
    assert.ok(loc.includes(encodeURIComponent('audio/mp4')));
    assert.ok(loc.includes('voice.m4a'));
    assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  });

  await check('the original request (no variant) still redirects to the stored original', async () => {
    resetAll();
    useStored({ id: MEDIA_ID, file_name: 'voice.ogg', mime_type: 'audio/ogg; codecs=opus', storage_provider: 'r2' }, `media/${MEDIA_ID}`);
    const res = await getRedirect(MEDIA_ID);
    assert.strictEqual(res.status, 302);
    assert.ok(res.headers.get('location').includes(`media/${MEDIA_ID}`) && !res.headers.get('location').includes('media-aac'));
    assert.strictEqual(storage.puts.length, 0);
  });

  await check('an already-playable voice note (mp4/aac) is served as stored, without transcoding', async () => {
    resetAll();
    useStored({ id: MEDIA_ID, file_name: 'voice.m4a', mime_type: 'audio/mp4', storage_provider: 'r2' }, `media/${MEDIA_ID}`);
    const runner = fakeRunner();
    AudioTranscode._setRunFfmpegForTests(runner.fn);
    const res = await getRedirect(MEDIA_ID, '&variant=aac');
    assert.strictEqual(res.status, 302);
    assert.ok(res.headers.get('location').includes(`media/${MEDIA_ID}`));
    assert.strictEqual(runner.calls.length, 0);
  });

  await check('a conversion failure returns 422 AUDIO_TRANSCODE_FAILED with no retry storm', async () => {
    resetAll();
    useStored({ id: MEDIA_ID_2, file_name: 'bad.ogg', mime_type: 'audio/ogg', storage_provider: 'r2' }, `media/${MEDIA_ID_2}`);
    storage.objects.set(`media/${MEDIA_ID_2}`, Buffer.from('x'));
    AudioTranscode._setRunFfmpegForTests(fakeRunner({ fail: true }).fn);
    const res = await getRedirect(MEDIA_ID_2, '&variant=aac');
    assert.strictEqual(res.status, 422);
    assert.strictEqual((await res.json()).code, 'AUDIO_TRANSCODE_FAILED');
  });

  await check('a missing converter returns 503 AUDIO_TRANSCODE_UNAVAILABLE', async () => {
    resetAll();
    AudioTranscode._setProbeForTests(false);
    useStored({ id: MEDIA_ID_3, file_name: 'v.ogg', mime_type: 'audio/ogg', storage_provider: 'r2' }, `media/${MEDIA_ID_3}`);
    const res = await getRedirect(MEDIA_ID_3, '&variant=aac');
    assert.strictEqual(res.status, 503);
    assert.strictEqual((await res.json()).code, 'AUDIO_TRANSCODE_UNAVAILABLE');
  });

  await check('a local-disk attachment cannot be transcoded and is refused with 415', async () => {
    resetAll();
    records.set(MEDIA_ID, { id: MEDIA_ID, file_name: 'v.ogg', mime_type: 'audio/ogg', storage_provider: 'local' });
    MediaService.getMediaForStreaming = async () => ({ record: records.get(MEDIA_ID), fullPath: '/nonexistent' });
    const res = await getRedirect(MEDIA_ID, '&variant=aac');
    assert.strictEqual(res.status, 415);
  });

  server.closeAllConnections();
  server.close();

  // --- Byte ranges (original playback path; R2 honours Range on the signed URL) ------------------
  await check('single byte ranges (open, suffix, clipped) are parsed as RFC 7233 requires', async () => {
    const parse = MediaController.parseByteRange;
    assert.deepStrictEqual(parse('bytes=0-', 1000), { start: 0, end: 999 });
    assert.deepStrictEqual(parse('bytes=-500', 1000), { start: 500, end: 999 });
    assert.deepStrictEqual(parse('bytes=900-2000', 1000), { start: 900, end: 999 });
    assert.strictEqual(parse('bytes=5000-', 1000), 'unsatisfiable');
    assert.strictEqual(parse('bytes=0-1,5-9', 1000), null, 'multiple ranges are ignored');
  });

  // --- Recovery cap ---------------------------------------------------------------------------
  await check('failed jobs are re-queued only up to the recovery cap', async () => {
    const captured = [];
    const guard = db.query;
    db.query = async (sql, params) => {
      captured.push({ sql, params });
      return { rows: [] };
    };
    try {
      await MediaDownloadJobModel.requeueFailedForSalesperson('sp-1', { limit: 10 });
      const sql = captured[0].sql;
      assert.ok(sql.includes('recovery_attempts < $3'), 'must stop at the cap');
      assert.ok(sql.includes('recovery_attempts = recovery_attempts + 1'), 'must count each re-queue');
      assert.deepStrictEqual(captured[0].params, ['sp-1', 10, 3]);
    } finally {
      db.query = guard;
    }
  });

  // --- Saved names reach existing customers without a new message ---------------------------------
  await check('a saved contact name updates an existing customer immediately', async () => {
    const calls = [];
    const saved = { findBy: CustomerModel.findBySalespersonAndWhatsAppId, apply: CustomerModel.applyDisplayName };
    CustomerModel.findBySalespersonAndWhatsAppId = async () => ({ id: 'cust-1' });
    CustomerModel.applyDisplayName = async (sp, id, name, src) => {
      calls.push({ id, name, src });
      return { id, display_name: name };
    };
    try {
      const out = await MessageHandler.applyContactNameToExisting('sp-1', { jid: '919876543210@s.whatsapp.net', cleanPhone: '919876543210', displayName: 'Ravi Kumar' });
      assert.strictEqual(out.display_name, 'Ravi Kumar');
      assert.deepStrictEqual(calls, [{ id: 'cust-1', name: 'Ravi Kumar', src: 'contact' }]);
    } finally {
      CustomerModel.findBySalespersonAndWhatsAppId = saved.findBy;
      CustomerModel.applyDisplayName = saved.apply;
    }
  });

  await check('without a row or a name, nothing is created or invented', async () => {
    const saved = CustomerModel.findBySalespersonAndWhatsAppId;
    let touched = false;
    CustomerModel.findBySalespersonAndWhatsAppId = async () => null;
    CustomerModel.updateDisplayNameByPhone = async () => {
      touched = true;
      return null;
    };
    try {
      assert.strictEqual(await MessageHandler.applyContactNameToExisting('sp-1', { jid: 'x@s.whatsapp.net', cleanPhone: '1', displayName: null }), null);
      assert.strictEqual(touched, false);
    } finally {
      CustomerModel.findBySalespersonAndWhatsAppId = saved;
    }
  });

  await check('a paired account with no selection row is not locked after a restart', async () => {
    const WhatsAppSessionModel = require('../src/models/whatsappSessionModel');
    const saved = WhatsAppSessionModel.getInitialCustomerSelection;
    WhatsAppSessionModel.getInitialCustomerSelection = async () => null;
    try {
      assert.strictEqual(await MessageHandler._initialImportPending('sp-1'), false);
    } finally {
      WhatsAppSessionModel.getInitialCustomerSelection = saved;
    }
  });

  console.log(`\n  Audio variant offline results: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
