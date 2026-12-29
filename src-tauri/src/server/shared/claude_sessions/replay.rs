//! What Claude did in a session, step by step, from its own record on disk.
//!
//! A record can be hundreds of megabytes, with single lines of more than one. So this never
//! hands over a file: [`page`] goes through the next piece of it and answers with one short entry
//! for each step, and [`detail`] reads the one or two lines of the step that is looked at. An
//! entry is known by where its line begins, so nothing is kept here between two calls, and a
//! record that grows is read on from where it was left.
//!
//! What stands in a record is anybody's text: a page Claude fetched, a file, what a command
//! printed. It is handed over as text, clipped, and nothing in it is followed: no path is looked
//! up, no address asked, no picture sent along.
//!
//! What a newer Claude Code writes and this doesn't know is passed over, or named by its kind
//! where it stands in a message.

use std::borrow::Cow;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;

pub mod conversation;

use super::check_session_id;
use super::wsl_record::{self, InWsl, WslRecord};
use crate::server::shared::win_path::leads_away;

/// So much of a record is gone through in one call.
const PIECE: u64 = 24 * 1024 * 1024;
const ENTRIES: usize = 4_000;
/// A line longer than this isn't one of a step anybody could look at.
const LINE: u64 = 64 * 1024 * 1024;
/// Of a text in the list.
const SHORT: usize = 300;
/// Of a text that is looked at; more of it on demand.
const LONG: usize = 200_000;
const DIFF_LINES: usize = 5_000;

/// Claude Code's own, if nobody set another.
pub(super) const KEPT_DAYS: u64 = 30;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    /// `ok` | `gone`: there is no record of it | `elsewhere`: it leads out of Claude's folder |
    /// `unusual`: there is none, and Claude was told to keep them in another folder | what
    /// [`wsl_record::Not::status`] says for a session in WSL.
    pub status: &'static str,
    pub entries: Vec<Entry>,
    /// Where to go on, and how long the record is now.
    pub next: u64,
    pub size: u64,
    /// The record is another than the one that was read before: all of it begins anew.
    pub restarted: bool,
    /// It goes on from something that isn't in it.
    pub begins_later: bool,
    /// For so many days Claude Code keeps a record.
    pub kept_days: u64,
    /// Of a conversation's log: another one is another log, wherever one is in it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<String>,
    /// The model that was last at work in this piece, by its own name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// What all of it had cost by then, in dollars. Newer versions of Claude Code note that now
    /// and then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Where its line begins, and which part of the message it is.
    pub off: u64,
    pub part: u32,
    pub at: Option<String>,
    #[serde(flatten)]
    pub what: What,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum What {
    /// What the person wrote.
    You {
        text: String,
        pictures: u32,
    },
    /// `/compact` and the like.
    Command {
        text: String,
    },
    /// What Claude said. `done`: with that it stopped.
    Said {
        text: String,
        done: bool,
    },
    Tool {
        id: String,
        name: String,
        act: Act,
        /// The file, the command, what was looked for.
        target: String,
        /// Its own words for it.
        note: String,
    },
    /// What came of a tool, by its id.
    Result {
        id: String,
        ok: bool,
        denied: bool,
        exit: Option<i64>,
        added: u32,
        removed: u32,
        /// Files a command is known to have changed.
        files: u32,
        /// The first words of what went wrong.
        why: String,
        /// The agent that was at work, by what Claude Code calls it.
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
    },
    /// `compacted` | `interrupted` | `task`: something in the background reported.
    Mark {
        what: &'static str,
    },
    /// A part of a message that this Ikenga doesn't know.
    Other {
        name: String,
    },

    // From here on only in a conversation's log.
    /// The engine began to work. `mode`: how much it may do without asking.
    Turn {
        mode: Option<String>,
    },
    /// `end_turn` | `cancelled` | `error` | `interrupted` | `expired`
    /// `cost`: of the whole conversation up to there, in dollars, if the engine said.
    Ended {
        reason: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cost: Option<f64>,
    },
    /// What the person wrote, and how many files came with it.
    Wrote {
        text: String,
        files: u32,
        by: Option<By>,
    },
    /// A piece of what the engine said. Those of one message follow each other.
    Piece {
        text: String,
        message: Option<String>,
        /// The call of the agent that says it, if it isn't the conversation's own.
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// Like `Tool`, with the lines an edit is about. `parent`: the call of the agent that does it.
    Call {
        id: String,
        name: String,
        act: Act,
        target: String,
        note: String,
        added: u32,
        removed: u32,
        parent: Option<String>,
    },
    /// What a call is about, said later.
    Given {
        id: String,
        target: String,
    },
    /// Somebody has to allow the call `call`.
    Asked {
        id: String,
        call: String,
        name: String,
    },
    Question {
        id: String,
        text: String,
    },
    /// `allowed` | `denied` | `answered`, or why nobody did: `cancelled` | `interrupted` |
    /// `expired`.
    Answered {
        id: String,
        outcome: String,
        by: Option<By>,
    },
    /// It went on in a terminal, and came back. What was said there isn't in the log.
    Terminal {
        by: Option<By>,
    },
    Back {
        reason: String,
    },
    Mode {
        mode: String,
    },
    /// A sentence of Ikenga's own.
    Notice {
        code: String,
        text: String,
    },
}

/// Who did something. `owner`: the one whose conversation it is, or somebody it is shared with;
/// `None`: the log doesn't say.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct By {
    /// Of the device.
    pub name: Option<String>,
    pub owner: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Act {
    Read,
    Edit,
    Run,
    Search,
    Web,
    Agent,
    Other,
}

fn act(name: &str) -> Act {
    match name {
        "Read" => Act::Read,
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => Act::Edit,
        "Bash" | "PowerShell" => Act::Run,
        "Glob" | "Grep" => Act::Search,
        "WebFetch" | "WebSearch" => Act::Web,
        "Task" | "Agent" => Act::Agent,
        _ => Act::Other,
    }
}

// ─── the record ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line<'a> {
    #[serde(borrow, rename = "type")]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    subtype: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow)]
    parent_uuid: Option<Cow<'a, str>>,
    #[serde(default)]
    is_sidechain: bool,
    /// In a `cost-state` line: of all of it so far.
    #[serde(rename = "totalCostUSD")]
    total_cost_usd: Option<f64>,
    #[serde(default)]
    is_meta: bool,
    #[serde(default)]
    is_compact_summary: bool,
    #[serde(borrow)]
    tool_denial_kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    message: Option<&'a RawValue>,
    #[serde(borrow)]
    tool_use_result: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    content: Option<&'a RawValue>,
    #[serde(borrow)]
    stop_reason: Option<Cow<'a, str>>,
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, rename = "type")]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    input: Option<&'a RawValue>,
    #[serde(borrow)]
    tool_use_id: Option<Cow<'a, str>>,
    is_error: Option<bool>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
struct Hunk<'a> {
    old_start: u64,
    new_start: u64,
    #[serde(borrow)]
    lines: Vec<Cow<'a, str>>,
}

/// What a tool told Claude Code, beside what the model was given.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Told<'a> {
    #[serde(borrow, rename = "type")]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    file_path: Option<Cow<'a, str>>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
    #[serde(borrow)]
    structured_patch: Option<Vec<Hunk<'a>>>,
    #[serde(borrow)]
    original_file: Option<&'a RawValue>,
    #[serde(borrow)]
    old_string: Option<Cow<'a, str>>,
    #[serde(borrow)]
    new_string: Option<Cow<'a, str>>,
    replace_all: bool,
    #[serde(borrow)]
    agent_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    stdout: Option<Cow<'a, str>>,
    #[serde(borrow)]
    stderr: Option<Cow<'a, str>>,
    interrupted: bool,
    #[serde(borrow)]
    file: Option<&'a RawValue>,
    #[serde(borrow)]
    bash_edit_diff: Option<ByCommand<'a>>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ByCommand<'a> {
    #[serde(borrow)]
    files: Vec<Changed<'a>>,
    more_files: u32,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Changed<'a> {
    #[serde(borrow)]
    file_path: Cow<'a, str>,
    #[serde(borrow)]
    hunks: Vec<Hunk<'a>>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReadFile<'a> {
    #[serde(borrow)]
    content: Option<Cow<'a, str>>,
    start_line: Option<u64>,
    #[serde(borrow)]
    base64: Option<&'a RawValue>,
}

/// `None` where it isn't what it is taken for: another version may have it another way.
fn as_<'a, T: Deserialize<'a>>(raw: Option<&'a RawValue>) -> Option<T> {
    serde_json::from_str(raw?.get()).ok()
}

fn told<'a>(line: &Line<'a>) -> Told<'a> {
    as_(line.tool_use_result).unwrap_or_default()
}

/// The parts of a message: a list, or a text alone.
enum Content<'a> {
    Text(Cow<'a, str>),
    Blocks(Vec<Block<'a>>),
}

fn content(raw: Option<&RawValue>) -> Content<'_> {
    let Some(raw) = raw else {
        return Content::Blocks(Vec::new());
    };
    if raw.get().starts_with('"') {
        return Content::Text(as_(Some(raw)).unwrap_or_default());
    }
    // One by one, so that a strange one doesn't hide the others.
    let all: Vec<&RawValue> = as_(Some(raw)).unwrap_or_default();
    Content::Blocks(all.into_iter().filter_map(|b| as_(Some(b))).collect())
}

/// The text a tool gave back, and how many pictures came with it.
fn text_of(raw: Option<&RawValue>) -> (String, u32) {
    match content(raw) {
        Content::Text(t) => (t.into_owned(), 0),
        Content::Blocks(all) => {
            let texts: Vec<&str> = all.iter().filter_map(|b| b.text.as_deref()).collect();
            (texts.join("\n"), count(&all, "image"))
        }
    }
}

fn count(all: &[Block<'_>], kind: &str) -> u32 {
    all.iter()
        .filter(|b| b.kind.as_deref() == Some(kind))
        .count() as u32
}

fn clip(text: &str, most: usize) -> String {
    match text.char_indices().nth(most) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

/// What a person wrote, without what Claude Code puts beside it for the model.
fn without_reminders(text: &str) -> String {
    const OPEN: &str = "<system-reminder";
    const SHUT: &str = "</system-reminder>";
    let mut left = String::new();
    let mut rest = text;
    while let Some(i) = rest.find(OPEN) {
        left.push_str(&rest[..i]);
        rest = match rest[i..].find(SHUT) {
            Some(end) => &rest[i + end + SHUT.len()..],
            None => "",
        };
    }
    left.push_str(rest);
    left.trim().to_string()
}

fn between<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let rest = &text[text.find(&open)? + open.len()..];
    Some(rest[..rest.find(&format!("</{tag}>"))?].trim())
}

/// A text of the `user` that isn't what a tool gave back.
fn by_the_person(text: &str, pictures: u32) -> Option<What> {
    let text = without_reminders(text);
    if let Some(name) = between(&text, "command-name") {
        let args = between(&text, "command-args").unwrap_or_default();
        return Some(What::Command {
            text: clip(format!("{name} {args}").trim(), SHORT),
        });
    }
    for (begins, what) in [
        ("[Request interrupted by user", "interrupted"),
        ("<task-notification>", "task"),
    ] {
        if text.starts_with(begins) {
            return Some(What::Mark { what });
        }
    }
    let aside = ["<local-command-stdout>", "<local-command-stderr>", "<bash-"];
    if aside.iter().any(|a| text.starts_with(a)) || (text.is_empty() && pictures == 0) {
        return None;
    }
    Some(What::You {
        text: clip(&text, SHORT),
        pictures,
    })
}

fn tool(b: &Block<'_>) -> What {
    let name = b.name.as_deref().unwrap_or_default();
    let input: Value = as_(b.input).unwrap_or_default();
    let field = |all: &[&str]| {
        let found = all.iter().find_map(|f| input[*f].as_str());
        clip(found.unwrap_or_default(), SHORT)
    };
    let act = act(name);
    let target = match act {
        Act::Read | Act::Edit => field(&["file_path", "notebook_path", "path"]),
        Act::Run => field(&["command"]),
        Act::Search => field(&["pattern", "query"]),
        Act::Web => field(&["url", "query"]),
        Act::Agent => field(&["description", "prompt"]),
        // The first text it was given: what that is differs from tool to tool.
        Act::Other => {
            let mut all = input.as_object().into_iter().flatten();
            clip(all.find_map(|(_, v)| v.as_str()).unwrap_or_default(), SHORT)
        }
    };
    What::Tool {
        id: b.id.as_deref().unwrap_or_default().into(),
        name: clip(name, 120),
        act,
        target,
        note: match act {
            Act::Run => field(&["description"]),
            _ => String::new(),
        },
    }
}

fn changed_lines<'a>(hunks: impl IntoIterator<Item = &'a Hunk<'a>>) -> (u32, u32) {
    let mut n = (0, 0);
    for line in hunks.into_iter().flat_map(|h| &h.lines) {
        match line.as_bytes().first() {
            Some(b'+') => n.0 += 1,
            Some(b'-') => n.1 += 1,
            _ => {}
        }
    }
    n
}

fn is_denied(line: &Line<'_>, said: &str) -> bool {
    line.tool_denial_kind.is_some() || is_denied_text(said)
}

fn is_denied_text(said: &str) -> bool {
    said.starts_with("The user doesn't want to")
}

fn exit_code(said: &str) -> Option<i64> {
    let rest = said.strip_prefix("Exit code ")?;
    rest.split_whitespace().next()?.parse().ok()
}

/// The first words of what went wrong.
fn why(said: &str, exit: Option<i64>) -> String {
    let mut words = said.lines().map(str::trim).filter(|l| !l.is_empty());
    let first = match exit {
        Some(_) => words.nth(1),
        None => words.next(),
    };
    clip(first.unwrap_or_default(), SHORT)
}

fn result(line: &Line<'_>, b: &Block<'_>) -> What {
    let told = told(line);
    let failed = b.is_error == Some(true) || told.interrupted;
    // Only of one that failed: what a tool gives back can be very long.
    let said = match failed {
        true => text_of(b.content).0,
        false => String::new(),
    };
    let exit = exit_code(&said);
    let (mut added, mut removed) =
        changed_lines(told.structured_patch.as_deref().unwrap_or_default());
    let mut files = 0;
    if let Some(by) = &told.bash_edit_diff {
        (added, removed) = changed_lines(by.files.iter().flat_map(|f| &f.hunks));
        files = by.files.len() as u32 + by.more_files;
    } else if told.kind.as_deref() == Some("create") {
        let all: Cow<'_, str> = as_(told.content).unwrap_or_default();
        added = all.lines().count() as u32;
    }
    What::Result {
        id: b.tool_use_id.as_deref().unwrap_or_default().into(),
        ok: !failed,
        denied: is_denied(line, &said),
        exit,
        added,
        removed,
        files,
        why: why(&said, exit),
        agent: told
            .agent_id
            .filter(|id| is_agent_id(id))
            .map(Cow::into_owned),
    }
}

/// What there is to see in a line.
fn entries(line: &Line<'_>, off: u64) -> Vec<Entry> {
    let mut all = Vec::new();
    let mut put = |part: usize, what: What| {
        all.push(Entry {
            off,
            part: part as u32,
            at: line.timestamp.as_deref().map(|t| clip(t, 40)),
            what,
        })
    };
    // What an agent of its own does is in a record of its own.
    if line.is_sidechain {
        return all;
    }
    match line.kind.as_deref() {
        Some("system") if line.subtype.as_deref() == Some("compact_boundary") => {
            put(0, What::Mark { what: "compacted" });
        }
        Some("assistant") => {
            let Some(m) = as_::<Message>(line.message) else {
                return all;
            };
            let blocks = match content(m.content) {
                Content::Blocks(all) => all,
                Content::Text(t) => vec![said(t)],
            };
            let done = matches!(
                m.stop_reason.as_deref(),
                Some("end_turn" | "stop_sequence" | "max_tokens" | "refusal")
            );
            for (i, b) in blocks.iter().enumerate() {
                match b.kind.as_deref() {
                    Some("text") => {
                        let text = b.text.as_deref().unwrap_or_default().trim();
                        if !text.is_empty() {
                            let done = done && i + 1 == blocks.len();
                            put(
                                i,
                                What::Said {
                                    text: clip(text, SHORT),
                                    done,
                                },
                            );
                        }
                    }
                    Some("tool_use") => put(i, tool(b)),
                    // Its thoughts aren't something it did.
                    Some("thinking" | "redacted_thinking") => {}
                    other => put(
                        i,
                        What::Other {
                            name: clip(other.unwrap_or("?"), 60),
                        },
                    ),
                }
            }
        }
        Some("user") if !line.is_compact_summary => {
            let Some(m) = as_::<Message>(line.message) else {
                return all;
            };
            match content(m.content) {
                Content::Text(t) => {
                    if let Some(what) = by_the_person(&t, 0).filter(|_| !line.is_meta) {
                        put(0, what);
                    }
                }
                Content::Blocks(blocks) => {
                    for (i, b) in blocks.iter().enumerate() {
                        if b.kind.as_deref() == Some("tool_result") {
                            put(i, result(line, b));
                        }
                    }
                    let texts: Vec<&str> = blocks
                        .iter()
                        .filter(|b| b.kind.as_deref() == Some("text"))
                        .filter_map(|b| b.text.as_deref())
                        .collect();
                    let what = by_the_person(&texts.join("\n"), count(&blocks, "image"));
                    if let Some(what) = what.filter(|_| !line.is_meta) {
                        put(blocks.len(), what);
                    }
                }
            }
        }
        _ => {}
    }
    all
}

/// Not the name Claude Code gives to what it says itself (`<synthetic>`).
fn model_of(line: &Line<'_>) -> Option<String> {
    if line.is_sidechain || line.kind.as_deref() != Some("assistant") {
        return None;
    }
    let model = as_::<Message>(line.message)?.model?;
    (!model.is_empty() && !model.starts_with('<')).then(|| clip(&model, 120))
}

fn said(text: Cow<'_, str>) -> Block<'_> {
    Block {
        kind: Some("text".into()),
        text: Some(text),
        id: None,
        name: None,
        input: None,
        tool_use_id: None,
        is_error: None,
        content: None,
    }
}

// ─── reading ─────────────────────────────────────────────────────────────────

/// Where Claude keeps the records.
#[derive(Clone, Copy)]
pub enum Place<'a> {
    /// `<home>/.claude/projects` on this computer.
    Here(&'a Path),
    Wsl(&'a InWsl),
    /// Of an agent that the session there had at work: it has a record of its own.
    Agent(&'a Place<'a>, &'a Agent),
}

/// An agent that Claude had at work, by the call that began it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize)]
pub struct Agent {
    pub call: String,
    /// What Claude Code calls it. Known once the call has been answered.
    #[serde(default)]
    pub id: Option<String>,
}

/// `a1b2c3`: it becomes a part of a file's name.
fn is_agent_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl Agent {
    /// Somebody's text, so it has to have the form of what it says it is.
    pub(super) fn check(&self) -> Result<(), String> {
        let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
        let call = (1..=200).contains(&self.call.len()) && self.call.bytes().all(plain);
        if !call || self.id.as_deref().is_some_and(|id| !is_agent_id(id)) {
            return Err("This isn't the name of an agent.".into());
        }
        Ok(())
    }

    /// Its record, which lies beside the one of its session. No link is followed.
    fn beside(&self, record: &Path) -> Option<PathBuf> {
        let is = |p: &Path, dir: bool| {
            std::fs::symlink_metadata(p).is_ok_and(|m| if dir { m.is_dir() } else { m.is_file() })
        };
        let session = record.with_extension("");
        let all = session.join("subagents");
        if !is(&session, true) || !is(&all, true) {
            return None;
        }
        let of = |id: &str| Some(all.join(format!("agent-{id}.jsonl"))).filter(|p| is(p, false));
        if let Some(found) = self.id.as_deref().and_then(of) {
            return Some(found);
        }
        std::fs::read_dir(&all)
            .ok()?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name();
                let id = name
                    .to_str()?
                    .strip_prefix("agent-")?
                    .strip_suffix(".meta.json")?;
                let small = e.metadata().is_ok_and(|m| m.is_file() && m.len() < 64 * 1024);
                (is_agent_id(id) && small).then(|| (e.path(), id.to_string()))
            })
            .find_map(|(about, id)| {
                let about: Value = serde_json::from_slice(&std::fs::read(about).ok()?).ok()?;
                (about["toolUseId"] == self.call.as_str()).then(|| of(&id))?
            })
    }
}

impl<'a, T: AsRef<Path> + ?Sized> From<&'a T> for Place<'a> {
    fn from(root: &'a T) -> Self {
        Place::Here(root.as_ref())
    }
}

enum Record {
    File(PathBuf),
    Wsl(WslRecord),
}

impl Record {
    fn opened(&self, at: u64) -> std::io::Result<Box<dyn BufRead + '_>> {
        Ok(match self {
            Record::File(path) => {
                let mut file = File::open(path)?;
                file.seek(SeekFrom::Start(at))?;
                Box::new(BufReader::with_capacity(1024 * 1024, file))
            }
            Record::Wsl(record) => Box::new(record.opened(at)),
        })
    }

    /// Whether a line begins at `at`.
    fn has_line_at(&self, at: u64) -> bool {
        let before = || -> std::io::Result<u8> {
            let mut one = [0];
            self.opened(at - 1)?.read_exact(&mut one)?;
            Ok(one[0])
        };
        at == 0 || before().is_ok_and(|b| b == b'\n')
    }
}

enum Looked {
    /// And how long it is.
    At(Record, u64),
    /// Why not, and for how long they are kept.
    Not(&'static str, u64),
}

const NOT_THERE: &str = "This session's record isn't there any more.";

fn look(place: Place<'_>, session_id: &str) -> Result<Looked, String> {
    let (place, agent) = match place {
        Place::Agent(of, agent) => (*of, Some(agent)),
        of => (of, None),
    };
    if let Some(agent) = agent {
        agent.check()?;
    }
    let root = match place {
        Place::Here(root) => root,
        Place::Agent(..) => return Err("An agent's agent is asked for by its own call.".into()),
        Place::Wsl(at) => {
            return Ok(match wsl_record::find(at, session_id, agent)? {
                Ok((record, size)) => Looked::At(Record::Wsl(record), size),
                Err(not) => {
                    let days = match not {
                        wsl_record::Not::Gone(days) => days,
                        _ => None,
                    };
                    Looked::Not(not.status(), days.unwrap_or(KEPT_DAYS))
                }
            })
        }
    };
    let status = match find(root, session_id)? {
        Found::At(path) => {
            let path = match agent {
                None => path,
                Some(agent) => match agent.beside(&path) {
                    Some(own) => own,
                    None => return Ok(Looked::Not("noAgent", kept_days(root))),
                },
            };
            let size = std::fs::metadata(&path).map_err(words)?.len();
            return Ok(Looked::At(Record::File(path), size));
        }
        Found::Elsewhere => "elsewhere",
        Found::Gone if set_elsewhere(root, std::env::var_os("CLAUDE_CONFIG_DIR")) => "unusual",
        Found::Gone => "gone",
    };
    Ok(Looked::Not(status, kept_days(root)))
}

fn words(e: std::io::Error) -> String {
    format!("read this session's record: {e}")
}

/// Where the record of a session is. It has to lie in Claude's own folder, whatever links lead
/// there; and none is followed to another computer to find that out.
enum Found {
    At(PathBuf),
    Gone,
    Elsewhere,
}

fn find(root: &Path, session_id: &str) -> Result<Found, String> {
    check_session_id(session_id)?;
    let Ok(base) = root.canonicalize() else {
        return Ok(Found::Gone);
    };
    // Each folder in there is asked for the file: one that leads to another computer isn't.
    let name = format!("{session_id}.jsonl");
    let mut elsewhere = false;
    for dir in std::fs::read_dir(&base)
        .map_err(|e| format!("read Claude's records: {e}"))?
        .flatten()
    {
        let at = dir.path().join(&name);
        if leads_away(&at, &base) {
            elsewhere = true;
            continue;
        }
        match at.canonicalize() {
            Ok(real) if real.starts_with(&base) && real.is_file() => return Ok(Found::At(real)),
            Ok(_) => elsewhere = true,
            Err(_) => {}
        }
    }
    Ok(if elsewhere {
        Found::Elsewhere
    } else {
        Found::Gone
    })
}

/// The next whole line from `at`, and where the one after it begins. `None`: there is none yet;
/// one that is being written has no end. A line that is too long comes back empty.
fn next_line(from: &mut impl BufRead, into: &mut Vec<u8>) -> std::io::Result<Option<u64>> {
    into.clear();
    let mut n = from.by_ref().take(LINE).read_until(b'\n', into)? as u64;
    if into.last() == Some(&b'\n') {
        return Ok(Some(n));
    }
    if n < LINE {
        return Ok(None);
    }
    into.clear();
    loop {
        let piece = from.fill_buf()?;
        if piece.is_empty() {
            return Ok(None);
        }
        let end = piece.iter().position(|b| *b == b'\n');
        let used = end.map_or(piece.len(), |i| i + 1);
        n += used as u64;
        from.consume(used);
        if end.is_some() {
            return Ok(Some(n));
        }
    }
}

/// How long Claude Code keeps records: what the person set, or its own.
pub(super) fn kept_days(root: &Path) -> u64 {
    let settings = root.parent().map(|p| p.join("settings.json"));
    let set = settings
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v["cleanupPeriodDays"].as_f64());
    set.map_or(KEPT_DAYS, |days| days.max(0.0) as u64)
}

/// Whether `config`, which terminals get from this app's own surroundings, is another folder than
/// the one looked in. What a person sets in a terminal itself isn't known here.
fn set_elsewhere(root: &Path, config: Option<std::ffi::OsString>) -> bool {
    config
        .filter(|c| !c.is_empty())
        .is_some_and(|c| Some(Path::new(&c)) != root.parent())
}

/// When something was last written to the record. `None`: there is none.
pub(super) fn written_at(
    root: &Path,
    session_id: &str,
) -> Result<Option<std::time::SystemTime>, String> {
    Ok(match find(root, session_id)? {
        Found::At(path) => std::fs::metadata(path).and_then(|m| m.modified()).ok(),
        _ => None,
    })
}

/// What there is to see in one line of a record.
pub(super) fn seen_in(line: &[u8]) -> impl Iterator<Item = What> {
    let all = line_of(line).map(|l| entries(&l, 0)).unwrap_or_default();
    all.into_iter().map(|e| e.what)
}

/// The model at work in a line, and what all had cost by then.
pub(super) fn model_and_cost(line: &[u8]) -> (Option<String>, Option<f64>) {
    line_of(line).map_or((None, None), |l| (model_of(&l), l.total_cost_usd))
}

/// The next entries of a session's record, from `from` on.
pub fn page<'a>(place: impl Into<Place<'a>>, session_id: &str, from: u64) -> Result<Page, String> {
    page_of(place.into(), session_id, from, PIECE)
}

fn page_of(place: Place<'_>, session_id: &str, from: u64, piece: u64) -> Result<Page, String> {
    let mut page = Page {
        status: "ok",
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
    let of_agent = matches!(place, Place::Agent(..));
    let record = match look(place, session_id)? {
        Looked::At(record, size) => {
            page.size = size;
            record
        }
        Looked::Not(status, days) => {
            page.status = status;
            page.kept_days = days;
            return Ok(page);
        }
    };
    page.restarted = from > page.size || !record.has_line_at(from);
    page.next = if page.restarted { 0 } else { from };
    let mut read = record.opened(page.next).map_err(words)?;
    let begun = page.next;
    let mut first = begun == 0;
    let mut bytes = Vec::new();
    while page.next - begun < piece && page.entries.len() < ENTRIES {
        let Some(n) = next_line(&mut read, &mut bytes).map_err(words)? else {
            break;
        };
        if let Some(mut line) = line_of(&bytes) {
            // In its own record all of it is its own.
            line.is_sidechain &= !of_agent;
            page.model = model_of(&line).or(page.model);
            page.cost = line.total_cost_usd.or(page.cost);
            let mut found = entries(&line, page.next);
            if first && !found.is_empty() {
                first = false;
                page.begins_later = line.parent_uuid.is_some() && begins_with_a_result(&found);
            }
            page.entries.append(&mut found);
        }
        page.next += n;
    }
    // Written to since it was measured.
    page.size = page.size.max(page.next);
    Ok(page)
}

/// It begins in the middle of something: with what came of a tool that isn't in it.
fn begins_with_a_result(found: &[Entry]) -> bool {
    matches!(found.first().map(|e| &e.what), Some(What::Result { .. }))
}

fn line_of(bytes: &[u8]) -> Option<Line<'_>> {
    // Most lines of a long record aren't a step. These are, and only these are read through.
    let text = std::str::from_utf8(bytes).ok()?;
    serde_json::from_str(text.trim_end()).ok()
}

// ─── one step ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    /// What was said or written; for a command, the command.
    pub text: Text,
    /// What a tool was given, where that has no form of its own.
    pub input: Text,
    /// What came of it.
    pub output: Text,
    pub errors: Text,
    /// The line of the file with which `output` begins.
    pub first_line: Option<u64>,
    pub files: Vec<FileChange>,
    /// Files that a command changed and the record doesn't show.
    pub more_files: u32,
    pub pictures: u32,
    /// The names of what was sent with a message.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sent: Vec<String>,
    /// The log has only the beginning of what came of it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cut: bool,
}

/// A piece of a text, and how long all of it is, in characters.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Text {
    pub text: String,
    pub from: usize,
    pub all: usize,
}

impl Text {
    fn new(text: &str, from: usize) -> Self {
        Text {
            text: text.chars().skip(from).take(LONG).collect(),
            from,
            all: text.chars().count(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub hunks: Vec<HunkOut>,
    /// There is more than can be shown.
    pub clipped: bool,
    /// Instead of hunks, what is said of a change in a conversation: the part of the file that was
    /// replaced (`None`: it is a new one), and what with.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkOut {
    pub old_start: u64,
    pub new_start: u64,
    /// Each begins with ` `, `+` or `-`.
    pub lines: Vec<String>,
}

/// The step at `off`, `part`; and what came of it at `result`, if that is known. `from`: where in
/// its longest text to begin.
pub fn detail<'a>(
    place: impl Into<Place<'a>>,
    session_id: &str,
    off: u64,
    part: u32,
    result: Option<u64>,
    from: usize,
) -> Result<Detail, String> {
    let Looked::At(record, _) = look(place.into(), session_id)? else {
        return Err(NOT_THERE.into());
    };
    let read = |at: u64| -> Result<Vec<u8>, String> {
        let gone = || "This session's record is another now.".to_string();
        if !record.has_line_at(at) {
            return Err(gone());
        }
        let mut bytes = Vec::new();
        let mut from = record.opened(at).map_err(words)?;
        next_line(&mut from, &mut bytes)
            .map_err(words)?
            .ok_or_else(gone)?;
        Ok(bytes)
    };
    let mut out = Detail::default();
    let bytes = read(off)?;
    let line = line_of(&bytes).ok_or("This step can't be read.")?;
    let message: Option<Message> = as_(line.message);
    let mut input = Value::Null;
    let mut name = String::new();
    match content(message.and_then(|m| m.content)) {
        Content::Text(t) => out.text = Text::new(&without_reminders(&t), from),
        Content::Blocks(all) => match all.get(part as usize) {
            Some(b) if b.kind.as_deref() == Some("tool_use") => {
                name = b.name.as_deref().unwrap_or_default().into();
                input = as_(b.input).unwrap_or_default();
            }
            Some(b) if b.kind.as_deref() != Some("tool_result") => {
                out.text = Text::new(b.text.as_deref().unwrap_or_default(), from);
            }
            Some(_) => {}
            None => {
                let texts: Vec<&str> = all.iter().filter_map(|b| b.text.as_deref()).collect();
                out.text = Text::new(&without_reminders(&texts.join("\n")), from);
                out.pictures = count(&all, "image");
            }
        },
    }
    let act = act(&name);
    if act == Act::Run {
        out.text = Text::new(input["command"].as_str().unwrap_or_default(), 0);
    } else if !input.is_null() && !matches!(act, Act::Read | Act::Edit) {
        let all = serde_json::to_string_pretty(&input).unwrap_or_default();
        out.input = Text::new(&all, 0);
    }

    let bytes = match result {
        Some(at) => read(at)?,
        None => Vec::new(),
    };
    let line = line_of(&bytes);
    let told = line.as_ref().map(told).unwrap_or_default();
    let mut failed = false;
    if let Some(line) = &line {
        let message: Option<Message> = as_(line.message);
        if let Content::Blocks(all) = content(message.and_then(|m| m.content)) {
            let results = |b: &&Block| b.kind.as_deref() == Some("tool_result");
            if let Some(b) = all.iter().find(results) {
                failed = b.is_error == Some(true);
                let (text, pictures) = text_of(b.content);
                out.pictures = pictures;
                out.output = Text::new(&text, from);
            }
        }
    }
    // As the tool has it, where that is more to the point than what the model was given.
    if let Some(stdout) = &told.stdout {
        out.output = Text::new(stdout, from);
        out.errors = Text::new(told.stderr.as_deref().unwrap_or_default(), 0);
    }
    if act == Act::Read {
        let file: ReadFile = as_(told.file).unwrap_or_default();
        if let Some(text) = &file.content {
            out.output = Text::new(text, from);
            out.first_line = file.start_line;
        }
        if file.base64.is_some() {
            out.pictures = out.pictures.max(1);
        }
    }
    let mut left = DIFF_LINES;
    if act == Act::Edit {
        let path = input["file_path"]
            .as_str()
            .or(input["notebook_path"].as_str());
        let path = told.file_path.as_deref().or(path).unwrap_or_default();
        let hunks = match told.structured_patch.as_deref() {
            Some(hunks) if !hunks.is_empty() => hunks.to_vec(),
            // One it couldn't do: what it was going to.
            _ => as_asked(&input),
        };
        out.files.push(file_change(path, &hunks, &mut left));
        if !failed {
            // "The file has been updated": that is what is shown.
            out.output = Text::default();
        }
    }
    if let Some(by) = &told.bash_edit_diff {
        for f in &by.files {
            out.files
                .push(file_change(&f.file_path, &f.hunks, &mut left));
        }
        out.more_files = by.more_files;
    }
    Ok(out)
}

fn file_change(path: &str, hunks: &[Hunk<'_>], left: &mut usize) -> FileChange {
    let mut clipped = false;
    let mut all = Vec::new();
    for h in hunks {
        let take = h.lines.len().min(*left);
        clipped |= take < h.lines.len();
        *left -= take;
        if take > 0 {
            all.push(HunkOut {
                old_start: h.old_start,
                new_start: h.new_start,
                lines: h.lines[..take]
                    .iter()
                    .map(|l| clip(l, SHORT * 10))
                    .collect(),
            });
        }
    }
    FileChange {
        path: clip(path, SHORT * 10),
        hunks: all,
        clipped,
        was: None,
        is: None,
    }
}

/// The change as Claude asked for it: all that was there out, all that is new in.
fn as_asked(input: &Value) -> Vec<Hunk<'static>> {
    let lines = |sign: char, v: &Value| -> Vec<Cow<'static, str>> {
        let text = v.as_str().unwrap_or_default();
        text.lines()
            .map(|l| Cow::Owned(format!("{sign}{l}")))
            .collect()
    };
    let hunk = |old: &Value, new: &Value| Hunk {
        old_start: 1,
        new_start: 1,
        lines: [lines('-', old), lines('+', new)].concat(),
    };
    let one = match input["edits"].as_array() {
        Some(all) => all
            .iter()
            .map(|e| hunk(&e["old_string"], &e["new_string"]))
            .collect(),
        None if input["content"].is_string() => vec![hunk(&Value::Null, &input["content"])],
        None if input["new_source"].is_string() => {
            vec![hunk(&input["old_source"], &input["new_source"])]
        }
        None => vec![hunk(&input["old_string"], &input["new_string"])],
    };
    one.into_iter().filter(|h| !h.lines.is_empty()).collect()
}

// ─── a file after a step ─────────────────────────────────────────────────────

/// More of a file than this isn't compared.
const FILE: usize = 2 * 1024 * 1024;

/// A file as an edit left it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct After {
    pub path: String,
    /// All of it, if that is known.
    pub whole: Option<String>,
    /// Else what was changed. The places of one patch can be joined in one of these.
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Part {
    pub was: String,
    pub is: String,
}

/// What the edit at `off`, `part` made of a file, by its `result`. The file itself isn't looked
/// at.
///
/// Not from the patch in the record: Claude Code writes tabs as spaces there. What was replaced,
/// what with, and the file before are as they were, but for the ends of lines.
pub fn after<'a>(
    place: impl Into<Place<'a>>,
    session_id: &str,
    off: u64,
    part: u32,
    result: u64,
) -> Result<Vec<After>, String> {
    let Looked::At(record, _) = look(place.into(), session_id)? else {
        return Err(NOT_THERE.into());
    };
    let read = |at: u64| -> Result<Vec<u8>, String> {
        let gone = || "This session's record is another now.".to_string();
        if !record.has_line_at(at) {
            return Err(gone());
        }
        let mut bytes = Vec::new();
        let mut from = record.opened(at).map_err(words)?;
        next_line(&mut from, &mut bytes)
            .map_err(words)?
            .ok_or_else(gone)?;
        Ok(bytes)
    };
    let asked = read(off)?;
    let line = line_of(&asked).ok_or("This step can't be read.")?;
    let message: Option<Message> = as_(line.message);
    let Content::Blocks(blocks) = content(message.and_then(|m| m.content)) else {
        return Ok(Vec::new());
    };
    let Some(call) = blocks
        .get(part as usize)
        .filter(|b| act(b.name.as_deref().unwrap_or_default()) == Act::Edit)
    else {
        return Ok(Vec::new());
    };
    let input: Value = as_(call.input).unwrap_or_default();
    let bytes = read(result)?;
    let line = line_of(&bytes).ok_or("This step can't be read.")?;
    let told = told(&line);
    let Some(path) = &told.file_path else {
        return Ok(Vec::new());
    };
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let edits: Vec<(Part, bool)> = match (input["edits"].as_array(), &told.old_string) {
        (Some(all), _) => all
            .iter()
            .map(|e| {
                let (was, is) = (text(&e["old_string"]), text(&e["new_string"]));
                (Part { was, is }, e["replace_all"] == true)
            })
            .collect(),
        (None, Some(was)) => {
            let is = told.new_string.as_deref().unwrap_or_default().to_string();
            let was = was.to_string();
            vec![(Part { was, is }, told.replace_all)]
        }
        (None, None) => Vec::new(),
    };
    let before: Option<Cow<'_, str>> = as_(told.original_file);
    let whole = match as_::<Cow<'_, str>>(told.content) {
        Some(all) => Some(all.into_owned()),
        None => replaced(before.as_deref(), &edits),
    };
    Ok(vec![After {
        path: path.to_string(),
        whole: whole.filter(|w| w.len() <= FILE),
        parts: edits.into_iter().map(|(p, _)| p).collect(),
    }])
}

/// `before` with all of `edits` made. `None` if one of them doesn't fit, or it would grow too
/// large: then it isn't guessed.
fn replaced(before: Option<&str>, edits: &[(Part, bool)]) -> Option<String> {
    if edits.is_empty() {
        return None;
    }
    let mut text = before.unwrap_or_default().to_string();
    for (Part { was, is }, all) in edits {
        if was.is_empty() {
            // Only into a file that is new or empty.
            if !text.is_empty() {
                return None;
            }
            text = is.clone();
            continue;
        }
        let times = match text.matches(was.as_str()).count() {
            0 => return None,
            n if *all => n,
            _ => 1,
        };
        if text.len() + times * is.len() > 2 * FILE {
            return None;
        }
        text = text.replacen(was.as_str(), is, times);
    }
    Some(text)
}

// ─── finding ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FoundIn {
    /// The lines in which it stands.
    pub lines: Vec<u64>,
    pub next: u64,
    pub size: u64,
}

/// In which lines of the record `text` stands, in what was said, asked or answered, whatever the
/// case. Goes through the next piece from `from` on.
pub fn search<'a>(
    place: impl Into<Place<'a>>,
    session_id: &str,
    text: &str,
    from: u64,
) -> Result<FoundIn, String> {
    let place = place.into();
    let of_agent = matches!(place, Place::Agent(..));
    let Looked::At(record, size) = look(place, session_id)? else {
        return Err(NOT_THERE.into());
    };
    let mut found = FoundIn {
        lines: Vec::new(),
        next: from,
        size,
    };
    let text = text.trim().to_lowercase();
    if text.is_empty() || !record.has_line_at(from) {
        found.next = size;
        return Ok(found);
    }
    let mut read = record.opened(from).map_err(words)?;
    let mut bytes = Vec::new();
    while found.next - from < PIECE {
        // Half a line at the end is for the next time.
        let Some(n) = next_line(&mut read, &mut bytes).map_err(words)? else {
            break;
        };
        if line_of(&bytes).is_some_and(|mut line| {
            line.is_sidechain &= !of_agent;
            says(&line, &text)
        }) {
            found.lines.push(found.next);
        }
        found.next += n;
    }
    Ok(found)
}

fn says(line: &Line<'_>, text: &str) -> bool {
    if line.is_sidechain || !matches!(line.kind.as_deref(), Some("user" | "assistant")) {
        return false;
    }
    let has = |t: &str| t.to_lowercase().contains(text);
    let in_it = |raw: Option<&RawValue>| {
        let v: Value = as_(raw).unwrap_or_default();
        in_texts(&v, &has)
    };
    let message: Option<Message> = as_(line.message);
    match content(message.and_then(|m| m.content)) {
        Content::Text(t) => has(&t),
        Content::Blocks(all) => all.iter().any(|b| {
            b.text.as_deref().is_some_and(has)
                || in_it(b.input)
                || has(&text_of(b.content).0)
                || b.name.as_deref().is_some_and(has)
        }),
    }
}

fn in_texts(v: &Value, has: &dyn Fn(&str) -> bool) -> bool {
    match v {
        Value::String(s) => has(s),
        Value::Array(all) => all.iter().any(|v| in_texts(v, has)),
        Value::Object(all) => all.values().any(|v| in_texts(v, has)),
        _ => false,
    }
}

#[cfg(test)]
#[path = "replay_tests.rs"]
mod tests;
