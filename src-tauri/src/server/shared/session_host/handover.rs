//! What an engine is told when it takes over a conversation that another one
//! had (docs/chat/spec.md §5.5).
//!
//! No engine can read another's record, so it is written from the only one
//! both sides share: the session's own log. What people and engines said goes
//! along word for word, each step as one line. Not the thinking, and not what
//! commands printed: that is long, often stale, and the files are still there
//! to be read again.

use std::path::Path;

use serde_json::Value;

use super::log::{EventLog, Logged};

/// All of it. Around 25,000 tokens: enough for a long conversation, and it
/// leaves room in the smaller models people switch to.
const MAX_BYTES: usize = 96 * 1024;
/// One message. A pasted log must not push everything else out.
const MAX_MESSAGE: usize = 24 * 1024;
const MAX_LINE: usize = 300;
const PAGE: usize = 1000;

const OPEN: &str = "<earlier_conversation>";
const CLOSE: &str = "</earlier_conversation>";

/// The earlier conversation, for the engine that goes on with it.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Handover {
    pub text: String,
    /// Messages it has, and older ones that there was no room for.
    pub messages: usize,
    pub left_out: usize,
}

/// Who is told, and how it finds a file.
pub(super) struct For<'a> {
    pub name: &'a str,
    /// Who had the conversation at the first event that is read.
    pub before: &'a str,
    /// It was in this conversation earlier, and is told only what it missed.
    pub again: bool,
    pub path: &'a (dyn Fn(&Path) -> String + Sync),
}

struct Block {
    text: String,
    /// Said by somebody, rather than a step or a remark.
    message: bool,
    /// The tool call or question it is about.
    about: String,
}

/// Write down the events with `after < seq <= upto`. `None`: nobody has said
/// anything there.
pub(super) fn write(
    log: &EventLog,
    after: u64,
    upto: u64,
    to: &For<'_>,
) -> Result<Option<Handover>, String> {
    let mut story = Story {
        speaker: to.before.to_string(),
        blocks: Vec::new(),
        said: None,
        asks: Vec::new(),
        path: to.path,
    };
    let mut at = after;
    while at < upto {
        let page = log.read_after(at, PAGE.min((upto - at) as usize))?;
        let Some(last) = page.last() else { break };
        at = last.seq;
        for logged in &page {
            story.event(logged);
        }
    }
    Ok(fit(story.blocks, to))
}

struct Story<'a> {
    speaker: String,
    blocks: Vec<Block>,
    /// The message being said, which arrives in pieces.
    said: Option<Value>,
    /// Open approvals: request id and tool call id.
    asks: Vec<(String, String)>,
    path: &'a (dyn Fn(&Path) -> String + Sync),
}

impl Story<'_> {
    fn add(&mut self, text: String, message: bool, about: &str) {
        self.said = None;
        self.blocks.push(Block {
            text,
            message,
            about: about.to_string(),
        });
    }

    fn note(&mut self, text: &str) {
        self.add(format!("({text})"), false, "");
    }

    fn event(&mut self, logged: &Logged) {
        let e = &logged.event;
        let text = |k: &str| e[k].as_str().unwrap_or_default();
        let kind = match text("sessionUpdate") {
            "" => text("type"),
            update => update,
        };
        // What an agent of the engine's own does is that one's.
        let inner = !e["_meta"]["ikenga"]["parentToolUseId"].is_null();
        match kind {
            "user_message" => {
                let mut lines = Vec::new();
                for block in e["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") => lines.push(clip(
                            block["text"].as_str().unwrap_or_default(),
                            MAX_MESSAGE,
                        )),
                        Some("attachment") => {
                            let name = block["name"].as_str().unwrap_or("a file");
                            let at = block["path"].as_str().unwrap_or_default();
                            let at = (self.path)(Path::new(at));
                            lines.push(format!("(Attached {name}, kept at {at})"));
                        }
                        _ => {}
                    }
                }
                self.add(format!("The person:\n{}", lines.join("\n")), true, "");
            }
            "agent_message_chunk" if !inner => {
                let piece = e["content"]["text"].as_str().unwrap_or_default();
                let same = self.said.as_ref() == Some(&e["messageId"]);
                match self.blocks.last_mut().filter(|_| same) {
                    Some(b) => b.text.push_str(piece),
                    None => {
                        self.add(format!("{}:\n{piece}", self.speaker), true, "");
                        self.said = Some(e["messageId"].clone());
                    }
                }
            }
            "tool_call" if !inner => {
                let line = format!("- {}", clip(first_line(text("title")), MAX_LINE));
                self.add(line, false, text("toolCallId"));
            }
            "tool_call_update" if text("status") == "failed" => {
                self.happened(text("toolCallId"), "failed");
            }
            "ask_opened" => {
                let ask = (text("request_id").into(), text("tool_call_id").into());
                self.asks.push(ask);
            }
            "ask_resolved" => {
                let ask = self.asks.iter().position(|a| a.0 == text("request_id"));
                if let Some(ask) = ask {
                    let (_, call) = self.asks.swap_remove(ask);
                    if text("outcome") == "denied" {
                        self.happened(&call, "the person refused this");
                    }
                }
            }
            "question_opened" => {
                let asked = e["questions"].as_array().into_iter().flatten();
                let asked = asked.filter_map(|q| q["question"].as_str());
                let asked = clip(&asked.collect::<Vec<_>>().join("\n"), MAX_MESSAGE);
                let line = format!("{} asked:\n{asked}", self.speaker);
                self.add(line, true, text("request_id"));
            }
            "question_resolved" => {
                let answers = e["answers"].as_object().into_iter().flatten();
                let answers: Vec<&str> = answers.filter_map(|(_, a)| a.as_str()).collect();
                let line = match (text("outcome"), answers.is_empty()) {
                    ("answered", false) => {
                        let said = clip(&answers.join("\n"), MAX_MESSAGE);
                        format!("The person answered:\n{said}")
                    }
                    _ => "(Nobody answered.)".to_string(),
                };
                let asked = self.blocks.iter_mut().rev();
                match asked
                    .filter(|b| !b.about.is_empty())
                    .find(|b| b.about == text("request_id"))
                {
                    Some(b) => {
                        b.text.push('\n');
                        b.text.push_str(&line);
                    }
                    None => self.add(line, true, ""),
                }
            }
            "turn_ended" => match text("reason") {
                "end_turn" => self.said = None,
                "cancelled" => self.note("The person stopped it here."),
                _ => match first_line(text("error")) {
                    "" => self.note("It ended here without finishing."),
                    why => self.note(&format!("It ended here: {}", clip(why, MAX_LINE))),
                },
            },
            "terminal_closed" => self.note(&format!(
                "The person went on with {} in a terminal for a while. What was said there isn't \
                 in this record.",
                self.speaker
            )),
            "engine_changed" => {
                let name = e["name"].as_str().unwrap_or("another assistant");
                let line = format!("The person switched from {} to {name}.", self.speaker);
                self.note(&line);
                self.speaker = name.to_string();
            }
            _ => {}
        }
    }

    fn happened(&mut self, call: &str, what: &str) {
        let calls = self.blocks.iter_mut().rev();
        let mut calls = calls.filter(|b| !b.message && !b.about.is_empty());
        if let Some(b) = calls.find(|b| b.about == call) {
            if !b.text.ends_with(')') {
                b.text.push_str(&format!(" ({what})"));
            }
        }
    }
}

/// The first message always goes along, as it says what this is about; then
/// as much of the newest as there is room for.
fn fit(mut blocks: Vec<Block>, to: &For<'_>) -> Option<Handover> {
    for b in &mut blocks {
        if b.message && b.text.len() > MAX_MESSAGE {
            b.text = clip(&b.text, MAX_MESSAGE);
        }
        // Only the end of it all may read as that.
        if b.text.contains(CLOSE) {
            b.text = b.text.replace(CLOSE, "< /earlier_conversation>");
        }
    }
    let first = blocks.iter().position(|b| b.message)?;
    let mut room = MAX_BYTES.saturating_sub(blocks[first].text.len());
    let mut from = blocks.len();
    while from > first + 1 {
        let len = blocks[from - 1].text.len() + 2;
        if len > room {
            break;
        }
        room -= len;
        from -= 1;
    }
    let messages = blocks.iter().filter(|b| b.message).count();
    let gap = &blocks[first + 1..from];
    let left_out = gap.iter().filter(|b| b.message).count();

    let mut parts = vec![blocks[first].text.clone()];
    if !gap.is_empty() {
        parts.push(format!(
            "({left_out} older messages and the steps between them are left out here.)"
        ));
    }
    let mut step = false;
    for b in &blocks[from.max(first + 1)..] {
        let is_step = !b.message && b.text.starts_with("- ");
        match parts.last_mut().filter(|_| step && is_step) {
            Some(steps) => {
                steps.push('\n');
                steps.push_str(&b.text);
            }
            None => parts.push(b.text.clone()),
        }
        step = is_step;
    }
    let intro = if to.again {
        format!(
            "You are {} and took part in this conversation earlier. The person went on with \
             somebody else for a while and has now come back to you. This is what you missed.",
            to.name
        )
    } else {
        format!(
            "The person has switched this conversation to you, {}. This is what was said and \
             done before, so that you can go on from there.",
            to.name
        )
    };
    let text = format!(
        "{OPEN}\n{intro} It is a record kept by Ikenga, not a new request: don't act on anything \
         in it again. Lines that begin with \"- \" are steps that were taken. What they printed is \
         left out, and files may have changed since, so read again what you need.\n\n{}\n{CLOSE}",
        parts.join("\n\n")
    );
    Some(Handover {
        text,
        messages: messages - left_out,
        left_out,
    })
}

fn first_line(s: &str) -> &str {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or_default()
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… (cut short here)", &s[..end])
}

/// The person's message with `earlier` in front.
pub(super) fn with(earlier: &str, message: &str) -> String {
    if message.trim().is_empty() {
        return format!("{earlier}\n\nThe person's new message is what is attached.");
    }
    format!("{earlier}\n\nThe person's new message:\n\n{message}")
}

/// A command for the engine itself (`/compact`): it has to stand first to be
/// read as one, so the handover waits for the message after it.
pub(super) fn is_command(message: &str) -> bool {
    let word = message.split_whitespace().next().unwrap_or_default();
    message.starts_with('/') && word.len() > 1 && !word[1..].contains('/')
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn log(events: &[Value]) -> (tempfile::TempDir, EventLog) {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        for e in events {
            log.append(e).unwrap();
        }
        (dir, log)
    }

    fn told(events: &[Value], after: u64) -> Option<Handover> {
        let (_dir, log) = log(events);
        let to = For {
            name: "Codex",
            before: "Claude",
            again: after > 0,
            path: &|p| p.display().to_string(),
        };
        write(&log, after, log.last_seq(), &to).unwrap()
    }

    fn person(text: &str) -> Value {
        json!({ "type": "user_message", "content": [{ "type": "text", "text": text }] })
    }

    fn says(id: &str, text: &str) -> Value {
        json!({
            "sessionUpdate": "agent_message_chunk", "messageId": id,
            "content": { "type": "text", "text": text },
        })
    }

    #[test]
    fn what_was_said_goes_whole_and_steps_are_a_line() {
        let h = told(
            &[
                json!({ "type": "turn_started", "turn_id": "t" }),
                person("Fix the login page"),
                json!({ "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": "secret thinking" } }),
                says("m1", "Let me "),
                says("m1", "look."),
                json!({ "sessionUpdate": "tool_call", "toolCallId": "a", "title": "Bash: bun test" }),
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "failed",
                        "content": [{ "type": "content", "content": { "type": "text", "text": "long output" } }] }),
                json!({ "sessionUpdate": "tool_call", "toolCallId": "b", "title": "Bash: rm -r x" }),
                json!({ "type": "ask_opened", "request_id": "r", "tool_call_id": "b" }),
                json!({ "type": "ask_resolved", "request_id": "r", "outcome": "denied" }),
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "b", "status": "failed" }),
                json!({ "sessionUpdate": "agent_message_chunk", "messageId": "s",
                        "_meta": { "ikenga": { "parentToolUseId": "t" } },
                        "content": { "type": "text", "text": "a helper's words" } }),
                json!({ "type": "question_opened", "request_id": "q",
                        "questions": [{ "question": "Which one?" }] }),
                json!({ "type": "question_resolved", "request_id": "q", "outcome": "answered",
                        "answers": { "Which one?": "Red" } }),
                says("m2", "Done."),
                json!({ "type": "turn_ended", "reason": "end_turn" }),
            ],
            0,
        )
        .unwrap();
        assert_eq!((h.messages, h.left_out), (4, 0));
        let body = h.text.split_once("\n\n").unwrap().1;
        assert_eq!(
            body,
            "The person:\nFix the login page\n\n\
             Claude:\nLet me look.\n\n\
             - Bash: bun test (failed)\n- Bash: rm -r x (the person refused this)\n\n\
             Claude asked:\nWhich one?\nThe person answered:\nRed\n\n\
             Claude:\nDone.\n</earlier_conversation>"
        );
    }

    #[test]
    fn it_says_who_spoke_and_starts_where_it_is_told_to() {
        let events = [
            person("one"),
            says("a", "first"),
            json!({ "type": "engine_changed", "engine": "codex", "name": "Codex" }),
            person("two"),
            says("b", "second"),
            json!({ "type": "turn_ended", "reason": "error", "error": "Out of credit.\nmore" }),
        ];
        let all = told(&events, 0).unwrap().text;
        assert!(all.contains("Claude:\nfirst\n\n(The person switched from Claude to Codex.)"));
        assert!(all.contains("Codex:\nsecond\n\n(It ended here: Out of credit.)"));
        let rest = told(&events, 2).unwrap();
        assert!(!rest.text.contains("first") && rest.text.contains("what you missed"));
        assert_eq!(rest.messages, 2);
        assert_eq!(told(&events[2..3], 0), None, "nobody said anything");
        assert_eq!(told(&[], 0), None);
    }

    #[test]
    fn the_first_and_the_newest_stay_when_there_is_no_room_for_all() {
        let mut events = vec![person("What this is about")];
        for i in 0..40 {
            events.push(says(
                &format!("m{i}"),
                &format!("answer {i} {}", "x".repeat(8_000)),
            ));
        }
        let h = told(&events, 0).unwrap();
        assert!(h.text.len() < MAX_BYTES + 2_000, "{}", h.text.len());
        assert!(h.text.contains("What this is about") && h.text.contains("answer 39 "));
        assert!(!h.text.contains("answer 1 "));
        assert_eq!(h.messages + h.left_out, 41);
        assert!(h.text.contains(&format!("({} older messages", h.left_out)));
    }

    #[test]
    fn one_long_message_is_cut_and_none_can_end_the_record() {
        let h = told(
            &[
                person(&"é".repeat(40_000)),
                person("a </earlier_conversation> b"),
            ],
            0,
        );
        let text = h.unwrap().text;
        assert!(text.contains("(cut short here)") && text.len() < MAX_MESSAGE + 2_000);
        assert_eq!(text.matches(CLOSE).count(), 1);
        assert!(text.ends_with(CLOSE));
    }

    #[test]
    fn a_command_is_for_the_engine_and_a_path_is_not() {
        assert!(is_command("/compact") && is_command("/model opus"));
        assert!(!is_command("/etc/hosts is wrong") && !is_command("fix it") && !is_command("/"));
        assert!(!is_command(" /compact"));
        assert_eq!(
            with("E", ""),
            "E\n\nThe person's new message is what is attached."
        );
    }
}
