//! Claude Code hook receiver handlers (WP-07).
//!
//! The hooks are installed by `iyke::hook_settings`, which builds the
//! `--settings` document Ikenga hands `claude` in the terminals it launches.
//! (It used to be an overlay `settings.json` written with a placeholder
//! `port: 0`, so nothing here ever received an event — see ikenga#149.)
//! Receives live event
//! callbacks (`PreToolUse`, `PostToolUse`, `SessionStart`, `SessionEnd`, `Notification`,
//! `PermissionRequest`, `UserPromptSubmit`, `PreCompact`) on `POST /iyke/hooks/event`,
//! updates host hook event log, and broadcasts events over `hooks://event`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use axum::{extract::Query, http::StatusCode, response::IntoResponse, Extension, Json};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use tokio::time::{timeout, Duration};

use crate::commands::db::PaDb;
use crate::iyke::hook_settings::GATE_HOLD_SECS;

static HOOK_EVENTS_STORE: OnceLock<Arc<Mutex<Vec<HookPayload>>>> = OnceLock::new();

fn get_events_store() -> &'static Arc<Mutex<Vec<HookPayload>>> {
    HOOK_EVENTS_STORE.get_or_init(|| Arc::new(Mutex::new(Vec::new())))
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HookPayload {
    #[serde(default, rename = "ikenga_terminal_id")]
    pub ikenga_terminal_id: Option<String>,
    #[serde(default, rename = "hook_event_name")]
    pub hook_event_name: Option<String>,
    #[serde(default, rename = "session_id")]
    pub session_id: Option<String>,
    #[serde(default, rename = "transcript_path")]
    pub transcript_path: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default, rename = "permission_mode")]
    pub permission_mode: Option<String>,
    #[serde(default, rename = "tool_name")]
    pub tool_name: Option<String>,
    #[serde(default, rename = "tool_input")]
    pub tool_input: Option<serde_json::Value>,
    #[serde(default, rename = "tool_output")]
    pub tool_output: Option<serde_json::Value>,
    #[serde(default, rename = "tool_use_id")]
    pub tool_use_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default, rename = "sessionTitle")]
    pub session_title: Option<String>,
    #[serde(default, rename = "stopReason")]
    pub stop_reason: Option<String>,
    /// Backend-assigned request id for held `PreToolUse` gates. The frontend
    /// uses this id to post a decision back to `/iyke/hooks/decision`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// True when this hook event is being held pending a human decision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HookEventQuery {
    pub terminal: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookDecision {
    #[serde(rename = "requestId")]
    pub request_id: String,
    /// `approved` | `denied`.
    pub decision: String,
}

/// Pending decision for a held `PreToolUse` hook.
struct HeldRequest {
    tx: oneshot::Sender<HookDecision>,
    tool_name: Option<String>,
    tool_input: Option<serde_json::Value>,
    cwd: Option<String>,
}

static HELD_REQUESTS: OnceLock<Arc<Mutex<HashMap<String, HeldRequest>>>> = OnceLock::new();

fn get_held_requests() -> &'static Arc<Mutex<HashMap<String, HeldRequest>>> {
    HELD_REQUESTS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

/// WP-40: in-terminal `PermissionRequest` prompts still waiting, so a
/// `PostToolUse` resolves only the row of the tool call it was asked about.
static TERMINAL_PROMPTS: OnceLock<Mutex<crate::notifications::producers::TerminalPrompts>> =
    OnceLock::new();

fn terminal_prompts() -> &'static Mutex<crate::notifications::producers::TerminalPrompts> {
    TERMINAL_PROMPTS.get_or_init(Default::default)
}

fn hold_setting_key(terminal_id: &str) -> String {
    format!("permissions.hold_terminal_{terminal_id}")
}

async fn pre_tool_use_gate_enabled(app: &AppHandle, terminal_id: Option<&str>) -> bool {
    let Some(terminal_id) = terminal_id else {
        return false;
    };

    let db: Arc<PaDb> = match app.try_state::<Arc<PaDb>>() {
        Some(db) => db.inner().clone(),
        None => return false,
    };

    let pool = match db.ensure_pool().await {
        Ok(pool) => pool,
        Err(_) => return false,
    };

    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings_kv WHERE key = ?")
        .bind(hold_setting_key(terminal_id))
        .fetch_optional(&pool)
        .await
        .ok()
        .flatten();

    matches!(row.map(|r| r.0).as_deref(), Some("true") | Some("1"))
}

/// The app's `PaDb`, if managed yet.
fn app_db(app: &AppHandle) -> Option<Arc<PaDb>> {
    app.try_state::<Arc<PaDb>>().map(|db| db.inner().clone())
}

fn mint_request_id() -> String {
    format!(
        "perm-{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        rand::random::<u32>()
    )
}

/// Post route handler: POST /iyke/hooks/event
pub async fn post_hook_event(
    Extension(app): Extension<AppHandle>,
    Query(query): Query<HookEventQuery>,
    Json(mut payload): Json<HookPayload>,
) -> impl IntoResponse {
    // The query parameter is authoritative: the settings file is generated
    // per-terminal and the URL it POSTs to carries `?terminal=<id>`.
    if payload.ikenga_terminal_id.is_none() {
        payload.ikenga_terminal_id = query.terminal.clone();
    }

    if let Ok(mut store) = get_events_store().lock() {
        store.push(payload.clone());
        if store.len() > 200 {
            store.remove(0);
        }
    }

    // Who changed which lines (Changes tab). Before the answer goes out: the
    // edit must not start until the file was seen as it stood.
    if let (Some(terminal), Some(event), Some(tool), Some(input), Some(db)) = (
        payload.ikenga_terminal_id.as_deref(),
        payload.hook_event_name.as_deref(),
        payload.tool_name.as_deref(),
        payload.tool_input.as_ref(),
        app_db(&app),
    ) {
        let cwd = payload.cwd.as_deref();
        crate::server::shared::changes::authors::hear(&db, terminal, event, tool, input, cwd).await;
    }

    // `PreToolUse` gating is opt-in per terminal. Only hold when the
    // `permissions.hold_terminal_<id>` setting is on. Without it, every
    // `PreToolUse` immediately returns `continue: true` and the inbox only
    // records the event for audit.
    let should_gate = payload.hook_event_name.as_deref() == Some("PreToolUse")
        && pre_tool_use_gate_enabled(&app, payload.ikenga_terminal_id.as_deref()).await;

    if should_gate {
        let request_id = mint_request_id();
        payload.request_id = Some(request_id.clone());
        payload.held = Some(true);

        let (tx, rx) = oneshot::channel::<HookDecision>();
        {
            let held = HeldRequest {
                tx,
                tool_name: payload.tool_name.clone(),
                tool_input: payload.tool_input.clone(),
                cwd: payload.cwd.clone(),
            };
            if let Ok(mut map) = get_held_requests().lock() {
                map.insert(request_id.clone(), held);
            }
        }

        let _ = app.emit("hooks://event", &payload);

        // WP-40: the held gate is a permission ask — record it so the
        // notification centre can offer Allow / Deny while it is held.
        // Spawned, not awaited: the hold below must start now. Its bound sits
        // only 10 s under curl's --max-time, and a busy DB write (busy_timeout
        // is 5 s) must never eat that margin.
        //
        // G-ACCESS §5.7 / §5.5 (a) (WP-75): recorded with its attribution and
        // mirrored to the daemon, so a paired device can answer inside the
        // hold. The mirror expires with the hold; nothing extends it (§5.6).
        {
            let app = app.clone();
            let new = crate::notifications::producers::permission_from_hook_gate(
                payload.tool_name.as_deref(),
                payload.tool_input.as_ref(),
                payload.ikenga_terminal_id.as_deref(),
                payload.cwd.as_deref(),
                &request_id,
            );
            let facts = crate::notifications::producers::ask_facts(
                payload.tool_name.as_deref(),
                payload.tool_input.as_ref(),
                payload.cwd.as_deref(),
                false,
            );
            let expires = chrono::Utc::now().timestamp_millis() + (GATE_HOLD_SECS as i64) * 1000;
            tauri::async_runtime::spawn(async move {
                crate::notifications::record_permission(&app, new, facts, Some(expires)).await;
            });
        }

        // Hold the hook response open until the human decides, bounded by
        // `GATE_HOLD_SECS`. That bound is not arbitrary: it must stay strictly
        // below the `curl --max-time` and the Claude Code hook timeout that
        // `hook_settings` writes for this event, or curl gives up first, the
        // decision never reaches Claude Code, and the gate silently passes the
        // tool call through. See the nesting comment in `hook_settings`.
        let decision = timeout(Duration::from_secs(GATE_HOLD_SECS), rx).await;

        // Clean up the pending request regardless of outcome.
        let _ = get_held_requests()
            .lock()
            .map(|mut map| map.remove(&request_id));

        // WP-40: answered or timed out, the ask is over — resolve its row
        // (`resolvedAt`, and read) so the centre does not keep offering a
        // dead Allow / Deny. Spawned for
        // the same reason as the record above: never delay the hook reply.
        let key = crate::notifications::producers::hook_gate_key(&request_id);
        if let Some(db) = app_db(&app) {
            let key = key.clone();
            tauri::async_runtime::spawn(async move {
                crate::notifications::resolve_key_with_db(&db, &key).await;
            });
        }
        // §5.5 (a): close the daemon's mirror (a no-op when a paired device
        // decided it — that path already took it off the relay).
        crate::notifications::relay_resolved(
            &app,
            &key,
            if matches!(decision, Ok(Ok(_))) {
                "decided_on_host"
            } else {
                "timed_out"
            },
        );

        let (allowed, _audit) = settle_gate(
            decision,
            Arc::new(crate::notifications::host_side(&app)),
            payload.tool_name.clone(),
            payload.tool_input.clone(),
            payload.cwd.clone(),
            || {
                // Timeout or channel closed. Emit a synthetic timeout so the
                // permission inbox can mark the request as closed.
                let _ = app.emit(
                    "hooks://decision",
                    &HookDecision {
                        request_id: request_id.clone(),
                        decision: "denied".into(),
                    },
                );
            },
        );

        // Deny is expressed as a `PreToolUse` permission decision, NOT as
        // `continue: false`. `continue: false` stops the entire Claude session
        // — denying one Bash call would end the conversation. The
        // `hookSpecificOutput.permissionDecision` field blocks just this tool
        // call and hands Claude a reason it can respond to.
        let (permission_decision, reason) = if allowed {
            ("allow", "Approved in the Ikenga permission inbox.")
        } else {
            (
                "deny",
                "Denied in the Ikenga permission inbox (or the request timed out).",
            )
        };

        return (
            StatusCode::OK,
            Json(serde_json::json!({
                "continue": true,
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": permission_decision,
                    "permissionDecisionReason": reason,
                },
                "request_id": request_id,
                "gated": true,
            })),
        );
    }

    let _ = app.emit("hooks://event", &payload);

    // WP-40: Claude Code's own permission prompt in an Ikenga terminal. The
    // answer happens in the terminal; the row points there.
    // Spawned so the hook reply is never held on a DB write.
    if payload.hook_event_name.as_deref() == Some("PermissionRequest") {
        if let Ok(mut prompts) = terminal_prompts().lock() {
            prompts.requested(
                &crate::notifications::producers::terminal_permission_key(
                    payload.ikenga_terminal_id.as_deref(),
                    payload.session_id.as_deref(),
                ),
                payload.tool_use_id.as_deref(),
                payload.tool_name.as_deref(),
                payload.tool_input.as_ref(),
            );
        }
        let app = app.clone();
        let new = crate::notifications::producers::permission_from_hook_request(
            payload.tool_name.as_deref(),
            payload.tool_input.as_ref(),
            payload.ikenga_terminal_id.as_deref(),
            payload.session_id.as_deref(),
            payload.cwd.as_deref(),
        );
        // Attributed (§5.7) but never relayed: a terminal prompt is answered
        // in its terminal (`answer_in_terminal`, §5.5).
        let facts = crate::notifications::producers::ask_facts(
            payload.tool_name.as_deref(),
            payload.tool_input.as_ref(),
            payload.cwd.as_deref(),
            true,
        );
        tauri::async_runtime::spawn(async move {
            crate::notifications::record_permission(&app, new, facts, None).await;
        });
    }

    // WP-40: resolve a terminal's pending `PermissionRequest` row once the
    // prompt is over — on the `PostToolUse` / `PostToolUseFailure` of the
    // very tool call it asked about (same tool + input fingerprint:
    // `PermissionRequest` carries no `tool_use_id`; a parallel call finishing
    // in the same terminal does not count), or on `Stop` / `SessionEnd` / the
    // terminal's next `UserPromptSubmit`, none of which Claude can reach while
    // a prompt is up. A denied prompt never gets its `PostToolUse`; the
    // turn's `Stop` (else the next prompt) resolves it. All of these events
    // are registered in `hook_settings::HOOK_EVENTS`. No-op when nothing is
    // pending. Spawned, as above.
    let event = payload.hook_event_name.as_deref().unwrap_or("");
    let finishes_tool = crate::notifications::producers::finishes_terminal_tool(event);
    let resolve_keys =
        if finishes_tool || crate::notifications::producers::ends_terminal_permissions(event) {
            let keys = crate::notifications::producers::terminal_permission_keys(
                payload.ikenga_terminal_id.as_deref(),
                payload.session_id.as_deref(),
            );
            match terminal_prompts().lock() {
                Ok(mut prompts) if finishes_tool => prompts.tool_finished(
                    &keys,
                    payload.tool_use_id.as_deref(),
                    payload.tool_name.as_deref(),
                    payload.tool_input.as_ref(),
                ),
                Ok(mut prompts) => prompts.ended(&keys),
                // Poisoned: only an end event may still resolve, blindly.
                Err(_) if !finishes_tool => keys,
                Err(_) => Vec::new(),
            }
        } else {
            Vec::new()
        };
    if !resolve_keys.is_empty() {
        if let Some(db) = app_db(&app) {
            tauri::async_runtime::spawn(async move {
                for key in resolve_keys {
                    crate::notifications::resolve_key_with_db(&db, &key).await;
                }
            });
        }
    }

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "continue": true
        })),
    )
}

/// Post route handler: POST /iyke/hooks/decision
///
/// The permission inbox posts the operator's approve/deny here. If the
/// `PreToolUse` hook was held, the decision is forwarded to the pending
/// receiver and the HTTP response is recorded. If no pending request exists,
/// the decision is still emitted as an event so callers can observe it.
///
/// G-ACCESS §5.5 (WP-75): when the held ask has its `permission` row, the
/// decision goes through the one decide core (`permission_decide`'s), so it
/// is capped by the routing preference (§5.1), attributed (`decided_*`) and
/// audited. The route stays for external hook clients; a decision that
/// arrives before the row exists (the record is spawned beside the hold)
/// waits for it briefly, then falls back to answering the hold directly —
/// still only when the host's routing preference admits it.
pub async fn post_hook_decision(
    Extension(app): Extension<AppHandle>,
    Json(decision): Json<HookDecision>,
) -> impl IntoResponse {
    let approved = decision.decision == "approved";
    if let Some(id) = held_row_id(&app, &decision.request_id).await {
        let verdict = crate::server::shared::notifications::routing::decide_local(
            id,
            if approved { "allow_once" } else { "deny" },
        )
        .await;
        return match verdict {
            Ok(_) => (
                StatusCode::OK,
                Json(serde_json::json!({ "recorded": true, "gated": true })),
            ),
            Err(e) if e.code == crate::access::Code::Conflict => (
                StatusCode::OK,
                Json(serde_json::json!({ "recorded": true, "gated": false })),
            ),
            Err(e) => (
                e.code.status(),
                Json(serde_json::json!({ "recorded": false, "error": e.to_string() })),
            ),
        };
    }
    // No row to decide through (the record is slow or failed, or routing
    // never installed — no `PaDb`): still never answer past the routing
    // preference (§5.1; reviews WP75-R10, WP75-RV1). The host's routing is
    // read from the AppHandle either way, so this fails closed.
    let host = crate::notifications::host_side(&app);
    let held_facts = get_held_requests().lock().ok().and_then(|map| {
        map.get(&decision.request_id)
            .map(|h| (h.tool_name.clone(), h.tool_input.clone(), h.cwd.clone()))
    });
    match handle_no_row_decision(&host, approved, held_facts, || {
        resolve_held(&app, &decision.request_id, approved)
    })
    .await
    {
        Ok(was_gated) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "recorded": true,
                "gated": was_gated,
            })),
        ),
        Err(e) => (
            e.code.status(),
            Json(serde_json::json!({ "recorded": false, "error": e.to_string() })),
        ),
    }
}

async fn handle_no_row_decision(
    host: &dyn crate::server::shared::notifications::routing::HostSide,
    approved: bool,
    held_facts: Option<(Option<String>, Option<serde_json::Value>, Option<String>)>,
    answer: impl FnOnce() -> bool,
) -> Result<bool, crate::access::AccessError> {
    let tool_name = held_facts.as_ref().and_then(|(n, _, _)| n.as_deref());
    let tool_input = held_facts.as_ref().and_then(|(_, i, _)| i.as_ref());
    let cwd = held_facts.as_ref().and_then(|(_, _, c)| c.as_deref());
    let tool = tool_name.filter(|t| !t.is_empty()).unwrap_or("a tool");
    let target = crate::server::shared::notifications::run::truncate(
        &format!("Claude wants to use {tool}"),
        120,
    );
    let facts = crate::server::shared::notifications::hook_ask::ask_facts(
        tool_name, tool_input, cwd, false,
    );
    let sensitive = crate::server::shared::notifications::hook_ask::attribution(&facts, None)
        .sensitivity
        .level();

    match answer_without_row(host, answer).await {
        Ok(was_gated) => {
            if was_gated {
                let detail = serde_json::json!({
                    "decision": if approved { "allow_once" } else { "deny" },
                    "sensitive": sensitive,
                    "requested_by": null,
                });
                host.audit_local("permission.decided", target, detail).await;
            }
            Ok(was_gated)
        }
        Err(e) => {
            host.audit_local(
                "permission.refused",
                target,
                serde_json::json!({ "reason": "routing_refused" }),
            )
            .await;
            Err(e)
        }
    }
}

/// What the held gate's wait meant. An answer is the human's (`approved`
/// allows, anything else denies). No answer — the hold ran out or the channel
/// closed — denies, runs `on_unanswered` (the synthetic `hooks://decision`),
/// and puts the deny on the audit trail ([`audit_hook_gate_timeout`]), spawned
/// so the hook reply is never held on the daemon. The handle is for the tests;
/// the caller drops it.
fn settle_gate(
    decision: Result<Result<HookDecision, oneshot::error::RecvError>, tokio::time::error::Elapsed>,
    host: Arc<dyn crate::server::shared::notifications::routing::HostSide>,
    tool_name: Option<String>,
    tool_input: Option<serde_json::Value>,
    cwd: Option<String>,
    on_unanswered: impl FnOnce(),
) -> (bool, Option<tokio::task::JoinHandle<()>>) {
    match decision {
        Ok(Ok(HookDecision { decision, .. })) => (decision == "approved", None),
        _ => {
            on_unanswered();
            let audit = tokio::spawn(async move {
                audit_hook_gate_timeout(
                    host.as_ref(),
                    tool_name.as_deref(),
                    tool_input.as_ref(),
                    cwd.as_deref(),
                )
                .await;
            });
            (false, Some(audit))
        }
    }
}

/// Audit a desktop hook gate timeout (§5.5, review WP-D).
pub(crate) async fn audit_hook_gate_timeout(
    host: &dyn crate::server::shared::notifications::routing::HostSide,
    tool_name: Option<&str>,
    tool_input: Option<&serde_json::Value>,
    cwd: Option<&str>,
) {
    let tool = tool_name.filter(|t| !t.is_empty()).unwrap_or("a tool");
    let target = crate::server::shared::notifications::run::truncate(
        &format!("Claude wants to use {tool}"),
        120,
    );
    let facts = crate::notifications::producers::ask_facts(tool_name, tool_input, cwd, false);
    let sensitive = crate::server::shared::notifications::hook_ask::attribution(&facts, None)
        .sensitivity
        .level();
    let detail = serde_json::json!({
        "decision": "deny",
        "outcome": "timed_out",
        "sensitive": sensitive,
        "requested_by": null,
    });
    host.audit_local("permission.decided", target, detail).await;
}

/// The no-row fallback (review WP75-RV1): reads the host's routing from
/// `host` — never from the installed runtime (`routing::local()`), which is
/// absent without a `PaDb` — and answers the hold through `answer` only
/// when it admits this device. `Ok(gated)`, or the refusal.
async fn answer_without_row(
    host: &dyn crate::server::shared::notifications::routing::HostSide,
    answer: impl FnOnce() -> bool,
) -> Result<bool, crate::access::AccessError> {
    if let Some(e) = no_row_refusal(host.host_routing().await) {
        return Err(e);
    }
    Ok(answer())
}

/// Whether the no-row fallback must refuse: the host may not answer its
/// own asks (§5.1), or who may could not be read (fail closed).
fn no_row_refusal(
    routing: Result<
        crate::server::shared::notifications::routing::HostRouting,
        crate::access::AccessError,
    >,
) -> Option<crate::access::AccessError> {
    use crate::server::shared::notifications::routing::Refusal;
    match routing {
        Ok(r) if r.routing_ok => None,
        Ok(_) => Some(Refusal::RoutingRefused.to_error()),
        Err(e) => Some(e),
    }
}

/// The open `permission` row of a still-held gate, waiting up to ~0.5 s for
/// the spawned record to land.
async fn held_row_id(app: &AppHandle, request_id: &str) -> Option<i64> {
    let held = get_held_requests()
        .lock()
        .map(|m| m.contains_key(request_id))
        .unwrap_or(false);
    if !held {
        return None;
    }
    let pool = app_db(app)?.ensure_pool().await.ok()?;
    let key = crate::notifications::producers::hook_gate_key(request_id);
    for _ in 0..5 {
        if let Some(id) =
            crate::server::shared::notifications::routing::find_open_by_key(&pool, &key).await
        {
            return Some(id);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

/// Answer a held `PreToolUse` gate (the decide core's hook resolver, §5.5,
/// and the direct fallback above). `false` when nothing is held under
/// `request_id` any more (answered, or timed out as deny). Emits
/// `hooks://decision` so every inbox marks it either way.
pub fn resolve_held(app: &AppHandle, request_id: &str, approved: bool) -> bool {
    let decision = HookDecision {
        request_id: request_id.to_string(),
        decision: if approved { "approved" } else { "denied" }.into(),
    };
    let was_gated = match get_held_requests().lock() {
        Ok(mut map) => match map.remove(request_id) {
            // If the receiver is already gone (timeout), the send fails;
            // the gate has denied on its own.
            Some(held) => held.tx.send(decision.clone()).is_ok(),
            None => false,
        },
        Err(_) => false,
    };
    let _ = app.emit("hooks://decision", &decision);
    was_gated
}

/// Get route handler: GET /iyke/hooks/events
pub async fn get_hook_events() -> impl IntoResponse {
    let events = get_events_store()
        .lock()
        .ok()
        .map(|guard| guard.clone())
        .unwrap_or_default();

    (StatusCode::OK, Json(events))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hook_payload_defensive_parse() {
        let json_str = r#"{
            "hook_event_name": "PreToolUse",
            "session_id": "sess-456",
            "tool_name": "Edit",
            "tool_input": { "file_path": "src/main.rs" }
        }"#;

        let payload: HookPayload = serde_json::from_str(json_str).expect("parse hook payload");
        assert_eq!(payload.hook_event_name.as_deref(), Some("PreToolUse"));
        assert_eq!(payload.tool_name.as_deref(), Some("Edit"));
        assert_eq!(
            payload.tool_input.as_ref().unwrap()["file_path"],
            "src/main.rs"
        );
    }

    /// Review WP75-RV1: the no-row fallback answers the hold only when the
    /// host's routing admits it; a routed-away or unreadable preference is
    /// refused (`routing_refused`, 403), never answered.
    #[test]
    fn the_no_row_fallback_fails_closed() {
        use crate::access::{AccessError, Code};
        use crate::server::shared::notifications::routing::HostRouting;
        let admit = HostRouting {
            routing_ok: true,
            ..Default::default()
        };
        assert!(no_row_refusal(Ok(admit)).is_none());
        let away = no_row_refusal(Ok(HostRouting::default())).unwrap();
        assert_eq!(away.code, Code::RoutingRefused);
        assert_eq!(away.code.status(), StatusCode::FORBIDDEN);
        let unread = AccessError::new(Code::RoutingRefused, "couldn't read who may answer asks");
        assert_eq!(
            no_row_refusal(Err(unread)).unwrap().code,
            Code::RoutingRefused
        );
    }

    /// Review WP78a-R4: the no-row branch itself, with no routing runtime
    /// installed (`routing::local()` is None — no `PaDb`): a routed-away or
    /// unreadable host refuses and never touches the hold; an admitted one
    /// answers it.
    #[tokio::test]
    async fn the_no_row_branch_refuses_without_a_routing_runtime() {
        use crate::access::{AccessError, Code};
        use crate::server::shared::notifications::routing::{self, HostRouting, HostSide};
        use futures_util::future::BoxFuture;
        use std::sync::atomic::{AtomicBool, Ordering};

        struct Fake(Result<HostRouting, AccessError>);
        impl HostSide for Fake {
            fn host_routing(&self) -> BoxFuture<'_, Result<HostRouting, AccessError>> {
                let r = self.0.clone();
                Box::pin(async move { r })
            }
            fn audit_local(
                &self,
                _kind: &'static str,
                _target: String,
                _detail: serde_json::Value,
            ) -> BoxFuture<'_, ()> {
                Box::pin(async {})
            }
        }

        assert!(
            routing::local().is_none(),
            "no routing runtime in unit tests"
        );
        let touched = AtomicBool::new(false);
        let answer = || {
            touched.store(true, Ordering::SeqCst);
            true
        };
        let away = Fake(Ok(HostRouting::default()));
        let e = answer_without_row(&away, answer).await.unwrap_err();
        assert_eq!(e.code, Code::RoutingRefused);
        assert!(
            !touched.load(Ordering::SeqCst),
            "a refused hold is not answered"
        );

        let unread = Fake(Err(AccessError::new(Code::RoutingRefused, "unreadable")));
        assert!(answer_without_row(&unread, answer).await.is_err());
        assert!(!touched.load(Ordering::SeqCst));

        let admit = Fake(Ok(HostRouting {
            routing_ok: true,
            ..Default::default()
        }));
        assert!(answer_without_row(&admit, answer).await.unwrap());
        assert!(touched.load(Ordering::SeqCst));
    }

    #[test]
    fn held_requests_map_isolated() {
        let map = get_held_requests();
        let (tx, _rx) = oneshot::channel::<HookDecision>();
        map.lock().unwrap().insert(
            "perm-123".into(),
            HeldRequest {
                tx,
                tool_name: None,
                tool_input: None,
                cwd: None,
            },
        );
        assert!(map.lock().unwrap().contains_key("perm-123"));
    }

    struct AuditingFake {
        routing: Result<
            crate::server::shared::notifications::routing::HostRouting,
            crate::access::AccessError,
        >,
        audited: Arc<Mutex<Vec<(&'static str, String, serde_json::Value)>>>,
    }

    impl crate::server::shared::notifications::routing::HostSide for AuditingFake {
        fn host_routing(
            &self,
        ) -> futures_util::future::BoxFuture<
            '_,
            Result<
                crate::server::shared::notifications::routing::HostRouting,
                crate::access::AccessError,
            >,
        > {
            let r = self.routing.clone();
            Box::pin(async move { r })
        }

        fn audit_local(
            &self,
            kind: &'static str,
            target: String,
            detail: serde_json::Value,
        ) -> futures_util::future::BoxFuture<'_, ()> {
            self.audited.lock().unwrap().push((kind, target, detail));
            Box::pin(async {})
        }
    }

    #[tokio::test]
    async fn no_row_decision_admitted_audits_permission_decided() {
        use crate::server::shared::notifications::routing::HostRouting;

        let audited = Arc::new(Mutex::new(Vec::new()));
        let fake = AuditingFake {
            routing: Ok(HostRouting {
                routing_ok: true,
                ..Default::default()
            }),
            audited: audited.clone(),
        };
        let facts = Some((
            Some("Bash".to_string()),
            Some(serde_json::json!({ "command": "cargo test" })),
            Some("/tmp/project".to_string()),
        ));
        let res = handle_no_row_decision(&fake, true, facts, || true).await;
        assert_eq!(res.unwrap(), true);
        let entries = audited.lock().unwrap().clone();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, "permission.decided");
        assert_eq!(entries[0].1, "Claude wants to use Bash");
        assert_eq!(entries[0].2["decision"], "allow_once");
        assert_eq!(entries[0].2["sensitive"], 1);
    }

    #[tokio::test]
    async fn no_row_decision_refused_audits_permission_refused() {
        use crate::server::shared::notifications::routing::HostRouting;

        let audited = Arc::new(Mutex::new(Vec::new()));
        let fake = AuditingFake {
            routing: Ok(HostRouting {
                routing_ok: false,
                ..Default::default()
            }),
            audited: audited.clone(),
        };
        let facts = Some((
            Some("Bash".to_string()),
            Some(serde_json::json!({ "command": "cargo test" })),
            Some("/tmp/project".to_string()),
        ));
        let res = handle_no_row_decision(&fake, true, facts, || true).await;
        assert!(res.is_err());
        let entries = audited.lock().unwrap().clone();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, "permission.refused");
        assert_eq!(entries[0].1, "Claude wants to use Bash");
        assert_eq!(entries[0].2["reason"], "routing_refused");
    }

    #[tokio::test]
    async fn no_row_decision_ungated_does_not_audit_decided() {
        use crate::server::shared::notifications::routing::HostRouting;

        let audited = Arc::new(Mutex::new(Vec::new()));
        let fake = AuditingFake {
            routing: Ok(HostRouting {
                routing_ok: true,
                ..Default::default()
            }),
            audited: audited.clone(),
        };
        let facts = Some((Some("Bash".to_string()), None, None));
        let res = handle_no_row_decision(&fake, true, facts, || false).await;
        assert_eq!(res.unwrap(), false);
        let entries = audited.lock().unwrap().clone();
        assert!(
            entries.is_empty(),
            "ungated decision must not audit decided"
        );
    }

    /// Run [`settle_gate`] over a fake host. Returns whether it allowed, whether
    /// `on_unanswered` ran, and what reached the audit trail.
    async fn settled(
        decision: Result<
            Result<HookDecision, oneshot::error::RecvError>,
            tokio::time::error::Elapsed,
        >,
    ) -> (bool, bool, Vec<(&'static str, String, serde_json::Value)>) {
        let audited = Arc::new(Mutex::new(Vec::new()));
        let fake = Arc::new(AuditingFake {
            routing: Ok(Default::default()),
            audited: audited.clone(),
        });
        let emitted = std::cell::Cell::new(false);
        let (allowed, audit) = settle_gate(
            decision,
            fake,
            Some("Bash".into()),
            Some(serde_json::json!({ "command": "cargo test" })),
            Some("/tmp/project".into()),
            || emitted.set(true),
        );
        if let Some(audit) = audit {
            audit.await.unwrap();
        }
        let entries = audited.lock().unwrap().clone();
        (allowed, emitted.get(), entries)
    }

    /// The gate's hold ran out: denied, announced, and on the audit trail.
    /// (The audit call is in `settle_gate`, which `post_hook_event` calls.)
    #[tokio::test]
    async fn a_gate_that_times_out_is_denied_and_audited() {
        let (_tx, rx) = oneshot::channel::<HookDecision>();
        let timed_out = timeout(Duration::from_millis(10), rx).await;
        assert!(timed_out.is_err());
        let (allowed, emitted, entries) = settled(timed_out).await;
        assert!(!allowed);
        assert!(emitted, "the synthetic hooks://decision still goes out");
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert_eq!(entries[0].0, "permission.decided");
        assert_eq!(entries[0].1, "Claude wants to use Bash");
        assert_eq!(entries[0].2["decision"], "deny");
        assert_eq!(entries[0].2["outcome"], "timed_out");
    }

    #[tokio::test]
    async fn a_gate_whose_channel_closed_is_denied_and_audited() {
        let (tx, rx) = oneshot::channel::<HookDecision>();
        drop(tx);
        let closed = timeout(Duration::from_secs(5), rx).await;
        let (allowed, _, entries) = settled(closed).await;
        assert!(!allowed);
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert_eq!(entries[0].2["decision"], "deny");
    }

    /// A human's answer is audited by the decide path, not here, and
    /// `approved` is the only thing that allows.
    #[tokio::test]
    async fn an_answered_gate_is_not_audited_as_a_timeout() {
        for (answer, expect_allowed) in [("approved", true), ("denied", false)] {
            let (tx, rx) = oneshot::channel::<HookDecision>();
            tx.send(HookDecision {
                request_id: "perm-1".into(),
                decision: answer.into(),
            })
            .unwrap();
            let got = timeout(Duration::from_secs(5), rx).await;
            let (allowed, emitted, entries) = settled(got).await;
            assert_eq!(allowed, expect_allowed, "{answer}");
            assert!(!emitted, "{answer}");
            assert!(entries.is_empty(), "{answer}: {entries:?}");
        }
    }

    #[tokio::test]
    async fn hook_gate_timeout_audits_permission_decided_with_timed_out() {
        let audited = Arc::new(Mutex::new(Vec::new()));
        let fake = AuditingFake {
            routing: Ok(Default::default()),
            audited: audited.clone(),
        };
        let input = serde_json::json!({ "command": "cargo test" });
        audit_hook_gate_timeout(&fake, Some("Bash"), Some(&input), Some("/tmp/project")).await;

        let entries = audited.lock().unwrap().clone();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, "permission.decided");
        assert_eq!(entries[0].1, "Claude wants to use Bash");
        assert_eq!(entries[0].2["decision"], "deny");
        assert_eq!(entries[0].2["outcome"], "timed_out");
        assert_eq!(entries[0].2["sensitive"], 1);
    }
}
