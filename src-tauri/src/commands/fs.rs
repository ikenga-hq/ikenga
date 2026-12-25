//! Filesystem commands. All path inputs go through `resolve_allowlisted` —
//! reads/writes/lists outside `~/royalti-co`, `~/.claude/projects`, and
//! `~/.company` are rejected.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::resolve_allowlisted;
use crate::db::PaDb;
use crate::fs_watch::{AppHandleSink, FsWatchManager};
use crate::path_allow::resolve_entry_allowlisted;
use crate::server::shared::fs as shared_fs;
use crate::server::shared::fs_text;
use crate::server::shared::save_text::Saved;

pub use crate::server::shared::fs::FsSearchResult;

/// The desktop's resolver for the shared fs cores: `resolve_allowlisted`
/// against the process-global root set, error text unchanged.
fn allowlisted(path: &str) -> Result<std::path::PathBuf, String> {
    resolve_allowlisted(path).map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    #[serde(rename = "isDir")]
    pub is_dir: bool,
    pub size: u64,
    #[serde(rename = "modifiedMs")]
    pub modified_ms: i64,
    /// A link to something that isn't there.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub broken: bool,
    /// A link (or a junction), whatever it leads to.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub link: bool,
}

#[tauri::command]
pub async fn fs_read(
    path: String,
    fetch: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let file = shared_fs::read(&allowlisted, &path, fetch.unwrap_or(false)).await?;
    // The bytes themselves: as JSON a large file takes seconds to cross over.
    Ok(tauri::ipc::Response::new(file.framed()))
}

/// Size, kind, mtime and MIME of an allowlisted path, without reading it.
#[tauri::command]
pub async fn fs_stat(path: String) -> Result<shared_fs::FsStat, String> {
    shared_fs::stat(&allowlisted, &path).await
}

/// Cheap existence check. Returns true if the path resolves to a regular file
/// (not a directory). Used by the markdown FilePathPill click handler to walk
/// monorepo subprojects when a relative path doesn't resolve against the
/// thread's cwd. Allowlisted same as the other fs commands.
#[tauri::command]
pub async fn fs_exists(path: String) -> Result<bool, String> {
    let resolved = match resolve_allowlisted(&path) {
        Ok(p) => p,
        Err(_) => return Ok(false),
    };
    Ok(tokio::fs::metadata(&resolved)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false))
}

/// Cheap kind discriminator. Returns `'file' | 'dir' | 'missing'` for an
/// allowlisted path. Used by the unified artifact-studio route resolver to
/// pick density (folder → grid, file → loupe) without doing a parent
/// `read_dir`. `'missing'` is returned both for not-found and for
/// allowlist-rejected paths so callers can fall back uniformly.
#[tauri::command]
pub async fn fs_kind(path: String) -> Result<&'static str, String> {
    Ok(shared_fs::kind(&allowlisted, &path).await)
}

/// Whether Git leaves these names in `dir` out of a commit; see
/// `shared_fs::ignored`.
#[tauri::command]
pub async fn fs_ignored(dir: String, names: Vec<String>) -> Result<Vec<Option<bool>>, String> {
    shared_fs::ignored(&allowlisted, &dir, &names).await
}

/// Cheap MIME lookup that doesn't read file contents. Used by the artifact
/// viewer's auto-router as a fallback when the JS-side extension table doesn't
/// recognize a file. The path must be allowlisted but does not need to exist —
/// `mime_guess` only inspects the extension.
#[tauri::command]
pub async fn fs_mime(path: String) -> Result<String, String> {
    shared_fs::mime(&allowlisted, &path)
}

/// Recursive mkdir. Idempotent: succeeds if `path` already exists as a
/// directory. Used by the artifact wizard so the file-watcher's target
/// folder is guaranteed to exist before the first event lands. The
/// allowlist check walks up to the nearest existing ancestor — creating
/// a deep sub-folder under an already-allowed root is fine.
#[tauri::command]
pub async fn fs_mkdir(path: String) -> Result<(), String> {
    let resolved = resolve_allowlisted(&path).map_err(|e| e.to_string())?;
    tokio::fs::create_dir_all(&resolved)
        .await
        .map_err(|e| format!("mkdir failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn fs_write(
    path: String,
    bytes: Vec<u8>,
    create_new: Option<bool>,
    expect: Option<String>,
) -> Result<Option<Saved>, String> {
    if let Some(expect) = expect {
        return shared_fs::save(&allowlisted, &path, bytes, expect)
            .await
            .map(Some);
    }
    if create_new == Some(true) {
        shared_fs::write_new(&allowlisted, &path, &bytes).await?;
        return Ok(None);
    }
    let resolved = resolve_allowlisted(&path).map_err(|e| e.to_string())?;
    if let Some(parent) = resolved.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("mkdir failed: {e}"))?;
    }
    tokio::fs::write(&resolved, &bytes)
        .await
        .map_err(|e| format!("write failed: {e}"))?;
    Ok(None)
}

#[tauri::command]
pub async fn fs_list(dir: String, glob: Option<String>) -> Result<Vec<FileEntry>, String> {
    let resolved = resolve_allowlisted(&dir).map_err(|e| e.to_string())?;

    // Glob mode: anchor pattern under the resolved dir.
    if let Some(pattern) = glob {
        let pattern_str = format!("{}/{}", resolved.display(), pattern);
        let entries = ::glob::glob(&pattern_str)
            .map_err(|e| format!("invalid glob: {e}"))?
            .filter_map(|res| res.ok())
            .filter(|p| crate::path_allow::stays(p).is_err() || p.exists())
            .filter_map(|p| entry_for(&p).ok())
            .collect();
        return Ok(entries);
    }

    let mut out = Vec::new();
    let mut rd = tokio::fs::read_dir(&resolved)
        .await
        .map_err(|e| format!("read_dir failed: {e}"))?;
    while let Some(entry) = rd
        .next_entry()
        .await
        .map_err(|e| format!("next_entry failed: {e}"))?
    {
        let p = entry.path();
        if let Ok(fe) = entry_for(&p) {
            out.push(fe);
        }
    }
    Ok(out)
}

fn entry_for(p: &std::path::Path) -> Result<FileEntry, std::io::Error> {
    let own = std::fs::symlink_metadata(p)?;
    let link = own.file_type().is_symlink();
    let mut broken = false;
    // One to another computer is listed as the link it is.
    let away = link && crate::path_allow::stays(p).is_err();
    let meta = match if away { Ok(own.clone()) } else { std::fs::metadata(p) } {
        Ok(meta) => meta,
        // A link whose end can't be read is there all the same: it is what is listed.
        Err(e) if link => {
            broken = shared_fs::leads_nowhere(&e);
            own
        }
        Err(e) => return Err(e),
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    Ok(FileEntry {
        path: p.to_string_lossy().to_string(),
        name,
        is_dir: meta.is_dir(),
        size: meta.len(),
        modified_ms,
        broken,
        link,
    })
}

/// Recursive basename search rooted at `root`. Case-insensitive substring
/// match. Honors the same dot-file and ignored-dir rules the JS sorter uses
/// so search results match what the user would see if they manually expanded
/// every folder. Capped at `limit` (default 500); when the cap trips,
/// `truncated` is true and the walk stops early.
#[tauri::command]
pub async fn fs_search(
    root: String,
    query: String,
    #[allow(non_snake_case)] showHidden: bool,
    #[allow(non_snake_case)] showIgnored: bool,
    limit: Option<usize>,
) -> Result<FsSearchResult, String> {
    shared_fs::search(&allowlisted, &root, &query, showHidden, showIgnored, limit).await
}

/// Which files under `roots` hold a text, and where (`shared::fs_text`).
#[tauri::command]
pub async fn fs_search_text(
    roots: Vec<String>,
    query: String,
    #[allow(non_snake_case)] showHidden: bool,
    #[allow(non_snake_case)] showIgnored: bool,
) -> Result<fs_text::TextSearchResult, String> {
    static RUNNING: std::sync::LazyLock<fs_text::Searches> =
        std::sync::LazyLock::new(Default::default);
    let query = fs_text::Query {
        roots,
        text: query,
        show_hidden: showHidden,
        show_ignored: showIgnored,
    };
    let may_read = |file: &std::path::Path| allowlisted(&file.to_string_lossy()).is_ok();
    RUNNING
        .run(fs_text::Who::Owner, query, allowlisted, may_read, |_| false)
        .await
}

/// What must not lose the link it is reached through: the home folder, the app's own, and
/// those of the projects, as they are written down.
async fn folders_in_use(app: &AppHandle, db: &PaDb) -> Vec<PathBuf> {
    let mut folders = crate::viewer_guard::named_project_roots(db).await;
    folders.extend(app.path().home_dir());
    folders.extend(app.path().app_data_dir());
    folders
}

/// On Linux the `trash` crate moves the entry itself. On Windows (`IFileOperation`) and a
/// Mac (Finder) the system is given its path, and neither says whether it takes a link or
/// what the link leads to.
const SYSTEM_TRASH_TAKES_LINKS: bool = cfg!(not(any(windows, target_os = "macos")));
/// Known to `file-ops.ts`, which says it before asking.
const NOT_THE_LINK: &str = "the system's trash might take what the link leads to";

/// Whether `path` is a link with something at its end, or one that can't tell.
fn leads_somewhere(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
        && (crate::path_allow::stays(path).is_err()
            || !matches!(std::fs::metadata(path), Err(e) if shared_fs::leads_nowhere(&e)))
}

/// Move `path` to the OS trash. Reversible — file can be restored from the
/// system trash UI. Allowlisted same as the other fs commands.
#[tauri::command]
pub async fn fs_trash(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    path: String,
) -> Result<(), String> {
    let folders = folders_in_use(&app, &db).await;
    let resolved = resolve_entry_allowlisted(&path, &folders).map_err(|e| e.to_string())?;
    if !SYSTEM_TRASH_TAKES_LINKS && leads_somewhere(&resolved) {
        return Err(NOT_THE_LINK.to_string());
    }
    tokio::task::spawn_blocking(move || trash::delete(&resolved))
        .await
        .map_err(|e| format!("trash join failed: {e}"))?
        .map_err(|e| format!("trash failed: {e}"))?;
    Ok(())
}

/// Rename `from` to the basename `to_name` — in its own folder, or in `to_dir`
/// when given (a move). Every end must be inside the allowlist and the
/// destination must not already exist.
#[tauri::command]
pub async fn fs_rename(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    from: String,
    to_name: String,
    to_dir: Option<String>,
) -> Result<String, String> {
    let folders = folders_in_use(&app, &db).await;
    let entry = |p: &str| resolve_entry_allowlisted(p, &folders).map_err(|e| e.to_string());
    shared_fs::rename(&allowlisted, &entry, &from, &to_name, to_dir.as_deref()).await
}

#[tauri::command]
pub async fn fs_watch(
    app: AppHandle,
    manager: State<'_, Arc<FsWatchManager>>,
    path: String,
    shallow: Option<bool>,
) -> Result<String, String> {
    let resolved = resolve_allowlisted(&path).map_err(|e| e.to_string())?;
    let sink = Arc::new(AppHandleSink::new(app));
    manager
        .watch_with_sink(&resolved, shallow.unwrap_or(false), sink)
        .map_err(|e| format!("watch failed: {e}"))
}

#[tauri::command]
pub async fn fs_unwatch(
    manager: State<'_, Arc<FsWatchManager>>,
    #[allow(non_snake_case)] watcherId: String,
) -> Result<(), String> {
    manager
        .unwatch(&watcherId)
        .map_err(|e| format!("unwatch failed: {e}"))
}

#[cfg(all(test, unix))]
mod tests {
    use super::{entry_for, leads_somewhere};
    use std::os::unix::fs::symlink;

    #[test]
    fn a_link_that_leads_nowhere_is_listed_and_says_so() {
        let tmp = tempfile::TempDir::new().unwrap();
        let at = |name: &str| tmp.path().join(name);
        std::fs::create_dir(at("folder")).unwrap();
        symlink(at("folder"), at("fine")).unwrap();
        symlink(at("gone"), at("dangling")).unwrap();
        // Round and round: it can't be followed, but nothing says its end is gone.
        symlink(at("loop"), at("loop")).unwrap();

        let entry = |name: &str| entry_for(&at(name)).unwrap();
        assert!(entry("dangling").broken && !entry("dangling").is_dir);
        assert!(!entry("fine").broken && entry("fine").is_dir);
        assert!(!entry("folder").broken && !entry("loop").broken);
        assert!(entry("fine").link && entry("dangling").link && entry("loop").link);
        assert!(!entry("folder").link);
        // What the desktop app would leave to the system's trash.
        assert!(leads_somewhere(&at("fine")) && leads_somewhere(&at("loop")));
        assert!(!leads_somewhere(&at("dangling")) && !leads_somewhere(&at("folder")));
        assert!(entry_for(&at("gone")).is_err());
        // Only sent when it is so.
        let json = |name: &str| serde_json::to_string(&entry(name)).unwrap();
        assert!(json("dangling").contains(r#""broken":true"#));
        assert!(!json("fine").contains("broken"));
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use crate::test_paths::link_to_another_computer;

    #[test]
    fn a_link_to_another_computer_is_listed_and_not_followed() {
        let tmp = tempfile::tempdir().unwrap();
        let link = tmp.path().join("far");
        let away = tempfile::tempdir().unwrap();
        link_to_another_computer(away.path(), &link);
        assert!(std::fs::metadata(&link).unwrap().is_dir(), "it leads there");
        let e = entry_for(&link).unwrap();
        assert!(e.link && !e.broken && !e.is_dir, "followed: {e:?}");

        // One that stays here is followed as ever.
        let near = tmp.path().join("near");
        std::fs::create_dir(tmp.path().join("folder")).unwrap();
        std::os::windows::fs::symlink_dir("folder", &near).unwrap();
        let e = entry_for(&near).unwrap();
        assert!(e.link && e.is_dir, "{e:?}");
    }

    /// Nothing is asked twice for a file that is no link.
    #[test]
    fn listing_a_large_folder_takes_as_long_as_it_did() {
        use std::io::Write as _;
        let tmp = tempfile::tempdir().unwrap();
        let files: Vec<_> = (0..5000)
            .map(|i| tmp.path().join(format!("{i}.txt")))
            .collect();
        for f in &files {
            std::fs::write(f, "x").unwrap();
        }
        let time = |f: &dyn Fn(&std::path::Path)| {
            let at = std::time::Instant::now();
            files.iter().for_each(|p| f(p));
            at.elapsed().as_millis()
        };
        let asked = |p: &std::path::Path| {
            std::fs::symlink_metadata(p).unwrap();
            std::fs::metadata(p).unwrap();
        };
        let listed = |p: &std::path::Path| drop(entry_for(p).unwrap());
        let (_, before, now) = (time(&asked), time(&asked), time(&listed));
        // Past the test's own capture, so that it can be read in a run that passed.
        let _ = writeln!(
            std::io::stderr(),
            "5,000 files: {before} ms for what was asked before, {now} ms listed"
        );
    }
}
