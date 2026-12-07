#!/usr/bin/env node
/**
 * Phase 11D.3 maintenance: consolidate VERIFIED PN/LID duplicate customers.
 *
 *   node src/scripts/consolidateVerifiedDuplicates.js                      # dry-run report (default)
 *   node src/scripts/consolidateVerifiedDuplicates.js --salesperson=<uuid> # limit to one salesperson
 *   node src/scripts/consolidateVerifiedDuplicates.js --execute --approval=CONSOLIDATE-VERIFIED-DUPLICATES
 *
 * Execution requires BOTH --execute and the approval token. Each pair is merged in its own transaction;
 * a failure rolls that pair back and stops the run (already merged pairs stay merged and are idempotent).
 * Prints IDs and counts only (no phone numbers, JIDs or names).
 */
const db = require('../config/db');
const IdentityConsolidation = require('../services/whatsapp/IdentityConsolidation');

function parseArgs(argv) {
  const args = { execute: false, approval: null, salesperson: null };
  for (const a of argv) {
    if (a === '--execute') args.execute = true;
    else if (a.startsWith('--approval=')) args.approval = a.slice('--approval='.length);
    else if (a.startsWith('--salesperson=')) args.salesperson = a.slice('--salesperson='.length);
    else throw new Error(`Unknown argument: ${a.split('=')[0]}`);
  }
  return args;
}

/** Read-only report: pair counts plus the messages, media jobs and conversations each merge would touch. */
async function buildReport(salespersonId = null) {
  const pairs = await IdentityConsolidation.findVerifiedPairs(null, salespersonId);
  const perSalesperson = {};
  for (const p of pairs) {
    perSalesperson[p.salesperson_id] = (perSalesperson[p.salesperson_id] || 0) + 1;
  }
  const impact = pairs.length
    ? (
        await db.query(
          `SELECT
             (SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
               WHERE c.customer_id = ANY($1::uuid[])) AS messages,
             (SELECT COUNT(*)::int FROM media_download_jobs j JOIN conversations c ON c.id = j.conversation_id
               WHERE c.customer_id = ANY($1::uuid[])) AS media_jobs`,
          [pairs.map((p) => p.duplicate_id)]
        )
      ).rows[0]
    : { messages: 0, media_jobs: 0 };
  return {
    mode: 'dry-run',
    verifiedPairs: pairs.length,
    perSalesperson,
    duplicateCustomers: pairs.length,
    messagesAffected: impact.messages,
    mediaJobsAffected: impact.media_jobs,
    pairIds: pairs.map((p) => ({ salespersonId: p.salesperson_id, duplicateId: p.duplicate_id, canonicalId: p.canonical_id })),
  };
}

async function execute(salespersonId = null) {
  const pairs = await IdentityConsolidation.findVerifiedPairs(null, salespersonId);
  const merged = [];
  for (const pair of pairs) {
    const result = await db.withTransaction((client) => IdentityConsolidation.consolidateVerifiedPair(client, pair.salesperson_id, pair));
    if (result.result.merged) merged.push(result.result);
  }
  return { mode: 'executed', candidatePairs: pairs.length, merged: merged.length, mergedPairs: merged.map(({ salespersonId: s, canonicalId, duplicateId, movedMessages }) => ({ salespersonId: s, canonicalId, duplicateId, movedMessages })) };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args.execute) {
    return buildReport(args.salesperson);
  }
  if (args.approval !== IdentityConsolidation.APPROVAL_TOKEN) {
    throw new Error('Execution refused: pass --approval=' + IdentityConsolidation.APPROVAL_TOKEN + ' after reviewing the dry-run report.');
  }
  return execute(args.salesperson);
}

module.exports = { main, buildReport, execute, parseArgs };

if (require.main === module) {
  main()
    .then((out) => {
      console.log(JSON.stringify(out, null, 2));
      return db.pool.end();
    })
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error(`[consolidate] failed: ${err.message}`);
      await db.pool.end().catch(() => {});
      process.exit(1);
    });
}
