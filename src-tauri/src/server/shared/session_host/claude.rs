//! The Claude Code driver: the person's own `claude`, signed in by them, run
//! as `claude --print` with stream-json both ways and its input kept open.
//! Ikenga never sees, stores or forwards their credentials.
//!
//! [`Translator`] is the wire half and does no I/O. It was written against
//! the recording in `testdata/engine-wire/claude.ndjson` (`bun run
//! engine:probe`), which its tests replay.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::BoxFuture;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

use super::claude_start;
use super::driver::{
    Browser, Driver, DriverCaps, DriverEvent, EventSink, Found, LiveEngine, OwnCommand,
    SlashCommand, StartSpec, TerminalStart, TurnEnd,
};
use super::files::{self, Attachment};
use super::terminal::{claude_registry, Procs};
use crate::executor::PipedOpts;
use crate::server::shared::acp_mode::AcpSessionMode;
use crate::server::shared::chi_exec::{self, ChiEnv, ENGINE_PIPED_OPTS};
use crate::server::shared::chi_liveness::{probe_pid, PidProbe};
use crate::server::shared::chi_runner;
use crate::server::shared::claude_launch::append_system_prompt_args;
use crate::server::shared::claude_sessions;
use crate::server::shared::service_access;
use crate::server::shared::settings::schema;
use crate::server::shared::spending::{claude_goes_elsewhere, Billing};

/// Most of one text field kept in an event. The whole output is in Claude's
/// own transcript.
pub const MAX_FIELD_BYTES: usize = 64 * 1024;

/// A larger picture goes as its path. Claude shrinks what it is sent to what
/// the API takes, so this only bounds one message.
pub(super) const MAX_PICTURE_BYTES: u64 = 10 * 1024 * 1024;

const QUESTION_TOOL: &str = "AskUserQuestion";

// ─── the wire, no I/O ───────────────────────────────────────────────────────

/// Cut `s` to [`MAX_FIELD_BYTES`] on a character boundary.
pub(super) fn clip(s: &str) -> (&str, bool) {
    if s.len() <= MAX_FIELD_BYTES {
        return (s, false);
    }
    let mut end = MAX_FIELD_BYTES;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

/// Clip every string in `v`; `true` when something was cut.
pub(super) fn clip_value(v: &mut Value) -> bool {
    match v {
        Value::String(s) => {
            let (kept, cut) = clip(s);
            if cut {
                *s = kept.to_string();
            }
            cut
        }
        Value::Array(items) => items.iter_mut().fold(false, |c, i| clip_value(i) | c),
        Value::Object(map) => map.values_mut().fold(false, |c, i| clip_value(i) | c),
        _ => false,
    }
}

/// The ACP `ToolKind` of a Claude tool (as `engines::claude_code::mapping`).
pub(super) fn tool_kind(name: &str) -> &'static str {
    match name {
        "Read" => "read",
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => "edit",
        "Bash" | "BashOutput" | "KillBash" | "KillShell" => "execute",
        "Glob" | "Grep" | "WebSearch" => "search",
        "WebFetch" => "fetch",
        "Task" | "Agent" | "ExitPlanMode" => "think",
        _ => "other",
    }
}

/// One line naming the call: the command's first line, the file, the pattern.
pub(super) fn tool_title(name: &str, input: &Value) -> String {
    let field = |k: &str| input.get(k).and_then(Value::as_str);
    let target = match name {
        "Bash" => field("command"),
        "Read" | "Write" | "Edit" | "MultiEdit" => field("file_path"),
        "NotebookEdit" => field("notebook_path"),
        "Glob" | "Grep" => field("pattern"),
        "WebFetch" => field("url"),
        "WebSearch" => field("query"),
        "Task" | "Agent" => field("description"),
        _ => None,
    };
    match target.and_then(|t| t.lines().find(|l| !l.trim().is_empty())) {
        Some(t) => {
            let short: String = t.trim().chars().take(120).collect();
            let more = if t.trim().chars().count() > 120 {
                "…"
            } else {
                ""
            };
            format!("{name}: {short}{more}")
        }
        None => name.to_string(),
    }
}

/// The before/after of a file edit, as ACP `diff` content.
pub(super) fn tool_diffs(name: &str, input: &Value) -> Vec<Value> {
    let field = |v: &Value, k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .map(|s| clip(s).0.to_string())
    };
    let Some(path) = field(input, "file_path") else {
        return Vec::new();
    };
    let diff = |edit: &Value| {
        Some(json!({
            "type": "diff",
            "path": path,
            "oldText": field(edit, "old_string")?,
            "newText": field(edit, "new_string")?,
        }))
    };
    match name {
        "Write" => field(input, "content")
            .map(|new| json!({ "type": "diff", "path": path, "oldText": null, "newText": new }))
            .into_iter()
            .collect(),
        "Edit" => diff(input).into_iter().collect(),
        "MultiEdit" => input
            .get("edits")
            .and_then(Value::as_array)
            .map(|edits| edits.iter().filter_map(diff).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// A tool result as one text, whichever shape Claude used for it.
fn result_text(content: Option<&Value>) -> String {
    match content {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|b| match b.get("type").and_then(Value::as_str) {
                Some("text") => b["text"].as_str().unwrap_or_default().to_string(),
                Some("image") => "[image]".to_string(),
                _ => b.to_string(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(other) => other.to_string(),
    }
}

/// What has been streamed of a message and not yet seen in its final form.
#[derive(Default)]
struct Streamed {
    text: String,
    thinking: String,
}

/// The rest of `whole` after what `streamed` already delivered, which is
/// used up. Claude sends every block twice: in pieces, then whole.
fn remainder(streamed: &mut String, whole: &str) -> Option<String> {
    if let Some(rest) = streamed.strip_prefix(whole) {
        *streamed = rest.to_string();
        return None;
    }
    let rest = whole.strip_prefix(streamed.as_str()).unwrap_or(whole);
    let rest = (!rest.is_empty()).then(|| rest.to_string());
    streamed.clear();
    rest
}

/// Claude's stream-json output → driver events.
#[derive(Default)]
pub struct Translator {
    /// `message.id` of the message being streamed.
    current: Option<String>,
    streamed: HashMap<String, Streamed>,
    /// Question tool calls: shown as questions, not as tool calls.
    questions: HashSet<String>,
    remote: Arc<Remote>,
}

/// What tells a message from another device from one that Ikenga sent: Claude
/// repeats both.
#[derive(Default)]
struct Remote {
    on: AtomicBool,
    /// The ids of Ikenga's own that weren't repeated yet.
    sent: Mutex<HashSet<String>>,
}

impl Translator {
    pub fn line(&mut self, line: &str) -> Vec<DriverEvent> {
        let line = line.trim();
        if line.is_empty() {
            return Vec::new();
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => self.message(&v),
            Err(_) => {
                // Not logged: it is engine output, which can hold anything.
                tracing::debug!("claude session: a non-JSON line was ignored");
                Vec::new()
            }
        }
    }

    pub fn message(&mut self, v: &Value) -> Vec<DriverEvent> {
        let str_of = |k: &str| v.get(k).and_then(Value::as_str);
        match str_of("type").unwrap_or("") {
            "system" => self.system(v),
            "stream_event" => self.stream_event(v),
            "assistant" => self.assistant(v),
            "user" => self.user(v),
            "control_request" => control_request(v),
            "control_cancel_request" => str_of("request_id")
                .map(|id| DriverEvent::Withdrawn {
                    request_id: id.to_string(),
                })
                .into_iter()
                .collect(),
            "control_response" => control_response(v),
            "result" => {
                self.current = None;
                self.streamed.clear();
                vec![turn_ended(v)]
            }
            "rate_limit_event" => rate_limit(v),
            "keep_alive" | "tool_progress" | "tool_use_summary" | "auth_status" => Vec::new(),
            other => vec![DriverEvent::Event(
                json!({ "type": "unsupported", "engine_type": clip(other).0 }),
            )],
        }
    }

    fn system(&mut self, v: &Value) -> Vec<DriverEvent> {
        let mut out = Vec::new();
        match v.get("subtype").and_then(Value::as_str) {
            Some("init") => {
                if let Some(id) = v.get("session_id").and_then(Value::as_str) {
                    if !id.is_empty() {
                        out.push(DriverEvent::Session {
                            external_id: id.to_string(),
                        });
                    }
                }
                if let Some(source) = v.get("apiKeySource").and_then(Value::as_str) {
                    let billing = Billing::of_claude(source, claude_goes_elsewhere());
                    out.push(DriverEvent::Billing(billing));
                }
            }
            Some("compact_boundary") => out.push(DriverEvent::Event(json!({
                "type": "notice",
                "code": "compacted",
                "message": "Claude summarised the earlier conversation to make room.",
            }))),
            // Why auto mode refuses everything here.
            Some("informational") if v["level"] == "warning" => {
                if let Some(text) = v["content"].as_str() {
                    out.push(DriverEvent::Event(json!({
                        "type": "notice",
                        "code": "engine_warning",
                        "message": clip(text).0,
                    })));
                }
            }
            Some("commands_changed") => out.extend(commands(&v["commands"])),
            // The connection to the other device gave up.
            Some("bridge_state")
                if v["state"] == "failed"
                    && v["failure_kind"].as_str().is_none_or(|k| k == "terminal") =>
            {
                let why = v["detail"].as_str().unwrap_or("The connection was lost.");
                out.push(DriverEvent::Remote(Err(clip(why).0.to_string())));
            }
            _ => {}
        }
        if let Some(mode) = v
            .get("permissionMode")
            .and_then(Value::as_str)
            .and_then(mode_from_claude)
        {
            out.push(DriverEvent::Mode(mode));
        }
        out
    }

    fn stream_event(&mut self, v: &Value) -> Vec<DriverEvent> {
        // A subagent's partial text is not shown as it streams; its whole
        // messages are, nested under the call that started it.
        if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return Vec::new();
        }
        let event = &v["event"];
        match event["type"].as_str() {
            Some("message_start") => {
                self.current = event["message"]["id"].as_str().map(str::to_string);
                Vec::new()
            }
            Some("content_block_delta") => {
                let Some(id) = self.current.clone() else {
                    // Without an id the whole message couldn't be matched to
                    // it, so it would show twice. It arrives whole anyway.
                    return Vec::new();
                };
                let delta = &event["delta"];
                let seen = self.streamed.entry(id.clone()).or_default();
                let (kind, text) = match delta["type"].as_str() {
                    Some("text_delta") => {
                        let t = delta["text"].as_str().unwrap_or_default();
                        seen.text.push_str(t);
                        ("agent_message_chunk", t)
                    }
                    Some("thinking_delta") => {
                        let t = delta["thinking"].as_str().unwrap_or_default();
                        seen.thinking.push_str(t);
                        ("agent_thought_chunk", t)
                    }
                    _ => return Vec::new(),
                };
                chunk(kind, text, Some(&id), None).into_iter().collect()
            }
            _ => Vec::new(),
        }
    }

    fn assistant(&mut self, v: &Value) -> Vec<DriverEvent> {
        let parent = v.get("parent_tool_use_id").and_then(Value::as_str);
        let id = v["message"]["id"].as_str().map(str::to_string);
        let mut out = Vec::new();
        for block in v["message"]["content"].as_array().into_iter().flatten() {
            match block["type"].as_str() {
                Some(kind @ ("text" | "thinking")) => {
                    let whole = block[kind].as_str().unwrap_or_default();
                    let seen = id
                        .as_ref()
                        .filter(|_| parent.is_none())
                        .and_then(|id| self.streamed.get_mut(id));
                    let rest = match seen {
                        Some(s) if kind == "text" => remainder(&mut s.text, whole),
                        Some(s) => remainder(&mut s.thinking, whole),
                        None => Some(whole.to_string()),
                    };
                    let update = if kind == "text" {
                        "agent_message_chunk"
                    } else {
                        "agent_thought_chunk"
                    };
                    out.extend(rest.and_then(|t| chunk(update, &t, id.as_deref(), parent)));
                }
                Some("tool_use") => out.extend(self.tool_use(block, parent)),
                _ => {}
            }
        }
        out
    }

    fn tool_use(&mut self, block: &Value, parent: Option<&str>) -> Option<DriverEvent> {
        let call = block["id"].as_str()?;
        let name = block["name"].as_str().unwrap_or("tool");
        if name == QUESTION_TOOL {
            self.questions.insert(call.to_string());
            return None;
        }
        let mut input = block["input"].clone();
        let mut update = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": call,
            "title": tool_title(name, &input),
            "kind": tool_kind(name),
            "status": "pending",
            "content": tool_diffs(name, &input),
        });
        let mut meta = Map::new();
        meta.insert("toolName".into(), json!(name));
        if clip_value(&mut input) {
            meta.insert("truncated".into(), json!(true));
        }
        if let Some(p) = parent {
            meta.insert("parentToolUseId".into(), json!(p));
        }
        let path = ["file_path", "notebook_path"]
            .iter()
            .find_map(|k| input[*k].as_str());
        if let Some(path) = path {
            update["locations"] = json!([{ "path": path }]);
        }
        update["rawInput"] = input;
        update["_meta"] = json!({ "ikenga": meta });
        Some(DriverEvent::Event(update))
    }

    /// Only tool results, and what a person sent from another device: any
    /// other user message echoed back (`isReplay`) is the prompt the host
    /// already logged, and any other text is Claude talking to itself
    /// ("[Request interrupted by user]").
    fn user(&mut self, v: &Value) -> Vec<DriverEvent> {
        let parent = v.get("parent_tool_use_id").and_then(Value::as_str);
        let mut out = Vec::new();
        if v["isReplay"] == true {
            let ours = v["uuid"]
                .as_str()
                .is_some_and(|id| lock(&self.remote.sent).remove(id));
            if !ours && self.remote.on.load(Ordering::SeqCst) {
                let text = from_remote(v);
                out.extend(text.map(|text| DriverEvent::FromRemote { text }));
            }
        }
        for block in v["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] != "tool_result" {
                continue;
            }
            let Some(call) = block["tool_use_id"].as_str() else {
                continue;
            };
            if self.questions.remove(call) {
                continue;
            }
            let whole = result_text(block.get("content"));
            let (text, cut) = clip(&whole);
            let failed = block["is_error"].as_bool().unwrap_or(false);
            let mut meta = Map::new();
            if cut {
                meta.insert("truncated".into(), json!(true));
                meta.insert("fullBytes".into(), json!(whole.len()));
            }
            if let Some(p) = parent {
                meta.insert("parentToolUseId".into(), json!(p));
            }
            let mut update = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": call,
                "status": if failed { "failed" } else { "completed" },
                "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
            });
            if !meta.is_empty() {
                update["_meta"] = json!({ "ikenga": meta });
            }
            out.push(DriverEvent::Event(update));
        }
        out
    }
}

pub(super) fn chunk(
    kind: &str,
    text: &str,
    message_id: Option<&str>,
    parent: Option<&str>,
) -> Option<DriverEvent> {
    if text.is_empty() {
        return None;
    }
    let mut update = json!({
        "sessionUpdate": kind,
        "content": { "type": "text", "text": text },
    });
    if let Some(id) = message_id {
        update["messageId"] = json!(id);
    }
    if let Some(p) = parent {
        update["_meta"] = json!({ "ikenga": { "parentToolUseId": p } });
    }
    Some(DriverEvent::Event(update))
}

fn mode_from_claude(flag: &str) -> Option<AcpSessionMode> {
    match flag {
        "plan" => Some(AcpSessionMode::Plan),
        "default" | "manual" => Some(AcpSessionMode::Default),
        "acceptEdits" => Some(AcpSessionMode::Auto),
        "auto" => Some(AcpSessionMode::AutoReview),
        _ => None,
    }
}

/// The mode Claude itself is in. When everything is skipped it still asks, and
/// is answered here ([`needs_a_person`]): its own way has to be chosen when it
/// starts, and it refuses that as root.
fn asks_us(mode: AcpSessionMode) -> AcpSessionMode {
    match mode {
        AcpSessionMode::BypassPermissions => AcpSessionMode::Default,
        other => other,
    }
}

/// In its own screen nobody answers for it. As root it wouldn't start.
fn in_terminal(mode: AcpSessionMode) -> AcpSessionMode {
    #[cfg(unix)]
    if unsafe { libc::geteuid() } == 0 {
        return asks_us(mode);
    }
    mode
}

/// Whether to ask even when everything is skipped: the person's own rules say
/// so, it is a plan or something else only a person can answer, or a removal
/// so wide that Claude lets nothing but a person allow it. The same as in
/// Claude's own bypass mode.
fn needs_a_person(req: &Value) -> bool {
    req["tool_name"] == "ExitPlanMode"
        || req["requires_user_interaction"] == true
        || match req["decision_reason_type"].as_str() {
            Some("rule") => true,
            // Several commands in one. Claude has rules to suggest for each,
            // unless one of the person's own is why it asks.
            Some("subcommandResults") => req.get("permission_suggestions").is_none(),
            Some("safetyCheck") => req["classifier_approvable"] != true,
            _ => false,
        }
}

fn control_request(v: &Value) -> Vec<DriverEvent> {
    let Some(id) = v.get("request_id").and_then(Value::as_str) else {
        return Vec::new();
    };
    let req = &v["request"];
    if req["subtype"] != "can_use_tool" {
        // Answered with an error by the driver, so Claude isn't left waiting.
        return vec![DriverEvent::ControlFailed {
            what: UNKNOWN_REQUEST,
            message: id.to_string(),
        }];
    }
    let request_id = id.to_string();
    let tool_call_id = req["tool_use_id"].as_str().map(str::to_string);
    let input = req.get("input").cloned().unwrap_or(json!({}));
    vec![match req["tool_name"].as_str().unwrap_or_default() {
        QUESTION_TOOL => DriverEvent::Question {
            request_id,
            questions: input.get("questions").cloned().unwrap_or(json!([])),
            tool_call_id,
        },
        tool => DriverEvent::Ask {
            request_id,
            tool: tool.to_string(),
            input,
            tool_call_id,
            only_a_person: needs_a_person(req),
        },
    }]
}

/// Internal: a control request the driver itself answers. Never leaves it.
const UNKNOWN_REQUEST: &str = "\0unknown-request";

/// Our own controls carry their purpose in the request id, so a refusal can
/// say what was refused.
const CONTROL_PREFIX: &str = "ikenga-";

fn control_response(v: &Value) -> Vec<DriverEvent> {
    let res = &v["response"];
    let asked = res["request_id"]
        .as_str()
        .and_then(|id| id.strip_prefix(CONTROL_PREFIX))
        .and_then(|id| id.split('-').next());
    let refused = (res["subtype"] == "error").then(|| {
        let why = res["error"].as_str().unwrap_or("refused");
        clip(why).0.to_string()
    });
    match (asked, &refused) {
        (Some("remote"), _) => {
            let on = refused.map_or_else(|| Ok(remote_url(&res["response"])), Err);
            return vec![DriverEvent::Remote(on)];
        }
        (Some("chrome"), Some(why)) => {
            let why = why.clone();
            return vec![DriverEvent::Browser(Browser::Unavailable { why })];
        }
        (Some("commands"), None) => {
            return commands(&res["response"]["commands"]).into_iter().collect()
        }
        (Some("chrome"), None) => return vec![DriverEvent::Browser(browser(&res["response"]))],
        (_, None) => return Vec::new(),
        _ => {}
    }
    let what = match asked {
        Some("model") => "model",
        Some("effort") => "effort",
        Some("mode") => "mode",
        Some("interrupt") => "interrupt",
        _ => return Vec::new(),
    };
    vec![DriverEvent::ControlFailed {
        what,
        message: refused.unwrap_or_default(),
    }]
}

/// Where the conversation is on claude.ai.
fn remote_url(answer: &Value) -> Option<String> {
    let there = ["session_url", "connect_url"]
        .iter()
        .find_map(|k| answer[*k].as_str())
        .map(str::to_string)
        .or_else(|| {
            let id = answer["bridge_session_id"].as_str()?;
            Some(format!("https://claude.ai/code/{id}"))
        });
    there.filter(|url| url.starts_with("https://"))
}

const MAX_COMMANDS: usize = 500;

/// Claude's list, and the two that Ikenga carries out ([`own_command`]), which
/// it leaves out. `None`: that wasn't a list.
fn commands(list: &Value) -> Option<DriverEvent> {
    let short = |v: &Value, max: usize| -> String {
        let line = v.as_str().unwrap_or_default().lines().next();
        line.unwrap_or_default().trim().chars().take(max).collect()
    };
    let is_name = |n: &str| !n.is_empty() && n.len() <= 128 && !n.contains(char::is_whitespace);
    let own = [
        (
            "remote-control",
            "Continue this conversation from claude.ai or the Claude app",
            "[name]",
            vec!["rc".to_string()],
        ),
        (
            "chrome",
            "Let Claude use your browser in this conversation",
            "[on|off]",
            Vec::new(),
        ),
    ];
    let own = own.map(|(name, description, hint, aliases)| SlashCommand {
        name: name.into(),
        description: description.into(),
        hint: hint.into(),
        aliases,
    });
    let theirs = list.as_array()?.iter().filter_map(|c| {
        let name = c["name"].as_str().filter(|n| is_name(n))?;
        // What a skill says of itself is written for Claude, and can be long.
        let menu = &c["menuDescription"];
        let description = if menu.is_string() { menu } else { &c["description"] };
        let description = short(description, 200);
        // Its own machinery, and what only says where it went.
        if name.starts_with("__") || description.starts_with("(removed)") {
            return None;
        }
        let aliases = c["aliases"].as_array().into_iter().flatten();
        Some(SlashCommand {
            name: name.to_string(),
            description,
            hint: short(&c["argumentHint"], 100),
            aliases: aliases
                .filter_map(|a| a.as_str().filter(|a| is_name(a)))
                .map(str::to_string)
                .collect(),
        })
    });
    let theirs = theirs.filter(|c| own.iter().all(|o| o.name != c.name));
    let mut all: Vec<SlashCommand> = theirs.take(MAX_COMMANDS).collect();
    all.extend(own.iter().cloned());
    Some(DriverEvent::Commands(all))
}

fn browser(found: &Value) -> Browser {
    let unavailable = |why: &str| Browser::Unavailable { why: why.into() };
    let missing = |why: &str, link: &str| Browser::Missing {
        why: why.into(),
        link: found["urls"][link]
            .as_str()
            .filter(|url| url.starts_with("https://"))
            .map(str::to_string),
    };
    if found["connected"] == true {
        Browser::Connected
    } else if found["allowed"] == false {
        unavailable("Your organization has turned Claude in Chrome off.")
    } else if found["wsl"] == true {
        unavailable("Claude can't use Chrome from WSL.")
    } else if found["subscriber"] == false {
        unavailable(
            "Claude can only use Chrome when it is signed in with a claude.ai plan. Run `claude` \
             in a terminal and type /login there.",
        )
    } else if found["installed"] == false {
        missing(
            "The Claude extension wasn't found in your browser. Install it, then restart the \
             browser.",
            "install",
        )
    } else {
        missing(
            "Your browser isn't connected yet. Open it, and check that the Claude extension there \
             is signed in to the same account.",
            "reconnect",
        )
    }
}

/// What the person wrote on the other device. `None`: nobody wrote it.
fn from_remote(v: &Value) -> Option<String> {
    let by_a_person = v["origin"]["kind"].as_str().is_none_or(|k| k == "human");
    if !by_a_person || v["isSynthetic"] == true {
        return None;
    }
    let content = &v["message"]["content"];
    let text = match content.as_str() {
        Some(text) => text.to_string(),
        None => {
            let blocks = content.as_array()?.iter();
            let texts: Vec<&str> = blocks.filter_map(|b| b["text"].as_str()).collect();
            texts.join("\n")
        }
    };
    let inside = |tag: &str| {
        let (_, rest) = text.split_once(&format!("<{tag}>"))?;
        Some(rest.split_once(&format!("</{tag}>"))?.0.trim())
    };
    if text.starts_with("<command-") {
        let command = inside("command-name")?;
        let args = inside("command-args").unwrap_or_default();
        return Some(format!("{command} {args}").trim().to_string());
    }
    // What a command printed.
    let printed = text.starts_with("<local-command-");
    (!printed && !text.trim().is_empty()).then(|| clip(&text).0.to_string())
}

/// `/remote-control` and `/chrome` are for Claude's own screen: in the way it
/// runs here it refuses them typed, and takes them from the app instead.
pub(super) fn own_command(message: &str) -> Option<OwnCommand> {
    let message = message.trim();
    let (word, rest) = match message.split_once(char::is_whitespace) {
        Some((word, rest)) => (word, rest.trim()),
        None => (message, ""),
    };
    match (word, rest) {
        ("/remote-control" | "/rc", name) => Some(OwnCommand::RemoteControl {
            name: name
                .lines()
                .next()
                .filter(|n| !n.is_empty())
                .map(|n| n.chars().take(100).collect()),
        }),
        ("/chrome", "") => Some(OwnCommand::Chrome { on: None }),
        ("/chrome", "on") => Some(OwnCommand::Chrome { on: Some(true) }),
        ("/chrome", "off") => Some(OwnCommand::Chrome { on: Some(false) }),
        _ => None,
    }
}

const OUT_OF_BUDGET: &str = "Claude stopped here because the spending limit is close. \
Send a message to go on with what is left.";

fn turn_ended(v: &Value) -> DriverEvent {
    let subtype = v["subtype"].as_str().unwrap_or_default();
    let failed = v["is_error"].as_bool().unwrap_or(false) || subtype.starts_with("error");
    // `terminal_reason: aborted_*` is an interrupt; `error_during_execution`
    // alone is also what a real failure reports.
    let aborted = v["terminal_reason"]
        .as_str()
        .is_some_and(|r| r.starts_with("aborted"));
    let end = if aborted {
        TurnEnd::Interrupted
    } else if subtype == "error_max_budget_usd" {
        TurnEnd::Failed(OUT_OF_BUDGET.to_string())
    } else if failed {
        let message = v["result"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .or_else(|| {
                let errors = v["errors"].as_array()?;
                let joined: Vec<&str> = errors.iter().filter_map(Value::as_str).collect();
                (!joined.is_empty()).then(|| joined.join("; "))
            })
            .unwrap_or_else(|| match subtype {
                "error_max_turns" => "Claude reached its turn limit.".to_string(),
                _ => "Claude reported an error.".to_string(),
            });
        TurnEnd::Failed(clip(&message).0.to_string())
    } else {
        TurnEnd::Done
    };
    DriverEvent::TurnEnded {
        end,
        total_cost_usd: v["total_cost_usd"].as_f64(),
        usage: v.get("usage").filter(|u| u.is_object()).cloned(),
    }
}

/// Only worth showing when it stops or is about to stop the person.
fn rate_limit(v: &Value) -> Vec<DriverEvent> {
    let info = &v["rate_limit_info"];
    match info["status"].as_str() {
        Some(status @ ("rejected" | "allowed_warning")) => {
            vec![DriverEvent::Event(json!({
                "type": "notice",
                "code": "rate_limit",
                "message": if status == "rejected" {
                    "Claude's usage limit has been reached."
                } else {
                    "Claude's usage limit is close."
                },
                "resets_at": info["resetsAt"],
            }))]
        }
        _ => Vec::new(),
    }
}

// ─── the process ────────────────────────────────────────────────────────────

pub(crate) struct ClaudeDriver;

/// How long a process gets to finish after its input closes.
pub(super) const CLOSE_GRACE: Duration = Duration::from_secs(3);
/// How long its process group gets between SIGTERM and SIGKILL.
pub(super) const KILL_GRACE: Duration = Duration::from_secs(2);

impl Driver for ClaudeDriver {
    fn name(&self) -> &'static str {
        "Claude"
    }

    fn capabilities(&self) -> DriverCaps {
        DriverCaps {
            approvals: true,
            always_allow: false,
            questions: true,
            streaming: true,
            set_model: true,
            efforts: schema::CLAUDE_EFFORTS,
            modes: &["plan", "default", "auto", "autoReview", "bypassPermissions"],
            images: true,
            history: false,
            open_in_terminal: true,
        }
    }

    fn usual_effort(&self, env: &ChiEnv) -> Option<String> {
        claude_start::effort(env)
    }

    fn own_command(&self, message: &str) -> Option<OwnCommand> {
        own_command(message)
    }

    fn chrome_by_default(&self, env: &ChiEnv) -> bool {
        claude_start::chrome(env)
    }

    fn has_budget(&self) -> bool {
        true
    }

    /// It is slow to start, and gives its tool servers up to two seconds
    /// before its first answer.
    fn starts_ahead(&self) -> bool {
        true
    }

    fn provider(&self, _model: Option<&str>) -> String {
        "anthropic".into()
    }

    fn billing<'a>(&'a self, env: &'a ChiEnv, cwd: &'a str) -> BoxFuture<'a, Billing> {
        Box::pin(chi_exec::claude_billing(env, cwd))
    }

    fn start<'a>(
        &'a self,
        env: &'a ChiEnv,
        spec: StartSpec,
        out: EventSink,
    ) -> BoxFuture<'a, Result<Box<dyn LiveEngine>, String>> {
        Box::pin(async move {
            chi_exec::guard_identity()?;
            let launch =
                chi_exec::resolve_engine("claude", &env.reporting_resolver(), &spec.cwd).await?;
            let mut args: Vec<String> = [
                "--permission-prompt-tool",
                "stdio",
                "--permission-mode",
                asks_us(spec.mode).as_claude_flag(),
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--replay-user-messages",
            ]
            .map(str::to_string)
            .to_vec();
            let in_wsl = matches!(launch, chi_exec::EngineLaunch::Wsl { .. });
            if let Some(rule) = spec
                .attachments_dir
                .as_deref()
                .and_then(|dir| read_rule(&engine_path(dir, in_wsl)))
            {
                args.extend(["--allowed-tools".to_string(), rule]);
            }
            if let Some(id) = &spec.resume {
                args.extend(["--resume".to_string(), id.clone()]);
            }
            if let Some(m) = chi_exec::chi_claude_model(spec.model.as_deref()) {
                args.extend(["--model".to_string(), m]);
            }
            if let Some(usd) = spec.max_budget_usd {
                args.extend(["--max-budget-usd".to_string(), format!("{usd:.4}")]);
            }
            if spec.chrome {
                args.push("--chrome".to_string());
            }
            let note = spec.github.as_ref().map(|_| service_access::NOTE);
            args.extend(append_system_prompt_args(note));
            if let Some(effort) = spec.effort {
                args.extend(["--effort".to_string(), effort]);
            }
            let mut cmd = chi_exec::engine_command(&launch, &args, &spec.cwd, true);
            if let Some(gateway) = &spec.gateway {
                gateway.set(&mut cmd);
            }
            if let Some(github) = &spec.github {
                github.set(&mut cmd);
            }
            // Its own process group, so stopping it reaches the commands it
            // started; killed with this process if that is ever dropped.
            let opts = PipedOpts {
                kill_on_drop: true,
                new_process_group: true,
                ..ENGINE_PIPED_OPTS
            };
            let engine = chi_exec::spawn_engine_child_with(cmd, opts)?;
            let skip = spec.mode == AcpSessionMode::BypassPermissions;
            Ok(Box::new(ClaudeProcess::run(engine, in_wsl, skip, out)) as Box<dyn LiveEngine>)
        })
    }

    fn end_leftover(&self, pid: u32) -> BoxFuture<'_, ()> {
        // Linux sees the whole command line, others only the program's path.
        let mark = if cfg!(target_os = "linux") {
            "--replay-user-messages"
        } else {
            "claude"
        };
        Box::pin(async move {
            if probe_pid(pid, mark) != PidProbe::Ours || !chi_runner::pid_owned_by_us(pid) {
                return;
            }
            tracing::info!("claude session: ending pid {pid}, left by a server that stopped");
            if let Err(e) = chi_runner::kill_process_group(pid, KILL_GRACE).await {
                tracing::warn!("claude session: could not stop pid {pid}: {e}");
            }
        })
    }

    fn reports_to_ikenga(&self) -> bool {
        true
    }

    fn terminal_command<'a>(
        &'a self,
        env: &'a ChiEnv,
        start: TerminalStart<'a>,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let launch =
                chi_exec::resolve_engine("claude", &env.reporting_resolver(), start.cwd).await?;
            let in_wsl = matches!(launch, chi_exec::EngineLaunch::Wsl { .. });
            // The mode the person chose here is the one it starts in. Its
            // own default may be a looser one.
            let mode = in_terminal(start.mode).as_claude_flag();
            let mut args = ["--resume", start.resume, "--permission-mode", mode]
                .map(str::to_string)
                .to_vec();
            if let Some(m) = chi_exec::chi_claude_model(start.model) {
                args.extend(["--model".to_string(), m]);
            }
            if let Some(effort) = start.effort {
                args.extend(["--effort".to_string(), effort.to_string()]);
            }
            if start.chrome {
                args.push("--chrome".to_string());
            }
            if let Some(path) = start.settings {
                args.extend(["--settings".to_string(), engine_path(path, in_wsl)]);
            }
            Ok(chi_exec::terminal_argv(&launch, &args, start.cwd))
        })
    }

    fn holders(&self, procs: &Procs, env: &ChiEnv, external_id: &str) -> HashSet<u32> {
        let mut all = procs.resuming("claude", external_id);
        if let Some(home) = &env.default_cwd {
            let listed = claude_registry(home, external_id);
            // It lists one that was killed until somebody tidies up.
            all.extend(listed.into_iter().filter(|p| procs.is(*p, "claude")));
        }
        all
    }

    fn find<'a>(
        &'a self,
        env: &'a ChiEnv,
        external_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<Found>, String>> {
        Box::pin(async move {
            claude_sessions::check_session_id(external_id)?;
            let Some(home) = env.default_cwd.clone() else {
                return Ok(None);
            };
            let id = external_id.to_string();
            let found = tokio::task::spawn_blocking(move || {
                let root = claude_sessions::projects_root_in(&home);
                let path = claude_sessions::locate_jsonl_in_roots(&[root], &id)?;
                let summary = claude_sessions::jsonl_reader::summarize(&path).ok()??;
                Some(Found {
                    cwd: summary.project_dir,
                    title: summary.title,
                })
            });
            found.await.map_err(|e| format!("read the transcript: {e}"))
        })
    }
}

/// `path` as the engine opens it.
pub(super) fn engine_path(path: &Path, in_wsl: bool) -> String {
    let path = path.to_string_lossy();
    if in_wsl {
        files::windows_to_wsl(&path)
    } else {
        path.into_owned()
    }
}

/// The permission rule that lets Claude read everything in `dir`, and only
/// read. `None` when the path holds what a rule takes for a pattern: Claude
/// then asks, which is better than a rule that also matches somewhere else.
fn read_rule(dir: &str) -> Option<String> {
    // Claude writes `C:\\x` as `/c/x` in rules; one more slash marks an
    // absolute path.
    let slashes = dir.replace('\\', "/");
    let posix = match slashes.split_once(":/") {
        Some((drive, tail)) if drive.len() == 1 => {
            format!("/{}/{tail}", drive.to_ascii_lowercase())
        }
        _ => slashes,
    };
    let plain = posix.starts_with('/') && !posix.contains(['*', '?', '[', ']', '(', ')', '!']);
    plain.then(|| format!("Read(/{posix}/**)"))
}

/// A person's message on Claude's input. Every attachment is named by its
/// path, so Claude can also copy or convert it; a picture is shown as well.
async fn user_message(text: &str, attachments: &[Attachment], in_wsl: bool) -> Value {
    if attachments.is_empty() {
        return json!(text);
    }
    let mut content = Vec::new();
    let mut list = String::from("Attached files:");
    for a in attachments {
        let picture = if files::is_picture(&a.mime) && a.size <= MAX_PICTURE_BYTES {
            tokio::fs::read(&a.path).await.ok()
        } else {
            None
        };
        let shown = if picture.is_some() {
            ", shown above"
        } else {
            ""
        };
        list.push_str(&format!(
            "\n- {} ({}{shown})",
            engine_path(&a.path, in_wsl),
            a.mime
        ));
        if let Some(bytes) = picture {
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            content.push(json!({
                "type": "image",
                "source": { "type": "base64", "media_type": a.mime, "data": data },
            }));
        }
    }
    let text = [text.trim(), &list].map(str::to_string);
    let text = text.iter().filter(|t| !t.is_empty());
    let text: Vec<&str> = text.map(String::as_str).collect();
    content.push(json!({ "type": "text", "text": text.join("\n\n") }));
    json!(content)
}

struct ClaudeProcess {
    /// Lines for its input. `None` once closed. Unbounded, but only the host
    /// writes here, a line per person's action.
    input: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// Inputs of open requests: the reply has to repeat them.
    pending: Arc<Mutex<HashMap<String, Value>>>,
    pid: Option<u32>,
    in_wsl: bool,
    /// Everything is allowed that doesn't need a person.
    skip: Arc<AtomicBool>,
    remote: Arc<Remote>,
    exited: watch::Receiver<bool>,
}

/// How often to look again for a browser that is still connecting, and how
/// long between.
const BROWSER_LOOKS: u32 = 5;
const BROWSER_LOOK_AGAIN: Duration = Duration::from_secs(1);

impl ClaudeProcess {
    fn run(engine: chi_exec::EngineChild, in_wsl: bool, skip: bool, out: EventSink) -> Self {
        let (mut child, mut stdin, stdout, stderr) = engine;
        let pid = child.id();
        let (input, mut lines) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = lines.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    // The reader reports the exit.
                    break;
                }
            }
        });
        // What can be typed after `/`. It answers before anything is asked.
        let _ = input.send(line_of(&control(
            "commands",
            json!({ "subtype": "initialize" }),
        )));
        let pending: Arc<Mutex<HashMap<String, Value>>> = Default::default();
        let (exited_tx, exited) = watch::channel(false);
        let requests = pending.clone();
        let reply = input.downgrade();
        let skip = Arc::new(AtomicBool::new(skip));
        let skipping = skip.clone();
        let remote: Arc<Remote> = Default::default();
        let translating = remote.clone();
        tokio::spawn(async move {
            let stderr_tail = chi_exec::log_stderr("claude", stderr);
            let mut translator = Translator {
                remote: translating,
                ..Translator::default()
            };
            let mut looks = 0;
            let mut lines = BufReader::new(stdout).lines();
            let mut gone = false;
            loop {
                let next = tokio::select! {
                    next = lines.next_line() => next,
                    // A command it started can hold the pipe open after
                    // Claude itself is gone: read what is left, then stop.
                    _ = child.wait(), if !gone => {
                        gone = true;
                        continue;
                    }
                    _ = tokio::time::sleep(Duration::from_millis(500)), if gone => break,
                };
                let Ok(Some(line)) = next else { break };
                let skip = skipping.load(Ordering::SeqCst);
                for event in translator.line(&line) {
                    match &event {
                        // It is in a mode of its own, which says nothing.
                        DriverEvent::Mode(_) if skip => continue,
                        DriverEvent::Ask {
                            request_id,
                            input,
                            only_a_person: false,
                            ..
                        } if skip => {
                            if let Some(tx) = reply.upgrade() {
                                let allow = json!({ "behavior": "allow", "updatedInput": input });
                                let _ = tx.send(line_of(&answer_to(request_id, allow)));
                            }
                            continue;
                        }
                        DriverEvent::ControlFailed { what, message }
                            if *what == UNKNOWN_REQUEST =>
                        {
                            if let Some(tx) = reply.upgrade() {
                                let _ = tx.send(line_of(&json!({
                                    "type": "control_response",
                                    "response": {
                                        "subtype": "error",
                                        "request_id": message,
                                        "error": "Ikenga doesn't support this request.",
                                    },
                                })));
                            }
                            continue;
                        }
                        // It connects while it starts, which takes a moment.
                        DriverEvent::Browser(Browser::Missing { .. }) if looks < BROWSER_LOOKS => {
                            looks += 1;
                            let reply = reply.clone();
                            tokio::spawn(async move {
                                tokio::time::sleep(BROWSER_LOOK_AGAIN).await;
                                if let Some(tx) = reply.upgrade() {
                                    let _ = tx.send(line_of(&look_for_browser()));
                                }
                            });
                            continue;
                        }
                        DriverEvent::Browser(_) => looks = 0,
                        DriverEvent::Ask {
                            request_id, input, ..
                        } => {
                            lock(&requests).insert(request_id.clone(), input.clone());
                        }
                        DriverEvent::Question {
                            request_id,
                            questions,
                            ..
                        } => {
                            lock(&requests)
                                .insert(request_id.clone(), json!({ "questions": questions }));
                        }
                        DriverEvent::Withdrawn { request_id } => {
                            lock(&requests).remove(request_id);
                        }
                        _ => {}
                    }
                    if !out.send(event).await {
                        // The session is gone: so is any reason to run.
                        let _ = child.start_kill();
                    }
                }
            }
            // Its output closed. A process that closed only its output is
            // no use to anyone.
            if tokio::time::timeout(CLOSE_GRACE, child.wait())
                .await
                .is_err()
            {
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
            let cause = stderr_tail.cause().await;
            let _ = exited_tx.send(true);
            out.send(DriverEvent::Exited { cause }).await;
        });
        Self {
            input: Mutex::new(Some(input)),
            pending,
            pid,
            in_wsl,
            skip,
            remote,
            exited,
        }
    }

    fn write(&self, v: &Value) -> Result<(), String> {
        lock(&self.input)
            .as_ref()
            .and_then(|tx| tx.send(line_of(v)).ok())
            .ok_or_else(|| "Claude is no longer running".to_string())
    }

    fn control(&self, name: &str, request: Value) -> Result<(), String> {
        self.write(&control(name, request))
    }

    fn respond(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.write(&answer_to(request_id, response))
    }

    fn take_pending(&self, request_id: &str) -> Result<Value, String> {
        lock(&self.pending)
            .remove(request_id)
            .ok_or_else(|| "Claude is no longer waiting for this answer".to_string())
    }
}

pub(super) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn control(name: &str, request: Value) -> Value {
    json!({
        "type": "control_request",
        "request_id": format!("{CONTROL_PREFIX}{name}-{}", uuid::Uuid::new_v4()),
        "request": request,
    })
}

fn look_for_browser() -> Value {
    control("chrome", json!({ "subtype": "get_chrome_dialog" }))
}

fn answer_to(request_id: &str, response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": response },
    })
}

fn line_of(v: &Value) -> String {
    format!("{v}\n")
}

impl LiveEngine for ClaudeProcess {
    fn pid(&self) -> Option<u32> {
        self.pid
    }

    fn path(&self, path: &Path) -> String {
        engine_path(path, self.in_wsl)
    }

    fn prompt<'a>(
        &'a self,
        text: &'a str,
        attachments: &'a [Attachment],
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let content = user_message(text, attachments, self.in_wsl).await;
            let id = uuid::Uuid::new_v4().to_string();
            lock(&self.remote.sent).insert(id.clone());
            self.write(&json!({
                "type": "user",
                "uuid": id,
                "message": { "role": "user", "content": content },
            }))
        })
    }

    fn interrupt(&self) -> Result<(), String> {
        self.control("interrupt", json!({ "subtype": "interrupt" }))
    }

    fn answer_ask(&self, request_id: &str, allow: bool, reason: &str) -> Result<(), String> {
        let input = self.take_pending(request_id)?;
        self.respond(
            request_id,
            if allow {
                json!({ "behavior": "allow", "updatedInput": input })
            } else {
                json!({ "behavior": "deny", "message": reason })
            },
        )
    }

    fn answer_question(
        &self,
        request_id: &str,
        answers: &Map<String, Value>,
    ) -> Result<(), String> {
        let mut input = self.take_pending(request_id)?;
        input["answers"] = Value::Object(answers.clone());
        self.respond(
            request_id,
            json!({ "behavior": "allow", "updatedInput": input }),
        )
    }

    fn set_model(&self, model: &str) -> Result<(), String> {
        self.control("model", json!({ "subtype": "set_model", "model": model }))
    }

    /// Counts from its next request, also within a turn. `null` takes back
    /// `--effort` as well.
    fn set_effort(&self, effort: Option<&str>) -> Result<(), String> {
        self.control(
            "effort",
            json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": effort } }),
        )
    }

    fn set_remote(&self, on: bool, name: Option<&str>) -> Result<(), String> {
        self.remote.on.store(on, Ordering::SeqCst);
        let mut request = json!({ "subtype": "remote_control", "enabled": on });
        if let Some(name) = name.filter(|_| on) {
            request["name"] = json!(name);
        }
        // What becomes of turning it off is nobody's concern.
        self.control(if on { "remote" } else { "remoteoff" }, request)
    }

    fn look_for_browser(&self) -> Result<(), String> {
        self.write(&look_for_browser())
    }

    fn set_mode(&self, mode: AcpSessionMode) -> Result<(), String> {
        let skip = mode == AcpSessionMode::BypassPermissions;
        self.skip.store(skip, Ordering::SeqCst);
        self.control(
            "mode",
            json!({ "subtype": "set_permission_mode", "mode": asks_us(mode).as_claude_flag() }),
        )
    }

    fn stop(&self, now: bool) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            // Closing its input is how `claude --print` is told to finish.
            lock(&self.input).take();
            let mut exited = self.exited.clone();
            if !now {
                let done = tokio::time::timeout(CLOSE_GRACE, exited.wait_for(|e| *e)).await;
                if done.is_ok() {
                    return;
                }
            }
            if *self.exited.borrow() {
                return;
            }
            if let Some(pid) = self.pid {
                if let Err(e) = chi_runner::kill_process_group(pid, KILL_GRACE).await {
                    tracing::warn!("claude session: could not stop pid {pid}: {e}");
                }
            }
            let _ = tokio::time::timeout(KILL_GRACE, exited.wait_for(|e| *e)).await;
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORDING: &str = include_str!("../testdata/engine-wire/claude.ndjson");

    /// Everything Claude said in the recorded run.
    fn recorded() -> Vec<Value> {
        RECORDING
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .filter(|l| l["dir"] == "out")
            .map(|l| l["msg"].clone())
            .collect()
    }

    fn updates(events: &[DriverEvent]) -> Vec<&Value> {
        events
            .iter()
            .filter_map(|e| match e {
                DriverEvent::Event(v) => Some(v),
                _ => None,
            })
            .collect()
    }

    /// Text per message id, as a view would draw it.
    fn drawn(events: &[DriverEvent], kind: &str) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        for u in updates(events) {
            if u["sessionUpdate"] != kind {
                continue;
            }
            let id = u["messageId"].as_str().unwrap_or("").to_string();
            let text = u["content"]["text"].as_str().unwrap();
            match out.iter_mut().find(|(i, _)| *i == id) {
                Some((_, t)) => t.push_str(text),
                None => out.push((id, text.to_string())),
            }
        }
        out
    }

    #[test]
    fn recorded_partial_messages_never_produce_doubled_text() {
        let recorded = recorded();
        // What each message finally said, from the whole messages alone.
        let mut whole: Vec<(String, String)> = Vec::new();
        for m in &recorded {
            if m["type"] != "assistant" {
                continue;
            }
            let id = m["message"]["id"].as_str().unwrap().to_string();
            for b in m["message"]["content"].as_array().unwrap() {
                if b["type"] == "text" {
                    whole.push((id.clone(), b["text"].as_str().unwrap().to_string()));
                }
            }
        }
        assert!(whole.len() >= 5, "the recording has replies in it");

        let mut t = Translator::default();
        let events: Vec<DriverEvent> = recorded.iter().flat_map(|m| t.message(m)).collect();
        let drawn = drawn(&events, "agent_message_chunk");
        for (id, text) in &whole {
            let shown = drawn.iter().find(|(i, _)| i == id).map(|(_, t)| t);
            assert_eq!(shown, Some(text), "message {id}");
        }
        // And it really streamed: more pieces than messages.
        let pieces = updates(&events)
            .iter()
            .filter(|u| u["sessionUpdate"] == "agent_message_chunk")
            .count();
        assert!(pieces > whole.len(), "{pieces} pieces");
    }

    #[test]
    fn the_recorded_run_translates_end_to_end() {
        let mut t = Translator::default();
        let events: Vec<DriverEvent> = recorded().iter().flat_map(|m| t.message(m)).collect();

        let asks: Vec<&str> = events
            .iter()
            .filter_map(|e| match e {
                DriverEvent::Ask { tool, input, .. } => {
                    assert_eq!(tool, "Bash");
                    input["command"].as_str()
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            asks,
            ["touch allowed.txt", "touch denied.txt", "touch late.txt"]
        );
        let questions = events
            .iter()
            .filter(|e| matches!(e, DriverEvent::Question { .. }))
            .count();
        assert_eq!(questions, 1);

        let ends: Vec<TurnEnd> = events
            .iter()
            .filter_map(|e| match e {
                DriverEvent::TurnEnded { end, .. } => Some(end.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(ends.len(), 8);
        assert_eq!(
            ends.iter().filter(|e| **e == TurnEnd::Interrupted).count(),
            1,
            "the interrupt reads as stopped, not failed: {ends:?}"
        );
        assert_eq!(ends.iter().filter(|e| **e == TurnEnd::Done).count(), 7);

        let updates = updates(&events);
        // The question is not also a tool call, and nothing was unknown.
        assert!(updates.iter().all(|u| u["type"] != "unsupported"));
        let calls: Vec<&str> = updates
            .iter()
            .filter(|u| u["sessionUpdate"] == "tool_call")
            .map(|u| u["title"].as_str().unwrap())
            .collect();
        assert_eq!(
            calls,
            [
                "Bash: touch allowed.txt",
                "Bash: touch denied.txt",
                "Bash: touch late.txt"
            ]
        );
        let results: Vec<&str> = updates
            .iter()
            .filter(|u| u["sessionUpdate"] == "tool_call_update")
            .map(|u| u["status"].as_str().unwrap())
            .collect();
        assert_eq!(results, ["completed", "failed", "completed"]);
    }

    fn assistant(id: &str, content: Value) -> Value {
        json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":id,"content":content}})
    }

    fn delta(kind: &str, field: &str, text: &str) -> Value {
        json!({"type":"stream_event","parent_tool_use_id":null,"event":{
            "type":"content_block_delta","index":0,"delta":{"type":kind, field:text}}})
    }

    fn start(id: &str) -> Value {
        json!({"type":"stream_event","parent_tool_use_id":null,
               "event":{"type":"message_start","message":{"id":id}}})
    }

    #[test]
    fn a_reply_that_was_only_partly_streamed_is_completed_once() {
        let mut t = Translator::default();
        let mut events = Vec::new();
        for m in [
            start("m1"),
            delta("thinking_delta", "thinking", "Hm"),
            delta("text_delta", "text", "Hel"),
            assistant("m1", json!([{"type":"thinking","thinking":"Hmm."}])),
            assistant("m1", json!([{"type":"text","text":"Hello"}])),
            // A second block of the same message, never streamed.
            assistant("m1", json!([{"type":"text","text":" there"}])),
            // A message with no pieces at all.
            assistant("m2", json!([{"type":"text","text":"Bye"}])),
        ] {
            events.extend(t.message(&m));
        }
        assert_eq!(
            drawn(&events, "agent_message_chunk"),
            [
                ("m1".to_string(), "Hello there".to_string()),
                ("m2".to_string(), "Bye".to_string())
            ]
        );
        assert_eq!(
            drawn(&events, "agent_thought_chunk"),
            [("m1".to_string(), "Hmm.".to_string())]
        );
    }

    /// Each as Claude 2.1.357 says it.
    #[test]
    fn some_things_are_asked_even_when_everything_is_skipped() {
        let of = |tool: &str, more: Value| {
            let mut req = json!({ "subtype": "can_use_tool", "tool_name": tool, "input": {} });
            let more = more.as_object().unwrap().clone();
            req.as_object_mut().unwrap().extend(more);
            needs_a_person(&req)
        };
        let suggested = json!([{ "type": "addRules" }]);
        for (tool, more) in [
            ("ExitPlanMode", json!({})),
            ("mcp__a__form", json!({ "requires_user_interaction": true })),
            ("Bash", json!({ "decision_reason_type": "rule" })),
            (
                "Bash",
                json!({ "decision_reason_type": "subcommandResults" }),
            ),
            (
                "Bash",
                json!({ "decision_reason_type": "safetyCheck", "classifier_approvable": false }),
            ),
        ] {
            assert!(of(tool, more.clone()), "{tool} {more}");
        }
        for (tool, more) in [
            ("Bash", json!({ "permission_suggestions": suggested })),
            (
                "Bash",
                json!({
                    "decision_reason_type": "subcommandResults",
                    "permission_suggestions": suggested,
                }),
            ),
            (
                "Write",
                json!({ "decision_reason_type": "safetyCheck", "classifier_approvable": true }),
            ),
            ("Bash", json!({ "decision_reason_type": "other" })),
        ] {
            assert!(!of(tool, more.clone()), "{tool} {more}");
        }
    }

    #[test]
    fn subagent_messages_are_nested_and_not_streamed() {
        let mut t = Translator::default();
        let mut m = assistant("s1", json!([{"type":"text","text":"found it"}]));
        m["parent_tool_use_id"] = json!("toolu_9");
        let mut d = delta("text_delta", "text", "found");
        d["parent_tool_use_id"] = json!("toolu_9");
        assert!(t.message(&d).is_empty());
        let events = t.message(&m);
        let u = updates(&events)[0];
        assert_eq!(u["_meta"]["ikenga"]["parentToolUseId"], "toolu_9");
        assert_eq!(u["content"]["text"], "found it");
    }

    #[test]
    fn edits_carry_a_diff_and_huge_output_is_cut_and_says_so() {
        let mut t = Translator::default();
        let edit = t.message(&assistant(
            "m",
            json!([{"type":"tool_use","id":"c1","name":"Edit","input":{
                "file_path":"/p/a.ts","old_string":"a","new_string":"b"}}]),
        ));
        assert_eq!(
            updates(&edit)[0]["content"][0],
            json!({"type":"diff","path":"/p/a.ts","oldText":"a","newText":"b"})
        );
        let long = "é".repeat(MAX_FIELD_BYTES);
        let out = t.message(
            &json!({"type":"user","parent_tool_use_id":null,"message":{"content":[
            {"type":"tool_result","tool_use_id":"c1","content":long}]}}),
        );
        let u = updates(&out)[0];
        assert!(u["content"][0]["content"]["text"].as_str().unwrap().len() <= MAX_FIELD_BYTES);
        assert_eq!(u["_meta"]["ikenga"]["truncated"], true);
        assert_eq!(u["_meta"]["ikenga"]["fullBytes"], long.len());
    }

    #[test]
    fn unknown_messages_are_shown_as_unsupported() {
        let mut t = Translator::default();
        assert_eq!(
            t.message(&json!({"type":"brand_new"})),
            [DriverEvent::Event(
                json!({"type":"unsupported","engine_type":"brand_new"})
            )]
        );
        assert!(t.line("warning: not json").is_empty());
    }

    #[test]
    fn a_failed_turn_says_why() {
        let DriverEvent::TurnEnded { end, .. } = turn_ended(&json!({
            "type":"result","subtype":"success","is_error":true,
            "result":"API Error: 401 please run /login"
        })) else {
            panic!()
        };
        assert_eq!(
            end,
            TurnEnd::Failed("API Error: 401 please run /login".into())
        );
    }
}
