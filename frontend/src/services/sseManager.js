import { whatsappAPI } from './api';

const MAX_SEEN_EVENT_IDS = 2000;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;

/**
 * Shared Authenticated Single-Connection SSE Manager per browser tab.
 * Eliminates duplicate EventSource streams across pages and modals, handles bounded jittered reconnects,
 * short-lived ticket refreshes, offline/online transitions, visibility reconciliation, and event deduplication.
 */
class SharedSSEManager {
  constructor() {
    this.eventSource = null;
    this.status = 'idle'; // 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'unauthorized'
    this.listeners = new Set();
    this.statusListeners = new Set();
    this.reconnectTimer = null;
    this.connectPromise = null;
    this.reconnectAttempts = 0;
    this.seenEventOrder = [];
    this.seenEventSet = new Set();
    this.hasConnectedOnce = false;
    // Last stable event ID seen on this stream. Sent on reconnect so the server can replay what was missed.
    this.lastEventId = null;
    this.activeLifecycleBound = false;

    this.metrics = {
      connectionsOpened: 0,
      connectionsClosed: 0,
      reconnectAttempts: 0,
      eventsReceived: 0,
      duplicatesIgnored: 0,
      reconciliationsTriggered: 0,
    };

    this._onOnline = () => {
      if (this.listeners.size > 0 && localStorage.getItem('wm_auth_token')) {
        this.reconnectAttempts = 0;
        this._emitReconcile('online');
        this.connect({ force: true });
      }
    };

    this._onOffline = () => {
      this._setStatus('offline');
      this._teardownSocket();
    };

    this._onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState !== 'visible' || !localStorage.getItem('wm_auth_token')) return;
      // Healthy stream: nothing to recover, so no reconnect and no refetch storm
      if (this.status === 'connected') return;
      this.reconnectAttempts = 0;
      this.connect({ force: true });
      this._emitReconcile('visibility');
    };

    this._onUnauthorized = () => {
      this.disconnect({ reason: 'unauthorized' });
    };
  }

  _bindGlobalEvents() {
    if (this.activeLifecycleBound || typeof window === 'undefined') return;
    this.activeLifecycleBound = true;
    window.addEventListener('online', this._onOnline);
    window.addEventListener('offline', this._onOffline);
    window.addEventListener('wm:auth-unauthorized', this._onUnauthorized);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
  }

  _unbindGlobalEvents() {
    if (!this.activeLifecycleBound || typeof window === 'undefined') return;
    this.activeLifecycleBound = false;
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('offline', this._onOffline);
    window.removeEventListener('wm:auth-unauthorized', this._onUnauthorized);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
  }

  _setStatus(nextStatus) {
    if (this.status === nextStatus) return;
    this.status = nextStatus;
    for (const cb of this.statusListeners) {
      try {
        cb(nextStatus);
      } catch {
        // Isolate subscriber error
      }
    }
  }

  _emitReconcile(reason) {
    this.metrics.reconciliationsTriggered++;
    this._dispatchPayload({
      type: 'reconcile_needed',
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  _markSeen(eventId) {
    if (!eventId) return false;
    if (this.seenEventSet.has(eventId)) return true;
    this.seenEventSet.add(eventId);
    this.seenEventOrder.push(eventId);
    if (this.seenEventOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventOrder.shift();
      this.seenEventSet.delete(oldest);
    }
    return false;
  }

  _dispatchPayload(payload) {
    if (!payload) return;

    if (payload.eventId && this._markSeen(payload.eventId)) {
      this.metrics.duplicatesIgnored++;
      return;
    }

    if (payload.type === 'reconcile_required') {
      // The server could not prove continuity. Start from a clean position; the refetch covers what was missed.
      this.lastEventId = null;
      this._emitReconcile(payload.reason || 'server_backpressure');
      return;
    }

    this.metrics.eventsReceived++;
    for (const cb of this.listeners) {
      try {
        cb(payload);
      } catch {
        // Isolate subscriber error
      }
    }
  }

  _teardownSocket() {
    if (this.eventSource) {
      try {
        this.eventSource.close();
        this.metrics.connectionsClosed++;
      } catch {
        // Ignore close error
      }
      this.eventSource = null;
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.listeners.size === 0) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this._setStatus('offline');
      return;
    }
    if (!localStorage.getItem('wm_auth_token')) {
      this._setStatus('unauthorized');
      return;
    }

    this.reconnectAttempts++;
    this.metrics.reconnectAttempts++;
    const expDelay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(1.6, Math.min(this.reconnectAttempts, 6)));
    const jitter = expDelay * (0.2 * (Math.random() - 0.5));
    const delayMs = Math.max(500, Math.round(expDelay + jitter));

    this._setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  async connect({ force = false } = {}) {
    if (!localStorage.getItem('wm_auth_token')) {
      this._setStatus('unauthorized');
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this._setStatus('offline');
      return;
    }

    if (this.eventSource && !force) {
      return;
    }

    // A ticket request is already in flight: join it rather than issuing a second ticket
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this._bindGlobalEvents();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (force) {
      this._teardownSocket();
    }

    this._setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    this.connectPromise = (async () => {
      let ticket = null;
      try {
        const res = await whatsappAPI.getStreamTicket();
        if (res?.success && res?.ticket) {
          ticket = res.ticket;
        }
      } catch (err) {
        const statusCode = err?.response?.status;
        if (statusCode === 401 || statusCode === 403) {
          this.disconnect({ reason: 'unauthorized' });
          return;
        }
        this._scheduleReconnect();
        return;
      }

      if (!ticket || !localStorage.getItem('wm_auth_token')) {
        return;
      }

      // Close stale socket if any appeared while ticket request ran
      this._teardownSocket();

      const url = whatsappAPI.getLiveStreamUrl(ticket, this.lastEventId);
      const es = new EventSource(url);
      this.eventSource = es;
      this.metrics.connectionsOpened++;

      es.onopen = () => {
        if (this.eventSource !== es) return;
        const wasReconnect = this.hasConnectedOnce || this.reconnectAttempts > 0;
        this.hasConnectedOnce = true;
        this.reconnectAttempts = 0;
        this._setStatus('connected');
        if (wasReconnect) {
          this._emitReconcile('sse_reconnected');
        }
      };

      es.onmessage = (evt) => {
        if (this.eventSource !== es) return;
        try {
          if (evt.lastEventId) this.lastEventId = evt.lastEventId;
          const data = JSON.parse(evt.data);
          this._dispatchPayload(data);
        } catch {
          // Ignore malformed or comment heartbeat payloads
        }
      };

      es.onerror = () => {
        if (this.eventSource !== es) return;
        this._teardownSocket();
        this._scheduleReconnect();
      };
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  disconnect({ reason = 'manual' } = {}) {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._teardownSocket();
    this.reconnectAttempts = 0;
    this.hasConnectedOnce = false;
    this.lastEventId = null;
    this.seenEventOrder = [];
    this.seenEventSet.clear();
    if (reason === 'unauthorized') {
      this._setStatus('unauthorized');
    } else {
      this._setStatus('idle');
    }
    if (this.listeners.size === 0) {
      this._unbindGlobalEvents();
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    if (localStorage.getItem('wm_auth_token') && !this.eventSource && !this.connectPromise) {
      this.connect();
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeStatus(listener) {
    this.statusListeners.add(listener);
    try {
      listener(this.status);
    } catch {
      // Ignore error
    }
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getStatus() {
    return this.status;
  }

  getMetrics() {
    return {
      ...this.metrics,
      status: this.status,
      activeConnections: this.eventSource ? 1 : 0,
      subscriberCount: this.listeners.size,
    };
  }
}

export const sseManager = new SharedSSEManager();
export default sseManager;
