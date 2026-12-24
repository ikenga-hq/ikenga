//! Claude Code's own permission prompt in an Ikenga terminal: the row that
//! points at the terminal, and when it is over. One set of words and rules for
//! the desktop (`iyke::hooks`) and the daemon (`server::term_hooks`).

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::hook_ask::{ask_json, short_summary_of_input, SOURCE_HOOKS};
use super::run::{basename, join_parts, short_id, truncate, TITLE_MAX};
use super::{Coalesce, NewNotification, NotificationKind};

/// Dedupe key of Claude Code's in-terminal `PermissionRequest` prompt: the
/// Ikenga terminal id, else the Claude session id, else `unknown`. The hooks
/// bus resolves it once every prompt folded into it is over (see
/// [`TerminalPrompts`]).
pub fn terminal_permission_key(terminal_id: Option<&str>, session_id: Option<&str>) -> String {
    let scope = terminal_id
        .filter(|t| !t.is_empty())
        .or(session_id.filter(|s| !s.is_empty()))
        .unwrap_or("unknown");
    format!("permission:terminal:{scope}")
}

/// Most prompts remembered per terminal key. Claude shows them one at a
/// time, so this is only a bound against a key that never sees `Stop`.
const MAX_PROMPTS_PER_TERMINAL: usize = 32;

/// One in-terminal `PermissionRequest` still waiting for its tool call.
///
/// Claude Code's `PermissionRequest` hook payload carries **no**
/// `tool_use_id` (only `tool_name`, `tool_input` and the permission
/// suggestions), so in practice the match against `PostToolUse` /
/// `PostToolUseFailure` goes through `fingerprint`. The id comparison is kept
/// for a payload that does carry one; it is never required.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingPrompt {
    tool_use_id: Option<String>,
    /// `tool_name` + 16 hex of sha256(`tool_input`), the identity used
    /// whenever either hook payload lacks a `tool_use_id` (always, for
    /// `PermissionRequest` today).
    fingerprint: String,
}

impl PendingPrompt {
    fn new(tool_use_id: Option<&str>, tool_name: Option<&str>, tool_input: Option<&Value>) -> Self {
        let input = tool_input.map(Value::to_string).unwrap_or_default();
        let digest = Sha256::digest(input.as_bytes());
        Self {
            tool_use_id: tool_use_id.filter(|id| !id.is_empty()).map(str::to_string),
            fingerprint: format!("{}:{}", tool_name.unwrap_or(""), hex::encode(&digest[..8])),
        }
    }

    fn matches(&self, other: &PendingPrompt) -> bool {
        match (&self.tool_use_id, &other.tool_use_id) {
            (Some(a), Some(b)) => a == b,
            _ => self.fingerprint == other.fingerprint,
        }
    }
}

/// Which in-terminal `PermissionRequest` prompts are still waiting, per
/// [`terminal_permission_key`]. Several prompts can fold into one row
/// (`Coalesce::WhileUnread`), and a parallel tool call in the same terminal
/// can finish while a prompt is still up — so a `PostToolUse` resolves the
/// row only when it is the tool call a pending prompt asked about (same
/// `tool_use_id`, else same tool name + input) and no other prompt on that
/// key is left. `PostToolUseFailure` counts the same. `Stop` / `SessionEnd` /
/// the terminal's next `UserPromptSubmit` clear the key outright
/// ([`super::hook_ask::ends_terminal_permissions`]) — the only way a prompt *denied* in the
/// terminal (which never gets a `PostToolUse`) is resolved.
///
/// Pure bookkeeping (the hooks bus holds one behind a mutex); every method
/// returns the row keys that should now be resolved.
#[derive(Debug, Default)]
pub struct TerminalPrompts {
    pending: std::collections::HashMap<String, Vec<PendingPrompt>>,
}

impl TerminalPrompts {
    /// A `PermissionRequest` hook arrived; its row is keyed by `key`.
    pub fn requested(
        &mut self,
        key: &str,
        tool_use_id: Option<&str>,
        tool_name: Option<&str>,
        tool_input: Option<&Value>,
    ) {
        let list = self.pending.entry(key.to_string()).or_default();
        if list.len() >= MAX_PROMPTS_PER_TERMINAL {
            list.remove(0);
        }
        list.push(PendingPrompt::new(tool_use_id, tool_name, tool_input));
    }

    /// A `PostToolUse` / `PostToolUseFailure` hook arrived. `keys` are the row keys it could belong
    /// to (terminal-scoped, then session-scoped). Drops the first matching
    /// pending prompt; returns the key when that left it empty.
    pub fn tool_finished(
        &mut self,
        keys: &[String],
        tool_use_id: Option<&str>,
        tool_name: Option<&str>,
        tool_input: Option<&Value>,
    ) -> Vec<String> {
        let done = PendingPrompt::new(tool_use_id, tool_name, tool_input);
        for key in keys {
            let Some(list) = self.pending.get_mut(key) else {
                continue;
            };
            let Some(i) = list.iter().position(|p| p.matches(&done)) else {
                continue;
            };
            list.remove(i);
            if list.is_empty() {
                self.pending.remove(key);
                return vec![key.clone()];
            }
            return Vec::new();
        }
        Vec::new()
    }

    /// `Stop` / `SessionEnd` / `UserPromptSubmit`: every prompt on these keys is over. Returns all
    /// of `keys` — the row may predate this tracker (app restart), so resolve
    /// it whether or not anything was remembered.
    pub fn ended(&mut self, keys: &[String]) -> Vec<String> {
        for key in keys {
            self.pending.remove(key);
        }
        keys.to_vec()
    }
}

/// Row keys a terminal hook event may resolve: terminal-scoped first, plus
/// the session-scoped key when both ids are known (a row recorded before the
/// terminal id was known is keyed by the session).
pub fn terminal_permission_keys(
    terminal_id: Option<&str>,
    session_id: Option<&str>,
) -> Vec<String> {
    let mut keys = vec![terminal_permission_key(terminal_id, session_id)];
    if terminal_id.is_some_and(|t| !t.is_empty()) && session_id.is_some_and(|s| !s.is_empty()) {
        keys.push(terminal_permission_key(None, session_id));
    }
    keys
}

/// Claude Code's own `PermissionRequest` hook in an Ikenga terminal: Claude is
/// showing its permission prompt in the terminal. The answer happens there,
/// so the action opens the terminal. Repeats in one terminal fold into one
/// unread row.
pub fn permission_from_hook_request(
    tool_name: Option<&str>,
    tool_input: Option<&Value>,
    terminal_id: Option<&str>,
    session_id: Option<&str>,
    cwd: Option<&str>,
) -> NewNotification {
    let tool = tool_name.filter(|t| !t.is_empty()).unwrap_or("a tool");
    NewNotification {
        kind: NotificationKind::Permission,
        title: truncate(&format!("Claude is asking to use {tool}"), TITLE_MAX),
        body: join_parts(&[
            Some(short_summary_of_input(tool_input)),
            terminal_id.map(|t| format!("terminal {}", short_id(t))),
            cwd.map(|c| basename(c).to_string()),
        ]),
        action: Some(json!({
            "kind": "open.terminal",
            "terminalId": terminal_id,
            "sessionId": session_id,
            "ask": ask_json(tool_name, tool_input, cwd),
        })),
        source: SOURCE_HOOKS.into(),
        dedupe_key: Some(terminal_permission_key(terminal_id, session_id)),
        coalesce: Coalesce::WhileUnread,
    }
}
