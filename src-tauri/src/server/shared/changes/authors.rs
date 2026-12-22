//! Who changed which lines, from what sessions' hooks reported. Migration 0076.
//!
//! Claude Code's hooks tell the app before and after each edit tool runs. At
//! each of them the file is read and remembered as one fingerprint per line
//! (never its text), each with the session known to have written it. A line
//! gets a name only when
//!
//! * the hook reported an edit that wrote it, and
//! * it was found in the file where that edit put it,
//!
//! and keeps it only while it is still there. A line that changed between two
//! looks and that no report explains has no name. So "not known" covers what a
//! person typed, what a command an agent ran did, and engines without hooks:
//! they can't be told apart, and nothing here guesses.

use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use super::disk::{self, Node};
use super::parts::Hunk;
use super::*;

const SIZE_MAX: u64 = 1024 * 1024;
const LINES_MAX: usize = 30_000;
/// Removed runs remembered per file.
const REMOVED_MAX: usize = 400;
/// Comparing two versions gives up here; the lines between count as unknown.
const CELLS_MAX: usize = 6_000_000;
const KEEP_MS: i64 = 90 * 24 * 3600 * 1000;
/// Hooks must answer quickly: the session waits for them.
pub const HOOK_BUDGET: std::time::Duration = std::time::Duration::from_millis(1200);

/// 0: not known; else an index into `Known::who`, plus one.
type By = u16;

#[derive(Debug, Clone, Default, PartialEq)]
struct Known {
    who: Vec<Who>,
    lines: Vec<(u64, By)>,
    /// Runs of lines an edit took out.
    removed: Vec<(By, Vec<u64>)>,
    last: Option<Last>,
}

/// The last reported edit of a file, while the file is as that edit left it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Last {
    who: Who,
    at: i64,
    sha: String,
}

/// Who last changed a file, and when.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastChange {
    pub who: Who,
    /// ms.
    pub at: i64,
}

fn print(line: &[u8]) -> u64 {
    let l = line.strip_suffix(b"\n").unwrap_or(line);
    let l = l.strip_suffix(b"\r").unwrap_or(l);
    let d = Sha256::digest(l);
    u64::from_le_bytes(d[..8].try_into().unwrap_or_default())
}

fn prints(text: &[u8]) -> Vec<u64> {
    super::parts::lines(text).into_iter().map(print).collect()
}

/// A change between two versions, as ranges of each.
#[derive(Debug, PartialEq, Eq, Clone)]
struct Gap {
    old: std::ops::Range<usize>,
    new: std::ops::Range<usize>,
}

/// Longest common subsequence, as the gaps between matches.
fn gaps(a: &[u64], b: &[u64]) -> Vec<Gap> {
    let mut top = 0;
    while top < a.len() && top < b.len() && a[top] == b[top] {
        top += 1;
    }
    let mut end = 0;
    while end < a.len() - top && end < b.len() - top && a[a.len() - 1 - end] == b[b.len() - 1 - end]
    {
        end += 1;
    }
    let (x, y) = (&a[top..a.len() - end], &b[top..b.len() - end]);
    if x.is_empty() && y.is_empty() {
        return Vec::new();
    }
    let whole = vec![Gap {
        old: top..a.len() - end,
        new: top..b.len() - end,
    }];
    if x.is_empty() || y.is_empty() || (x.len() + 1).saturating_mul(y.len() + 1) > CELLS_MAX {
        return whole;
    }
    let w = y.len() + 1;
    let mut best = vec![0u32; (x.len() + 1) * w];
    for i in (0..x.len()).rev() {
        for j in (0..y.len()).rev() {
            best[i * w + j] = if x[i] == y[j] {
                best[(i + 1) * w + j + 1] + 1
            } else {
                best[(i + 1) * w + j].max(best[i * w + j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut i, mut j, mut from) = (0, 0, (0, 0));
    let mut flush = |from: (usize, usize), i: usize, j: usize| {
        if from != (i, j) {
            out.push(Gap {
                old: top + from.0..top + i,
                new: top + from.1..top + j,
            });
        }
    };
    while i < x.len() && j < y.len() {
        if x[i] == y[j] {
            flush(from, i, j);
            i += 1;
            j += 1;
            from = (i, j);
        } else if best[(i + 1) * w + j] >= best[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    flush(from, x.len(), y.len());
    out
}

impl Known {
    /// The names carried over to `now`: a line that is still there keeps its
    /// own, everything else is unknown.
    fn carried(&self, now: &[u64]) -> Vec<By> {
        let old: Vec<u64> = self.lines.iter().map(|l| l.0).collect();
        let mut by = vec![0; now.len()];
        let (mut i, mut j) = (0, 0);
        let mut gaps = gaps(&old, now);
        gaps.push(Gap {
            old: old.len()..old.len(),
            new: now.len()..now.len(),
        });
        for g in gaps {
            while i < g.old.start && j < g.new.start {
                by[j] = self.lines[i].1;
                i += 1;
                j += 1;
            }
            (i, j) = (g.old.end, g.new.end);
        }
        by
    }

    fn by(&mut self, who: &Who) -> By {
        let at = self.who.iter().position(|w| w.id == who.id);
        let at = at.unwrap_or_else(|| {
            self.who.push(who.clone());
            self.who.len() - 1
        });
        // A session can take a seat, or change it, between two edits.
        if who.seat.is_some() {
            self.who[at].seat = who.seat.clone();
        }
        at as By + 1
    }

    fn look(&mut self, now: &[u64]) {
        let by = self.carried(now);
        self.lines = now.iter().copied().zip(by).collect();
    }

    fn took_out(&mut self, by: By, run: &[u64]) {
        if !run.is_empty() {
            self.removed.push((by, run.to_vec()));
            let over = self.removed.len().saturating_sub(REMOVED_MAX);
            self.removed.drain(..over);
        }
    }

    /// Take in a finished edit. `had` is whether an earlier look exists.
    fn edited(&mut self, who: &Who, edit: &Edit, text: &str, had: bool) -> bool {
        let now = prints(text.as_bytes());
        let old: Vec<u64> = self.lines.iter().map(|l| l.0).collect();
        let changed = if had { gaps(&old, &now) } else { Vec::new() };
        let mut by = self.carried(&now);
        let me = self.by(who);
        let mut gone: Vec<Vec<u64>> = Vec::new();
        // The file shows what the report said it did.
        let mut shown = false;
        match edit {
            // The whole file is as it wrote it. What was there before is
            // needed to say which lines that changed.
            Edit::Whole(content) => {
                if *content == text {
                    // Written again as it was: nothing changed.
                    shown = !had || !changed.is_empty();
                    for g in &changed {
                        by[g.new.clone()].fill(me);
                        gone.push(old[g.old.clone()].to_vec());
                    }
                }
            }
            Edit::Swaps(swaps) => {
                for s in swaps {
                    for (at, before) in s.found_in(text) {
                        shown = true;
                        let end = at + s.new.len();
                        let first = text[..at].matches('\n').count();
                        let from = text[..at].rfind('\n').map_or(0, |i| i + 1);
                        let to = text[end..].find('\n').map_or(text.len(), |i| end + i + 1);
                        // Whole lines, as they were and as they are.
                        let to = if end > 0 && text[..end].ends_with('\n') && end > from {
                            end
                        } else {
                            to
                        };
                        let is = prints(text[from..to].as_bytes());
                        let was_text = [&text[from..at], before, &text[end..to]].concat();
                        let was = prints(was_text.as_bytes());
                        for g in gaps(&was, &is) {
                            for i in g.new.clone() {
                                if let Some(b) = by.get_mut(first + i) {
                                    *b = me;
                                }
                            }
                            gone.push(was[g.old.clone()].to_vec());
                        }
                    }
                    // An edit that only removes leaves nothing to find: what
                    // went since the last look must be what it said it took.
                    if s.new.is_empty() {
                        let took = prints(s.old.as_bytes());
                        for g in changed.iter().filter(|g| g.new.is_empty()) {
                            let run = &old[g.old.clone()];
                            if took.windows(run.len().max(1)).any(|w| w == run) {
                                shown = true;
                                gone.push(run.to_vec());
                            }
                        }
                    }
                }
            }
        }
        for run in gone {
            self.took_out(me, &run);
        }
        self.lines = now.into_iter().zip(by).collect();
        shown
    }

    /// Who made one run of changed lines, or nobody known.
    fn of(&self, by: &[By], h: &Hunk) -> Vec<Who> {
        let old: Vec<u64> = h.old.iter().map(|l| print(l)).collect();
        let took = |b: By| {
            self.removed
                .iter()
                .any(|(r, run)| *r == b && run.windows(old.len()).any(|w| w == old))
        };
        let mut all: Vec<By> = if h.new.is_empty() {
            let mut one: Vec<By> = self
                .removed
                .iter()
                .map(|r| r.0)
                .filter(|b| took(*b))
                .collect();
            one.dedup();
            // Two sessions took out the same lines at different times: only
            // the last one's removal is the one that stands, and which came
            // last is the order they were recorded in.
            one.last().copied().into_iter().collect()
        } else {
            let at = h.new_at();
            let Some(mine) = by.get(at..at + h.new.len()) else {
                return Vec::new();
            };
            if mine.contains(&0) {
                return Vec::new();
            }
            mine.to_vec()
        };
        all.sort_unstable();
        all.dedup();
        // Lines that went have to be explained as well.
        if !h.new.is_empty() && !old.is_empty() {
            let explained = old.iter().all(|l| {
                self.removed
                    .iter()
                    .any(|(b, run)| all.contains(b) && run.contains(l))
            });
            if !explained {
                return Vec::new();
            }
        }
        let mut who: Vec<Who> = all
            .into_iter()
            .filter_map(|b| self.who.get(b as usize - 1).cloned())
            .collect();
        who.sort();
        who
    }

    fn pack(&self) -> (String, Vec<u8>, String) {
        let mut b = Vec::with_capacity(self.lines.len() * 10);
        for (l, by) in &self.lines {
            b.extend_from_slice(&l.to_le_bytes());
            b.extend_from_slice(&by.to_le_bytes());
        }
        let hexes: Vec<(By, Vec<String>)> = self
            .removed
            .iter()
            .map(|(b, r)| (*b, r.iter().map(|l| format!("{l:x}")).collect()))
            .collect();
        (
            serde_json::to_string(&self.who).unwrap_or_default(),
            b,
            serde_json::to_string(&hexes).unwrap_or_default(),
        )
    }

    fn unpack(who: &str, lines: &[u8], removed: &str) -> Option<Known> {
        let hexes: Vec<(By, Vec<String>)> = serde_json::from_str(removed).ok()?;
        Some(Known {
            who: serde_json::from_str(who).ok()?,
            last: None,
            lines: lines
                .chunks_exact(10)
                .map(|c| {
                    (
                        u64::from_le_bytes(c[..8].try_into().unwrap_or_default()),
                        u16::from_le_bytes([c[8], c[9]]),
                    )
                })
                .collect(),
            removed: hexes
                .into_iter()
                .map(|(b, r)| {
                    let r = r.iter().filter_map(|h| u64::from_str_radix(h, 16).ok());
                    (b, r.collect())
                })
                .collect(),
        })
    }
}

struct Swap {
    old: String,
    new: String,
    all: bool,
}

impl Swap {
    /// Where the new text stands in the file, with the text it replaced. One
    /// place, unless the edit replaced every one: anywhere else would be a guess.
    fn found_in<'a>(&'a self, text: &str) -> Vec<(usize, &'a str)> {
        if self.new.is_empty() {
            return Vec::new();
        }
        let at: Vec<usize> = text.match_indices(&self.new).map(|m| m.0).collect();
        if at.len() != 1 && !self.all {
            return Vec::new();
        }
        at.into_iter().map(|i| (i, self.old.as_str())).collect()
    }
}

enum Edit {
    Whole(String),
    Swaps(Vec<Swap>),
}

fn lf(s: &str) -> String {
    s.replace("\r\n", "\n")
}

fn edit_of(tool: &str, input: &Value) -> Option<Edit> {
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(lf);
    let swap = |v: &Value| {
        Some(Swap {
            old: text(v, "old_string")?,
            new: text(v, "new_string")?,
            all: v
                .get("replace_all")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    };
    match tool {
        "Write" => Some(Edit::Whole(text(input, "content")?)),
        "Edit" => Some(Edit::Swaps(vec![swap(input)?])),
        "MultiEdit" => {
            let all: Option<Vec<Swap>> = input.get("edits")?.as_array()?.iter().map(swap).collect();
            Some(Edit::Swaps(all?))
        }
        _ => None,
    }
}

/// One hook event about an edit tool.
pub struct Report<'a> {
    pub terminal: &'a str,
    /// `PreToolUse` | `PostToolUse`.
    pub event: &'a str,
    pub tool: &'a str,
    pub input: &'a Value,
    pub cwd: Option<&'a str>,
}

/// [`note`], for the two hook receivers. Opens the database only for an edit.
pub async fn hear(
    db: &crate::db::PaDb,
    terminal: &str,
    event: &str,
    tool: &str,
    input: &Value,
    cwd: Option<&str>,
) {
    if !matches!(event, "PreToolUse" | "PostToolUse") || edit_of(tool, input).is_none() {
        return;
    }
    if let Ok(pool) = db.ensure_pool().await {
        let r = Report {
            terminal,
            event,
            tool,
            input,
            cwd,
        };
        note(&pool, r).await;
    }
}

/// The canonical path an edit names, if it is a file this can follow.
fn target(r: &Report<'_>) -> Option<PathBuf> {
    let p = Path::new(r.input.get("file_path")?.as_str()?);
    let p = if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(r.cwd?).join(p)
    };
    Some(p.parent()?.canonicalize().ok()?.join(p.file_name()?))
}

/// Take in a hook event. Before an edit: how the file stands. After it: which
/// lines the edit wrote. Never fails a hook: what can't be recorded is unknown.
pub async fn note(pool: &SqlitePool, r: Report<'_>) {
    if !matches!(r.event, "PreToolUse" | "PostToolUse") {
        return;
    }
    let Some(edit) = edit_of(r.tool, r.input) else {
        return;
    };
    match tokio::time::timeout(HOOK_BUDGET, record(pool, &r, edit)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!("[changes] an edit was not recorded: {e}"),
        Err(_) => tracing::warn!("[changes] an edit was not recorded in time"),
    }
}

/// Two hooks for one file must not both read the old row.
static ONE_AT_A_TIME: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

async fn record(pool: &SqlitePool, r: &Report<'_>, edit: Edit) -> Result<(), String> {
    let Some(path) = target(r) else { return Ok(()) };
    let _one = ONE_AT_A_TIME.lock().await;
    let key = path.to_string_lossy().into_owned();
    let read = blocking(move || disk::read(&path, SIZE_MAX)).await?;
    let read = read.map_err(|e| e.to_string())?;
    let sha = contents(&read.0);
    let text = match read {
        (Node::Missing, _) => String::new(),
        (_, Some(b)) => match String::from_utf8(b) {
            Ok(t) => lf(&t),
            Err(_) => return forget(pool, &key).await,
        },
        // Too large, a link, not a file.
        _ => return forget(pool, &key).await,
    };
    let now = prints(text.as_bytes());
    if now.len() > LINES_MAX {
        return forget(pool, &key).await;
    }
    let known = load(pool, &key).await?;
    let had = known.is_some();
    let mut known = known.unwrap_or_default();
    let known = if r.event == "PreToolUse" {
        known.look(&now);
        if known.last.as_ref().is_some_and(|l| l.sha != sha) {
            known.last = None;
        }
        known
    } else {
        let seat: Option<String> = sqlx::query_scalar(
            "SELECT name FROM iyke_seats WHERE session_kind = 'terminal' AND session_ref = ?",
        )
        .bind(r.terminal)
        .fetch_optional(pool)
        .await
        .map_err(|e| e.to_string())?;
        let who = Who {
            id: r.terminal.to_string(),
            seat,
        };
        blocking(move || {
            let shown = known.edited(&who, &edit, &text, had);
            if shown {
                let at = now_ms();
                known.last = Some(Last { who, at, sha });
            } else if known.last.as_ref().is_some_and(|l| l.sha != sha) {
                known.last = None;
            }
            known
        })
        .await?
    };
    let (who, lines, removed) = known.pack();
    let last = known.last.as_ref().map(serde_json::to_string);
    let last = last.transpose().map_err(|e| e.to_string())?;
    let at = now_ms();
    sqlx::query(
        "INSERT INTO change_authors (path, who, lines, removed, last, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT(path) DO UPDATE SET who = excluded.who, lines = excluded.lines, \
         removed = excluded.removed, last = excluded.last, updated_at = excluded.updated_at",
    )
    .bind(&key)
    .bind(who)
    .bind(lines)
    .bind(removed)
    .bind(last)
    .bind(at)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM change_authors WHERE updated_at < ?")
        .bind(at - KEEP_MS)
        .execute(pool)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn forget(pool: &SqlitePool, key: &str) -> Result<(), String> {
    sqlx::query("DELETE FROM change_authors WHERE path = ?")
        .bind(key)
        .execute(pool)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

async fn load(pool: &SqlitePool, key: &str) -> Result<Option<Known>, String> {
    let row: Option<(String, Vec<u8>, String, Option<String>)> =
        sqlx::query_as("SELECT who, lines, removed, last FROM change_authors WHERE path = ?")
            .bind(key)
            .fetch_optional(pool)
            .await
            .map_err(|e| e.to_string())?;
    Ok(row.and_then(|(w, l, r, last)| {
        let mut known = Known::unpack(&w, &l, &r)?;
        known.last = last.and_then(|l| serde_json::from_str(&l).ok());
        Some(known)
    }))
}

fn contents(node: &Node) -> String {
    match node {
        Node::File { print, .. } => print.clone(),
        _ => String::new(),
    }
}

/// Who last changed the file at `path` (absolute, links in its folders
/// resolved), and when. `None`: not recorded. It is only answered while the
/// file is exactly as the last reported edit left it; anything after that,
/// by whoever, makes it not recorded again.
pub async fn last_change(pool: &SqlitePool, path: &Path) -> Result<Option<LastChange>, String> {
    let known = load(pool, &path.to_string_lossy()).await?;
    let Some(last) = known.and_then(|k| k.last) else {
        return Ok(None);
    };
    let path = path.to_path_buf();
    let now = blocking(move || disk::read(&path, 0)).await?;
    let now = contents(&now.map_err(|e| e.to_string())?.0);
    Ok((!now.is_empty() && now == last.sha).then_some(LastChange {
        who: last.who,
        at: last.at,
    }))
}

/// Who made each run of changed lines of the file at `path`, whose contents
/// are `text` (`None`: it is gone).
pub(super) async fn of_parts(
    pool: &SqlitePool,
    path: &Path,
    text: Option<&[u8]>,
    hunks: &[Hunk],
) -> Vec<Vec<Who>> {
    let none = || vec![Vec::new(); hunks.len()];
    let known = match load(pool, &path.to_string_lossy()).await {
        Ok(Some(k)) if !k.who.is_empty() => k,
        _ => return none(),
    };
    let text = text.unwrap_or_default().to_vec();
    let hunks_in = hunks.to_vec();
    blocking(move || {
        let by = known.carried(&prints(&text));
        hunks_in.iter().map(|h| known.of(&by, h)).collect()
    })
    .await
    .unwrap_or_else(|_| none())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn who(id: &str) -> Who {
        Who {
            id: id.into(),
            seat: None,
        }
    }
    fn hunk(old_start: u32, old: &[&str], new_start: u32, new: &[&str]) -> Hunk {
        let l = |v: &[&str]| v.iter().map(|s| format!("{s}\n").into_bytes()).collect();
        Hunk {
            old_start,
            old: l(old),
            new_start,
            new: l(new),
        }
    }
    fn swap(old: &str, new: &str) -> Edit {
        Edit::Swaps(vec![Swap {
            old: old.into(),
            new: new.into(),
            all: false,
        }])
    }
    fn by(k: &Known, text: &str, h: &Hunk) -> Vec<String> {
        k.of(&k.carried(&prints(text.as_bytes())), h)
            .into_iter()
            .map(|w| w.id)
            .collect()
    }

    #[test]
    fn names_the_session_whose_edit_wrote_the_lines() {
        let mut k = Known::default();
        k.look(&prints(b"a\nb\nc\n"));
        k.edited(&who("t1"), &swap("b", "B\nB2"), "a\nB\nB2\nc\n", true);
        let h = hunk(2, &["b"], 2, &["B", "B2"]);
        assert_eq!(by(&k, "a\nB\nB2\nc\n", &h), ["t1"]);
        // Moved down by someone else's line above: still its own.
        assert_eq!(
            by(&k, "x\na\nB\nB2\nc\n", &hunk(2, &["b"], 3, &["B", "B2"])),
            ["t1"]
        );
        // The line above is nobody's.
        assert!(by(&k, "x\na\nB\nB2\nc\n", &hunk(0, &[], 1, &["x"])).is_empty());
    }

    #[test]
    fn a_line_changed_after_the_edit_has_no_name() {
        let mut k = Known::default();
        k.look(&prints(b"a\nb\nc\n"));
        k.edited(&who("t1"), &swap("b", "B"), "a\nB\nc\n", true);
        assert!(by(&k, "a\nB!\nc\n", &hunk(2, &["b"], 2, &["B!"])).is_empty());
        // Nor a run that is only partly the session's.
        assert!(by(&k, "a\nB\nmine\nc\n", &hunk(2, &["b"], 2, &["B", "mine"])).is_empty());
    }

    #[test]
    fn an_edit_that_is_not_in_the_file_names_nothing() {
        let mut k = Known::default();
        k.look(&prints(b"a\nb\n"));
        // A formatter rewrote it before the hook ran.
        k.edited(&who("t1"), &swap("b", "B()"), "a\nB( )\n", true);
        assert!(by(&k, "a\nB( )\n", &hunk(2, &["b"], 2, &["B( )"])).is_empty());
    }

    #[test]
    fn the_same_text_in_two_places_is_not_guessed_at() {
        let mut k = Known::default();
        k.look(&prints(b"x\nq\nb\n"));
        // `x` already stood on line 1; the edit put another on line 3.
        k.edited(&who("t1"), &swap("b", "x"), "x\nq\nx\n", true);
        assert!(by(&k, "x\nq\nx\n", &hunk(3, &["b"], 3, &["x"])).is_empty());
    }

    #[test]
    fn a_whole_write_names_only_what_it_changed() {
        let mut k = Known::default();
        // A person had added `mine` before the session wrote the file.
        k.look(&prints(b"a\nmine\nb\n"));
        let text = "a\nmine\nB\n";
        k.edited(&who("t1"), &Edit::Whole(text.into()), text, true);
        assert!(by(&k, text, &hunk(1, &[], 2, &["mine"])).is_empty());
        assert_eq!(by(&k, text, &hunk(2, &["b"], 3, &["B"])), ["t1"]);
        // Without an earlier look there is no telling what it changed.
        let mut k = Known::default();
        k.edited(&who("t1"), &Edit::Whole(text.into()), text, false);
        assert!(by(&k, text, &hunk(2, &["b"], 3, &["B"])).is_empty());
    }

    #[test]
    fn removed_lines_need_a_reported_removal() {
        let mut k = Known::default();
        k.look(&prints(b"a\nb\nc\nd\n"));
        k.edited(&who("t1"), &swap("b\n", ""), "a\nc\nd\n", true);
        assert_eq!(by(&k, "a\nc\nd\n", &hunk(2, &["b"], 1, &[])), ["t1"]);
        // `d` went without a report.
        assert!(by(&k, "a\nc\n", &hunk(4, &["d"], 2, &[])).is_empty());
        // A session's new line where someone else removed one.
        let mut k = Known::default();
        k.look(&prints(b"a\nc\n"));
        k.edited(&who("t1"), &swap("a\n", "a\nN\n"), "a\nN\nc\n", true);
        assert!(by(&k, "a\nN\nc\n", &hunk(2, &["b"], 2, &["N"])).is_empty());
    }

    #[test]
    fn two_sessions_in_one_run_are_both_named() {
        let mut k = Known::default();
        k.look(&prints(b"a\nz\n"));
        k.edited(&who("t1"), &swap("a\n", "a\none\n"), "a\none\nz\n", true);
        k.edited(
            &who("t2"),
            &swap("one\n", "one\ntwo\n"),
            "a\none\ntwo\nz\n",
            true,
        );
        let h = hunk(1, &[], 2, &["one", "two"]);
        assert_eq!(by(&k, "a\none\ntwo\nz\n", &h), ["t1", "t2"]);
    }

    #[test]
    fn survives_being_stored() {
        let mut k = Known::default();
        k.look(&prints(b"a\nb\n"));
        k.edited(&who("t1"), &swap("b", "B"), "a\nB\n", true);
        let (w, l, r) = k.pack();
        assert_eq!(Known::unpack(&w, &l, &r).unwrap(), k);
        // Fingerprints only.
        assert!(!r.contains('B') && !w.contains("\"a\""));
    }
}
