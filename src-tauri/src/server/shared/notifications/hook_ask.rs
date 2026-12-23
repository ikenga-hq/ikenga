//! The held hooks-gate `permission` row (WP-40), moved out of the
//! desktop-only `crate::notifications::producers` so the headless daemon's
//! terminals record the **same** row the desktop does for a held
//! `PermissionRequest` (daemon asks gap 1: `server::term_hooks`). Pure builders; the
//! writer is [`super::routing::record_ask`].
//!
//! One row per held request, keyed `permission:hook:<request id>`
//! ([`hook_gate_key`], which `routing::AskKey::Hook` parses). The row carries
//! Allow / Deny inline (`permission.decide`, `via: "hooks"`); the browser's
//! bell, the Companion cards, the home tile and Web Push all read it.

use serde_json::{json, Value};

use super::routing::{classify, classify_terminal, Attribution};
use super::run::{basename, join_parts, short_id, truncate, TITLE_MAX};
use super::{Coalesce, NewNotification, NotificationKind};

pub const SOURCE_HOOKS: &str = "iyke.hooks";

/// One-line summary of a tool's input for use as a notification body. We
/// keep it conservative: prefer well-known fields (command, path, url,
/// question) and fall back to a generic "(tap to review)". Also used by the
/// WP-40 permission producers (`notifications::producers`) so a persisted
/// notification row and the OS notification describe a tool call identically.
pub fn short_summary_of_input(tool_input: Option<&Value>) -> String {
    let Some(input) = tool_input else {
        return "(tap to review)".into();
    };
    // Try the most common high-signal fields first.
    for key in &["command", "path", "url", "file_path", "question"] {
        if let Some(s) = input.get(*key).and_then(Value::as_str) {
            return truncate(s, 120);
        }
    }
    // AskUserQuestion has a `questions[]` array.
    if let Some(questions) = input.get("questions").and_then(Value::as_array) {
        if let Some(q) = questions
            .first()
            .and_then(|q| q.get("question"))
            .and_then(Value::as_str)
        {
            return truncate(q, 120);
        }
    }
    "(tap to review)".into()
}

/// Longest request text a row keeps. Commands are far shorter; a file write
/// can be any size.
pub const ASK_TEXT_MAX: usize = 16_000;

/// What the asker wants, whole, for the surfaces that offer Allow / Deny: the
/// body is one clipped line, and nobody should approve what they can't read.
///
/// `text` is the command, or the input's own fields when it isn't one, and
/// every other field follows as `name: value`, so nothing that changes what
/// runs is left out. Claude's own description of the call is kept apart in
/// `says`: it is a claim about the request, not part of it. `clipped` is true
/// when `text` hit [`ASK_TEXT_MAX`].
pub fn ask_json(tool_name: Option<&str>, tool_input: Option<&Value>, cwd: Option<&str>) -> Value {
    let mut parts: Vec<String> = Vec::new();
    let mut says = None;
    match tool_input {
        Some(Value::Object(input)) => {
            let command = input.get("command").and_then(Value::as_str);
            if let Some(c) = command {
                parts.push(c.to_string());
                says = input.get("description").and_then(Value::as_str);
            }
            for (name, value) in input {
                if command.is_some() && matches!(name.as_str(), "command" | "description") {
                    continue;
                }
                let value = match value {
                    Value::Null => continue,
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                parts.push(format!("{name}: {value}"));
            }
        }
        Some(Value::Null) | None => {}
        Some(other) => parts.push(other.to_string()),
    }
    let text = parts.join("\n");
    let clipped = text.chars().count() > ASK_TEXT_MAX;
    json!({
        "tool": tool_name.filter(|t| !t.is_empty()),
        "text": if clipped { text.chars().take(ASK_TEXT_MAX).collect() } else { text },
        "clipped": clipped,
        "says": says,
        "cwd": cwd.filter(|c| !c.is_empty()),
    })
}

/// Hook events after which every open request in a terminal is over: Claude
/// cannot stop a turn (`Stop`), end the session (`SessionEnd`) or take the
/// next prompt (`UserPromptSubmit`) while one is still waiting.
pub fn ends_terminal_permissions(hook_event_name: &str) -> bool {
    matches!(hook_event_name, "Stop" | "SessionEnd" | "UserPromptSubmit")
}

/// Hook events that report one tool call as done, which ends the request that
/// asked about that call.
pub fn finishes_terminal_tool(hook_event_name: &str) -> bool {
    matches!(hook_event_name, "PostToolUse" | "PostToolUseFailure")
}

/// One tool call, as a hook payload names it.
pub type ToolCall<'a> = (Option<&'a str>, Option<&'a Value>);

/// Whether a later hook event shows that the held request about `asked` was
/// answered in its terminal. `PermissionRequest` carries no `tool_use_id`, so
/// a finished tool is matched by its name and whole input.
pub fn answered_in_terminal(asked: ToolCall<'_>, event: &str, finished: ToolCall<'_>) -> bool {
    ends_terminal_permissions(event) || (finishes_terminal_tool(event) && asked == finished)
}

/// Longest command, path or address an approval row carries whole.
const TARGET_MAX: usize = 4_000;

/// The exact command, path or address a tool acts on, for the card someone
/// approves it from: never shortened, so one too long for the row is left
/// out and the card says less instead of showing a part as if it were all.
pub fn target_of_input(tool_input: Option<&Value>) -> Option<String> {
    let input = tool_input?;
    ["command", "file_path", "notebook_path", "path", "url"]
        .iter()
        .find_map(|key| input.get(*key).and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= TARGET_MAX)
        .map(str::to_string)
}

/// Dedupe key of a held hooks-gate request. Resolved (marked read) once the
/// human decides or the gate times out.
pub fn hook_gate_key(request_id: &str) -> String {
    format!("permission:hook:{request_id}")
}

/// A `PermissionRequest` held so it can be answered from the app: the row
/// carries Allow / Deny. The terminal's own prompt works meanwhile.
pub fn permission_from_hook_gate(
    tool_name: Option<&str>,
    tool_input: Option<&Value>,
    terminal_id: Option<&str>,
    cwd: Option<&str>,
    request_id: &str,
) -> NewNotification {
    let tool = tool_name.filter(|t| !t.is_empty()).unwrap_or("a tool");
    NewNotification {
        kind: NotificationKind::Permission,
        title: truncate(&format!("Claude wants to use {tool}"), TITLE_MAX),
        body: join_parts(&[
            Some(short_summary_of_input(tool_input)),
            terminal_id.map(|t| format!("terminal {}", short_id(t))),
            cwd.map(|c| basename(c).to_string()),
        ]),
        action: Some(json!({
            "kind": "permission.decide",
            "via": "hooks",
            "requestId": request_id,
            "terminalId": terminal_id,
            "ask": ask_json(tool_name, tool_input, cwd),
            "tool": tool,
            "target": target_of_input(tool_input),
        })),
        source: SOURCE_HOOKS.into(),
        dedupe_key: Some(hook_gate_key(request_id)),
        coalesce: Coalesce::Once,
    }
}

/// What a permission producer knows about the ask, for its attribution
/// columns (`shell_notifications.{requested_by, project_id, sensitive}`).
#[derive(Debug, Clone, PartialEq)]
pub struct AskFacts {
    pub tool_name: String,
    pub tool_input: Value,
    /// The asking session's working directory: the project it belongs to,
    /// and the root §5.3 rule 2 classifies against.
    pub cwd: Option<String>,
    /// Claude Code's own terminal prompt (§5.3 rule 1: shell exec).
    pub terminal: bool,
}

pub fn ask_facts(
    tool_name: Option<&str>,
    tool_input: Option<&Value>,
    cwd: Option<&str>,
    terminal: bool,
) -> AskFacts {
    AskFacts {
        tool_name: tool_name.unwrap_or_default().to_string(),
        tool_input: tool_input.cloned().unwrap_or(Value::Null),
        cwd: cwd.filter(|c| !c.is_empty()).map(str::to_string),
        terminal,
    }
}

/// The attribution a hook ask is recorded with. `project` is the
/// `(id, root_path)` the cwd resolved to; the root classifies, else the cwd
/// itself. A terminal's asks are always the Owner's own work, so
/// `requested_by` is `None` (§5.7).
pub fn attribution(facts: &AskFacts, project: Option<&(String, String)>) -> Attribution {
    let root = project
        .map(|(_, root)| root.as_str())
        .or(facts.cwd.as_deref());
    let sensitivity = if facts.terminal {
        classify_terminal(&facts.tool_name, &facts.tool_input, root)
    } else {
        classify(&facts.tool_name, &facts.tool_input, root)
    };
    Attribution {
        requested_by: None,
        project_id: project.map(|(id, _)| id.clone()),
        sensitivity,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ask_keeps_the_whole_command_and_every_other_field() {
        let long = format!("rm -rf ./build && {}", "echo ok; ".repeat(40));
        let input = json!({
            "command": long,
            "description": "Clean the build folder",
            "dangerouslyDisableSandbox": true,
        });
        let ask = ask_json(Some("Bash"), Some(&input), Some("/work/ikenga"));
        assert_eq!(
            ask["text"],
            format!("{long}\ndangerouslyDisableSandbox: true")
        );
        assert_eq!(ask["says"], "Clean the build folder");
        assert_eq!(ask["clipped"], false);
        assert_eq!(ask["cwd"], "/work/ikenga");
        // The one-line body is still clipped: it is a summary.
        assert!(short_summary_of_input(Some(&input)).ends_with('…'));
    }

    #[test]
    fn an_edit_shows_its_change_and_a_huge_one_says_it_was_cut() {
        let edit = json!({ "file_path": "src/a.rs", "new_string": "b", "old_string": "a" });
        let ask = ask_json(Some("Edit"), Some(&edit), None);
        assert_eq!(ask["text"], "file_path: src/a.rs\nnew_string: b\nold_string: a");
        assert_eq!(ask["says"], Value::Null);

        let write = json!({ "file_path": "a", "content": "é".repeat(ASK_TEXT_MAX) });
        let ask = ask_json(Some("Write"), Some(&write), None);
        assert_eq!(ask["clipped"], true);
        assert_eq!(ask["text"].as_str().unwrap().chars().count(), ASK_TEXT_MAX);
        assert_eq!(ask_json(None, None, None)["text"], "");
    }

    fn action(input: Value) -> Value {
        permission_from_hook_gate(Some("Bash"), Some(&input), Some("t1"), Some("/w/shop"), "r1")
            .action
            .unwrap()
    }

    #[test]
    fn a_held_ask_carries_the_whole_command() {
        let command = format!("echo {}", "x".repeat(500));
        let a = action(json!({ "command": command, "description": "Prints x" }));
        assert_eq!(a["tool"], "Bash");
        assert_eq!(a["target"], command);
    }

    #[test]
    fn a_target_is_whole_or_absent() {
        let a = action(json!({ "command": "x".repeat(TARGET_MAX + 1) }));
        assert_eq!(a["target"], Value::Null);
        assert_eq!(action(json!({ "query": "x" }))["target"], Value::Null);
        assert_eq!(target_of_input(None), None);
    }
}
