-- 0010_handovers: what becomes of the projects of somebody whose access has
-- ended (`access::handover`). A row that is done stays, also when the person
-- comes back: it says where the project is now, for everybody who still knows
-- it under its old name. T1 only; under T0 the table stays empty. Times are
-- Unix milliseconds.
CREATE TABLE handovers (
  id              TEXT    PRIMARY KEY CHECK (length(id) = 36 AND id = lower(id)),
  from_principal  TEXT    NOT NULL,
  from_project    TEXT    NOT NULL,                -- the id it had there
  name            TEXT    NOT NULL,
  noted_at        INTEGER NOT NULL,
  -- Nothing decided; kept where it is, closed; offered to somebody; being
  -- copied; theirs now.
  state           TEXT    NOT NULL DEFAULT 'open'
                          CHECK (state IN ('open','kept','offered','copying','done')),
  to_principal    TEXT,
  offered_at      INTEGER,
  offered_by      TEXT,
  declined_by     TEXT,
  -- Why the last try came to nothing.
  problem         TEXT,
  -- Set once the copy is complete and compared: from here on it is finished,
  -- also after a restart.
  to_root         TEXT,
  to_project      TEXT,
  done_at         INTEGER,
  -- Of its conversations: that can be gone on with, and that can be read.
  going_on        INTEGER,
  read_only       INTEGER,
  CHECK ((state IN ('offered','copying','done')) = (to_principal IS NOT NULL)),
  CHECK ((state = 'done') = (done_at IS NOT NULL)),
  CHECK (state <> 'done' OR to_project IS NOT NULL)
);
CREATE UNIQUE INDEX handovers_undecided ON handovers (from_principal, from_project)
  WHERE state <> 'done';
CREATE INDEX handovers_from ON handovers (from_principal, from_project, done_at);
CREATE INDEX handovers_to   ON handovers (to_principal) WHERE state = 'offered';

-- The same table with one kind more: a file in a project that was handed
-- over, that may hold a key they know.
CREATE TABLE leaving_items_new (
  principal_id  TEXT    NOT NULL REFERENCES leaving (principal_id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL CHECK (kind IN ('everyone','account','service','own','file')),
  name          TEXT    NOT NULL,
  -- NULL = still to do.
  answer        TEXT             CHECK (answer IN ('done','not_needed')),
  answered_at   INTEGER,
  answered_by   TEXT,
  PRIMARY KEY (principal_id, kind, name),
  CHECK ((answer IS NULL) = (answered_at IS NULL) AND (answer IS NULL) = (answered_by IS NULL))
);
INSERT INTO leaving_items_new (principal_id, kind, name, answer, answered_at, answered_by)
  SELECT principal_id, kind, name, answer, answered_at, answered_by
    FROM leaving_items ORDER BY rowid;
DROP TABLE leaving_items;
ALTER TABLE leaving_items_new RENAME TO leaving_items;
