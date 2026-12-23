-- Host-backed per-package storage. Package pages run at an opaque origin (see
-- pkg-iframe-host.tsx), where the browser's own localStorage throws, so their
-- key/value state is kept here, scoped to the owning package.
--
-- No FOREIGN KEY to pkg_installed, deliberately. The kernel persists an
-- install with INSERT OR REPLACE INTO pkg_installed, which on a package UPDATE
-- deletes the old row and reinserts it; a child row with ON DELETE CASCADE
-- would be wiped on every update, taking a package's saved state (e.g. unsaved
-- Studio drafts) with it. These rows are therefore independent: they outlive an
-- update, and they outlive an uninstall as well — the pre-opaque behaviour was
-- that this state lived in the shell's own localStorage and survived uninstall
-- and reinstall, so a reinstall-to-fix-a-problem does not lose unsaved work.
-- They are cleared only on an explicit request through the kernel's package-row
-- cleanup paths, alongside the other pkg_* rows.
CREATE TABLE IF NOT EXISTS pkg_local_storage (
  pkg_id     TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pkg_id, key)
);
