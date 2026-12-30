-- 0013_stopped_agents: agents whose access was stopped, all of it at once
-- (`access::agents`), on a server with accounts. What each was given stays
-- where it is written, and counts again once the agent is allowed again. T1
-- only; under T0 the table stays empty.

CREATE TABLE stopped_agents (
  agent_id      TEXT    PRIMARY KEY,           -- `<person's principal id>/<seat id>`, as for spending
  name          TEXT    NOT NULL,              -- as it was when it was stopped
  stopped_at    INTEGER NOT NULL,              -- Unix milliseconds
  stopped_by    TEXT    NOT NULL,
  -- The owner stopped it, so only the owner allows it again.
  by_owner      INTEGER NOT NULL CHECK (by_owner IN (0,1))
);
