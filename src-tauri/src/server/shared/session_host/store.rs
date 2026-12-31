//! `chi_cache` rows of live sessions (migration 0075). The event log is the
//! conversation; the row is what lists, seats and notifications read.

use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use sqlx::Row;

use super::LiveState;
use crate::db::PaDb;
use crate::server::shared::ai_account::Account;
use crate::server::shared::chi_exec::now_iso;

/// A session as `session_get` / `session_list` and the socket's `hello`
/// report it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionRow {
    pub id: String,
    pub engine_id: String,
    pub title: Option<String>,
    pub cwd: String,
    pub project_id: Option<String>,
    pub model: Option<String>,
    /// Chosen for this conversation. `None`: the engine's usual one.
    pub effort: Option<String>,
    pub mode: String,
    pub state: LiveState,
    /// Why the session is failed or interrupted.
    pub error: Option<String>,
    pub started_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub archived_at: Option<i64>,
    /// Which account the engine that has it now goes on with. `None`: nothing to
    /// choose here.
    pub account: Option<Account>,
    /// Who else had it on a shared key, and goes on with that. Not stored: the
    /// log says it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shares: Vec<String>,
    /// The engine's own id for the conversation. Not sent to devices: it is
    /// what a second process would resume with.
    #[serde(skip)]
    pub external_id: Option<String>,
    #[serde(skip)]
    pub log_epoch: Option<String>,
}

const COLUMNS: &str = "run_id, engine_id, external_id, title, cwd, project_id, model, mode, \
                       live_state, error, started_at, last_seen_at, archived_at, log_epoch, \
                       account, effort";

fn from_row(r: &sqlx::sqlite::SqliteRow) -> SessionRow {
    SessionRow {
        id: r.get("run_id"),
        engine_id: r.get("engine_id"),
        title: r.get("title"),
        cwd: r.get::<Option<String>, _>("cwd").unwrap_or_default(),
        project_id: r.get("project_id"),
        model: r.get("model"),
        effort: r.get("effort"),
        mode: r
            .get::<Option<String>, _>("mode")
            .unwrap_or_else(|| "default".to_string()),
        state: r
            .get::<Option<String>, _>("live_state")
            .and_then(|s| LiveState::parse(&s))
            .unwrap_or(LiveState::Parked),
        error: r.get("error"),
        started_at: r.get("started_at"),
        last_seen_at: r.get("last_seen_at"),
        archived_at: r.get("archived_at"),
        account: r
            .get::<Option<String>, _>("account")
            .and_then(|a| Account::parse(&a)),
        shares: Vec::new(),
        external_id: r.get("external_id"),
        log_epoch: r.get("log_epoch"),
    }
}

pub async fn insert(db: &PaDb, row: &SessionRow, output_path: &str) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    let now = now_iso();
    sqlx::query(
        "INSERT INTO chi_cache (run_id, engine_id, brief, cwd, model, mode, status, output_path, \
             output_truncated, owner, started_at, last_seen_at, \
             session_mode, live_state, title, project_id, log_epoch, external_id, \
             account, effort) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'conversation', ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.engine_id)
    .bind(&row.title)
    .bind(&row.cwd)
    .bind(&row.model)
    .bind(&row.mode)
    .bind(row.state.status())
    .bind(output_path)
    .bind(&now)
    .bind(&now)
    .bind(row.state.as_str())
    .bind(&row.title)
    .bind(&row.project_id)
    .bind(&row.log_epoch)
    .bind(&row.external_id)
    .bind(row.account.map(Account::as_str))
    .bind(&row.effort)
    .execute(&pool)
    .await
    .map_err(|e| format!("session insert: {e}"))?;
    Ok(())
}

pub async fn get(db: &PaDb, id: &str) -> Result<Option<SessionRow>, String> {
    let pool = db.ensure_pool().await?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM chi_cache WHERE run_id = ? AND session_mode = 'live'"
    ))
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(|e| format!("session get: {e}"))?;
    Ok(row.as_ref().map(from_row))
}

/// The conversation with the engine's own id `external_id`, if there is one.
pub async fn by_external_id(
    db: &PaDb,
    engine_id: &str,
    external_id: &str,
) -> Result<Option<String>, String> {
    let pool = db.ensure_pool().await?;
    sqlx::query_scalar(
        "SELECT run_id FROM chi_cache WHERE session_mode = 'live' \
         AND engine_id = ? AND external_id = ? ORDER BY last_seen_at DESC LIMIT 1",
    )
    .bind(engine_id)
    .bind(external_id)
    .fetch_optional(&pool)
    .await
    .map_err(|e| format!("session lookup: {e}"))
}

pub async fn list(db: &PaDb, archived: bool, limit: i64) -> Result<Vec<SessionRow>, String> {
    let pool = db.ensure_pool().await?;
    let filter = if archived { "NOT NULL" } else { "NULL" };
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM chi_cache \
         WHERE session_mode = 'live' AND archived_at IS {filter} \
         ORDER BY last_seen_at DESC LIMIT ?"
    ))
    .bind(limit.clamp(1, 500))
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("session list: {e}"))?;
    Ok(rows.iter().map(from_row).collect())
}

/// Every session, archived ones too, newest activity first.
pub async fn all(db: &PaDb) -> Result<Vec<SessionRow>, String> {
    let pool = db.ensure_pool().await?;
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM chi_cache WHERE session_mode = 'live' \
         ORDER BY last_seen_at DESC"
    ))
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("session search: {e}"))?;
    Ok(rows.iter().map(from_row).collect())
}

pub async fn delete(db: &PaDb, id: &str) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query("DELETE FROM chi_cache WHERE run_id = ? AND session_mode = 'live'")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(|e| format!("session delete: {e}"))?;
    Ok(())
}

pub(super) const DELETED: &str = "deleted-claude-sessions";

/// Claude may write a last record as it stops.
const DELETED_MARGIN_MS: i64 = 5_000;

/// Note that the conversation Claude calls `external_id` was deleted here,
/// `now`, or goes on with another engine. Claude's own transcript stays, and
/// has its name in it: whoever lists those leaves this one out
/// ([`DeletedClaude`]). Only the id and the time are kept, for the owner alone
/// to read. Its engine must have stopped.
pub fn note_hidden(cache_dir: &Path, external_id: &str, now: i64) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let line = format!("{external_id} {now}\n");
    opts.open(cache_dir.join(DELETED))?
        .write_all(line.as_bytes())
}

/// Claude's ids of conversations that were deleted here or left to another
/// engine, and when (ms).
pub struct DeletedClaude(HashMap<String, i64>);

impl DeletedClaude {
    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    pub fn read(cache_dir: &Path) -> Self {
        let text = std::fs::read_to_string(cache_dir.join(DELETED)).unwrap_or_default();
        let mut ids = HashMap::new();
        for line in text.lines() {
            let (id, at) = line.split_once(' ').unwrap_or((line, ""));
            // Without a time it stays hidden. Deleted twice: the last counts.
            let at = at.parse().unwrap_or(i64::MAX);
            let last = ids.entry(id.to_string()).or_insert(at);
            *last = at.max(*last);
        }
        Self(ids)
    }

    /// Whether to leave out Claude's session `id`, last written to at
    /// `last_active` (RFC 3339, from the transcript itself: a file that is
    /// only touched wasn't used). One that somebody has gone on with since is
    /// theirs to see again.
    pub fn hides(&self, id: &str, last_active: Option<&str>) -> bool {
        let Some(deleted) = self.0.get(id) else {
            return false;
        };
        let active = last_active.and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok());
        active.map_or(true, |t| {
            t.timestamp_millis() <= deleted.saturating_add(DELETED_MARGIN_MS)
        })
    }
}

/// Ids whose row says a process should be there: after a restart, it isn't.
pub async fn stale_ids(db: &PaDb) -> Result<Vec<String>, String> {
    let pool = db.ensure_pool().await?;
    sqlx::query_scalar(
        "SELECT run_id FROM chi_cache WHERE session_mode = 'live' \
         AND live_state IN ('starting', 'running', 'needs_you', 'idle', 'in_terminal')",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("session recovery: {e}"))
}

/// The engine process of a session, while it has one.
pub async fn set_engine_pid(db: &PaDb, id: &str, pid: Option<u32>) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query("UPDATE chi_cache SET engine_pid = ? WHERE run_id = ?")
        .bind(pid)
        .bind(id)
        .execute(&pool)
        .await
        .map_err(|e| format!("session engine pid: {e}"))?;
    Ok(())
}

pub async fn engine_pid(db: &PaDb, id: &str) -> Result<Option<u32>, String> {
    let pool = db.ensure_pool().await?;
    let pid: Option<Option<i64>> =
        sqlx::query_scalar("SELECT engine_pid FROM chi_cache WHERE run_id = ?")
            .bind(id)
            .fetch_optional(&pool)
            .await
            .map_err(|e| format!("session engine pid: {e}"))?;
    Ok(pid.flatten().and_then(|p| u32::try_from(p).ok()))
}

/// Write back what the host changed. `status` follows `state`.
pub async fn update(db: &PaDb, row: &SessionRow) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query(
        "UPDATE chi_cache SET engine_id = ?, external_id = ?, title = ?, brief = ?, model = ?, mode = ?, \
             live_state = ?, status = ?, error = ?, archived_at = ?, log_epoch = ?, \
             last_seen_at = ?, account = ?, effort = ?, \
             ended_at = CASE WHEN ? THEN NULL ELSE ? END \
         WHERE run_id = ? AND session_mode = 'live'",
    )
    .bind(&row.engine_id)
    .bind(&row.external_id)
    .bind(&row.title)
    .bind(&row.title)
    .bind(&row.model)
    .bind(&row.mode)
    .bind(row.state.as_str())
    .bind(row.state.status())
    .bind(&row.error)
    .bind(row.archived_at)
    .bind(&row.log_epoch)
    .bind(&row.last_seen_at)
    .bind(row.account.map(Account::as_str))
    .bind(&row.effort)
    .bind(row.state.is_busy())
    .bind(&row.last_seen_at)
    .bind(&row.id)
    .execute(&pool)
    .await
    .map_err(|e| format!("session update: {e}"))?;
    Ok(())
}
