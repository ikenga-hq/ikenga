//! The one command behind a package's `host.sendToActiveSession`: hand a
//! single-line prompt to a running agent, safely, through `terminal_say`.
//!
//! "Safely" is the whole point, and it is `terminal_say`'s (`shared::terminal_say`):
//! for an agent it can read — Claude, Codex, Gemini, OpenCode — it types the line
//! through the prompt-aware path that presses Enter only once the line stands
//! alone and nothing is being asked, so a package's prompt can never answer an
//! open permission request. We call it with `person: false`: a package is not a
//! person, so a shell, or an agent whose asking-state can't be told (cursor-agent
//! and the like), is REFUSED here rather than typed into blindly — the FE keeps
//! the text and offers Copy for those. The FE confirms with the person and picks
//! the target; this command re-reads the live terminal, so it is the
//! authoritative check, not the FE's.
//!
//! A multi-line prompt is flattened by `terminal_say`'s `plain_lines`, which
//! would lose its meaning, so the FE copies those instead and never calls this.

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::pty::PtyManager;
use crate::server::shared::terminal_say::{deliver, front, Front, Message};
use crate::server::shared::type_line::{Pty, Terminal};

/// Outcome of a send. `sent` is the only success; otherwise `reason` is a
/// sentence the person can read, and the FE keeps the text for them (Copy).
#[derive(Debug, Clone, Serialize)]
pub struct PkgSendResult {
    pub sent: bool,
    /// The PTY it was typed into, when sent.
    pub pty_id: Option<String>,
    /// Why it was not sent (no readable agent, the session is mid-question, …).
    pub reason: Option<String>,
}

fn not_sent(reason: impl Into<String>) -> PkgSendResult {
    PkgSendResult {
        sent: false,
        pty_id: None,
        reason: Some(reason.into()),
    }
}

#[tauri::command]
pub async fn pkg_send_to_agent(
    pty: State<'_, Arc<PtyManager>>,
    prompt: String,
    preferred_pty_id: Option<String>,
) -> Result<PkgSendResult, String> {
    // Always the terminal the person picked in the confirmation — never a guess.
    // With two agents running, scanning for "the first readable one" could type
    // the prompt into a different agent than the one the person saw when they
    // agreed. Like `comment_route`, this refuses rather than choose a session:
    // no id → nothing to send to.
    let Some(pty_id) = preferred_pty_id.filter(|id| !id.is_empty()) else {
        return Ok(not_sent("No agent was chosen to receive this."));
    };

    // That exact terminal must still exist and still have a readable agent in
    // front (Claude/Codex/Gemini/OpenCode). If it has gone, or is now a shell or
    // an agent whose asking-state can't be told, say so and let the person Copy
    // — we do NOT fall back to another terminal. `front` is read-only.
    let Some(t) = pty.list_terminals().into_iter().find(|t| t.pty_id == pty_id) else {
        return Ok(not_sent("That session has ended."));
    };
    let terminal_id = t.terminal_id.clone();
    let probe = Pty {
        pty: &pty,
        pty_id: &pty_id,
        terminal_id: &terminal_id,
    };
    let Ok(screen) = probe.screen() else {
        return Ok(not_sent("That session has ended."));
    };
    if !matches!(front(pty.foreground(&pty_id).as_ref(), None, &screen), Front::Known(_)) {
        return Ok(not_sent("That session is no longer an agent that can receive this."));
    }

    let message = Message {
        text: prompt,
        context: None,
        launched: None,
        // A package is not a person: `terminal_say` must only type into an agent
        // it can read (which it just was, above), never blind-write a shell.
        person: false,
    };
    let to = Pty {
        pty: &pty,
        pty_id: &pty_id,
        terminal_id: &terminal_id,
    };
    match deliver(&to, pty.foreground(&pty_id).as_ref(), &message).await {
        Ok(_) => Ok(PkgSendResult {
            sent: true,
            pty_id: Some(pty_id),
            reason: None,
        }),
        // The agent stopped being readable between the pick and the send (it
        // exited, or started asking) — keep the text for the person (Copy).
        Err(reason) => Ok(not_sent(reason)),
    }
}
