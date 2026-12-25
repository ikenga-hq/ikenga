//! What changed in a project's work tree, and the four things a person may do
//! about it: stage ("tick"), commit, revert, undo.
//!
//! One implementation for the desktop's commands (`commands::changes`) and the
//! daemon's arms (`server::rpc_changes`). The rules, each with a test:
//!
//! * **The index is the only record of a tick.** Nothing is remembered beside
//!   it, so what was staged elsewhere shows as ticked, and a commit holds
//!   exactly what the index holds.
//! * **Nothing acts on what the person did not see.** Every file is shown with
//!   a fingerprint (`seen`) of its last commit, its staged version and the
//!   disk. A request names the fingerprints it was made from; one that no
//!   longer matches is refused (`changed`) and nothing happens.
//! * **Nothing is lost.** Before anything on disk or a staged version that
//!   exists nowhere else is replaced, a full copy is written outside the
//!   project ([`copies`]). No copy, no change. A file is moved aside and
//!   compared before it is let go ([`disk::swap`]), so a write that lands in
//!   between is kept.
//! * **Reading runs nothing.** Reads, blob writes and index writes go through
//!   the sandbox of [`super::git`], which never sees the repository's config,
//!   hooks or filters. Only [`commit`] runs the project's own code, and only
//!   for a request made by a press on Commit.
//! * **`index.lock` is Git's.** It is taken the way Git takes it, and one that
//!   is already there is never removed.
//! * **No branch but the current one, no remote, no `reset`.** The one ref
//!   write is a compare-and-swap ([`commit::undo`]).
//!
//! ## From outside the tab
//!
//! * [`last_by`] (`changes_last_by`): who last changed a file, and when, or not
//!   recorded.
//! * [`authors::hear`]: tell it about an edit tool's run, before and after.
//! * [`copies::list`], [`restore`], [`copies::delete`]: any saved copy of the
//!   project, whoever made it.
//! * [`copies::save`] then [`copies::seal`]: keep a file before replacing it.
//!   `seal` records what was left in its place, which [`restore`] checks.
//!
//! ## How the awkward cases behave
//!
//! | Case | Behaviour |
//! |---|---|
//! | Partly staged | Each run of changed lines is a part, ticked or not |
//! | Staged version not on disk | `differs`: whole file only, and the staged version is copied before it is replaced |
//! | Rename | One removed file and one new one |
//! | Removed, new, mode change | Whole file; a mode change is a part of its own |
//! | Symlink | The link itself. Never followed, on its path either |
//! | Binary, over 1 MiB | Whole file, no lines shown |
//! | Line endings | Git's own rules (`.gitattributes`, `core.autocrlf`, `core.eol`) |
//! | Git filter (LFS, ...) | Shown, `lock: filter`: running it is not ours to do |
//! | Submodule, nested repository | Shown, not touched; a staged submodule move can be unticked |
//! | Open elsewhere, for nobody else to read (Windows) | A new file: `lock: held`. A tracked one: git can't compare it, so an error names it |
//! | Written while it is read | Read again; if it goes on, `lock: changing` until it stops |
//! | Merge, rebase, cherry-pick, revert, conflict | `blocked`: view only |
//! | Detached HEAD | No commit (it could get lost); the rest works |

pub mod authors;
pub mod commit;
pub mod copies;
pub mod page_copy;
mod disk;
#[cfg(windows)]
mod held;
mod parts;
pub mod history;
pub mod member_commit;
pub mod put_version;
mod read;
mod write;

#[cfg(test)]
mod seeing_tests;
#[cfg(test)]
mod staging_tests;
#[cfg(test)]
mod commit_tests;
#[cfg(test)]
mod revert_tests;
#[cfg(all(test, windows))]
mod undo_tests;
#[cfg(all(test, unix))]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use serde::{Deserialize, Serialize};

pub use read::{commits_since, file, show, view};
pub use write::{leave_interrupted, restore, revert, stage, start_tracking};

/// A path check: `Ok` when the path may be touched.
pub type Check = Arc<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;

/// A project the caller was allowed to name.
#[derive(Clone)]
pub struct Place {
    /// Canonical.
    pub root: PathBuf,
    /// This app's own state directory; saved copies live under it.
    pub data: PathBuf,
    /// Everything on the desktop; the daemon's `PathGuard` there.
    pub check: Check,
    /// The same for what git reads of the repository itself. A share's member
    /// may see what changed, but [`Self::check`] refuses them its `.git`.
    pub check_git: Check,
    /// For who changed what. Without it every change is "Not known".
    pub db: Option<sqlx::SqlitePool>,
}

/// Why something was not done. `code` is for the interface, `message` is what
/// it falls back on.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Refused {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// A refusal the person can act on, or a failure nobody planned for.
#[derive(Debug)]
pub enum Fail {
    Refused(Refused),
    Error(String),
}

impl From<String> for Fail {
    fn from(e: String) -> Self {
        Fail::Error(e)
    }
}

pub(super) fn refuse(code: &'static str, message: impl Into<String>) -> Fail {
    Fail::Refused(Refused {
        code,
        message: message.into(),
        path: None,
    })
}

pub(super) fn refuse_path(code: &'static str, path: &str, message: impl Into<String>) -> Fail {
    Fail::Refused(Refused {
        code,
        message: message.into(),
        path: Some(path.to_string()),
    })
}

/// Why nothing can be changed from here, only looked at. The window says it in words.
pub const LOOK_ONLY: Option<&str> = if cfg!(windows) { Some("windows") } else { None };

/// Folders of the tests in which all of it is tried before it is switched on.
#[cfg(test)]
pub(super) static ON_TRIAL: LazyLock<Mutex<std::collections::HashSet<PathBuf>>> =
    LazyLock::new(Default::default);

/// Before anything that writes to a repository or puts a version back.
pub(super) fn may_write(place: &Place) -> Result<(), Fail> {
    #[cfg(test)]
    if ON_TRIAL.lock().unwrap().contains(&place.root) {
        return Ok(());
    }
    let _ = place;
    match LOOK_ONLY {
        None => Ok(()),
        Some(_) => Err(refuse(
            "lookOnly",
            "Ikenga can only show changes on Windows so far. Use git in a terminal for this.",
        )),
    }
}

/// Why nothing can be committed from here, though the rest can be done. What is ticked is
/// staged, so `git commit` in a terminal takes just that.
pub const NO_COMMIT: Option<&str> = if cfg!(windows) { Some("windows") } else { None };

/// As [`ON_TRIAL`], for committing.
#[cfg(test)]
pub(super) static COMMIT_ON_TRIAL: LazyLock<Mutex<std::collections::HashSet<PathBuf>>> =
    LazyLock::new(Default::default);

/// Before a commit is made or undone.
pub(super) fn may_commit(place: &Place) -> Result<(), Fail> {
    #[cfg(test)]
    if COMMIT_ON_TRIAL.lock().unwrap().contains(&place.root) {
        return Ok(());
    }
    let _ = place;
    match NO_COMMIT {
        None => Ok(()),
        Some(_) => Err(refuse(
            "noCommit",
            "Ikenga can’t commit on Windows yet. Use git in a terminal for this.",
        )),
    }
}

/// Who a change is known to be by: a session whose hooks reported it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "camelCase")]
pub struct Who {
    /// Its terminal id.
    pub id: String,
    /// The seat it sat in when it made the change.
    pub seat: Option<String>,
}

/// A run of changed lines, or the file's mode.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub id: String,
    /// `lines` | `mode`.
    pub kind: &'static str,
    /// First line and count, before and after. 0 lines: nothing on that side.
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub ticked: bool,
    /// Empty: not known.
    pub who: Vec<Who>,
    /// Only in [`FileView`].
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<Row>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// `" "`, `"-"` or `"+"`.
    pub mark: &'static str,
    pub n: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    /// `edited` | `new` | `removed` | `conflict` | `submodule` | `repository`.
    pub kind: &'static str,
    /// What a request about this file must name.
    pub seen: String,
    /// `in` | `part` | `out` of the next commit.
    pub tick: &'static str,
    /// The staged version is not a selection of what is on disk.
    pub differs: bool,
    /// `None` where lines are not counted (binary, large, submodule).
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// Lines can't be shown: `binary` | `large`.
    pub opaque: Option<&'static str>,
    /// Why nothing can be done to it here: `filter` | `submodule` |
    /// `repository` | `conflict` | `name` | `changing` (being written right now) |
    /// `held` (another program lets nobody read it) | `link` (on Windows).
    pub lock: Option<&'static str>,
    /// Single parts can be ticked and reverted.
    pub by_part: bool,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesView {
    /// `ready` | `untracked` (no git here) | `inside` (part of a larger one) |
    /// `unsupported` (Windows: a network folder, or WSL's) | `noGit` (not installed).
    pub state: &'static str,
    /// [`LOOK_ONLY`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub look_only: Option<&'static str>,
    /// [`NO_COMMIT`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_commit: Option<&'static str>,
    pub branch: Option<String>,
    pub detached: bool,
    /// `None` before the first commit.
    pub head: Option<String>,
    /// `merge` | `rebase` | `cherry-pick` | `revert` | `conflict`.
    pub blocked: Option<&'static str>,
    /// Git knows a name and an email to commit with.
    pub identity: bool,
    /// A commit runs something of the project's or the person's.
    pub hooks: bool,
    /// Another git command holds the index.
    pub locked: bool,
    pub files: Vec<ChangedFile>,
    /// Fingerprint of everything staged. A commit must name it.
    pub staged: String,
    /// A revert broke off in the middle of a file (on Windows).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<copies::Interrupted>,
    /// A commit is running, or the last one's outcome was not collected yet.
    pub committing: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub file: ChangedFile,
    /// Rows left out of `file.parts` because there were too many.
    pub hidden_rows: u32,
}

/// One file a request is about.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub path: String,
    pub seen: String,
    /// Part ids; absent for the whole file.
    #[serde(default)]
    pub parts: Option<Vec<String>>,
}

/// What a request to change something did, and how things stand now.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refused: Option<Refused>,
    /// The saved copy that undoes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy: Option<String>,
    /// The undone commit's message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// A member's commit, which is there by now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed: Option<commit::Progress>,
    /// Absent when it couldn't be read just then: what was done, or refused,
    /// holds all the same.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<ChangesView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub oid: String,
    pub subject: String,
    pub author: String,
    /// ms.
    pub at: i64,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub kind: &'static str,
    pub added: Option<u32>,
    pub removed: Option<u32>,
    pub rows: Vec<Row>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitView {
    pub oid: String,
    pub message: String,
    pub author: String,
    pub at: i64,
    pub files: Vec<CommitFile>,
    /// Lines were left out: the commit is too large to show whole.
    pub clipped: bool,
}

/// One write at a time per project, in this process. Other processes are kept
/// out by `index.lock`.
static ROOTS: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Default::default);

pub(super) async fn hold(root: &Path) -> tokio::sync::OwnedMutexGuard<()> {
    let m = ROOTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(root.to_path_buf())
        .or_default()
        .clone();
    m.lock_owned().await
}

/// Whether something is being written to this project right now, by this Ikenga.
pub(super) fn is_busy(root: &Path) -> bool {
    let all = ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    all.get(root).is_some_and(|m| m.try_lock().is_err())
}

/// Turn the outcome of a write into a reply that carries the present state, so
/// a refusal and a success both leave the interface up to date.
pub(super) async fn settle(place: &Place, r: Result<Reply, Fail>) -> Result<Reply, String> {
    let mut reply = match r {
        Ok(r) => r,
        Err(Fail::Refused(refused)) => Reply {
            refused: Some(refused),
            ..Default::default()
        },
        Err(Fail::Error(e)) => return Err(e),
    };
    reply.view = match view(place).await {
        Ok(v) => Some(v),
        Err(e) => {
            log::warn!("changes: no list to send along: {e}");
            None
        }
    };
    Ok(reply)
}

/// Who last changed the project's file `path`, and when. `None`: not recorded.
pub async fn last_by(place: &Place, path: &str) -> Result<Option<authors::LastChange>, String> {
    let Some(pool) = &place.db else {
        return Ok(None);
    };
    let at = disk::inside(&place.root, path)?;
    (place.check)(&at)?;
    authors::last_change(pool, &at).await
}

pub(super) fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

pub(super) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Run blocking file work off the async workers.
pub(super) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("file work failed: {e}"))
}
