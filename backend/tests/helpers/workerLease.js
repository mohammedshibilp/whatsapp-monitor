/**
 * Fixture ownership for tests that simulate AUTHORIZED message persistence.
 *
 * Production writers must hold a live lease (see messageWriterFence.js). Fixtures use the real worker identity
 * (INSTANCE_ID) and the normal lease-acquisition mechanism, never a bypass. Every lease taken here is recorded
 * and must be released with releaseFixtureLeases() during cleanup.
 *
 * Tests for missing, expired, foreign and revoked ownership must NOT use this helper for the writer under test.
 */
const WhatsAppSessionModel = require('../../src/models/whatsappSessionModel');
const { INSTANCE_ID } = require('../../src/services/whatsapp/instanceIdentity');

const FIXTURE_LEASE_MS = 15 * 60 * 1000;
const held = new Set();

/** Take the worker lease for a salesperson (creates the session row if absent). Throws if not acquired. */
async function acquireFixtureLease(salespersonId) {
  const res = await WhatsAppSessionModel.acquireSessionLease(salespersonId, INSTANCE_ID, FIXTURE_LEASE_MS);
  if (!res.acquired) {
    throw new Error(`fixture lease not acquired for ${String(salespersonId).slice(0, 8)} (held by another owner)`);
  }
  held.add(salespersonId);
  return res;
}

/** Release every lease this process took through the fixture helper. Safe to call repeatedly. */
async function releaseFixtureLeases() {
  for (const id of [...held]) {
    await WhatsAppSessionModel.releaseSessionLease(id, INSTANCE_ID).catch(() => {});
    held.delete(id);
  }
}

module.exports = { acquireFixtureLease, releaseFixtureLeases, FIXTURE_LEASE_MS };
