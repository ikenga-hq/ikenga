//! Path resolution against the user's filesystem allowlist.
//!
//! Lives outside `commands/` because the headless daemon needs it and
//! `commands/` is desktop-only — every module in there is built around
//! `#[tauri::command]` and an `AppHandle`, which do not exist in a build
//! without the webview runtime. This function needs neither: it is pure path
//! math plus a read of the process-global root set.
//!
//! `commands` re-exports it, so the ~300 existing call sites are unchanged.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};

use crate::server::shared::win_path::way_out;

/// Resolve `~/...` and env vars, then enforce the user-configurable allowlist
/// (see `crate::fs_roots`). Returns the canonical absolute path.
///
/// The active root set lives in a process-global `OnceLock` set by
/// `lib.rs::run` during `.setup()` (and by `server::run_server` in the
/// daemon), so this function does not need to thread `tauri::State` through
/// every fs command + the viewer.
pub fn resolve_allowlisted(input: &str) -> Result<PathBuf> {
    check_allowlisted(&expand_absolute(input)?)
}

/// The input half of [`resolve_allowlisted`]: `~` / env-var expansion, then
/// made absolute against the process cwd. No allowlist check. Split out so
/// the daemon's `PathGuard` resolves a caller's path exactly as the desktop
/// does and only swaps the root set it checks against.
pub(crate) fn expand_absolute(input: &str) -> Result<PathBuf> {
    expand_against(input, None)
}

/// [`expand_absolute`] with the base a RELATIVE path is joined to: `Some(root)`
/// for a share member (a relative path means "inside what was shared", never
/// the daemon's cwd, which is the Owner's), `None` for the process cwd.
/// `~` is not expanded when a base is given: a member has no home of their
/// own on this host, and the Owner's must not be reachable by spelling.
pub(crate) fn expand_against(input: &str, base: Option<&Path>) -> Result<PathBuf> {
    if base.is_some() && (input == "~" || input.starts_with("~/") || input.starts_with("~\\")) {
        return Err(anyhow!("home expansion is not available here"));
    }
    let expanded = if base.is_some() {
        // Variables still expand (and are then confined by the guard); a bare
        // `~` was refused above, so `shellexpand::env` is enough.
        shellexpand::env(input).map(|c| c.into_owned())
    } else {
        shellexpand::full(input).map(|c| c.into_owned())
    }
    .map_err(|e| anyhow!("shellexpand failed: {e}"))?;
    let path = PathBuf::from(&expanded);
    Ok(if path.is_absolute() {
        path
    } else {
        match base {
            Some(b) => b.join(path),
            None => std::env::current_dir()?.join(path),
        }
    })
}

/// Enforce the allowlist on a path the *operating system* handed us — a
/// `notify` event path, say — rather than one the user typed.
///
/// Deliberately does no shell expansion. `resolve_allowlisted` starts from
/// user input, so `~` and `$VAR` in it are meant to expand; a path that came
/// back from the filesystem is already literal, and a file genuinely named
/// `$HOME` would expand into a check about an entirely different file.
///
/// This exists because `resolve_allowlisted` canonicalizes a watch ROOT
/// exactly once, at watch time, and nothing re-checked the individual paths a
/// watcher then reported. A symlinked directory planted inside a watched root
/// can make the kernel report paths whose canonical form sits outside every
/// allowed root. On the desktop that only ever reached the same user who owns
/// the files; over a network socket it leaks filenames and write timing to
/// whoever holds the token. `fs_watch` calls this on every event path.
pub fn check_allowlisted(path: &Path) -> Result<PathBuf> {
    let canonical = canonical_for_check(path)?;
    if !is_allowed(&canonical)? {
        return Err(anyhow!("path outside allowlist: {}", canonical.display()));
    }
    Ok(canonical)
}

/// Whether `abs` stays on this computer, or on one that a folder on the list is on. Before
/// anything that follows links: a link in a project can lead to someone else's computer, and
/// asking whether a file is there is already a call to it. Only on Windows can one do that.
///
/// The link can be changed between this and the use of the path. That takes someone who already
/// writes in the folder, and they can do more than that.
pub(crate) fn stays(abs: &Path) -> Result<()> {
    // Most paths have no way out at all, so the list needn't be read.
    if way_out(abs, &[]).is_none() {
        return Ok(());
    }
    let listed = crate::fs_roots::current().map_or_else(Vec::new, |r| r.reached());
    match way_out(abs, &listed) {
        None => Ok(()),
        Some(out) if out.by_link => Err(anyhow!(
            "This is a link to another computer (`{}`). Ikenga doesn’t follow it. To work there, add that folder as a project.",
            out.shown()
        )),
        Some(_) => Err(anyhow!("path outside allowlist: {}", abs.display())),
    }
}

/// The canonicalisation half of [`check_allowlisted`], split out so it can be
/// tested without touching the process-global root set (a `OnceLock`, so a
/// test that installed one would fix it for the whole test binary).
///
/// `canonicalize` requires the path to exist. For writes to new files — and
/// for the `remove` events a watcher reports after the file is already gone —
/// we canonicalize the parent and re-attach the filename so the allowlist
/// check still works. Note that this resolves symlinks: that is the entire
/// point, since a symlink is how an in-root path reaches out-of-root content.
pub(crate) fn canonical_for_check(abs: &Path) -> Result<PathBuf> {
    stays(abs)?;
    if abs.exists() {
        return Ok(abs.canonicalize()?);
    }
    let Some(parent) = abs.parent() else {
        return Err(anyhow!("path has no parent: {}", abs.display()));
    };
    if !parent.exists() {
        return Err(anyhow!("path does not exist: {}", abs.display()));
    }
    let parent_canon = parent.canonicalize()?;
    Ok(match abs.file_name() {
        Some(name) => parent_canon.join(name),
        None => parent_canon,
    })
}

// ── a link itself ────────────────────────────────────────────────────────────
//
// Everything above follows links, which is right for what reads or writes a file's
// contents. Renaming, moving or deleting is about the entry in its folder: done to
// where a link leads, it takes away another file than the one that was picked.

/// The link at `abs`, as the entry it is: its folder canonical, its own name
/// unchanged. `None` when there is no link there; then the canonical path names the
/// entry, and the checks on that are the ones to make.
///
/// On Windows a junction is a link too.
pub(crate) fn link_at(abs: &Path) -> Result<Option<PathBuf>> {
    // `link/` and `link/.` would be answered for what the link leads to.
    let abs: PathBuf = abs.components().collect();
    let (Some(parent), Some(name)) = (abs.parent(), abs.file_name()) else {
        return Ok(None);
    };
    // The link itself may lead anywhere. The way to it may not, and looking goes that way.
    stays(parent)?;
    if !std::fs::symlink_metadata(&abs).is_ok_and(|m| m.file_type().is_symlink()) {
        return Ok(None);
    }
    let parent = parent.canonicalize()?;
    let name = own_name(&parent, name)?;
    Ok(Some(parent.join(name)))
}

#[cfg(not(windows))]
fn own_name(_: &Path, name: &std::ffi::OsStr) -> Result<std::ffi::OsString> {
    Ok(name.to_os_string())
}

/// Windows finds an entry by other names as well: in another case, by its short name
/// (`LINK~1`), with dots or spaces behind it, with a stream. Only its own name is
/// taken, so that no check is passed under another one.
#[cfg(windows)]
fn own_name(parent: &Path, name: &std::ffi::OsStr) -> Result<std::ffi::OsString> {
    let wanted = name.to_string_lossy().to_lowercase();
    std::fs::read_dir(parent)?
        .flatten()
        .map(|e| e.file_name())
        .find(|n| n.to_string_lossy().to_lowercase() == wanted)
        .ok_or_else(|| anyhow!("no link is called that: {}", parent.join(name).display()))
}

pub(crate) const REACHED_THROUGH: &str =
    "one of the folders Ikenga works in is reached through this link, so it stays";

/// Whether one of `folders`, as they are written down, is reached through `link`
/// (from [`link_at`]). Without the link that folder would be gone from the app.
pub(crate) fn is_on_the_way(link: &Path, folders: &[PathBuf]) -> bool {
    folders
        .iter()
        .flat_map(|f| links_on_the_way(f))
        .any(|l| is_same_entry(&l, link))
}

/// The links that are followed to get to `path`, those that links lead to included.
fn links_on_the_way(path: &Path) -> Vec<PathBuf> {
    use std::path::Component;
    // As many as Linux follows before it calls it a loop.
    const MOST: usize = 40;
    let mut links = Vec::new();
    let mut at = PathBuf::new();
    let mut left: Vec<std::ffi::OsString> = Vec::new();
    let push = |left: &mut Vec<std::ffi::OsString>, p: &Path| {
        left.extend(p.components().rev().map(|c| c.as_os_str().to_os_string()));
    };
    push(&mut left, path);
    while let Some(part) = left.pop() {
        match Path::new(&part).components().next() {
            Some(Component::ParentDir) => {
                at.pop();
            }
            Some(Component::Normal(name)) => {
                let next = at.join(name);
                let is_link =
                    std::fs::symlink_metadata(&next).is_ok_and(|m| m.file_type().is_symlink());
                match std::fs::read_link(&next) {
                    Ok(to) if is_link && links.len() < MOST => {
                        links.push(next);
                        // A `to` from the root starts over: its first part replaces `at`.
                        push(&mut left, &to);
                    }
                    _ => at = next,
                }
            }
            Some(Component::CurDir) | None => {}
            // The root, or on Windows a drive: `push` starts over at either.
            Some(_) => at.push(&part),
        }
    }
    links
}

#[cfg(unix)]
pub(crate) fn is_same_entry(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let id = |p: &Path| std::fs::symlink_metadata(p).map(|m| (m.dev(), m.ino()));
    matches!((id(a), id(b)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(not(unix))]
pub(crate) fn is_same_entry(a: &Path, b: &Path) -> bool {
    let own = |p: &Path| link_at(p).ok().flatten();
    own(a).is_some() && own(a) == own(b)
}

/// [`resolve_allowlisted`] for what renames, moves or deletes: a link is the link
/// itself, and may lead anywhere. `folders`: more that must stay reachable
/// ([`is_on_the_way`]) than the ones on the list.
pub fn resolve_entry_allowlisted(input: &str, folders: &[PathBuf]) -> Result<PathBuf> {
    let abs = expand_absolute(input)?;
    let Some(link) = link_at(&abs)? else {
        return check_allowlisted(&abs);
    };
    if !link
        .parent()
        .is_some_and(|p| is_allowed(p).unwrap_or(false))
    {
        return Err(anyhow!("path outside allowlist: {}", link.display()));
    }
    let listed = crate::fs_roots::current().map_or_else(Vec::new, |r| r.named());
    if is_on_the_way(&link, &listed) || is_on_the_way(&link, folders) {
        return Err(anyhow!(REACHED_THROUGH));
    }
    Ok(link)
}

fn is_allowed(path: &Path) -> Result<bool> {
    let roots = crate::fs_roots::current().ok_or_else(|| anyhow!("fs_roots not initialized"))?;
    Ok(roots.is_allowed(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_roots::FsRoots;

    /// The composition that closes the watcher leak: canonicalising an event
    /// path resolves a symlink planted inside the watched root, and the
    /// resulting path then fails `is_allowed`.
    ///
    /// Driven against a locally-built `FsRoots` rather than `check_allowlisted`
    /// itself because the active root set is a process-global `OnceLock` —
    /// installing one here would pin it for every other test in the binary.
    #[cfg(unix)]
    #[test]
    fn canonicalising_an_event_path_defeats_an_in_root_symlink() {
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path().join("watched");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("mine.txt"), b"ok").unwrap();
        std::fs::write(outside.join("secret.txt"), b"no").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();

        let roots = FsRoots::load(tmp.path().join("fs_roots.json")).unwrap();
        roots.add(&root.to_string_lossy()).unwrap();

        // In-root file: canonical form stays under the root and is allowed.
        let mine = canonical_for_check(&root.join("mine.txt")).unwrap();
        assert!(roots.is_allowed(&mine), "in-root file must stay allowed");

        // Reached through the symlink: canonical form lands outside.
        let leaked = canonical_for_check(&root.join("escape/secret.txt")).unwrap();
        assert!(
            leaked.starts_with(outside.canonicalize().unwrap()),
            "canonicalize must resolve the symlink, got {}",
            leaked.display()
        );
        assert!(
            !roots.is_allowed(&leaked),
            "out-of-root target must be refused, got {}",
            leaked.display()
        );
    }

    /// A `remove` event names a path that no longer exists; the parent
    /// fallback has to keep working or every deletion would be dropped.
    #[test]
    fn a_deleted_path_still_canonicalises_via_its_parent() {
        let tmp = tempfile::TempDir::new().unwrap();
        let gone = tmp.path().join("gone.txt");
        let canon = canonical_for_check(&gone).unwrap();
        assert_eq!(canon.file_name().unwrap(), "gone.txt");
        assert!(canon.starts_with(tmp.path().canonicalize().unwrap()));
    }

    #[test]
    fn a_relative_path_joins_the_given_base_not_the_cwd() {
        let base = Path::new("/srv/shared");
        assert_eq!(
            expand_against("docs/a.md", Some(base)).unwrap(),
            PathBuf::from("/srv/shared/docs/a.md")
        );
        assert_eq!(
            expand_against("/abs/b.md", Some(base)).unwrap(),
            PathBuf::from("/abs/b.md")
        );
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(expand_against("x.md", None).unwrap(), cwd.join("x.md"));
    }

    #[test]
    fn home_is_refused_when_a_base_is_given() {
        let base = Path::new("/srv/shared");
        for p in ["~", "~/notes.md", "~/.ssh/id_rsa"] {
            assert!(expand_against(p, Some(base)).is_err(), "{p}");
        }
        assert!(expand_against("~", None).is_ok());
    }

    #[test]
    fn a_path_whose_parent_is_missing_is_an_error() {
        let tmp = tempfile::TempDir::new().unwrap();
        let nested = tmp.path().join("no-such-dir/child.txt");
        assert!(canonical_for_check(&nested).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_its_folder_and_its_own_name() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("real/sub")).unwrap();
        std::fs::write(root.join("real/a.txt"), "a").unwrap();
        symlink(root.join("real"), root.join("way")).unwrap();
        symlink("a.txt", root.join("real/link")).unwrap();
        symlink("gone", root.join("real/broken")).unwrap();
        let at = |p: &str| link_at(&root.join(p)).unwrap();
        // A link in the folder's own path is followed, the last one isn't.
        assert_eq!(at("way/link"), Some(root.join("real/link")));
        assert_eq!(at("way/sub/../broken"), Some(root.join("real/broken")));
        for own in ["way", "way/", "way/.", "real/../way"] {
            assert_eq!(at(own), Some(root.join("way")), "{own}");
        }
        for no in [
            "real",
            "way/a.txt",
            "way/sub",
            "way/..",
            "missing",
            "missing/x",
        ] {
            assert_eq!(at(no), None, "{no}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_links_on_the_way_are_all_of_them() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("real/deep")).unwrap();
        symlink("../b", root.join("real/a")).unwrap();
        symlink(root.join("real/deep"), root.join("b")).unwrap();
        symlink("loop", root.join("loop")).unwrap();
        let through = root.join("real/a/not-made-yet");
        let on = |l: &str| is_on_the_way(&root.join(l), std::slice::from_ref(&through));
        assert!(on("real/a") && on("b"));
        assert!(!on("loop") && !on("real"));
        // It ends.
        assert!(is_on_the_way(&root.join("loop"), &[root.join("loop/x")]));
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    #[test]
    fn nothing_is_asked_of_another_computer_that_a_link_leads_to() {
        let tmp = tempfile::tempdir().unwrap();
        let link = tmp.path().join("far");
        let away = tempfile::tempdir().unwrap();
        std::fs::write(away.path().join("a.txt"), "x").unwrap();
        crate::test_paths::link_to_another_computer(away.path(), &link);
        for path in [link.clone(), link.join("a.txt"), link.join("not there")] {
            let said = canonical_for_check(&path).unwrap_err().to_string();
            assert!(
                said.starts_with(r"This is a link to another computer (`\\127.0.0.1\"),
                "{said}"
            );
        }
        // The link itself can be renamed or deleted; what is behind it can't be reached so.
        assert!(link_at(&link).unwrap().is_some());
        assert!(link_at(&link.join("a.txt")).is_err());
        let there = crate::test_paths::on_another_computer(away.path());
        let said = canonical_for_check(&there).unwrap_err();
        assert!(said.to_string().starts_with("path outside allowlist"), "{said}");
    }
}
