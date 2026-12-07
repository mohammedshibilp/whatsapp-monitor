/**
 * Redacts credential-bearing query parameters (SSE/media tickets, legacy query tokens, passwords)
 * from a URL before it is written to logs or echoed in error messages.
 * Only the VALUE is replaced; the parameter name stays so logs remain readable.
 */
const SENSITIVE_QUERY_PARAM_RE = /([?&](?:ticket|token|access_token|refresh_token|password|currentPassword|newPassword|authorization)=)[^&#\s]*/gi;

function redactUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('?')) return rawUrl;
  return rawUrl.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
}

module.exports = { redactUrl };
