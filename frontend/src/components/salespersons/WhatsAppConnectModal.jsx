import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  QrCode,
  RefreshCw,
  PowerOff,
  AlertCircle,
  CheckCircle2,
  Clock,
  Sparkles,
  Smartphone,
  Wifi,
  WifiOff,
  Info,
} from 'lucide-react';
import QRCode from 'qrcode';
import { whatsappAPI, salespersonsAPI } from '../../services/api';
import { sseManager } from '../../services/sseManager';
import ConnectionStatusBadge from './ConnectionStatusBadge';

export default function WhatsAppConnectModal({
  isOpen,
  salesperson,
  onClose,
  onStatusChange,
}) {
  const [status, setStatus] = useState('Initializing');
  const [syncStatus, setSyncStatus] = useState('Waiting for device pairing');
  const [syncProgress, setSyncProgress] = useState(null);
  const [durability, setDurability] = useState({
    transportConnected: false,
    credentialsPersisted: false,
    durablyPaired: false,
    historySyncCompleted: false,
    historyCoverage: null,
  });
  const [qrCodeData, setQrCodeData] = useState(null);
  const [qrImageDataUrl, setQrImageDataUrl] = useState(null);
  const [qrExpiresAt, setQrExpiresAt] = useState(null);
  const [timeLeft, setTimeLeft] = useState(null);
  const [isDemo, setIsDemo] = useState(false);
  const [providerName, setProviderName] = useState('baileys');
  const [supportsRefresh, setSupportsRefresh] = useState(true);
  const [error, setError] = useState(null);
  // Monitoring authorization gate: no socket starts until the account owner's permission is recorded.
  const [localAuthorized, setLocalAuthorized] = useState(false);
  const [authConfirmed, setAuthConfirmed] = useState(false);
  const [authBasis, setAuthBasis] = useState('');
  const [authSaving, setAuthSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const pollIntervalRef = useRef(null);
  const inFlightPollRef = useRef(false);
  const abortControllerRef = useRef(null);
  const latestQrTimestampRef = useRef(0);
  const statusRef = useRef(status);
  const salespersonId = salesperson?.id;

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const applyConnectionPayload = (data) => {
    if (!data) return;
    if (data.status) setStatus(data.status);
    if (data.syncStatus) setSyncStatus(data.syncStatus);
    if (data.syncProgress) setSyncProgress(data.syncProgress);

    setDurability((prev) => ({
      transportConnected:
        typeof data.transportConnected === 'boolean' ? data.transportConnected : prev.transportConnected,
      credentialsPersisted:
        typeof data.credentialsPersisted === 'boolean' ? data.credentialsPersisted : prev.credentialsPersisted,
      durablyPaired: typeof data.durablyPaired === 'boolean' ? data.durablyPaired : prev.durablyPaired,
      historySyncCompleted:
        typeof data.historySyncCompleted === 'boolean' ? data.historySyncCompleted : prev.historySyncCompleted,
      historyCoverage: data.historyCoverage || data.syncProgress?.historyCoverage || prev.historyCoverage,
    }));

    if (data.qrCode) {
      const expTs = data.qrExpiresAt ? new Date(data.qrExpiresAt).getTime() : Date.now() + 60000;
      if (expTs >= latestQrTimestampRef.current) {
        latestQrTimestampRef.current = expTs;
        setQrCodeData(data.qrCode);
        setQrExpiresAt(data.qrExpiresAt || null);
      }
    } else if (data.status === 'Connected' || data.status === 'Disconnected') {
      setQrCodeData(null);
      setQrExpiresAt(null);
    }

    if (data.status === 'Error' && data.message) {
      setError(data.message);
    }
    if (onStatusChange && data.status) {
      onStatusChange(salespersonId, data.status);
    }
  };

  // Initialize connection upon opening modal
  const startConnection = async () => {
    if (!salespersonId) return;
    try {
      setLoading(true);
      setError(null);
      setStatus('Initializing');
      latestQrTimestampRef.current = 0;

      const res = await whatsappAPI.connect(salespersonId);
      if (res.success && res.data) {
        setIsDemo(res.data.isDemo ?? false);
        setProviderName(res.data.provider || 'baileys');
        applyConnectionPayload(res.data);
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to initialize WhatsApp connection.';
      setError(msg);
      setStatus('Error');
    } finally {
      setLoading(false);
    }
  };

  // Bounded non-overlapping fallback poll (ONLY when shared SSE is unhealthy/disconnected)
  const checkStatusFallback = async () => {
    if (!salespersonId || inFlightPollRef.current) return;
    inFlightPollRef.current = true;
    try {
      if (abortControllerRef.current) abortControllerRef.current.abort();
      abortControllerRef.current = new AbortController();
      const res = await whatsappAPI.getStatus(salespersonId, {
        signal: abortControllerRef.current.signal,
      });
      if (res.success && res.data) {
        setIsDemo(res.data.isDemo ?? false);
        setProviderName(res.data.provider || 'baileys');
        setSupportsRefresh(res.data.supportsQRRefresh ?? true);
        applyConnectionPayload(res.data);
      }
    } catch (err) {
      if (err?.code !== 'ERR_CANCELED') {
        console.warn('Status fallback check notice:', err.message);
      }
    } finally {
      inFlightPollRef.current = false;
    }
  };

  // Convert QR text payload to rendered Image Data URL
  useEffect(() => {
    if (!qrCodeData) {
      setQrImageDataUrl(null);
      return;
    }

    QRCode.toDataURL(qrCodeData, {
      width: 256,
      margin: 2,
      color: {
        dark: '#075E54', // WhatsApp Deep Green
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    })
      .then((url) => setQrImageDataUrl(url))
      .catch((err) => {
        console.error('Failed to generate QR code canvas:', err);
      });
  }, [qrCodeData]);

  // Expiration countdown timer
  useEffect(() => {
    if (!qrExpiresAt) {
      setTimeLeft(null);
      return;
    }

    const updateTimer = () => {
      const diffMs = new Date(qrExpiresAt).getTime() - Date.now();
      const seconds = Math.max(0, Math.floor(diffMs / 1000));
      setTimeLeft(seconds);

      if (seconds <= 0 && status === 'Waiting for QR Scan') {
        setStatus('QR Expired');
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [qrExpiresAt, status]);

  // Shared SSE subscription + bounded fallback polling (no duplicate EventSource or 1.2s polling!)
  useEffect(() => {
    if (!isOpen || !salespersonId) return;
    // Unauthorized accounts see the authorization panel instead; nothing connects until it is recorded.
    if (!(localAuthorized || salesperson?.monitoring_authorized_at)) return;

    startConnection();

    const syncFallbackTimer = () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
      // Run slow 4000ms fallback polling ONLY when shared SSE stream is not connected
      if (sseManager.getStatus() !== 'connected' && document.visibilityState === 'visible') {
        pollIntervalRef.current = setInterval(() => {
          if (sseManager.getStatus() !== 'connected' && document.visibilityState === 'visible') {
            checkStatusFallback();
          }
        }, 4000);
      }
    };

    const unsubSSE = sseManager.subscribe((data) => {
      if (!data) return;
      if (data.type === 'reconcile_needed') {
        checkStatusFallback();
        return;
      }
      if (data.salespersonId === salespersonId) {
        if (data.type === 'connection_status') {
          applyConnectionPayload(data);
        } else if (data.type === 'sync_progress') {
          setSyncStatus(data.status);
          if (data.progress) setSyncProgress(data.progress);
          setDurability((prev) => ({
            ...prev,
            historySyncCompleted:
              typeof data.historySyncCompleted === 'boolean'
                ? data.historySyncCompleted
                : prev.historySyncCompleted,
            historyCoverage: data.historyCoverage || data.progress?.historyCoverage || prev.historyCoverage,
          }));
        }
      }
    });

    const unsubStatus = sseManager.subscribeStatus(() => {
      syncFallbackTimer();
    });

    const onVisibility = () => syncFallbackTimer();
    document.addEventListener('visibilitychange', onVisibility);
    syncFallbackTimer();

    return () => {
      unsubSSE();
      unsubStatus();
      document.removeEventListener('visibilitychange', onVisibility);
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [isOpen, salespersonId, localAuthorized]);

  if (!isOpen || !salesperson) return null;

  const isAuthorized = Boolean(localAuthorized || salesperson.monitoring_authorized_at);

  // Records the owner's authorization (server-side, audited), then starts the connection.
  const recordAuthorizationAndConnect = async () => {
    try {
      setAuthSaving(true);
      setError(null);
      const res = await salespersonsAPI.setMonitoringAuthorization(salesperson.id, {
        authorized: true,
        basis: authBasis.trim(),
      });
      if (!res.success) throw new Error(res.message || 'Could not record authorization.');
      // Setting localAuthorized re-runs the connect effect, which starts the connection and its subscriptions.
      setLocalAuthorized(true);
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Could not record authorization.');
    } finally {
      setAuthSaving(false);
    }
  };

  if (!isAuthorized) {
    const canSubmit = authConfirmed && authBasis.trim().length >= 10 && !authSaving;
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs">
        <div className="bg-white rounded-2xl shadow-2xl border border-gray-200/90 w-full max-w-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-gray-900">Monitoring authorization required</h3>
            <button type="button" onClick={onClose} aria-label="Close" className="p-1 text-gray-500 hover:text-gray-800">
              <X className="w-5 h-5" />
            </button>
          </div>
          <p className="text-sm text-gray-600">
            Monitoring this WhatsApp account needs the account owner's permission. Record how that permission was given
            before connecting. Nothing is connected until this is recorded.
          </p>
          <label className="flex items-start gap-2 text-sm text-gray-800">
            <input
              type="checkbox"
              className="mt-1"
              checked={authConfirmed}
              onChange={(e) => setAuthConfirmed(e.target.checked)}
            />
            <span>The account owner has authorized monitoring of this WhatsApp account.</span>
          </label>
          <textarea
            value={authBasis}
            onChange={(e) => setAuthBasis(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="How and when permission was given (10-500 characters)"
            className="w-full border border-gray-300 rounded-lg p-2 text-sm"
          />
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="px-3 py-2 text-sm rounded-lg border border-gray-300">
              Cancel
            </button>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={recordAuthorizationAndConnect}
              className="px-3 py-2 text-sm rounded-lg bg-[#075E54] text-white disabled:opacity-50"
            >
              {authSaving ? 'Recording...' : 'Record and connect'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Handle QR Refresh
  const handleRefreshQR = async () => {
    try {
      setRefreshing(true);
      setError(null);
      const res = await whatsappAPI.refreshQR(salesperson.id);
      if (res.success && res.data) {
        setStatus(res.data.status);
        if (res.data.qrCode) {
          setQrCodeData(res.data.qrCode);
          setQrExpiresAt(res.data.qrExpiresAt);
        }
        if (onStatusChange) onStatusChange(salesperson.id, res.data.status);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to refresh QR code.');
    } finally {
      setRefreshing(false);
    }
  };

  // Handle Disconnect
  const handleDisconnect = async () => {
    try {
      setDisconnecting(true);
      setError(null);
      const res = await whatsappAPI.disconnect(salesperson.id);
      if (res.success) {
        setStatus('Disconnected');
        setQrCodeData(null);
        setQrExpiresAt(null);
        setSyncStatus('Disconnected');
        setSyncProgress(null);
        if (onStatusChange) onStatusChange(salesperson.id, 'Disconnected');
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to disconnect session.');
    } finally {
      setDisconnecting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs animate-fadeIn">
      <div className="bg-white rounded-2xl shadow-2xl border border-gray-200/90 w-full max-w-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="h-16 px-4 sm:px-6 bg-[#075E54] text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-white/10 text-[#25D366] shrink-0">
              <QrCode className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                  WhatsApp Device Pairing
                </h2>
                <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-emerald-500 text-white hidden sm:flex items-center gap-1 shrink-0">
                  <Wifi className="w-2.5 h-2.5" />
                  WhatsApp Web
                </span>
              </div>
              <p className="text-xs text-emerald-200 truncate">
                {salesperson.name} • {salesperson.phone_number}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center -mr-2 rounded-lg text-emerald-100 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            aria-label="Close dialog"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-4 sm:space-y-6">
          {/* Error alert */}
          {error && (
            <div className="p-3.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="flex-1 font-medium">{error}</div>
            </div>
          )}

          {/* Grid Layout: Left QR Area, Right Instructions & Telemetry */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-6 items-center">
            {/* Left Column: QR Code Display Area */}
            <div className="flex flex-col items-center justify-center p-4 sm:p-6 bg-gray-50 rounded-2xl border border-gray-200 text-center relative w-full">
              {/* QR Container */}
              <div className="relative w-full max-w-[240px] sm:max-w-[260px] aspect-square bg-white rounded-xl shadow-inner border border-gray-200 flex items-center justify-center p-3 overflow-hidden">
                {status === 'Connected' ? (
                  <div className="flex flex-col items-center p-4 text-emerald-700">
                    <CheckCircle2 className="w-14 h-14 text-[#25D366] mb-2" />
                    <p className="text-sm font-bold text-gray-900">Device Connected</p>
                    <p className="text-xs text-gray-500 mt-1">
                      WhatsApp monitoring session is active.
                    </p>
                  </div>
                ) : status === 'QR Expired' ? (
                  <div className="flex flex-col items-center p-4">
                    <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mb-2">
                      <Clock className="w-6 h-6" />
                    </div>
                    <p className="text-xs font-bold text-gray-900">QR Code Expired</p>
                    <p className="text-[11px] text-gray-500 mt-1 mb-3">
                      Pairing codes expire after 60 seconds for security.
                    </p>
                    <button
                      onClick={handleRefreshQR}
                      disabled={refreshing}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#075E54] text-white text-xs font-semibold hover:bg-[#128C7E] transition-all min-h-[44px] cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                      <span>Refresh QR Code</span>
                    </button>
                  </div>
                ) : status === 'Disconnected' ? (
                  <div className="flex flex-col items-center p-4 text-gray-500">
                    <WifiOff className="w-12 h-12 text-gray-400 mb-2" />
                    <p className="text-xs font-bold text-gray-900">Session Disconnected</p>
                    <p className="text-[11px] text-gray-500 mt-1 mb-3">
                      Device is not linked to monitor.
                    </p>
                    <button
                      onClick={startConnection}
                      disabled={loading}
                      className="px-4 py-2 rounded-lg bg-[#075E54] text-white text-xs font-semibold hover:bg-[#128C7E] transition-all min-h-[44px] cursor-pointer"
                    >
                      Reconnect
                    </button>
                  </div>
                ) : qrImageDataUrl ? (
                  <div className="relative flex flex-col items-center justify-center w-full h-full">
                    <img
                      src={qrImageDataUrl}
                      alt="WhatsApp Device Pairing QR Code"
                      className="w-full h-full object-contain p-1"
                    />
                    <span className="absolute bottom-1 bg-[#075E54]/90 text-white text-[9px] uppercase tracking-wider font-bold px-2 py-0.5 rounded shadow-sm flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#25D366] animate-pulse"></span>
                      Scan via WhatsApp
                    </span>
                  </div>
                ) : loading || status === 'Initializing' || status === 'Connecting' || status === 'Waiting for QR Scan' ? (
                  <div className="flex flex-col items-center gap-3 p-4">
                    <div className="w-10 h-10 border-3 border-emerald-200 border-t-[#075E54] rounded-full animate-spin" />
                    <p className="text-xs font-semibold text-gray-700">Connecting to WhatsApp Web...</p>
                    <span className="text-[10px] text-gray-500 text-center max-w-[200px]">
                      Establishing secure session and generating pairing QR code
                    </span>
                  </div>
                ) : status === 'Error' ? (
                  <div className="flex flex-col items-center p-4 text-rose-600">
                    <AlertCircle className="w-12 h-12 mb-2 text-rose-500" />
                    <p className="text-xs font-bold text-gray-900">Connection Error</p>
                    <p className="text-[11px] text-gray-500 mt-1 mb-3 text-center">
                      Unable to establish WhatsApp Web socket handshake.
                    </p>
                    <button
                      onClick={startConnection}
                      disabled={loading}
                      className="px-4 py-2 rounded-lg bg-[#075E54] text-white text-xs font-semibold hover:bg-[#128C7E] transition-all min-h-[44px] cursor-pointer"
                    >
                      Retry Connection
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col items-center p-4 text-gray-400">
                    <QrCode className="w-12 h-12 mb-2 text-gray-300" />
                    <p className="text-xs font-medium text-gray-600">Awaiting QR Generation</p>
                    <button
                      onClick={handleRefreshQR}
                      disabled={refreshing}
                      className="mt-2 px-3 py-2 text-xs text-[#075E54] hover:underline cursor-pointer min-h-[44px]"
                    >
                      Click to Request QR
                    </button>
                  </div>
                )}
              </div>

              {/* Countdown badge */}
              {status === 'Waiting for QR Scan' && timeLeft !== null && (
                <div className="mt-3 flex items-center gap-1.5 text-xs font-semibold text-gray-600 bg-white px-3 py-1 rounded-full border border-gray-200 shadow-xs">
                  <Clock className="w-3.5 h-3.5 text-amber-600" />
                  <span>Expires in: {timeLeft}s</span>
                </div>
              )}
            </div>

            {/* Right Column: Steps & Instructions */}
            <div className="space-y-4">
              {/* Status Header Box */}
              <div className="p-3.5 sm:p-4 rounded-xl bg-gray-50 border border-gray-200/80 space-y-3">
                <div>
                  <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider block mb-1">
                    Connection State
                  </span>
                  <div className="flex items-center justify-between">
                    <ConnectionStatusBadge status={status} />
                    <span className="text-xs text-gray-500 font-medium">
                      Service: WhatsApp Web
                    </span>
                  </div>
                </div>

                {/* Sync Progress & Durability Telemetry */}
                <div className="pt-2 border-t border-gray-200/60 text-xs space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className={`px-2 py-0.5 rounded-full font-semibold border ${durability.transportConnected ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-gray-100 text-gray-500 border-gray-200'}`}>
                      Transport: {durability.transportConnected ? 'Up' : 'Pending'}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full font-semibold border ${durability.credentialsPersisted ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-gray-100 text-gray-500 border-gray-200'}`}>
                      Auth Saved: {durability.credentialsPersisted ? 'Yes' : 'Pending'}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full font-semibold border ${durability.durablyPaired ? 'bg-emerald-100 text-emerald-800 border-emerald-300' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                      {durability.durablyPaired ? 'Durably Paired' : 'Awaiting Durable Pair'}
                    </span>
                  </div>

                  {(status === 'Connected' || (syncStatus && syncStatus !== 'Waiting for device pairing')) && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-gray-700 gap-2">
                        <span className="font-semibold flex items-center gap-1.5">
                          <Sparkles className={`w-3.5 h-3.5 ${durability.historySyncCompleted ? 'text-emerald-600' : 'text-amber-500 animate-pulse'}`} />
                          <span>History Sync (72h)</span>
                        </span>
                        <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200 truncate">
                          {syncStatus}
                        </span>
                      </div>
                      {syncProgress && (
                        <div className="text-[11px] text-gray-500 flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <span>Saved: {syncProgress.messagesSaved ?? syncProgress.messagesProcessed ?? 0}</span>
                          <span>Contacts: {syncProgress.customersDiscovered || 0}</span>
                          <span>Coverage: {durability.historyCoverage || (durability.historySyncCompleted ? 'complete' : 'partial')}</span>
                        </div>
                      )}
                      {syncProgress?.overflow && (
                        <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                          Queue backpressure occurred ({syncProgress.droppedMessages || 0} older message(s) omitted; partial coverage).
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Instructions List */}
              <div className="space-y-2.5">
                <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                  <Smartphone className="w-4 h-4 text-[#075E54]" />
                  <span>Device Linking Instructions</span>
                </h4>

                <ol className="text-xs text-gray-600 space-y-2 pl-1">
                  <li className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-[#075E54] text-white font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                      1
                    </span>
                    <span>
                      Open <strong>WhatsApp</strong> or <strong>WhatsApp Business</strong> on salesperson's phone.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-[#075E54] text-white font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                      2
                    </span>
                    <span>
                      Tap <strong>Settings</strong> (iOS) or <strong>Menu (⋮)</strong> (Android) → <strong>Linked Devices</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-[#075E54] text-white font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                      3
                    </span>
                    <span>
                      Tap <strong>Link a Device</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-[#075E54] text-white font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                      4
                    </span>
                    <span>
                      Point phone's camera at the QR code displayed on this screen.
                    </span>
                  </li>
                </ol>
              </div>

              {/* Refresh / Actions */}
              <div className="pt-2 flex items-center gap-2">
                {supportsRefresh && (
                  <button
                    type="button"
                    onClick={handleRefreshQR}
                    disabled={refreshing || loading}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg border border-gray-300 text-gray-700 text-xs font-semibold hover:bg-gray-50 active:bg-gray-100 transition-colors disabled:opacity-50 min-h-[44px] cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                    <span>Refresh QR Code</span>
                  </button>
                )}

                {status !== 'Disconnected' && status !== 'Not Connected' && (
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    disabled={disconnecting}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-semibold hover:bg-rose-100 active:bg-rose-200 transition-colors disabled:opacity-50 min-h-[44px] cursor-pointer"
                  >
                    <PowerOff className="w-3.5 h-3.5" />
                    <span>Disconnect</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-3 sm:p-4 bg-gray-50 border-t border-gray-100 flex flex-col sm:flex-row items-center justify-between gap-2.5 text-xs text-gray-500 shrink-0">
          <div className="flex items-center gap-1.5 text-center sm:text-left">
            <Info className="w-3.5 h-3.5 text-gray-400 shrink-0" />
            <span>Secure connection • Read-only chat monitoring</span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto px-4 py-2.5 rounded-lg bg-gray-200 text-gray-700 font-semibold hover:bg-gray-300 active:bg-gray-400 transition-colors cursor-pointer min-h-[44px]"
          >
            Close Window
          </button>
        </div>
      </div>
    </div>
  );
}
