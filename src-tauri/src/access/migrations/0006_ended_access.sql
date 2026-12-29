-- 0006_ended_access: people whose access the owner ended from the People page
-- (`access::people`). A row goes with one "off" of the account: it counts only
-- while `accounts.disabled_at` is the time it names, so an account that was
-- turned off any other way stays closed to everyone. Coming back removes the
-- row. T1 only; under T0 the table stays empty. Times are Unix milliseconds,
-- except `disabled_at`, which is the account's own (seconds).
CREATE TABLE ended_access (
  principal_id    TEXT    PRIMARY KEY
                          CHECK (length(principal_id) = 36 AND principal_id = lower(principal_id)),
  disabled_at     INTEGER NOT NULL,
  ended_at        INTEGER NOT NULL,
  ended_by        TEXT    NOT NULL,
  -- Each part that is done outside this store, and when it was seen to be.
  -- NULL = not yet: the page says which, and offers to try again.
  -- Everything running as them stopped.
  stopped_at      INTEGER,
  -- None of their own keys and AI sign-ins is left on the server, and what was
  -- removed: how many and of which engines (JSON), never a value.
  keys_removed_at INTEGER,
  keys_removed    TEXT,
  -- Their scheduled agents are off, and how many were on.
  agents_off_at   INTEGER,
  agents_off      INTEGER NOT NULL DEFAULT 0
);

-- A link whose owner's access ended. It stays closed when they come back.
ALTER TABLE file_links ADD COLUMN paused_at INTEGER;
