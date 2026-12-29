//! The list of past sessions: every record Claude Code keeps on this computer, whoever began the
//! session, and those in WSL.
//!
//! There can be thousands of them, and one can have hundreds of megabytes. So only the first and
//! the last lines are read, [`EDGE`] bytes of each, and what they say is kept in the database until
//! the record's size or time changes. The list is given out in pieces of [`PIECE`].
//!
//! What is in WSL isn't looked for here: that could start it. Those rows come from the database,
//! where the hooks of Ikenga's own terminals put them ([`hear`]) and what was found there by
//! [`wsl::look`].

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sqlx::{Row as _, SqlitePool};

use super::replay::{self, What};
use super::wsl_record::InWsl;
use crate::db::PaDb;
use crate::server::shared::session_host::store::DeletedClaude;
use crate::server::shared::win_path::leads_away;

pub mod wsl;

/// Read of a record at its beginning, and at its end.
const EDGE: usize = 64 * 1024;
/// A first message can be long, or come after a long one that isn't it.
const FAR: usize = 1024 * 1024;
const PIECE: usize = 200;
/// Of the reading. Another one makes what was kept worthless.
const VERSION: i64 = 1;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const NAME: usize = 200;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

// ─── what the edges of a record say ──────────────────────────────────────────

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Edges {
    name: Option<String>,
    folder: Option<String>,
    model: Option<String>,
    cost: Option<f64>,
    began: Option<String>,
    ended: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Told<'a> {
    #[serde(borrow)]
    cwd: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow)]
    custom_title: Option<Cow<'a, str>>,
    #[serde(borrow)]
    ai_title: Option<Cow<'a, str>>,
    #[serde(borrow)]
    last_prompt: Option<Cow<'a, str>>,
}

/// The name Claude Code gives the folder of a project: every sign that isn't a letter or a digit
/// is a `-`.
fn dir_of(folder: &str) -> String {
    let plain = |c: char| if c.is_ascii_alphanumeric() { c } else { '-' };
    folder.chars().map(plain).collect()
}

fn first_line(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(NAME).collect())
}

/// `head` begins with a line, `tail` ends the record. `dir`: the folder the record lies in.
pub(super) fn edges(head: &[u8], tail: &[u8], dir: &str) -> Edges {
    let mut out = Edges::default();
    let (mut wrote, mut command, mut asked) = (None, None, None);
    let (mut custom, mut made) = (None, None);
    let text = |t: Option<Cow<'_, str>>| t.as_deref().and_then(first_line);
    let mut at_home = false;
    for line in head.split_inclusive(|b| *b == b'\n') {
        let Ok(told) = serde_json::from_slice::<Told>(line) else {
            continue;
        };
        if out.began.is_none() {
            out.began = told.timestamp.map(|t| t.into_owned());
        }
        if let Some(cwd) = told.cwd.filter(|_| !at_home) {
            // Claude can go into another folder, and is resumed where it was started.
            at_home = dir_of(&cwd) == dir;
            if at_home || out.folder.is_none() {
                out.folder = Some(cwd.into_owned());
            }
        }
        custom = text(told.custom_title).or(custom);
        made = text(told.ai_title).or(made);
        if wrote.is_none() {
            for what in replay::seen_in(line) {
                match what {
                    What::You { text, .. } if wrote.is_none() => wrote = first_line(&text),
                    What::Command { text } if command.is_none() => command = first_line(&text),
                    _ => {}
                }
            }
        }
    }
    for line in tail.split_inclusive(|b| *b == b'\n') {
        let Ok(told) = serde_json::from_slice::<Told>(line) else {
            continue;
        };
        out.ended = told.timestamp.map(|t| t.into_owned()).or(out.ended);
        custom = text(told.custom_title).or(custom);
        made = text(told.ai_title).or(made);
        asked = text(told.last_prompt).or(asked);
        let (model, cost) = replay::model_and_cost(line);
        out.model = model.or(out.model);
        out.cost = cost.or(out.cost);
    }
    out.name = custom.or(made).or(wrote).or(asked).or(command);
    out
}

/// `None`: it can't be read just now.
fn read_edges(path: &Path, size: u64, dir: &str) -> Option<Edges> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut piece = |at: u64, len: usize| -> Option<Vec<u8>> {
        let mut bytes = Vec::with_capacity(len.min(size as usize));
        file.seek(SeekFrom::Start(at)).ok()?;
        (&mut file).take(len as u64).read_to_end(&mut bytes).ok()?;
        Some(bytes)
    };
    let mut out = Edges::default();
    for len in [EDGE, FAR] {
        let head = piece(0, len)?;
        let tail = match size > len as u64 {
            true => piece(size - len as u64, len)?,
            false => head.clone(),
        };
        out = edges(&head, &tail, dir);
        let enough = out.name.is_some() && out.folder.is_some() && out.ended.is_some();
        if enough || size <= len as u64 {
            break;
        }
    }
    Some(out)
}

// ─── where they are ──────────────────────────────────────────────────────────

/// A record that was found, or that one was told of.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Found {
    /// `''`, or `wsl:Ubuntu`.
    place: String,
    path: String,
    session: String,
    size: Option<i64>,
    mtime: Option<i64>,
}

/// Every record in Claude's folder `root`. What leads out of it isn't followed, as in
/// `replay::find`; what an agent of a session did is no session.
fn files(root: &Path) -> Vec<Found> {
    let Ok(base) = root.canonicalize() else {
        return Vec::new();
    };
    let mut all = Vec::new();
    for dir in std::fs::read_dir(&base).into_iter().flatten().flatten() {
        let dir = dir.path();
        if leads_away(&dir, &base) || !dir.canonicalize().is_ok_and(|d| d.starts_with(&base)) {
            continue;
        }
        for file in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = file.file_name();
            let Some(session) = name.to_str().and_then(session_of) else {
                continue;
            };
            // Of a link this says that it is one.
            let Ok(meta) = file.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let mtime = meta.modified().ok().map(ms_of);
            all.push(Found {
                place: String::new(),
                path: file.path().to_string_lossy().into_owned(),
                session: session.into(),
                size: Some(meta.len() as i64),
                mtime,
            });
        }
    }
    all
}

fn ms_of(t: std::time::SystemTime) -> i64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// `<session>.jsonl`. Older versions kept `agent-<id>.jsonl` beside them.
pub(super) fn session_of(file: &str) -> Option<&str> {
    let id = file.strip_suffix(".jsonl")?;
    (super::check_session_id(id).is_ok() && !id.starts_with("agent-")).then_some(id)
}

// ─── what is kept ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
struct Kept {
    found: Found,
    version: i64,
    edges: Edges,
    seen_at: i64,
    until: Option<i64>,
}

impl Kept {
    /// Whether what was read is of this record as it is now.
    fn is_of(&self, now: &Found) -> bool {
        self.version == VERSION
            && self.found.size.is_some()
            && (self.found.size, self.found.mtime) == (now.size, now.mtime)
    }
}

const COLUMNS: &str = "place, path, session_id, size, mtime, version, name, folder, model, cost, \
                       began, ended, seen_at, until";

async fn kept(pool: &SqlitePool) -> Result<Vec<Kept>, String> {
    let rows = sqlx::query(&format!("SELECT {COLUMNS} FROM past_sessions"))
        .fetch_all(pool)
        .await
        .map_err(|e| format!("past sessions: {e}"))?;
    Ok(rows
        .iter()
        .map(|r| Kept {
            found: Found {
                place: r.get("place"),
                path: r.get("path"),
                session: r.get("session_id"),
                size: r.get("size"),
                mtime: r.get("mtime"),
            },
            version: r.get("version"),
            edges: Edges {
                name: r.get("name"),
                folder: r.get("folder"),
                model: r.get("model"),
                cost: r.get("cost"),
                began: r.get("began"),
                ended: r.get("ended"),
            },
            seen_at: r.get("seen_at"),
            until: r.get("until"),
        })
        .collect())
}

/// `days`: for how long the records are kept there, if nobody can look.
async fn keep(pool: &SqlitePool, all: &[(Found, Edges)], days: Option<u64>) -> Result<(), String> {
    let done = async {
        let mut tx = pool.begin().await?;
        for (f, e) in all {
            let seen_at = f.mtime.unwrap_or_else(now_ms);
            sqlx::query(&format!(
                "INSERT OR REPLACE INTO past_sessions ({COLUMNS}) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ))
            .bind(&f.place)
            .bind(&f.path)
            .bind(&f.session)
            .bind(f.size)
            .bind(f.mtime)
            .bind(VERSION)
            .bind(&e.name)
            .bind(&e.folder)
            .bind(&e.model)
            .bind(e.cost)
            .bind(&e.began)
            .bind(&e.ended)
            .bind(seen_at)
            .bind(days.map(|d| end_of(seen_at, d)))
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await
    };
    done.await
        .map_err(|e: sqlx::Error| format!("past sessions: {e}"))
}

fn end_of(seen_at: i64, days: u64) -> i64 {
    let days = i64::try_from(days).unwrap_or(i64::MAX);
    seen_at.saturating_add(days.saturating_mul(DAY_MS))
}

async fn drop_rows(pool: &SqlitePool, gone: &[Found]) -> Result<(), String> {
    let done = async {
        let mut tx = pool.begin().await?;
        for f in gone {
            sqlx::query("DELETE FROM past_sessions WHERE place = ? AND path = ?")
                .bind(&f.place)
                .bind(&f.path)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await
    };
    done.await
        .map_err(|e: sqlx::Error| format!("past sessions: {e}"))
}

fn place_in(distro: Option<&str>) -> String {
    format!("wsl:{}", distro.unwrap_or_default())
}

/// A hook in WSL told of a session: where its record is, so that it is in the list without waking
/// WSL. What isn't kept is only not in the list, so this never fails for anybody.
pub async fn hear(db: &PaDb, at: InWsl, session: &str, folder: Option<&str>, event: &str) {
    if !super::wsl_record::is_record(&at, session) {
        return;
    }
    let Ok(pool) = db.ensure_pool().await else {
        return;
    };
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    // When it was resumed, it had begun before. The name comes from the record.
    let done = sqlx::query(
        "INSERT INTO past_sessions (place, path, session_id, folder, began, ended, \
         seen_at, until) VALUES (?1, ?2, ?3, ?4, CASE WHEN ?5 THEN ?6 END, ?6, ?7, ?8) \
         ON CONFLICT(place, path) DO UPDATE SET folder = COALESCE(folder, excluded.folder), \
         ended = excluded.ended, seen_at = excluded.seen_at, \
         until = MAX(COALESCE(until, 0), excluded.until)",
    )
    .bind(place_in(at.distro.as_deref()))
    .bind(&at.record)
    .bind(session)
    .bind(folder.filter(|f| f.len() < 4096))
    .bind(event == "SessionStart")
    .bind(now)
    .bind(now_ms())
    .bind(end_of(now_ms(), replay::KEPT_DAYS))
    .execute(&pool)
    .await;
    if let Err(e) = done {
        tracing::debug!("a session in WSL wasn't kept for the list: {e}");
    }
}

/// When something was last written to a session's record. In WSL that is what was last seen or
/// heard of it: nobody looks for this, and nothing is started.
pub async fn touched(
    db: &PaDb,
    root: &Path,
    session: &str,
    wsl: Option<InWsl>,
) -> Result<Option<i64>, String> {
    let Some(at) = wsl else {
        let (root, session) = (root.to_path_buf(), session.to_string());
        let read = move || replay::written_at(&root, &session).map(|t| t.map(ms_of));
        return tokio::task::spawn_blocking(read)
            .await
            .map_err(|e| e.to_string())?;
    };
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    sqlx::query_scalar("SELECT seen_at FROM past_sessions WHERE place = ? AND path = ?")
        .bind(place_in(at.distro.as_deref()))
        .bind(at.record)
        .fetch_optional(&pool)
        .await
        .map_err(|e| format!("past sessions: {e}"))
}

// ─── the list ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Past {
    pub session: String,
    /// A title or how it began. `null`: only a hook told of it.
    pub name: Option<String>,
    pub folder: Option<String>,
    /// Whether the folder is still there. `null`: that wasn't asked, as it is in WSL or on
    /// another computer.
    pub there: Option<bool>,
    /// The folder is on another computer.
    pub away: bool,
    pub began: Option<String>,
    pub ended: Option<String>,
    /// ms: when something was last written to the record, as far as that is known.
    pub touched: Option<i64>,
    pub model: Option<String>,
    pub cost: Option<f64>,
    pub wsl: Option<InWsl>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    /// Which list this is a piece of. Asked for again, it goes on; another is made anew.
    pub list: u64,
    /// It is another list than was asked for: what came before isn't of it.
    pub restarted: bool,
    pub rows: Vec<Past>,
    /// Where the next piece begins, up to `total`.
    pub next: usize,
    pub total: usize,
    /// How long Claude keeps the records here.
    pub kept_days: u64,
}

/// All that was found when it was asked for, newest first.
struct List {
    id: u64,
    all: Vec<Found>,
    kept: HashMap<(String, String), Kept>,
    costs: HashMap<String, f64>,
    kept_days: u64,
    /// Folders that were looked at.
    there: Mutex<HashMap<String, (Option<bool>, bool)>>,
}

static LAST: AtomicU64 = AtomicU64::new(0);
static LISTS: Mutex<Vec<Arc<List>>> = Mutex::new(Vec::new());

fn lists() -> std::sync::MutexGuard<'static, Vec<Arc<List>>> {
    LISTS.lock().unwrap_or_else(|e| e.into_inner())
}

/// What isn't in the list although there is a record.
async fn conversations(pool: &SqlitePool) -> Result<HashSet<String>, String> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT external_id FROM chi_cache WHERE session_mode = 'live' AND external_id IS NOT NULL",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("past sessions: {e}"))?;
    Ok(ids.into_iter().collect())
}

async fn listed(db: &PaDb, root: &Path, cache_dir: Option<&Path>) -> Result<Arc<List>, String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    let (root, cache_dir) = (root.to_path_buf(), cache_dir.map(Path::to_path_buf));
    let here = tokio::task::spawn_blocking(move || {
        let deleted = cache_dir.map(|d| DeletedClaude::read(&d));
        (files(&root), replay::kept_days(&root), deleted)
    });
    let (here, kept_days, deleted) = here.await.map_err(|e| e.to_string())?;
    let theirs = conversations(&pool).await?;
    let costs = sqlx::query_as::<_, (String, f64)>("SELECT session_id, usd FROM session_costs")
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("past sessions: {e}"))?;

    let known = kept(&pool).await?;
    let paths: HashSet<&str> = here.iter().map(|f| f.path.as_str()).collect();
    let now = now_ms();
    let (stay, gone): (Vec<Kept>, Vec<Kept>) =
        known
            .into_iter()
            .partition(|k| match k.found.place.as_str() {
                "" => paths.contains(k.found.path.as_str()),
                _ => k.until.is_none_or(|t| t >= now),
            });
    if !gone.is_empty() {
        let gone: Vec<Found> = gone.into_iter().map(|k| k.found).collect();
        drop_rows(&pool, &gone).await?;
    }
    let in_wsl = stay.iter().filter(|k| !k.found.place.is_empty());
    let in_wsl: Vec<Found> = in_wsl
        .map(|k| Found {
            mtime: Some(k.seen_at),
            ..k.found.clone()
        })
        .collect();
    let mut all: Vec<Found> = here.into_iter().chain(in_wsl).collect();
    all.retain(|f| {
        // By the file's time, which is not before the last thing in it: one that somebody has gone
        // on with since is theirs to see again.
        let at = f.mtime.and_then(chrono::DateTime::from_timestamp_millis);
        let at = at.map(|t| t.to_rfc3339());
        !theirs.contains(&f.session)
            && !deleted
                .as_ref()
                .is_some_and(|d| d.hides(&f.session, at.as_deref()))
    });
    all.sort_by(|a, b| (b.mtime, &b.path).cmp(&(a.mtime, &a.path)));

    let list = Arc::new(List {
        id: LAST.fetch_add(1, Ordering::Relaxed) + 1,
        all,
        kept: stay
            .into_iter()
            .map(|k| ((k.found.place.clone(), k.found.path.clone()), k))
            .collect(),
        costs: costs.into_iter().collect(),
        kept_days,
        there: Mutex::default(),
    });
    let mut lists = lists();
    lists.push(list.clone());
    // One for each window or device that is reading one just now.
    let many = lists.len().saturating_sub(8);
    lists.drain(..many);
    Ok(list)
}

/// The next piece of the list, from `from` on. Without `list` it is made anew.
pub async fn page(
    db: &PaDb,
    root: &Path,
    cache_dir: Option<&Path>,
    list: Option<u64>,
    from: usize,
) -> Result<Page, String> {
    let known = list.and_then(|id| lists().iter().find(|l| l.id == id).cloned());
    let (restarted, from) = match known {
        Some(_) => (false, from),
        None => (list.is_some(), 0),
    };
    let list = match known {
        Some(list) => list,
        None => listed(db, root, cache_dir).await?,
    };
    let from = from.min(list.all.len());
    let next = (from + PIECE).min(list.all.len());
    let (of, home) = (list.clone(), root.to_path_buf());
    let read = tokio::task::spawn_blocking(move || of.read(from..next, &home));
    let (rows, new) = read.await.map_err(|e| e.to_string())?;
    if !new.is_empty() {
        let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
        keep(&pool, &new, None).await?;
    }
    Ok(Page {
        list: list.id,
        restarted,
        rows,
        next,
        total: list.all.len(),
        kept_days: list.kept_days,
    })
}

impl List {
    /// The rows, and what was read for them.
    fn read(&self, which: std::ops::Range<usize>, root: &Path) -> (Vec<Past>, Vec<(Found, Edges)>) {
        let all = &self.all[which];
        let known = |f: &Found| self.kept.get(&(f.place.clone(), f.path.clone()));
        let one = |f: &Found| -> (Option<Edges>, bool) {
            match known(f) {
                Some(k) if !f.place.is_empty() || k.is_of(f) => (Some(k.edges.clone()), false),
                _ => {
                    let path = PathBuf::from(&f.path);
                    let dir = path.parent().and_then(Path::file_name);
                    let dir = dir.unwrap_or_default().to_string_lossy();
                    (read_edges(&path, f.size.unwrap_or(0) as u64, &dir), true)
                }
            }
        };
        // Opening a file can take a while where something looks into each.
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(1, 4));
        let each = all.len().div_ceil(threads).max(1);
        let edges: Vec<(Option<Edges>, bool)> = std::thread::scope(|s| {
            let parts: Vec<_> = all
                .chunks(each)
                .map(|part| s.spawn(move || part.iter().map(one).collect::<Vec<_>>()))
                .collect();
            parts
                .into_iter()
                .flat_map(|p| p.join().unwrap_or_default())
                .collect()
        });
        let (mut rows, mut new) = (Vec::new(), Vec::new());
        for (f, (edges, is_new)) in all.iter().zip(edges) {
            let Some(edges) = edges else { continue };
            // Opened and closed again, with nothing said.
            if edges.name.is_some() || f.size.is_none() {
                rows.push(self.row(f, &edges, root));
            }
            if is_new {
                new.push((f.clone(), edges));
            }
        }
        (rows, new)
    }

    fn row(&self, f: &Found, e: &Edges, root: &Path) -> Past {
        let wsl = f.place.strip_prefix("wsl:").map(|distro| InWsl {
            distro: (!distro.is_empty()).then(|| distro.to_string()),
            record: f.path.clone(),
        });
        let (there, away) = match &e.folder {
            Some(folder) if wsl.is_none() => self.look_at(folder, root),
            _ => (None, false),
        };
        // Each can be behind the other, and it only grows.
        let heard = self.costs.get(&f.session).copied();
        let cost = [e.cost, heard].into_iter().flatten().reduce(f64::max);
        Past {
            session: f.session.clone(),
            name: e.name.clone(),
            folder: e.folder.clone(),
            there,
            away,
            began: e.began.clone(),
            ended: e.ended.clone().or_else(|| {
                let at = chrono::DateTime::from_timestamp_millis(f.mtime?)?;
                Some(at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            }),
            touched: f.mtime,
            model: e.model.clone(),
            cost: cost.filter(|c| *c > 0.0),
            wsl,
        }
    }

    fn look_at(&self, folder: &str, root: &Path) -> (Option<bool>, bool) {
        let mut there = self.there.lock().unwrap_or_else(|e| e.into_inner());
        *there.entry(folder.to_string()).or_insert_with(|| {
            let path = Path::new(folder);
            match leads_away(path, root) {
                true => (None, true),
                false => (Some(path.is_dir()), false),
            }
        })
    }
}

#[cfg(test)]
#[path = "past_tests.rs"]
mod tests;
