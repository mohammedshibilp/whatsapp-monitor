-- Phase 11D.5: persistent display-name source for priority (saved contact > profile name).
-- Backward compatible: NULL means legacy/unknown. Legacy names are treated as saved-contact level,
-- so a profile name never overwrites them; a saved contact name may still replace them.
ALTER TABLE customers
    ADD COLUMN IF NOT EXISTS display_name_source VARCHAR(10);

ALTER TABLE customers
    DROP CONSTRAINT IF EXISTS customers_display_name_source_check;

ALTER TABLE customers
    ADD CONSTRAINT customers_display_name_source_check
    CHECK (display_name_source IS NULL OR display_name_source IN ('contact', 'profile'));
