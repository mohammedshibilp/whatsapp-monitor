/**
 * Sync health sampling (Phase 14, checkpoint E). Diagnostics only: nothing here flushes Baileys buffers,
 * changes protocol behavior, or writes to the database.
 *
 * Three parts:
 *  1. deriveSyncState(): classifies the five states the operator needs to tell apart.
 *  2. BufferHoldSampler: bounded, cancellable sampling of socket.ev.isBuffering(). Hold durations are ESTIMATES
 *     with a resolution equal to the sampling interval. They are not exact event timings.
 *  3. observeOfflineNotifications(): counts Baileys' own offline notification (CB:ib,,offline) by reading the
 *     node's count attribute. It only adds a read-only listener and never alters the handler chain.
 *
 * Privacy: only numbers, booleans and short enum tokens leave this module. No JIDs, names, message text or keys.
 */

const DEFAULT_SAMPLE_MS = 500;
const DEFAULT_MAX_SAMPLES = 1200; // bounded: about 10 minutes at 500 ms
const DEFAULT_MAX_HOLDS = 200; // last N hold estimates kept in memory

/**
 * @param {object} input
 *   transportOpen      boolean  websocket open
 *   authDurable        boolean  auth state persisted (coordinator durable and no queued writes)
 *   historySyncCompleted boolean
 *   listenerRegistered boolean  message listener attached to the current socket
 *   socketCurrent      boolean  socket generation is the active one
 *   degradedReasons    string[] tokens such as 'buffer_hold_long', 'reconnect_exhausted'
 * @returns {{transportConnected, authDurable, historyPending, monitoringActive, degraded, degradedReasons, state}}
 */
function deriveSyncState(input = {}) {
  const transportConnected = input.transportOpen === true;
  const authDurable = input.authDurable === true;
  const historyPending = input.historySyncCompleted !== true;
  const monitoringActive = transportConnected && authDurable && input.listenerRegistered === true && input.socketCurrent === true;
  const degradedReasons = Array.isArray(input.degradedReasons) ? input.degradedReasons.slice(0, 8) : [];
  if (transportConnected && !authDurable) degradedReasons.push('auth_not_durable');
  const degraded = degradedReasons.length > 0;

  let state;
  if (!transportConnected) state = 'transport_disconnected';
  else if (degraded) state = 'degraded';
  else if (!monitoringActive) state = 'monitoring_inactive';
  else if (historyPending) state = 'monitoring_active_history_pending';
  else state = 'monitoring_active';

  return { transportConnected, authDurable, historyPending, monitoringActive, degraded, degradedReasons, state };
}

/** Auth durability from the coordinator's own metrics (no writes, no locks). */
function authDurableFromCoordinator(coordinator) {
  if (!coordinator || typeof coordinator.getMetrics !== 'function') return false;
  const m = coordinator.getMetrics();
  return m.durableCredsVerified === true && Number(m.pendingQueueDepth || 0) === 0 && !m.hasPendingCoalesced;
}

/** accountSyncCounter as Baileys stores it in creds (read only). Null when absent. */
function readAccountSyncCounter(creds) {
  const n = Number(creds?.accountSyncCounter);
  return Number.isFinite(n) ? n : null;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Samples socket.ev.isBuffering() on a fixed interval. Cancellable (stop()), bounded (maxSamples auto-stops),
 * and every hold estimate is labelled as sampled.
 */
class BufferHoldSampler {
  constructor(socket, options = {}) {
    this.socket = socket;
    this.intervalMs = Math.max(50, Number(options.intervalMs || DEFAULT_SAMPLE_MS));
    this.maxSamples = Math.max(1, Number(options.maxSamples || DEFAULT_MAX_SAMPLES));
    this.maxHolds = Math.max(1, Number(options.maxHolds || DEFAULT_MAX_HOLDS));
    this._now = options.now || Date.now;
    this._setInterval = options.setIntervalFn || setInterval;
    this._clearInterval = options.clearIntervalFn || clearInterval;
    this.timer = null;
    this.samples = 0;
    this.holdStartedAt = null;
    this.holds = [];
    this.holdsDropped = 0;
    this.stoppedReason = null;
  }

  get running() {
    return this.timer !== null;
  }

  start() {
    if (this.timer || this.stoppedReason) return this;
    this.timer = this._setInterval(() => this._sample(), this.intervalMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    return this;
  }

  _isBuffering() {
    try {
      return this.socket?.ev?.isBuffering?.() === true;
    } catch {
      return false;
    }
  }

  _sample() {
    this.samples++;
    const now = this._now();
    const buffering = this._isBuffering();
    if (buffering && this.holdStartedAt === null) {
      this.holdStartedAt = now;
    } else if (!buffering && this.holdStartedAt !== null) {
      this._recordHold(now - this.holdStartedAt);
      this.holdStartedAt = null;
    }
    if (this.samples >= this.maxSamples) this.stop('sample_budget_reached');
  }

  _recordHold(ms) {
    this.holds.push(Math.max(0, ms));
    if (this.holds.length > this.maxHolds) {
      this.holds.shift();
      this.holdsDropped++;
    }
  }

  /** Cancels sampling. An open hold is closed at the stop time and marked as open. */
  stop(reason = 'cancelled') {
    if (this.timer) this._clearInterval(this.timer);
    this.timer = null;
    if (this.stoppedReason === null) this.stoppedReason = reason;
    if (this.holdStartedAt !== null) {
      this._recordHold(this._now() - this.holdStartedAt);
      this.holdStartedAt = null;
      this.openHoldAtStop = true;
    }
    return this;
  }

  /** Bounded, privacy-safe summary. Every duration is a sampled estimate with the stated resolution. */
  summary() {
    const sorted = [...this.holds].sort((a, b) => a - b);
    return {
      sampled: true,
      resolutionMs: this.intervalMs,
      samples: this.samples,
      holdCount: this.holds.length + this.holdsDropped,
      holdsDropped: this.holdsDropped,
      estHoldMsP50: percentile(sorted, 50),
      estHoldMsMax: sorted.length ? sorted[sorted.length - 1] : null,
      openHold: this.holdStartedAt !== null,
      stoppedReason: this.stoppedReason,
    };
  }
}

/**
 * Read-only observation of Baileys' offline notification. Returns a detach function. The listener only reads the
 * node's count attribute; Baileys' own handler is untouched.
 */
function observeOfflineNotifications(ws, onCount) {
  if (!ws || typeof ws.on !== 'function' || typeof onCount !== 'function') return () => {};
  const handler = (node) => {
    try {
      const child = Array.isArray(node?.content) ? node.content.find((c) => c?.tag === 'offline') : null;
      const count = Number(child?.attrs?.count || 0);
      if (Number.isFinite(count) && count >= 0) onCount(count);
    } catch {
      // observation must never affect the connection
    }
  };
  ws.on('CB:ib,,offline', handler);
  return () => {
    if (typeof ws.off === 'function') ws.off('CB:ib,,offline', handler);
    else if (typeof ws.removeListener === 'function') ws.removeListener('CB:ib,,offline', handler);
  };
}

module.exports = {
  deriveSyncState,
  authDurableFromCoordinator,
  readAccountSyncCounter,
  BufferHoldSampler,
  observeOfflineNotifications,
};
