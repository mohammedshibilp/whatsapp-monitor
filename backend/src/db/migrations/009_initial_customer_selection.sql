-- Initial customer synchronization limit (WA_INITIAL_CUSTOMER_LIMIT).
-- Stores the one-time selection of individual customers imported on first connection.
-- NULL = not decided yet. Never overwritten by session upserts (separate from metadata).
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS initial_customer_selection JSONB;
