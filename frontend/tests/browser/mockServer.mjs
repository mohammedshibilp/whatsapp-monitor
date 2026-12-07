/**
 * Phase 11A browser-test mock: serves the test build and a synthetic API with a live SSE stream.
 * Synthetic data only. No database, no WhatsApp sockets.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const REP_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_COUNT = 40;
const MESSAGE_COUNT = 30;

const customers = Array.from({ length: CUSTOMER_COUNT }, (_, i) => {
  const n = i + 1;
  return {
    id: `cust-${n}`,
    salesperson_id: REP_ID,
    conversation_id: `conv-${n}`,
    whatsapp_id: `1555000${String(n).padStart(4, '0')}@s.whatsapp.net`,
    phone_number: `+1555000${String(n).padStart(4, '0')}`,
    display_name: `Synthetic Customer ${n}`,
    contact_type: 'individual',
    last_message_at: new Date(Date.UTC(2026, 0, 1, 10, n)).toISOString(),
    last_message_preview: `Preview ${n}`,
    created_at: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  };
});

function messagesFor(convId) {
  const cust = customers.find((c) => c.conversation_id === convId) || customers[0];
  return Array.from({ length: MESSAGE_COUNT }, (_, i) => {
    const n = i + 1;
    const outgoing = n % 2 === 0;
    return {
      id: `${convId}-m${n}`,
      whatsapp_message_id: `${convId}-wa${n}`,
      conversation_id: convId,
      salesperson_id: REP_ID,
      customer_id: cust.id,
      direction: outgoing ? 'outgoing' : 'incoming',
      message_type: 'text',
      message_text: `Synthetic message ${n} for ${cust.display_name}. ${'Lorem ipsum dolor sit amet. '.repeat(2)}`,
      message_timestamp: new Date(Date.UTC(2026, 0, 1, 9, n)).toISOString(),
      created_at: new Date(Date.UTC(2026, 0, 1, 9, n)).toISOString(),
    };
  });
}

const sseClients = new Set();
let eventSeq = 0;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

function serveStatic(req, res, distDir) {
  const root = path.resolve(distDir);
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.resolve(root, '.' + (urlPath === '/' ? '/index.html' : urlPath));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(root, 'index.html');
  }
  const ext = path.extname(file);
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

export function startMockServer({ port = 5055, distDir }) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
      return res.end();
    }
    if (p === '/__push' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const evt = JSON.parse(body);
        for (const client of sseClients) client.write(`data: ${JSON.stringify({ eventId: `push-${++eventSeq}`, ...evt })}\n\n`);
        json(res, 200, { pushed: sseClients.size });
      });
      return;
    }
    if (!p.startsWith('/api/')) return serveStatic(req, res, distDir);

    const api = p.slice(4);
    if (api === '/health/ready' || api === '/health/live' || api === '/health') return json(res, 200, { status: 'ok' });
    if (api === '/auth/me') return json(res, 200, { success: true, data: { username: 'admin' }, user: { username: 'admin' } });
    if (api === '/salespersons') {
      return json(res, 200, { success: true, data: [{ id: REP_ID, name: 'Synthetic Rep', phone_number: '+15550000001', connection_status: 'Connected', is_active: true }] });
    }
    if (api === `/salespersons/${REP_ID}/customers`) return json(res, 200, { success: true, data: customers });
    if (api.startsWith('/whatsapp/status/')) return json(res, 200, { success: true, data: { status: 'Connected', syncStatus: 'Synchronization completed', syncProgress: null } });
    if (api.startsWith('/whatsapp/sync-status/')) return json(res, 200, { success: true, data: {} });
    if (api === '/whatsapp/live-stream/ticket') return json(res, 200, { success: true, ticket: 'synthetic-ticket' });
    if (api === '/whatsapp/live-stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const msgMatch = api.match(/^\/conversations\/([^/]+)\/messages$/);
    if (msgMatch) {
      const msgs = messagesFor(msgMatch[1]);
      return json(res, 200, { success: true, data: msgs, pagination: { page: 1, limit: 20, total: msgs.length, totalPages: 1 } });
    }
    return json(res, 404, { success: false, message: 'not mocked' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

export const SYNTHETIC = { REP_ID, CUSTOMER_COUNT, MESSAGE_COUNT };
