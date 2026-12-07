-- Incremental Migration 008: Phase 7B Durable History Staging, Media Recovery,
-- Clock-Independent Auth Revisions & Worker Ownership Fencing

-- 1. Durable Encrypted History Sync Staging Queue
CREATE TABLE IF NOT EXISTS history_sync_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    salesperson_id UUID NOT NULL REFERENCES salespersons(id) ON DELETE CASCADE,
    account_epoch BIGINT NOT NULL DEFAULT 1,
    paired_jid VARCHAR(120),
    socket_generation BIGINT,
    chunk_dedup_key VARCHAR(128) NOT NULL,
    sync_type INTEGER,
    chunk_order INTEGER,
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'retry_wait', 'completed', 'failed', 'quarantined')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    messages_received INTEGER NOT NULL DEFAULT 0,
    eligible_count INTEGER NOT NULL DEFAULT 0,
    committed_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    payload_size_bytes INTEGER NOT NULL DEFAULT 0,
    encrypted_payload BYTEA,
    worker_owner VARCHAR(128),
    lease_expires_at TIMESTAMP WITH TIME ZONE,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    last_error TEXT,
    completed_at TIMESTAMP WITH TIME ZONE,
    payload_pruned_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_history_sync_jobs_dedup UNIQUE (salesperson_id, account_epoch, chunk_dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_history_sync_jobs_runnable
    ON history_sync_jobs(status, next_retry_at, created_at)
    WHERE status IN ('pending', 'retry_wait');

CREATE INDEX IF NOT EXISTS idx_history_sync_jobs_salesperson_status
    ON history_sync_jobs(salesperson_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_history_sync_jobs_lease
    ON history_sync_jobs(lease_expires_at)
    WHERE status = 'processing';

DROP TRIGGER IF EXISTS trg_history_sync_jobs_updated_at ON history_sync_jobs;
CREATE TRIGGER trg_history_sync_jobs_updated_at
BEFORE UPDATE ON history_sync_jobs
FOR EACH ROW
EXECUTE FUNCTION update_updated_at_column();

-- 2. Durable Encrypted Media Download Recovery Queue
CREATE TABLE IF NOT EXISTS media_download_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    media_id UUID NOT NULL REFERENCES media_attachments(id) ON DELETE CASCADE,
    salesperson_id UUID NOT NULL REFERENCES salespersons(id) ON DELETE CASCADE,
    conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
    message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
    whatsapp_message_id VARCHAR(255) NOT NULL,
    account_epoch BIGINT NOT NULL DEFAULT 1,
    paired_jid VARCHAR(120),
    priority VARCHAR(16) NOT NULL DEFAULT 'history'
        CHECK (priority IN ('live', 'history')),
    file_name VARCHAR(255),
    mime_type VARCHAR(100),
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'retry_wait', 'completed', 'failed', 'expired', 'quarantined')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    encrypted_download_meta BYTEA,
    worker_owner VARCHAR(128),
    lease_expires_at TIMESTAMP WITH TIME ZONE,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    expires_at TIMESTAMP WITH TIME ZONE,
    last_error TEXT,
    completed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_media_download_jobs_media UNIQUE (media_id)
);

CREATE INDEX IF NOT EXISTS idx_media_download_jobs_runnable
    ON media_download_jobs(status, priority, next_retry_at, created_at)
    WHERE status IN ('pending', 'retry_wait');

CREATE INDEX IF NOT EXISTS idx_media_download_jobs_salesperson_status
    ON media_download_jobs(salesperson_id, status, priority, created_at);

DROP TRIGGER IF EXISTS trg_media_download_jobs_updated_at ON media_download_jobs;
CREATE TRIGGER trg_media_download_jobs_updated_at
BEFORE UPDATE ON media_download_jobs
FOR EACH ROW
EXECUTE FUNCTION update_updated_at_column();

-- 3. Clock-Independent Monotonic Revision & Epoch Columns on Encrypted Auth State
ALTER TABLE whatsapp_auth_keys
    ADD COLUMN IF NOT EXISTS account_epoch BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS writer_id VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_keys_rev
    ON whatsapp_auth_keys(salesperson_id, account_epoch DESC, revision DESC);

-- 4. Durable Session Account Epoch, Paired Identity & Owner Lease Columns
ALTER TABLE whatsapp_sessions
    ADD COLUMN IF NOT EXISTS account_epoch BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS paired_jid VARCHAR(120),
    ADD COLUMN IF NOT EXISTS owner_instance_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS owner_lease_expires_at TIMESTAMP WITH TIME ZONE;
