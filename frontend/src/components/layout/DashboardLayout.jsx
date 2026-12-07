import React, { useState, useEffect, useCallback } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import PWAInstallBanner from '../common/PWAInstallBanner';
import { Menu } from 'lucide-react';
import { healthAPI } from '../../services/api';
import { sseManager } from '../../services/sseManager';
import { useAuth } from '../../context/AuthContext';

export default function DashboardLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [serverStatus, setServerStatus] = useState('checking');
  const { user } = useAuth();
  const location = useLocation();
  // Conversations is a full-height workspace on mobile/tablet: the page never scrolls, its panels do
  const isWorkspace = location.pathname.startsWith('/conversations');
  const openSidebar = useCallback(() => setSidebarOpen(true), []);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  useEffect(() => {
    if (!isWorkspace) return undefined;
    document.documentElement.classList.add('app-workspace-lock');
    return () => document.documentElement.classList.remove('app-workspace-lock');
  }, [isWorkspace]);

  useEffect(() => {
    let mounted = true;
    let pollTimer = null;
    let abortCtrl = null;

    async function checkBackend(isInitial = false) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (mounted) setServerStatus('offline');
        return;
      }
      if (abortCtrl) abortCtrl.abort();
      abortCtrl = new AbortController();
      try {
        // Routine check uses the lightweight readiness probe (one ping + cached schema), not full /health
        const data = await healthAPI.ready({ signal: abortCtrl.signal });
        if (!mounted) return;
        const ok = data.status === 'ok' || data.status === 'ready';
        setServerStatus(ok ? 'online' : 'warning');
      } catch (err) {
        if (err?.code === 'ERR_CANCELED') return;
        if (mounted) setServerStatus('offline');
      }
    }

    const startPolling = () => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        // Live SSE stream already proves the server is reachable: skip redundant polling
        if (document.visibilityState === 'visible' && sseManager.getStatus() !== 'connected') {
          checkBackend(false);
        }
      }, 45000);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkBackend(false);
      }
    };
    const handleOnline = () => checkBackend(false);
    const handleOffline = () => {
      if (mounted) setServerStatus('offline');
    };

    checkBackend(true);
    startPolling();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      mounted = false;
      if (pollTimer) clearInterval(pollTimer);
      if (abortCtrl) abortCtrl.abort();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return (
    <div className={`min-h-screen bg-[#F0F2F5] flex flex-col antialiased selection:bg-emerald-200 ${isWorkspace ? 'app-workspace' : ''}`}>
      {/* PWA Smart Install Banner */}
      <PWAInstallBanner />

      {/* Sidebar */}
      <Sidebar isOpen={sidebarOpen} onClose={closeSidebar} />

      {/* Main Content Area */}
      <div className={`lg:pl-64 flex flex-col flex-1 min-w-0 ${isWorkspace ? 'min-h-0' : ''}`}>
        {/* Top Header (safe-area top inset is applied here, once). On mobile conversations the page renders its own compact header */}
        <header
          className={`sticky top-0 z-30 h-[calc(4rem+env(safe-area-inset-top,0px))] pt-[env(safe-area-inset-top,0px)] bg-white border-b border-gray-200 px-3 sm:px-6 flex items-center justify-between shadow-2xs ${
            isWorkspace ? 'max-lg:hidden' : ''
          }`}
        >
          <div className="flex items-center gap-2 sm:gap-3">
            <button
              onClick={openSidebar}
              className="lg:hidden min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-gray-600 hover:bg-gray-100 active:bg-gray-200 transition-colors cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            {/* System Status Pill */}
            <div className="flex items-center gap-1.5 sm:gap-2 px-2.5 py-1 rounded-full text-[11px] sm:text-xs font-medium border bg-gray-50 border-gray-200">
              <span
                className={`w-2 h-2 rounded-full ${
                  serverStatus === 'online'
                    ? 'bg-emerald-500 animate-pulse'
                    : serverStatus === 'offline'
                    ? 'bg-rose-500'
                    : 'bg-amber-500'
                }`}
              />
              <span className="text-gray-700 capitalize">
                {serverStatus === 'online' ? 'Online' : serverStatus}
              </span>
            </div>

            {/* Admin identity badge */}
            <div className="flex items-center gap-2 pl-2 sm:pl-3 border-l border-gray-200">
              <div className="w-8 h-8 rounded-full bg-[#075E54] text-white flex items-center justify-center font-bold text-xs shrink-0">
                {user?.username?.charAt(0).toUpperCase() || 'A'}
              </div>
              <div className="hidden md:block text-left">
                <span className="block text-xs font-semibold text-gray-900 leading-tight">
                  {user?.username || 'admin'}
                </span>
                <span className="text-[10px] text-emerald-700 font-medium">
                  Administrator
                </span>
              </div>
            </div>
          </div>
        </header>

        {/* Page Content Container */}
        <main
          className={`flex-1 p-3.5 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto min-w-0 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] ${
            isWorkspace ? 'app-workspace-main flex flex-col' : ''
          }`}
        >
          <Outlet context={{ openSidebar }} />
        </main>
      </div>
    </div>
  );
}
