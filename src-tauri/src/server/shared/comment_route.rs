//! The pin-routing pieces both surfaces share: the sink names, the result
//! shape, the two prompt renderings, and typing one into a claude session. The desktop's
//! `comment_route` command (`commands::comment_route`, whose module note
//! describes the three sinks) and the daemon's arm (`server::rpc_exec`, gap
//! audit 2026-10-06 rank 23) both build on these, so a pin renders and
//! records identically wherever it is routed from.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::comments::Comment;
use super::type_line::{self, plain};
use crate::pty::foreground::ForegroundProcess;
use crate::pty::PtyManager;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RouteSink {
    Terminal,
    Chi,
    Clipboard,
}

impl RouteSink {
    pub fn as_str(&self) -> &'static str {
        match self {
            RouteSink::Terminal => "terminal",
            RouteSink::Chi => "chi",
            RouteSink::Clipboard => "clipboard",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RouteResult {
    /// The sink the dispatcher actually used. Never `None` now that the
    /// clipboard sink is always reachable, but kept optional so the FE's
    /// existing null-handling stays valid.
    pub sink: Option<String>,
    /// PTY id the prompt was written to, when the terminal sink was used.
    /// Useful for the grid UI to show "delivered to term 2 · claude".
    pub pty_id: Option<String>,
    /// Foreground process name on that PTY at routing time. Lets the FE
    /// distinguish "claude" from a wrapper like "claude-code". Audit only.
    pub pty_foreground: Option<String>,
    /// Chi run id, when the `chi` sink was used. The FE links to the run.
    pub run_id: Option<String>,
    /// Rendered prompt, when the `clipboard` sink was used. The FE writes
    /// this to the clipboard — Rust deliberately does not touch the
    /// clipboard so the write stays inside a user gesture.
    pub clipboard_text: Option<String>,
    /// Updated comment after the routing fields were recorded.
    pub comment: Comment,
}

/// The one line typed into a live claude session. Deliberately terse: claude
/// pulls the full pin payload via `mcp-iyke.read_pin(id)`. The path and selector
/// come from a page, so they are made harmless ([`plain`]) and kept short enough
/// for Claude to show the line as it is.
pub fn terminal_line(comment: &Comment) -> String {
    let whole = plain(&format!(
        "address pin #{} (artifact: {} · selector: {})",
        comment.id, comment.artifact_path, comment.selector
    ));
    if whole.chars().count() <= LINE_MAX {
        whole
    } else {
        format!("address pin #{}", comment.id)
    }
}
const LINE_MAX: usize = 500;

/// Fully self-contained prompt for the sinks that have no `read_pin` access
/// (clipboard paste target, headless chi run). Unlike `terminal_line` this
/// inlines the pin body so it works with no mcp-iyke and no shell running.
pub fn standalone_prompt(comment: &Comment) -> String {
    let mut s = format!(
        "Address pin #{} on artifact `{}`.\n\nSelector: `{}`\n\nNote:\n{}\n",
        comment.id, comment.artifact_path, comment.selector, comment.text
    );
    if let Some(shot) = comment.screenshot_path.as_deref().filter(|p| !p.is_empty()) {
        s.push_str(&format!("\nScreenshot: {shot}\n"));
    }
    s
}

/// Directory holding the artifact, used as the chi run's cwd so relative
/// paths in the agent's edits resolve against the artifact's own folder.
pub fn parent_dir(artifact_path: &str) -> Option<String> {
    std::path::Path::new(artifact_path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.to_string_lossy().into_owned())
}

/// The session to type into: the preferred one if it runs claude, else the only
/// one that does. With several and no preference there is no guessing. `None`
/// when there is none.
fn pick(
    running: HashMap<String, ForegroundProcess>,
    preferred: Option<&str>,
) -> Result<Option<(String, String)>, String> {
    let mut claudes: Vec<(String, String)> = running
        .into_iter()
        .filter(|(_, fg)| fg.name.starts_with("claude"))
        .map(|(id, fg)| (id, fg.name))
        .collect();
    if let Some(i) = claudes
        .iter()
        .position(|(id, _)| Some(id.as_str()) == preferred)
    {
        return Ok(Some(claudes.swap_remove(i)));
    }
    match claudes.len() {
        0 | 1 => Ok(claudes.pop()),
        _ => Err("More than one session is running Claude. Choose which one it is for.".into()),
    }
}

/// Where the comment went, for the `terminal` and automatic choices.
pub enum Typed {
    /// PTY id, and what runs in it.
    Into(String, String),
    /// No session runs claude.
    Nowhere,
}

/// Type the comment into its claude session and send it. The one way a comment
/// gets into a terminal, for both callers. An error means that it wasn't sent,
/// and says why: the caller records nothing.
pub async fn type_into_claude(
    pty: &PtyManager,
    preferred_pty_id: Option<&str>,
    comment: &Comment,
) -> Result<Typed, String> {
    let Some((pty_id, name)) = pick(pty.foreground_snapshot(), preferred_pty_id)? else {
        return Ok(Typed::Nowhere);
    };
    let terminal_id = pty
        .list_terminals()
        .into_iter()
        .find(|t| t.pty_id == pty_id)
        .map(|t| t.terminal_id)
        .unwrap_or_else(|| pty_id.clone());
    let to = type_line::Pty {
        pty,
        pty_id: &pty_id,
        terminal_id: &terminal_id,
    };
    type_line::type_line(&to, &terminal_line(comment))
        .await
        .map_err(|e| e.to_string())?;
    Ok(Typed::Into(pty_id, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comment(path: &str, selector: &str) -> Comment {
        serde_json::from_value(serde_json::json!({
            "id": 7, "artifactPath": path, "selector": selector, "text": "bigger",
            "screenshotPath": null, "status": "open", "positionX": null, "positionY": null,
            "threadId": null, "openingSessionId": null, "sink": null, "createdAt": 0,
            "acknowledgedAt": null, "resolvedAt": null
        }))
        .unwrap()
    }

    #[test]
    fn what_a_page_calls_its_parts_cannot_type() {
        assert_eq!(
            terminal_line(&comment("/p/a.html", "h1\x1b[201~\r!rm -rf ~\r\n")),
            "address pin #7 (artifact: /p/a.html · selector: h1 [201~ !rm -rf ~ )"
        );
        assert_eq!(
            terminal_line(&comment("/p/a.html", &"x".repeat(600))),
            "address pin #7"
        );
    }

    #[test]
    fn never_guesses_between_sessions() {
        let run = |names: &[(&str, &str)]| {
            names
                .iter()
                .map(|(id, name)| {
                    let fg = ForegroundProcess {
                        pid: 1,
                        name: name.to_string(),
                        args: vec![],
                        cwd: None,
                    };
                    (id.to_string(), fg)
                })
                .collect::<HashMap<_, _>>()
        };
        let id = |r: Result<Option<(String, String)>, String>| r.unwrap().map(|p| p.0);
        let two = [("a", "claude"), ("b", "claude-code"), ("c", "bash")];
        assert_eq!(id(pick(run(&two), Some("b"))).as_deref(), Some("b"));
        assert!(pick(run(&two), None).is_err());
        assert!(pick(run(&two), Some("c")).is_err());
        assert_eq!(id(pick(run(&two[1..]), None)).as_deref(), Some("b"));
        assert_eq!(id(pick(run(&two[2..]), Some("c"))), None);
    }
}
