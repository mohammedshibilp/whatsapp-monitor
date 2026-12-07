-- Incremental Migration 007: Persistent Database-Backed Encrypted WhatsApp Auth Keys
-- Ensures Baileys multi-device credentials survive ephemeral container restarts (e.g. Railway)

CREATE TABLE IF NOT EXISTS whatsapp_auth_keys (
    salesperson_id UUID NOT NULL REFERENCES salespersons(id) ON DELETE CASCADE,
    key_name VARCHAR(255) NOT NULL,
    encrypted_payload BYTEA NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (salesperson_id, key_name)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_keys_salesperson ON whatsapp_auth_keys(salesperson_id);
