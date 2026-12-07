const express = require('express');
const db = require('../config/db');
const config = require('../config/env');
const ConnectionManager = require('../services/whatsapp/ConnectionManager');
const Migrator = require('../db/migrator');
const { authenticateToken } = require('../middleware/authMiddleware');
const perfLogger = require('../utils/perfLogger');

const router = express.Router();

// Bounded schema verification cache (prevents expensive multi-table inspection on every poll)
const SCHEMA_CACHE_TTL_MS = 60 * 1000;
let schemaCache = {
  checkedAt: 0,
  dbWasConnected: false,
  status: { verified: false, tablesCount: 0, adminSeeded: false },
};

const healthMetrics = {
  livenessRequests: 0,
  readinessRequests: 0,
  healthRequests: 0,
  schemaCacheHits: 0,
  schemaCacheMisses: 0,
  dbQueriesExecuted: 0,
};

function invalidateSchemaCache() {
  schemaCache = {
    checkedAt: 0,
    dbWasConnected: false,
    status: { verified: false, tablesCount: 0, adminSeeded: false },
  };
}

/**
 * GET /api/health/live
 * Ultra-lightweight liveness probe (0 DB queries, safe for frequent orchestrator/dashboard pings)
 */
router.get('/health/live', (_req, res) => {
  healthMetrics.livenessRequests++;
  return res.status(200).json({
    status: 'alive',
    service: 'whatsapp-monitor-backend',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /api/health/ready
 * Accurate readiness probe checking live PostgreSQL ping + cached schema readiness
 */
router.get('/health/ready', async (_req, res) => {
  healthMetrics.readinessRequests++;
  const startAt = Date.now();
  const pingRes = await db.ping();
  healthMetrics.dbQueriesExecuted += pingRes.connected ? 1 : 0;

  let dbConnected = Boolean(pingRes.connected);
  let schemaVerified = false;
  let schemaError = null;

  if (dbConnected) {
    const now = Date.now();
    if (
      schemaCache.dbWasConnected &&
      schemaCache.status?.verified &&
      now - schemaCache.checkedAt < SCHEMA_CACHE_TTL_MS
    ) {
      healthMetrics.schemaCacheHits++;
      schemaVerified = true;
    } else {
      healthMetrics.schemaCacheMisses++;
      try {
        const verification = await Migrator.verifySchema();
        healthMetrics.dbQueriesExecuted += 2;
        schemaVerified = Boolean(verification.verified);
        schemaCache = {
          checkedAt: now,
          dbWasConnected: true,
          status: {
            verified: schemaVerified,
            tablesCount: verification.existingTables.length,
            adminSeeded: verification.adminCount > 0,
          },
        };
      } catch (err) {
        schemaError = err.message;
        if (db.isConnectionError(err)) {
          dbConnected = false;
          invalidateSchemaCache();
        }
      }
    }
  } else {
    invalidateSchemaCache();
  }

  const isProduction = config.env === 'production';
  const ready = dbConnected ? schemaVerified : !isProduction;

  perfLogger.logPerf('health.ready', {
    durationMs: Date.now() - startAt,
    ready,
    dbConnected,
    schemaVerified,
  });

  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    database: {
      connected: dbConnected,
      schemaVerified,
      ...(pingRes.error && { error: pingRes.error }),
      ...(schemaError && { schemaError }),
    },
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /api/health
 * Railway-compatible comprehensive health check with bounded schema cache (avoids repeated schema scans)
 */
// D-18: public health runs at most one DB ping per 5 s (single-flight), shared by all callers
const PUBLIC_PING_TTL_MS = 5000;
let publicPingCache = { at: 0, res: null, inflight: null };
async function cachedDbPing() {
  const now = Date.now();
  if (publicPingCache.res && now - publicPingCache.at < PUBLIC_PING_TTL_MS) return publicPingCache.res;
  if (!publicPingCache.inflight) {
    publicPingCache.inflight = db.ping().then((res) => {
      publicPingCache = { at: Date.now(), res, inflight: null };
      healthMetrics.dbQueriesExecuted += 1;
      return res;
    }, (err) => {
      publicPingCache.inflight = null;
      throw err;
    });
  }
  return publicPingCache.inflight;
}

function hasValidAdminToken(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return false;
  try {
    const decoded = require('jsonwebtoken').verify(token, require('../config/env').jwt.secret);
    return Boolean(decoded && decoded.role === 'admin');
  } catch {
    return false;
  }
}

router.get('/health', async (req, res) => {
  healthMetrics.healthRequests++;
  const reqStart = Date.now();
  // D-18: cache bypass (fresh=1) is admin-only so anonymous callers cannot force DB pings
  const wantsFresh = req.query.fresh === '1' || req.query.fresh === 'true';
  const forceFresh = wantsFresh && hasValidAdminToken(req);

  const pingRes = forceFresh ? await db.ping() : await cachedDbPing();
  if (forceFresh) healthMetrics.dbQueriesExecuted += 1;
  const dbStatus = db.getStatus();
  const provider = ConnectionManager.getProvider();

  let dbConnected = Boolean(pingRes.connected);
  let dbError = pingRes.error || dbStatus.error || null;
  let schemaStatus = { verified: false, tablesCount: 0 };

  if (dbConnected) {
    const now = Date.now();
    const cacheValid =
      !forceFresh &&
      schemaCache.dbWasConnected &&
      schemaCache.status?.verified &&
      now - schemaCache.checkedAt < SCHEMA_CACHE_TTL_MS;

    if (cacheValid) {
      healthMetrics.schemaCacheHits++;
      schemaStatus = { ...schemaCache.status, cached: true };
    } else {
      healthMetrics.schemaCacheMisses++;
      try {
        // GET is read-only: a missing schema is reported as unhealthy, never migrated here.
        // Migrations run only via POST /api/health/migrate (admin) or on server boot.
        const verification = await Migrator.verifySchema();
        healthMetrics.dbQueriesExecuted += 2;
        schemaStatus = {
          verified: verification.verified,
          tablesCount: verification.existingTables.length,
          adminSeeded: verification.adminCount > 0,
        };
        schemaCache = {
          checkedAt: Date.now(),
          dbWasConnected: true,
          status: schemaStatus,
        };
      } catch (err) {
        if (db.isConnectionError(err)) {
          dbConnected = false;
          dbError = err.message;
          invalidateSchemaCache();
        }
        schemaStatus = { verified: false, error: err.message };
      }
    }
  } else {
    invalidateSchemaCache();
  }

  const isHealthy = dbConnected && schemaStatus.verified;
  const isProduction = config.env === 'production';
  const securityIssues = config.validateProductionConfig();

  perfLogger.logPerf('health.check', {
    durationMs: Date.now() - reqStart,
    dbConnected,
    schemaCached: Boolean(schemaStatus.cached),
    dbQueriesExecuted: healthMetrics.dbQueriesExecuted,
  });

  const healthData = {
    status: isHealthy ? 'ok' : isProduction ? 'degraded' : 'ok',
    service: 'whatsapp-monitor-backend',
    phase: 'Phase 7 - Frontend, SSE & Health Optimization',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    environment: config.env,
    security: {
      productionConfigReady: securityIssues.length === 0,
      warningsCount: securityIssues.length,
    },
    whatsappProvider: {
      active: provider.name,
      isDemo: provider.isDemo,
      realWhatsAppConfigured: provider.name === 'baileys',
      encryption: 'AES-256-GCM authenticated encryption at rest',
      supportsQRRefresh: provider.supportsQRRefresh(),
      outgoingMessagingEnabled: false, // Strict read-only guarantee
    },
    database: {
      type: 'PostgreSQL',
      connected: dbConnected,
      host: dbStatus.host,
      database: dbStatus.database,
      status: dbConnected ? (schemaStatus.verified ? 'healthy' : 'schema_unverified') : isProduction ? 'unhealthy' : 'disconnected (fallback ready)',
      schema: schemaStatus,
      ...(dbError && { error: dbError }),
    },
    version: '1.0.0',
  };

  res.status(200).json(healthData);
});

/**
 * GET /api/health/diagnostics
 * Admin-authenticated runtime performance metrics (queues, SSE, DB pool, memory)
 */
router.get('/health/diagnostics', authenticateToken, (_req, res) => {
  const MessageHandler = require('../services/whatsapp/MessageHandler');
  const whatsappRoutes = require('./whatsappRoutes');
  return res.status(200).json({
    success: true,
    data: {
      health: { ...healthMetrics },
      queues: MessageHandler.getQueueMetrics?.() || null,
      sse: typeof whatsappRoutes.getSSEMetrics === 'function' ? whatsappRoutes.getSSEMetrics() : null,
      memory: perfLogger.getMemoryStatsMb(),
      eventLoopLagMs: perfLogger.getEventLoopLagMs(),
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
});

// Explicit migration trigger endpoint (admin authenticated)
router.post('/health/migrate', authenticateToken, async (req, res) => {
  invalidateSchemaCache();
  const dbStatus = db.getStatus();
  if (!dbStatus.connected) {
    return res.status(503).json({ success: false, message: 'Database not connected', error: dbStatus.error });
  }

  try {
    const migrationRes = await Migrator.runMigrations();
    const seedRes = await Migrator.seedAdmin();
    const verification = await Migrator.verifySchema();
    schemaCache = {
      checkedAt: Date.now(),
      dbWasConnected: true,
      status: {
        verified: verification.verified,
        tablesCount: verification.existingTables.length,
        adminSeeded: verification.adminCount > 0,
      },
    };

    res.status(200).json({
      success: true,
      message: 'Schema migrations and admin seeding completed successfully.',
      migrationsApplied: migrationRes.applied,
      adminSeeded: seedRes.seeded,
      adminCount: seedRes.count,
      verification,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Migration failed', error: err.message });
  }
});

router.invalidateSchemaCache = invalidateSchemaCache;
router.getHealthMetrics = () => ({ ...healthMetrics });

module.exports = router;
