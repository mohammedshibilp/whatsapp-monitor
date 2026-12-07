/**
 * Runs the test manifest with the approved-DB guard preloaded into every child process.
 *
 * Usage:
 *   node scripts/testing/runApprovedDb.js                  (runs tests/manifest.json)
 *   node scripts/testing/runApprovedDb.js --manifest <file>
 *   node scripts/testing/runApprovedDb.js tests/a.test.js tests/b.test.js   (explicit list)
 *
 * Behavior:
 * - Refuses to start if the guard preload is missing or the manifest is invalid.
 * - Fails (exit 2) if zero test files resolve, or any listed file is missing.
 * - Runs every file (no early stop) and reports each result.
 * - A file that exits 0 but prints no pass marker is counted as "no tests executed" and fails.
 * - Exits 1 if any file fails, 0 only when every file passes.
 */
const path = require('path');
const { spawnSync } = require('child_process');
const fs = require('fs');

const BACKEND = path.resolve(__dirname, '../..');
const PRELOAD = path.join(BACKEND, 'tests/helpers/approvedDbPreload.js');
const DEFAULT_MANIFEST = path.join(BACKEND, 'tests/manifest.json');
const PASS_MARKER = /\[PASS\]|\bpassed\b|\bPassed\b|\bPASS\b|\bPassed:|Results?:|Result:|Summary:/;

function fail(message, code = 2) {
  console.error(`[ApprovedDbGuard] ${message}`);
  process.exit(code);
}

if (!fs.existsSync(PRELOAD)) fail('guard preload missing (tests/helpers/approvedDbPreload.js); refusing to run tests.');

let files;
const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--manifest') {
  const manifestPath = args[1] ? path.resolve(BACKEND, args[1]) : DEFAULT_MANIFEST;
  if (!fs.existsSync(manifestPath)) fail(`manifest not found: ${manifestPath}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`manifest is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed) || parsed.some((f) => typeof f !== 'string')) fail('manifest must be a JSON array of file paths.');
  files = parsed;
} else {
  files = args;
}

const unique = [...new Set(files)];
if (unique.length !== files.length) fail('manifest contains duplicate entries.');
const missing = unique.filter((f) => !fs.existsSync(path.resolve(BACKEND, f)));
if (missing.length) fail(`listed test files missing: ${missing.join(', ')}`);
if (unique.length === 0) fail('zero test files resolved; refusing to report success.');

const env = { ...process.env, DB_NAME: 'whatsapp_monitor_phase10f_test', DB_HOST: 'localhost', DB_PORT: '5432', DATABASE_URL: '' };
env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --require ./tests/helpers/approvedDbPreload.js`.trim();

const summary = [];
for (const file of unique) {
  const r = spawnSync(process.execPath, [file], {
    cwd: BACKEND,
    env,
    encoding: 'utf8',
    timeout: 600000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  process.stdout.write(out);
  const markers = out.split('\n').filter((line) => PASS_MARKER.test(line)).length;
  let status;
  if (r.error) status = 'error';
  else if (r.status !== 0) status = 'failed';
  else if (markers === 0) status = 'no_tests_executed';
  else status = 'passed';
  summary.push({ file, status, exit: r.status, markers });
}

console.log('\n[ApprovedDbGuard] ==== summary ====');
for (const s of summary) console.log(`[ApprovedDbGuard] ${s.status.padEnd(18)} exit=${String(s.exit).padEnd(4)} ${s.file}`);
const passed = summary.filter((s) => s.status === 'passed').length;
console.log(`[ApprovedDbGuard] ${passed}/${summary.length} files passed on approved DB.`);
process.exit(passed === summary.length ? 0 : 1);
