-- 014: server-side session revocation for admin tokens (additive, backward-compatible).
-- Every issued JWT carries the session_version current at login. Logout increments it, which invalidates
-- every token (API, media ticket, SSE ticket) issued before the increment. Existing rows default to 1.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;
