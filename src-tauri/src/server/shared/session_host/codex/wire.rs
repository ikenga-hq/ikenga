//! What Codex's app-server says → driver events. No I/O. Written against the
//! recording in `testdata/engine-wire/codex.ndjson` (`bun run engine:probe`),
//! which the tests replay.
//!
//! Its tools are given the names and fields Claude's have, as OpenCode's are.
//!
//! One conversation is a tree of threads: the person's, and one for each
//! subagent, which can go on after the thread that started it is done. The
//! turn is over when all of them are.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use super::super::claude::{chunk, clip};
use super::super::driver::{DriverEvent, TurnEnd};
use super::super::opencode::wire::{called, patched, returned, PatchedFile};
use super::policy::{absolute, is_shell, patch_paths, words};

fn text_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str().filter(|s| !s.is_empty())
}

/// Something Codex wants to do.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Call {
    pub id: String,
    /// By Claude's name when it has one like it.
    pub tool: String,
    /// What the person is shown.
    pub input: Value,
    /// The files it is about, by their whole path.
    pub paths: Vec<String>,
    /// For `Bash`: what the shell is given, and where.
    pub command: String,
    pub cwd: String,
    /// The hook isn't told which shell; Codex's own question says it.
    pub shell_is_known: bool,
    /// The call it is part of: a patch inside a command.
    pub inside: Option<String>,
    diffs: Vec<Value>,
}

impl Call {
    /// As the gate gets it (`PreToolUse`).
    pub fn from_hook(v: &Value) -> Self {
        let name = v["tool_name"].as_str().unwrap_or("tool");
        let given = &v["tool_input"];
        let cwd = v["cwd"].as_str().unwrap_or_default();
        let given_text = given["command"].as_str().unwrap_or_default();
        let mut call = match name {
            "Bash" => Self::command(given_text, cwd),
            "apply_patch" => Self::edit(patched(given_text), patch_paths(cwd, given_text), cwd),
            "view_image" => Self::picture(given["path"].as_str(), cwd),
            other => Self {
                tool: other.to_string(),
                input: given.clone(),
                ..Self::default()
            },
        };
        call.cwd = cwd.to_string();
        call.id = v["tool_use_id"].as_str().unwrap_or_default().to_string();
        call.inside = text_of(v, "parent_tool_use_id").map(str::to_string);
        call
    }

    fn command(command: &str, cwd: &str) -> Self {
        Self {
            tool: "Bash".into(),
            input: json!({ "command": command }),
            command: command.to_string(),
            cwd: cwd.to_string(),
            shell_is_known: true,
            ..Self::default()
        }
    }

    /// A command as Codex shows it: the shell, its options and the script.
    fn shown_command(line: &str, cwd: &str) -> Self {
        let words = words(line).unwrap_or_default();
        let words: Vec<&str> = words.iter().map(String::as_str).collect();
        match words[..] {
            [shell, "-lc" | "-c", script] if is_shell(shell, cwd) => Self::command(script, cwd),
            _ => Self {
                shell_is_known: false,
                ..Self::command(line, cwd)
            },
        }
    }

    fn edit(files: Vec<PatchedFile>, paths: Vec<String>, cwd: &str) -> Self {
        let mut input = Map::new();
        let mut tool = "Edit";
        if let ([one], [file]) = (&paths[..], &files[..]) {
            input.insert("file_path".into(), json!(one));
            if file.old.is_none() {
                tool = "Write";
                input.insert("content".into(), json!(file.new));
            } else {
                input.insert("old_string".into(), json!(file.old));
                input.insert("new_string".into(), json!(file.new));
            }
        } else {
            input.insert("paths".into(), json!(paths));
        }
        let diffs = files.iter().zip(&paths).map(
            |(f, path)| json!({ "type": "diff", "path": path, "oldText": f.old.as_deref().map(|t| clip(t).0), "newText": clip(&f.new).0 }),
        );
        Self {
            tool: tool.into(),
            diffs: diffs.collect(),
            input: Value::Object(input),
            paths,
            cwd: cwd.to_string(),
            ..Self::default()
        }
    }

    fn picture(path: Option<&str>, cwd: &str) -> Self {
        let paths: Vec<String> = path.map(|p| absolute(cwd, p)).into_iter().collect();
        Self {
            tool: "Read".into(),
            input: json!({ "file_path": paths.first() }),
            paths,
            ..Self::default()
        }
    }

    /// As Codex lists it among what the thread did. `None`: not a call.
    fn from_item(item: &Value, cwd: &str) -> Option<Self> {
        let mut call = match item["type"].as_str()? {
            "commandExecution" => Self::shown_command(
                item["command"].as_str().unwrap_or_default(),
                item["cwd"].as_str().unwrap_or(cwd),
            ),
            "fileChange" => {
                let changes = item["changes"].as_array()?;
                let mut paths = Vec::new();
                let mut files = Vec::new();
                for c in changes {
                    let path = c["path"].as_str().unwrap_or_default();
                    files.push(changed_file(path, c));
                    paths.push(absolute(cwd, path));
                    if let Some(to) = text_of(&c["kind"], "move_path") {
                        files.push(PatchedFile {
                            path: to.into(),
                            old: Some(String::new()),
                            new: String::new(),
                        });
                        paths.push(absolute(cwd, to));
                    }
                }
                Self::edit(files, paths, cwd)
            }
            "mcpToolCall" => Self {
                tool: format!(
                    "mcp__{}__{}",
                    item["server"].as_str().unwrap_or("server"),
                    item["tool"].as_str().unwrap_or("tool")
                ),
                input: item["arguments"].clone(),
                ..Self::default()
            },
            "imageView" => Self::picture(item["path"].as_str(), cwd),
            "webSearch" => Self {
                tool: "WebSearch".into(),
                input: json!({ "query": item["query"] }),
                ..Self::default()
            },
            "imageGeneration" => Self {
                tool: "ImageGeneration".into(),
                input: json!({ "prompt": item["revisedPrompt"] }),
                ..Self::default()
            },
            "dynamicToolCall" => Self {
                tool: item["tool"].as_str().unwrap_or("tool").into(),
                input: item["arguments"].clone(),
                ..Self::default()
            },
            // Its newer subagents, and its older ones.
            "subAgentActivity" if item["kind"] == "started" => {
                let name = item["agentPath"].as_str().unwrap_or_default();
                let name = name.rsplit('/').next().unwrap_or_default();
                Self {
                    tool: "Task".into(),
                    input: json!({ "description": name }),
                    ..Self::default()
                }
            }
            "collabAgentToolCall" if item["tool"] == "spawnAgent" => {
                let prompt = item["prompt"].as_str().unwrap_or_default();
                let first = prompt.lines().next().unwrap_or_default();
                let first: String = first.chars().take(80).collect();
                Self {
                    tool: "Task".into(),
                    input: json!({ "description": first, "prompt": prompt }),
                    ..Self::default()
                }
            }
            _ => return None,
        };
        call.id = text_of(item, "id")?.to_string();
        Some(call)
    }

    /// Whether whoever saw `other` has seen all of this.
    pub fn is_shown_by(&self, other: &Self) -> bool {
        match self.tool.as_str() {
            "Bash" => {
                self.shell_is_known
                    && other.tool == "Bash"
                    && self.command == other.command
                    && self.cwd == other.cwd
            }
            "Edit" | "Write" => {
                !self.paths.is_empty() && self.paths.iter().all(|p| other.paths.contains(p))
            }
            _ => self.tool == other.tool && self.input == other.input,
        }
    }

    /// What the person has to know to decide. The view shows a command as
    /// it is, so where it runs is part of it.
    pub fn asked(&self, project: &str) -> Value {
        let mut input = self.input.clone();
        if self.tool == "Bash" && self.shell_is_known && !self.cwd.is_empty() && self.cwd != project
        {
            let dir = self.cwd.replace('\'', r"'\''");
            input["command"] = json!(format!("cd '{dir}' && {}", self.command));
        }
        input
    }
}

/// One file of a `fileChange`: whole for a new or deleted one, else the
/// lines a unified diff shows.
fn changed_file(path: &str, change: &Value) -> PatchedFile {
    let diff = change["diff"].as_str().unwrap_or_default();
    let path = path.to_string();
    match change["kind"]["type"].as_str() {
        Some("add") => PatchedFile {
            path,
            old: None,
            new: diff.to_string(),
        },
        Some("delete") => PatchedFile {
            path,
            old: Some(diff.to_string()),
            new: String::new(),
        },
        _ => {
            let (mut old, mut new) = (String::new(), String::new());
            for line in diff.lines() {
                let (mark, text) = line.split_at(line.chars().next().map_or(0, char::len_utf8));
                for (side, marks) in [(&mut old, " -"), (&mut new, " +")] {
                    if !mark.is_empty() && marks.contains(mark) {
                        side.push_str(text);
                        side.push('\n');
                    }
                }
            }
            PatchedFile {
                path,
                old: Some(old),
                new,
            }
        }
    }
}

/// Codex asking something of the client. Each has to be answered.
#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    /// Whether a call may go on; `Shape` is how it wants to hear it.
    Approval(Call, Shape),
    Question {
        questions: Value,
        /// Theirs, to find each answer's id.
        asked: Value,
    },
    /// More permissions than it has. It never gets any: what it wants to do
    /// with them is asked about by itself.
    Permissions,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Shape {
    Decision,
    Elicitation,
}

impl Shape {
    pub fn answer(self, allow: bool) -> Value {
        match (self, allow) {
            // Never `acceptForSession` or a rule: those would answer later
            // questions too.
            (Self::Decision, true) => json!({ "decision": "accept" }),
            (Self::Decision, false) => json!({ "decision": "decline" }),
            (Self::Elicitation, true) => {
                json!({ "action": "accept", "content": null, "_meta": null })
            }
            (Self::Elicitation, false) => {
                json!({ "action": "decline", "content": null, "_meta": null })
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Event(DriverEvent),
    /// A turn began after the person said stop: it is stopped as well.
    Stop {
        thread: String,
        turn: String,
    },
}

#[derive(Default)]
struct Shown {
    done: bool,
    parent: Option<String>,
    output: String,
}

#[derive(Default)]
pub struct Translator {
    root: String,
    cwd: String,
    /// Subagents' threads → the call that started each.
    children: HashMap<String, String>,
    /// What each subagent said last: its report.
    reports: HashMap<String, String>,
    running: HashMap<String, String>,
    calls: HashMap<String, Shown>,
    /// Of this turn, for their input: Codex's questions only name them.
    items: HashMap<String, Call>,
    /// How much of a text was sent.
    texts: HashMap<String, usize>,
    totals: HashMap<String, Value>,
    used: [u64; 4],
    /// A prompt was sent and hasn't begun.
    waiting: bool,
    /// Something ran since the last end.
    active: bool,
    stopping: bool,
    cut_short: Option<(HashSet<String>, Vec<String>)>,
    outcome: Option<TurnEnd>,
    retrying: bool,
}

impl Translator {
    pub fn new(root: &str, cwd: &str) -> Self {
        Self {
            root: root.to_string(),
            cwd: cwd.to_string(),
            ..Self::default()
        }
    }

    pub fn prompted(&mut self) {
        self.waiting = true;
        self.stopping = false;
    }

    /// The prompt was refused before it became a turn.
    pub fn prompt_failed(&mut self, message: &str) -> Vec<Out> {
        self.waiting = false;
        self.active = true;
        self.outcome = Some(TurnEnd::Failed(message.to_string()));
        self.end()
    }

    /// Told to stop: the turns to interrupt. More can begin after this.
    pub fn stop(&mut self) -> Vec<(String, String)> {
        self.stopping = true;
        self.running.clone().into_iter().collect()
    }

    /// After a stop: the calls it cut short and every thread there is.
    /// Codex leaves their commands running.
    pub fn take_cut_short(&mut self) -> Option<(HashSet<String>, Vec<String>)> {
        self.cut_short.take()
    }

    pub fn is_busy(&self) -> bool {
        self.active || self.waiting
    }

    fn parent_of(&self, thread: &str) -> Option<&str> {
        self.children.get(thread).map(String::as_str)
    }

    /// Show `call` before Codex does: the person is asked about it first.
    pub fn show(&mut self, call: &Call, thread: Option<&str>) -> Vec<Out> {
        self.active = true;
        let parent = thread.and_then(|t| self.parent_of(t)).map(str::to_string);
        self.shown(call, parent)
    }

    fn shown(&mut self, call: &Call, parent: Option<String>) -> Vec<Out> {
        if self.calls.contains_key(&call.id) {
            return Vec::new();
        }
        let input = call.asked(&self.cwd);
        let event = called(
            &call.id,
            &call.tool,
            &input,
            call.diffs.clone(),
            parent.as_deref(),
        );
        let shown = Shown {
            parent,
            ..Shown::default()
        };
        self.calls.insert(call.id.clone(), shown);
        vec![Out::Event(event)]
    }

    /// A call that never ran, which Codex says nothing more about.
    pub fn refused(&mut self, id: &str, why: &str) -> Vec<Out> {
        self.finish(id, why, true)
    }

    fn finish(&mut self, id: &str, text: &str, failed: bool) -> Vec<Out> {
        let Some(call) = self.calls.get_mut(id).filter(|c| !c.done) else {
            return Vec::new();
        };
        call.done = true;
        let event = returned(id, text, failed, call.parent.as_deref());
        vec![Out::Event(event)]
    }

    /// The call shown for `tool` with `input` that hasn't finished: some
    /// questions don't say which they are about.
    pub fn like(&self, call: &Call) -> Option<String> {
        self.items
            .iter()
            .find(|(id, c)| {
                call.is_shown_by(c) && self.calls.get(*id).is_some_and(|shown| !shown.done)
            })
            .map(|(id, _)| id.clone())
    }

    pub fn request(&self, v: &Value) -> Request {
        let p = &v["params"];
        let item = p["itemId"].as_str().unwrap_or_default();
        match v["method"].as_str().unwrap_or_default() {
            "item/commandExecution/requestApproval" => {
                let cwd = p["cwd"].as_str().unwrap_or(&self.cwd);
                let mut call = match text_of(p, "command") {
                    Some(line) => Call::shown_command(line, cwd),
                    None => Call {
                        tool: "Bash".into(),
                        input: json!({ "reason": p["reason"] }),
                        ..Call::default()
                    },
                };
                // Typing into a running program, or reaching out from it, is
                // more than the command itself.
                let plain = matches!(p["kind"].as_str(), None | Some("command"))
                    && p["networkApprovalContext"].is_null();
                if !plain {
                    call.shell_is_known = false;
                    for k in ["reason", "networkApprovalContext"] {
                        if !p[k].is_null() {
                            call.input[k] = p[k].clone();
                        }
                    }
                }
                call.id = item.to_string();
                Request::Approval(call, Shape::Decision)
            }
            "item/fileChange/requestApproval" => {
                let mut call = self.items.get(item).cloned().unwrap_or_else(|| Call {
                    tool: "Edit".into(),
                    input: json!({ "reason": p["reason"] }),
                    ..Call::default()
                });
                call.id = item.to_string();
                Request::Approval(call, Shape::Decision)
            }
            "mcpServer/elicitation/request"
                if p["_meta"]["codex_approval_kind"] == "mcp_tool_call" =>
            {
                let meta = &p["_meta"];
                let mut call = Call {
                    tool: format!(
                        "mcp__{}__{}",
                        p["serverName"].as_str().unwrap_or("server"),
                        meta["tool_name"].as_str().unwrap_or("tool")
                    ),
                    input: meta.get("tool_params").cloned().unwrap_or(json!({})),
                    ..Call::default()
                };
                call.id = self.like(&call).unwrap_or_default();
                Request::Approval(call, Shape::Elicitation)
            }
            "item/tool/requestUserInput" => Request::Question {
                questions: questions(&p["questions"]),
                asked: p["questions"].clone(),
            },
            "item/permissions/requestApproval" => Request::Permissions,
            _ => Request::Unknown,
        }
    }

    pub fn event(&mut self, v: &Value) -> Vec<Out> {
        let p = &v["params"];
        let thread = p["threadId"].as_str().unwrap_or_default();
        let main = thread == self.root;
        match v["method"].as_str().unwrap_or_default() {
            "turn/started" => self.began(thread, &p["turn"]),
            "turn/completed" => self.completed(thread, &p["turn"]),
            "item/started" => self.item(thread, &p["item"], false),
            "item/completed" => self.item(thread, &p["item"], true),
            "item/agentMessage/delta" | "item/plan/delta" if main => {
                self.delta("agent_message_chunk", p)
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" if main => {
                self.delta("agent_thought_chunk", p)
            }
            "item/reasoning/summaryPartAdded" if main && p["summaryIndex"] != 0 => {
                let id = p["itemId"].as_str();
                chunk("agent_thought_chunk", "\n\n", id, None)
                    .map(Out::Event)
                    .into_iter()
                    .collect()
            }
            "item/commandExecution/outputDelta" => {
                let call = p["itemId"].as_str().and_then(|i| self.calls.get_mut(i));
                if let (Some(call), Some(piece)) = (call, p["delta"].as_str()) {
                    if call.output.len() < super::super::claude::MAX_FIELD_BYTES {
                        call.output.push_str(piece);
                    }
                }
                Vec::new()
            }
            "thread/tokenUsage/updated" => {
                self.usage(thread, &p["tokenUsage"]);
                Vec::new()
            }
            "turn/plan/updated" if main => {
                let steps = p["plan"].as_array().into_iter().flatten();
                let entries: Vec<Value> = steps
                    .map(|s| {
                        let status = match s["status"].as_str() {
                            Some("inProgress") => "in_progress",
                            Some("completed") => "completed",
                            _ => "pending",
                        };
                        json!({ "content": s["step"], "status": status, "priority": "medium" })
                    })
                    .collect();
                vec![Out::Event(DriverEvent::Event(
                    json!({ "sessionUpdate": "plan", "entries": entries }),
                ))]
            }
            "error" if main && p["willRetry"] == true && !self.retrying => {
                self.retrying = true;
                let why = text_of(&p["error"], "additionalDetails");
                let why = why.or_else(|| text_of(&p["error"], "message"));
                let why = clip(why.unwrap_or("no answer")).0;
                vec![notice(
                    "retrying",
                    &format!("The model didn't answer ({why}). Codex is trying again."),
                )]
            }
            "model/rerouted" if main => vec![notice(
                "model_changed",
                &format!(
                    "Codex answered with {} instead of {}.",
                    p["toModel"].as_str().unwrap_or("another model"),
                    p["fromModel"].as_str().unwrap_or("the chosen one")
                ),
            )],
            // The rest is about its own screen, or said again elsewhere.
            _ => Vec::new(),
        }
    }

    fn began(&mut self, thread: &str, turn: &Value) -> Vec<Out> {
        let id = turn["id"].as_str().unwrap_or_default().to_string();
        self.active = true;
        if thread == self.root {
            self.waiting = false;
        }
        self.running.insert(thread.to_string(), id.clone());
        if !self.stopping {
            return Vec::new();
        }
        vec![Out::Stop {
            thread: thread.to_string(),
            turn: id,
        }]
    }

    fn completed(&mut self, thread: &str, turn: &Value) -> Vec<Out> {
        self.running.remove(thread);
        let end = match turn["status"].as_str() {
            Some("interrupted") => TurnEnd::Interrupted,
            Some("failed") => TurnEnd::Failed(error_text(&turn["error"])),
            _ => TurnEnd::Done,
        };
        let mut out = Vec::new();
        if thread == self.root {
            self.outcome = Some(end);
        } else if let Some(call) = self.children.get(thread).cloned() {
            let report = self.reports.remove(thread).unwrap_or_default();
            let (text, failed) = match end {
                TurnEnd::Failed(e) => (e, true),
                TurnEnd::Interrupted => ("Stopped.".to_string(), true),
                TurnEnd::Done => (report, false),
            };
            out = self.finish(&call, &text, failed);
        }
        if self.running.is_empty() && !self.waiting {
            out.extend(self.end());
        }
        out
    }

    fn end(&mut self) -> Vec<Out> {
        if !std::mem::take(&mut self.active) {
            return Vec::new();
        }
        let end = match self.outcome.take() {
            Some(TurnEnd::Failed(e)) => TurnEnd::Failed(e),
            _ if self.stopping => TurnEnd::Interrupted,
            Some(end) => end,
            None => TurnEnd::Done,
        };
        if self.stopping {
            let threads = self.children.keys().chain([&self.root]);
            let calls = self.calls.keys().cloned().collect();
            self.cut_short = Some((calls, threads.cloned().collect()));
        }
        let mut out = Vec::new();
        let mut open: Vec<String> = self
            .calls
            .iter()
            .filter(|(_, c)| !c.done)
            .map(|(id, _)| id.clone())
            .collect();
        open.sort();
        for id in open {
            let command = self.items.get(&id).is_some_and(|c| c.tool == "Bash");
            let so_far = self.calls[&id].output.clone();
            let (text, failed) = match &end {
                TurnEnd::Done if command => (format!("{so_far}\n(It is still running.)"), false),
                TurnEnd::Done => (so_far, false),
                _ => (so_far, true),
            };
            out.extend(self.finish(&id, text.trim_start(), failed));
        }
        let used = std::mem::take(&mut self.used);
        out.push(Out::Event(DriverEvent::TurnEnded {
            end,
            // It doesn't say, and a subscription has no price for a turn.
            total_cost_usd: None,
            usage: used.iter().any(|n| *n > 0).then(|| {
                json!({
                    "input_tokens": used[0],
                    "output_tokens": used[1],
                    "cache_read_input_tokens": used[2],
                    "cache_creation_input_tokens": used[3],
                })
            }),
        }));
        self.calls.clear();
        self.items.clear();
        self.texts.clear();
        self.reports.clear();
        self.stopping = false;
        self.retrying = false;
        out
    }

    /// Each answer of the model adds to a thread's total; the same total
    /// comes again when nothing was added.
    fn usage(&mut self, thread: &str, usage: &Value) {
        let total = usage["total"].clone();
        let was = self.totals.insert(thread.to_string(), total.clone());
        // Before the first turn it says what an earlier process used.
        if !self.active || was.as_ref() == Some(&total) {
            return;
        }
        let n = |k: &str| usage["last"][k].as_u64().unwrap_or(0);
        let (cached, written) = (n("cachedInputTokens"), n("cacheWriteInputTokens"));
        self.used[0] += n("inputTokens").saturating_sub(cached + written);
        self.used[1] += n("outputTokens");
        self.used[2] += cached;
        self.used[3] += written;
    }

    fn delta(&mut self, kind: &str, p: &Value) -> Vec<Out> {
        let (Some(id), Some(piece)) = (text_of(p, "itemId"), text_of(p, "delta")) else {
            return Vec::new();
        };
        *self.texts.entry(id.to_string()).or_default() += piece.len();
        let event = chunk(kind, piece, Some(id), None);
        event.map(Out::Event).into_iter().collect()
    }

    fn item(&mut self, thread: &str, item: &Value, done: bool) -> Vec<Out> {
        let id = item["id"].as_str().unwrap_or_default();
        let parent = self.parent_of(thread).map(str::to_string);
        let main = thread == self.root;
        match item["type"].as_str().unwrap_or_default() {
            "agentMessage" | "plan" if done => {
                let text = item["text"].as_str().unwrap_or_default();
                if !main {
                    self.reports.insert(thread.to_string(), text.to_string());
                }
                return self.whole("agent_message_chunk", id, text, parent);
            }
            "reasoning" if done => {
                let of = |k: &str| {
                    let parts = item[k].as_array().into_iter().flatten();
                    let parts: Vec<&str> = parts.filter_map(Value::as_str).collect();
                    parts.join("\n\n")
                };
                let text = Some(of("summary")).filter(|s| !s.is_empty());
                let text = text.unwrap_or_else(|| of("content"));
                // Its pieces add up differently: all of them, or none.
                if self.texts.contains_key(id) {
                    return Vec::new();
                }
                return self.whole("agent_thought_chunk", id, &text, parent);
            }
            "contextCompaction" if done && main => {
                return vec![notice(
                    "compacted",
                    "Codex summarised the earlier conversation to make room.",
                )]
            }
            // Only told, or shown some other way.
            "agentMessage"
            | "plan"
            | "reasoning"
            | "contextCompaction"
            | "userMessage"
            | "hookPrompt"
            | "functionCallOutput"
            | "sleep"
            | "enteredReviewMode"
            | "exitedReviewMode"
            | "subAgentActivity"
            | "collabAgentToolCall" => {}
            "commandExecution" | "fileChange" | "mcpToolCall" | "imageView" | "webSearch"
            | "imageGeneration" | "dynamicToolCall" => {}
            other if done => {
                return vec![Out::Event(DriverEvent::Event(
                    json!({ "type": "unsupported", "engine_type": clip(other).0 }),
                ))]
            }
            _ => {}
        }
        let Some(call) = Call::from_item(item, &self.cwd) else {
            return Vec::new();
        };
        if call.tool == "Task" {
            let started = item["receiverThreadIds"].as_array().into_iter().flatten();
            for child in started.chain([&item["agentThreadId"]]) {
                if let Some(child) = child.as_str() {
                    self.children.insert(child.to_string(), id.to_string());
                }
            }
        }
        // What it searches for is only known when it has.
        if call.tool == "WebSearch" && !done {
            return Vec::new();
        }
        let mut out = Vec::new();
        // A background command that ends after its turn was already told of.
        if self.active {
            out = self.shown(&call, parent);
        }
        self.items.insert(id.to_string(), call.clone());
        // It goes on until the subagent is done.
        let started = call.tool == "Task" && item["status"] != "failed";
        if done && !started {
            let (text, failed) = outcome(item);
            let so_far = self.calls.get(id).map(|c| c.output.clone());
            let text = text.or(so_far).unwrap_or_default();
            out.extend(self.finish(id, &text, failed));
        }
        out
    }

    /// A finished text: what wasn't sent of it yet.
    fn whole(&mut self, kind: &str, id: &str, text: &str, parent: Option<String>) -> Vec<Out> {
        let sent = self.texts.entry(id.to_string()).or_default();
        let rest = text.get(*sent..).unwrap_or_default();
        *sent = (*sent).max(text.len());
        let event = chunk(kind, rest, Some(id), parent.as_deref());
        event.map(Out::Event).into_iter().collect()
    }
}

/// What a finished item came to, and whether it failed.
fn outcome(item: &Value) -> (Option<String>, bool) {
    let status = item["status"].as_str().unwrap_or_default();
    let failed = matches!(status, "failed" | "declined");
    match item["type"].as_str().unwrap_or_default() {
        "commandExecution" => {
            let bad_exit = item["exitCode"].as_i64().is_some_and(|c| c != 0);
            let text = item["aggregatedOutput"].as_str().map(str::to_string);
            (text, failed || bad_exit)
        }
        "mcpToolCall" => {
            if let Some(e) = text_of(&item["error"], "message") {
                return (Some(e.to_string()), true);
            }
            let content = item["result"]["content"].as_array();
            let parts: Vec<String> = content
                .into_iter()
                .flatten()
                .map(|c| match (c["text"].as_str(), c["type"].as_str()) {
                    (Some(text), _) => text.to_string(),
                    (None, Some(kind)) => format!("[{kind}]"),
                    _ => c.to_string(),
                })
                .collect();
            (Some(parts.join("\n")), failed)
        }
        "imageGeneration" => {
            let path = item["savedPath"].as_str().map(str::to_string);
            (path, failed || !item["failure"].is_null())
        }
        _ => (None, failed || item["success"] == false),
    }
}

fn notice(code: &str, message: &str) -> Out {
    Out::Event(DriverEvent::Event(json!({
        "type": "notice", "code": code, "message": message,
    })))
}

pub fn error_text(error: &Value) -> String {
    let message = clip(text_of(error, "message").unwrap_or("Codex reported an error.")).0;
    let info = &error["codexErrorInfo"];
    let status = info
        .as_object()
        .and_then(|o| o.values().next())
        .and_then(|v| v["httpStatusCode"].as_u64());
    if info == "unauthorized" || status == Some(401) {
        return format!("{message} (Sign in with `codex login` on the computer that runs Ikenga.)");
    }
    message.to_string()
}

/// Their questions, as Claude asks its own.
fn questions(asked: &Value) -> Value {
    let list = asked.as_array().into_iter().flatten();
    let list: Vec<Value> = list
        .map(|q| {
            json!({
                "question": q["question"],
                "header": q["header"],
                "options": q["options"].as_array().cloned().unwrap_or_default(),
                "multiSelect": false,
            })
        })
        .collect();
    json!(list)
}

/// The answers by each question's id. One left out was not answered.
pub fn answers(asked: &Value, given: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    for q in asked.as_array().into_iter().flatten() {
        let answer = q["question"].as_str().and_then(|q| given.get(q));
        if let (Some(id), Some(answer)) = (q["id"].as_str(), answer.and_then(Value::as_str)) {
            out.insert(id.to_string(), json!({ "answers": [answer] }));
        }
    }
    json!({ "answers": out })
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORDING: &str = include_str!("../../testdata/engine-wire/codex.ndjson");
    const PROJECT: &str = "/probe/project";

    /// The recording as the driver sees it, a translator for each thread
    /// that was begun.
    #[derive(Default)]
    struct Replay {
        out: Vec<Out>,
        requests: Vec<Request>,
        gate: Vec<Call>,
        prompts: usize,
        lines: Vec<Value>,
    }

    fn replay() -> Replay {
        let mut r = Replay::default();
        let mut all: HashMap<String, Translator> = HashMap::new();
        let mut now = String::new();
        for line in RECORDING.lines() {
            let v: Value = serde_json::from_str(line).unwrap();
            let msg = &v["msg"];
            if msg["method"] == "turn/start" {
                now = msg["params"]["threadId"].as_str().unwrap().to_string();
            }
            let t = all.entry(now.clone()).or_default();
            match v["dir"].as_str().unwrap() {
                "gate" => r.gate.push(Call::from_hook(msg)),
                "in" => match msg["method"].as_str() {
                    Some("turn/start") => {
                        r.prompts += 1;
                        t.prompted();
                    }
                    Some("turn/interrupt") => {
                        let want = (
                            msg["params"]["threadId"].as_str().unwrap().to_string(),
                            msg["params"]["turnId"].as_str().unwrap().to_string(),
                        );
                        assert_eq!(t.stop(), [want]);
                    }
                    _ => {}
                },
                _ => {
                    // The reply to a start or a resume.
                    if let Some(id) = msg["result"]["approvalPolicy"]
                        .as_str()
                        .and(msg["result"]["thread"]["id"].as_str())
                    {
                        now = id.to_string();
                        all.insert(now.clone(), Translator::new(id, PROJECT));
                    } else if msg.get("id").is_some() && msg.get("method").is_some() {
                        r.requests.push(t.request(msg));
                    } else {
                        r.out.extend(t.event(msg));
                    }
                }
            }
            r.lines.push(v);
        }
        r
    }

    fn updates<'a>(out: &'a [Out], kind: &str) -> Vec<&'a Value> {
        out.iter()
            .filter_map(|o| match o {
                Out::Event(DriverEvent::Event(v)) if v["sessionUpdate"] == kind => Some(v),
                _ => None,
            })
            .collect()
    }

    fn ends(out: &[Out]) -> Vec<TurnEnd> {
        out.iter()
            .filter_map(|o| match o {
                Out::Event(DriverEvent::TurnEnded { end, .. }) => Some(end.clone()),
                _ => None,
            })
            .collect()
    }

    fn tool_of(update: &Value) -> &str {
        update["_meta"]["ikenga"]["toolName"].as_str().unwrap()
    }

    #[test]
    fn every_reply_of_the_recording_is_shown_once_and_whole() {
        let r = replay();
        let mut whole: HashMap<&str, &str> = HashMap::new();
        for l in &r.lines {
            let item = &l["msg"]["params"]["item"];
            if l["msg"]["method"] == "item/completed" && item["type"] == "agentMessage" {
                whole.insert(item["id"].as_str().unwrap(), item["text"].as_str().unwrap());
            }
        }
        assert!(whole.len() > 15, "{}", whole.len());
        let mut drawn: HashMap<&str, String> = HashMap::new();
        for u in updates(&r.out, "agent_message_chunk") {
            let id = u["messageId"].as_str().unwrap();
            let text = u["content"]["text"].as_str().unwrap();
            drawn.entry(id).or_default().push_str(text);
        }
        whole.retain(|_, text| !text.is_empty());
        for (id, text) in &whole {
            assert_eq!(drawn[id], *text, "{id}");
        }
    }

    #[test]
    fn the_recorded_turns_end_once_each_and_say_how() {
        let r = replay();
        let ends = ends(&r.out);
        assert_eq!(ends.len(), r.prompts);
        let stopped = ends.iter().filter(|e| **e == TurnEnd::Interrupted).count();
        assert_eq!(stopped, 2);
        assert!(ends
            .iter()
            .all(|e| matches!(e, TurnEnd::Done | TurnEnd::Interrupted)));
        let used = r.out.iter().find_map(|o| match o {
            Out::Event(DriverEvent::TurnEnded { usage, .. }) => usage.clone(),
            _ => None,
        });
        let used = used.unwrap();
        assert_eq!(
            (&used["input_tokens"], &used["output_tokens"]),
            (&json!(10), &json!(5))
        );
    }

    #[test]
    fn what_codex_asks_about_is_what_the_gate_was_told() {
        let r = replay();
        let gate: HashMap<&str, &Call> = r.gate.iter().map(|c| (c.id.as_str(), c)).collect();
        let asked: Vec<&Call> = r
            .requests
            .iter()
            .filter_map(|r| match r {
                Request::Approval(call, Shape::Decision) => Some(call),
                _ => None,
            })
            .collect();
        assert!(asked.len() >= 8, "{}", asked.len());
        for call in &asked {
            assert!(call.is_shown_by(gate[call.id.as_str()]), "{call:?}");
        }
        let tools: HashSet<&str> = asked.iter().map(|c| c.tool.as_str()).collect();
        assert_eq!(tools, HashSet::from(["Bash", "Write", "Edit"]));
        // Every call it showed came past the gate first.
        for u in updates(&r.out, "tool_call") {
            let id = u["toolCallId"].as_str().unwrap();
            assert!(gate.contains_key(id), "{u}");
        }
    }

    #[test]
    fn an_edit_shows_its_lines_and_files() {
        let r = replay();
        let edits: Vec<&Value> = updates(&r.out, "tool_call")
            .into_iter()
            .filter(|u| u["kind"] == "edit")
            .collect();
        let path = format!("{PROJECT}/a.txt");
        assert_eq!(edits.len(), 2);
        assert_eq!((tool_of(edits[0]), tool_of(edits[1])), ("Write", "Edit"));
        for e in &edits {
            assert_eq!(e["locations"][0]["path"], path.as_str());
            assert_eq!(e["rawInput"]["file_path"], path.as_str());
        }
        assert_eq!(edits[0]["content"][0]["oldText"], Value::Null);
        assert_eq!(edits[0]["content"][0]["newText"], "one\ntwo\n");
        assert_eq!(edits[1]["content"][0]["oldText"], "one\ntwo\n");
        assert_eq!(edits[1]["content"][0]["newText"], "one\nthree\n");
        // At the gate they look the same.
        let gate: Vec<&Call> = r.gate.iter().filter(|c| !c.diffs.is_empty()).collect();
        for (call, e) in gate.iter().zip(&edits) {
            assert_eq!(json!(call.diffs), e["content"]);
            assert_eq!(call.input, e["rawInput"]);
        }
    }

    #[test]
    fn a_command_is_shown_without_the_shell_and_with_how_it_went() {
        let r = replay();
        let calls = updates(&r.out, "tool_call");
        let results = updates(&r.out, "tool_call_update");
        let of = |command: &str| {
            let call = calls
                .iter()
                .find(|c| c["rawInput"]["command"] == command)
                .unwrap_or_else(|| panic!("{command}"));
            let id = &call["toolCallId"];
            let mut done = results.iter().filter(|u| u["toolCallId"] == *id);
            let one = done.next().unwrap();
            assert!(done.next().is_none(), "{command} ended twice");
            one["status"].as_str().unwrap()
        };
        assert_eq!(of("mkdir allowed"), "completed");
        assert_eq!(of("mkdir denied"), "failed");
        assert_eq!(of("touch by-rule.txt"), "completed");
        assert_eq!(of("sleep 60"), "failed");
        assert_eq!(calls.len(), results.len());
    }

    #[test]
    fn a_subagents_work_is_under_its_call_and_its_report_is_the_result() {
        let r = replay();
        let calls = updates(&r.out, "tool_call");
        let task = calls.iter().find(|c| tool_of(c) == "Task").unwrap();
        assert_eq!(task["title"], "Task: helper");
        let id = &task["toolCallId"];
        let nested = |kind| {
            updates(&r.out, kind)
                .into_iter()
                .filter(|u| u["_meta"]["ikenga"]["parentToolUseId"] == *id)
                .count()
        };
        assert_eq!(nested("tool_call"), 1);
        assert_eq!(nested("tool_call_update"), 1);
        assert_eq!(nested("agent_message_chunk"), 1);
        let result = updates(&r.out, "tool_call_update")
            .into_iter()
            .find(|u| u["toolCallId"] == *id)
            .unwrap();
        let report = result["content"][0]["content"]["text"].as_str().unwrap();
        assert!(report.starts_with("TOOL_RESULT"), "{report}");
    }

    #[test]
    fn the_recorded_question_is_asked_and_answered_by_its_id() {
        let r = replay();
        let asked: Vec<(&Value, &Value)> = r
            .requests
            .iter()
            .filter_map(|r| match r {
                Request::Question { questions, asked } => Some((questions, asked)),
                _ => None,
            })
            .collect();
        let [(questions, asked)] = asked[..] else {
            panic!("{asked:?}")
        };
        assert_eq!(questions[0]["question"], "Which colour?");
        assert_eq!(questions[0]["options"][1]["label"], "Green");
        let given = json!({ "Which colour?": "Green", "Another?": "x" });
        assert_eq!(
            answers(asked, given.as_object().unwrap()),
            json!({ "answers": { "colour": { "answers": ["Green"] } } })
        );
        assert_eq!(answers(asked, &Map::new()), json!({ "answers": {} }));
    }

    fn turn(t: &mut Translator, what: &str, thread: &str, status: &str) -> Vec<Out> {
        t.event(&json!({ "method": format!("turn/{what}"), "params": {
            "threadId": thread, "turn": { "id": format!("{thread}-t"), "status": status } } }))
    }

    fn item(t: &mut Translator, what: &str, thread: &str, item: Value) -> Vec<Out> {
        t.event(&json!({ "method": format!("item/{what}"), "params": {
            "threadId": thread, "item": item } }))
    }

    fn helper() -> Value {
        json!({ "type": "subAgentActivity", "id": "c", "kind": "started",
                "agentThreadId": "kid", "agentPath": "/root/kid" })
    }

    #[test]
    fn a_turn_is_over_when_its_subagents_are() {
        let mut t = Translator::new("s", "/w");
        t.prompted();
        turn(&mut t, "started", "s", "inProgress");
        item(&mut t, "completed", "s", helper());
        turn(&mut t, "started", "kid", "inProgress");
        assert_eq!(ends(&turn(&mut t, "completed", "s", "completed")), []);
        let out = turn(&mut t, "completed", "kid", "completed");
        assert_eq!(ends(&out), [TurnEnd::Done]);
        // It works on later: a turn of its own.
        turn(&mut t, "started", "kid", "inProgress");
        // A prompt that is on its way isn't ended by it.
        t.prompted();
        assert_eq!(ends(&turn(&mut t, "completed", "kid", "completed")), []);
        turn(&mut t, "started", "s", "inProgress");
        let out = turn(&mut t, "completed", "s", "completed");
        assert_eq!(ends(&out), [TurnEnd::Done]);
    }

    #[test]
    fn stopping_reaches_what_only_begins_after_it() {
        let mut t = Translator::new("s", "/w");
        t.prompted();
        assert_eq!(t.stop(), []);
        let out = turn(&mut t, "started", "s", "inProgress");
        let stop = |thread: &str| Out::Stop {
            thread: thread.into(),
            turn: format!("{thread}-t"),
        };
        assert_eq!(out, [stop("s")]);
        item(&mut t, "completed", "s", helper());
        assert_eq!(turn(&mut t, "started", "kid", "inProgress"), [stop("kid")]);
        turn(&mut t, "completed", "s", "interrupted");
        assert_eq!(t.take_cut_short(), None);
        // It got to the end before it heard: stopped all the same.
        let out = turn(&mut t, "completed", "kid", "completed");
        assert_eq!(ends(&out), [TurnEnd::Interrupted]);
        let (calls, mut threads) = t.take_cut_short().unwrap();
        threads.sort();
        assert_eq!((calls.len(), threads), (1, vec!["kid".into(), "s".into()]));
        // The next one starts clean.
        t.prompted();
        assert_eq!(turn(&mut t, "started", "s", "inProgress"), []);
        let out = turn(&mut t, "completed", "s", "completed");
        assert_eq!(ends(&out), [TurnEnd::Done]);
        assert_eq!(t.take_cut_short(), None);
    }

    #[test]
    fn a_failed_turn_says_why_and_a_retry_is_told_once() {
        let mut t = Translator::new("s", "/w");
        t.prompted();
        assert_eq!(
            ends(&t.prompt_failed("Refused.")),
            [TurnEnd::Failed("Refused.".into())]
        );
        t.prompted();
        turn(&mut t, "started", "s", "inProgress");
        let retry = json!({ "method": "error", "params": { "threadId": "s", "willRetry": true,
            "error": { "message": "Reconnecting... 1/5", "additionalDetails": "Overloaded" } } });
        let told = t.event(&retry);
        let [Out::Event(DriverEvent::Event(told))] = &told[..] else {
            panic!("{told:?}")
        };
        assert!(told["message"].as_str().unwrap().contains("Overloaded"));
        assert_eq!(t.event(&retry), []);
        let out = t.event(
            &json!({ "method": "turn/completed", "params": { "threadId": "s",
            "turn": { "id": "s-t", "status": "failed", "error": {
                "message": "No key.", "codexErrorInfo": "unauthorized" } } } }),
        );
        let [TurnEnd::Failed(why)] = &ends(&out)[..] else {
            panic!("{out:?}")
        };
        assert!(
            why.starts_with("No key.") && why.contains("codex login"),
            "{why}"
        );
        let refused = json!({ "message": "x", "codexErrorInfo": {
            "httpConnectionFailed": { "httpStatusCode": 401 } } });
        assert!(error_text(&refused).contains("codex login"));
        assert_eq!(error_text(&json!({})), "Codex reported an error.");
    }

    #[test]
    fn a_command_that_goes_on_after_the_turn_is_said_to() {
        let mut t = Translator::new("s", "/w");
        t.prompted();
        turn(&mut t, "started", "s", "inProgress");
        let command = |status: &str| {
            json!({ "type": "commandExecution", "id": "c", "status": status,
                    "command": "/bin/bash -lc 'npm start'", "cwd": "/w" })
        };
        item(&mut t, "started", "s", command("inProgress"));
        t.event(
            &json!({ "method": "item/commandExecution/outputDelta", "params": {
            "threadId": "s", "itemId": "c", "delta": "listening" } }),
        );
        let out = turn(&mut t, "completed", "s", "completed");
        let result = updates(&out, "tool_call_update")[0];
        assert_eq!(result["status"], "completed");
        let text = result["content"][0]["content"]["text"].as_str().unwrap();
        assert!(text.starts_with("listening") && text.contains("still running"));
        assert_eq!(item(&mut t, "completed", "s", command("completed")), []);
    }

    #[test]
    fn where_and_how_a_command_runs_is_part_of_it() {
        let hook = |cwd: &str| {
            Call::from_hook(
                &json!({ "tool_name": "Bash", "tool_use_id": "c", "cwd": cwd,
                "tool_input": { "command": "make it" } }),
            )
        };
        assert_eq!(hook("/w").asked("/w")["command"], "make it");
        assert_eq!(
            hook("/it's").asked("/w")["command"],
            r"cd '/it'\''s' && make it"
        );
        let t = Translator::new("s", "/w");
        let asks = |command: &str, cwd: &str, more: Value| {
            let mut v = json!({ "method": "item/commandExecution/requestApproval", "params": {
                "itemId": "c", "kind": "command", "command": command, "cwd": cwd } });
            for (k, x) in more.as_object().unwrap() {
                v["params"][k] = x.clone();
            }
            let Request::Approval(call, Shape::Decision) = t.request(&v) else {
                unreachable!()
            };
            call
        };
        let seen = hook("/w");
        let same = asks("/bin/bash -lc 'make it'", "/w", json!({}));
        assert!(same.is_shown_by(&seen));
        for other in [
            asks("/bin/bash -lc 'make that'", "/w", json!({})),
            asks("/bin/bash -lc 'make it'", "/elsewhere", json!({})),
            asks("/w/bash -lc 'make it'", "/w", json!({})),
            asks("/usr/bin/python3 -c 'make it'", "/w", json!({})),
            asks(
                "/bin/bash -lc 'make it'",
                "/w",
                json!({ "kind": "writeStdin" }),
            ),
            asks(
                "/bin/bash -lc 'make it'",
                "/w",
                json!({ "networkApprovalContext": { "host": "x" } }),
            ),
        ] {
            assert!(!other.is_shown_by(&seen), "{other:?}");
        }
    }

    #[test]
    fn a_tool_servers_question_finds_its_call() {
        let mut t = Translator::new("s", "/w");
        t.prompted();
        turn(&mut t, "started", "s", "inProgress");
        let call = json!({ "type": "mcpToolCall", "id": "c", "server": "acme", "tool": "write",
            "arguments": { "x": 1 }, "status": "inProgress" });
        item(&mut t, "started", "s", call);
        let asks = |kind: &str, x: u64| {
            t.request(
                &json!({ "method": "mcpServer/elicitation/request", "params": {
                "serverName": "acme", "_meta": { "codex_approval_kind": kind,
                "tool_name": "write", "tool_params": { "x": x } } } }),
            )
        };
        let Request::Approval(found, Shape::Elicitation) = asks("mcp_tool_call", 1) else {
            unreachable!()
        };
        assert_eq!(
            (found.id.as_str(), found.tool.as_str()),
            ("c", "mcp__acme__write")
        );
        let Request::Approval(other, _) = asks("mcp_tool_call", 2) else {
            unreachable!()
        };
        assert_eq!(other.id, "");
        // The server itself wanting something typed: nobody is shown that.
        assert_eq!(asks("form", 1), Request::Unknown);
        assert_eq!(
            t.request(&json!({ "method": "item/tool/call" })),
            Request::Unknown
        );
    }

    #[test]
    fn a_plan_and_an_unknown_item_are_shown() {
        let mut t = Translator::new("s", "/w");
        let out = t.event(&json!({ "method": "turn/plan/updated", "params": { "threadId": "s",
            "plan": [{ "step": "a", "status": "inProgress" }, { "step": "b", "status": "pending" }] } }));
        let plan = updates(&out, "plan")[0];
        assert_eq!(plan["entries"][0]["status"], "in_progress");
        let new = json!({ "type": "hologram", "id": "h" });
        assert_eq!(item(&mut t, "started", "s", new.clone()), []);
        let out = item(&mut t, "completed", "s", new);
        let [Out::Event(DriverEvent::Event(v))] = &out[..] else {
            panic!("{out:?}")
        };
        assert_eq!(v["engine_type"], "hologram");
    }

    #[test]
    fn thinking_is_shown_once() {
        let mut t = Translator::new("s", "/w");
        let thought = |id: &str| json!({ "type": "reasoning", "id": id, "summary": ["one", "two"], "content": [] });
        let whole = item(&mut t, "completed", "s", thought("a"));
        assert_eq!(
            updates(&whole, "agent_thought_chunk")[0]["content"]["text"],
            "one\n\ntwo"
        );
        t.event(
            &json!({ "method": "item/reasoning/summaryTextDelta", "params": {
            "threadId": "s", "itemId": "b", "delta": "one" } }),
        );
        assert_eq!(item(&mut t, "completed", "s", thought("b")), []);
    }
}
