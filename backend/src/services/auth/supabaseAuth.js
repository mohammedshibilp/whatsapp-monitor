/**
 * Supabase Auth access-token verification.
 *
 * Password sign-in is performed by POST /api/auth/login (signInWithPassword with the publishable key, see
 * signInWithPassword below). The browser then holds the Supabase session and sends its access token as
 * `Authorization: Bearer <token>`. The API verifies the token locally against Supabase's published JWKS
 * (asymmetric signing keys), pinned to the project issuer and the `authenticated` audience. Only RS256/ES256 are
 * accepted unless a legacy HS256 project secret is explicitly configured. Verification never calls Supabase per request.
 *
 * Authorization is NOT decided here. A verified token only proves who the user is; the caller must still map the
 * Supabase user id to an active admin_users row with role = 'admin' (see authMiddleware.resolveAdminFromAccessToken).
 */
const { jwtVerify, createRemoteJWKSet } = require('jose');
const config = require('../../config/env');

let remoteKeySet = null;
let keySetOverride = null;

/** Test seam: replace the JWKS with local key material. Pass null to restore the Supabase JWKS. */
function setKeySetForTests(keySet) {
  keySetOverride = keySet || null;
}

function getKeySet() {
  if (keySetOverride) return keySetOverride;
  if (!remoteKeySet) {
    remoteKeySet = createRemoteJWKSet(new URL(`${config.supabase.url}/auth/v1/.well-known/jwks.json`), {
      cacheMaxAge: 10 * 60 * 1000,
      cooldownDuration: 30 * 1000,
    });
  }
  return remoteKeySet;
}

function tokenError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * @param {string} token
 * @param {{ keySet?: Function|object, secret?: Uint8Array }} [options] injectable key material (tests only)
 * @returns {Promise<object>} verified claims (sub, email, iat, exp, ...)
 */
async function verifySupabaseAccessToken(token, options = {}) {
  if (!config.supabase.url && !options.keySet && !options.secret) {
    throw tokenError('SUPABASE_NOT_CONFIGURED', 'SUPABASE_URL is not configured.');
  }
  const issuer = `${config.supabase.url}/auth/v1`;
  let verified;
  try {
    if (options.secret || config.supabase.jwtSecret) {
      const secret = options.secret || new TextEncoder().encode(config.supabase.jwtSecret);
      verified = await jwtVerify(token, secret, { issuer, audience: 'authenticated', algorithms: ['HS256'] });
    } else {
      verified = await jwtVerify(token, options.keySet || getKeySet(), {
        issuer,
        audience: 'authenticated',
        algorithms: ['RS256', 'ES256'],
      });
    }
  } catch (err) {
    if (err?.code === 'ERR_JWT_EXPIRED') throw tokenError('TOKEN_EXPIRED', 'Session expired. Please sign in again.');
    throw tokenError('TOKEN_INVALID', 'Invalid or tampered authentication token.');
  }
  const { payload } = verified;
  if (!payload.sub || typeof payload.sub !== 'string' || payload.role !== 'authenticated') {
    throw tokenError('TOKEN_INVALID', 'Invalid or tampered authentication token.');
  }
  return payload;
}

/**
 * Password sign-in against Supabase Auth: the password grant that supabase-js `signInWithPassword` calls.
 * Sends only the publishable key. Tokens are returned to the caller and must never be logged.
 * @param {{ email: string, password: string }} credentials
 * @returns {Promise<{ok: false} | {ok: true, user: {id: string}, session: {accessToken: string, refreshToken: string, expiresAt: number|null}}>}
 *   ok:false means wrong credentials, an unconfirmed email or a Supabase rate limit. The caller must answer generically.
 * @throws {Error} code SUPABASE_NOT_CONFIGURED or SUPABASE_UNAVAILABLE for server-side problems
 */
async function signInWithPassword({ email, password }) {
  if (!config.supabase.url || !config.supabase.publishableKey) {
    throw tokenError('SUPABASE_NOT_CONFIGURED', 'Supabase Auth is not configured.');
  }
  let response;
  try {
    response = await fetch(`${config.supabase.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: config.supabase.publishableKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw tokenError('SUPABASE_UNAVAILABLE', 'Sign-in is temporarily unavailable.');
  }
  if (response.status >= 500) {
    throw tokenError('SUPABASE_UNAVAILABLE', 'Sign-in is temporarily unavailable.');
  }
  if (!response.ok) return { ok: false };

  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false };
  }
  if (!body || typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string' || !body.user?.id) {
    return { ok: false };
  }
  return {
    ok: true,
    user: { id: String(body.user.id) },
    session: {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: Number.isFinite(body.expires_at) ? body.expires_at : null,
    },
  };
}

module.exports = { verifySupabaseAccessToken, signInWithPassword, setKeySetForTests };
