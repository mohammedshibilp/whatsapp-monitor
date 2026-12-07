/**
 * Encrypted live spool micro-benchmark (temp directory only, no database).
 * Usage: node scripts/bench/spoolBench.js [backlog=2000] [stages=300]
 * Reports average stage() time with a pre-existing backlog and listDue() time with a not-due backlog.
 */
process.env.LIVE_SPOOL_ENCRYPTION_KEY = process.env.LIVE_SPOOL_ENCRYPTION_KEY || 'bench-spool-key-0123456789abcdef0123';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { LiveMessageSpool } = require('../../src/services/whatsapp/LiveMessageSpool');

const BACKLOG = Number(process.argv[2] || 2000);
const STAGES = Number(process.argv[3] || 300);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spool-bench-'));
const spool = new LiveMessageSpool({ dir: path.join(root, 'spool'), enabled: true, maxBytes: 512 * 1024 * 1024, requireVolume: false });
const SP = crypto.randomUUID();
const raw = (i) => ({ key: { id: `B${i}-${crypto.randomBytes(4).toString('hex')}`, remoteJid: '15550003333@s.whatsapp.net', fromMe: false }, message: { conversation: `text ${i}` }, messageTimestamp: 1700000000 + i });

const t0 = Date.now();
const ids = [];
for (let i = 0; i < BACKLOG; i++) ids.push(spool.stage({ salespersonId: SP, accountEpoch: 1, pairedJid: null, rawMsg: raw(i) }));
// Push the backlog into the future so listDue must skip it
for (const id of ids) spool.markAttempt({ id, salespersonId: SP, attempts: 0, accountEpoch: 1, pairedJid: null, rawMsg: null, createdAt: new Date().toISOString() }).valueOf();
const buildMs = Date.now() - t0;

const stageTimes = [];
for (let i = 0; i < STAGES; i++) {
  const s = process.hrtime.bigint();
  spool.stage({ salespersonId: SP, accountEpoch: 1, pairedJid: null, rawMsg: raw(BACKLOG + i) });
  stageTimes.push(Number(process.hrtime.bigint() - s) / 1e6);
}
stageTimes.sort((a, b) => a - b);

const l0 = process.hrtime.bigint();
const due = spool.listDue();
const listMs = Number(process.hrtime.bigint() - l0) / 1e6;
const l1 = process.hrtime.bigint();
spool.listDue();
const listWarmMs = Number(process.hrtime.bigint() - l1) / 1e6;

console.log(JSON.stringify({
  backlog: BACKLOG,
  stages: STAGES,
  stageP50Ms: +stageTimes[Math.floor(stageTimes.length / 2)].toFixed(3),
  stageP95Ms: +stageTimes[Math.floor(stageTimes.length * 0.95)].toFixed(3),
  listDueColdMs: +listMs.toFixed(2),
  listDueWarmMs: +listWarmMs.toFixed(2),
  dueFound: due.length,
  buildMs,
}));
fs.rmSync(root, { recursive: true, force: true });
