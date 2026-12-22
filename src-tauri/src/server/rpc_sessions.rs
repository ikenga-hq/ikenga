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
use super::shared::session_host::{Actor, HostError, NewSession, SessionHandle, SessionHost};
use super::{chat_ws, AppState};
use crate::access::{AccessCtx, Cap};
use crate::server::shared::notifications::routing::Decider;

/// Personal, off until the conversation view ships (docs/chat/spec.md §11).
pub(super) const SETTING: &str = "workspace.conversations";

pub(super) fn host(state: &AppState) -> Result<&Arc<SessionHost>, HostError> {
    state.chi.sessions.get().ok_or_else(|| {
        HostError::new(
            "unavailable",
            "Conversations need a server started with --data-dir.",
        )
    })
}

pub(super) async fn require_enabled(state: &AppState) -> Result<(), HostError> {
    let on = match settings(state).await {
        Ok(s) => s
            .personal_field(SETTING)
            .map_err(|e| HostError::new("internal", e))?
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        Err(e) => return Err(HostError::new("unavailable", e)),
    };
    if on {
        Ok(())
    } else {
        Err(HostError::new(
            "disabled",
            "Conversations are turned off (the setting workspace.conversations).",
        ))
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
            }
        }
        None => Actor::default(),
    }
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

const ID: &[&str] = &["sessionId", "session_id"];

/// `{engineId?, cwd?, projectId?, title?, model?, mode?}` → the session row.
/// Starts no engine: the first prompt does.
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
            mode: get(&["mode"])?,
        };
        // As for `set_mode` on the socket (`access::ws::frame_needs`): a
        // looser mode answers later asks in advance.
        let strict = matches!(new.mode.as_deref(), None | Some("default" | "plan"));
        if !strict && !ctx.is_some_and(|c| c.caps.contains(Cap::Approve)) {
            return Err(HostError::new(
                "forbidden",
                "Choosing this mode needs permission to approve.",
            ));
        }
        // Any folder a terminal or `chi_run` may use, but never this
        // server's own state.
        if let Some(cwd) = &new.cwd {
            let path = shellexpand::tilde(cwd).into_owned();
            if let Ok(canonical) = Path::new(&path).canonicalize() {
                state
                    .path_guard
                    .check_reserved(&canonical)
                    .map_err(|e| HostError::new("invalid_cwd", e))?;
            }
        }
        let session = host(state)?.create(new).await?;
        let status = session.status.borrow().clone();
        Ok(json!(status.session))
    }
    .await;
    answer("session_create", r)
}

pub(super) async fn get(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let session = open_for(state, ctx, &id).await?;
        let status = session.status.borrow().clone();
        let mut out = json!(*status);
        out["epoch"] = json!(session.log.epoch());
        out["lastSeq"] = json!(session.log.last_seq());
        out["capabilities"] = json!(session.capabilities);
        Ok(out)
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

/// Older events: `{sessionId, beforeSeq?, limit?}` → the page before
/// `beforeSeq`, oldest first, as the socket would have sent them. `cwd` is
/// what a share is narrowed by.
pub(super) async fn events(state: &AppState, ctx: Option<&AccessCtx>, args: &Value) -> RpcResponse {
    let r = async {
        let id = req_str(args, ID).map_err(bad)?;
        let before = opt_i64(args, &["beforeSeq", "before_seq"]).map_err(bad)?;
        let limit = opt_i64(args, &["limit"]).map_err(bad)?.unwrap_or(200);
        let session = open_for(state, ctx, &id).await?;
        let before = before.map_or(u64::MAX, |b| b.max(0) as u64);
        let page = session
            .log
            .read_before(before, limit.clamp(1, 500) as usize)
            .map_err(|e| HostError::new("internal", e))?;
        let events: Vec<Value> = page
            .into_iter()
            .map(|l| chat_ws::event_message(ctx, l))
            .collect();
        Ok(json!({ "cwd": session.cwd, "epoch": session.log.epoch(), "events": events }))
    }
    .await;
    answer("session_events", r)
}
