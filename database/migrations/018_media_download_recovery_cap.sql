-- 018: bounded recovery of failed media download jobs (additive; no existing row is removed or changed).
-- recovery_attempts counts how many times a failed job was re-queued on reconnect. Jobs stop being re-queued at the
-- cap, so a permanently failing download no longer retries on every reconnect. The encrypted metadata and the
-- uploaded media rows are untouched.
ALTER TABLE media_download_jobs ADD COLUMN IF NOT EXISTS recovery_attempts INTEGER NOT NULL DEFAULT 0;
