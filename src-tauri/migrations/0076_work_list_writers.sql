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
