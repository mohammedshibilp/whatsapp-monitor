/**
 * Bounded, process-local replay buffer for the live-stream SSE.
 *
 * Every recorded live event gets a stable ID: `<bootId>:<sequence>`. The ID is unique for the life of this
 * process, so a client can ask for "everything after X" on reconnect. The buffer keeps only the newest
 * `maxEvents` records. Historical batches are not recorded; a client that was disconnected during history
 * is told to reconcile instead.
 *
 * Replay outcomes:
 *   - 'replay'           : the ID is known and inside the window; `events` holds the missed records.
 *   - 'none'             : no Last-Event-ID was sent (fresh connection), nothing to replay.
 *   - 'server_restarted' : the ID belongs to another process boot, so sequence numbers are not comparable.
 *   - 'window_exceeded'  : the ID is older than the oldest retained record, so some events are gone.
 *   - 'invalid'          : the header is malformed; treated like 'window_exceeded' by the caller.
 *
 * Scope: each record stores the salesperson it belongs to. Replay applies the same scope filter as live delivery.
 */
const crypto = require('crypto');

const DEFAULT_MAX_EVENTS = Number(process.env.WA_SSE_REPLAY_MAX_EVENTS) > 0 ? Number(process.env.WA_SSE_REPLAY_MAX_EVENTS) : 500;
const MAX_REPLAY_EVENTS_PER_CONNECTION = 500;
const LAST_EVENT_ID_RE = /^([0-9a-f]{8,32}):(\d{1,15})$/;

class SSEReplayBuffer {
  constructor({ bootId = crypto.randomBytes(8).toString('hex'), maxEvents = DEFAULT_MAX_EVENTS } = {}) {
    this.bootId = bootId;
    this.maxEvents = Math.max(1, maxEvents);
    this.records = [];        // ascending sequence order
    this.sequence = 0;
    this.envelopes = new WeakMap(); // original emitted object -> record (one record per emitted event)
  }

  /**
   * Returns the record for an emitted event, assigning an ID and retaining it on first sight.
   * Several listeners may receive the same object; they all share one record and one ID.
   * @param {Object} original  object as emitted on the event bus
   * @param {string|null} salespersonId  scope of the event, or null when unscoped
   * @param {(id: string) => Object} makeWire  builds the JSON-serializable payload for this record's ID
   */
  record(original, salespersonId, makeWire) {
    if (original && typeof original === 'object') {
      const existing = this.envelopes.get(original);
      if (existing) return existing;
    }
    this.sequence += 1;
    const rec = {
      seq: this.sequence,
      id: `${this.bootId}:${this.sequence}`,
      salespersonId: salespersonId || null,
      wire: null,
    };
    rec.wire = makeWire(rec.id);
    this.records.push(rec);
    if (this.records.length > this.maxEvents) {
      this.records.splice(0, this.records.length - this.maxEvents);
    }
    if (original && typeof original === 'object') this.envelopes.set(original, rec);
    return rec;
  }

  get oldestSequence() {
    return this.records.length > 0 ? this.records[0].seq : this.sequence + 1;
  }

  /** Parses `<bootId>:<seq>`. Returns null for anything else. */
  static parseLastEventId(value) {
    if (typeof value !== 'string') return null;
    const m = LAST_EVENT_ID_RE.exec(value.trim());
    if (!m) return null;
    const seq = Number(m[2]);
    if (!Number.isSafeInteger(seq) || seq < 0) return null;
    return { bootId: m[1], seq };
  }

  /**
   * Computes the replay for a reconnecting client.
   * @param {string|null|undefined} lastEventId  value of the Last-Event-ID header or query parameter
   * @param {(rec: Object) => boolean} inScope   scope filter for this client
   */
  replayFor(lastEventId, inScope = () => true) {
    if (lastEventId === undefined || lastEventId === null || lastEventId === '') {
      return { status: 'none', events: [] };
    }
    const parsed = SSEReplayBuffer.parseLastEventId(String(lastEventId));
    if (!parsed) return { status: 'invalid', events: [] };
    if (parsed.bootId !== this.bootId) return { status: 'server_restarted', events: [] };
    // The client has already seen everything up to parsed.seq. Anything at or below that is not replayed.
    if (parsed.seq + 1 < this.oldestSequence) return { status: 'window_exceeded', events: [] };
    const events = [];
    for (const rec of this.records) {
      if (rec.seq <= parsed.seq) continue;
      if (!inScope(rec)) continue;
      events.push(rec);
      if (events.length >= MAX_REPLAY_EVENTS_PER_CONNECTION) {
        // More than one connection-worth of backlog: the client must reconcile for the rest.
        return { status: 'window_exceeded', events: [] };
      }
    }
    return { status: 'replay', events };
  }
}

module.exports = { SSEReplayBuffer, MAX_REPLAY_EVENTS_PER_CONNECTION };
