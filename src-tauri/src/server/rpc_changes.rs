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
//! * what a share member ticks, reverts or puts back goes in the audit log, with
//!   the names of the files;
//! * committing is owner-class. It runs the project's hooks as this process,
//!   and a share member who can write files could write the hook: in a share it
//!   would be `action_exec` under another name.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::rpc::RpcResponse;
use super::rpc_local::{data_dir, pa_db, respond};
use super::rpc_shell::targ;
use super::shared::changes::member_commit::{self, Author};
use super::shared::changes::{self, commit, copies, page_copy, Item, Place};
use super::shared::notifications::routing::Decider;
use super::AppState;
use crate::access::audit::child::{changes_note, NoteKind};
use crate::access::AccessCtx;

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
    let git_guard = guard.clone();
    Ok(Place {
        root,
        data,
        check: Arc::new(move |p: &Path| guard.check_maybe_missing(p)),
        check_git: Arc::new(move |p: &Path| git_guard.check_git(p)),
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

pub(super) async fn history(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        let skip: Option<usize> = targ(args, &["skip"])?;
        changes::history::of(&place(state, args).await?, &path, skip.unwrap_or(0)).await
    }
    .await;
    respond("changes_history", r)
}

pub(super) async fn version(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        let which: changes::history::Which = targ(args, &["which"])?;
        changes::history::version(&place(state, args).await?, &path, &which).await
    }
    .await;
    respond("changes_version", r)
}

pub(super) async fn list_copies(state: &AppState, args: &Value) -> RpcResponse {
    let r = async { copies::list(&place(state, args).await?).await }.await;
    respond("changes_copies", r)
}

pub(super) async fn stage(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let items: Vec<Item> = targ(args, &["items"])?;
        let on: bool = targ(args, &["on"])?;
        let r = changes::stage(&place(state, args).await?, &items, on).await?;
        let kind = if on {
            NoteKind::Staged
        } else {
            NoteKind::Unstaged
        };
        audit(ctx, kind, &r, items.iter().map(|i| i.path.as_str()));
        Ok(r)
    }
    .await;
    respond("changes_stage", r)
}

pub(super) async fn revert(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let items: Vec<Item> = targ(args, &["items"])?;
        let r = changes::revert(&place(state, args).await?, &items).await?;
        let paths = items.iter().map(|i| i.path.as_str());
        audit(ctx, NoteKind::Reverted, &r, paths);
        Ok(r)
    }
    .await;
    respond("changes_revert", r)
}

pub(super) async fn restore(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        let copy: String = targ(args, &["copy"])?;
        let place = place(state, args).await?;
        let files = copies::list(&place).await?;
        let files = files.into_iter().find(|c| c.id == copy);
        let files = files.map(|c| c.files).unwrap_or_default();
        let r = changes::restore(&place, &copy).await?;
        audit(ctx, NoteKind::PutBack, &r, files.iter().map(String::as_str));
        Ok(r)
    }
    .await;
    respond("changes_restore", r)
}

pub(super) async fn leave_interrupted(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let copy: String = targ(args, &["copy"])?;
        changes::leave_interrupted(&place(state, args).await?, &copy).await
    }
    .await;
    respond("changes_leave_interrupted", r)
}

pub(super) async fn start_tracking(state: &AppState, args: &Value) -> RpcResponse {
    let r = async { changes::start_tracking(&place(state, args).await?).await }.await;
    respond("changes_start_tracking", r)
}

/// The member of a share who asks. `None`: the owner.
fn member(ctx: Option<&AccessCtx>) -> Result<Option<String>, String> {
    let Some(ctx) = ctx.filter(|c| c.share.is_some()) else {
        return Ok(None);
    };
    let id = Decider::from_ctx(ctx).by.principal_id;
    id.map(Some)
        .ok_or_else(|| "forbidden: it isn't known who asks".into())
}

/// The owner's commit runs their hooks and signs as they do. A member's runs
/// nothing (`member_commit`).
pub(super) async fn commit(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let request: commit::CommitRequest = targ(args, &["request"])?;
        let place = place(state, args).await?;
        match member(ctx)? {
            None => commit::start(&place, &request).await,
            Some(id) => {
                let author: Author = targ(args, &["author"])?;
                member_commit::commit(&place, &request, &author, &id).await
            }
        }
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

pub(super) async fn commit_stop(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let place = place(state, args).await?;
        Ok(match member(ctx)? {
            None => commit::stop(&place, &id),
            Some(who) => commit::stop_for(&place, &id, &who),
        })
    }
    .await;
    respond("changes_commit_stop", r)
}

pub(super) async fn undo_commit(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        let oid: String = targ(args, &["oid"])?;
        let place = place(state, args).await?;
        match member(ctx)? {
            None => commit::undo(&place, &oid).await,
            Some(id) => commit::undo_for(&place, &oid, &id).await,
        }
    }
    .await;
    respond("changes_undo_commit", r)
}

pub(super) async fn last_by(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        changes::last_by(&place(state, args).await?, &path).await
    }
    .await;
    respond("changes_last_by", r)
}

pub(super) async fn restore_version(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        let from: String = targ(args, &["from"])?;
        let which: changes::history::Which = targ(args, &["which"])?;
        let expect: String = targ(args, &["expect"])?;
        let place = place(state, args).await?;
        let r = changes::put_version::restore(&place, &path, &from, &which, &expect).await?;
        audit(ctx, NoteKind::PutBack, &r, std::iter::once(path.as_str()));
        Ok(r)
    }
    .await;
    respond("changes_restore_version", r)
}

pub(super) async fn copy_version(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        let from: String = targ(args, &["from"])?;
        let which: changes::history::Which = targ(args, &["which"])?;
        let name: String = targ(args, &["name"])?;
        let place = place(state, args).await?;
        changes::put_version::beside(&place, &path, &from, &which, &name).await
    }
    .await;
    respond("changes_copy_version", r)
}

pub(super) async fn page_copy_keep(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let path: String = targ(args, &["path"])?;
        page_copy::keep(&place(state, args).await?, &path).await
    }
    .await;
    respond("page_copy_keep", r)
}

pub(super) async fn page_copy_put_back(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let name: String = targ(args, &["name"])?;
        copies::put_back_as_new(&place(state, args).await?, &id, &name).await
    }
    .await;
    respond("page_copy_put_back", r)
}

pub(super) async fn delete_copies(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let ids: Vec<String> = targ(args, &["ids"])?;
        copies::delete(&place(state, args).await?, &ids).await
    }
    .await;
    respond("changes_delete_copies", r)
}

pub(super) async fn copies_everywhere(state: &AppState) -> RpcResponse {
    let r = async { copies::everywhere(data_dir(state, super::rpc::NO_DB)?).await }.await;
    respond("changes_copies_everywhere", r)
}

/// `root` is only looked up among the saved copies, never opened.
pub(super) async fn delete_left_copies(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let root: String = targ(args, &["root"])?;
        copies::delete_left(data_dir(state, super::rpc::NO_DB)?, &root).await
    }
    .await;
    respond("changes_delete_left_copies", r)
}

/// Report what a share member did to the Owner's files. Nothing for a refusal
/// (nothing was done) or for the Owner's own work.
fn audit<'a>(
    ctx: Option<&AccessCtx>,
    kind: NoteKind,
    done: &changes::Reply,
    paths: impl Iterator<Item = &'a str>,
) {
    if done.refused.is_some() {
        return;
    }
    if let (Some(note), Some(outbox)) = (
        ctx.and_then(|c| changes_note(c, kind, paths)),
        super::hook_asks::audit_outbox(),
    ) {
        outbox.push(note);
    }
}
