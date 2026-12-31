//! The `session_*` arms: conversations the session host owns
//! (docs/chat/spec.md §6.5). Watching and steering one is `server::chat_ws`.
//!
//! Reads work whatever the setting says, so switching conversations off
//! never hides one that exists. Starting work needs it on.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};

use super::rpc::RpcResponse;
use super::rpc_local::{opt_bool, opt_i64, opt_str, req_str, respond, settings};
use super::shared::session_host::{self, Actor, HostError, NewSession, SessionHandle, SessionHost};
use super::shared::claude_sessions::replay::conversation;
use super::AppState;
use crate::access::{AccessCtx, Cap};
use crate::server::shared::ai_account::Account;
use crate::server::shared::notifications::routing::Decider;

pub(super) fn host(state: &AppState) -> Result<&Arc<SessionHost>, HostError> {
    state.chi.sessions.get().ok_or_else(|| {
        HostError::new(
            "unavailable",
            "Conversations need a server started with --data-dir.",
        )
    })
}

pub(super) async fn require_enabled(state: &AppState) -> Result<(), HostError> {
    match settings(state).await {
        Ok(s) => session_host::require_enabled(&s),
        Err(e) => Err(HostError::new("unavailable", e)),
    }
}

/// Who is acting, for the log.
pub(super) fn actor(ctx: Option<&AccessCtx>) -> Actor {
    match ctx.map(Decider::from_ctx) {
        Some(d) => {
            let name = ctx.and_then(|c| c.meta.device_name.clone());
            Actor {
                // A child is told a device's name, not its id.
                via: match (d.by.via, &name) {
                    ("session", Some(_)) => "device",
                    (via, _) => via,
                }
                .to_string(),
                device_id: d.by.device_id,
                name,
                owner: Some(d.share.is_none()),
            }
        }
        None => Actor::default(),
    }
}

/// [`session_host::skips_everything`]: signed in as themselves, not a linked
/// device. Unknown is no.
pub(super) fn may_skip_everything(ctx: Option<&AccessCtx>) -> bool {
    ctx.is_some_and(|c| c.share.is_none())
        && matches!(actor(ctx).via.as_str(), "session" | "operator")
}

/// The session, if this caller may see it. A share sees the ones inside the
/// shared project; any other gets the answer a missing one gets.
pub(super) async fn open_for(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    id: &str,
) -> Result<Arc<SessionHandle>, HostError> {
    let session = host(state)?.get(id).await?;
    if let Some(ctx) = ctx.filter(|c| c.share.is_some()) {
        let inside = crate::access::share::chat_cwd(ctx, Some(session.cwd.clone())).is_ok();
        if !inside {
            return Err(HostError::not_found());
        }
    }
    Ok(session)
}

fn answer(cmd: &str, r: Result<Value, HostError>) -> RpcResponse {
    respond(cmd, r.map_err(|e| e.to_string()))
}

/// Argument errors carry a code like every other refusal.
fn bad(e: String) -> HostError {
    HostError::new("invalid_request", e)
}

/// Any folder a terminal or `chi_run` may use, but never this server's own
/// state.
fn check_cwd(state: &AppState, cwd: Option<&str>) -> Result<(), HostError> {
    let Some(cwd) = cwd else { return Ok(()) };
    let path = shellexpand::tilde(cwd).into_owned();
    match Path::new(&path).canonicalize() {
        Ok(canonical) => state
            .path_guard
            .check_reserved(&canonical)
            .map_err(|e| HostError::new("invalid_cwd", e)),
        Err(_) => Ok(()),
    }
}

const ID: &[&str] = &["sessionId", "session_id"];

/// `{engineId?, cwd?, projectId?, title?, model?, effort?, mode?, account?, ahead?}` →
/// the session row.
/// Starts no engine: the first prompt does. `ahead`: that is being written
/// (`SessionHost::create_ahead`).
pub(super) async fn create(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        require_enabled(state).await?;
        let get = |names: &[&str]| opt_str(args, names).map_err(bad);
        let new = NewSession {
            engine_id: get(&["engineId", "engine_id"])?
                .unwrap_or_else(|| "claude-code".to_string()),
            cwd: get(&["cwd"])?,
            project_id: get(&["projectId", "project_id"])?,
            title: get(&["title"])?,
            model: get(&["model"])?,
            effort: get(&["effort"])?,
            mode: get(&["mode"])?,
            account: Account::option(get(&["account"])?.as_deref()).map_err(bad)?,
        };
        // As for `set_mode` on the socket (`access::ws::frame_needs`): a
        // looser mode answers later asks in advance.
        if new.loosens_approvals() && !ctx.is_some_and(|c| c.caps.contains(Cap::Approve)) {
            return Err(HostError::new(
                "forbidden",
                "Choosing this mode needs permission to approve.",
            ));
        }
        if new.skips_everything() && !may_skip_everything(ctx) {
            return Err(session_host::not_from_here());
        }
        check_cwd(state, new.cwd.as_deref())?;
        let session = if args["ahead"] == true {
            host(state)?.create_ahead(new).await?
        } else {
            host(state)?.create(new).await?
        };
        let status = session.status.borrow().clone();
        Ok(json!(status.session))
    }
    .await;
    answer("session_create", r)
}

/// `{engineId, cwd?, account?}` → the models it offers there; empty when it can't say.
pub(super) async fn models(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        require_enabled(state).await?;
        let engine = req_str(args, &["engineId", "engine_id"]).map_err(bad)?;
        let cwd = opt_str(args, &["cwd"]).map_err(bad)?;
        check_cwd(state, cwd.as_deref())?;
        let account = opt_str(args, &["account"]).map_err(bad)?;
        let account = Account::option(account.as_deref()).map_err(bad)?;
        let models = host(state)?
            .models(&engine, cwd.as_deref(), account)
            .await?;
        Ok(json!(models))
    }
    .await;
    answer("session_models", r)
}

pub(super) async fn get(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        Ok(open_for(state, ctx, &id).await?.describe())
    }
    .await;
    answer("session_get", r)
}

/// `{archived?, limit?}`, newest activity first. A share's rows are narrowed
/// to its project by `access::share::filter`.
pub(super) async fn list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let archived = opt_bool(args, &["archived"]).map_err(bad)?.unwrap_or(false);
        let limit = opt_i64(args, &["limit"]).map_err(bad)?.unwrap_or(100);
        let Ok(host) = host(state) else {
            return Ok(json!([]));
        };
        Ok(json!(host.list(archived, limit).await?))
    }
    .await;
    answer("session_list", r)
}

/// `{query, next?}` → `{titles, found, next}`, a moment's search at a time
/// (`session_host::search`). Works whatever the setting says, as reading
/// does.
pub(super) async fn search(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let query = req_str(args, &["query"]).map_err(bad)?;
        let next = opt_str(args, &["next"]).map_err(bad)?;
        let Ok(host) = host(state) else {
            return Ok(json!({ "titles": [], "found": [], "next": null }));
        };
        host.search(ctx, &query, next.as_deref()).await
    }
    .await;
    answer("session_search", r)
}

// What was done in a conversation, step by step. Its owner's alone: a share may read the
// conversation, and this is refused there before it gets here.

pub(super) async fn replay_page(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let from = number(args, "from")?.unwrap_or(0);
        replay_in(state, args, move |log| conversation::page(log, from)).await
    }
    .await;
    answer("conversation_replay_page", r)
}

pub(super) async fn replay_step(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let off = number(args, "off")?.ok_or_else(|| bad("missing `off`".into()))?;
        let result = number(args, "result")?;
        let from = number(args, "from")?.unwrap_or(0) as usize;
        replay_in(state, args, move |log| conversation::detail(log, off, result, from)).await
    }
    .await;
    answer("conversation_replay_step", r)
}

pub(super) async fn replay_after(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let off = number(args, "off")?.ok_or_else(|| bad("missing `off`".into()))?;
        replay_in(state, args, move |log| conversation::after(log, off)).await
    }
    .await;
    answer("conversation_replay_after", r)
}

pub(super) async fn replay_search(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let text = req_str(args, &["text"]).map_err(bad)?;
        let from = number(args, "from")?.unwrap_or(0);
        replay_in(state, args, move |log| conversation::search(log, &text, from)).await
    }
    .await;
    answer("conversation_replay_search", r)
}

fn number(args: &Value, name: &str) -> Result<Option<u64>, HostError> {
    let n = opt_i64(args, &[name]).map_err(bad)?;
    n.map(|n| u64::try_from(n).map_err(|_| bad(format!("`{name}` is below 0"))))
        .transpose()
}

async fn replay_in<T: serde::Serialize + Send + 'static>(
    state: &AppState,
    args: &Value,
    f: impl FnOnce(&std::path::Path) -> Result<T, String> + Send + 'static,
) -> Result<Value, HostError> {
    let id = req_str(args, ID).map_err(bad)?;
    // One that isn't there reads as one whose log is gone.
    let path = host(state)?.log_path(&id).await?.unwrap_or_default();
    let done = tokio::task::spawn_blocking(move || f(&path)).await;
    let found = done.map_err(|e| HostError::new("internal", e.to_string()))?;
    Ok(json!(found.map_err(|e| HostError::new("unreadable", e))?))
}

pub(super) async fn rename(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let title = req_str(args, &["title"]).map_err(bad)?;
        host(state)?.get(&id).await?.rename(&title).await?;
        Ok(Value::Null)
    }
    .await;
    answer("session_rename", r)
}

/// `{sessionId, archived?}`; `archived: false` brings it back.
pub(super) async fn archive(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let archived = opt_bool(args, &["archived"]).map_err(bad)?.unwrap_or(true);
        host(state)?.get(&id).await?.archive(archived).await?;
        Ok(Value::Null)
    }
    .await;
    answer("session_archive", r)
}

/// For good. `busy` while a turn runs.
pub(super) async fn delete(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        host(state)?.delete(&id).await?;
        Ok(Value::Null)
    }
    .await;
    answer("session_delete", r)
}

/// `{sessionId, rows?, cols?}` → the terminal that has the conversation from
/// now on; the one it is in already, if it is.
pub(super) async fn open_terminal(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        require_enabled(state).await?;
        let id = req_str(args, ID).map_err(bad)?;
        let rows = opt_i64(args, &["rows"]).map_err(bad)?;
        let cols = opt_i64(args, &["cols"]).map_err(bad)?;
        let (rows, cols) = session_host::terminal::size(rows, cols);
        let session = host(state)?.get(&id).await?;
        Ok(json!(session.open_terminal(actor(ctx), rows, cols).await?))
    }
    .await;
    answer("session_open_terminal", r)
}

/// `{sessionId, end?}`. `terminal_running` while the engine is still in its
/// terminal, unless `end` says to end it. Works with conversations switched
/// off: it starts nothing.
pub(super) async fn take_back(
    state: &AppState,
    ctx: Option<&AccessCtx>,
    args: &Value,
) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let end = opt_bool(args, &["end"]).map_err(bad)?.unwrap_or(false);
        let session = host(state)?.get(&id).await?;
        session.take_back(end, actor(ctx)).await?;
        Ok(Value::Null)
    }
    .await;
    answer("session_take_back", r)
}

/// `{engineId?, externalId}` → the conversation that began in a terminal
/// under the engine's own id, as a session here.
pub(super) async fn continue_here(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        require_enabled(state).await?;
        let engine = opt_str(args, &["engineId", "engine_id"]).map_err(bad)?;
        let external_id = req_str(args, &["externalId", "external_id"]).map_err(bad)?;
        let engine = engine.as_deref().unwrap_or("claude-code");
        let may_use = |cwd: &str| check_cwd(state, Some(cwd));
        let session = host(state)?.adopt(engine, &external_id, may_use).await?;
        let status = session.status.borrow().clone();
        Ok(json!(status.session))
    }
    .await;
    answer("session_continue", r)
}

/// Older events: `{sessionId, beforeSeq?, limit?}` → the page before
/// `beforeSeq`, oldest first, as the socket would have sent them. `cwd` is
/// what a share is narrowed by.
pub(super) async fn events(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let before = opt_i64(args, &["beforeSeq", "before_seq"]).map_err(bad)?;
        let limit = opt_i64(args, &["limit"]).map_err(bad)?.unwrap_or(200);
        open_for(state, ctx, &id)
            .await?
            .events_before(ctx, before, limit)
    }
    .await;
    answer("session_events", r)
}
