//! The desktop's commands for the Changes tab, over
//! [`crate::server::shared::changes`] (which the daemon serves too, see
//! `server::rpc_changes`), and `git_status`.
//!
//! Every write here is one a person asked for with a press. `changes_commit`
//! runs the project's hooks, so nothing else in the app may call
//! `changes::commit::start`: no background job and no iyke route does.

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State};

use crate::commands::db::PaDb;
use crate::server::shared::changes::history::{FileHistory, VersionView, Which};
use crate::server::shared::changes::{
    self, commit, copies, page_copy, ChangesView, CommitSummary, CommitView, FileView, Item, Place, Reply,
};
use crate::server::shared::git;

async fn folder(root: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(root);
    if !root.is_absolute() {
        return Err("`root` must be an absolute path".into());
    }
    tokio::task::spawn_blocking(move || match root.canonicalize() {
        Ok(p) if p.is_dir() => Ok(p),
        _ => Err(format!("`{}` is not a folder", root.display())),
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn place(app: &AppHandle, db: &PaDb, root: &str) -> Result<Place, String> {
    Ok(Place {
        root: folder(root).await?,
        data: app.path().app_data_dir().map_err(|e| e.to_string())?,
        check: Arc::new(|_| Ok(())),
        check_git: Arc::new(|_| Ok(())),
        // Without it nothing is lost but the names.
        db: db.ensure_pool().await.ok(),
    })
}

/// Branch and changed paths, for the badges in Files.
#[tauri::command]
pub async fn git_status(root: String) -> Result<Option<git::GitStatusResult>, String> {
    let root = folder(&root).await?;
    git::read_git_status(&root, |_| true).await
}

#[tauri::command]
pub async fn changes_view(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
) -> Result<ChangesView, String> {
    changes::view(&place(&app, &db, &root).await?).await
}

#[tauri::command]
pub async fn changes_file(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
) -> Result<Option<FileView>, String> {
    changes::file(&place(&app, &db, &root).await?, &path).await
}

#[tauri::command]
pub async fn changes_commits_since(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    since: String,
) -> Result<Option<Vec<CommitSummary>>, String> {
    changes::commits_since(&place(&app, &db, &root).await?, &since).await
}

#[tauri::command]
pub async fn changes_show_commit(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    oid: String,
) -> Result<Option<CommitView>, String> {
    changes::show(&place(&app, &db, &root).await?, &oid).await
}

/// One file's commits and saved copies.
#[tauri::command]
pub async fn changes_history(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
    skip: Option<usize>,
) -> Result<FileHistory, String> {
    let place = place(&app, &db, &root).await?;
    changes::history::of(&place, &path, skip.unwrap_or(0)).await
}

/// What one of them says.
#[tauri::command]
pub async fn changes_version(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
    which: Which,
) -> Result<VersionView, String> {
    changes::history::version(&place(&app, &db, &root).await?, &path, &which).await
}

/// Make the file say what a version did; a copy of it is saved first.
#[tauri::command]
pub async fn changes_restore_version(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
    from: String,
    which: Which,
    expect: String,
) -> Result<Reply, String> {
    let place = place(&app, &db, &root).await?;
    changes::put_version::restore(&place, &path, &from, &which, &expect).await
}

/// Write a version as a new file beside it.
#[tauri::command]
pub async fn changes_copy_version(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
    from: String,
    which: Which,
    name: String,
) -> Result<String, String> {
    let place = place(&app, &db, &root).await?;
    changes::put_version::beside(&place, &path, &from, &which, &name).await
}

#[tauri::command]
pub async fn changes_copies(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
) -> Result<Vec<copies::CopyRow>, String> {
    copies::list(&place(&app, &db, &root).await?).await
}

#[tauri::command]
pub async fn changes_stage(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    items: Vec<Item>,
    on: bool,
) -> Result<Reply, String> {
    changes::stage(&place(&app, &db, &root).await?, &items, on).await
}

#[tauri::command]
pub async fn changes_revert(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    items: Vec<Item>,
) -> Result<Reply, String> {
    changes::revert(&place(&app, &db, &root).await?, &items).await
}

#[tauri::command]
pub async fn changes_restore(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    copy: String,
) -> Result<Reply, String> {
    changes::restore(&place(&app, &db, &root).await?, &copy).await
}

/// Not to be asked again about a revert that broke off.
#[tauri::command]
pub async fn changes_leave_interrupted(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    copy: String,
) -> Result<Reply, String> {
    changes::leave_interrupted(&place(&app, &db, &root).await?, &copy).await
}

#[tauri::command]
pub async fn changes_start_tracking(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
) -> Result<Reply, String> {
    changes::start_tracking(&place(&app, &db, &root).await?).await
}

#[tauri::command]
pub async fn changes_commit(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    request: commit::CommitRequest,
) -> Result<Reply, String> {
    commit::start(&place(&app, &db, &root).await?, &request).await
}

#[tauri::command]
pub async fn changes_commit_progress(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    id: String,
) -> Result<Option<commit::Progress>, String> {
    Ok(commit::progress(&place(&app, &db, &root).await?, &id))
}

#[tauri::command]
pub async fn changes_commit_stop(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    id: String,
) -> Result<bool, String> {
    Ok(commit::stop(&place(&app, &db, &root).await?, &id))
}

#[tauri::command]
pub async fn changes_undo_commit(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    oid: String,
) -> Result<Reply, String> {
    commit::undo(&place(&app, &db, &root).await?, &oid).await
}

/// Who last changed a file and when; `null`: not recorded.
#[tauri::command]
pub async fn changes_last_by(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
) -> Result<Option<changes::authors::LastChange>, String> {
    changes::last_by(&place(&app, &db, &root).await?, &path).await
}

/// Keep a copy of the page in use, before another version gets its name.
#[tauri::command]
pub async fn page_copy_keep(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    path: String,
) -> Result<String, String> {
    page_copy::keep(&place(&app, &db, &root).await?, &path).await
}

/// Put such a copy back as a new file.
#[tauri::command]
pub async fn page_copy_put_back(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    id: String,
    name: String,
) -> Result<String, String> {
    copies::put_back_as_new(&place(&app, &db, &root).await?, &id, &name).await
}

#[tauri::command]
pub async fn changes_delete_copies(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    root: String,
    ids: Vec<String>,
) -> Result<Vec<copies::CopyRow>, String> {
    copies::delete(&place(&app, &db, &root).await?, &ids).await
}

/// Saved copies of every project folder, for Settings.
#[tauri::command]
pub async fn changes_copies_everywhere(app: AppHandle) -> Result<Vec<copies::CopiesOf>, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    copies::everywhere(&data).await
}

/// Delete the copies of a folder that is gone.
#[tauri::command]
pub async fn changes_delete_left_copies(
    app: AppHandle,
    root: String,
) -> Result<Vec<copies::CopiesOf>, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    copies::delete_left(&data, &root).await
}
