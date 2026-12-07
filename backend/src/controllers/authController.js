const AdminUserModel = require('../models/adminUserModel');
const { closeAllForUser } = require('../services/sseStreamRegistry');
const { signInWithPassword } = require('../services/auth/supabaseAuth');

const INVALID_CREDENTIALS = 'Invalid username or password.';

/**
 * Login: username -> explicitly linked Supabase Auth account (admin_users.auth_user_id) -> password check in Supabase.
 * Every refusal (unknown, inactive, unlinked, not an administrator, wrong password, UUID mismatch) returns the same
 * response, so the endpoint does not reveal which accounts exist. Passwords and tokens are never logged.
 * POST /api/auth/login
 */
async function login(req, res, next) {
  try {
    const { username, password } = req.body;

    const admin = await AdminUserModel.findByUsername(username);
    if (!admin || !admin.is_active || admin.role !== 'admin' || !admin.auth_user_id || !admin.email) {
      return res.status(401).json({ success: false, message: INVALID_CREDENTIALS });
    }

    let result;
    try {
      result = await signInWithPassword({ email: admin.email, password });
    } catch (err) {
      if (err.code === 'SUPABASE_NOT_CONFIGURED') {
        return res.status(503).json({ success: false, code: 'AUTH_NOT_CONFIGURED', message: 'Authentication is not configured on the server.' });
      }
      return res.status(503).json({ success: false, message: 'Sign-in is temporarily unavailable. Please try again.' });
    }
    if (!result.ok) {
      return res.status(401).json({ success: false, message: INVALID_CREDENTIALS });
    }

    // The Supabase account that accepted the password must be the one linked to this administrator row
    if (result.user.id !== admin.auth_user_id) {
      return res.status(401).json({ success: false, message: INVALID_CREDENTIALS });
    }

    await AdminUserModel.updateLastLogin(admin.id);

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token: result.session.accessToken,
      refreshToken: result.session.refreshToken,
      expiresAt: result.session.expiresAt,
      user: {
        id: admin.id,
        username: admin.username,
        fullName: admin.full_name,
        role: admin.role,
        lastLogin: new Date().toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Password reset and token refresh run in Supabase Auth (browser SDK). This API verifies access tokens and checks
 * administrator authorization (see authMiddleware).
 */

/**
 * Get current authenticated admin user profile
 * GET /api/auth/me
 */
async function getMe(req, res, next) {
  try {
    // req.user is set by authenticateToken middleware
    return res.status(200).json({
      success: true,
      user: req.user,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Admin Logout (server-side revocation)
 * POST /api/auth/logout
 */
async function logout(req, res, next) {
  try {
    // Revokes Supabase access tokens issued before now, media/stream tickets (session_version) and open live streams.
    if (req.user?.id) {
      await AdminUserModel.revokeSessions(req.user.id);
      closeAllForUser(req.user.id);
    }
    return res.status(200).json({
      success: true,
      message: 'Logout successful. Client session cleared.',
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  login,
  getMe,
  logout,
};
