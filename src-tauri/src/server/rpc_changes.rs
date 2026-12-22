//! `/api/rpc` bodies for the Changes tab, over the same
//! [`shared::changes`](super::shared::changes) as the desktop's commands
//! (`commands::changes`).
//!
//! The narrowings from the desktop:
//!
//! * the root resolves through the `PathGuard` (fs allowlist, the daemon's own
//!   state, and in a share the shared project), and so does the git directory
//!   it leads to and every file that is written;
//! * saved copies go to the daemon's `--data-dir`, which no arm can read a file
//!   out of;
//! * reading needs `files`; staging and reverting need what `fs_write` needs;
//! * committing is owner-class. It runs the project's hooks as this process,
//!   and a share member who can write files could write the hook: in a share it
//!   would be `action_exec` under another name.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::rpc::RpcResponse;
use super::rpc_local::{data_dir, pa_db, respond};
use super::rpc_shell::targ;
use super::shared::changes::{self, commit, copies, Item, Place};
use super::AppState;

async fn place(state: &AppState, args: &Value) -> Result<Place, String> {
    let root: String = targ(args, &["root"])?;
    let data = data_dir(state, super::rpc::NO_DB)?.to_path_buf();
    state.path_guard.ready()?;
    let path = PathBuf::from(&root);
    if !path.is_absolute() {
        return Err("`root` must be an absolute path".into());
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("`root` may not contain `..`".into());
    }
    let root = state.path_guard.resolve_deep(&root)?;
    if !root.is_dir() {
        return Err("`root` is not a folder".into());
    }
    let guard = state.path_guard.clone();
    Ok(Place {
        root,
        data,
        check: Arc::new(move |p: &Path| guard.check_maybe_missing(p)),
        db: match pa_db(state) {
            Ok(db) => db.ensure_pool().await.ok(),
            Err(_) => None,
        },
    })
}

pub(super) async fn view(state: &AppState, args: &Value) -> RpcResponse {
    let r = async { changes::view(&place(state, args).await?).await }.await;
    respond("changes_view", r)
}

pub(super) async fn file(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        changes::file(&place(state, args).await?, &path).await
    }
    .await;
    respond("changes_file", r)
}

pub(super) async fn commits_since(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let since: String = targ(args, &["since"])?;
        changes::commits_since(&place(state, args).await?, &since).await
    }
    .await;
    respond("changes_commits_since", r)
}

pub(super) async fn show_commit(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let oid: String = targ(args, &["oid"])?;
        changes::show(&place(state, args).await?, &oid).await
    }
    .await;
    respond("changes_show_commit", r)
}

pub(super) async fn list_copies(state: &AppState, args: &Value) -> RpcResponse {
    let r = async { copies::list(&place(state, args).await?).await }.await;
    respond("changes_copies", r)
}

pub(super) async fn stage(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let items: Vec<Item> = targ(args, &["items"])?;
        let on: bool = targ(args, &["on"])?;
        changes::stage(&place(state, args).await?, &items, on).await
    }
    .await;
    respond("changes_stage", r)
}

pub(super) async fn revert(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let items: Vec<Item> = targ(args, &["items"])?;
        changes::revert(&place(state, args).await?, &items).await
    }
    .await;
    respond("changes_revert", r)
}

pub(super) async fn restore(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let copy: String = targ(args, &["copy"])?;
        changes::restore(&place(state, args).await?, &copy).await
    }
    .await;
    respond("changes_restore", r)
}

pub(super) async fn start_tracking(state: &AppState, args: &Value) -> RpcResponse {
    let r = async { changes::start_tracking(&place(state, args).await?).await }.await;
    respond("changes_start_tracking", r)
}

pub(super) async fn commit(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let request: commit::CommitRequest = targ(args, &["request"])?;
        commit::start(&place(state, args).await?, &request).await
    }
    .await;
    respond("changes_commit", r)
}

pub(super) async fn commit_progress(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        Ok(commit::progress(&place(state, args).await?, &id))
    }
    .await;
    respond("changes_commit_progress", r)
}

pub(super) async fn commit_stop(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        Ok(commit::stop(&place(state, args).await?, &id))
    }
    .await;
    respond("changes_commit_stop", r)
}

pub(super) async fn undo_commit(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let oid: String = targ(args, &["oid"])?;
        commit::undo(&place(state, args).await?, &oid).await
    }
    .await;
    respond("changes_undo_commit", r)
}
