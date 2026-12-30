-- 0008_agent_lists: what the Access page on a server knows about people whose
-- own part of it isn't running (`access::org`). Names only, never a value.
-- Times are Unix milliseconds.

-- The agents of one person, as their own part of the server last said:
-- a JSON list of {"name", "projects"}.
CREATE TABLE agent_lists (
  principal_id  TEXT    PRIMARY KEY,
  agents        TEXT    NOT NULL,
  seen_at       INTEGER NOT NULL
);

-- The names of the keys that are set for everyone, and for each account, as
-- they last were, to log what was added and removed since.
CREATE TABLE key_lists (
  reach         TEXT    NOT NULL CHECK (reach IN ('everyone','account')),
  principal_id  TEXT    NOT NULL DEFAULT '',   -- '' = everyone
  names         TEXT    NOT NULL,              -- a JSON list
  at_ms         INTEGER NOT NULL,
  PRIMARY KEY (reach, principal_id),
  CHECK ((reach = 'everyone') = (principal_id = ''))
);
