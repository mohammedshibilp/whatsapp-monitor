/**
 * Bounded AAC/M4A variants for voice notes that the browser cannot play natively (Ogg/Opus on iOS Safari, for example).
 *
 * - The original object (media/<id>) is never modified. The variant is a separate private object (media-aac/<id>.m4a).
 * - Deterministic key: a repeated request finds the variant with one HEAD and does not transcode again.
 * - Bounds: input and output size caps, a concurrency semaphore with a waiting limit, a hard kill timeout for ffmpeg,
 *   a temporary directory removed in every path, and a failure cooldown after repeated failures.
 * - ffmpeg is an external binary (WA_FFMPEG_PATH). When it is missing, the variant is reported unavailable and the
 *   original is still stored and playable where the browser supports it.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const FAILURE_LIMIT = 2;
const COOLDOWN_MS = 10 * 60 * 1000;
const MAX_TRACKED_FAILURES = 500;
// Only formats that browsers commonly cannot play inline get a variant. mp4/aac/mpeg/wav are served as stored.
const TRANSCODE_SOURCE_TYPES = new Set(['audio/ogg', 'audio/opus', 'audio/amr', 'audio/webm']);

function clampInt(raw, fallback, min, max) {
  const parsed = parseInt(raw, 10);
  if (raw === undefined || raw === '' || !Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function settings() {
  return {
    enabled: String(process.env.WA_AUDIO_TRANSCODE_ENABLED || 'true').toLowerCase() !== 'false',
    ffmpegPath: String(process.env.WA_FFMPEG_PATH || 'ffmpeg').trim(),
    concurrency: clampInt(process.env.WA_AUDIO_TRANSCODE_CONCURRENCY, 1, 1, 2),
    maxQueue: clampInt(process.env.WA_AUDIO_TRANSCODE_MAX_QUEUE, 10, 0, 50),
    timeoutMs: clampInt(process.env.WA_AUDIO_TRANSCODE_TIMEOUT_MS, 30000, 5000, 60000),
  };
}

function baseMime(mimeType) {
  return String(mimeType || '').split(';')[0].trim().toLowerCase();
}

function needsTranscode(mimeType) {
  return TRANSCODE_SOURCE_TYPES.has(baseMime(mimeType));
}

function aacKeyFor(mediaId) {
  if (!UUID_RE.test(String(mediaId || ''))) {
    const err = new Error('Invalid media id.');
    err.code = 'TRANSCODE_FAILED';
    throw err;
  }
  return `media-aac/${mediaId}.m4a`;
}

function transcodeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// --- ffmpeg runner (injectable for tests) -------------------------------------------------------
function defaultRunFfmpeg({ ffmpegPath, inPath, outPath, timeoutMs }) {
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    '-i', inPath,
    '-vn', '-map_metadata', '-1',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
    '-movflags', '+faststart',
    '-f', 'mp4', outPath,
  ];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      return reject(transcodeError('TRANSCODE_UNAVAILABLE', 'ffmpeg is not available.'));
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      reject(transcodeError('TRANSCODE_FAILED', 'Audio transcoding timed out.'));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(transcodeError(err?.code === 'ENOENT' ? 'TRANSCODE_UNAVAILABLE' : 'TRANSCODE_FAILED', 'ffmpeg could not run.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(transcodeError('TRANSCODE_FAILED', `ffmpeg exited with code ${code}.`));
    });
  });
}

let runFfmpeg = defaultRunFfmpeg;
let probeFfmpeg = null; // cached availability probe result: true | false | null (unknown)

function probeOnce() {
  if (probeFfmpeg !== null) return probeFfmpeg;
  return new Promise((resolve) => {
    try {
      const child = spawn(settings().ffmpegPath, ['-version'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        probeFfmpeg = false;
        resolve(false);
      }, 5000);
      child.on('error', () => { clearTimeout(timer); probeFfmpeg = false; resolve(false); });
      child.on('close', (code) => { clearTimeout(timer); probeFfmpeg = code === 0; resolve(probeFfmpeg); });
    } catch {
      probeFfmpeg = false;
      resolve(false);
    }
  });
}

// --- Concurrency and failure bookkeeping ---------------------------------------------------------
let active = 0;
const waiters = [];
const inFlight = new Map(); // mediaId -> promise (dedupes concurrent requests for one variant)
const failures = new Map(); // mediaId -> { count, lastAt }

function acquireSlot(maxQueue, concurrency) {
  if (active < concurrency) {
    active++;
    return Promise.resolve();
  }
  if (waiters.length >= maxQueue) {
    return Promise.reject(transcodeError('TRANSCODE_BUSY', 'Audio transcoding is busy. Try again shortly.'));
  }
  return new Promise((resolve) => waiters.push(resolve));
}

function releaseSlot() {
  const next = waiters.shift();
  if (next) next();
  else active = Math.max(0, active - 1);
}

function inCooldown(mediaId, now) {
  const entry = failures.get(mediaId);
  return Boolean(entry && entry.count >= FAILURE_LIMIT && now - entry.lastAt < COOLDOWN_MS);
}

function recordFailure(mediaId, now) {
  const entry = failures.get(mediaId) || { count: 0, lastAt: now };
  entry.count += 1;
  entry.lastAt = now;
  failures.delete(mediaId);
  failures.set(mediaId, entry);
  while (failures.size > MAX_TRACKED_FAILURES) failures.delete(failures.keys().next().value);
}

/**
 * Returns the storage key of the AAC/M4A variant, creating it when missing.
 * @param {{mediaId: string, storage: object, storageKey: string, now?: number}} args storage is the R2 provider
 * @throws {Error} code TRANSCODE_UNAVAILABLE | TRANSCODE_BUSY | TRANSCODE_FAILED
 */
async function ensureAacVariant({ mediaId, storage, storageKey, now = Date.now() }) {
  const cfg = settings();
  const key = aacKeyFor(mediaId);
  if (!cfg.enabled) throw transcodeError('TRANSCODE_UNAVAILABLE', 'Audio transcoding is disabled.');
  if (inFlight.has(mediaId)) return inFlight.get(mediaId);

  const work = (async () => {
    if (await storage.headObject(key)) return key;
    if (inCooldown(mediaId, now)) throw transcodeError('TRANSCODE_FAILED', 'Audio conversion recently failed.');
    if (!(await probeOnce())) throw transcodeError('TRANSCODE_UNAVAILABLE', 'ffmpeg is not installed on this server.');

    await acquireSlot(cfg.maxQueue, cfg.concurrency);
    let dir = null;
    try {
      const input = await storage.getObjectBuffer(storageKey, MAX_INPUT_BYTES);
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wm-aac-'));
      const inPath = path.join(dir, 'input');
      const outPath = path.join(dir, 'output.m4a');
      await fs.promises.writeFile(inPath, input);
      await runFfmpeg({ ffmpegPath: cfg.ffmpegPath, inPath, outPath, timeoutMs: cfg.timeoutMs });
      const stat = await fs.promises.stat(outPath);
      if (stat.size === 0 || stat.size > MAX_OUTPUT_BYTES) {
        throw transcodeError('TRANSCODE_FAILED', 'Converted audio has an unexpected size.');
      }
      const output = await fs.promises.readFile(outPath);
      await storage.putObject(key, output, 'audio/mp4');
      failures.delete(mediaId);
      return key;
    } catch (err) {
      if (err.code === 'TRANSCODE_FAILED' || err.code === 'OBJECT_TOO_LARGE') {
        recordFailure(mediaId, now);
        if (err.code === 'OBJECT_TOO_LARGE') err.code = 'TRANSCODE_FAILED';
      }
      throw err;
    } finally {
      releaseSlot();
      if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  inFlight.set(mediaId, work);
  work.finally(() => inFlight.delete(mediaId)).catch(() => {});
  return work;
}

module.exports = {
  needsTranscode,
  aacKeyFor,
  ensureAacVariant,
  settings,
  MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES,
  FAILURE_LIMIT,
  // test hooks
  _setRunFfmpegForTests(fn) {
    runFfmpeg = fn || defaultRunFfmpeg;
  },
  _setProbeForTests(value) {
    probeFfmpeg = value;
  },
  _resetForTests() {
    active = 0;
    waiters.length = 0;
    inFlight.clear();
    failures.clear();
    runFfmpeg = defaultRunFfmpeg;
    probeFfmpeg = null;
  },
};
