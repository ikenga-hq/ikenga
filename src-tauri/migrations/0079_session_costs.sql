-- 0079_session_costs.sql
-- What a Claude session in a terminal has cost, for Replay
-- (`server::shared::session_costs`): the last figure its statusline gave. The
-- session's own record has it only sometimes.
--
--   session_id  Claude's id of the session.
--   usd         of all of it so far. Claude goes on from it on `--resume`.
--   updated_at  ms. Dropped after 30 days, as Claude drops the record.
CREATE TABLE IF NOT EXISTS session_costs (
  session_id  TEXT PRIMARY KEY,
  usd         REAL NOT NULL,
  updated_at  INTEGER NOT NULL
);
