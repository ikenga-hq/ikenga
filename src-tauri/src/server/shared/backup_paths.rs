//! Which folders a backup knows, and how they follow the person to another home folder.
//!
//! A backup is made in one home folder (`/home/ada`) and may be restored in another
//! (`C:\Users\Bo`). What lies in the first one points into the second one afterwards; what
//! lies outside stays as it is, and the person is told.
//!
//! The first six [`COLUMNS`] get a mark in the backup itself ([`HOME_TOKEN`]), as they always
//! did. The others don't: an older Ikenga that restores the backup would leave the marks
//! standing. They are found again by the home folder the backup's manifest names, and so are
//! the first six in a backup that has no marks although it should.

use std::borrow::Cow;
use std::path::Path;

use serde_json::Value;

use super::backups::{db_at, PathWarning};

pub const HOME_TOKEN: &str = "${IKENGA_HOME}";

#[derive(Clone, Copy, PartialEq)]
enum Holds {
    /// One path, marked in the backup.
    Marked,
    /// One path.
    Path,
    /// One path, of which there can be thousands or that only a cache needs: moved without
    /// a warning.
    Quiet,
    /// JSON, or a page's address, with paths somewhere in it.
    Text,
    /// A setting's name with a folder at its end.
    Key,
}

struct Column {
    table: &'static str,
    column: &'static str,
    only: &'static str,
    holds: Holds,
}

const fn col(table: &'static str, column: &'static str, holds: Holds) -> Column {
    Column {
        table,
        column,
        only: "1=1",
        holds,
    }
}

/// Every column that holds a folder or a file of this computer. A table or column that a
/// database doesn't have is passed over.
///
/// Not here: values that belong to a package or an agent (`pkg_local_storage`, `iyke_kv`),
/// and text a person or a model wrote. Nobody else can say what in them is a path.
const COLUMNS: &[Column] = &[
    col("viewer_recents", "path", Holds::Marked),
    col("render_jobs", "output_path", Holds::Marked),
    col("storyboards", "r1_still_path", Holds::Marked),
    col("storyboards", "r2_still_path", Holds::Marked),
    col("pkg_installed", "install_path", Holds::Marked),
    Column {
        table: "pkg_permissions_granted",
        column: "scope_value",
        only: "scope_kind IN ('fs.read', 'fs.write')",
        holds: Holds::Marked,
    },
    col("projects", "root_path", Holds::Path),
    // Conversations and runs, and the terminals and conversations agents hold.
    col("chi_cache", "cwd", Holds::Path),
    col("chi_cache", "output_path", Holds::Quiet),
    col("chi_cache", "artifacts", Holds::Text),
    col("iyke_seats", "session_cwd", Holds::Path),
    // Pins on pages, and the studio's conversations about a folder.
    col("artifact_comments", "artifact_path", Holds::Path),
    col("artifact_comments", "screenshot_path", Holds::Quiet),
    col("studio_threads", "folder_path", Holds::Path),
    col("studio_messages", "scope_chip_json", Holds::Text),
    // Open panes, terminals, the file tree, recent boards, a project's settings.
    col("layout_state", "value", Holds::Text),
    col("settings_kv", "value", Holds::Text),
    col("settings_kv", "key", Holds::Key),
    col("project_settings", "value", Holds::Text),
    col("activity_bar_pins", "target", Holds::Text),
    col("shell_notifications", "action", Holds::Text),
    col("pkg_installed", "source_json", Holds::Text),
    col("chrome_profiles", "dir", Holds::Quiet),
    // Who changed which lines; what the transcripts said about usage.
    col("change_authors", "path", Holds::Quiet),
    col("ngwa_transcript_files", "path", Holds::Quiet),
    col("ngwa_usage_messages", "source_path", Holds::Quiet),
    col("ngwa_usage_session_starts", "source_path", Holds::Quiet),
    col("ngwa_usage_sessions", "source_path", Holds::Quiet),
    col("ngwa_usage_turns", "source_path", Holds::Quiet),
    // Work lists.
    col("tasks", "project_path", Holds::Path),
    col("tasks", "working_dir", Holds::Path),
    col("agent_runs", "working_dir", Holds::Path),
    col("agent_handoffs", "context_files", Holds::Text),
    col("claude_sessions", "working_directory", Holds::Path),
    col("email_drafts", "working_dir", Holds::Path),
    col("email_replies", "working_dir", Holds::Path),
    col("newsletter_sends", "working_dir", Holds::Path),
    col("fundraising_deals", "working_dir", Holds::Path),
    col("sales_deals", "working_dir", Holds::Path),
    col("partnership_deals", "working_dir", Holds::Path),
    col("partnership_deals", "folder_path", Holds::Path),
    col("content_calendar", "folder_path", Holds::Path),
    col("architecture_decisions", "file_path", Holds::Path),
    col("review_items", "file_path", Holds::Path),
    col("contacts", "research_path", Holds::Path),
    col("video_projects", "script_path", Holds::Path),
    col("video_projects", "rendered_path", Holds::Path),
    col("social_queue", "media_path", Holds::Path),
    col("social_queue", "proof_path", Holds::Path),
    col("meetings", "video_path", Holds::Path),
    col("meetings", "audio_path", Holds::Path),
];

/// The settings whose name ends in a folder.
const KEYS: [&str; 3] = [
    "artifact-grid.folder.",
    "artifact-grid:show-resolved:",
    "artifact-studio.sink.",
];

// ─── one path ────────────────────────────────────────────────────────────────

fn is_sep(c: char) -> bool {
    matches!(c, '/' | '\\')
}

/// Windows' long form as people write it: `\\?\C:\x` is `C:\x`, `\\?\UNC\srv\x` is `\\srv\x`.
fn plain(path: &str) -> Cow<'_, str> {
    let long = |p: &&str| p.replace('/', "\\") == r"\\?\";
    let Some(rest) = path.get(..4).filter(long).map(|_| &path[4..]) else {
        return Cow::Borrowed(path);
    };
    if rest.as_bytes().get(1) == Some(&b':') {
        return Cow::Borrowed(rest);
    }
    match rest.get(..4) {
        Some(unc) if unc.replace('/', "\\").eq_ignore_ascii_case(r"UNC\") => {
            Cow::Owned(format!(r"\\{}", &rest[4..]))
        }
        _ => Cow::Borrowed(path),
    }
}

/// `C:\Users\ada`, or a share: a path on Windows.
fn on_windows(plain: &str) -> bool {
    let b = plain.as_bytes();
    (b.len() > 1 && b[0].is_ascii_alphabetic() && b[1] == b':') || plain.starts_with(r"\\")
}

fn trimmed(home: &str) -> &str {
    if on_windows(home) {
        home.trim_end_matches(is_sep)
    } else {
        home.trim_end_matches('/')
    }
}

/// What comes after `home` at the beginning of `value`, whatever that is.
fn after<'v>(value: &'v str, home: &str) -> Option<&'v str> {
    let windows = on_windows(home);
    let mut rest = value.chars();
    for h in home.chars() {
        let v = rest.next()?;
        // There `c:/users` is `C:\Users`.
        let same = v == h
            || (windows && ((is_sep(v) && is_sep(h)) || v.to_lowercase().eq(h.to_lowercase())));
        if !same {
            return None;
        }
    }
    Some(rest.as_str())
}

/// What comes after `home` in `value`, beginning with `/`, whichever sign the system it is
/// from uses. `None` when it isn't in there.
fn under_home(value: &str, home: &str) -> Option<String> {
    let (value, home) = (plain(value), plain(home));
    let home = trimmed(&home);
    let windows = on_windows(home);
    let rest = after(&value, home)?;
    match rest.chars().next() {
        // `home` itself, or something in it: not `home_other`.
        None | Some('/') => {}
        Some('\\') if windows => {}
        _ => return None,
    }
    Some(if windows {
        rest.replace('\\', "/")
    } else {
        rest.to_string()
    })
}

/// `rest` (from [`under_home`]) in `home`, as `home`'s system writes it.
fn in_home(rest: &str, home: &str) -> String {
    let home = plain(home);
    let home = trimmed(&home);
    if on_windows(home) {
        format!("{home}{}", rest.replace('/', "\\"))
    } else {
        format!("{home}{rest}")
    }
}

fn is_whole(path: &str) -> bool {
    path.starts_with('/') || on_windows(path)
}

/// Whether opening `path` would ask another computer.
pub(crate) fn is_network(path: &str) -> bool {
    let path = plain(path).replace('/', "\\");
    path.starts_with(r"\\")
}

/// Whether `home` is named anywhere in `text`, in the middle of a command too.
pub(crate) fn names_home(text: &str, home: &str) -> bool {
    let home = plain(home);
    let home = trimmed(&home);
    let goes_on = |rest: &str| {
        let next = rest.chars().next();
        next.is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
    };
    !home.is_empty()
        && text
            .char_indices()
            .any(|(i, _)| after(&text[i..], home).is_some_and(|rest| !goes_on(rest)))
}

/// Whether these are two home folders, not one spelled in two ways.
pub fn is_other_home(from: &str, to: &str) -> bool {
    under_home(from, to).as_deref() != Some("")
}

/// From one home folder to another.
pub struct Move<'a> {
    /// `None`: nothing but marks.
    from: Option<&'a str>,
    to: &'a str,
}

impl<'a> Move<'a> {
    pub fn new(from: Option<&'a str>, to: &'a str) -> Self {
        // Every path is in a home of `/`, and so is every page's address.
        let from = from.filter(|h| !trimmed(&plain(h)).is_empty());
        Move { from, to }
    }
}

impl Move<'_> {
    fn path(&self, value: &str) -> Option<String> {
        let rest = match value.strip_prefix(HOME_TOKEN) {
            Some(rest) => rest.to_string(),
            None => under_home(value, self.from?)?,
        };
        Some(in_home(&rest, self.to))
    }

    fn key(&self, value: &str) -> Option<String> {
        let start = KEYS.iter().find(|k| value.starts_with(**k))?;
        Some(format!("{start}{}", self.path(&value[start.len()..])?))
    }

    /// A path, JSON with paths in it, or an address with a path in its query.
    fn text(&self, value: &str) -> Option<String> {
        if let Some(moved) = self.path(value) {
            return Some(moved);
        }
        if value.starts_with(['{', '[', '"']) {
            let mut json: Value = serde_json::from_str(value).ok()?;
            return self.json(&mut json).then(|| json.to_string());
        }
        let (page, query) = value.split_once('?')?;
        let mut any = false;
        let parts: Vec<String> = query
            .split('&')
            .map(|part| {
                let moved = part.split_once('=').and_then(|(name, v)| {
                    let v = percent_encoding::percent_decode_str(v).decode_utf8().ok()?;
                    let v = self.text(&v)?;
                    Some(format!(
                        "{name}={}",
                        percent_encoding::utf8_percent_encode(&v, QUERY)
                    ))
                });
                any |= moved.is_some();
                moved.unwrap_or_else(|| part.to_string())
            })
            .collect();
        any.then(|| format!("{page}?{}", parts.join("&")))
    }

    /// Whether anything moved.
    pub fn json(&self, value: &mut Value) -> bool {
        match value {
            Value::String(s) => match self.text(s) {
                Some(moved) if moved != *s => {
                    *s = moved;
                    true
                }
                _ => false,
            },
            Value::Array(items) => items.iter_mut().fold(false, |any, v| self.json(v) | any),
            Value::Object(map) => {
                let mut any = map.values_mut().fold(false, |any, v| self.json(v) | any);
                let names: Vec<(String, String)> = map
                    .keys()
                    .filter_map(|k| Some((k.clone(), self.path(k)?)))
                    .filter(|(old, new)| old != new && !map.contains_key(new))
                    .collect();
                for (old, new) in names {
                    if let Some(v) = map.remove(&old) {
                        map.insert(new, v);
                        any = true;
                    }
                }
                any
            }
            _ => false,
        }
    }
}

/// What `encodeURIComponent` leaves as it is.
const QUERY: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

// ─── the database ────────────────────────────────────────────────────────────

/// A database of another age lacks some tables and columns.
fn is_missing(e: &sqlx::Error) -> bool {
    let e = e.to_string();
    e.contains("no such table") || e.contains("no such column")
}

async fn rows(
    db: &mut sqlx::SqliteConnection,
    c: &Column,
) -> Result<Option<Vec<(i64, String)>>, String> {
    // A name in quotes that is no column would be taken for a text, so none are used.
    let sql =
        format!(
        "SELECT rowid, CAST({c} AS TEXT) FROM {t} WHERE {c} IS NOT NULL AND {c} <> '' AND ({w})",
        c = if c.column == "key" { "\"key\"" } else { c.column },
        t = c.table,
        w = c.only,
    );
    match sqlx::query_as(&sql).fetch_all(db).await {
        Ok(rows) => Ok(Some(rows)),
        Err(e) if is_missing(&e) => Ok(None),
        Err(e) => Err(format!("read {}.{}: {e}", c.table, c.column)),
    }
}

/// Whether it changed: a row that would become the same as another one stays as it is.
async fn put(
    db: &mut sqlx::SqliteConnection,
    c: &Column,
    row: i64,
    value: &str,
) -> Result<bool, String> {
    let sql = format!(
        "UPDATE OR IGNORE {} SET \"{}\" = ? WHERE rowid = ?",
        c.table, c.column
    );
    let done = sqlx::query(&sql)
        .bind(value)
        .bind(row)
        .execute(db)
        .await
        .map_err(|e| format!("write {}.{}: {e}", c.table, c.column))?;
    Ok(done.rows_affected() > 0)
}

/// In the copy that goes into a backup: mark what is in `home`, and tell what is outside.
pub async fn mark_home(snapshot: &Path, home: &str) -> Result<Vec<PathWarning>, String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(snapshot, false))
        .await
        .map_err(|e| format!("open snapshot: {e}"))?;
    let done = async {
        let mut tx = pool.begin().await.map_err(|e| format!("begin: {e}"))?;
        let mut warnings: Vec<PathWarning> = Vec::new();
        for c in COLUMNS {
            if !matches!(c.holds, Holds::Marked | Holds::Path) {
                continue;
            }
            let mut told = std::collections::HashSet::new();
            for (row, value) in rows(&mut *tx, c).await?.unwrap_or_default() {
                if value.starts_with(HOME_TOKEN) {
                    continue;
                }
                match under_home(&value, home) {
                    Some(rest) if c.holds == Holds::Marked => {
                        put(&mut *tx, c, row, &format!("{HOME_TOKEN}{rest}")).await?;
                    }
                    Some(_) => {}
                    None if is_whole(&value) && told.insert(value.clone()) => {
                        warnings.push(PathWarning {
                            table: c.table.into(),
                            column: c.column.into(),
                            value,
                            reason: "outside $HOME".into(),
                        })
                    }
                    None => {}
                }
            }
        }
        tx.commit().await.map_err(|e| format!("commit: {e}"))?;
        Ok(warnings)
    }
    .await;
    pool.close().await;
    done
}

/// In a restored database: what is marked, or in the home folder `from` it was made in, is
/// in `to` afterwards. All of it or, on an error, none. Answers how many values moved.
pub async fn move_home(db: &Path, from: Option<&str>, to: &str) -> Result<usize, String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(db, false))
        .await
        .map_err(|e| format!("open db for its paths: {e}"))?;
    let done = async {
        let to = Move::new(from, to);
        let mut tx = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| format!("begin: {e}"))?;
        let mut moved = 0;
        for c in COLUMNS {
            for (row, value) in rows(&mut *tx, c).await?.unwrap_or_default() {
                let new = match c.holds {
                    Holds::Marked | Holds::Path | Holds::Quiet => to.path(&value),
                    Holds::Text => to.text(&value),
                    Holds::Key => to.key(&value),
                };
                let Some(new) = new.filter(|new| *new != value) else {
                    continue;
                };
                if put(&mut *tx, c, row, &new).await? {
                    moved += 1;
                } else {
                    tracing::warn!("{}.{}: {new} is there twice", c.table, c.column);
                }
            }
        }
        tx.commit().await.map_err(|e| format!("commit: {e}"))?;
        Ok(moved)
    }
    .await;
    pool.close().await;
    done
}

#[cfg(test)]
#[path = "backup_paths_tests.rs"]
mod tests;
