//! OpenCode's events → driver events. No I/O. Written against the recording
//! in `testdata/engine-wire/opencode-http.ndjson` (`bun run engine:probe`),
//! which the tests replay.
//!
//! Its tools are given the names and fields Claude's have, so everything
//! after the driver (labels, diffs, what counts as sensitive) knows them.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::super::claude::{chunk, clip, clip_value, tool_diffs, tool_kind, tool_title};
use super::super::driver::{DriverEvent, TurnEnd};

/// OpenCode asking whether a tool call may go on. `policy` decides who
/// answers.
#[derive(Debug, Clone, PartialEq)]
pub struct Permission {
    pub id: String,
    /// `edit`, `bash`, `external_directory`, an MCP tool's name, …
    pub kind: String,
    pub patterns: Vec<String>,
    pub tool: String,
    /// What the call was given: what the person is shown.
    pub input: Value,
    pub call: Option<String>,
    /// Whose rules apply, when known.
    pub agent: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Event(DriverEvent),
    Permission(Permission),
}

#[derive(Default)]
struct Call {
    tool: String,
    input: Value,
    shown: bool,
    done: bool,
    /// The subagent session it started.
    child: Option<String>,
}

struct Text {
    kind: &'static str,
    sent: usize,
}

#[derive(Default)]
pub struct Translator {
    session: String,
    /// Subagents' sessions → the call each works for.
    children: HashMap<String, Option<String>>,
    agents: HashMap<String, String>,
    /// Messages the model wrote: others' parts aren't shown.
    replies: HashMap<String, Value>,
    texts: HashMap<String, Text>,
    calls: HashMap<String, Call>,
    /// The engine's call id is only unique in its message.
    call_ids: HashMap<(String, String), String>,
    /// Permissions that came before the call they are about was complete.
    held: Vec<(String, Permission)>,
    /// By message; what came before this process is under no name. The
    /// session's own total is only updated after the turn.
    costs: HashMap<String, f64>,
    /// A prompt was sent and hasn't begun.
    waiting: bool,
    running: bool,
    failed: Option<TurnEnd>,
    retrying: Option<String>,
}

fn text_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str().filter(|s| !s.is_empty())
}

impl Translator {
    pub fn new(session: &str) -> Self {
        Self {
            session: session.to_string(),
            ..Self::default()
        }
    }

    /// What a session already cost, so the total goes on from there.
    pub fn cost_so_far(&mut self, info: &Value) {
        *self.costs.entry(String::new()).or_default() += info["cost"].as_f64().unwrap_or(0.0);
    }

    pub fn prompted(&mut self) {
        self.waiting = true;
    }

    /// The prompt was refused before it became a turn.
    pub fn prompt_failed(&mut self, message: &str) -> Vec<Out> {
        self.failed = Some(TurnEnd::Failed(message.to_string()));
        self.end()
    }

    pub fn event(&mut self, v: &Value) -> Vec<Out> {
        let p = &v["properties"];
        let main = p["sessionID"] == self.session.as_str();
        let ours = main || p["sessionID"].as_str().is_some_and(|s| self.is_child(s));
        match v["type"].as_str().unwrap_or_default() {
            "session.created" => {
                self.created(&p["info"]);
                Vec::new()
            }
            "message.updated" => {
                let info = &p["info"];
                let session = info["sessionID"].as_str().unwrap_or_default();
                if session == self.session || self.is_child(session) {
                    self.message(info, session == self.session);
                }
                Vec::new()
            }
            "message.part.updated" => {
                let part = &p["part"];
                let session = part["sessionID"].as_str().unwrap_or_default().to_string();
                if session == self.session || self.is_child(&session) {
                    self.part(part, &session)
                } else {
                    Vec::new()
                }
            }
            "message.part.delta" => self.delta(p),
            "session.status" if main => self.status(&p["status"]),
            "session.idle" if main && self.running => self.end(),
            "session.error" if main || p.get("sessionID").is_none() => {
                self.error(&p["error"]);
                if self.waiting && !self.running {
                    return self.end();
                }
                Vec::new()
            }
            "session.compacted" if main => vec![notice(
                "compacted",
                "OpenCode summarised the earlier conversation to make room.",
            )],
            "permission.asked" if ours => self.permission(p),
            "question.asked" if ours => question(p).into_iter().collect(),
            "permission.replied" | "question.replied" | "question.rejected" => {
                let id = text_of(p, "requestID").or_else(|| text_of(p, "permissionID"));
                self.held.retain(|(_, h)| Some(h.id.as_str()) != id);
                id.map(|id| {
                    Out::Event(DriverEvent::Withdrawn {
                        request_id: id.to_string(),
                    })
                })
                .into_iter()
                .collect()
            }
            // Comes every few seconds: a call that never completed must not
            // keep its question from the person.
            "server.heartbeat" => std::mem::take(&mut self.held)
                .into_iter()
                .map(|(_, p)| Out::Permission(p))
                .collect(),
            _ => Vec::new(),
        }
    }

    fn is_child(&self, session: &str) -> bool {
        self.children.contains_key(session)
    }

    fn created(&mut self, info: &Value) {
        let (Some(id), Some(parent)) = (text_of(info, "id"), text_of(info, "parentID")) else {
            return;
        };
        if parent != self.session && !self.is_child(parent) {
            return;
        }
        // The call names its session a moment later; until then it is the
        // one still without.
        let mut free = self
            .calls
            .iter()
            .filter(|(_, c)| c.tool == "Task" && c.shown && !c.done && c.child.is_none())
            .map(|(id, _)| id.clone());
        let call = free.next().filter(|_| free.next().is_none());
        self.children.insert(id.to_string(), call);
        if let Some(agent) = text_of(info, "agent") {
            self.agents.insert(id.to_string(), agent.to_string());
        }
    }

    fn message(&mut self, info: &Value, main: bool) {
        if info["role"] != "assistant" {
            return;
        }
        let (Some(id), Some(session)) = (text_of(info, "id"), text_of(info, "sessionID")) else {
            return;
        };
        if let Some(agent) = text_of(info, "agent").or_else(|| text_of(info, "mode")) {
            self.agents.insert(session.to_string(), agent.to_string());
        }
        self.replies.insert(id.to_string(), info["tokens"].clone());
        if let Some(cost) = info["cost"].as_f64() {
            self.costs.insert(id.to_string(), cost);
        }
        if main && info["error"].is_object() {
            self.error(&info["error"]);
        }
    }

    fn part(&mut self, part: &Value, session: &str) -> Vec<Out> {
        let (Some(id), Some(message)) = (text_of(part, "id"), text_of(part, "messageID")) else {
            return Vec::new();
        };
        if !self.replies.contains_key(message) || part["synthetic"] == true {
            return Vec::new();
        }
        let kind = match part["type"].as_str() {
            Some("text") => "agent_message_chunk",
            Some("reasoning") => "agent_thought_chunk",
            Some("tool") => return self.tool(part, id, message, session),
            _ => return Vec::new(),
        };
        let whole = part["text"].as_str().unwrap_or_default();
        let done = !part["time"]["end"].is_null();
        let child = session != self.session;
        let text = self
            .texts
            .entry(id.to_string())
            .or_insert(Text { kind, sent: 0 });
        // A subagent's text is shown once it is whole, under its call.
        if child && !done {
            return Vec::new();
        }
        // The final text has its end trimmed, so it can also be shorter.
        let rest = whole.get(text.sent..).unwrap_or_default().to_string();
        text.sent = text.sent.max(whole.len());
        let parent = self.children.get(session).cloned().flatten();
        chunk(kind, &rest, Some(id), parent.as_deref())
            .map(Out::Event)
            .into_iter()
            .collect()
    }

    fn delta(&mut self, p: &Value) -> Vec<Out> {
        let (Some(id), Some(piece)) = (text_of(p, "partID"), text_of(p, "delta")) else {
            return Vec::new();
        };
        if p["field"] != "text" || p["sessionID"] != self.session.as_str() {
            return Vec::new();
        }
        let Some(text) = self.texts.get_mut(id) else {
            return Vec::new();
        };
        text.sent += piece.len();
        chunk(text.kind, piece, Some(id), None)
            .map(Out::Event)
            .into_iter()
            .collect()
    }

    fn tool(&mut self, part: &Value, id: &str, message: &str, session: &str) -> Vec<Out> {
        let state = &part["state"];
        let status = state["status"].as_str().unwrap_or_default();
        let engine_tool = part["tool"].as_str().unwrap_or("tool");
        // Shown as a question.
        if engine_tool == "question" {
            return Vec::new();
        }
        if let Some(call) = text_of(part, "callID") {
            let key = (message.to_string(), call.to_string());
            self.call_ids.insert(key, id.to_string());
        }
        let parent = self.children.get(session).cloned().flatten();
        let call = self.calls.entry(id.to_string()).or_default();
        let mut out = Vec::new();
        if !call.shown && status != "pending" {
            // A tool the model made up arrives as `invalid`.
            let (name, input) = match engine_tool {
                "invalid" => (state["input"]["tool"].as_str().unwrap_or("tool"), json!({})),
                name => (name, state["input"].clone()),
            };
            (call.tool, call.input) = known(name, input);
            call.shown = true;
            out.push(Out::Event(tool_call(id, call, parent.as_deref())));
            let (ready, held) = std::mem::take(&mut self.held)
                .into_iter()
                .partition(|(call, _)| call == id);
            self.held = held;
            for (_, mut p) in ready {
                p.tool.clone_from(&call.tool);
                p.input.clone_from(&call.input);
                out.push(Out::Permission(p));
            }
        }
        if let Some(child) = text_of(&state["metadata"], "sessionId") {
            call.child = Some(child.to_string());
            self.children
                .insert(child.to_string(), Some(id.to_string()));
        }
        if matches!(status, "completed" | "error") && !call.done {
            call.done = true;
            let failed = status == "error"
                || engine_tool == "invalid"
                || state["metadata"]["exit"].as_i64().is_some_and(|c| c != 0);
            out.push(Out::Event(tool_result(
                id,
                state,
                failed,
                parent.as_deref(),
            )));
        }
        out
    }

    fn permission(&mut self, p: &Value) -> Vec<Out> {
        let Some(id) = text_of(p, "id") else {
            return Vec::new();
        };
        let kind = p["permission"].as_str().unwrap_or("tool");
        let (tool, input) = known(kind, p["metadata"].clone());
        let mut permission = Permission {
            id: id.to_string(),
            kind: kind.to_string(),
            patterns: p["patterns"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect(),
            tool,
            input,
            call: None,
            agent: p["sessionID"]
                .as_str()
                .and_then(|s| self.agents.get(s))
                .cloned(),
        };
        let key = (
            p["tool"]["messageID"].as_str().unwrap_or_default().into(),
            p["tool"]["callID"].as_str().unwrap_or_default().into(),
        );
        if let Some(call_id) = self.call_ids.get(&key) {
            permission.call = Some(call_id.clone());
            match self.calls.get(call_id) {
                Some(call) if call.shown => {
                    permission.tool.clone_from(&call.tool);
                    permission.input.clone_from(&call.input);
                }
                // What it was given comes next: the person has to see it.
                _ => {
                    self.held.push((call_id.clone(), permission));
                    return Vec::new();
                }
            }
        }
        vec![Out::Permission(permission)]
    }

    fn status(&mut self, status: &Value) -> Vec<Out> {
        match status["type"].as_str() {
            Some("busy") => {
                if !self.running {
                    self.begin();
                }
                self.retrying = None;
                Vec::new()
            }
            Some("retry") => {
                if !self.running {
                    self.begin();
                }
                let why = clip(status["message"].as_str().unwrap_or("no answer")).0;
                if self.retrying.as_deref() == Some(why) {
                    return Vec::new();
                }
                self.retrying = Some(why.to_string());
                vec![notice(
                    "retrying",
                    &format!("The model didn't answer ({why}). OpenCode is trying again."),
                )]
            }
            Some("idle") if self.running => self.end(),
            _ => Vec::new(),
        }
    }

    fn begin(&mut self) {
        self.running = true;
        self.waiting = false;
        self.failed = None;
        self.replies.clear();
        self.texts.clear();
        self.calls.clear();
        self.call_ids.clear();
        self.held.clear();
    }

    fn error(&mut self, error: &Value) {
        let name = error["name"].as_str().unwrap_or_default();
        self.failed = Some(if name == "MessageAbortedError" {
            TurnEnd::Interrupted
        } else {
            TurnEnd::Failed(error_text(error))
        });
    }

    fn end(&mut self) -> Vec<Out> {
        self.running = false;
        self.waiting = false;
        self.retrying = None;
        let total: f64 = self.costs.values().sum();
        vec![Out::Event(DriverEvent::TurnEnded {
            end: self.failed.take().unwrap_or(TurnEnd::Done),
            // Nothing for a model without a known price: not "free".
            total_cost_usd: (total > 0.0).then_some(total),
            usage: usage(self.replies.values()),
        })]
    }
}

fn notice(code: &str, message: &str) -> Out {
    Out::Event(DriverEvent::Event(json!({
        "type": "notice", "code": code, "message": message,
    })))
}

pub fn error_text(error: &Value) -> String {
    let message = text_of(&error["data"], "message")
        .or_else(|| text_of(error, "message"))
        .or_else(|| text_of(error, "name"))
        .unwrap_or("OpenCode reported an error.");
    let message = clip(message).0;
    match error["name"].as_str() {
        Some("ProviderAuthError") => {
            format!(
                "{message} (Sign in with `opencode auth login` on the computer that runs Ikenga.)"
            )
        }
        _ => message.to_string(),
    }
}

/// The turn's tokens, by the names Claude uses.
fn usage<'a>(replies: impl Iterator<Item = &'a Value>) -> Option<Value> {
    let mut sum = [0u64; 4];
    for t in replies {
        let n = |v: &Value| v.as_u64().unwrap_or(0);
        sum[0] += n(&t["input"]);
        sum[1] += n(&t["output"]) + n(&t["reasoning"]);
        sum[2] += n(&t["cache"]["read"]);
        sum[3] += n(&t["cache"]["write"]);
    }
    (sum.iter().any(|n| *n > 0)).then(|| {
        json!({
            "input_tokens": sum[0],
            "output_tokens": sum[1],
            "cache_read_input_tokens": sum[2],
            "cache_creation_input_tokens": sum[3],
        })
    })
}

fn question(p: &Value) -> Option<Out> {
    let questions: Vec<Value> = p["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|q| {
            json!({
                "question": q["question"],
                "header": q["header"],
                "options": q["options"],
                "multiSelect": q["multiple"].as_bool().unwrap_or(false),
            })
        })
        .collect();
    Some(Out::Event(DriverEvent::Question {
        request_id: text_of(p, "id")?.to_string(),
        questions: json!(questions),
        tool_call_id: None,
    }))
}

/// An answer as OpenCode takes it: the chosen labels, then what was typed.
/// The host joins several with ", ", which a label can also contain.
pub fn choices(question: &Value, answer: &str) -> Vec<String> {
    let mut labels: Vec<&str> = question["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["label"].as_str().map(str::trim))
        .collect();
    labels.sort_by_key(|l| std::cmp::Reverse(l.len()));
    let mut out = Vec::new();
    let mut rest = answer;
    while question["multiSelect"] == true && !rest.is_empty() {
        let next = labels.iter().find_map(|l| {
            let after = rest.strip_prefix(l)?;
            Some((
                *l,
                after
                    .strip_prefix(", ")
                    .or(after.is_empty().then_some(""))?,
            ))
        });
        let Some((label, after)) = next else { break };
        out.push(label.to_string());
        rest = after;
    }
    if !rest.is_empty() {
        out.push(rest.to_string());
    }
    out
}

/// A tool and what it was given, by the names Claude's tools have.
fn known(tool: &str, input: Value) -> (String, Value) {
    let name = match tool {
        "bash" => "Bash",
        "read" => "Read",
        "write" => "Write",
        "edit" | "multiedit" | "apply_patch" | "patch" => "Edit",
        "glob" => "Glob",
        "grep" => "Grep",
        "webfetch" => "WebFetch",
        "websearch" => "WebSearch",
        "task" => "Task",
        "todowrite" => "TodoWrite",
        "skill" => "Skill",
        other => other,
    };
    let mut input = match input {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    // Only its own tools: an MCP tool's fields mean what its author says.
    if name != tool {
        for (theirs, ours) in [
            ("filePath", "file_path"),
            ("filepath", "file_path"),
            ("oldString", "old_string"),
            ("newString", "new_string"),
            ("replaceAll", "replace_all"),
        ] {
            if let Some(v) = input.remove(theirs) {
                input.insert(ours.into(), v);
            }
        }
        if name == "Skill" {
            if let Some(v) = input.remove("name") {
                input.insert("skill".into(), v);
            }
        }
        if let Some(patch) = input.get("patchText").and_then(Value::as_str) {
            let paths: Vec<String> = patched(patch).into_iter().map(|f| f.path).collect();
            if let [one] = &paths[..] {
                input.insert("file_path".into(), json!(one));
            }
            input.insert("paths".into(), json!(paths));
        }
    }
    (name.to_string(), Value::Object(input))
}

struct PatchedFile {
    path: String,
    old: Option<String>,
    new: String,
}

/// The files of an `apply_patch` patch, with the lines it shows of each.
fn patched(patch: &str) -> Vec<PatchedFile> {
    let mut files: Vec<PatchedFile> = Vec::new();
    for line in patch.lines() {
        let file = |path: &str, old: Option<String>| PatchedFile {
            path: path.trim().to_string(),
            old,
            new: String::new(),
        };
        if let Some(path) = line.strip_prefix("*** Add File: ") {
            files.push(file(path, None));
            continue;
        }
        let changed = ["*** Update File: ", "*** Delete File: ", "*** Move to: "];
        if let Some(path) = changed.iter().find_map(|c| line.strip_prefix(c)) {
            files.push(file(path, Some(String::new())));
            continue;
        }
        let Some(f) = files.last_mut() else { continue };
        let (mark, text) = line.split_at(line.chars().next().map_or(0, char::len_utf8));
        if matches!(mark, " " | "-") {
            if let Some(old) = &mut f.old {
                old.push_str(text);
                old.push('\n');
            }
        }
        if matches!(mark, " " | "+") {
            f.new.push_str(text);
            f.new.push('\n');
        }
    }
    files
}

fn diffs(call: &Call) -> Vec<Value> {
    match call.input.get("patchText").and_then(Value::as_str) {
        Some(patch) => patched(clip(patch).0)
            .into_iter()
            .map(|f| json!({ "type": "diff", "path": f.path, "oldText": f.old, "newText": f.new }))
            .collect(),
        None => tool_diffs(&call.tool, &call.input),
    }
}

fn meta(parent: Option<&str>) -> Map<String, Value> {
    let mut meta = Map::new();
    if let Some(p) = parent {
        meta.insert("parentToolUseId".into(), json!(p));
    }
    meta
}

fn tool_call(id: &str, call: &Call, parent: Option<&str>) -> DriverEvent {
    let mut input = call.input.clone();
    let mut meta = meta(parent);
    meta.insert("toolName".into(), json!(call.tool));
    if clip_value(&mut input) {
        meta.insert("truncated".into(), json!(true));
    }
    let mut update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": id,
        "title": tool_title(&call.tool, &input),
        "kind": tool_kind(&call.tool),
        "status": "pending",
        "content": diffs(call),
    });
    let paths: Vec<Value> = match (&input["paths"], &input["file_path"]) {
        (Value::Array(many), _) => many.iter().map(|p| json!({ "path": p })).collect(),
        (_, Value::String(one)) => vec![json!({ "path": one })],
        _ => Vec::new(),
    };
    if !paths.is_empty() {
        update["locations"] = json!(paths);
    }
    update["rawInput"] = input;
    update["_meta"] = json!({ "ikenga": meta });
    DriverEvent::Event(update)
}

fn tool_result(id: &str, state: &Value, failed: bool, parent: Option<&str>) -> DriverEvent {
    let mut whole = match state["status"].as_str() {
        Some("error") => state["error"].as_str().unwrap_or("It failed."),
        _ => state["output"].as_str().unwrap_or_default(),
    };
    // A subagent's report comes wrapped for the model.
    if let Some((_, report)) = whole.split_once("<task_result>\n") {
        whole = report
            .rsplit_once("\n</task_result>")
            .map_or(report, |r| r.0);
    }
    let (text, cut) = clip(whole);
    let mut meta = meta(parent);
    if cut {
        meta.insert("truncated".into(), json!(true));
        meta.insert("fullBytes".into(), json!(whole.len()));
    }
    let mut update = json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": id,
        "status": if failed { "failed" } else { "completed" },
        "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
    });
    if !meta.is_empty() {
        update["_meta"] = json!({ "ikenga": meta });
    }
    DriverEvent::Event(update)
}
