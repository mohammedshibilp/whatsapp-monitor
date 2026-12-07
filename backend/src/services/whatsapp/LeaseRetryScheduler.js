/**
 * Bounded, cancellable retries for WhatsApp session recovery blocked by a live lease.
 *
 * - One pending retry per salesperson key (no duplicate timers).
 * - Exponential backoff with jitter, capped; gives up after maxAttempts (logged, no DB writes).
 * - cancel()/cancelAll() stop pending retries and prevent a running attempt from rescheduling.
 * Timers are injectable so tests run without real waits.
 */

const BASE_DELAY_MS = 15 * 1000;
const MAX_DELAY_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 12;

function computeRetryDelayMs(attempt, random = Math.random) {
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = exp * 0.2 * (random() - 0.5); // +/-10%
  return Math.max(BASE_DELAY_MS / 2, Math.round(exp + jitter));
}

class LeaseRetryScheduler {
  constructor({
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    random = Math.random,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    onGiveUp = () => {},
  } = {}) {
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.random = random;
    this.maxAttempts = maxAttempts;
    this.onGiveUp = onGiveUp;
    this.timers = new Map(); // key -> timer handle
    this.generations = new Map(); // key -> token; bumped on cancel so stale attempts cannot reschedule
  }

  isPending(key) {
    return this.timers.has(key);
  }

  size() {
    return this.timers.size;
  }

  /**
   * Schedule `task` for `key` after backoff for `attempt` (1-based).
   * `task()` resolves to 'blocked' to request another attempt, anything else to finish.
   * @returns {boolean} true if a retry was scheduled
   */
  schedule(key, attempt, task) {
    if (!key || typeof task !== 'function') return false;
    if (this.timers.has(key)) return false;
    if (attempt > this.maxAttempts) {
      this.onGiveUp(key, attempt - 1);
      return false;
    }
    const generation = (this.generations.get(key) || 0) + 1;
    this.generations.set(key, generation);
    const delayMs = computeRetryDelayMs(attempt, this.random);
    const handle = this.setTimeoutFn(async () => {
      this.timers.delete(key);
      if (this.generations.get(key) !== generation) return; // cancelled while waiting
      let outcome = 'done';
      try {
        outcome = await task();
      } catch {
        outcome = 'done'; // errors end the retry chain; callers log their own sanitized reason
      }
      if (outcome === 'blocked' && this.generations.get(key) === generation) {
        this.schedule(key, attempt + 1, task);
      }
    }, delayMs);
    handle?.unref?.();
    this.timers.set(key, handle);
    return true;
  }

  cancel(key) {
    const handle = this.timers.get(key);
    if (handle !== undefined) this.clearTimeoutFn(handle);
    this.timers.delete(key);
    this.generations.set(key, (this.generations.get(key) || 0) + 1);
  }

  cancelAll() {
    for (const key of Array.from(this.timers.keys())) this.cancel(key);
  }
}

module.exports = { LeaseRetryScheduler, computeRetryDelayMs, BASE_DELAY_MS, MAX_DELAY_MS, DEFAULT_MAX_ATTEMPTS };
