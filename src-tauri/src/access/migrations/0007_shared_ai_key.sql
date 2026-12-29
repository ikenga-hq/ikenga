-- 0007_shared_ai_key: one Claude Console key for everyone on a server with
-- accounts (`access::ai_key`). The key itself isn't here: it is sealed beside
-- the server's other secrets. Times are Unix milliseconds, amounts millionths
-- of a US dollar.
--
-- 0006 is another change's. The list takes the steps in either order.

-- The key that is shared now, if one is.
CREATE TABLE ai_key (
  one           INTEGER PRIMARY KEY CHECK (one = 1),
  key_id        TEXT    NOT NULL,              -- new with every key; names the sealed value
  name          TEXT    NOT NULL,
  last4         TEXT    NOT NULL CHECK (length(last4) = 4),
  added_at      INTEGER NOT NULL,
  tested_at     INTEGER NOT NULL,
  use_kind      TEXT    NOT NULL CHECK (use_kind IN ('everyone','chosen')),
  state         TEXT    NOT NULL CHECK (state IN ('working','refused','unreachable')),
  state_at      INTEGER NOT NULL
);

-- Who may use it when `use_kind` is 'chosen'. An agent's id is
-- `<person's principal id>/<seat id>`, as for spending.
CREATE TABLE ai_key_users (
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  PRIMARY KEY (scope, subject_id)
);

-- What a person chose for new runs. No row: the shared key where they may use
-- it, otherwise their own sign-in.
CREATE TABLE ai_account_defaults (
  principal_id  TEXT    PRIMARY KEY,
  account       TEXT    NOT NULL CHECK (account IN ('shared','own'))
);

-- Requests that were sent and not counted yet, with the most they may cost.
-- One that is still here when the server starts was cut off with it.
CREATE TABLE ai_key_open (
  request_id    TEXT    PRIMARY KEY,
  principal_id  TEXT    NOT NULL,
  run_id        TEXT    NOT NULL,
  session_id    TEXT    NOT NULL,
  agent_id      TEXT,                          -- the seat's own id
  agent_name    TEXT,
  amount        INTEGER NOT NULL CHECK (amount >= 0),
  at_ms         INTEGER NOT NULL
);
