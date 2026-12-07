/**
 * Message write fencing (Phase 14, checkpoint 2).
 *
 * One decision rule shared by the SQL function (migration 012, wa_persist_direct_message) and the legacy
 * transactional path (MessageHandler.persistMessage). Both read the same whatsapp_sessions row under
 * FOR SHARE, so the fence and the write are atomic with respect to ownership transfer (which takes the row
 * lock for UPDATE).
 *
 * Outcomes:
 *   null                       write allowed
 *   { status: 'stale', reason } PERMANENT. The event belongs to a superseded epoch or pairing, or this worker was
 *                              replaced or revoked. Nothing is written. The spool record must be preserved
 *                              (quarantined), never deleted and never retried.
 *   { status: 'uncertain', reason } RETRYABLE. This worker cannot prove it holds a live lease or the
 *                              pairing/epoch is not yet visible. Nothing is written. The spool record stays
 *                              in place and is retried after backoff without counting toward exhaustion.
 *
 * A missing session row is a non-lease-managed account, so there is nothing to fence against (same as
 * WhatsAppAuthModel.assertOwnedByWriter).
 */

const STALE_MESSAGE_WRITE = 'STALE_MESSAGE_WRITE';
const MESSAGE_OWNERSHIP_UNVERIFIED = 'MESSAGE_OWNERSHIP_UNVERIFIED';
// SQLSTATE raised by the migration 016 trigger when the salesperson is deactivated or deleted.
// Permanent like a fence, but the staged record is DELETED (not quarantined): an inactive account must not keep content.
const INACTIVE_ACCOUNT_SQLSTATE = 'WM001';

const REASON = Object.freeze({
  EPOCH_UNKNOWN: 'epoch_unknown',
  EPOCH_AHEAD_OF_DURABLE: 'epoch_ahead_of_durable',
  STALE_EPOCH: 'stale_epoch',
  PAIRED_JID_UNKNOWN: 'paired_jid_unknown',
  PAIRED_JID_MISMATCH: 'paired_jid_mismatch',
  LEASE_HELD_ELSEWHERE: 'lease_held_elsewhere',
  LEASE_NOT_HELD: 'lease_not_held',
});

/**
 * @param {object|null} sessionRow  { account_epoch, paired_jid, owner_instance_id, owner_live } or null
 * @param {object} writer           { accountEpoch, pairedJid, ownerInstanceId }
 * @returns {null|{status: 'stale'|'uncertain', reason: string}}
 */
function evaluateMessageWriter(sessionRow, writer) {
  if (!sessionRow) return null;

  const accountEpoch = writer.accountEpoch == null ? null : Number(writer.accountEpoch);
  if (accountEpoch === null || !Number.isFinite(accountEpoch)) {
    return { status: 'uncertain', reason: REASON.EPOCH_UNKNOWN };
  }

  const durableEpoch = Number(sessionRow.account_epoch || 1);
  if (durableEpoch > accountEpoch) return { status: 'stale', reason: REASON.STALE_EPOCH };
  if (accountEpoch > durableEpoch) return { status: 'uncertain', reason: REASON.EPOCH_AHEAD_OF_DURABLE };

  if (sessionRow.paired_jid) {
    if (!writer.pairedJid) return { status: 'uncertain', reason: REASON.PAIRED_JID_UNKNOWN };
    if (writer.pairedJid !== sessionRow.paired_jid) return { status: 'stale', reason: REASON.PAIRED_JID_MISMATCH };
  }

  const ownerLive = Boolean(sessionRow.owner_live);
  if (ownerLive && sessionRow.owner_instance_id !== writer.ownerInstanceId) {
    // Another live owner, including an admin revocation marker: this worker has been replaced or revoked.
    return { status: 'stale', reason: REASON.LEASE_HELD_ELSEWHERE };
  }
  if (!(ownerLive && sessionRow.owner_instance_id === writer.ownerInstanceId)) {
    // Own lease lapsed or never acquired: ownership is uncertain, so retry after renewal.
    return { status: 'uncertain', reason: REASON.LEASE_NOT_HELD };
  }
  return null;
}

/** Maps a fence decision to the error code used by the legacy path (and by the replay classifier). */
function fenceError(decision) {
  const err = new Error(
    decision.status === 'stale'
      ? `Stale message write rejected (${decision.reason}).`
      : `Message write deferred: ownership not verified (${decision.reason}).`
  );
  err.code = decision.status === 'stale' ? STALE_MESSAGE_WRITE : MESSAGE_OWNERSHIP_UNVERIFIED;
  err.fenceReason = decision.reason;
  return err;
}

/** True for outcomes where the spool record must be quarantined rather than retried. */
function isPermanentFenceCode(code) {
  return code === STALE_MESSAGE_WRITE || code === INACTIVE_ACCOUNT_SQLSTATE;
}

/** True when the database rejected the write because the account is inactive (drop and delete the staged copy). */
function isInactiveAccountCode(code) {
  return code === INACTIVE_ACCOUNT_SQLSTATE;
}

module.exports = {
  evaluateMessageWriter,
  fenceError,
  isPermanentFenceCode,
  isInactiveAccountCode,
  INACTIVE_ACCOUNT_SQLSTATE,
  STALE_MESSAGE_WRITE,
  MESSAGE_OWNERSHIP_UNVERIFIED,
  REASON,
};
