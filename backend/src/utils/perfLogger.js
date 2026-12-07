const { monitorEventLoopDelay } = require('perf_hooks');

let histogram = null;

function isPerfEnabled() {
  return process.env.PERF_DIAGNOSTICS === 'true';
}

function getSlowQueryThresholdMs() {
  const parsed = parseInt(process.env.PERF_SLOW_QUERY_MS || '250', 10);
  return !isNaN(parsed) && parsed > 0 ? parsed : 250;
}

function ensureHistogram() {
  if (!isPerfEnabled() || histogram) return histogram;
  try {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  } catch {
    histogram = null;
  }
  return histogram;
}

function getMemoryStatsMb() {
  const mem = process.memoryUsage();
  return {
    rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
    heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
  };
}

function getEventLoopLagMs() {
  const h = ensureHistogram();
  if (!h) return null;
  return Math.round((h.mean / 1e6) * 100) / 100;
}

/**
 * Derive a safe, parameter-free SQL operation label (never logs params or PII)
 * @param {string} sqlText
 * @returns {string}
 */
function extractSafeQueryHint(sqlText) {
  if (!sqlText || typeof sqlText !== 'string') return 'UNKNOWN';
  const normalized = sqlText.trim().replace(/\s+/g, ' ').toUpperCase();
  const match = normalized.match(/^(SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE|ALTER|TRUNCATE)\s+(?:.*?\s+FROM\s+)?([A-Z0-9_."]+)/);
  if (match) {
    return `${match[1]} ${match[2]}`;
  }
  return normalized.slice(0, 32);
}

/**
 * Emit structured JSON performance metric when PERF_DIAGNOSTICS=true
 * Never logs QR strings, credentials, keys, or message content.
 * @param {string} event
 * @param {Object} metrics
 */
function logPerf(event, metrics = {}) {
  if (!isPerfEnabled()) return;
  const payload = {
    ts: new Date().toISOString(),
    event,
    ...metrics,
    memory: getMemoryStatsMb(),
    eventLoopLagMs: getEventLoopLagMs(),
  };
  console.log(`[PERF] ${JSON.stringify(payload)}`);
}

/**
 * Log database query duration when diagnostics are enabled or query exceeds slow threshold
 * @param {number} durationMs
 * @param {string} sqlText
 */
function logDbQuery(durationMs, sqlText) {
  const slowThreshold = getSlowQueryThresholdMs();
  if (!isPerfEnabled() && durationMs < slowThreshold) return;
  const payload = {
    ts: new Date().toISOString(),
    event: durationMs >= slowThreshold ? 'db.query.slow' : 'db.query',
    durationMs,
    query: extractSafeQueryHint(sqlText),
  };
  console.log(`[PERF] ${JSON.stringify(payload)}`);
}

module.exports = {
  isPerfEnabled,
  logPerf,
  logDbQuery,
  getMemoryStatsMb,
  getEventLoopLagMs,
  extractSafeQueryHint,
};
