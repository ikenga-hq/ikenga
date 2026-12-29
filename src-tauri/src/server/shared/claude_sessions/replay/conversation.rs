//! The same for one of Ikenga's own conversations, with any engine: from the log that its host
//! writes (`session_host::log`, docs/chat/spec.md §6.3) instead of from the engine's record.
//!
//! The log is only read. Opening it for a conversation cuts off half a line or begins a new one;
//! this does neither. What the host knows and an engine's record doesn't is who was asked, who
//! answered and when.

use std::borrow::Cow;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    act, clip, in_texts, is_denied_text, next_line, words, Act, After, By, Detail, Entry,
    FileChange, FoundIn, Page, Part, Record, Text, What, ENTRIES, KEPT_DAYS, NOT_THERE, PIECE,
    SHORT,
};

/// Nothing of these is a step: the queue and what the engine offers.
const SILENT: [&str; 8] = [
    "agent_thought_chunk",
    "available_commands_update",
    "config_option_update",
    "file",
    "prompt_queued",
    "prompt_unqueued",
    "session_info_update",
    "usage_update",
];

/// The log, and which one it is: another begins anew.
struct Log {
    record: Record,
    epoch: String,
    /// Where the first event begins.
    first: u64,
    size: u64,
}

/// `None`: there is none. Not one that is a link: the host makes none.
fn look(path: &Path) -> Result<Option<Log>, String> {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let record = Record::File(PathBuf::from(path));
    let mut bytes = Vec::new();
    let first = next_line(&mut record.opened(0).map_err(words)?, &mut bytes).map_err(words)?;
    let head: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    Ok(match (first, head["epoch"].as_str()) {
        (Some(first), Some(epoch)) => Some(Log {
            epoch: epoch.to_string(),
            first,
            size: meta.len(),
            record,
        }),
        _ => None,
    })
}

struct Event {
    at: Option<String>,
    of: Value,
}

impl Event {
    fn read(bytes: &[u8]) -> Self {
        let mut line: Value = serde_json::from_slice(bytes).unwrap_or_default();
        let time = line["time"].as_i64();
        Event {
            at: time
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
            of: line["event"].take(),
        }
    }

    fn text(&self, field: &str) -> &str {
        self.of[field].as_str().unwrap_or_default()
    }

    fn kind(&self) -> &str {
        match self.text("sessionUpdate") {
            "" => self.text("type"),
            update => update,
        }
    }

    /// The call of the agent whose doing this is, if it isn't the conversation's own.
    fn parent(&self) -> Option<&str> {
        self.of["_meta"]["ikenga"]["parentToolUseId"].as_str()
    }

    fn call(&self) -> &str {
        self.text("toolCallId")
    }

    fn is_over(&self) -> bool {
        matches!(self.text("status"), "completed" | "failed")
    }

    fn list(&self, field: &str) -> impl Iterator<Item = &Value> {
        self.of[field].as_array().into_iter().flatten()
    }

    /// What a tool gave back.
    fn output(&self) -> Option<String> {
        let texts: Vec<Cow<'_, str>> = self
            .list("content")
            .filter(|c| c["type"] == "content")
            .map(|c| &c["content"])
            .map(|c| match (c["type"].as_str(), c["text"].as_str()) {
                (Some("text"), text) => text.unwrap_or_default().into(),
                (kind, _) => format!("[{}]", kind.unwrap_or("?")).into(),
            })
            .collect();
        (!texts.is_empty()).then(|| texts.join("\n"))
    }

    fn diffs(&self) -> impl Iterator<Item = &Value> {
        self.list("content").filter(|c| c["type"] == "diff")
    }

    fn said(&self) -> &str {
        self.of["content"]["text"].as_str().unwrap_or_default()
    }

    /// What the person wrote, and the names of what they sent along.
    fn written(&self) -> (String, Vec<String>) {
        let texts: Vec<&str> = self
            .list("content")
            .filter_map(|b| b["text"].as_str())
            .collect();
        let files = self.list("content").filter(|b| b["type"] == "attachment");
        let names = files
            .filter_map(|b| b["name"].as_str())
            .map(|n| clip(n, SHORT));
        (texts.join("\n"), names.collect())
    }
}

fn by(v: &Value) -> Option<By> {
    v.is_object().then(|| By {
        name: v["name"].as_str().map(|n| clip(n, 120)),
        // What was written before Ikenga noted that. `operator` is the server's own token, at the
        // computer itself: what is relayed for a member never is (`DaemonAccess::child_ctx`).
        owner: v["owner"]
            .as_bool()
            .or((v["via"] == "operator").then_some(true)),
    })
}

fn act_of(name: &str, kind: &str) -> Act {
    match (act(name), kind) {
        (Act::Other, "read") => Act::Read,
        (Act::Other, "edit" | "delete" | "move") => Act::Edit,
        (Act::Other, "execute") => Act::Run,
        (Act::Other, "search") => Act::Search,
        (Act::Other, "fetch") => Act::Web,
        (act, _) => act,
    }
}

/// What a call is about, in one line.
fn target(act: Act, e: &Event) -> String {
    let input = &e.of["rawInput"];
    let first: &[&str] = match act {
        Act::Agent => &["description", "prompt"],
        Act::Search => &["pattern", "query", "path"],
        Act::Web => &["url", "query"],
        _ => &["command", "file_path", "notebook_path", "path", "filePath"],
    };
    let one = |f: &&str| match &input[*f] {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        // Codex can have a command as its words.
        Value::Array(all) if *f == "command" => Some(
            all.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" "),
        ),
        _ => None,
    };
    let any = || {
        let mut all = input.as_object().into_iter().flatten();
        all.find_map(|(_, v)| v.as_str().map(String::from))
    };
    let path = || e.diffs().find_map(|d| d["path"].as_str().map(String::from));
    clip(
        &first
            .iter()
            .find_map(one)
            .or_else(path)
            .or_else(any)
            .unwrap_or_default(),
        SHORT,
    )
}

/// How many lines come and go from `old` to `new`, by the shortest way there. `None`: they have
/// too little in common to say.
fn changed(old: &str, new: &str) -> Option<(u32, u32)> {
    const FAR: usize = 2_000;
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let same = a.iter().zip(&b).take_while(|(a, b)| a == b).count();
    let (a, b) = (&a[same..], &b[same..]);
    let same = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&a[..a.len() - same], &b[..b.len() - same]);
    let (n, m) = (a.len() as isize, b.len() as isize);
    let steps = if a.is_empty() || b.is_empty() {
        a.len() + b.len()
    } else {
        // Myers: how far one gets on each diagonal with `d` lines gone or new.
        let most = (a.len() + b.len()).min(FAR);
        let mid = most as isize + 1;
        let mut far = vec![0isize; 2 * most + 3];
        (0..=most as isize).find(|d| {
            (-d..=*d).step_by(2).any(|k| {
                let at = (mid + k) as usize;
                let down = k == -d || (k != *d && far[at - 1] < far[at + 1]);
                let mut x = if down { far[at + 1] } else { far[at - 1] + 1 };
                while x < n && x - k < m && x - k >= 0 && a[x as usize] == b[(x - k) as usize] {
                    x += 1;
                }
                far[at] = x;
                x >= n && x - k >= m
            })
        })? as usize
    };
    let added = (steps as isize + m - n) / 2;
    Some((added as u32, (steps as isize - added) as u32))
}

/// What there is to see in an event.
fn what(e: &Event) -> Option<What> {
    let id = |field: &str| clip(e.text(field), 200);
    let line = |field: &str| clip(e.text(field), SHORT);
    let parent = e.parent().map(|p| clip(p, 200));
    Some(match e.kind() {
        "turn_started" => What::Turn {
            mode: e.of["mode"].as_str().map(|m| clip(m, 60)),
        },
        "turn_ended" => What::Ended {
            reason: line("reason"),
            text: line("error"),
            cost: e.of["cost_total_usd"].as_f64(),
        },
        "user_message" => {
            let (text, files) = e.written();
            What::Wrote {
                text: clip(&text, SHORT),
                files: files.len() as u32,
                by: by(&e.of["from"]),
            }
        }
        "agent_message_chunk" => What::Piece {
            text: clip(e.said(), SHORT),
            message: e.of["messageId"].as_str().map(|m| clip(m, 200)),
            parent,
        },
        "tool_call" => {
            let name = e.of["_meta"]["ikenga"]["toolName"]
                .as_str()
                .unwrap_or_default();
            let act = act_of(name, e.text("kind"));
            let (mut added, mut removed) = (0, 0);
            for d in e.diffs() {
                let (old, new) = (d["oldText"].as_str(), d["newText"].as_str());
                let n = changed(old.unwrap_or_default(), new.unwrap_or_default());
                added += n.unwrap_or_default().0;
                removed += n.unwrap_or_default().1;
            }
            What::Call {
                id: id("toolCallId"),
                name: clip(
                    if name.is_empty() {
                        e.text("title")
                    } else {
                        name
                    },
                    120,
                ),
                act,
                target: target(act, e),
                note: clip(
                    e.of["rawInput"]["description"].as_str().unwrap_or_default(),
                    SHORT,
                ),
                added,
                removed,
                parent,
            }
        }
        "tool_call_update" if e.is_over() => {
            let ok = e.text("status") == "completed";
            let said = if ok { None } else { e.output() }.unwrap_or_default();
            let exit = super::exit_code(&said);
            What::Result {
                id: id("toolCallId"),
                ok,
                denied: is_denied_text(&said),
                exit,
                added: 0,
                removed: 0,
                files: 0,
                why: super::why(&said, exit),
                agent: None,
            }
        }
        // More of what it was given, for one that began without.
        "tool_call_update" if e.of["rawInput"].is_object() => What::Given {
            id: id("toolCallId"),
            target: target(act_of("", e.text("kind")), e),
        },
        "tool_call_update" => return None,
        "ask_opened" => What::Asked {
            id: id("request_id"),
            call: id("tool_call_id"),
            name: clip(e.text("tool"), 120),
        },
        "question_opened" => What::Question {
            id: id("request_id"),
            text: clip(
                e.list("questions")
                    .find_map(|q| q["question"].as_str())
                    .unwrap_or_default(),
                SHORT,
            ),
        },
        "ask_resolved" | "question_resolved" => What::Answered {
            id: id("request_id"),
            outcome: line("outcome"),
            by: by(&e.of["by"]),
        },
        "terminal_opened" => What::Terminal {
            by: by(&e.of["by"]),
        },
        "terminal_closed" => What::Back {
            reason: line("reason"),
        },
        "current_mode_update" => What::Mode {
            mode: clip(e.text("currentModeId"), 60),
        },
        "notice" => What::Notice {
            code: line("code"),
            text: line("message"),
        },
        "engine_changed" => What::Notice {
            code: "engine_changed".into(),
            text: line("message"),
        },
        "plan" => What::Notice {
            code: "plan".into(),
            text: String::new(),
        },
        kind if SILENT.contains(&kind) => return None,
        "unsupported" => What::Other {
            name: clip(e.text("engine_type"), 60),
        },
        "" => What::Other {
            name: "damaged".into(),
        },
        other => What::Other {
            name: clip(other, 60),
        },
    })
}

/// Goes through the lines from `at` on, as long as `each` says so. Ends before half a line.
fn through(log: &Log, at: u64, mut each: impl FnMut(u64, Event) -> bool) -> Result<u64, String> {
    let mut read = log.record.opened(at).map_err(words)?;
    let (mut next, mut bytes) = (at, Vec::new());
    while let Some(n) = next_line(&mut read, &mut bytes).map_err(words)? {
        let here = next;
        next += n;
        if !each(here, Event::read(&bytes)) {
            break;
        }
    }
    Ok(next)
}

/// The next entries of the log at `path`, from `from` on.
pub fn page(path: &Path, from: u64) -> Result<Page, String> {
    page_of(path, from, PIECE)
}

pub(super) fn page_of(path: &Path, from: u64, piece: u64) -> Result<Page, String> {
    let mut page = Page {
        status: "gone",
        entries: Vec::new(),
        next: 0,
        size: 0,
        restarted: false,
        begins_later: false,
        kept_days: KEPT_DAYS,
        epoch: None,
        model: None,
        cost: None,
    };
    let Some(log) = look(path)? else {
        return Ok(page);
    };
    page.status = "ok";
    page.restarted = from > log.size || (from > 0 && !log.record.has_line_at(from));
    let from = if page.restarted { 0 } else { from };
    let begin = from.max(log.first);
    let (entries, model) = (&mut page.entries, &mut page.model);
    page.next = through(&log, begin, |off, e| {
        if let Some(name) = e.of["model"].as_str().filter(|_| e.parent().is_none()) {
            *model = Some(clip(name, 120));
        }
        if let Some(what) = what(&e) {
            let at = e.at;
            entries.push(Entry {
                off,
                part: 0,
                at,
                what,
            });
        }
        off - begin < piece && entries.len() < ENTRIES
    })?;
    page.size = log.size.max(page.next);
    page.epoch = Some(log.epoch);
    Ok(page)
}

/// Whether this ends a message that `speaker` was saying: an agent, by the call that began it, or
/// the conversation's own engine. See `Entries` in `src/shell/replay/model.ts`, which puts the
/// pieces together by the same rule.
fn ends(what: &What, speaker: Option<&str>) -> bool {
    match what {
        What::Result { .. }
        | What::Given { .. }
        | What::Answered { .. }
        | What::Back { .. } => false,
        What::Call { parent, .. } | What::Piece { parent, .. } => parent.as_deref() == speaker,
        _ => speaker.is_none(),
    }
}

/// The step at `off`. `result`: where the last of it is, if that is known. `from`: where in its
/// longest text to begin.
pub fn detail(path: &Path, off: u64, result: Option<u64>, from: usize) -> Result<Detail, String> {
    let log = look(path)?.ok_or("This conversation's log isn't there any more.")?;
    if off < log.first || !log.record.has_line_at(off) {
        return Err("This conversation's log is another now.".into());
    }
    let mut out = Detail::default();
    let mut first = None;
    through(&log, off, |_, e| {
        first = Some(e);
        false
    })?;
    let e = first.ok_or(NOT_THERE)?;
    match e.kind() {
        "user_message" => {
            let (text, files) = e.written();
            out.text = Text::new(&text, from);
            out.sent = files;
        }
        "agent_message_chunk" => {
            let (mut text, message) = (String::new(), e.of["messageId"].clone());
            let speaker = e.parent().map(String::from);
            let speaker = speaker.as_deref();
            through(&log, off, |_, e| match what(&e) {
                Some(What::Piece { .. })
                    if e.of["messageId"] == message && e.parent() == speaker =>
                {
                    text.push_str(e.said());
                    true
                }
                Some(other) => !ends(&other, speaker),
                None => true,
            })?;
            out.text = Text::new(text.trim(), from);
        }
        "tool_call" => call(&log, off, result, &e, from, &mut out)?,
        "question_opened" => {
            let asked: Vec<String> = e.list("questions").map(question).collect();
            out.text = Text::new(&asked.join("\n\n"), 0);
            if let Some(at) = result.filter(|at| log.record.has_line_at(*at)) {
                through(&log, at, |_, e| {
                    let answers = e.of["answers"].as_object().into_iter().flatten();
                    let said: Vec<&str> = answers.filter_map(|(_, a)| a.as_str()).collect();
                    out.output = Text::new(&said.join("\n"), 0);
                    false
                })?;
            }
        }
        "plan" => {
            let lines = e.list("entries").map(|p| {
                let mark = match p["status"].as_str() {
                    Some("completed") => "✓",
                    Some("in_progress") => "▸",
                    _ => "·",
                };
                format!("{mark} {}", p["content"].as_str().unwrap_or_default())
            });
            out.text = Text::new(&lines.collect::<Vec<_>>().join("\n"), 0);
        }
        _ => {
            let said = ["message", "error"].map(|f| e.text(f)).concat();
            out.text = Text::new(&said, 0);
        }
    }
    Ok(out)
}

fn question(q: &Value) -> String {
    let mut text = q["question"].as_str().unwrap_or_default().to_string();
    for o in q["options"].as_array().into_iter().flatten() {
        let (label, more) = (o["label"].as_str(), o["description"].as_str());
        text.push_str("\n  ");
        text.push_str(label.unwrap_or_default());
        if let Some(more) = more.filter(|m| !m.is_empty()) {
            text.push_str(": ");
            text.push_str(more);
        }
    }
    text
}

/// A call, and what came of it: that can stand in several events, with others between.
fn call(
    log: &Log,
    off: u64,
    result: Option<u64>,
    first: &Event,
    from: usize,
    out: &mut Detail,
) -> Result<(), String> {
    let id = first.call().to_string();
    let name = first.of["_meta"]["ikenga"]["toolName"]
        .as_str()
        .unwrap_or_default();
    let act = act_of(name, first.text("kind"));
    let mut input = first.of["rawInput"].clone();
    let (mut files, mut output) = (Vec::new(), None);
    // What was cut off is said, as the log itself has no more.
    let mut cut = false;
    through(log, off, |at, e| {
        if e.call() == id {
            if e.of["rawInput"].is_object() {
                input = e.of["rawInput"].clone();
            }
            let diffs: Vec<FileChange> = e.diffs().map(file).collect();
            if !diffs.is_empty() {
                files = diffs;
            }
            output = e.output().or(output.take());
            cut |= e.of["_meta"]["ikenga"]["truncated"] == true;
            if e.is_over() && result.is_none_or(|r| at >= r) {
                return false;
            }
        }
        at - off < PIECE
    })?;
    if act == Act::Run {
        out.text = Text::new(&target_whole(&input), 0);
    } else if input.is_object() && act != Act::Read && files.is_empty() {
        let all = serde_json::to_string_pretty(&input).unwrap_or_default();
        out.input = Text::new(&all, 0);
    }
    out.output = Text::new(&output.unwrap_or_default(), from);
    out.files = files;
    out.cut = cut;
    Ok(())
}

/// The host cuts each text to this, and doesn't always say so.
const CUT: usize = crate::server::shared::session_host::claude::MAX_FIELD_BYTES - 4;

/// The files as the edit at `off` left them. Of a file that was there before, the log has only
/// what changed. A text that may have been cut isn't given out as all of a file.
pub fn after(path: &Path, off: u64) -> Result<Vec<After>, String> {
    let log = look(path)?.ok_or("This conversation's log isn't there any more.")?;
    if off < log.first || !log.record.has_line_at(off) {
        return Err("This conversation's log is another now.".into());
    }
    let mut files = Vec::new();
    let mut id = None;
    // As `call` does: an engine can name the change after the call.
    through(&log, off, |at, e| {
        if id.is_none() && e.kind() != "tool_call" {
            return false;
        }
        if id.get_or_insert_with(|| e.call().to_string()).as_str() == e.call() {
            let named: Vec<After> = e.diffs().map(left).collect();
            if !named.is_empty() {
                files = named;
            }
            if e.is_over() {
                return false;
            }
        }
        at - off < PIECE
    })?;
    Ok(files)
}

fn left(d: &Value) -> After {
    let text = |f: &str| d[f].as_str().map(String::from);
    let (was, is) = (text("oldText"), text("newText").unwrap_or_default());
    let cut = is.len() >= CUT || was.as_ref().is_some_and(|w| w.len() >= CUT);
    let mut after = After {
        path: text("path").unwrap_or_default(),
        ..After::default()
    };
    match was {
        _ if cut => {}
        None => after.whole = Some(is),
        Some(was) => after.parts.push(Part { was, is }),
    }
    after
}

fn target_whole(input: &Value) -> String {
    match &input["command"] {
        Value::Array(all) => all
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        one => one.as_str().unwrap_or_default().to_string(),
    }
}

/// The engine says what a file was and is, not in which line.
fn file(d: &Value) -> FileChange {
    FileChange {
        path: clip(d["path"].as_str().unwrap_or_default(), SHORT * 10),
        hunks: Vec::new(),
        clipped: false,
        was: d["oldText"].as_str().map(String::from),
        is: Some(d["newText"].as_str().unwrap_or_default().to_string()),
    }
}

/// In which lines of the log `text` stands, whatever the case. A message in pieces is looked
/// through as one.
pub fn search(path: &Path, text: &str, from: u64) -> Result<FoundIn, String> {
    let log = look(path)?.ok_or(NOT_THERE)?;
    let mut found = FoundIn {
        lines: Vec::new(),
        next: log.size,
        size: log.size,
    };
    let text = text.trim().to_lowercase();
    if text.is_empty() || (from > 0 && !log.record.has_line_at(from)) {
        return Ok(found);
    }
    let has = |t: &str| t.to_lowercase().contains(&text);
    let begin = from.max(log.first);
    // The message that goes on, of each that speaks: which, where it begins and what of it there
    // is.
    type Said = (Value, u64, String);
    let mut open: Vec<(Option<String>, Said)> = Vec::new();
    let lines = &mut found.lines;
    // Once for each message, when all of it is there: it can have tens of thousands of pieces.
    let whole = |(_, at, said): Said, lines: &mut Vec<u64>| {
        if has(&said) {
            lines.push(at);
        }
    };
    found.next = through(&log, begin, |off, e| {
        let what = what(&e);
        if let Some(What::Piece { parent, .. }) = &what {
            let message = &e.of["messageId"];
            match open.iter_mut().find(|(speaker, _)| speaker == parent) {
                Some((_, (of, _, said))) if of == message => said.push_str(e.said()),
                Some((_, last)) => {
                    let new = (message.clone(), off, e.said().to_string());
                    whole(std::mem::replace(last, new), lines);
                }
                None => {
                    let new = (message.clone(), off, e.said().to_string());
                    open.push((parent.clone(), new));
                }
            }
        } else if let Some(what) = &what {
            while let Some(i) = open.iter().position(|(s, _)| ends(what, s.as_deref())) {
                whole(open.swap_remove(i).1, lines);
            }
            let of = [
                "content",
                "rawInput",
                "questions",
                "answers",
                "message",
                "error",
            ];
            if of.iter().any(|f| in_texts(&e.of[*f], &has)) {
                lines.push(off);
            }
        }
        off - begin < PIECE
    })?;
    for (_, said) in open {
        whole(said, lines);
    }
    lines.sort_unstable();
    found.size = found.size.max(found.next);
    Ok(found)
}

#[cfg(test)]
#[path = "conversation_tests.rs"]
mod tests;
