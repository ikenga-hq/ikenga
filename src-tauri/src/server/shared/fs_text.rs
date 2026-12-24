//! `fs_search_text`: which files under some folders hold a text, and on which
//! lines.
//!
//! It opens whatever is there, for people who may be guests, on drives that may be
//! slow. So it is bounded in every direction (below), looks at the clock between
//! any two reads, and asks `may_read` of each file just before it opens it: the
//! same question as for opening the file in a window. Links aren't followed.
//! `.git` is never looked in, for anyone. Nothing is kept or logged, the words
//! searched for included.
//!
//! One search a person (`Searches`): a newer one ends the older.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::Semaphore;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use super::fs::IGNORED_DIRS;
use super::git::is_git_name;

const TIME: Duration = Duration::from_secs(5);
/// How much longer an answer may take when one read hangs, as on a drive that has
/// gone. The thread is left to it; the person's next search waits for it.
const HANGS: Duration = Duration::from_millis(500);
const FILE_BYTES: u64 = 1024 * 1024;
const FILE_LINES: usize = 20;
const LINES: usize = 1_000;
const LINE_CHARS: usize = 200;
const QUERY_CHARS: usize = 200;
/// Zero bytes in the first of these make a file no text.
const LOOK: usize = 8 * 1024;
/// Searches of everyone a project is shared with, together.
const GUESTS_AT_ONCE: usize = 3;

pub const REPLACED: &str = "a newer search has replaced this one";
pub const BUSY: &str = "busy: too many searches at once";

/// One line with the text in it, in pieces: whoever draws it needs no positions,
/// which mean something else in every language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Line {
    pub n: usize,
    pub before: String,
    pub hit: String,
    pub after: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    pub path: String,
    pub lines: Vec<Line>,
    /// It has more than are here.
    pub more: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stopped {
    Time,
    Lines,
}

/// Files that weren't looked in, though they were in the way.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub big: usize,
    pub binary: usize,
    /// In use by another program, not allowed by the system, or not on this
    /// computer (OneDrive).
    pub unread: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct TextSearchResult {
    pub files: Vec<Found>,
    pub stopped: Option<Stopped>,
    pub skipped: Skipped,
    /// Folders asked for that couldn't be looked in.
    pub unopened: Vec<String>,
}

pub struct Query {
    pub roots: Vec<String>,
    pub text: String,
    pub show_hidden: bool,
    pub show_ignored: bool,
}

/// Who asks.
pub enum Who {
    /// Whoever's computer or account it is.
    Owner,
    /// Someone it is shared with, by their id.
    Guest(String),
}

type Turn = Arc<tokio::sync::Mutex<()>>;

#[derive(Default)]
struct Person {
    turn: Turn,
    stop: Arc<AtomicBool>,
}

/// The searches that are running.
pub struct Searches {
    people: Mutex<HashMap<Option<String>, Person>>,
    guests: Arc<Semaphore>,
}

impl Default for Searches {
    fn default() -> Self {
        Searches {
            people: Mutex::default(),
            guests: Arc::new(Semaphore::new(GUESTS_AT_ONCE)),
        }
    }
}

/// Ends the search when the one who asked has gone: a request that is dropped, as
/// its window closes or its connection breaks, drops this.
struct StopOnDrop(Arc<AtomicBool>);
impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

impl Searches {
    /// Search. `resolve` turns a folder as it was asked for into the one to walk, or
    /// says why not; `may_read` is asked of every file, and `skip` of every entry.
    ///
    /// An empty text only ends this person's search.
    pub async fn run(
        &self,
        who: Who,
        query: Query,
        resolve: impl Fn(&str) -> Result<PathBuf, String>,
        may_read: impl Fn(&Path) -> bool + Send + 'static,
        skip: impl Fn(&std::fs::DirEntry) -> bool + Send + 'static,
    ) -> Result<TextSearchResult, String> {
        self.run_within(TIME, who, query, resolve, may_read, skip).await
    }

    async fn run_within(
        &self,
        time: Duration,
        who: Who,
        query: Query,
        resolve: impl Fn(&str) -> Result<PathBuf, String>,
        may_read: impl Fn(&Path) -> bool + Send + 'static,
        skip: impl Fn(&std::fs::DirEntry) -> bool + Send + 'static,
    ) -> Result<TextSearchResult, String> {
        let guest = matches!(who, Who::Guest(_));
        let id = match who {
            Who::Owner => None,
            Who::Guest(id) => Some(id),
        };
        let stop = Arc::new(AtomicBool::new(false));
        let turn = {
            let mut people = self.people.lock().unwrap_or_else(|e| e.into_inner());
            // Those who aren't searching any more.
            people.retain(|_, p| Arc::strong_count(&p.turn) > 1);
            let person = people.entry(id).or_default();
            person.stop.store(true, Ordering::Relaxed);
            person.stop = stop.clone();
            person.turn.clone()
        };
        let _gone = StopOnDrop(stop.clone());

        let text = query.text.trim();
        if text.is_empty() {
            return Ok(TextSearchResult::default());
        }
        if text.chars().count() > QUERY_CHARS {
            return Err(format!("that is too long to search for ({QUERY_CHARS} letters at most)"));
        }
        let looks_for = Needle::new(text)?;

        let mut result = TextSearchResult::default();
        let mut roots = Vec::new();
        let mut why_not = None;
        for raw in &query.roots {
            match resolve(raw).and_then(|r| is_searchable(&r).map(|()| r)) {
                Ok(root) => roots.push(root),
                Err(e) => {
                    result.unopened.push(raw.clone());
                    why_not.get_or_insert(e);
                }
            }
        }
        if roots.is_empty() {
            return Err(why_not.unwrap_or_else(|| "no folder to search".into()));
        }

        // The one before ends at its next read. The turn is held by the thread, not
        // by this request: one that hangs keeps its place, and can't be piled upon.
        let turn = tokio::time::timeout(time, turn.lock_owned())
            .await
            .map_err(|_| BUSY.to_string())?;
        if stop.load(Ordering::Relaxed) {
            return Err(REPLACED.into());
        }
        let place = if guest {
            let place = self.guests.clone().try_acquire_owned();
            Some(place.map_err(|_| BUSY.to_string())?)
        } else {
            None
        };

        let so_far = Arc::new(Mutex::new(result));
        let mut walk = Walk {
            until: Instant::now() + time,
            stop: stop.clone(),
            looks_for,
            show_hidden: query.show_hidden,
            show_ignored: query.show_ignored,
            may_read,
            skip,
            lines: 0,
            out: so_far.clone(),
        };
        let work = tokio::task::spawn_blocking(move || {
            walk.all(roots);
            drop((turn, place));
        });
        let hung = match tokio::time::timeout(time + HANGS, work).await {
            Ok(Ok(())) => false,
            Ok(Err(e)) => return Err(format!("search failed: {e}")),
            Err(_) => true,
        };
        if stop.load(Ordering::Relaxed) {
            return Err(REPLACED.into());
        }
        let mut result = so_far.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if hung {
            result.stopped = Some(Stopped::Time);
        }
        Ok(result)
    }
}

/// A folder, and nothing of git's.
fn is_searchable(root: &Path) -> Result<(), String> {
    use std::path::Component;
    if root
        .components()
        .any(|c| matches!(c, Component::Normal(n) if is_git_name(n)))
    {
        return Err("a .git folder isn't searched".into());
    }
    match std::fs::metadata(root) {
        Ok(m) if m.is_dir() => Ok(()),
        Ok(_) => Err(format!("not a folder: {}", root.display())),
        Err(e) => Err(format!("{}: {e}", root.display())),
    }
}

/// The text to look for, in upper and lower case alike, and however its accents are
/// written: `é` is one letter on Windows and two in many files from a Mac.
struct Needle(regex::Regex);

impl Needle {
    fn new(text: &str) -> Result<Self, String> {
        let one: String = text.nfc().collect();
        let two: String = text.nfd().collect();
        let mut ways = vec![regex::escape(text)];
        for way in [one, two] {
            let way = regex::escape(&way);
            if !ways.contains(&way) {
                ways.push(way);
            }
        }
        regex::RegexBuilder::new(&ways.join("|"))
            .case_insensitive(true)
            .build()
            .map(Needle)
            .map_err(|_| "that can't be searched for".into())
    }
}

struct Walk<R, S> {
    until: Instant,
    stop: Arc<AtomicBool>,
    looks_for: Needle,
    show_hidden: bool,
    show_ignored: bool,
    may_read: R,
    skip: S,
    lines: usize,
    out: Arc<Mutex<TextSearchResult>>,
}

/// Why a file has no text to look in.
enum Not {
    Big,
    Binary,
    Unread,
    /// The clock, or a newer search.
    Over,
}

impl<R: Fn(&Path) -> bool, S: Fn(&std::fs::DirEntry) -> bool> Walk<R, S> {
    fn put<T>(&self, f: impl FnOnce(&mut TextSearchResult) -> T) -> T {
        f(&mut self.out.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Whether to go on; if not for the clock, that is said.
    fn goes_on(&self) -> bool {
        if self.stop.load(Ordering::Relaxed) {
            return false;
        }
        if Instant::now() >= self.until {
            self.put(|o| o.stopped = Some(Stopped::Time));
            return false;
        }
        true
    }

    /// Folder by folder, the nearest first, each in the order of its names.
    fn all(&mut self, roots: Vec<PathBuf>) {
        let mut todo = VecDeque::from(roots);
        while let Some(dir) = todo.pop_front() {
            if !self.goes_on() {
                return;
            }
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            let (mut files, mut dirs) = (Vec::new(), Vec::new());
            for entry in entries.flatten() {
                if !self.goes_on() {
                    return;
                }
                let name = entry.file_name();
                let shown = name.to_string_lossy();
                let Ok(kind) = entry.file_type() else { continue };
                if is_git_name(&name)
                    || (!self.show_hidden && shown.starts_with('.'))
                    || (kind.is_dir()
                        && !self.show_ignored
                        && IGNORED_DIRS.contains(&shown.as_ref()))
                    || (self.skip)(&entry)
                {
                    continue;
                }
                // A link is neither.
                if kind.is_dir() {
                    dirs.push(entry.path());
                } else if kind.is_file() {
                    files.push(entry.path());
                }
            }
            files.sort();
            dirs.sort();
            for file in files {
                if !self.goes_on() || !self.file(&file) {
                    return;
                }
            }
            todo.extend(dirs);
        }
    }

    /// Look in one file. False when that was all there is room for.
    fn file(&mut self, path: &Path) -> bool {
        // What they may not open isn't mentioned, not even as a number.
        if !(self.may_read)(path) {
            return true;
        }
        let text = match self.read(path) {
            Ok(text) => text,
            Err(Not::Over) => return self.goes_on(),
            Err(why) => {
                self.put(|o| match why {
                    Not::Big => o.skipped.big += 1,
                    Not::Binary => o.skipped.binary += 1,
                    Not::Unread | Not::Over => o.skipped.unread += 1,
                });
                return true;
            }
        };
        let (mut lines, mut more) = (Vec::new(), false);
        let (mut n, mut counted, mut from) = (1, 0, 0);
        while let Some(m) = self.looks_for.0.find_at(&text, from) {
            if lines.len() == FILE_LINES || self.lines == LINES {
                more = true;
                break;
            }
            n += memchr::memchr_iter(b'\n', &text.as_bytes()[counted..m.start()]).count();
            counted = m.start();
            let start = memchr::memrchr(b'\n', &text.as_bytes()[..m.start()]).map_or(0, |i| i + 1);
            let end = memchr::memchr(b'\n', &text.as_bytes()[m.end()..])
                .map_or(text.len(), |i| m.end() + i);
            lines.push(cut(n, &text[start..end], m.start() - start, m.end() - start));
            self.lines += 1;
            // Once a line.
            if end == text.len() {
                break;
            }
            from = end + 1;
        }
        if !lines.is_empty() {
            let path = path.to_string_lossy().into_owned();
            self.put(|o| o.files.push(Found { path, lines, more }));
        }
        if self.lines == LINES {
            self.put(|o| o.stopped = Some(Stopped::Lines));
            return false;
        }
        true
    }

    fn read(&self, path: &Path) -> Result<String, Not> {
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true);
        // It may have become a link or a pipe since it was listed.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
            // Kept elsewhere (OneDrive): to read it is to download it.
            const ELSEWHERE: u32 = 0x1000 | 0x4_0000 | 0x40_0000;
            let meta = std::fs::symlink_metadata(path).map_err(|_| Not::Unread)?;
            if meta.file_attributes() & ELSEWHERE != 0 {
                return Err(Not::Unread);
            }
            // FILE_FLAG_OPEN_REPARSE_POINT: the link itself, not what it leads to.
            opts.custom_flags(0x0020_0000);
        }
        let mut file = opts.open(path).map_err(|_| Not::Unread)?;
        let meta = file.metadata().map_err(|_| Not::Unread)?;
        if !meta.is_file() {
            return Err(Not::Unread);
        }
        if meta.len() > FILE_BYTES {
            return Err(Not::Big);
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        let mut piece = [0u8; 64 * 1024];
        loop {
            if !self.goes_on() {
                return Err(Not::Over);
            }
            match file.read(&mut piece) {
                Ok(0) => break,
                Ok(n) => bytes.extend_from_slice(&piece[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => return Err(Not::Unread),
            }
            // It is being written to.
            if bytes.len() as u64 > FILE_BYTES {
                return Err(Not::Big);
            }
        }
        decode(bytes).ok_or(Not::Binary)
    }
}

/// The text of a file, or `None` for one that is no text. UTF-8, and UTF-16 that
/// says so at its start. In any other encoding what is plain ASCII is found, and
/// the rest shows as `�`.
fn decode(bytes: Vec<u8>) -> Option<String> {
    let wide = |get: fn([u8; 2]) -> u16| {
        let units = bytes[2..].chunks_exact(2).map(|b| get([b[0], b[1]]));
        char::decode_utf16(units)
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect::<String>()
    };
    if bytes.starts_with(&[0xff, 0xfe]) {
        return Some(wide(u16::from_le_bytes));
    }
    if bytes.starts_with(&[0xfe, 0xff]) {
        return Some(wide(u16::from_be_bytes));
    }
    if memchr::memchr(0, &bytes[..bytes.len().min(LOOK)]).is_some() {
        return None;
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    };
    Some(match text.strip_prefix('\u{feff}') {
        Some(rest) => rest.to_string(),
        None => text,
    })
}

/// `line` around `start..end`, at most [`LINE_CHARS`] letters. A letter is what
/// people take for one: an accent stays on it, and an emoji in one piece.
fn cut(n: usize, line: &str, start: usize, end: usize) -> Line {
    // Nothing is gained by looking at more of a very long line than this.
    const FAR: usize = LINE_CHARS * 32;
    let near = |mut i: usize, down: bool| {
        while !line.is_char_boundary(i) {
            i = if down { i - 1 } else { i + 1 };
        }
        i
    };
    let (from, to) = (
        near(start.saturating_sub(FAR), false),
        near((end + FAR).min(line.len()), true),
    );
    let count = |s: &str| s.graphemes(true).count();

    let hit = &line[start..end];
    let hit_len = count(hit);
    let hit = if hit_len > LINE_CHARS {
        first(hit, LINE_CHARS)
    } else {
        hit.to_string()
    };
    let room = LINE_CHARS.saturating_sub(hit_len);
    let before = line[from..start].trim_start();
    let after = line[end..to].trim_end();
    // What comes before gets a third, or more where little comes after.
    let before_max = (room / 3).max(room.saturating_sub(count(after)));
    let before_len = count(before);
    let before = if before_len > before_max || (from > 0 && !before.is_empty()) {
        let skip = before_len.saturating_sub(before_max);
        format!("…{}", before.graphemes(true).skip(skip).collect::<String>())
    } else {
        before.to_string()
    };
    let after_max = room.saturating_sub(before_len.min(before_max));
    let after = if count(after) > after_max || to < line.len() {
        first(after, after_max)
    } else {
        after.to_string()
    };
    Line {
        n,
        before,
        hit,
        after,
    }
}

fn first(s: &str, most: usize) -> String {
    let mut out: String = s.graphemes(true).take(most).collect();
    out.push('…');
    out
}

#[cfg(test)]
#[path = "fs_text_tests.rs"]
mod tests;
