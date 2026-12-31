-- How much the engine was told to think in one conversation, by the engine's own
-- word. NULL: its usual effort.
ALTER TABLE chi_cache ADD COLUMN effort TEXT;
