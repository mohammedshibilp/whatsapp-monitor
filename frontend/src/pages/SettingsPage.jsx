import React, { useState } from 'react';
import { Shield, User, KeyRound, CheckCircle2, AlertCircle, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { authAPI } from '../services/api';

export default function SettingsPage() {
  const { user } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const handlePasswordChange = async (e) => {
    e.preventDefault();
    setFeedback(null);

    if (!currentPassword) {
      setFeedback({ type: 'error', message: 'Current password is required.' });
      return;
    }
    if (newPassword.length < 10) {
      setFeedback({ type: 'error', message: 'New password must be at least 10 characters long.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setFeedback({ type: 'error', message: 'New password and confirmation do not match.' });
      return;
    }

    try {
      setSaving(true);
      const res = await authAPI.changePassword({ currentPassword, newPassword });
      setFeedback({ type: 'success', message: res.message || 'Password updated successfully.' });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err.response?.data?.message || 'Failed to update administrator password.',
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Header */}
      <div className="bg-white rounded-xl border border-gray-200/80 p-4 sm:p-6 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg sm:text-xl font-bold text-gray-900">Settings</h1>
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
              Admin Exclusive
            </span>
          </div>
          <p className="text-xs sm:text-sm text-gray-500 mt-1">
            Administrator profile and account settings.
          </p>
        </div>
      </div>

      {/* Admin Profile Section */}
      <div className="bg-white rounded-xl border border-gray-200/80 p-4 sm:p-6 shadow-2xs space-y-4">
        <div className="flex items-center gap-3 pb-4 border-b border-gray-100">
          <div className="p-2.5 rounded-lg bg-emerald-50 text-[#075E54]">
            <User className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-gray-900">Administrator Account</h3>
            <p className="text-xs text-gray-500">Current authenticated administrator credentials</p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 text-xs">
          <div className="p-3.5 rounded-lg bg-gray-50 border border-gray-200/60">
            <span className="text-gray-400 block mb-1">Username</span>
            <span className="font-semibold text-gray-900 font-mono text-sm">{user?.username || 'admin'}</span>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 border border-gray-200/60">
            <span className="text-gray-400 block mb-1">Email Address</span>
            <span className="font-semibold text-gray-900 text-sm truncate block">{user?.email || 'admin@whatsappmonitor.local'}</span>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 border border-gray-200/60">
            <span className="text-gray-400 block mb-1">Assigned Role</span>
            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 uppercase tracking-wider text-[11px]">
              <Shield className="w-3.5 h-3.5" />
              {user?.role || 'admin'}
            </span>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 border border-gray-200/60">
            <span className="text-gray-400 block mb-1">Session Status</span>
            <span className="font-semibold text-gray-700">
              {user?.lastLogin ? new Date(user.lastLogin).toLocaleString() : 'Active Authenticated Session'}
            </span>
          </div>
        </div>
      </div>

      {/* Password Rotation Form */}
      <div className="bg-white rounded-xl border border-gray-200/80 p-4 sm:p-6 shadow-2xs space-y-4">
        <div className="flex items-center justify-between pb-4 border-b border-gray-100">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-emerald-50 text-[#075E54]">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-gray-900">Change Administrator Password</h3>
              <p className="text-xs text-gray-500">Rotate your password regularly (minimum 10 characters)</p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowPasswords((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-500 hover:text-gray-800 px-2.5 py-1.5 rounded-lg hover:bg-gray-100 min-h-[36px] cursor-pointer"
          >
            {showPasswords ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>{showPasswords ? 'Hide' : 'Show'}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`p-3 rounded-lg text-xs flex items-start gap-2.5 border ${
              feedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            )}
            <span className="font-medium">{feedback.message}</span>
          </div>
        )}

        <form onSubmit={handlePasswordChange} className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4 text-xs">
          <div>
            <label className="block font-semibold text-gray-700 mb-1.5">Current Password</label>
            <input
              type={showPasswords ? 'text' : 'password'}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="Enter current password"
              autoComplete="current-password"
              disabled={saving}
              className="w-full px-3 py-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:ring-2 focus:ring-[#075E54] focus:border-[#075E54] min-h-[44px]"
            />
          </div>

          <div>
            <label className="block font-semibold text-gray-700 mb-1.5">New Password (10+ chars)</label>
            <input
              type={showPasswords ? 'text' : 'password'}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Enter strong password"
              autoComplete="new-password"
              disabled={saving}
              className="w-full px-3 py-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:ring-2 focus:ring-[#075E54] focus:border-[#075E54] min-h-[44px]"
            />
          </div>

          <div>
            <label className="block font-semibold text-gray-700 mb-1.5">Confirm New Password</label>
            <input
              type={showPasswords ? 'text' : 'password'}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Re-enter new password"
              autoComplete="new-password"
              disabled={saving}
              className="w-full px-3 py-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:ring-2 focus:ring-[#075E54] focus:border-[#075E54] min-h-[44px]"
            />
          </div>

          <div className="sm:col-span-3 flex justify-end pt-1">
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-lg bg-[#075E54] hover:bg-[#128C7E] text-white text-xs font-semibold transition-colors disabled:opacity-60 min-h-[44px] cursor-pointer"
            >
              {saving ? 'Updating Password...' : 'Update Password'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
