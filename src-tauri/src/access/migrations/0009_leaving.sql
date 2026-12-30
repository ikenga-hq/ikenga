-- 0009_leaving: what is left for the owner to do once somebody's access has
-- ended (`access::leaving`). Names only, never a value. Rows go with the
-- ending they were noted at: a new one starts over, and coming back removes
-- them. T1 only; under T0 the tables stay empty. Times are Unix milliseconds.
CREATE TABLE leaving (
  principal_id  TEXT    PRIMARY KEY
                        CHECK (length(principal_id) = 36 AND principal_id = lower(principal_id)),
  noted_at      INTEGER NOT NULL,
  -- 0: the keys given to their account couldn't be read, so the list may be short.
  keys_known    INTEGER NOT NULL CHECK (keys_known IN (0, 1))
);

CREATE TABLE leaving_items (
  principal_id  TEXT    NOT NULL REFERENCES leaving (principal_id) ON DELETE CASCADE,
  -- A key set for everyone, a key given to their account, a service Ikenga
  -- knows, and a place the owner wrote down.
  kind          TEXT    NOT NULL CHECK (kind IN ('everyone','account','service','own')),
  name          TEXT    NOT NULL,
  -- NULL = still to do.
  answer        TEXT             CHECK (answer IN ('done','not_needed')),
  answered_at   INTEGER,
  answered_by   TEXT,
  PRIMARY KEY (principal_id, kind, name),
  CHECK ((answer IS NULL) = (answered_at IS NULL) AND (answer IS NULL) = (answered_by IS NULL))
);

-- The places the owner wrote down, for the next person who leaves.
CREATE TABLE leaving_places (
  name      TEXT    PRIMARY KEY COLLATE NOCASE,
  added_at  INTEGER NOT NULL
);
