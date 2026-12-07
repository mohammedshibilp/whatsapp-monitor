/**
 * Phase 14 C5: stable SSE event IDs, bounded replay on reconnect, explicit reconcile when continuity is lost,
 * preserved salesperson scope, and redaction of stream tickets from logged URLs.
 * DB-free: the admin lookup is stubbed; the real route is mounted on an ephemeral HTTP server.
 * Run: node tests/phase14_sse_replay.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const AdminUserModel = require('../src/models/adminUserModel');
const { createStreamTicket } = require('../src/middleware/authMiddleware');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const whatsappRoutes = require('../src/routes/whatsappRoutes');
const { SSEReplayBuffer } = require('../src/utils/sseReplayBuffer');
const { redactUrl } = require('../src/utils/redactUrl');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (err) { failed++; console.error(`  [FAIL] ${name}: ${err.message}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SP_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SP_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN = '33333333-cccc-4ccc-8ccc-cccccccccccc';

AdminUserModel.findById = async () => ({ id: ADMIN, is_active: true, role: 'admin' });

const app = express();
app.use('/api/whatsapp', whatsappRoutes);
const server = http.createServer(app);
const bus = MessageHandler.getEventBus();
const openStreams = new Set();

const parseFrames = (raw) => {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    let id = null;
    let data = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
      else if (line.startsWith('retry: ')) id = id; // retry hint, not an event
    }
    if (data) frames.push({ id, data });
  }
  return frames;
};

// Opens an SSE stream, waits briefly for the initial frames, and returns what arrived.
const openStream = (port, query = '', headers = {}) => new Promise((resolve, reject) => {
  const ticket = createStreamTicket({ id: ADMIN });
  const sep = query ? '&' : '?';
  const req = http.get({ host: '127.0.0.1', port, path: `/api/whatsapp/live-stream?ticket=${ticket}${query ? sep + query : ''}`, headers }, (res) => {
    const s = { status: res.statusCode, raw: '', res };
    openStreams.add(s);
    res.setEncoding('utf8');
    res.on('data', (c) => { s.raw += c; });
    res.on('error', () => {});
    resolve(s);
  });
  req.on('error', reject);
});
const closeStream = (s) => { openStreams.delete(s); s.res.destroy(); };
const framesOf = (s) => parseFrames(s.raw);
const dataEvents = (s) => framesOf(s).filter((f) => f.data.type !== 'connected').map((f) => f.data);

server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  try {
    await check('stable IDs: each live event carries the same id in the SSE id line and in eventId', async () => {
      const s = await openStream(port, '', {});
      await sleep(120);
      bus.emit('media:updated', { salespersonId: SP_A, tag: 'first' });
      await sleep(80);
      const frames = framesOf(s).filter((f) => f.data.tag === 'first');
      assert.strictEqual(frames.length, 1, 'event delivered once');
      assert.ok(frames[0].id, 'SSE id line is present');
      assert.strictEqual(frames[0].data.eventId, frames[0].id, 'payload eventId equals SSE id');
      closeStream(s);
    });

    await check('reconnect replays only events after Last-Event-ID, within the same scope', async () => {
      const a = await openStream(port);
      await sleep(100);
      bus.emit('media:updated', { salespersonId: SP_A, tag: 'r1' });
      bus.emit('customer:updated', { salespersonId: SP_B, tag: 'r2' });
      bus.emit('media:updated', { salespersonId: SP_A, tag: 'r3' });
      await sleep(80);
      const r3 = framesOf(a).find((f) => f.data.tag === 'r3');
      closeStream(a);

      // Events happen while the client is disconnected, including one for the other salesperson.
      bus.emit('media:updated', { salespersonId: SP_A, tag: 'r4' });
      bus.emit('customer:updated', { salespersonId: SP_B, tag: 'r5' });
      await sleep(40);

      const b = await openStream(port, '', { 'Last-Event-ID': r3.id });
      await sleep(150);
      const got = dataEvents(b).map((e) => e.tag).filter(Boolean);
      assert.deepStrictEqual(got, ['r4', 'r5'], 'both missed events are replayed in order; r1 to r3 are not repeated');
      closeStream(b);
    });

    await check('replay honours the salesperson scope of the reconnecting stream', async () => {
      const probe = await openStream(port);
      await sleep(100);
      bus.emit('media:updated', { salespersonId: SP_A, tag: 's0' });
      await sleep(40);
      const anchor = framesOf(probe).find((f) => f.data.tag === 's0');
      closeStream(probe);
      bus.emit('customer:updated', { salespersonId: SP_B, tag: 's1' });
      bus.emit('media:updated', { salespersonId: SP_A, tag: 's2' });
      await sleep(40);
      const scoped = await openStream(port, `salespersonId=${SP_A}`, { 'Last-Event-ID': anchor.id });
      await sleep(150);
      const tags = dataEvents(scoped).map((e) => e.tag).filter(Boolean);
      assert.deepStrictEqual(tags, ['s2'], 'account B event is not replayed to the account A stream');
      closeStream(scoped);
    });

    await check('an ID from another process boot requires reconcile (server_restarted)', async () => {
      const s = await openStream(port, '', { 'Last-Event-ID': 'deadbeefdeadbeef:7' });
      await sleep(120);
      const rec = dataEvents(s).find((e) => e.type === 'reconcile_required');
      assert.ok(rec, 'reconcile_required is sent');
      assert.strictEqual(rec.reason, 'server_restarted');
      closeStream(s);
    });

    await check('a malformed Last-Event-ID requires reconcile (invalid), it is not replayed', async () => {
      const s = await openStream(port, '', { 'Last-Event-ID': 'not-an-id' });
      await sleep(120);
      const rec = dataEvents(s).find((e) => e.type === 'reconcile_required');
      assert.strictEqual(rec?.reason, 'invalid');
      closeStream(s);
    });

    await check('a window that no longer holds the client position requires reconcile (window_exceeded)', async () => {
      const probe = await openStream(port);
      await sleep(100);
      bus.emit('media:updated', { salespersonId: SP_A, tag: 'old' });
      await sleep(40);
      const oldest = framesOf(probe).find((f) => f.data.tag === 'old');
      closeStream(probe);
      // Push past the retained window (default 500 records).
      for (let i = 0; i < 520; i++) bus.emit('connection:status', { salespersonId: SP_A, status: 'Connected', i });
      await sleep(60);
      const s = await openStream(port, '', { 'Last-Event-ID': oldest.id });
      await sleep(200);
      const rec = dataEvents(s).find((e) => e.type === 'reconcile_required');
      assert.strictEqual(rec?.reason, 'window_exceeded');
      assert.strictEqual(dataEvents(s).filter((e) => e.tag === 'old' || e.status === 'Connected').length, 0, 'no stale replay is sent');
      closeStream(s);
    });

    await check('replay buffer: one record per emitted object, bounded, and gap-aware', async () => {
      const buf = new SSEReplayBuffer({ bootId: 'abcdef12', maxEvents: 3 });
      const obj = { salespersonId: SP_A };
      const r1 = buf.record(obj, SP_A, (id) => ({ eventId: id }));
      assert.strictEqual(buf.record(obj, SP_A, () => ({ eventId: 'other' })), r1, 'same object shares one record');
      for (let i = 0; i < 4; i++) buf.record({ i }, SP_A, (id) => ({ eventId: id }));
      assert.strictEqual(buf.records.length, 3, 'bounded to maxEvents');
      assert.strictEqual(buf.replayFor(r1.id).status, 'window_exceeded', 'evicted position is a gap');
      assert.strictEqual(buf.replayFor(`abcdef12:${buf.sequence}`).status, 'replay', 'current position has nothing missing');
      assert.strictEqual(buf.replayFor(null).status, 'none');
    });

    await check('ticket values are redacted from logged URLs; other query values are kept', async () => {
      const logged = redactUrl('/api/whatsapp/live-stream?ticket=eyJhbGciOi.payload.sig&lastEventId=abcdef12%3A9');
      assert.ok(!logged.includes('eyJhbGciOi'), 'ticket value is removed');
      assert.ok(logged.includes('ticket=[REDACTED]'), 'parameter name is kept');
      assert.ok(logged.includes('lastEventId=abcdef12%3A9'), 'event ID is not a credential');
    });
  } finally {
    for (const s of openStreams) s.res.destroy();
    console.log(`\n  Phase 14 SSE replay results: ${passed} passed, ${failed} failed`);
    server.close();
    process.exit(failed === 0 ? 0 : 1);
  }
});
