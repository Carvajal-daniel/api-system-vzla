ALTER TABLE company_owner_phones
  ADD COLUMN IF NOT EXISTS daily_briefing_time text NOT NULL DEFAULT '08:00'
    CHECK (daily_briefing_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN IF NOT EXISTS nightly_summary_time text NOT NULL DEFAULT '20:30'
    CHECK (nightly_summary_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS description text;
