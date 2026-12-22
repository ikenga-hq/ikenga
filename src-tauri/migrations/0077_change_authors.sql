-- 0077_change_authors.sql
-- Who changed which lines of a file, for the Changes tab
-- (`server::shared::changes::authors`). Written from the edit reports of
-- sessions' hooks; a line no report explains has no author.
--
--   path        absolute, links in its folders resolved.
--   who         JSON [{id, seat}]: terminal ids, with the seat at the time.
--   lines       10 bytes a line, in order: 8 of a SHA-256 of its text, then
--               an index into `who` plus one (little-endian; 0 = not known).
--               Never the text.
--   removed     JSON [[by, [hash, ...]], ...]: runs of lines an edit took out.
--   last        JSON {who, at, sha}: the last reported edit, and a SHA-256 of
--               the file right after it. NULL once something else changed it.
--   updated_at  ms. Rows untouched for 90 days are dropped.
CREATE TABLE IF NOT EXISTS change_authors (
  path        TEXT PRIMARY KEY,
  who         TEXT NOT NULL,
  lines       BLOB NOT NULL,
  removed     TEXT NOT NULL,
  last        TEXT,
  updated_at  INTEGER NOT NULL
);
