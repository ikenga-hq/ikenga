//! A message for whatever runs in a terminal: from the Companion's bar, the
//! remote page, an action or another agent. One way in for all of them.
//!
//! What is in front decides ([`front`]): an agent [`super::type_line`] knows gets
//! it that way; anything else gets the bytes as they are, and only from a person.

use serde::{Deserialize, Serialize};

use super::type_line::{plain_lines, say, Agent, NotSent, Sent, Terminal, Why, BOX};
use crate::pty::foreground::ForegroundProcess;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub text: String,
    /// Where it was written, for someone reading a shell: a comment line.
    #[serde(default)]
    pub context: Option<String>,
    /// The agent this terminal was opened with, if any: a wrap or a Chi engine.
    #[serde(default)]
    pub launched: Option<String>,
    /// A person pressed Send. Nobody else types into a shell, or into an agent
    /// that may be asking something without anyone being able to tell.
    #[serde(default)]
    pub person: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Reply {
    /// It is taken up when the reply it is working on is done.
    pub queued: bool,
}

/// What is in front in a terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Front {
    Known(Agent),
    /// An agent, but what it asks can't be told.
    Other,
    /// A shell, or a program in it.
    Plain,
}

pub const NOT_BY_ITSELF: &str = "Only a person can send to that terminal: \
Ikenga can't tell whether it is waiting for an answer.";

fn named(name: &str) -> Option<Front> {
    Some(match name {
        "claude" | "claude-code" => Front::Known(Agent::Claude),
        "codex" => Front::Known(Agent::Codex),
        "gemini" => Front::Known(Agent::Gemini),
        "opencode" => Front::Known(Agent::OpenCode),
        "agy" | "antigravity" | "antigravity-cli" | "pi" | "cursor-agent" => Front::Other,
        n if n.starts_with("claude-") => Front::Known(Agent::Claude),
        n if n.starts_with("codex-") => Front::Known(Agent::Codex),
        _ => return None,
    })
}

/// `/x/y/.opencode.exe` is `opencode`.
fn program(path: &str) -> String {
    let base = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let base = base.trim_start_matches('.').to_ascii_lowercase();
    [".exe", ".mjs", ".cjs", ".js", ".ts"]
        .iter()
        .find_map(|e| base.strip_suffix(e))
        .unwrap_or(&base)
        .to_string()
}

const PACKAGES: &[(&str, &str)] = &[
    ("@anthropic-ai/claude-code", "claude"),
    ("@openai/codex", "codex"),
    ("@google/gemini-cli", "gemini"),
    ("opencode-ai", "opencode"),
    ("pi-coding-agent", "pi"),
];

fn is_runtime(name: &str) -> bool {
    matches!(name, "node" | "nodejs" | "bun" | "deno" | "mainthread")
}

/// The process name, or the script a JavaScript runtime runs. Never a later
/// argument: `bash -c claude` is a shell.
fn process(fg: &ForegroundProcess) -> Option<Front> {
    if let Some(front) = named(&program(&fg.name)) {
        return Some(front);
    }
    let first = fg.args.first().map(|a| program(a)).unwrap_or_default();
    if !is_runtime(&program(&fg.name)) && !is_runtime(&first) {
        // Some set their own title: `gemini`, as the first argument.
        return named(&first);
    }
    let mut rest = fg.args.iter().skip(1).filter(|a| !a.starts_with('-'));
    let mut script = rest.next()?;
    if script == "run" {
        script = rest.next()?;
    }
    if matches!(
        program(script).as_str(),
        "npx" | "bunx" | "pnpx" | "npx-cli"
    ) {
        script = rest.next()?;
    }
    let path = script.replace('\\', "/").to_ascii_lowercase();
    PACKAGES
        .iter()
        .find(|(package, _)| path.contains(package))
        .and_then(|(_, name)| named(name))
        .or_else(|| named(&program(script)))
}

/// By its looks, where the system doesn't say what runs (macOS, Windows). Only
/// what no shell draws.
fn drawn(screen: &str) -> Option<Front> {
    let has = |s: &str| screen.contains(s);
    let agent = if has(BOX) || (has("❯ 1. ") && has("Esc to cancel")) {
        Agent::Claude
    } else if has("› ") && (has("? for shortcuts") || has("esc to")) {
        Agent::Codex
    } else if has("┃") && (has("ctrl+p commands") || has("enter confirm")) {
        Agent::OpenCode
    } else {
        return None;
    };
    Some(Front::Known(agent))
}

pub fn front(fg: Option<&ForegroundProcess>, launched: Option<&str>, screen: &str) -> Front {
    match fg {
        Some(fg) => process(fg).unwrap_or(Front::Plain),
        None => launched
            .and_then(named)
            .or_else(|| drawn(screen))
            .unwrap_or(Front::Plain),
    }
}

pub async fn deliver(
    t: &impl Terminal,
    fg: Option<&ForegroundProcess>,
    message: &Message,
) -> Result<Reply, String> {
    let words = |e: Why| NotSent::from(e).to_string();
    let front = front(fg, message.launched.as_deref(), &t.screen().map_err(words)?);
    if let Front::Known(agent) = front {
        let text = plain_lines(&message.text);
        if text.is_empty() {
            return Err("There is nothing to send.".to_string());
        }
        let sent = say(t, agent, &text).await.map_err(|e| e.to_string())?;
        return Ok(Reply {
            queued: sent == Sent::Queued,
        });
    }
    if !message.person {
        return Err(NOT_BY_ITSELF.to_string());
    }
    let context = message
        .context
        .as_deref()
        .filter(|_| front == Front::Plain && message.launched.is_none())
        .map(|c| format!("{}\r", c.replace(['\r', '\n'], " ")))
        .unwrap_or_default();
    t.write(format!("{context}{}\r", message.text).as_bytes())
        .map_err(words)?;
    Ok(Reply { queued: false })
}

#[cfg(test)]
#[path = "terminal_say_tests.rs"]
mod tests;
