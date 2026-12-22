//! Routing dispatcher for artifact-grid pin comments.
//!
//! When the user clicks a pin in the artifact grid (or `art.notes.send` is
//! called from inside an artifact), this command decides where the
//! structured prompt should land:
//!
//! - **Terminal** — preferred when an active claude PTY exists. Types a
//!   one-line prompt referencing the pin id; claude then pulls the full
//!   payload via `mcp-iyke.read_pin(id)`.
//! - **Chi** — spawns a headless one-off agent run (`chi_run`) seeded with
//!   the pin's structured prompt. Returns the `run_id` so the FE can link
//!   to it; the run itself streams into the chi cache, not into any pane.
//! - **Clipboard** — the auto-detect fallback when no claude PTY exists.
//!   Has no side effects and spends no tokens: the command returns the
//!   fully-rendered prompt in `clipboard_text` and the FE copies it, so the
//!   user can paste it into `iyke chi run`, an MCP host, or a terminal.
//!
//! WP-05 removed the `sidepane` and `both` sinks along with the chat
//! surface. `sidepane` used to emit a `pin://routed` event that the
//! side-pane Chat composer consumed; with no composer left the event had
//! no receiver and the sink silently swallowed pins. Clipboard replaces it
//! as the always-available fallback.
//!
//! Per-click override goes through the `override_sink` argument. Without
//! it the dispatcher auto-detects.
//!
//! When the session can't take it (it asks the person something, that can't be
//! told, several run and none was chosen, or something else is typed in it),
//! this fails with the reason and records nothing: see `shared::type_line`. With
//! no session running claude at all, the clipboard gets it.

use std::sync::Arc;

use tauri::{AppHandle, State};

use super::chi::{spawn_chi_run, ChiCache, ChiRunOpts, ChiRuntime};
use super::comments::{comment_get, comment_record_routing};
use super::db::PaDb;
use crate::pty::PtyManager;
pub use crate::server::shared::comment_route::{
    parent_dir, standalone_prompt, type_into_claude, RouteResult, RouteSink, Typed,
};

/// Dispatch a pin to its routing sink. The FE typically invokes this
/// after creating a pin (or when the user re-clicks an existing pin to
/// re-route). `override_sink` forces a specific sink; omit to auto-detect.
#[tauri::command]
pub async fn comment_route(
    app: AppHandle,
    db: State<'_, Arc<PaDb>>,
    pty: State<'_, Arc<PtyManager>>,
    cache: State<'_, ChiCache>,
    runtime: State<'_, Arc<ChiRuntime>>,
    id: i64,
    override_sink: Option<RouteSink>,
    preferred_pty_id: Option<String>,
) -> Result<RouteResult, String> {
    let comment = comment_get(db.clone(), id).await?;

    let mut pty_id_used: Option<String> = None;
    let mut pty_foreground_used: Option<String> = None;
    let mut run_id_used: Option<String> = None;
    let mut clipboard_text: Option<String> = None;

    // Automatic: a live claude session (no cost, and it knows the context), else
    // the clipboard; never chi, which spends tokens and must be asked for.
    let mut chosen = override_sink.unwrap_or(RouteSink::Terminal);
    if chosen == RouteSink::Terminal {
        // An error is the whole answer: it wasn't sent, and nothing is recorded.
        match type_into_claude(&pty, preferred_pty_id.as_deref(), &comment).await? {
            Typed::Into(id, name) => {
                pty_id_used = Some(id);
                pty_foreground_used = Some(name);
            }
            Typed::Nowhere => chosen = RouteSink::Clipboard,
        }
    }
    match chosen {
        RouteSink::Terminal => {}
        RouteSink::Chi => {
            let opts = ChiRunOpts {
                engine_id: "claude-code".to_string(),
                prompt: standalone_prompt(&comment),
                cwd: parent_dir(&comment.artifact_path),
                model: None,
                mode: None,
                timeout_seconds: None,
                parent_id: None,
                resume_session_id: None,
                persistent: false,
                tool_policy: None,
            };
            let run = spawn_chi_run(
                db.inner().clone(),
                &cache,
                &runtime,
                Some(&app),
                opts,
                "pin",
            )
            .await?;
            run_id_used = Some(run.run_id);
        }
        RouteSink::Clipboard => {
            clipboard_text = Some(standalone_prompt(&comment));
        }
    }

    let recorded_sink = chosen.as_str();

    let updated =
        comment_record_routing(db, comment.id, recorded_sink.to_string(), None, None).await?;

    Ok(RouteResult {
        sink: Some(recorded_sink.to_string()),
        pty_id: pty_id_used,
        pty_foreground: pty_foreground_used,
        run_id: run_id_used,
        clipboard_text,
        comment: updated,
    })
}
