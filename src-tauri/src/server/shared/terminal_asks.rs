//! Whether the Claude Code in a terminal is waiting for an answer, as its hooks
//! tell it. Both hook receivers (`iyke::hooks` on the desktop, the daemon's
//! `server::term_hooks`) report every event here, before anything else they
//! do with it: the hook runs before Claude draws the prompt, so this knows of a
//! request before Enter could answer it.
//!
//! It errs towards "waiting". Claude Code sends nothing when a request is turned
//! down in its terminal, so such a request counts as open until the terminal's
//! next message.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde_json::Value;

use super::hook_settings::can_answer;
use super::notifications::hook_ask::{ends_terminal_permissions, finishes_terminal_tool};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asking {
    Yes,
    No,
    /// No hook has been heard from it: Claude was started by hand, is still
    /// starting, or this app has restarted since.
    Unknown,
}

/// A tool call, as far as a hook payload names it.
type Call = (Option<String>, Option<Value>);

fn open() -> MutexGuard<'static, HashMap<String, Vec<Call>>> {
    static OPEN: OnceLock<Mutex<HashMap<String, Vec<Call>>>> = OnceLock::new();
    OPEN.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn drop_one(calls: &mut Vec<Call>, tool: Option<&str>, input: Option<&Value>) {
    // A question comes back with its answers in its input.
    let same = |c: &Call| c.0.as_deref() == tool && (!can_answer(tool) || c.1.as_ref() == input);
    if let Some(i) = calls.iter().position(same) {
        calls.remove(i);
    }
}

/// A hook event arrived from `terminal`.
pub fn heard(terminal: Option<&str>, event: &str, tool: Option<&str>, input: Option<&Value>) {
    let Some(terminal) = terminal.filter(|t| !t.is_empty()) else {
        return;
    };
    let mut open = open();
    if event == "SessionEnd" {
        open.remove(terminal);
        return;
    }
    let calls = open.entry(terminal.to_string()).or_default();
    if event == "PermissionRequest" {
        calls.push((tool.map(str::to_string), input.cloned()));
    } else if event == "SessionStart" || ends_terminal_permissions(event) {
        calls.clear();
    } else if finishes_terminal_tool(event) {
        drop_one(calls, tool, input);
    }
}

/// A request the app held is over: answered here, or dropped by Claude.
pub fn settled(terminal: Option<&str>, tool: Option<&str>, input: Option<&Value>) {
    let mut open = open();
    if let Some(calls) = terminal.and_then(|t| open.get_mut(t)) {
        drop_one(calls, tool, input);
    }
}

/// The terminal's process is gone.
pub fn gone(terminal: &str) {
    open().remove(terminal);
}

pub fn asking(terminal: &str) -> Asking {
    match open().get(terminal) {
        None => Asking::Unknown,
        Some(calls) if calls.is_empty() => Asking::No,
        Some(_) => Asking::Yes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_request_is_open_until_something_shows_it_is_over() {
        let t = "asks-1";
        let (a, b) = (json!({"command": "a"}), json!({"command": "b"}));
        let say = |event: &str, tool: Option<&str>, input: Option<&Value>| {
            heard(Some(t), event, tool, input);
            asking(t)
        };
        assert_eq!(asking(t), Asking::Unknown);
        assert_eq!(say("SessionStart", None, None), Asking::No);
        assert_eq!(
            say("PermissionRequest", Some("Bash"), Some(&a)),
            Asking::Yes
        );
        assert_eq!(
            say("PermissionRequest", Some("Bash"), Some(&b)),
            Asking::Yes
        );
        // One of two, and a call nobody was asked about.
        assert_eq!(say("PostToolUse", Some("Bash"), Some(&a)), Asking::Yes);
        assert_eq!(say("PostToolUse", Some("Read"), Some(&b)), Asking::Yes);
        assert_eq!(
            say("PostToolUseFailure", Some("Bash"), Some(&b)),
            Asking::No
        );

        say("PermissionRequest", Some("Bash"), Some(&a));
        settled(Some(t), Some("Bash"), Some(&a));
        assert_eq!(asking(t), Asking::No);

        // Turned down in the terminal: nothing says so until the next message.
        say("PermissionRequest", Some("Bash"), Some(&a));
        assert_eq!(say("PreToolUse", Some("Bash"), Some(&b)), Asking::Yes);
        assert_eq!(say("UserPromptSubmit", None, None), Asking::No);

        assert_eq!(say("SessionEnd", None, None), Asking::Unknown);
    }

    #[test]
    fn an_answered_question_is_over_though_its_input_changed() {
        let t = "asks-2";
        heard(
            Some(t),
            "PermissionRequest",
            Some("AskUserQuestion"),
            Some(&json!({"q": 1})),
        );
        heard(
            Some(t),
            "PostToolUse",
            Some("AskUserQuestion"),
            Some(&json!({"q": 1, "answers": {}})),
        );
        assert_eq!(asking(t), Asking::No);
        gone(t);
        assert_eq!(asking(t), Asking::Unknown);
    }
}
