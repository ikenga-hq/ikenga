-- Who added and last changed a to-do or a scratchpad, and which of its text the
-- person wrote (docs: src-tauri/src/iyke/work_lists.rs).
--
-- Writers name themselves ("you" for the app, "@lead" for a seat). Old rows, and
-- callers that give no name, stay NULL: "someone", never a guess.
--
-- `person_fields`: JSON array of the to-do fields whose present value the person
-- set. `person_wrote_at`: when the person's own text went into a scratchpad, for
-- as long as it is still there. A writer that hasn't read those is refused.
ALTER TABLE iyke_todos ADD COLUMN created_by TEXT;
ALTER TABLE iyke_todos ADD COLUMN updated_by TEXT;
ALTER TABLE iyke_todos ADD COLUMN person_fields TEXT NOT NULL DEFAULT '[]';

ALTER TABLE iyke_scratchpads ADD COLUMN updated_by TEXT;
ALTER TABLE iyke_scratchpads ADD COLUMN person_wrote_at INTEGER;

-- Nobody recorded who wrote what is already here. Losing the person's words is
-- the worse mistake, so existing text counts as theirs until a writer that has
-- read it replaces it.
UPDATE iyke_scratchpads SET person_wrote_at = updated_at WHERE body <> '';
UPDATE iyke_todos
  SET person_fields = CASE WHEN COALESCE(body, '') = '' THEN '["title"]' ELSE '["title","body"]' END;
