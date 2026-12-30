-- 0011_services: who may use a service with the organization's own key, on a
-- server with accounts (`access::services`). GitHub is the only service so
-- far. The key itself isn't here: it is sealed beside the server's other
-- secrets. T1 only; under T0 the tables stay empty. Times are Unix
-- milliseconds.

CREATE TABLE services (
  service       TEXT    PRIMARY KEY CHECK (service IN ('github')),
  key_id        TEXT    NOT NULL,              -- new with every key; names the sealed value
  account       TEXT    NOT NULL,              -- whose key it is there
  last4         TEXT    NOT NULL CHECK (length(last4) = 4),
  added_at      INTEGER NOT NULL,
  added_by      TEXT    NOT NULL,
  tested_at     INTEGER NOT NULL,
  state         TEXT    NOT NULL CHECK (state IN ('working','refused','unreachable')),
  state_at      INTEGER NOT NULL
);

-- What a person or an agent may do. An agent's id is
-- `<person's principal id>/<seat id>`, as for spending. The owner needs none.
CREATE TABLE service_grants (
  service       TEXT    NOT NULL,
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  name          TEXT    NOT NULL,              -- as it was when it was given
  level         TEXT    NOT NULL CHECK (level IN ('look','ask','use')),
  every_repo    INTEGER NOT NULL CHECK (every_repo IN (0,1)),
  -- Deleting something for good waits for an answer at any level.
  ask_deletes   INTEGER NOT NULL DEFAULT 0 CHECK (ask_deletes IN (0,1)),
  ends_at       INTEGER,
  given_at      INTEGER NOT NULL,
  given_by      TEXT    NOT NULL,
  PRIMARY KEY (service, scope, subject_id)
);

-- `owner/name`, in small letters.
CREATE TABLE service_grant_repos (
  service       TEXT    NOT NULL,
  scope         TEXT    NOT NULL,
  subject_id    TEXT    NOT NULL,
  repo          TEXT    NOT NULL CHECK (repo = lower(repo)),
  PRIMARY KEY (service, scope, subject_id, repo),
  FOREIGN KEY (service, scope, subject_id)
    REFERENCES service_grants (service, scope, subject_id) ON DELETE CASCADE
);

-- One kind of change that needs no more asking, in one project.
CREATE TABLE service_always (
  service       TEXT    NOT NULL,
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  repo          TEXT    NOT NULL,
  action        TEXT    NOT NULL,
  given_at      INTEGER NOT NULL,
  given_by      TEXT    NOT NULL,
  PRIMARY KEY (service, scope, subject_id, repo, action)
);

-- What waits for an answer: one request to the service, kept whole so that
-- exactly this is sent, or the wish to have access at all.
CREATE TABLE service_asks (
  ask_id        TEXT    PRIMARY KEY,
  service       TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('use','access')),
  principal_id  TEXT    NOT NULL,
  agent_id      TEXT,                          -- the seat's own id
  agent_name    TEXT,
  repo          TEXT,                          -- as it was written
  level         TEXT             CHECK (level IN ('look','ask','use')),
  reason        TEXT    NOT NULL DEFAULT '',
  method        TEXT,
  path          TEXT,
  content_type  TEXT,
  body          BLOB,
  action        TEXT,
  words         TEXT    NOT NULL DEFAULT '',
  deletes       INTEGER NOT NULL DEFAULT 0,
  digest        TEXT    NOT NULL,
  asked_at      INTEGER NOT NULL,
  ends_at       INTEGER NOT NULL,
  -- 'unknown': it was being sent when the server stopped.
  state         TEXT    NOT NULL DEFAULT 'waiting'
                        CHECK (state IN ('waiting','sending','done','denied','over','unknown')),
  answered_by   TEXT,
  answered_at   INTEGER,
  -- What the service said.
  status        INTEGER,
  answer_type   TEXT,
  answer        BLOB,
  -- Whoever asked has heard it: the same request is a new one then.
  told_at       INTEGER,
  CHECK ((kind = 'use') = (method IS NOT NULL)),
  CHECK (kind = 'use' OR level IS NOT NULL)
);
CREATE INDEX service_asks_open ON service_asks (state, ends_at);
CREATE INDEX service_asks_same ON service_asks (principal_id, digest, asked_at);

-- How often, by day (UTC): what the pages show of the last week.
CREATE TABLE service_days (
  service       TEXT    NOT NULL,
  scope         TEXT    NOT NULL,
  subject_id    TEXT    NOT NULL,
  day           INTEGER NOT NULL,              -- days since 1970
  used          INTEGER NOT NULL DEFAULT 0,
  asked         INTEGER NOT NULL DEFAULT 0,
  refused       INTEGER NOT NULL DEFAULT 0,
  last_at       INTEGER,
  PRIMARY KEY (service, scope, subject_id, day)
);
