/** Applies repository migrations to the isolated Phase 10F database only. */
const harness = require('./phase10fHarness');
const db = require('../../src/config/db');
const Migrator = require('../../src/db/migrator');

(async () => {
  const live = await harness.verifyLiveConnection(db.pool);
  console.log(`[Phase10F] Connected database=${live.db} port=${live.port}`);
  const result = await Migrator.runMigrations();
  console.log(`[Phase10F] Migrations applied this run: ${result.applied.length}`);
  for (const f of result.applied) console.log(`  - ${f}`);
  await db.pool.end();
  process.exit(0);
})().catch(async (err) => {
  console.error('[Phase10F] Migration failed:', err.message);
  await db.pool.end().catch(() => {});
  process.exit(1);
});
