const jwt = require('jsonwebtoken');
const config = require('../config/env');
const AdminUserModel = require('../models/adminUserModel');
const { verifySupabaseAccessToken } = require('../services/auth/supabaseAuth');

/**
 * Two credential types reach this API:
 *  1. Bearer: a Supabase Auth access token (browser session). Verified against Supabase's JWKS, then mapped to an
 *     active admin_users row with role = 'admin'. A verified Supabase user without that row is rejected.
 *  2. Scoped tickets (media_stream, sse_stream): short-lived HS256 tokens minted by this API from an authorized
 *     admin session. They are accepted only in the query string, only on their own route, and only for their scope.
 */

function deny(status, code, message) {
  return { ok: false, status, code, message };
}

function toRequestUser(user) {
  return {
    id: user.id,
    sessionVersion: Number(user.session_version || 1),
    session_version: Number(user.session_version || 1),
    username: user.username,
    email: user.email,
    fullName: user.full_name,
    role: user.role,
    lastLogin: user.last_login,
    authUserId: user.auth_user_id || null,
  };
}

/**
 * Verify a Supabase access token and resolve it to an authorized administrator.
 * @param {string} token
 * @param {object} [verifyOptions] key material injected by tests only
 * @returns {Promise<{ok: true, user: object} | {ok: false, status: number, code: string, message: string}>}
 */
async function resolveAdminFromAccessToken(token, verifyOptions = {}) {
  let claims;
  try {
    claims = await verifySupabaseAccessToken(token, verifyOptions);
  } catch (err) {
    if (err.code === 'TOKEN_EXPIRED') {
      return deny(401, 'TOKEN_EXPIRED', 'Session expired. Please log in again.');
    }
    if (err.code === 'SUPABASE_NOT_CONFIGURED') {
      return deny(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured on the server.');
    }
    return deny(401, 'TOKEN_INVALID', 'Invalid or tampered authentication token.');
  }

  const user = await AdminUserModel.findByAuthUserId(claims.sub);
  if (!user) {
    return deny(403, 'ADMIN_NOT_AUTHORIZED', 'This account is not authorized for administrator access.');
  }
  if (!user.is_active) {
    return deny(403, 'ADMIN_DEACTIVATED', 'Admin account has been deactivated.');
  }
  if (user.role !== 'admin') {
    return deny(403, 'ADMIN_NOT_AUTHORIZED', 'Forbidden. Admin privileges required.');
  }
  // Logout and password change set auth_revoked_at; tokens issued before that instant are rejected.
  if (user.auth_revoked_at && Number(claims.iat) * 1000 < new Date(user.auth_revoked_at).getTime()) {
    return deny(401, 'SESSION_REVOKED', 'Session has been revoked. Please log in again.');
  }
  return { ok: true, user };
}

function readBearer(req) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return { token: null, malformed: false };
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return { token: null, malformed: true };
  return { token: parts[1], malformed: false };
}

/** Verify a backend-minted ticket (HS256, JWT_SECRET). Returns { decoded } or { error: 'expired' | 'invalid' }. */
function verifyBackendTicket(token) {
  try {
    return { decoded: jwt.verify(token, config.jwt.secret) };
  } catch (err) {
    return { error: err.name === 'TokenExpiredError' ? 'expired' : 'invalid' };
  }
}

function isScopedTicket(token) {
  const { decoded } = verifyBackendTicket(token);
  return Boolean(decoded && (decoded.scope === 'media_stream' || decoded.scope === 'sse_stream'));
}

/**
 * Standard Admin Authentication Middleware (for general APIs).
 * Accepts only a Supabase access token. Scoped media/stream tickets are rejected with a specific code.
 */
async function authenticateToken(req, res, next) {
  try {
    const { token, malformed } = readBearer(req);
    if (malformed) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authorization format. Format must be: Bearer <token>',
      });
    }
    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Access denied. No authorization token provided.',
      });
    }

    const result = await resolveAdminFromAccessToken(token);
    if (!result.ok) {
      if (result.code === 'TOKEN_INVALID' && isScopedTicket(token)) {
        return res.status(403).json({
          success: false,
          code: 'SCOPED_TOKEN_RESTRICTED',
          message: 'Access denied. Scoped media/stream tickets cannot be used to access application APIs.',
        });
      }
      return res.status(result.status).json({ success: false, code: result.code, message: result.message });
    }

    req.user = toRequestUser(result.user);
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * A token is revoked when its session_version claim does not match the stored version. A token with no sv claim
 * is treated as revoked, so tickets cannot bypass server-side revocation.
 */
function isSessionRevoked(decoded, user) {
  if (decoded?.sv === undefined || decoded?.sv === null) return true;
  return Number(decoded.sv) !== Number(user?.session_version || 1);
}

/**
 * Generate a short-lived, single-media scoped access ticket (valid for 5 minutes)
 */
function createMediaTicket(mediaId, user) {
  return jwt.sign(
    {
      sub: user.id,
      scope: 'media_stream',
      mediaId,
      sv: Number(user.session_version || user.sessionVersion || 1),
      type: 'media_ticket',
    },
    config.jwt.secret,
    { expiresIn: '5m' }
  );
}

/**
 * Generate a short-lived SSE stream ticket (valid for 2 minutes)
 */
function createStreamTicket(user) {
  return jwt.sign(
    {
      sub: user.id,
      scope: 'sse_stream',
      sv: Number(user.session_version || user.sessionVersion || 1),
      type: 'stream_ticket',
    },
    config.jwt.secret,
    { expiresIn: '2m' }
  );
}

/**
 * Middleware for media streaming authentication.
 * Accepts: Authorization: Bearer <supabase access token>, or ?ticket=<media ticket bound to req.params.mediaId>.
 */
async function verifyMediaTicket(req, res, next) {
  try {
    const ticketParam = req.query?.ticket;
    const targetMediaId = req.params.mediaId;

    if (ticketParam) {
      const { decoded, error } = verifyBackendTicket(String(ticketParam));
      if (error === 'expired') {
        return res.status(401).json({
          success: false,
          code: 'MEDIA_TICKET_EXPIRED',
          message: 'Media access ticket has expired. Please request a fresh ticket.',
        });
      }
      if (error) {
        return res.status(401).json({
          success: false,
          code: 'MEDIA_TICKET_INVALID',
          message: 'Invalid or tampered media ticket.',
        });
      }
      if (decoded.scope !== 'media_stream') {
        return res.status(403).json({
          success: false,
          code: 'INVALID_TICKET_SCOPE',
          message: 'Invalid ticket scope for media streaming.',
        });
      }
      if (decoded.mediaId !== targetMediaId) {
        return res.status(403).json({
          success: false,
          code: 'MEDIA_TICKET_MISMATCH',
          message: 'Access denied. Ticket is not valid for this media attachment.',
        });
      }

      const user = await AdminUserModel.findById(decoded.sub || decoded.id);
      if (!user || user.role !== 'admin') {
        return res.status(403).json({
          success: false,
          message: 'Admin authorization required for media streaming.',
        });
      }
      if (isSessionRevoked(decoded, user)) {
        return res.status(401).json({
          success: false,
          code: 'SESSION_REVOKED',
          message: 'Session has been revoked. Please log in again.',
        });
      }
      req.user = toRequestUser(user);
      return next();
    }

    const { token, malformed } = readBearer(req);
    if (malformed || !token) {
      return res.status(401).json({
        success: false,
        message: 'Access denied. Valid media authorization header or ticket required.',
      });
    }
    const result = await resolveAdminFromAccessToken(token);
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, message: result.message });
    }
    req.user = toRequestUser(result.user);
    return next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware for SSE live-stream authentication.
 * Accepts: Authorization: Bearer <supabase access token>, or ?ticket=<sse_stream ticket>.
 */
async function verifyStreamTicket(req, res, next) {
  try {
    const ticketParam = req.query?.ticket;

    if (ticketParam) {
      const { decoded, error } = verifyBackendTicket(String(ticketParam));
      if (error === 'expired') {
        return res.status(401).json({
          success: false,
          code: 'STREAM_TICKET_EXPIRED',
          message: 'Live stream connection ticket expired.',
        });
      }
      if (error) {
        return res.status(401).json({
          success: false,
          code: 'STREAM_TICKET_INVALID',
          message: 'Invalid stream token.',
        });
      }
      if (decoded.scope !== 'sse_stream') {
        return res.status(403).json({
          success: false,
          code: 'INVALID_TICKET_SCOPE',
          message: 'Only a live stream ticket can be used for the live stream.',
        });
      }

      const user = await AdminUserModel.findById(decoded.sub || decoded.id);
      if (!user || user.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Admin authorization required.' });
      }
      if (isSessionRevoked(decoded, user)) {
        return res.status(401).json({
          success: false,
          code: 'SESSION_REVOKED',
          message: 'Session has been revoked. Please log in again.',
        });
      }
      req.user = toRequestUser(user);
      return next();
    }

    const { token, malformed } = readBearer(req);
    if (malformed || !token) {
      return res.status(401).json({
        success: false,
        message: 'Access denied. Valid stream ticket or authorization header required.',
      });
    }
    const result = await resolveAdminFromAccessToken(token);
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, message: result.message });
    }
    req.user = toRequestUser(result.user);
    return next();
  } catch (error) {
    next(error);
  }
}

module.exports = {
  authenticateToken,
  authMiddleware: authenticateToken,
  createMediaTicket,
  createStreamTicket,
  verifyMediaTicket,
  verifyStreamTicket,
  resolveAdminFromAccessToken,
};
