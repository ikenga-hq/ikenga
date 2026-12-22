-- 0075_chi_cache_live_sessions.sql
-- Live conversations (docs/chat/spec.md §4.3): a session the server's session
-- host owns, kept in the same table as one-shot runs so lists, seats and
-- notifications see it.
--
--   session_mode  'one-shot' for a `chi_run` (every row before this), 'live'
--                 for a hosted session. `chi_resume` / `chi_cancel` refuse a
--                 live row: only the host may start a process on it.
--   live_state    starting | idle | running | needs_you | failed |
--                 interrupted | parked | in_terminal; NULL for one-shot rows.
--                 `status` keeps its existing vocabulary beside it.
--   title         editable; defaults to the first line of the first prompt.
--   project_id    set at creation, not inferred from `cwd` later.
--   log_epoch     names one life of `chi-cache/<run_id>.events.ndjson`; a new
--                 log gets a new epoch, which tells devices to start over.
--   archived_at   ms; hidden from lists. Ikenga never deletes the session.
--   engine_pid    its engine process, so the next server can end one that
--                 outlived a crash. Not `pid`: that is a detached chi-runner,
--                 and the run sweep settles rows by it.
ALTER TABLE chi_cache ADD COLUMN session_mode TEXT NOT NULL DEFAULT 'one-shot';

ALTER TABLE chi_cache ADD COLUMN live_state TEXT;

ALTER TABLE chi_cache ADD COLUMN title TEXT;

ALTER TABLE chi_cache ADD COLUMN project_id TEXT;

ALTER TABLE chi_cache ADD COLUMN log_epoch TEXT;

ALTER TABLE chi_cache ADD COLUMN archived_at INTEGER;

ALTER TABLE chi_cache ADD COLUMN engine_pid INTEGER;

CREATE INDEX IF NOT EXISTS idx_chi_cache_live
  ON chi_cache(session_mode, last_seen_at);
