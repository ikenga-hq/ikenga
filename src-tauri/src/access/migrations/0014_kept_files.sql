-- 0014_kept_files: the files of somebody whose access has ended
-- (`access::kept_files`). They stay on the server, closed, and Ikenga asks
-- its owner what to do with them. Nothing is deleted before the owner says
-- so. The row is made with the ending and goes when they come back. T1 only;
-- under T0 the table stays empty. Times are Unix milliseconds.
CREATE TABLE kept_files (
  principal_id  TEXT    PRIMARY KEY,
  -- When Ikenga asks. NULL = the owner decides without being asked.
  ask_at        INTEGER,
  -- Who chose that, when it isn't what an ending starts with.
  kept_by       TEXT,
  kept_at       INTEGER,
  -- When the owner got a notice that it is time.
  told_at       INTEGER,
  -- The owner said to delete them: from here on they are given up.
  deleting_at   INTEGER,
  deleted_by    TEXT,
  -- They were moved out of the person's folder, and then deleted.
  moved_at      INTEGER,
  deleted_at    INTEGER,
  -- What there was.
  files         INTEGER,
  bytes         INTEGER,
  -- Why the last try came to nothing.
  problem       TEXT,
  CHECK ((deleting_at IS NULL) = (deleted_by IS NULL)),
  CHECK (moved_at IS NULL OR deleting_at IS NOT NULL),
  CHECK (deleted_at IS NULL OR moved_at IS NOT NULL)
);

-- Whoever left before there was this table: 30 days from then.
INSERT INTO kept_files (principal_id, ask_at)
  SELECT principal_id, ended_at + 2592000000 FROM ended_access;
