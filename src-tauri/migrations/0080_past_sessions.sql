-- 0080_past_sessions.sql
-- The list of past Claude sessions (`server::shared::claude_sessions::past`).
-- A record can be hundreds of megabytes, so what its first and last lines say
-- is kept here until it changes. It isn't a second copy of what was said.
--
--   place       '' for this computer, 'wsl:<distribution>' for one in WSL.
--   path        of the record, as that system spells it.
--   size, mtime of the record when it was read (bytes, ms). NULL: only a hook
--               in WSL told of the session, and the record wasn't looked at.
--   version     of the reading; another one reads anew.
--   name        a title, or the beginning of the first message.
--   folder      where Claude was started.
--   began, ended  RFC 3339, from the record or the hook.
--   seen_at     ms: the last sign of life.
--   until       ms: in WSL, where nobody may look, the row goes then, as Claude
--               drops the record. NULL here: it goes when the record does.
CREATE TABLE IF NOT EXISTS past_sessions (
  place       TEXT NOT NULL,
  path        TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  size        INTEGER,
  mtime       INTEGER,
  version     INTEGER NOT NULL DEFAULT 0,
  name        TEXT,
  folder      TEXT,
  model       TEXT,
  cost        REAL,
  began       TEXT,
  ended       TEXT,
  seen_at     INTEGER NOT NULL,
  until       INTEGER,
  PRIMARY KEY (place, path)
);
