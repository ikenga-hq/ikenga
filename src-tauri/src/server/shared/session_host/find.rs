//! Finding words in what was said in a conversation: what counts as a match,
//! and reading one event log for it. Pure but for the file; which logs to
//! read, and for whom, is [`super::search`].
//!
//! Only what the person wrote and what the engine answered is looked at.
//! Commands, their output, tool input, reasoning and a subagent's own words
//! are not: they are long, and can hold secrets nobody meant to find.

use std::borrow::Cow;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use memchr::memmem::{self, Finder};
use serde::{Deserialize, Serialize};
use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::UnicodeNormalization;

const MAX_WORDS: usize = 12;
/// Messages kept of one conversation: the newest that match.
pub const PER_SESSION: usize = 3;
/// A message longer than this is looked at in parts.
const PART_BYTES: usize = 1024 * 1024;
/// Characters of the matching line that are shown, and how many of them may
/// come before the match.
const LINE_CHARS: usize = 160;
const LEAD_CHARS: usize = 40;

/// What to look for: every word, anywhere in one message, whatever its case.
/// Accents count only when the person typed one, so "cafe" finds "café".
#[derive(Debug)]
pub struct Query {
    words: Vec<Finder<'static>>,
    /// The words have accents, so the text keeps its own.
    accents: bool,
    ascii: bool,
    /// Long enough to be worth reading conversations for.
    pub reads_messages: bool,
}

impl Query {
    /// `None`: nothing to look for.
    pub fn new(text: &str) -> Option<Self> {
        let mut with = String::new();
        fold(text, true, &mut with, None);
        let accents = with.chars().any(is_accent);
        let words: Vec<&str> = with.split_whitespace().take(MAX_WORDS).collect();
        if words.is_empty() {
            return None;
        }
        Some(Self {
            accents,
            ascii: words.iter().all(|w| w.is_ascii()),
            // One Latin letter is in every message; one Chinese one isn't.
            reads_messages: !with.is_ascii() || words.iter().any(|w| w.len() > 1),
            words: words
                .into_iter()
                .map(|w| Finder::new(w).into_owned())
                .collect(),
        })
    }

    pub fn matches(&self, text: &str, scratch: &mut String) -> bool {
        if text.is_ascii() && !self.ascii {
            return false;
        }
        scratch.clear();
        fold(text, self.accents, scratch, None);
        self.words
            .iter()
            .all(|w| w.find(scratch.as_bytes()).is_some())
    }

    /// Where the best place in `text` is, as the line to show and the byte it
    /// starts at. Call it only on a text that matches.
    fn line(&self, text: &str, markdown: bool) -> (Vec<Piece>, usize) {
        let mut folded = String::new();
        let mut from = Vec::new();
        fold(text, self.accents, &mut folded, Some(&mut from));
        from.push(text.len());
        let mut hits: Vec<(usize, usize, usize)> = Vec::new();
        for (n, w) in self.words.iter().enumerate() {
            let len = w.needle().len();
            // Enough to choose from, however often a short word occurs.
            hits.extend(
                w.find_iter(folded.as_bytes())
                    .take(500)
                    .map(|at| (from[at], from[at + len], n)),
            );
        }
        hits.sort_unstable();
        // The place with the most different words close together on one line,
        // the first of equals.
        let mut best = (0, 0);
        for (i, &(start, _, _)) in hits.iter().enumerate() {
            let mut seen = 0u32;
            for &(s, _, n) in &hits[i..] {
                if s - start > LINE_CHARS - LEAD_CHARS || text[start..s].contains('\n') {
                    break;
                }
                seen |= 1 << n;
            }
            if seen.count_ones() > best.0 {
                best = (seen.count_ones(), start);
            }
        }
        (pieces(text, best.1, &hits, markdown), best.1)
    }
}

/// A piece of the line to show; `hit` ones are what was looked for.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Piece {
    pub text: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hit: bool,
}

/// The line of `text` around `at`, cut to a readable length. In `markdown`
/// the marks that only make words bold or code are left out.
fn pieces(text: &str, at: usize, hits: &[(usize, usize, usize)], markdown: bool) -> Vec<Piece> {
    let mut start = text[..at].rfind('\n').map_or(0, |i| i + 1);
    let end = text[at..].find('\n').map_or(text.len(), |i| at + i);
    let lead = text[start..at].char_indices().rev();
    let mut out = Vec::new();
    if let Some((i, _)) = lead.clone().nth(LEAD_CHARS) {
        // At a space if one is near.
        let near = text[start + i..at].find(char::is_whitespace);
        start += i + near.filter(|n| *n < LEAD_CHARS / 2).map_or(0, |n| n + 1);
        push(&mut out, '…', false);
    }
    let mut hits = hits.iter().peekable();
    let mut covered = start;
    let mut space = true;
    let mut shown = 0;
    for (i, c) in text[start..end].char_indices() {
        let i = start + i;
        while let Some((_, e, _)) = hits.next_if(|h| h.0 <= i) {
            covered = covered.max(*e);
        }
        let star = |i: usize| text.as_bytes().get(i) == Some(&b'*');
        let bold = c == '*' && (star(i + 1) || (i > start && star(i - 1)));
        if markdown && i >= covered && (c == '`' || bold) {
            continue;
        }
        let c = if c.is_control() { ' ' } else { c };
        if c.is_whitespace() && space {
            continue;
        }
        if shown == LINE_CHARS {
            push(&mut out, '…', false);
            break;
        }
        space = c.is_whitespace();
        shown += 1;
        push(&mut out, c, i < covered);
    }
    out
}

fn push(out: &mut Vec<Piece>, c: char, hit: bool) {
    match out.last_mut() {
        Some(p) if p.hit == hit => p.text.push(c),
        _ => out.push(Piece {
            text: c.to_string(),
            hit,
        }),
    }
}

/// The accents of Latin, Greek and Cyrillic. Marks that make another letter
/// elsewhere (Japanese, Arabic, Indic) are not among them.
fn is_accent(c: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&c)
}

/// `text` for comparing: lower case, each letter written one way (é can be
/// one character or two), accents only if asked for. `from[i]` is where byte
/// `i` of the result came from.
fn fold(text: &str, accents: bool, out: &mut String, mut from: Option<&mut Vec<usize>>) {
    if from.is_none() && text.is_ascii() {
        let at = out.len();
        out.push_str(text);
        out[at..].make_ascii_lowercase();
        return;
    }
    let mut rest = text.char_indices().peekable();
    while let Some((start, c)) = rest.next() {
        let mut end = start + c.len_utf8();
        while let Some((i, m)) =
            rest.next_if(|(_, m)| !m.is_ascii() && canonical_combining_class(*m) != 0)
        {
            end = i + m.len_utf8();
        }
        if end - start == 1 {
            out.push(c.to_ascii_lowercase());
        } else {
            for d in text[start..end].nfd() {
                if accents || !is_accent(d) {
                    // Greek writes sigma differently at the end of a word.
                    out.extend(d.to_lowercase().map(|l| if l == 'ς' { 'σ' } else { l }));
                }
            }
        }
        if let Some(from) = from.as_deref_mut() {
            from.resize(out.len(), start);
        }
    }
}

// ─── one log ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum From {
    Person,
    Engine,
}

/// One message that matches.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Match {
    /// The event the match starts in.
    pub seq: u64,
    /// ms.
    pub time: i64,
    pub from: From,
    pub line: Vec<Piece>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Found {
    /// The newest [`PER_SESSION`], newest first.
    pub matches: Vec<Match>,
    /// There were older ones too.
    pub more: bool,
}

#[derive(Deserialize)]
struct Line<E> {
    seq: u64,
    time: i64,
    event: E,
}

#[derive(Deserialize)]
struct Text<'a> {
    #[serde(borrow, default)]
    text: Cow<'a, str>,
}

#[derive(Deserialize)]
struct Chunk<'a> {
    #[serde(borrow, rename = "sessionUpdate")]
    kind: Cow<'a, str>,
    #[serde(borrow, rename = "messageId", default)]
    message: Option<Cow<'a, str>>,
    /// Only a subagent's words have it.
    #[serde(rename = "_meta", default)]
    meta: Option<serde::de::IgnoredAny>,
    #[serde(borrow)]
    content: Text<'a>,
}

#[derive(Deserialize)]
struct UserMessage<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow, default)]
    content: Vec<Text<'a>>,
}

/// Events that draw nothing, so a message goes on after them
/// (`src/conversation/model.ts` has the same list).
const SILENT: [&str; 6] = [
    "\"prompt_queued\"",
    "\"prompt_unqueued\"",
    "\"available_commands_update\"",
    "\"usage_update\"",
    "\"session_info_update\"",
    "\"config_option_update\"",
];

/// A message being put together from its pieces.
#[derive(Default)]
struct Message {
    id: Option<String>,
    text: String,
    /// Where each piece starts: byte, seq, time.
    parts: Vec<(usize, u64, i64)>,
}

struct Reader<'q> {
    query: &'q Query,
    scratch: String,
    message: Message,
    found: Found,
}

impl Reader<'_> {
    fn check(&mut self, from: From) {
        let m = &mut self.message;
        if !m.parts.is_empty() && self.query.matches(&m.text, &mut self.scratch) {
            let (line, at) = self.query.line(&m.text, from == From::Engine);
            let part = m.parts.partition_point(|p| p.0 <= at).max(1) - 1;
            let (_, seq, time) = m.parts[part];
            if self.found.matches.len() == PER_SESSION {
                self.found.matches.remove(0);
                self.found.more = true;
            }
            self.found.matches.push(Match {
                seq,
                time,
                from,
                line,
            });
        }
        m.text.clear();
        m.parts.clear();
        m.id = None;
    }

    fn chunk(&mut self, l: Line<Chunk<'_>>) {
        if self.message.id.as_deref() != l.event.message.as_deref()
            || self.message.text.len() > PART_BYTES
        {
            self.check(From::Engine);
            self.message.id = l.event.message.map(Cow::into_owned);
        }
        self.message
            .parts
            .push((self.message.text.len(), l.seq, l.time));
        self.message.text.push_str(&l.event.content.text);
    }

    fn user_message(&mut self, l: Line<UserMessage<'_>>) {
        self.check(From::Engine);
        for block in &l.event.content {
            if block.text.is_empty() {
                continue;
            }
            if !self.message.text.is_empty() {
                self.message.text.push('\n');
            }
            self.message.text.push_str(&block.text);
        }
        self.message.parts.push((0, l.seq, l.time));
        self.check(From::Person);
    }
}

fn open(path: &Path) -> std::io::Result<File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never through a planted symlink, as for writing it.
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path)
}

/// Read one event log. Holds one line and one message at a time, however
/// long the log is. `stop` is asked now and then whether anyone still wants
/// the answer. A damaged or half-written line is passed over.
pub fn in_log(path: &Path, query: &Query, stop: impl Fn() -> bool) -> std::io::Result<Found> {
    let mut file = BufReader::with_capacity(256 * 1024, open(path)?);
    let chunk = Finder::new("\"agent_message_chunk\"");
    let user = Finder::new("\"user_message\"");
    let mut r = Reader {
        query,
        scratch: String::new(),
        message: Message::default(),
        found: Found::default(),
    };
    let mut line = Vec::new();
    let mut n = 0u32;
    loop {
        line.clear();
        if file.read_until(b'\n', &mut line)? == 0 || line.last() != Some(&b'\n') {
            break;
        }
        n = n.wrapping_add(1);
        if n % 1024 == 0 && stop() {
            break;
        }
        // Most of a log is what tools printed: passed over without parsing.
        // Quotes inside a text are escaped, so only a real kind matches.
        if chunk.find(&line).is_some() {
            if let Ok(l) = serde_json::from_slice::<Line<Chunk>>(&line) {
                if l.event.kind == "agent_message_chunk" && l.event.meta.is_none() {
                    r.chunk(l);
                    continue;
                }
            }
        } else if user.find(&line).is_some() {
            if let Ok(l) = serde_json::from_slice::<Line<UserMessage>>(&line) {
                if l.event.kind == "user_message" {
                    r.user_message(l);
                    continue;
                }
            }
        }
        if !r.message.parts.is_empty()
            && !SILENT
                .iter()
                .any(|s| memmem::find(&line, s.as_bytes()).is_some())
        {
            r.check(From::Engine);
        }
    }
    r.check(From::Engine);
    r.found.matches.reverse();
    Ok(r.found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::shared::session_host::log::{path_in, EventLog};
    use serde_json::{json, Value};

    fn hit(query: &str, text: &str) -> bool {
        Query::new(query).unwrap().matches(text, &mut String::new())
    }

    fn shown(query: &str, text: &str) -> String {
        let (line, _) = Query::new(query).unwrap().line(text, true);
        let mark = |p: Piece| {
            if p.hit {
                format!("[{}]", p.text)
            } else {
                p.text
            }
        };
        line.into_iter().map(mark).collect()
    }

    #[test]
    fn case_never_matters_in_any_script() {
        for (query, text) in [
            ("LOGIN", "the login page"),
            ("login", "Fix the LogIn page"),
            ("ошибка", "ОШИБКА сервера"),
            ("ΟΔΟΣ", "η οδός"),
            ("登录", "修正登录重定向"),
            ("ログイン", "ログインできない"),
            ("한국", "대한국민"),
            ("istanbul", "İstanbul"),
        ] {
            assert!(hit(query, text), "{query} in {text}");
        }
        assert!(!hit("が", "か"), "another letter, not an accent");
    }

    #[test]
    fn an_accent_counts_when_it_was_typed() {
        // One character, or a letter and its mark.
        for cafe in ["café", "cafe\u{301}"] {
            assert!(hit(cafe, "The CAFÉ door"));
            assert!(hit(cafe, "the cafe\u{301} door"));
            assert!(hit("cafe", cafe));
            assert!(!hit(cafe, "the cafe door"));
        }
        assert!(hit("ulo", "Ụlọ ọrụ"));
        assert!(hit("ụlọ", "Ụlọ ọrụ"));
        // The marks in either order.
        assert!(hit("o\u{301}\u{323}", "\u{1ecd}\u{301}"));
    }

    #[test]
    fn every_word_must_be_there() {
        assert!(hit("page login", "The login page"));
        assert!(!hit("login door", "The login page"));
        assert!(Query::new(" \n ").is_none());
        assert!(!Query::new("a").unwrap().reads_messages);
        assert!(Query::new("ab").unwrap().reads_messages);
        assert!(Query::new("登").unwrap().reads_messages);
    }

    #[test]
    fn the_line_shown_is_the_one_that_matches() {
        let text = "First.\n  Then the Login\tpage loops.\nLast.";
        assert_eq!(shown("login", text), "Then the [Login] page loops.");
        assert_eq!(shown("last first", text), "[First].");
        // Where the words are together, not where one is first.
        let text = "The page is long.\nOn the login page.";
        assert_eq!(shown("login page", text), "On the [login] [page].");
        assert_eq!(
            shown("redirect", "The **redirect** in `auth.ts`, 2*3"),
            "The [redirect] in auth.ts, 2*3"
        );
        // Unless they are what was looked for.
        assert_eq!(shown("**kw", "f(**kwargs)"), "f([**kw]args)");
        // The accent is marked with its letter, however it is written.
        assert_eq!(shown("cafe", "Le cafe\u{301}!"), "Le [cafe\u{301}]!");
        assert_eq!(shown("登录", "修正登录重定向"), "修正[登录]重定向");
    }

    #[test]
    fn a_long_line_is_cut_around_the_match() {
        let text = format!("{}needle {}", "word ".repeat(100), "after ".repeat(100));
        let line = shown("needle", &text);
        assert!(line.starts_with("…word ") && line.ends_with('…'), "{line}");
        assert!(line.contains(" [needle] after "), "{line}");
        assert!(line.chars().count() <= LINE_CHARS + 4, "{line}");
        // Nothing to cut at, and characters of several bytes.
        let line = shown("登录", &format!("{}登录", "修".repeat(400)));
        assert!(line.ends_with("修[登录]"), "{line}");
    }

    fn said(id: Option<&str>, text: &str) -> Value {
        let mut v = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": text },
        });
        if let Some(id) = id {
            v["messageId"] = json!(id);
        }
        v
    }

    fn search(events: &[Value], query: &str) -> Found {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s").unwrap();
        for e in events {
            log.append(e).unwrap();
        }
        let query = Query::new(query).unwrap();
        in_log(&path_in(dir.path(), "s"), &query, || false).unwrap()
    }

    fn seqs(f: &Found) -> Vec<u64> {
        f.matches.iter().map(|m| m.seq).collect()
    }

    #[test]
    fn a_match_can_span_the_pieces_of_a_message() {
        let events = [
            said(Some("a"), "I found the red"),
            said(Some("a"), "irect in caf"),
            // Draws nothing, so the message goes on.
            json!({ "sessionUpdate": "usage_update", "used": 1 }),
            said(Some("a"), "e\u{301}.ts"),
            said(Some("b"), "Other"),
        ];
        let f = search(&events, "redirect");
        assert_eq!(seqs(&f), [1], "where it starts");
        assert_eq!(f.matches[0].from, From::Engine);
        assert_eq!(seqs(&search(&events, "café")), [2]);
        assert!(search(&events, "tsOther").matches.is_empty());
        // Without ids, what comes between ends a message.
        let events = [
            said(None, "one"),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t" }),
            said(None, "two"),
        ];
        assert!(search(&events, "onetwo").matches.is_empty());
        assert_eq!(seqs(&search(&events, "two")), [3]);
    }

    #[test]
    fn only_what_was_said_is_looked_at() {
        let mut sub = said(Some("s"), "secret");
        sub["_meta"] = json!({ "ikenga": { "parentToolUseId": "t" } });
        let events = [
            json!({ "type": "prompt_queued", "client_id": "c", "text": "secret" }),
            json!({ "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "secret" } }),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t",
                "rawInput": { "command": "echo secret" } }),
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t",
                "content": [{ "type": "content", "content": {
                    "type": "text", "text": "secret \"agent_message_chunk\" \"user_message\"" } }] }),
            json!({ "type": "question_resolved", "answers": { "q": "secret" } }),
            json!({ "type": "file", "path": "/w/secret", "name": "secret" }),
            sub,
            json!({ "type": "user_message", "content": [
                { "type": "attachment", "id": "a", "path": "/x/secret", "name": "secret" },
                { "type": "text", "text": "my words" }] }),
        ];
        assert_eq!(search(&events, "secret"), Found::default());
        let f = search(&events, "words");
        assert_eq!((seqs(&f), f.matches[0].from), (vec![8], From::Person));
    }

    #[test]
    fn the_newest_few_are_kept() {
        let events: Vec<_> = (0..5).map(|i| said(Some(&i.to_string()), "same")).collect();
        let f = search(&events, "same");
        assert_eq!((seqs(&f), f.more), (vec![5, 4, 3], true));
        let f = search(&events[..3], "same");
        assert_eq!((seqs(&f), f.more), (vec![3, 2, 1], false));
    }

    #[test]
    fn a_damaged_log_is_read_as_far_as_it_makes_sense() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s").unwrap();
        log.append(&said(Some("a"), "first")).unwrap();
        let path = path_in(dir.path(), "s");
        let mut raw = std::fs::read(&path).unwrap();
        raw.extend(b"\xff \"agent_message_chunk\" not json\n");
        raw.extend(br#"{"event":{"content":{"text":"half","type":"text"},"sessionUpdate":"agent_message_chunk"},"seq":3,"time":1}"#);
        std::fs::write(&path, raw).unwrap();
        let look = |q| in_log(&path, &Query::new(q).unwrap(), || false).unwrap();
        assert_eq!(seqs(&look("first")), [1]);
        assert!(look("half").matches.is_empty(), "still being written");
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(in_log(&link, &Query::new("first").unwrap(), || false).is_err());
        }
    }
}
