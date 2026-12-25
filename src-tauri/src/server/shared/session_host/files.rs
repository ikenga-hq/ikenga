//! Files in a conversation (docs/chat/spec.md §6.6): what people attach, and
//! what the engine made.
//!
//! An attachment lives in `<data-dir>/session-files/<session>/<id>/<name>`,
//! with `<id>.json` beside its folder saying what it is and whether a message
//! carries it. That is all there is: no table, so the folder, the log and a
//! restored database can't disagree about it. The data dir is out of reach of
//! every file arm (`server::reserved`) and backups take only the database.
//!
//! Only the session's own task changes the folder ([`super::session`]), so an
//! upload, a prompt and a deletion can't cross. An [`Upload`] writes beside
//! it, under a name nothing reads, until it is whole.
//!
//! No axum or Tauri here: the daemon's routes are `server::session_files`,
//! and the desktop's commands call the same functions.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use super::log::{now_ms, safe_id};
use super::{HostError, SessionHandle};
use crate::server::shared::download::sanitize_filename;
use crate::server::shared::wsl;

/// The largest attachment (`MAX_ATTACHMENT_BYTES` in `conversation/files.ts`).
pub const MAX_BYTES: u64 = 25 * 1024 * 1024;
/// `MAX_ATTACHMENTS` in `conversation/files.ts`.
pub const MAX_PER_PROMPT: usize = 10;
/// How long one that no message carries is kept.
const KEEP_UNSENT: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_NAME_BYTES: usize = 150;
const FOLDER: &str = "session-files";
const PART: &str = ".part-";

/// An uploaded file, as events carry it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: String,
    /// Absolute, on this machine.
    pub path: PathBuf,
    pub name: String,
    pub mime: String,
    pub size: u64,
}

impl Attachment {
    /// The answer to an upload: `SessionFile` in `conversation/files.ts`.
    pub fn to_session_file(&self) -> Value {
        json!({
            "attachmentId": self.id, "path": self.path,
            "name": self.name, "mime": self.mime, "size": self.size,
        })
    }

    /// A block of `user_message` and `prompt_queued`.
    pub(super) fn to_block(&self) -> Value {
        let mut block = json!(self);
        block["type"] = json!("attachment");
        block
    }
}

/// `<id>.json`.
#[derive(Debug, Serialize, Deserialize)]
struct Record {
    name: String,
    mime: String,
    size: u64,
    /// ms; when it was added, or last left without a message.
    since: i64,
    sent: bool,
}

// ─── a prompt's content ─────────────────────────────────────────────────────

/// What a prompt carries: text, and attachments by id.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PromptContent {
    pub text: String,
    pub attachments: Vec<String>,
}

impl From<String> for PromptContent {
    fn from(text: String) -> Self {
        Self {
            text,
            attachments: Vec::new(),
        }
    }
}

impl PromptContent {
    /// From a `prompt` message's blocks. A block this server doesn't know is
    /// refused, not left out.
    pub fn parse(blocks: &[Value]) -> Result<Self, HostError> {
        let mut texts = Vec::new();
        let mut attachments: Vec<String> = Vec::new();
        for b in blocks {
            match (b["type"].as_str(), b["text"].as_str(), b["id"].as_str()) {
                (Some("text"), Some(text), _) => texts.push(text),
                (Some("attachment"), _, Some(id)) => {
                    if !attachments.iter().any(|a| a == id) {
                        attachments.push(id.to_string());
                    }
                }
                _ => {
                    return Err(HostError::new(
                        "unsupported_content",
                        "A message can carry text and attachments only.",
                    ))
                }
            }
        }
        if attachments.len() > MAX_PER_PROMPT {
            return Err(HostError::new(
                "too_many_attachments",
                format!("A message can carry up to {MAX_PER_PROMPT} files."),
            ));
        }
        Ok(Self {
            text: texts.join("\n\n"),
            attachments,
        })
    }
}

// ─── one session's folder ───────────────────────────────────────────────────

/// Where every session's attachments are, given its log's folder.
pub(super) fn root_of(cache_dir: &Path) -> PathBuf {
    cache_dir.with_file_name(FOLDER)
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// The real path, spelled as other programs expect it: Windows' own answer
/// starts with `\\?\`, which most of them refuse.
fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    let real = path.canonicalize()?;
    #[cfg(windows)]
    if let Some(s) = real.to_str() {
        if let Some(share) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{share}")));
        }
        if let Some(plain) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(plain));
        }
    }
    Ok(real)
}

fn disk(e: std::io::Error) -> HostError {
    HostError::new("internal", format!("The file couldn't be stored ({e})."))
}

fn unknown() -> HostError {
    HostError::new(
        "unknown_attachment",
        "A file attached to this message is no longer here. Attach it again.",
    )
}

#[derive(Debug, Clone)]
pub(super) struct SessionFiles {
    dir: PathBuf,
}

impl SessionFiles {
    /// `session` was checked by whoever opened its log.
    pub(super) fn new(cache_dir: &Path, session: &str) -> Self {
        Self {
            dir: root_of(cache_dir).join(session),
        }
    }

    /// The folder the engine may read. Its parent is made here, so the real
    /// path is known before the first upload.
    pub(super) fn readable_dir(&self) -> Option<PathBuf> {
        let parent = self.dir.parent()?;
        private_dir(parent).ok()?;
        Some(real_path(parent).ok()?.join(self.dir.file_name()?))
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn record(&self, id: &str) -> Option<Record> {
        if !safe_id(id) {
            return None;
        }
        serde_json::from_slice(&std::fs::read(self.record_path(id)).ok()?).ok()
    }

    /// Whole or not at all: a half-written record would lose the file.
    fn write_record(&self, id: &str, record: &Record) -> std::io::Result<()> {
        let part = self.dir.join(format!("{PART}{}", uuid::Uuid::new_v4()));
        let written = create_private(&part)
            .and_then(|mut f| f.write_all(json!(record).to_string().as_bytes()))
            .and_then(|()| std::fs::rename(&part, self.record_path(id)));
        if written.is_err() {
            let _ = std::fs::remove_file(&part);
        }
        written
    }

    fn attachment(&self, id: &str, record: &Record) -> Option<Attachment> {
        let path = real_path(&self.dir.join(id).join(&record.name)).ok()?;
        path.is_file().then(|| Attachment {
            id: id.to_string(),
            path,
            name: record.name.clone(),
            mime: record.mime.clone(),
            size: record.size,
        })
    }

    /// The attachment, and whether a message carries it.
    fn get(&self, id: &str) -> Option<(Attachment, bool)> {
        let record = self.record(id)?;
        Some((self.attachment(id, &record)?, record.sent))
    }

    pub(super) fn resolve(&self, ids: &[String]) -> Result<Vec<Attachment>, HostError> {
        ids.iter()
            .map(|id| self.get(id).map(|(a, _)| a).ok_or_else(unknown))
            .collect()
    }

    /// Keep a finished upload.
    pub(super) fn add(&self, mut staged: Staged) -> Result<Attachment, HostError> {
        let id = uuid::Uuid::new_v4().to_string();
        let record = Record {
            name: std::mem::take(&mut staged.name),
            mime: std::mem::take(&mut staged.mime),
            size: staged.size,
            since: now_ms(),
            sent: false,
        };
        let dir = self.dir.join(&id);
        let kept = private_dir(&dir)
            .and_then(|()| std::fs::rename(&staged.part, dir.join(&record.name)))
            .and_then(|()| self.write_record(&id, &record));
        if let Err(e) = kept {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(disk(e));
        }
        self.attachment(&id, &record).ok_or_else(unknown)
    }

    /// Note that a message carries these, or no longer does.
    pub(super) fn set_sent<'a>(
        &self,
        ids: impl IntoIterator<Item = &'a str>,
        sent: bool,
    ) -> Result<(), HostError> {
        for id in ids {
            let mut record = self.record(id).ok_or_else(unknown)?;
            if record.sent != sent {
                record.sent = sent;
                record.since = now_ms();
                self.write_record(id, &record).map_err(disk)?;
            }
        }
        Ok(())
    }

    /// Take back one that no message carries.
    pub(super) fn remove(&self, id: &str) -> Result<(), HostError> {
        let gone = || HostError::new("not_found", "That file is no longer here.");
        let record = self.record(id).ok_or_else(gone)?;
        if record.sent {
            return Err(HostError::new(
                "attachment_sent",
                "A message carries this file, so it stays until the conversation is deleted.",
            ));
        }
        self.erase(id).map_err(disk)
    }

    fn erase(&self, id: &str) -> std::io::Result<()> {
        // The record goes first: without it nothing finds the rest.
        for gone in [
            std::fs::remove_file(self.record_path(id)),
            std::fs::remove_dir_all(self.dir.join(id)),
        ] {
            match gone {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }

    pub(super) fn remove_all(&self) -> std::io::Result<()> {
        match std::fs::remove_dir_all(&self.dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// What has gone unsent for a day by `now`, and uploads that never
    /// finished: names in the folder.
    fn stale(&self, now: i64) -> Vec<String> {
        let keep = KEEP_UNSENT.as_millis() as i64;
        let touched_long_ago = |path: &Path| {
            std::fs::symlink_metadata(path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .is_some_and(|t| t.as_millis() as i64 + keep < now)
        };
        let entries = std::fs::read_dir(&self.dir).into_iter().flatten().flatten();
        entries
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let old = if let Some(id) = name.strip_suffix(".json") {
                    self.record(id)
                        .is_some_and(|r| !r.sent && r.since + keep < now)
                } else if name.starts_with(PART) {
                    touched_long_ago(&e.path())
                } else {
                    // A folder whose record was never written.
                    !self.record_path(&name).exists() && touched_long_ago(&e.path())
                };
                old.then_some(name)
            })
            .collect()
    }

    pub(super) fn has_stale(&self, now: i64) -> bool {
        !self.stale(now).is_empty()
    }

    pub(super) fn remove_stale(&self, now: i64) {
        for name in self.stale(now) {
            let gone = if name.starts_with(PART) {
                std::fs::remove_file(self.dir.join(&name))
            } else {
                self.erase(name.strip_suffix(".json").unwrap_or(&name))
            };
            if let Err(e) = gone {
                tracing::warn!("session files: {name} not removed: {e}");
            }
        }
    }
}

fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

// ─── uploading ──────────────────────────────────────────────────────────────

/// A whole upload, not yet an attachment. Removed if it never becomes one.
pub(super) struct Staged {
    part: PathBuf,
    name: String,
    mime: String,
    size: u64,
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.part);
    }
}

/// A file on its way in: [`SessionHandle::upload`], then [`Self::write`] for
/// each piece, then [`Self::finish`]. Dropping it leaves nothing behind.
pub struct Upload {
    staged: Staged,
    file: tokio::fs::File,
    /// Its first bytes, which say whether it is a picture.
    head: Vec<u8>,
}

const HEAD_BYTES: usize = 16;

pub fn too_large() -> HostError {
    HostError::new(
        "too_large",
        format!("Files can be up to {} MB.", MAX_BYTES / 1024 / 1024),
    )
}

impl Upload {
    async fn begin(
        files: &SessionFiles,
        name: &str,
        mime: Option<&str>,
    ) -> Result<Self, HostError> {
        let name = safe_name(name);
        let mime = mime
            .filter(|m| is_mime(m))
            .map(str::to_ascii_lowercase)
            .unwrap_or_else(|| mime_of(Path::new(&name)));
        let root = files.dir.parent().unwrap_or(&files.dir);
        private_dir(root)
            .and_then(|()| private_dir(&files.dir))
            .map_err(disk)?;
        let part = files.dir.join(format!("{PART}{}", uuid::Uuid::new_v4()));
        let file = create_private(&part).map_err(disk)?;
        Ok(Self {
            staged: Staged {
                part,
                name,
                mime,
                size: 0,
            },
            file: tokio::fs::File::from_std(file),
            head: Vec::new(),
        })
    }

    pub async fn write(&mut self, piece: &[u8]) -> Result<(), HostError> {
        self.staged.size += piece.len() as u64;
        if self.staged.size > MAX_BYTES {
            return Err(too_large());
        }
        let missing = HEAD_BYTES - self.head.len();
        self.head
            .extend_from_slice(&piece[..missing.min(piece.len())]);
        self.file.write_all(piece).await.map_err(disk)
    }

    /// Hand it to `session`, the one it was started for.
    pub async fn finish(self, session: &SessionHandle) -> Result<Attachment, HostError> {
        let Self {
            mut staged,
            mut file,
            head,
        } = self;
        file.flush().await.map_err(disk)?;
        drop(file);
        if staged.size == 0 {
            return Err(HostError::new("empty_file", "This file is empty."));
        }
        // What it is, not what it says it is: this decides what the engine
        // and the reader's browser are told to expect.
        if let Some(picture) = picture_type(&head) {
            staged.mime = picture.to_string();
        } else if PICTURES.contains(&staged.mime.as_str()) {
            staged.mime = "application/octet-stream".to_string();
        }
        session.keep_upload(staged).await
    }
}

impl SessionHandle {
    fn files(&self) -> &SessionFiles {
        &self.files
    }

    /// Start receiving a file. `size`, when the sender says it, refuses one
    /// that is too large before any of it arrives.
    pub async fn upload(
        &self,
        name: &str,
        mime: Option<&str>,
        size: Option<u64>,
    ) -> Result<Upload, HostError> {
        if size.is_some_and(|s| s > MAX_BYTES) {
            return Err(too_large());
        }
        if self.status.borrow().session.archived_at.is_some() {
            return Err(super::archived());
        }
        Upload::begin(self.files(), name, mime).await
    }

    /// An attachment to read. `sent_only`: just the ones a message carries,
    /// which is all that someone else may see.
    pub fn attachment(&self, id: &str, sent_only: bool) -> Result<Attachment, HostError> {
        self.files()
            .get(id)
            .filter(|(_, sent)| *sent || !sent_only)
            .map(|(a, _)| a)
            .ok_or_else(|| HostError::new("not_found", "That file is no longer here."))
    }
}

/// A name that is safe in every file system and in a prompt.
fn safe_name(name: &str) -> String {
    // A browser may send a whole path; only its last part is a name.
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = sanitize_filename(last)
        .chars()
        .map(|c| if "<>:|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim_matches([' ', '.']);
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((stem, ext)) if ext.len() <= 16 => (stem.trim_end(), format!(".{ext}")),
        _ => (clean, String::new()),
    };
    let mut end = stem.len().min(MAX_NAME_BYTES - ext.len());
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    let stem = stem[..end].trim_end_matches([' ', '.']);
    // Windows' devices, whatever the extension.
    let upper = stem.to_ascii_uppercase();
    let device = ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str())
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.ends_with(|c: char| c.is_ascii_digit()));
    match (stem.is_empty(), device) {
        (true, _) => format!("file{ext}"),
        (_, true) => format!("_{stem}{ext}"),
        _ => format!("{stem}{ext}"),
    }
}

fn is_mime(s: &str) -> bool {
    let part = |p: &str| {
        !p.is_empty()
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&b))
    };
    s.len() <= 127 && s.split_once('/').is_some_and(|(a, b)| part(a) && part(b))
}

/// The pictures an engine takes as pictures.
const PICTURES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

pub(super) fn is_picture(mime: &str) -> bool {
    PICTURES.contains(&mime)
}

fn picture_type(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if head.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// By extension.
fn mime_of(path: &Path) -> String {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    match ext.to_ascii_lowercase().as_str() {
        // `mime_guess` takes TypeScript for a video stream.
        "ts" | "tsx" | "mts" | "cts" => "text/x-typescript".to_string(),
        "pen" => "application/x-pencil".to_string(),
        _ => mime_guess::from_path(path)
            .first_or_octet_stream()
            .essence_str()
            .to_string(),
    }
}

// ─── files the engine made ──────────────────────────────────────────────────

/// A tool call that may leave a file behind.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Making {
    /// It writes this file.
    Edit(String),
    /// It runs this command.
    Command(String),
}

impl Making {
    /// From an ACP `tool_call`.
    pub(super) fn of(call: &Value) -> Option<Self> {
        match call["kind"].as_str()? {
            "edit" => {
                let path = call["locations"][0]["path"].as_str();
                let path = path.or_else(|| call["content"][0]["path"].as_str())?;
                Some(Self::Edit(path.to_string()))
            }
            "execute" => {
                let command = &call["rawInput"]["command"];
                let command = match command.as_array() {
                    Some(words) => words
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" "),
                    None => command.as_str().unwrap_or_default().to_string(),
                };
                Some(Self::Command(command))
            }
            _ => None,
        }
    }
}

/// What `src/viewer/` can show, less source code and data.
const SHOWN: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg", // pictures
    "mp4", "webm", "mov", "mkv", // video
    "mp3", "wav", "ogg", "flac", "m4a", "aac", // audio
    "pdf", "docx", "xlsx", "xls", "csv", "tsv", "md", "html", "htm", "pen", // documents
];
const MAX_MADE: usize = 20;
/// Names looked at in one command: a listing can hold thousands.
const MAX_NAMES: usize = 500;
/// A name with spaces in it is tried with up to this many words.
const MAX_WORDS: usize = 8;
/// File systems round times, some to two seconds.
const CLOCK_SLACK: Duration = Duration::from_secs(2);

/// A file the engine made or changed.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Made {
    pub path: PathBuf,
    pub modified: SystemTime,
    mime: String,
    size: u64,
}

impl Made {
    fn at(path: PathBuf) -> Option<Self> {
        let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file())?;
        Some(Self {
            mime: mime_of(&path),
            size: meta.len(),
            modified: meta.modified().ok()?,
            path,
        })
    }

    pub(super) fn event(&self, tool_call_id: &str) -> Value {
        let name = self.path.file_name().unwrap_or_default().to_string_lossy();
        json!({
            "type": "file", "path": self.path, "name": name,
            "mime": self.mime, "size": self.size, "tool_call_id": tool_call_id,
        })
    }
}

/// The files a finished tool call made (docs/chat/spec.md §6.6). Reads the
/// disk, so not on the session's task.
pub(super) fn made_by(
    call: &Making,
    output: &str,
    cwd: &str,
    started: SystemTime,
    failed: bool,
) -> Vec<Made> {
    let real = |path: &str| real_path(&Path::new(cwd).join(host_path(path, cwd))).ok();
    let command = match call {
        Making::Edit(_) if failed => return Vec::new(),
        Making::Edit(path) => return real(path).and_then(Made::at).into_iter().collect(),
        Making::Command(c) => c,
    };
    let Ok(folder) = real_path(Path::new(cwd)) else {
        return Vec::new();
    };
    let since = started.checked_sub(CLOCK_SLACK).unwrap_or(started);
    let mut seen = HashSet::new();
    let mut made = Vec::new();
    for spellings in names_in(command).chain(names_in(output)).take(MAX_NAMES) {
        let Some(path) = spellings.iter().find_map(|s| real(s)) else {
            continue;
        };
        if !path.starts_with(&folder) || !seen.insert(path.clone()) {
            continue;
        }
        made.extend(Made::at(path).filter(|m| m.modified >= since));
        if made.len() == MAX_MADE {
            break;
        }
    }
    made
}

/// Every place `text` names a file of a [`SHOWN`] type: the ways to read each
/// name, shortest first, because one with spaces could start anywhere.
fn names_in(text: &str) -> impl Iterator<Item = Vec<String>> + '_ {
    text.lines().flat_map(|line| {
        line.match_indices('.').filter_map(move |(dot, _)| {
            let rest = &line[dot + 1..];
            let len = rest
                .find(|c: char| !c.is_ascii_alphanumeric())
                .unwrap_or(rest.len());
            let (ext, after) = rest.split_at(len);
            if !SHOWN.contains(&ext.to_ascii_lowercase().as_str())
                || after.starts_with(['_', '-'])
                || after
                    .strip_prefix('.')
                    .is_some_and(|a| a.starts_with(|c: char| c.is_ascii_alphanumeric()))
            {
                return None;
            }
            let name = &line[..dot + 1 + len];
            let ends = |c: char| c.is_whitespace() || "'\"`=:,;()[]<>|".contains(c);
            let mut spellings: Vec<String> = Vec::new();
            let mut from = dot;
            while spellings.len() < MAX_WORDS {
                let start = line[..from]
                    .char_indices()
                    .rev()
                    .find(|(_, c)| ends(*c))
                    .map_or(0, |(i, c)| i + c.len_utf8());
                let one = name[start..].trim().replace("\\ ", " ");
                if start < dot && !one.is_empty() && spellings.last() != Some(&one) {
                    spellings.push(one);
                }
                match line[..start].char_indices().next_back() {
                    Some((before, _)) => from = before,
                    None => break,
                }
            }
            Some(spellings)
        })
    })
}

// ─── an engine inside WSL ───────────────────────────────────────────────────

/// A path the engine gave, as this process opens it. Only an engine running
/// inside WSL spells them differently.
fn host_path(path: &str, cwd: &str) -> String {
    let expanded = shellexpand::tilde(path).into_owned();
    if cfg!(windows) {
        wsl_to_windows(&expanded, cwd).unwrap_or(expanded)
    } else {
        expanded
    }
}

fn wsl_to_windows(path: &str, cwd: &str) -> Option<String> {
    let rest = path.strip_prefix('/')?;
    if let Some(drive) = rest.strip_prefix("mnt/") {
        let (letter, tail) = drive.split_once('/')?;
        if letter.len() == 1 && letter.as_bytes()[0].is_ascii_alphabetic() {
            let tail = tail.replace('/', "\\");
            return Some(format!("{}:\\{tail}", letter.to_ascii_uppercase()));
        }
    }
    let (distro, _) = wsl::unc_to_linux(cwd)?;
    let tail = rest.replace('/', "\\");
    Some(format!("\\\\wsl.localhost\\{distro}\\{tail}"))
}

/// A path of this machine, as a program inside WSL opens it.
pub(super) fn windows_to_wsl(path: &str) -> String {
    if let Some((_, linux)) = wsl::unc_to_linux(path) {
        return linux;
    }
    let slashes = path.replace('\\', "/");
    match slashes.split_once(":/") {
        Some((drive, tail)) if drive.len() == 1 => {
            format!("/mnt/{}/{tail}", drive.to_ascii_lowercase())
        }
        _ => slashes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_made_safe() {
        for (given, kept) in [
            ("photo.JPG", "photo.JPG"),
            ("../../etc/passwd", "passwd"),
            (r"C:\Users\me\scan 1.pdf", "scan 1.pdf"),
            ("..", "download"),
            ("", "download"),
            (".env", "env"),
            ("a\nb\u{202E}c.png", "abc.png"),
            ("what? \"this\".txt", "what_ _this_.txt"),
            ("con.txt", "_con.txt"),
            ("trailing. .pdf", "trailing.pdf"),
            ("naïve — draft.md", "naïve — draft.md"),
        ] {
            assert_eq!(safe_name(given), kept, "{given:?}");
        }
        let long = safe_name(&format!("{}.pdf", "é".repeat(400)));
        assert!(long.len() <= MAX_NAME_BYTES && long.ends_with("é.pdf"));
        assert!(safe_name(&"x".repeat(5000)).len() <= MAX_NAME_BYTES);
    }

    #[test]
    fn pictures_are_known_by_their_first_bytes() {
        assert_eq!(picture_type(b"\x89PNG\r\n\x1a\n..."), Some("image/png"));
        assert_eq!(picture_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(picture_type(b"GIF89a"), Some("image/gif"));
        assert_eq!(picture_type(b"RIFF1234WEBPVP8 "), Some("image/webp"));
        assert_eq!(picture_type(b"RIFF1234WAVEfmt "), None);
        assert_eq!(picture_type(b""), None);
        assert!(is_mime("application/pdf") && is_mime("image/svg+xml"));
        for bad in ["", "pdf", "a/b/c", "text/plain; charset=x", "a/b\r\nX: y"] {
            assert!(!is_mime(bad), "{bad:?}");
        }
        assert_eq!(mime_of(Path::new("a.ts")), "text/x-typescript");
        assert_eq!(mime_of(Path::new("a.PNG")), "image/png");
    }

    #[test]
    fn a_prompt_is_text_and_attachments_and_nothing_else() {
        let parse = |v: Value| PromptContent::parse(v.as_array().unwrap());
        let ok = parse(json!([
            {"type":"attachment","id":"a"}, {"type":"text","text":"one"},
            {"type":"attachment","id":"a"}, {"type":"text","text":"two"},
        ]))
        .unwrap();
        assert_eq!(ok.text, "one\n\ntwo");
        assert_eq!(ok.attachments, ["a"]);
        for bad in [
            json!([{"type":"image","data":"x"}]),
            json!([{"type":"attachment"}]),
            json!([{"type":"text"}]),
            json!(["text"]),
        ] {
            assert_eq!(parse(bad).unwrap_err().code, "unsupported_content");
        }
        let many: Vec<Value> = (0..11)
            .map(|i| json!({"type":"attachment","id":i.to_string()}))
            .collect();
        assert_eq!(
            PromptContent::parse(&many).unwrap_err().code,
            "too_many_attachments"
        );
    }

    fn tool(text: &str, output: &str) -> (Making, String) {
        (Making::Command(text.to_string()), output.to_string())
    }

    fn names(made: &[Made], under: &Path) -> Vec<String> {
        made.iter()
            .map(|m| {
                m.path
                    .strip_prefix(under)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect()
    }

    #[test]
    fn a_command_is_searched_for_the_documents_it_names() {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::test_paths::real(tmp.path());
        let cwd = root.join("work");
        std::fs::create_dir_all(cwd.join("out")).unwrap();
        for f in [
            "out/chart.png",
            "My Report.pdf",
            "sheet.xlsx",
            "main.rs",
            "a.md.bak",
            "notes.md",
            "old.pdf",
        ] {
            std::fs::write(cwd.join(f), f).unwrap();
        }
        std::fs::write(root.join("outside.png"), "x").unwrap();
        let old = SystemTime::now() - Duration::from_secs(3600);
        let f = std::fs::File::options()
            .write(true)
            .open(cwd.join("old.pdf"))
            .unwrap();
        f.set_modified(old).unwrap();
        let started = SystemTime::now();
        let s = cwd.to_string_lossy().into_owned();
        let look =
            |(call, out): (Making, String)| names(&made_by(&call, &out, &s, started, false), &cwd);

        let made = look(tool(
            "python plot.py --out=out/chart.png && cat main.rs a.md.bak old.pdf ../outside.png",
            &format!("Saved to \"My Report.pdf\".\nWrote {s}/sheet.xlsx, and out/chart.png again"),
        ));
        assert_eq!(made, ["out/chart.png", "My Report.pdf", "sheet.xlsx"]);
        // Without quotes, and escaped.
        assert_eq!(look(tool("", "Wrote My Report.pdf")), ["My Report.pdf"]);
        assert_eq!(look(tool(r"cp x My\ Report.pdf", "")), ["My Report.pdf"]);
        assert_eq!(look(tool("", "see notes.md.")), ["notes.md"]);
        assert!(look(tool("ls", "missing.png chart.png .png")).is_empty());

        // What an edit wrote counts wherever it is and whatever it is.
        let edit = Making::Edit(cwd.join("main.rs").to_string_lossy().into_owned());
        assert_eq!(
            names(&made_by(&edit, "", &s, started, false), &cwd),
            ["main.rs"]
        );
        assert!(made_by(&edit, "", &s, started, true).is_empty());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("outside.png"), cwd.join("link.png")).unwrap();
            assert!(look(tool("open link.png", "")).is_empty());
        }
        for i in 0..30 {
            std::fs::write(cwd.join(format!("p{i}.png")), "x").unwrap();
        }
        let all: Vec<String> = (0..30).map(|i| format!("p{i}.png")).collect();
        assert_eq!(look(tool("make", &all.join("\n"))).len(), MAX_MADE);
    }

    #[test]
    fn paths_cross_into_wsl_and_back() {
        assert_eq!(
            windows_to_wsl(r"C:\Users\me\session-files\s\a b.pdf"),
            "/mnt/c/Users/me/session-files/s/a b.pdf"
        );
        assert_eq!(
            windows_to_wsl(r"\\wsl.localhost\Ubuntu\home\me\x"),
            "/home/me/x"
        );
        assert_eq!(
            wsl_to_windows("/mnt/d/work/a.png", r"D:\work").as_deref(),
            Some(r"D:\work\a.png")
        );
        assert_eq!(
            wsl_to_windows("/home/me/a.png", r"\\wsl.localhost\Ubuntu\home\me").as_deref(),
            Some(r"\\wsl.localhost\Ubuntu\home\me\a.png")
        );
        assert_eq!(wsl_to_windows("out/a.png", r"D:\work"), None);
    }

    #[test]
    fn an_unsent_file_goes_after_a_day_and_a_sent_one_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let files = SessionFiles::new(&tmp.path().join("chi-cache"), "s1");
        private_dir(&files.dir).unwrap();
        let add = |name: &str| {
            let part = files.dir.join(format!("{PART}{name}"));
            std::fs::write(&part, name).unwrap();
            files
                .add(Staged {
                    part,
                    name: name.into(),
                    mime: "text/plain".into(),
                    size: 1,
                })
                .unwrap()
        };
        let (unsent, sent) = (add("a.txt"), add("b.txt"));
        files.set_sent([sent.id.as_str()], true).unwrap();
        assert_eq!(files.remove(&sent.id).unwrap_err().code, "attachment_sent");
        std::fs::write(files.dir.join(".part-lost"), "x").unwrap();
        std::fs::create_dir(files.dir.join("no-record")).unwrap();
        let day = KEEP_UNSENT.as_millis() as i64;
        assert!(!files.has_stale(now_ms() + day / 2));
        files.remove_stale(now_ms() + day + 60_000);
        assert!(!unsent.path.exists());
        assert!(sent.path.is_file());
        assert_eq!(std::fs::read_dir(&files.dir).unwrap().count(), 2);
        // Taken back out of a message, its day starts again.
        files.set_sent([sent.id.as_str()], false).unwrap();
        files.remove(&sent.id).unwrap();
        assert_eq!(files.remove(&sent.id).unwrap_err().code, "not_found");
        assert_eq!(files.remove("../s2").unwrap_err().code, "not_found");
        assert_eq!(std::fs::read_dir(&files.dir).unwrap().count(), 0);
        files.remove_all().unwrap();
        files.remove_all().unwrap();
    }
}
