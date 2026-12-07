/**
 * Request-log redaction (unit, no database).
 * Verifies SSE/media tickets, legacy query tokens and passwords never appear in logged URLs,
 * while the parameter names and non-sensitive parameters are preserved.
 * Run: node tests/requestLogRedaction.test.js
 */

const { redactUrl } = require('../src/utils/redactUrl');

let passed = 0;
let failed = 0;
function assert(name, condition) {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}`);
    failed++;
  }
}

const TICKET = 'eyJhbGciOiJIUzI1NiJ9.eyJzY29wZSI6InNzZV9zdHJlYW0ifQ.sig';

assert(
  'SSE ticket value is redacted',
  redactUrl(`/api/whatsapp/live-stream?ticket=${TICKET}`) === '/api/whatsapp/live-stream?ticket=[REDACTED]'
);
assert('ticket is redacted when not the first parameter', !redactUrl(`/api/media/abc?foo=1&ticket=${TICKET}`).includes(TICKET));
assert('legacy ?token= is redacted', !redactUrl(`/api/media/abc?token=${TICKET}`).includes(TICKET));
assert('password query value is redacted', redactUrl('/x?password=Secret123&a=1') === '/x?password=[REDACTED]&a=1');
assert('non-sensitive parameters are preserved', redactUrl('/api/conversations/1/messages?page=2&limit=20') === '/api/conversations/1/messages?page=2&limit=20');
assert('URL without a query is returned unchanged', redactUrl('/api/health/live') === '/api/health/live');
assert('non-string input is returned unchanged', redactUrl(undefined) === undefined);
assert('parameter names containing "ticket" as a substring are not over-redacted', redactUrl('/x?ticketCount=3') === '/x?ticketCount=3');
assert('encoded ticket value (%2B, %2F) is fully redacted', !redactUrl('/x?ticket=ab%2Bcd%2Fef&z=1').includes('ab%2B'));

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
