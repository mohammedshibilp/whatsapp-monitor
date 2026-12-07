import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { supabaseConfigured } from '../services/supabaseClient';
import {
  Lock,
  Mail,
  User,
  Eye,
  EyeOff,
  AlertCircle,
  ArrowRight,
  Info,
} from 'lucide-react';

const inputClass =
  'w-full pl-10 pr-4 py-2.5 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-[#075E54] focus:border-[#075E54] transition-all bg-gray-50/50 hover:bg-white min-h-[44px]';
const buttonClass =
  'w-full mt-2 py-3 px-4 rounded-lg bg-[#075E54] hover:bg-[#128C7E] active:scale-98 text-white text-sm font-semibold shadow-md shadow-emerald-950/10 flex items-center justify-center gap-2 transition-all disabled:opacity-70 disabled:cursor-not-allowed cursor-pointer min-h-[44px]';

export default function LoginPage() {
  // 'signin' | 'forgot' | 'reset' (reset is also entered automatically from an emailed recovery link)
  const [mode, setMode] = useState('signin');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const { login, isAuthenticated, recoveryMode, requestPasswordReset, completePasswordReset } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const from = location.state?.from?.pathname || '/salespersons';

  useEffect(() => {
    if (isAuthenticated) {
      navigate('/salespersons', { replace: true });
    }
  }, [isAuthenticated, navigate]);

  useEffect(() => {
    if (recoveryMode) {
      setMode('reset');
      setError('');
      setNotice('');
    }
  }, [recoveryMode]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('expired') === '1') {
      setError('Your session has expired. Please sign in again.');
    }
  }, [location]);

  const switchMode = (next) => {
    setMode(next);
    setError('');
    setNotice('');
  };

  const handleSignIn = async (e) => {
    e.preventDefault();
    setError('');
    if (!username.trim()) {
      setError('Username is required.');
      return;
    }
    if (username.trim().length < 3) {
      setError('Username must be at least 3 characters.');
      return;
    }
    if (!password) {
      setError('Password is required.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    try {
      setSubmitting(true);
      await login(username.trim(), password);
      navigate(from, { replace: true });
    } catch (err) {
      setError(err.message || 'Login failed. Please check your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgot = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!email.trim()) {
      setError('Enter the email address for your administrator account.');
      return;
    }
    try {
      setSubmitting(true);
      await requestPasswordReset(email.trim());
    } catch {
      // Same response whether or not the address exists
    } finally {
      setSubmitting(false);
    }
    setNotice('If this address belongs to an administrator, a reset link has been sent.');
  };

  const handleReset = async (e) => {
    e.preventDefault();
    setError('');
    if (newPassword.length < 10) {
      setError('New password must be at least 10 characters.');
      return;
    }
    try {
      setSubmitting(true);
      await completePasswordReset(newPassword);
      setNewPassword('');
      setPassword('');
      setMode('signin');
      setNotice('Password updated. Please sign in with your new password.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const heading =
    mode === 'forgot' ? 'Reset your password' : mode === 'reset' ? 'Set a new password' : null;

  return (
    <div className="min-h-screen flex flex-col justify-center items-center bg-[#F0F2F5] px-3.5 sm:px-6 py-6 sm:py-12">
      <div className="w-full max-w-md bg-white rounded-2xl sm:rounded-3xl shadow-xl shadow-gray-200/60 border border-gray-200/80 p-6 sm:p-8">
        <div className="text-center mb-6">
          <img
            src="/icons/icon-192.png"
            alt="WhatsApp Monitor"
            className="w-16 h-16 sm:w-20 sm:h-20 mx-auto mb-3 object-contain drop-shadow-md"
          />
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 tracking-tight">
            WhatsApp Monitor
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1">
            {heading || 'Enterprise Team Monitoring Platform'}
          </p>
        </div>

        {!supabaseConfigured && (
          <div className="mb-4 p-3.5 rounded-lg bg-amber-50 border border-amber-200 flex items-start gap-3 text-amber-800 text-xs">
            <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="flex-1 font-medium">Sign-in is not configured for this deployment (missing Supabase settings).</div>
          </div>
        )}

        {error && (
          <div className="mb-4 sm:mb-5 p-3.5 rounded-lg bg-rose-50 border border-rose-200 flex items-start gap-3 text-rose-800 text-xs animate-shake">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="flex-1 font-medium">{error}</div>
          </div>
        )}

        {notice && (
          <div className="mb-4 sm:mb-5 p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium">
            {notice}
          </div>
        )}

        {mode === 'signin' && (
          <form onSubmit={handleSignIn} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
                Admin Username
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-gray-400">
                  <User className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter admin username"
                  autoComplete="username"
                  className={inputClass}
                  disabled={submitting}
                  autoFocus
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
                Password
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-gray-400">
                  <Lock className="w-4 h-4" />
                </div>
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  autoComplete="current-password"
                  className={`${inputClass} pr-12`}
                  disabled={submitting}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-gray-400 hover:text-gray-600 min-w-[44px] min-h-[44px] justify-center cursor-pointer"
                  tabIndex={-1}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button type="submit" disabled={submitting} className={buttonClass}>
              {submitting ? (
                <>
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                  <span>Logging in...</span>
                </>
              ) : (
                <>
                  <span>Login</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => switchMode('forgot')}
              className="w-full text-xs font-semibold text-[#075E54] hover:underline cursor-pointer min-h-[44px]"
            >
              Forgot password?
            </button>
          </form>
        )}

        {mode === 'forgot' && (
          <form onSubmit={handleForgot} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
                Admin Email
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-gray-400">
                  <Mail className="w-4 h-4" />
                </div>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                  autoComplete="email"
                  className={inputClass}
                  disabled={submitting}
                  autoFocus
                />
              </div>
            </div>
            <button type="submit" disabled={submitting} className={buttonClass}>
              <span>{submitting ? 'Sending...' : 'Send reset link'}</span>
            </button>
            <button
              type="button"
              onClick={() => switchMode('signin')}
              className="w-full text-xs font-semibold text-[#075E54] hover:underline cursor-pointer min-h-[44px]"
            >
              Back to sign in
            </button>
          </form>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleReset} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
                New Password
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-gray-400">
                  <Lock className="w-4 h-4" />
                </div>
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="At least 10 characters"
                  autoComplete="new-password"
                  className={`${inputClass} pr-12`}
                  disabled={submitting}
                  autoFocus
                />
              </div>
            </div>
            <button type="submit" disabled={submitting} className={buttonClass}>
              <span>{submitting ? 'Saving...' : 'Save new password'}</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
