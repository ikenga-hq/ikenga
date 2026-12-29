-- 0012_more_shared_keys: one shared key for each service (`access::ai_key`),
-- where there was one for Claude alone. What there is stays Claude's.

ALTER TABLE ai_key RENAME TO ai_key_before;
CREATE TABLE ai_key (
  provider      TEXT    PRIMARY KEY CHECK (provider IN ('anthropic','openai','openrouter')),
  key_id        TEXT    NOT NULL UNIQUE,       -- new with every key; names the sealed value
  name          TEXT    NOT NULL,
  last4         TEXT    NOT NULL CHECK (length(last4) = 4),
  added_at      INTEGER NOT NULL,
  tested_at     INTEGER NOT NULL,
  use_kind      TEXT    NOT NULL CHECK (use_kind IN ('everyone','chosen')),
  state         TEXT    NOT NULL CHECK (state IN ('working','refused','unreachable')),
  state_at      INTEGER NOT NULL
);
INSERT INTO ai_key (provider, key_id, name, last4, added_at, tested_at, use_kind, state, state_at)
  SELECT 'anthropic', key_id, name, last4, added_at, tested_at, use_kind, state, state_at
  FROM ai_key_before;
DROP TABLE ai_key_before;

ALTER TABLE ai_key_users RENAME TO ai_key_users_before;
CREATE TABLE ai_key_users (
  provider      TEXT    NOT NULL CHECK (provider IN ('anthropic','openai','openrouter')),
  scope         TEXT    NOT NULL CHECK (scope IN ('person','agent')),
  subject_id    TEXT    NOT NULL,
  PRIMARY KEY (provider, scope, subject_id)
);
INSERT INTO ai_key_users (provider, scope, subject_id)
  SELECT 'anthropic', scope, subject_id FROM ai_key_users_before;
DROP TABLE ai_key_users_before;

ALTER TABLE ai_account_defaults RENAME TO ai_account_defaults_before;
CREATE TABLE ai_account_defaults (
  principal_id  TEXT    NOT NULL,
  provider      TEXT    NOT NULL CHECK (provider IN ('anthropic','openai','openrouter')),
  account       TEXT    NOT NULL CHECK (account IN ('shared','own')),
  PRIMARY KEY (principal_id, provider)
);
INSERT INTO ai_account_defaults (principal_id, provider, account)
  SELECT principal_id, 'anthropic', account FROM ai_account_defaults_before;
DROP TABLE ai_account_defaults_before;

ALTER TABLE ai_key_open ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic'
  CHECK (provider IN ('anthropic','openai','openrouter'));
