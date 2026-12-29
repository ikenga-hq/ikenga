-- Which Claude account a conversation or run uses, on a server where one key
-- can be shared: 'shared' or 'own'. NULL: nothing to choose there, or from
-- before this.
ALTER TABLE chi_cache ADD COLUMN account TEXT;

-- The same for Claude sessions that began in a terminal, by Claude's own id,
-- so that going on with one later uses the account it began with.
CREATE TABLE IF NOT EXISTS claude_accounts (
    external_id TEXT PRIMARY KEY,
    account     TEXT NOT NULL,
    at          INTEGER NOT NULL
);
