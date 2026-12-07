/**
 * Per-user registry of open live-stream (SSE) responses.
 *
 * Session revocation (logout, password change) must end streams that are already open: a stream is authorized
 * only when it connects, so the session_version check alone does not stop an existing stream. Each open stream
 * registers a close function here; revocation calls closeAllForUser(userId).
 *
 * Kept in its own module so the auth controller and the WhatsApp routes do not require each other.
 */
const streamsByUser = new Map();

/**
 * @param {string} userKey  the same key used for per-user stream caps (String(req.user.id))
 * @param {() => void} closeFn  ends the response; must be safe to call once
 * @returns {() => void} unregister function, to be called when the stream closes on its own
 */
function registerStream(userKey, closeFn) {
  const key = String(userKey);
  let set = streamsByUser.get(key);
  if (!set) {
    set = new Set();
    streamsByUser.set(key, set);
  }
  const entry = { closeFn };
  set.add(entry);
  return () => {
    const current = streamsByUser.get(key);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) streamsByUser.delete(key);
  };
}

/**
 * Ends every open stream for the user. Returns how many were closed. Errors are contained per stream.
 */
function closeAllForUser(userKey) {
  const key = String(userKey);
  const set = streamsByUser.get(key);
  if (!set) return 0;
  streamsByUser.delete(key);
  let closed = 0;
  for (const entry of set) {
    try {
      entry.closeFn();
      closed++;
    } catch {
      // A broken response must not stop the remaining streams from being closed
    }
  }
  return closed;
}

function openStreamCount(userKey) {
  return streamsByUser.get(String(userKey))?.size || 0;
}

module.exports = { registerStream, closeAllForUser, openStreamCount };
