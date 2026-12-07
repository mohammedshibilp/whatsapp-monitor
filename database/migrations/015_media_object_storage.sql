-- 015: object-storage metadata for media attachments (additive, backward-compatible).
-- Existing rows keep storage_provider = 'local' and continue to use file_path on the local/volume disk.
-- New attachments stored in Cloudflare R2 record storage_provider = 'r2' and the private object key in storage_key.
ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS storage_provider VARCHAR(16) NOT NULL DEFAULT 'local';
ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS storage_key VARCHAR(500);
