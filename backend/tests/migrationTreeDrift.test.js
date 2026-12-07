/**
 * D-29: migration tree drift guard (DB-free).
 * The migrator applies backend/src/db/migrations. The repository-level database/migrations tree is a mirror
 * kept for reference. Every file must exist in both with identical content, and no extra file may exist in the mirror.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let passed = 0;
let failed = 0;
function assert(name, cond, detail = '') {
  if (cond) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

const BACKEND = path.resolve(__dirname, '..');
const APP_DIR = path.join(BACKEND, 'src/db/migrations');
const MIRROR_DIR = path.resolve(BACKEND, '../database/migrations');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

console.log('\n======================================================================');
console.log('  D-29 Migration tree drift guard');
console.log('======================================================================\n');

const appFiles = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.sql')).sort();
const mirrorFiles = fs.existsSync(MIRROR_DIR) ? fs.readdirSync(MIRROR_DIR).filter((f) => f.endsWith('.sql')).sort() : [];

assert('Application migration tree is not empty', appFiles.length > 0);
assert('Mirror migration tree exists', fs.existsSync(MIRROR_DIR));

const missingInMirror = appFiles.filter((f) => !mirrorFiles.includes(f));
assert('Every application migration exists in the mirror', missingInMirror.length === 0, `missing: ${missingInMirror.join(', ')}`);

const extraInMirror = mirrorFiles.filter((f) => !appFiles.includes(f));
assert('Mirror has no migration that the application does not apply', extraInMirror.length === 0, `extra: ${extraInMirror.join(', ')}`);

const changed = appFiles.filter((f) => mirrorFiles.includes(f) && sha(path.join(APP_DIR, f)) !== sha(path.join(MIRROR_DIR, f)));
assert('Shared migrations are byte-identical', changed.length === 0, `differ: ${changed.join(', ')}`);

const numbered = appFiles.map((f) => /^(\d{3})_/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
const dup = numbered.filter((n, i) => numbered.indexOf(n) !== i);
assert('Numbered migrations have no duplicate prefix', dup.length === 0, `duplicate: ${dup.join(', ')}`);

console.log(`\n  Migration drift Results: ${passed} Passed, ${failed} Failed\n`);
process.exit(failed === 0 ? 0 : 1);
