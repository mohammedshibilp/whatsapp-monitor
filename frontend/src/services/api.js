import axios from 'axios';

// No deployment host is baked into the bundle. Production sets VITE_API_BASE_URL at build time (Vercel env);
// otherwise requests stay same-origin and are rewritten by vercel.json (dev uses the Vite proxy).
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

// Derive SSE base from explicit override or active API_BASE_URL so same-origin staging/local builds never leak to production
const SSE_BASE_URL =
  import.meta.env.VITE_SSE_BASE_URL || API_BASE_URL;

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 20000,
});

// Supabase access token for the current session. AuthContext keeps it in sync with the Supabase client
// (sign-in, token refresh, sign-out). It is held in memory only, never in localStorage.
let accessToken = null;
export function setApiAccessToken(token) {
  accessToken = token || null;
}
export function hasApiAccessToken() {
  return Boolean(accessToken);
}

// In-flight GET request deduplication map (only shares un-aborted GET calls for current session)
const inFlightGets = new Map();
const mediaTicketCache = new Map(); // mediaId -> { ticket, expiresAt }
const MAX_MEDIA_TICKET_CACHE = 400;
const MEDIA_TICKET_TTL_MS = 4 * 60 * 1000;

const apiMetrics = {
  totalRequests: 0,
  deduplicatedGets: 0,
  abortedRequests: 0,
  mediaTicketCacheHits: 0,
};

// Salesperson IDs the server reported as missing/deleted. Requests for them are not repeated.
const unavailableSalespersonIds = new Set();
const SALESPERSON_SCOPED_PATH_RE = /\/(salespersons|whatsapp)\//;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Only URLs whose LAST path segment is the salesperson id count (e.g. /whatsapp/status/:id).
// Nested resources such as /salespersons/:id/customers/:cid return 404 for a missing customer,
// which must not mark the salesperson as unavailable.
function salespersonIdFromUrl(url) {
  if (!url || !SALESPERSON_SCOPED_PATH_RE.test(url)) return null;
  const path = url.split('?')[0].replace(/\/+$/, '');
  const last = path.slice(path.lastIndexOf('/') + 1);
  return UUID_RE.test(last) && last.length === 36 ? last.toLowerCase() : null;
}

export function isSalespersonUnavailable(id) {
  return Boolean(id) && unavailableSalespersonIds.has(String(id).toLowerCase());
}

export function getApiMetrics() {
  return { ...apiMetrics };
}

export function clearPrivateClientCaches() {
  inFlightGets.clear();
  mediaTicketCache.clear();
  unavailableSalespersonIds.clear();
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
    try {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_PRIVATE_CACHES' });
    } catch {
      // Ignore SW message errors
    }
  }
}

function buildGetKey(url, params) {
  const token = accessToken || '';
  const tokenTag = token ? token.slice(-10) : 'anon';
  const paramStr = params ? JSON.stringify(Object.entries(params).sort()) : '';
  return `${url}?${paramStr}::${tokenTag}`;
}

function dedupGet(url, config = {}) {
  // Never share requests that carry an individual AbortSignal
  if (config.signal || config.skipDedup) {
    apiMetrics.totalRequests++;
    return api.get(url, config).then((res) => res.data);
  }

  const key = buildGetKey(url, config.params);
  const existing = inFlightGets.get(key);
  if (existing) {
    apiMetrics.deduplicatedGets++;
    return existing;
  }

  apiMetrics.totalRequests++;
  const reqPromise = api
    .get(url, config)
    .then((res) => res.data)
    .finally(() => {
      if (inFlightGets.get(key) === reqPromise) {
        inFlightGets.delete(key);
      }
    });

  inFlightGets.set(key, reqPromise);
  return reqPromise;
}

// Request interceptor to attach JWT token to all outgoing requests
api.interceptors.request.use(
  (config) => {
    if (accessToken) {
      config.headers['Authorization'] = `Bearer ${accessToken}`;
    }
    // Known-missing salesperson: fail locally as a cancellation (callers already treat it as silent)
    const spId = salespersonIdFromUrl(config.url);
    if (spId && unavailableSalespersonIds.has(spId)) {
      const err = new Error('Salesperson is unavailable.');
      err.code = 'ERR_CANCELED';
      apiMetrics.abortedRequests++;
      return Promise.reject(err);
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor to catch 401 Unauthorized errors
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (axios.isCancel?.(error) || error?.code === 'ERR_CANCELED') {
      apiMetrics.abortedRequests++;
    }
    const status = error?.response?.status;
    if (status === 404 || status === 410) {
      const spId = salespersonIdFromUrl(error.config?.url);
      if (spId) unavailableSalespersonIds.add(spId);
    }
    if (error.response && error.response.status === 401) {
      clearPrivateClientCaches();
      accessToken = null;
      localStorage.removeItem('wm_user_data');
      window.dispatchEvent(new CustomEvent('wm:auth-unauthorized'));
      if (window.location.pathname !== '/login') {
        window.location.href = '/login?expired=1';
      }
    }
    return Promise.reject(error);
  }
);

// Username sign-in is POST /auth/login (the API resolves the linked Supabase account). Password reset and token
// refresh are Supabase Auth (see services/supabaseClient.js). The API confirms the administrator profile and
// revokes sessions on logout.
export const authAPI = {
  login: async (username, password) => {
    const res = await api.post('/auth/login', { username, password });
    return res.data;
  },
  getMe: async () => dedupGet('/auth/me'),
  logout: async () => {
    clearPrivateClientCaches();
    try {
      apiMetrics.totalRequests++;
      await api.post('/auth/logout');
    } catch {
      // Silently catch network failures during logout
    } finally {
      accessToken = null;
      localStorage.removeItem('wm_user_data');
    }
  },
};

export const dashboardAPI = {
  getOverview: async (config = {}) => dedupGet('/dashboard/overview', config),
};

export const salespersonsAPI = {
  getAll: async (params = {}, config = {}) => dedupGet('/salespersons', { params, ...config }),
  getById: async (id, config = {}) => dedupGet(`/salespersons/${id}`, config),
  create: async (data) => {
    apiMetrics.totalRequests++;
    const res = await api.post('/salespersons', data);
    return res.data;
  },
  update: async (id, data) => {
    apiMetrics.totalRequests++;
    const res = await api.patch(`/salespersons/${id}`, data);
    return res.data;
  },
  delete: async (id) => {
    apiMetrics.totalRequests++;
    const res = await api.delete(`/salespersons/${id}`);
    return res.data;
  },
  purge: async (id) => {
    apiMetrics.totalRequests++;
    const res = await api.delete(`/salespersons/${id}?purge=true`);
    return res.data;
  },
  setMonitoringAuthorization: async (id, data) => {
    apiMetrics.totalRequests++;
    const res = await api.post(`/salespersons/${id}/monitoring-authorization`, data);
    return res.data;
  },
  getCustomerConversation: async (salespersonId, customerId, config = {}) =>
    dedupGet(`/salespersons/${salespersonId}/customers/${customerId}/conversation`, config),
};

export const whatsappAPI = {
  connect: async (salespersonId) => {
    apiMetrics.totalRequests++;
    const res = await api.post(`/whatsapp/connect/${salespersonId}`);
    return res.data;
  },
  getStatus: async (salespersonId, config = {}) =>
    dedupGet(`/whatsapp/status/${salespersonId}`, config),
  getSyncStatus: async (salespersonId, config = {}) =>
    dedupGet(`/whatsapp/sync-status/${salespersonId}`, config),
  getQR: async (salespersonId, config = {}) =>
    dedupGet(`/whatsapp/qr/${salespersonId}`, config),
  refreshQR: async (salespersonId) => {
    apiMetrics.totalRequests++;
    const res = await api.post(`/whatsapp/refresh-qr/${salespersonId}`);
    return res.data;
  },
  disconnect: async (salespersonId) => {
    apiMetrics.totalRequests++;
    const res = await api.post(`/whatsapp/disconnect/${salespersonId}`);
    return res.data;
  },
  getStreamTicket: async () => {
    apiMetrics.totalRequests++;
    const res = await api.post('/whatsapp/live-stream/ticket');
    return res.data;
  },
  // lastEventId is passed as a query parameter because EventSource cannot set request headers on reconnect.
  getLiveStreamUrl: (ticket = null, lastEventId = null) => {
    const params = [];
    if (ticket) params.push(`ticket=${encodeURIComponent(ticket)}`);
    if (lastEventId) params.push(`lastEventId=${encodeURIComponent(lastEventId)}`);
    return `${SSE_BASE_URL}/whatsapp/live-stream${params.length ? `?${params.join('&')}` : ''}`;
  },
};

export const mediaAPI = {
  getTicket: async (mediaId) => {
    if (!mediaId) return null;
    const cached = mediaTicketCache.get(mediaId);
    if (cached && cached.expiresAt > Date.now()) {
      apiMetrics.mediaTicketCacheHits++;
      return { success: true, mediaId, ticket: cached.ticket };
    }
    apiMetrics.totalRequests++;
    const res = await api.post(`/media/${mediaId}/ticket`);
    if (res.data?.ticket) {
      if (mediaTicketCache.size >= MAX_MEDIA_TICKET_CACHE) {
        const oldestKey = mediaTicketCache.keys().next().value;
        mediaTicketCache.delete(oldestKey);
      }
      mediaTicketCache.set(mediaId, {
        ticket: res.data.ticket,
        expiresAt: Date.now() + MEDIA_TICKET_TTL_MS,
      });
    }
    return res.data;
  },
  // variant 'aac' asks for the browser-compatible voice-note copy (the original is never changed)
  getUrl: (mediaId, ticket = null, variant = null) => {
    const params = [];
    if (ticket) params.push(`ticket=${encodeURIComponent(ticket)}`);
    if (variant) params.push(`variant=${encodeURIComponent(variant)}`);
    return `${API_BASE_URL}/media/${mediaId}${params.length ? `?${params.join('&')}` : ''}`;
  },
  download: async (mediaId) => {
    apiMetrics.totalRequests++;
    const res = await api.get(`/media/${mediaId}`, { responseType: 'blob' });
    return res.data;
  },
};

export const healthAPI = {
  check: async (config = {}) => dedupGet('/health', config),
  live: async (config = {}) => dedupGet('/health/live', config),
  ready: async (config = {}) => dedupGet('/health/ready', config),
};

export const customersAPI = {
  getBySalesperson: async (salespersonId, params = {}, config = {}) =>
    dedupGet(`/salespersons/${salespersonId}/customers`, { params, ...config }),
  getById: async (customerId, config = {}) =>
    dedupGet(`/customers/${customerId}`, config),
  getConversations: async (customerId, config = {}) =>
    dedupGet(`/customers/${customerId}/conversations`, config),
};

export const conversationsAPI = {
  getMessages: async (conversationId, params = {}, config = {}) =>
    dedupGet(`/conversations/${conversationId}/messages`, { params, ...config }),
};

export default api;
