//! The event log of one session: `<chi-cache>/<id>.events.ndjson`.
//!
//! Line 0 is a header naming the session and the log's `epoch`. Every later
//! line is `{"seq", "time", "event"}`, `seq` counting from 1 with no gaps, so
//! a line's position in the file *is* its sequence number. Every event is
//! written here before any device sees it (docs/chat/spec.md §4.1), and a
//! device catches up by reading from here, never from a buffer that could
//! overflow.
//!
//! The log holds whatever the engine printed. It is created owner-only, in
//! the owner-only `chi-cache`, which no file arm can reach
//! (`server::reserved`).

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::server::shared::ai_account::Account;
use crate::server::shared::spending::{LIMIT_CODE, NOT_COUNTED};

/// The notice for a command that Ikenga carried out itself.
pub const COMMAND: &str = "command";
/// The notice for the engine's way into the person's browser, turned `on` or
/// off.
pub const CHROME: &str = "chrome";

/// One event as logged.
#[derive(Debug, Clone, PartialEq)]
pub struct Logged {
    pub seq: u64,
    pub time: i64,
    pub event: Value,
}

struct Inner {
    file: File,
    /// Byte offset of each event line; `offsets[seq - 1]`.
    offsets: Vec<u64>,
    len: u64,
}

pub struct EventLog {
    path: PathBuf,
    epoch: String,
    inner: Mutex<Inner>,
}

/// What an existing log says was still open when it was last written: how a
/// session interrupted by a server restart is put right.
#[derive(Debug, Default, PartialEq)]
pub struct Scan {
    /// Every `client_id` ever accepted, so a resend after a restart is still
    /// recognised.
    pub client_ids: HashSet<String>,
    /// Attachments of messages that ran.
    pub attachments: HashSet<String>,
    /// `turn_id` of a turn that started and never ended.
    pub open_turn: Option<String>,
    /// Request ids of permission asks nobody answered.
    pub open_asks: Vec<String>,
    pub open_questions: Vec<String>,
    /// Prompts still waiting: the `prompt_queued` events, oldest first.
    pub queued: Vec<Value>,
    /// How the last turn that ended did.
    pub last_end: Option<String>,
    /// The last thing that happened was that a spending limit held it.
    pub at_limit: bool,
    /// The engines that were said to spend without being counted.
    pub not_counted: HashSet<String>,
    /// The conversation was in a terminal: the `terminal_opened` event.
    pub terminal: Option<Value>,
    /// What the conversation has cost, whoever answered.
    pub total_cost_usd: Option<f64>,
    /// The engine's last reported running total, for the next turn's cost.
    pub engine_cost_usd: Option<f64>,
    pub engines: Engines,
    /// What the person last said about their browser, if anything.
    pub chrome: Option<bool>,
}

/// Who has had the conversation. All of it empty until the first switch
/// (docs/chat/spec.md §5.6).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Engines {
    /// Who has it since the last switch: engine and model.
    pub current: Option<(String, Option<String>)>,
    /// Who it began with.
    pub first: Option<String>,
    /// What is kept of each engine since it was last left.
    pub kept: HashMap<String, Kept>,
    /// The current engine hasn't been told what comes after this event.
    pub behind: Option<u64>,
    /// The running turn tells it. It counts once the engine answers.
    pub telling: bool,
    /// A turn has finished since the last switch, or before it was left.
    pub established: bool,
}

/// An engine that another took over from, for when it is asked again.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Kept {
    /// Its own id for the conversation.
    pub external_id: Option<String>,
    /// The last event it knows of.
    pub seen: u64,
    /// Its running total.
    pub cost_usd: Option<f64>,
    pub established: bool,
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// What it runs on.
    #[serde(default)]
    pub account: Option<Account>,
}

impl Engines {
    /// Hand the conversation to `engine`, and note what is `kept` of
    /// `previous`. Says what is known of `engine` from an earlier time.
    pub fn switch(
        &mut self,
        previous: &str,
        kept: Kept,
        engine: &str,
        model: Option<String>,
    ) -> Kept {
        self.first.get_or_insert_with(|| previous.to_string());
        self.kept.insert(previous.to_string(), kept);
        let known = self.kept.get(engine).cloned().unwrap_or_default();
        self.current = Some((engine.to_string(), model));
        self.behind = Some(known.seen);
        self.telling = false;
        self.established = known.established;
        known
    }

    /// The engine answers, so it has read what it was sent.
    pub fn answered(&mut self) {
        if std::mem::take(&mut self.telling) {
            self.behind = None;
        }
    }
}

/// Whether the engine says or does something in this update.
pub fn is_answer(update: &Value) -> bool {
    matches!(
        update["sessionUpdate"].as_str(),
        Some("agent_message_chunk" | "agent_thought_chunk" | "tool_call")
    )
}

impl Scan {
    fn apply(&mut self, event: &Value) {
        let text = |k: &str| event.get(k).and_then(Value::as_str).map(str::to_string);
        if is_answer(event) {
            self.engines.answered();
        }
        match event.get("type").and_then(Value::as_str) {
            Some("turn_started") => {
                self.open_turn = text("turn_id");
                self.at_limit = false;
            }
            Some("notice") if event["code"] == LIMIT_CODE => self.at_limit = true,
            Some("notice") if event["code"] == COMMAND => self.client_ids.extend(text("client_id")),
            Some("notice") if event["code"] == CHROME => self.chrome = event["on"].as_bool(),
            Some("notice") if event["code"] == NOT_COUNTED => {
                self.not_counted.extend(text("engine"));
            }
            Some("turn_ended") => {
                self.open_turn = None;
                self.last_end = text("reason");
                match self.last_end.as_deref() {
                    Some("end_turn") => {
                        self.engines.answered();
                        self.engines.established = true;
                    }
                    Some("cancelled") => self.engines.established = true,
                    _ => {}
                }
                self.engines.telling = false;
                let cost = |k: &str| event.get(k).and_then(Value::as_f64);
                if let Some(total) = cost("cost_total_usd") {
                    self.total_cost_usd = Some(total);
                    self.engine_cost_usd = cost("cost_engine_usd").or(Some(total));
                }
            }
            Some("engine_changed") => {
                let previous = event["previous"]["engine"].as_str();
                if let (Some(previous), Some(engine)) = (previous, text("engine")) {
                    let kept = serde_json::from_value(event["kept"].clone()).unwrap_or_default();
                    let known = self.engines.switch(previous, kept, &engine, text("model"));
                    self.engine_cost_usd = known.cost_usd;
                }
            }
            Some("prompt_queued") => {
                if let Some(id) = text("client_id") {
                    self.client_ids.insert(id);
                    self.queued.push(event.clone());
                }
            }
            Some("prompt_unqueued") => {
                if let Some(id) = text("client_id") {
                    self.queued.retain(|q| q["client_id"] != id.as_str());
                }
            }
            Some("user_message") => {
                if let Some(id) = text("client_id") {
                    self.queued.retain(|q| q["client_id"] != id.as_str());
                    self.client_ids.insert(id);
                }
                self.engines.telling = event["told"] == true;
                let blocks = event["content"].as_array().into_iter().flatten();
                self.attachments.extend(
                    blocks
                        .filter(|b| b["type"] == "attachment")
                        .filter_map(|b| b["id"].as_str().map(str::to_string)),
                );
            }
            Some("terminal_opened") => self.terminal = Some(event.clone()),
            Some("terminal_closed") => self.terminal = None,
            Some("ask_opened") => self.open_asks.extend(text("request_id")),
            Some("ask_resolved") => {
                let id = text("request_id");
                self.open_asks.retain(|a| Some(a) != id.as_ref());
            }
            Some("question_opened") => self.open_questions.extend(text("request_id")),
            Some("question_resolved") => {
                let id = text("request_id");
                self.open_questions.retain(|a| Some(a) != id.as_ref());
            }
            _ => {}
        }
    }
}

/// A session id that is safe as a file name. Ids are UUIDs we mint, but the
/// row they come back from can be written by `db_exec`.
pub fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn path_in(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.events.ndjson"))
}

fn open_file(path: &Path, create_new: bool) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create_new(create_new);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never through a planted symlink.
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path)
}

impl EventLog {
    /// Open session `id`'s log, or start one. The second value is what the
    /// existing log left open; the third is whether a new log was started.
    ///
    /// A half-written last line (the process died mid-write) is cut off. A
    /// file whose header can't be read is kept beside the new one, not
    /// deleted.
    pub fn open(dir: &Path, id: &str) -> Result<(Self, Scan, bool), String> {
        if !safe_id(id) {
            return Err(format!("not a session id: {id:?}"));
        }
        let path = path_in(dir, id);
        match open_file(&path, false) {
            Ok(file) => match Self::load(path.clone(), file, id)? {
                Some((log, scan)) => return Ok((log, scan, false)),
                None => {
                    let aside = dir.join(format!("{id}.events.{}.unreadable", now_ms()));
                    std::fs::rename(&path, &aside)
                        .map_err(|e| format!("set aside unreadable session log: {e}"))?;
                    tracing::warn!(
                        "session {id}: unreadable event log kept as {}",
                        aside.display()
                    );
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("open session log: {e}")),
        }
        let mut file = open_file(&path, true).map_err(|e| format!("create session log: {e}"))?;
        let epoch = uuid::Uuid::new_v4().to_string();
        let header = format!(
            "{}\n",
            json!({ "session": id, "epoch": epoch, "version": 1 })
        );
        file.write_all(header.as_bytes())
            .map_err(|e| format!("write session log: {e}"))?;
        let inner = Inner {
            file,
            offsets: Vec::new(),
            len: header.len() as u64,
        };
        Ok((
            Self {
                path,
                epoch,
                inner: Mutex::new(inner),
            },
            Scan::default(),
            true,
        ))
    }

    fn load(path: PathBuf, mut file: File, id: &str) -> Result<Option<(Self, Scan)>, String> {
        let mut raw = Vec::new();
        file.read_to_end(&mut raw)
            .map_err(|e| format!("read session log: {e}"))?;
        let whole = raw.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        if whole < raw.len() {
            file.set_len(whole as u64)
                .map_err(|e| format!("repair session log: {e}"))?;
            raw.truncate(whole);
        }
        let mut lines = raw.split_inclusive(|b| *b == b'\n');
        let Some(first) = lines.next() else {
            return Ok(None);
        };
        let header: Value = match serde_json::from_slice(first) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };
        let Some(epoch) = header.get("epoch").and_then(Value::as_str) else {
            return Ok(None);
        };
        if header.get("session").and_then(Value::as_str) != Some(id) {
            return Ok(None);
        }
        let mut scan = Scan::default();
        let mut offsets = Vec::new();
        let mut at = first.len() as u64;
        for line in lines {
            offsets.push(at);
            at += line.len() as u64;
            if let Ok(v) = serde_json::from_slice::<Value>(line) {
                scan.apply(&v["event"]);
            }
        }
        file.seek(SeekFrom::End(0))
            .map_err(|e| format!("seek session log: {e}"))?;
        Ok(Some((
            Self {
                path,
                epoch: epoch.to_string(),
                inner: Mutex::new(Inner {
                    file,
                    offsets,
                    len: at,
                }),
            },
            scan,
        )))
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn last_seq(&self) -> u64 {
        self.lock().offsets.len() as u64
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Append one event and return its sequence number. On a failed write the
    /// partial line is cut off, so the log stays readable.
    pub fn append(&self, event: &Value) -> Result<u64, String> {
        let mut inner = self.lock();
        let seq = inner.offsets.len() as u64 + 1;
        let line = format!(
            "{}\n",
            json!({ "seq": seq, "time": now_ms(), "event": event })
        );
        if let Err(e) = inner.file.write_all(line.as_bytes()) {
            let len = inner.len;
            let _ = inner.file.set_len(len);
            let _ = inner.file.seek(SeekFrom::Start(len));
            return Err(format!("write session log: {e}"));
        }
        let at = inner.len;
        inner.offsets.push(at);
        inner.len += line.len() as u64;
        Ok(seq)
    }

    /// Up to `limit` events with `seq > after`, oldest first. Stops early
    /// past ~1 MiB so one page of large tool results stays bounded, but
    /// always returns at least one event when there is one.
    pub fn read_after(&self, after: u64, limit: usize) -> Result<Vec<Logged>, String> {
        const PAGE_BYTES: u64 = 1024 * 1024;
        // The byte range is taken under the lock, the read is not: the file
        // is append-only, so what is there stays there.
        let (start, end) = {
            let inner = self.lock();
            let from = usize::try_from(after).unwrap_or(usize::MAX);
            if limit == 0 || from >= inner.offsets.len() {
                return Ok(Vec::new());
            }
            let start = inner.offsets[from];
            let mut to = from + 1;
            let end_of = |i: usize| inner.offsets.get(i).copied().unwrap_or(inner.len);
            while to < inner.offsets.len()
                && to - from < limit
                && end_of(to + 1) - start <= PAGE_BYTES
            {
                to += 1;
            }
            (start, end_of(to))
        };
        let mut file =
            open_file(&self.path, false).map_err(|e| format!("read session log: {e}"))?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("read session log: {e}"))?;
        let mut raw = vec![0u8; (end - start) as usize];
        file.read_exact(&mut raw)
            .map_err(|e| format!("read session log: {e}"))?;
        Ok(raw
            .split_inclusive(|b| *b == b'\n')
            .enumerate()
            .map(|(i, line)| {
                let v: Value = serde_json::from_slice(line).unwrap_or(Value::Null);
                Logged {
                    seq: after + 1 + i as u64,
                    time: v["time"].as_i64().unwrap_or(0),
                    event: match v.get("event") {
                        Some(e) => e.clone(),
                        // A damaged line is shown as one, never skipped.
                        None => json!({ "type": "unsupported", "engine_type": "damaged log line" }),
                    },
                }
            })
            .collect())
    }

    /// Up to `limit` events with `seq < before`, oldest first (older pages).
    pub fn read_before(&self, before: u64, limit: usize) -> Result<Vec<Logged>, String> {
        let last = self.last_seq();
        let end = before.saturating_sub(1).min(last);
        let mut at = end.saturating_sub(limit as u64);
        let mut out = Vec::new();
        while at < end {
            let page = self.read_after(at, (end - at) as usize)?;
            let Some(tail) = page.last() else { break };
            at = tail.seq;
            out.extend(page);
        }
        Ok(out)
    }

    /// Where a device with nothing stored starts: the most recent `recent`
    /// events, moved back (by at most as many again) to the start of a turn
    /// so it doesn't open in the middle of a sentence.
    pub fn recent_start(&self, recent: u64) -> u64 {
        let last = self.last_seq();
        let start = last.saturating_sub(recent);
        if start == 0 {
            return 0;
        }
        let window = self
            .read_before(start + 2, recent as usize)
            .unwrap_or_default();
        window
            .iter()
            .rev()
            .find(|l| l.event["type"] == "turn_started")
            .map_or(start, |l| l.seq - 1)
    }
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(i: usize) -> Value {
        json!({ "type": "t", "i": i })
    }

    #[test]
    fn events_are_numbered_from_one_and_read_back_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let (log, scan, created) = EventLog::open(dir.path(), "s1").unwrap();
        assert!(created);
        assert_eq!(scan, Scan::default());
        for i in 1..=5 {
            assert_eq!(log.append(&text(i)).unwrap(), i as u64);
        }
        let seqs = |v: Vec<Logged>| v.iter().map(|l| l.seq).collect::<Vec<_>>();
        assert_eq!(seqs(log.read_after(0, 100).unwrap()), [1, 2, 3, 4, 5]);
        assert_eq!(seqs(log.read_after(3, 1).unwrap()), [4]);
        assert!(log.read_after(5, 10).unwrap().is_empty());
        assert!(log.read_after(99, 10).unwrap().is_empty());
        assert_eq!(seqs(log.read_before(4, 2).unwrap()), [2, 3]);
        assert_eq!(seqs(log.read_before(u64::MAX, 2).unwrap()), [4, 5]);
        assert!(log.read_before(1, 5).unwrap().is_empty());
        assert_eq!(log.read_after(1, 1).unwrap()[0].event, text(2));
    }

    #[cfg(unix)]
    #[test]
    fn the_log_is_owner_only_and_never_follows_a_symlink() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (_log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        let mode = std::fs::metadata(path_in(dir.path(), "s1"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);

        let outside = dir.path().join("outside");
        std::fs::write(&outside, "keep me").unwrap();
        std::os::unix::fs::symlink(&outside, path_in(dir.path(), "s2")).unwrap();
        assert!(EventLog::open(dir.path(), "s2").is_err());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep me");
        assert!(EventLog::open(dir.path(), "../s3").is_err());
    }

    #[test]
    fn reopening_keeps_the_epoch_and_cuts_a_half_written_line() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        log.append(&text(1)).unwrap();
        let epoch = log.epoch().to_string();
        drop(log);
        let path = path_in(dir.path(), "s1");
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"{\"seq\":2,\"ti").unwrap();
        drop(f);

        let (log, _, created) = EventLog::open(dir.path(), "s1").unwrap();
        assert!(!created);
        assert_eq!(log.epoch(), epoch);
        assert_eq!(log.last_seq(), 1);
        assert_eq!(log.append(&text(2)).unwrap(), 2);
        assert_eq!(log.read_after(0, 10).unwrap().len(), 2);
    }

    #[test]
    fn a_missing_or_unreadable_log_starts_a_new_epoch() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        let first = log.epoch().to_string();
        drop(log);
        std::fs::remove_file(path_in(dir.path(), "s1")).unwrap();
        let (log, _, created) = EventLog::open(dir.path(), "s1").unwrap();
        assert!(created);
        assert_ne!(log.epoch(), first);
        drop(log);

        std::fs::write(path_in(dir.path(), "s1"), "not a header\n").unwrap();
        let (_, _, created) = EventLog::open(dir.path(), "s1").unwrap();
        assert!(created);
        let kept = std::fs::read_dir(dir.path())
            .unwrap()
            .filter(|e| {
                let name = e.as_ref().unwrap().file_name();
                name.to_string_lossy().ends_with(".unreadable")
            })
            .count();
        assert_eq!(kept, 1, "the unreadable file is kept");
    }

    #[test]
    fn the_scan_finds_what_was_left_open() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        for e in [
            json!({"type":"turn_started","turn_id":"t1"}),
            json!({"type":"user_message","client_id":"a"}),
            json!({"type":"turn_ended","turn_id":"t1","reason":"end_turn","cost_total_usd":0.25}),
            json!({"type":"turn_started","turn_id":"t2"}),
            json!({"type":"user_message","client_id":"b"}),
            json!({"type":"prompt_queued","client_id":"c"}),
            json!({"type":"prompt_queued","client_id":"d","text":"later"}),
            json!({"type":"prompt_unqueued","client_id":"c"}),
            json!({"type":"ask_opened","request_id":"r1"}),
            json!({"type":"ask_opened","request_id":"r2"}),
            json!({"type":"ask_resolved","request_id":"r1"}),
            json!({"type":"question_opened","request_id":"q1"}),
        ] {
            log.append(&e).unwrap();
        }
        drop(log);
        let (_, scan, _) = EventLog::open(dir.path(), "s1").unwrap();
        assert_eq!(scan.open_turn.as_deref(), Some("t2"));
        assert_eq!(scan.open_asks, ["r2"]);
        assert_eq!(scan.open_questions, ["q1"]);
        assert_eq!(
            scan.queued,
            [json!({"type":"prompt_queued","client_id":"d","text":"later"})]
        );
        assert_eq!(scan.last_end.as_deref(), Some("end_turn"));
        assert_eq!(scan.total_cost_usd, Some(0.25));
        assert_eq!(scan.client_ids.len(), 4);
    }

    #[test]
    fn a_new_device_starts_at_a_turn_when_one_is_near() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        for i in 1..=30 {
            let e = if i == 15 {
                json!({"type":"turn_started","turn_id":"t"})
            } else {
                text(i)
            };
            log.append(&e).unwrap();
        }
        // 30 - 10 = 20; the turn at 15 is within ten more.
        assert_eq!(log.recent_start(10), 14);
        // Nothing near: exactly the recent window.
        assert_eq!(log.recent_start(3), 27);
        assert_eq!(log.recent_start(200), 0);
    }

    #[test]
    fn a_page_is_bounded_but_never_empty() {
        let dir = tempfile::tempdir().unwrap();
        let (log, _, _) = EventLog::open(dir.path(), "s1").unwrap();
        let big = json!({ "type": "t", "text": "x".repeat(700 * 1024) });
        for _ in 0..3 {
            log.append(&big).unwrap();
        }
        assert_eq!(log.read_after(0, 100).unwrap().len(), 1);
        assert_eq!(log.read_before(u64::MAX, 3).unwrap().len(), 3);
    }
}
