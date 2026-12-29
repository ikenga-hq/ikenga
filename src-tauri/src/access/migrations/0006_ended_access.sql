-- 0006_ended_access: people whose access the owner ended from the People page
-- (`access::people`). A row goes with one "off" of the account: it counts only
-- while `accounts.disabled_at` is the time it names, so an account that was
-- turned off any other way stays closed to everyone. Coming back removes the
-- row. T1 only; under T0 the table stays empty. Times are Unix milliseconds,
-- except `disabled_at`, which is the account's own (seconds).
CREATE TABLE ended_access (
  principal_id  TEXT    PRIMARY KEY
                        CHECK (length(principal_id) = 36 AND principal_id = lower(principal_id)),
  disabled_at   INTEGER NOT NULL,
  ended_at      INTEGER NOT NULL,
  ended_by      TEXT    NOT NULL,
  -- When everything running as them was last seen to have stopped.
  -- NULL = not yet: the page says so and offers to try again.
  stopped_at    INTEGER
);
