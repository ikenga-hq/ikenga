-- 0005_spending: what people and agents spend on AI, and the limits on it
-- (`access::spending`). Amounts are millionths of a US dollar. Months are
-- `YYYY-MM` in the host's own time zone; other times are Unix milliseconds.
--
-- An agent is always one person's: its `subject_id` is
-- `<person's principal id>/<seat id>`.

-- One row per turn, or per terminal and engine session. A run that goes on
-- past the end of a month, changes hands, or is paid for another way from some
-- point on has one row for each.
CREATE TABLE spending_runs (
  principal_id  TEXT    NOT NULL,
  run_id        TEXT    NOT NULL,
  month         TEXT    NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  billing       TEXT    NOT NULL CHECK (billing IN ('key','own_sign_in','unknown')),
  agent_id      TEXT    NOT NULL DEFAULT '',   -- a subject_id; '' = no agent
  agent_name    TEXT,
  engine        TEXT    NOT NULL,
  provider      TEXT    NOT NULL,
  session_id    TEXT    NOT NULL,              -- the conversation or terminal
  amount        INTEGER CHECK (amount IS NULL OR amount >= 0),   -- NULL = cost not known
  basis         TEXT    CHECK (basis IN ('reported','worked_out')),
  usage         TEXT,                          -- the engine's own token counts, when the cost isn't known
  at_ms         INTEGER NOT NULL,
  PRIMARY KEY (principal_id, run_id, month, billing, agent_id),
  CHECK ((amount IS NULL) = (basis IS NULL))
);
CREATE INDEX spending_runs_month ON spending_runs (month, principal_id);
CREATE INDEX spending_runs_agent ON spending_runs (agent_id, month) WHERE agent_id <> '';

-- Engines count up over a whole conversation. This is how far each count was
-- when it was last added, so that nothing is added twice.
CREATE TABLE spending_meters (
  principal_id  TEXT    NOT NULL,
  meter         TEXT    NOT NULL,              -- <engine>:<the engine's session id>
  session_id    TEXT    NOT NULL,
  total         INTEGER NOT NULL,
  seq           INTEGER NOT NULL,              -- of the last report taken in
  PRIMARY KEY (principal_id, meter)
);

-- subject_id '' is the default for its scope. `amount` NULL is "no limit",
-- which for one subject also overrides the default.
CREATE TABLE spending_limits (
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  amount        INTEGER CHECK (amount IS NULL OR amount > 0),
  set_by        TEXT    NOT NULL,
  set_at        INTEGER NOT NULL,
  PRIMARY KEY (scope, subject_id)
);

-- What was allowed on top of the limit in a month, and whether its warning
-- has been given.
CREATE TABLE spending_months (
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  month         TEXT    NOT NULL,
  extra         INTEGER NOT NULL DEFAULT 0 CHECK (extra >= 0),
  warned_at     INTEGER,
  PRIMARY KEY (scope, subject_id, month)
);

-- Asking to go past a limit. It waits until somebody answers.
CREATE TABLE spending_requests (
  request_id    TEXT    PRIMARY KEY,
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  subject_name  TEXT    NOT NULL,
  principal_id  TEXT    NOT NULL,
  month         TEXT    NOT NULL,
  allowed       INTEGER NOT NULL,              -- the limit and extras it was asked at
  limit_amount  INTEGER NOT NULL,
  session_id    TEXT,
  asked_at      INTEGER NOT NULL,
  answered_at   INTEGER,
  answer        TEXT    CHECK (answer IN ('allowed','stays','not_needed')),
  answered_by   TEXT,
  CHECK ((answered_at IS NULL) = (answer IS NULL))
);
CREATE UNIQUE INDEX spending_requests_open
  ON spending_requests (scope, subject_id, month) WHERE answered_at IS NULL;

-- Notices kept until the place that shows them to a person has taken them: a
-- person's own part of a server may not be running.
CREATE TABLE spending_notices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  principal_id  TEXT    NOT NULL,
  reader        TEXT    NOT NULL CHECK (reader IN ('server','desktop')),
  notice        TEXT    NOT NULL,
  at_ms         INTEGER NOT NULL
);
CREATE INDEX spending_notices_to ON spending_notices (principal_id, reader, id);
