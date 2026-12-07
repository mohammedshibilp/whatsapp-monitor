import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, AlertCircle } from 'lucide-react';
import { dashboardAPI } from '../services/api';

// Refresh interval for the overview cards. Values come from the database via /api/dashboard/overview.
const REFRESH_MS = 30000;

function StatCard({ card }) {
  const hasValue = card && card.value !== undefined && card.value !== null;
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm min-w-0">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{card?.label}</p>
      <p className="mt-2 text-3xl font-semibold text-gray-900" data-testid="dashboard-value">
        {hasValue ? card.value : '—'}
        {card?.activeOf !== undefined && card?.activeOf !== null && (
          <span className="ml-1 text-base font-normal text-gray-500">/ {card.activeOf} active</span>
        )}
      </p>
      <p className="mt-1 text-sm text-gray-600 truncate">{card?.change}</p>
      <p className="mt-1 text-xs text-gray-400">{card?.description}</p>
    </div>
  );
}

export default function DashboardPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await dashboardAPI.getOverview();
      if (res?.success && res.data) {
        setData(res.data);
        setUpdatedAt(new Date());
        setError(null);
      } else {
        setError('The dashboard could not be loaded.');
      }
    } catch (err) {
      setError(err?.response?.data?.message || 'Could not reach the server. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const overview = data?.overview || {};
  const cards = Object.values(overview);
  const isEmpty = !loading && !error && cards.length > 0 && cards.every((c) => !c?.value);

  return (
    <div className="p-4 md:p-6 space-y-4 overflow-y-auto h-full">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Dashboard</h1>
          <p className="text-sm text-gray-500">
            {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()}` : 'Live figures from the database'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => { setLoading(true); load(); }}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-300 px-3 py-2 text-sm min-h-[44px] hover:bg-gray-50"
          aria-label="Refresh dashboard"
        >
          <RefreshCw className="w-4 h-4" /> Refresh
        </button>
      </div>

      {loading && !data && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-32 rounded-xl bg-gray-100 animate-pulse" />
          ))}
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-red-800">
          <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">Dashboard unavailable</p>
            <p className="text-sm">{error}</p>
            <button type="button" onClick={() => { setLoading(true); load(); }} className="mt-2 text-sm underline min-h-[44px]">
              Try again
            </button>
          </div>
        </div>
      )}

      {isEmpty && (
        <p className="rounded-xl border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
          No salespersons or conversations yet. Add a salesperson and connect WhatsApp to start monitoring.
        </p>
      )}

      {cards.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {cards.map((card, idx) => (
            <StatCard key={card?.label || idx} card={card} />
          ))}
        </div>
      )}
    </div>
  );
}
