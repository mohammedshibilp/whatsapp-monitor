import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { authAPI, setApiAccessToken } from '../services/api';
import { sseManager } from '../services/sseManager';
import { supabase } from '../services/supabaseClient';

const AuthContext = createContext(null);

const NOT_AUTHORIZED_MESSAGE = 'This account is not authorized for administrator access.';

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [loading, setLoading] = useState(true);
  const [recoveryMode, setRecoveryMode] = useState(false);

  const applyAccessToken = useCallback((session) => {
    const accessToken = session?.access_token || null;
    setApiAccessToken(accessToken);
    setToken(accessToken);
  }, []);

  const clearSession = useCallback(() => {
    applyAccessToken(null);
    setUser(null);
    localStorage.removeItem('wm_user_data');
  }, [applyAccessToken]);

  /**
   * A Supabase session is only an identity. The API decides administrator access: it returns the profile only when
   * the Supabase user is linked to an active admin_users row with role 'admin'.
   */
  const confirmAdministrator = useCallback(
    async (session) => {
      applyAccessToken(session);
      let response;
      try {
        response = await authAPI.getMe();
      } catch (err) {
        const message = err?.response?.data?.message || NOT_AUTHORIZED_MESSAGE;
        throw new Error(message);
      }
      if (!response?.success || !response.user) {
        throw new Error(NOT_AUTHORIZED_MESSAGE);
      }
      setUser(response.user);
      localStorage.setItem('wm_user_data', JSON.stringify(response.user));
      return response.user;
    },
    [applyAccessToken]
  );

  const logout = useCallback(async () => {
    sseManager.disconnect({ reason: 'logout' });
    // Backend revocation first, while the access token is still valid
    await authAPI.logout();
    if (supabase) {
      await supabase.auth.signOut();
    }
    clearSession();
    setRecoveryMode(false);
  }, [clearSession]);

  // Session restoration: the Supabase client reads the persisted session and refreshes access tokens itself.
  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return undefined;
    }
    let active = true;
    const { data: subscription } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!active) return;
      if (event === 'PASSWORD_RECOVERY') {
        // Recovery sessions must not grant API access: the user only sets a new password here.
        setRecoveryMode(true);
        setLoading(false);
        return;
      }
      if (event === 'TOKEN_REFRESHED') {
        applyAccessToken(session);
        return;
      }
      if (event === 'SIGNED_OUT') {
        clearSession();
        return;
      }
      if (event === 'INITIAL_SESSION') {
        if (!session) {
          setLoading(false);
          return;
        }
        try {
          await confirmAdministrator(session);
        } catch {
          // Defer: calling auth methods synchronously inside onAuthStateChange can deadlock the client
          setTimeout(() => supabase.auth.signOut(), 0);
          clearSession();
        } finally {
          if (active) setLoading(false);
        }
      }
    });
    return () => {
      active = false;
      subscription.subscription.unsubscribe();
    };
  }, [applyAccessToken, clearSession, confirmAdministrator]);

  // Connect single shared SSE stream when authenticated; disconnect immediately when logged out
  useEffect(() => {
    if (token && user) {
      sseManager.connect();
    } else if (!loading) {
      sseManager.disconnect({ reason: 'unauthenticated' });
    }
  }, [token, user, loading]);

  /**
   * Username sign-in. The API resolves the username to the linked Supabase account, checks the password with
   * Supabase Auth and returns the session. The SDK then stores that session, restores it after reload and refreshes it.
   */
  const login = useCallback(
    async (username, password) => {
      if (!supabase) {
        throw new Error('Sign-in is not configured for this deployment.');
      }
      let response;
      try {
        response = await authAPI.login(username, password);
      } catch (err) {
        throw new Error(err.response?.data?.message || 'Invalid username or password.');
      }
      const { data, error } = await supabase.auth.setSession({
        access_token: response.token,
        refresh_token: response.refreshToken,
      });
      if (error || !data?.session) {
        throw new Error('Sign-in could not be completed. Please try again.');
      }
      try {
        return await confirmAdministrator(data.session);
      } catch (err) {
        // Local only: a global sign-out would also end this administrator's other sessions
        await supabase.auth.signOut({ scope: 'local' });
        clearSession();
        throw err;
      }
    },
    [clearSession, confirmAdministrator]
  );

  /** Sends a reset email. The response is the same whether or not the address exists. */
  const requestPasswordReset = useCallback(async (email) => {
    if (!supabase) throw new Error('Sign-in is not configured for this deployment.');
    await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${window.location.origin}/login` });
  }, []);

  /** Completes a reset started from the emailed link, then ends that session so the admin signs in normally. */
  const completePasswordReset = useCallback(async (newPassword) => {
    if (!supabase) throw new Error('Sign-in is not configured for this deployment.');
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw new Error('Could not update the password. The reset link may have expired.');
    // Revoke this administrator's existing API sessions and tickets, then end the recovery session
    const { data } = await supabase.auth.getSession();
    if (data?.session) {
      setApiAccessToken(data.session.access_token);
      await authAPI.logout();
    }
    await supabase.auth.signOut();
    setRecoveryMode(false);
  }, []);

  /** Re-authenticates with the current password, sets the new one in Supabase, then revokes every session. */
  const changePassword = useCallback(
    async (currentPassword, newPassword) => {
      if (!supabase) throw new Error('Sign-in is not configured for this deployment.');
      const { data: current } = await supabase.auth.getUser();
      const email = current?.user?.email;
      if (!email) throw new Error('Your session has expired. Please sign in again.');
      const { error: signInError } = await supabase.auth.signInWithPassword({ email, password: currentPassword });
      if (signInError) throw new Error('Current password is incorrect.');
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw new Error(error.message || 'Could not update the password.');
      await logout();
      return 'Administrator password updated. Please sign in again.';
    },
    [logout]
  );

  const value = useMemo(
    () => ({
      user,
      token,
      isAuthenticated: !!token && !!user,
      loading,
      recoveryMode,
      login,
      logout,
      requestPasswordReset,
      completePasswordReset,
      changePassword,
    }),
    [user, token, loading, recoveryMode, login, logout, requestPasswordReset, completePasswordReset, changePassword]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
