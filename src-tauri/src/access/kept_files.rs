//! What becomes of the files somebody left on the server when their access
//! ended: the `access_people_files*` commands of the owner of the server.
//!
//! They stay where they are, closed. After 30 days Ikenga asks the owner what
//! to do, once, and until there is an answer nothing happens to them: nothing
//! here deletes anything by itself.
//!
//! To delete them takes the owner's own word, and that every project of
//! theirs was given to somebody or closed on purpose (`access::handover`).
//! It goes in this order:
//!
//! 1. One transaction here writes down that they are given up. Whoever could
//!    still read a closed project of theirs no longer can, and their links to
//!    people outside end for good.
//! 2. Everything that runs as them stops, and their two folders are moved out
//!    of the way at once (`server::operator::kept_files`).
//! 3. What was moved is deleted, which can take long.
//!
//! A server that stops on the way goes on with it at its next start. The
//! account, its name and all that the audit log says stay.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};

use super::audit::Event;
use super::people::{acquire, is_ended, not_found, People};
use super::policy::audit_err;
use super::share::now_ms;
use super::{file_links, handover, AccessCtx, AccessError, Code};
use crate::executor::PrincipalId;
use crate::server::operator::accounts::{self, Account};
use crate::server::operator::kept_files::{Kept, Size};
use crate::server::operator::provision::ReapOutcome;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// For how long they are kept before anybody is asked, and before they can be
/// deleted.
const KEPT_DAYS: i64 = 30;
const ASK_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Default, sqlx::FromRow)]
struct Row {
    ended_at: i64,
    stopped_at: Option<i64>,
    ask_at: Option<i64>,
    kept_by: Option<String>,
    deleting_at: Option<i64>,
    deleted_by: Option<String>,
    moved_at: Option<i64>,
    deleted_at: Option<i64>,
    files: Option<i64>,
    bytes: Option<i64>,
    problem: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
struct Amount {
    files: u64,
    bytes: u64,
}

impl From<Size> for Amount {
    fn from(s: Size) -> Self {
        Self {
            files: s.files,
            bytes: s.bytes,
        }
    }
}

/// What there is, by where it is. Never a name.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct There {
    projects: Amount,
    outside: Amount,
    /// What Ikenga keeps for them.
    records: Amount,
    /// How many projects have a folder somewhere else on the server. Those
    /// are never touched.
    elsewhere: usize,
}

/// The answer of every command here.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Files {
    ended_at: i64,
    ask_at: Option<i64>,
    /// It is time to decide.
    due: bool,
    /// From when on they can be deleted.
    delete_from: i64,
    kept_by: Option<String>,
    /// `None` once they are given up, or when they couldn't be read.
    there: Option<There>,
    /// Why they can't be deleted from here, whatever the owner says.
    trouble: Option<String>,
    deleting_at: Option<i64>,
    deleted_by: Option<String>,
    deleted_at: Option<i64>,
    /// What was given up.
    gone: Option<Amount>,
    problem: Option<String>,
}

fn conflict(why: impl Into<String>) -> AccessError {
    AccessError::new(Code::Conflict, why)
}

/// With an ending: they are kept, and Ikenga asks in 30 days.
pub(super) async fn start(
    conn: &mut SqliteConnection,
    id: &str,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT OR REPLACE INTO kept_files (principal_id, ask_at) VALUES (?, ?)")
        .bind(id)
        .bind(now + KEPT_DAYS * DAY_MS)
        .execute(conn)
        .await?;
    Ok(())
}

/// They come back.
pub(super) async fn forget(
    conn: &mut SqliteConnection,
    id: PrincipalId,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM kept_files WHERE principal_id = ?")
        .bind(id.to_string())
        .execute(conn)
        .await?;
    Ok(())
}

/// Whether the owner said to delete them, and whether that is done.
pub(super) async fn given_up(
    conn: &mut SqliteConnection,
    id: PrincipalId,
) -> Result<(bool, bool), AccessError> {
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT deleting_at IS NOT NULL, deleted_at IS NOT NULL FROM kept_files \
         WHERE principal_id = ?",
    )
    .bind(id.to_string())
    .fetch_optional(conn)
    .await
    .map_err(AccessError::internal)?;
    Ok(row.unwrap_or_default())
}

/// For what needs them to be there.
pub(super) async fn still_there(
    conn: &mut SqliteConnection,
    id: PrincipalId,
) -> Result<(), AccessError> {
    match given_up(conn, id).await?.0 {
        true => Err(conflict("their files were deleted")),
        false => Ok(()),
    }
}

/// For the list of what is left for the owner: how much this adds to it, and
/// how much of that is still to do. Nothing before it is time.
pub(super) async fn count(
    conn: &mut SqliteConnection,
    id: &str,
    now: i64,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(deleted_at IS NULL), 0) FROM kept_files \
         WHERE principal_id = ? AND (deleting_at IS NOT NULL OR ask_at <= ?)",
    )
    .bind(id)
    .bind(now)
    .fetch_one(conn)
    .await
}

async fn row(conn: &mut SqliteConnection, id: PrincipalId) -> Result<Row, AccessError> {
    sqlx::query_as(
        "SELECT e.ended_at, e.stopped_at, k.ask_at, k.deleting_at, k.moved_at, k.deleted_at, \
           k.files, k.bytes, k.problem, \
           COALESCE((SELECT username FROM accounts WHERE principal_id = k.kept_by), k.kept_by) \
             AS kept_by, \
           COALESCE((SELECT username FROM accounts WHERE principal_id = k.deleted_by), \
             k.deleted_by) AS deleted_by \
         FROM ended_access e JOIN kept_files k ON k.principal_id = e.principal_id \
         WHERE e.principal_id = ?",
    )
    .bind(id.to_string())
    .fetch_optional(conn)
    .await
    .map_err(AccessError::internal)?
    .ok_or_else(not_found)
}

/// The caller has checked who it is.
pub(super) async fn dispatch(
    people: &Arc<People>,
    ctx: &AccessCtx,
    id: PrincipalId,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    match cmd {
        "access_people_files" => {}
        "access_people_files_keep" => {
            let days = match args.get("days") {
                Some(Value::Null) => None,
                Some(d) if matches!(d.as_i64(), Some(30 | 90)) => d.as_i64(),
                _ => {
                    return Err(AccessError::new(
                        Code::InvalidRequest,
                        "`days` is 30, 90 or null",
                    ))
                }
            };
            people.keep_files(ctx, id, days).await?;
        }
        // On its own task: a page that is closed meanwhile must not leave
        // half of it undone.
        "access_people_files_delete" => {
            let (p, c) = (people.clone(), ctx.clone());
            tokio::spawn(async move { p.delete_files(&c, id).await })
                .await
                .map_err(AccessError::internal)??;
            let p = people.clone();
            tokio::spawn(async move { p.empty_files(id).await });
        }
        other => {
            return Err(AccessError::new(
                Code::NotFound,
                format!("no access command `{other}`"),
            ))
        }
    }
    people.files(ctx, id).await
}

impl People {
    async fn files(&self, ctx: &AccessCtx, id: PrincipalId) -> Result<Value, AccessError> {
        let mut conn = acquire(&self.store).await?;
        let account = self.ended(&mut conn, ctx, id).await?;
        let r = row(&mut conn, id).await?;
        drop(conn);
        let (there, trouble) = match r.deleting_at {
            Some(_) => (None, None),
            None => match self
                .measure(&account, self.ask_projects(id).await.as_ref())
                .await
            {
                Ok(kept) => (Some(there(&kept)), kept.trouble.map(Into::into)),
                Err(why) => {
                    tracing::warn!("the files of {id}: {why}");
                    (None, Some("they couldn't be read".to_string()))
                }
            },
        };
        let amount = |r: &Row| {
            Some(Amount {
                files: r.files? as u64,
                bytes: r.bytes? as u64,
            })
        };
        let files = Files {
            ended_at: r.ended_at,
            ask_at: r.ask_at,
            due: r.deleting_at.is_none() && r.ask_at.is_some_and(|at| at <= now_ms()),
            delete_from: r.ended_at + KEPT_DAYS * DAY_MS,
            gone: r.deleting_at.and_then(|_| amount(&r)),
            kept_by: r.kept_by,
            there,
            trouble,
            deleting_at: r.deleting_at,
            deleted_by: r.deleted_by,
            deleted_at: r.deleted_at,
            problem: r.problem,
        };
        serde_json::to_value(files).map_err(AccessError::internal)
    }

    /// How much there is.
    async fn measure(&self, account: &Account, projects: Option<&Value>) -> Result<Kept, String> {
        let found = projects.ok_or("their part of the server didn't answer")?;
        let roots: Vec<PathBuf> = found["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["root"].as_str())
            .map(PathBuf::from)
            .collect();
        let (places, account) = (self.places.clone(), account.clone());
        tokio::task::spawn_blocking(move || places.kept(&account, &roots))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    async fn keep_files(
        &self,
        ctx: &AccessCtx,
        id: PrincipalId,
        days: Option<i64>,
    ) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let account = self.ended(&mut tx, ctx, id).await?;
        still_there(&mut tx, id).await?;
        let r = row(&mut tx, id).await?;
        let now = now_ms();
        // From the ending while the first 30 days run, and from now after.
        let from = match now < r.ended_at + KEPT_DAYS * DAY_MS {
            true => r.ended_at,
            false => now,
        };
        let ask_at = days.map(|d| from + d * DAY_MS);
        sqlx::query(
            "UPDATE kept_files SET ask_at = ?, kept_by = ?, kept_at = ?, told_at = NULL \
             WHERE principal_id = ?",
        )
        .bind(ask_at)
        .bind(ctx.principal_id.to_string())
        .bind(now)
        .bind(id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let ev = Event::by("person.files_kept", ctx)
            .subject_principal(id.to_string())
            .target(account.username.clone())
            .detail(json!({ "until": ask_at }));
        let head = self.store.chain().append(&mut tx, &ev).await;
        let head = head.map_err(audit_err)?;
        tx.commit().await.map_err(AccessError::internal)?;
        self.store.chain().committed(head);
        Ok(())
    }

    /// Give them up and move them away; for ones that are given up already,
    /// try again. [`Self::empty_files`] does the rest.
    async fn delete_files(&self, ctx: &AccessCtx, id: PrincipalId) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let account = self.ended(&mut conn, ctx, id).await?;
        if !given_up(&mut conn, id).await?.0 {
            self.give_up(&mut conn, ctx, &account).await?;
        }
        self.move_files(&account).await
    }

    async fn give_up(
        &self,
        conn: &mut SqliteConnection,
        ctx: &AccessCtx,
        account: &Account,
    ) -> Result<(), AccessError> {
        let id = account.principal_id;
        let r = row(conn, id).await?;
        let now = now_ms();
        if now < r.ended_at + KEPT_DAYS * DAY_MS {
            return Err(conflict("they are kept for 30 days first"));
        }
        if r.stopped_at.is_none() {
            return Err(conflict("not everything of theirs has stopped running yet"));
        }
        // Asked again: one that nobody decided on may be new to the list.
        let found = self.ask_projects(id).await.ok_or_else(|| {
            conflict("their projects couldn't be read, so Ikenga can't tell what is left of them")
        })?;
        let kept = self
            .measure(account, Some(&found))
            .await
            .map_err(|why| conflict(format!("they couldn't be read: {why}")))?;
        if let Some(why) = kept.trouble {
            return Err(conflict(why));
        }
        let all = kept.all();

        let _turn = self.turn.lock().await;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        self.ended(&mut tx, ctx, id).await?;
        // Somebody else pressed it at the same moment, or changed their mind.
        still_there(&mut tx, id).await?;
        handover::note(&mut tx, id, &found)
            .await
            .map_err(AccessError::internal)?;
        let (projects, open) = handover::count(&mut tx, &id.to_string())
            .await
            .map_err(AccessError::internal)?;
        if open > 0 {
            return Err(conflict(
                "first decide on each of their projects: hand it over, or keep it closed",
            ));
        }
        let readers = self.close_projects(&mut tx, ctx, id).await?;
        file_links::end_all_of(&self.store, &mut tx, ctx, id, now).await?;
        let done = sqlx::query(
            "UPDATE kept_files SET deleting_at = ?, deleted_by = ?, files = ?, bytes = ?, \
               problem = NULL WHERE principal_id = ? AND deleting_at IS NULL",
        )
        .bind(now)
        .bind(ctx.principal_id.to_string())
        .bind(all.files as i64)
        .bind(all.bytes as i64)
        .bind(id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        if done.rows_affected() == 0 {
            return Err(not_found());
        }
        let ev = Event::by("person.files_deleted", ctx)
            .subject_principal(id.to_string())
            .target(account.username.clone())
            .detail(json!({ "files": all.files, "bytes": all.bytes, "projects": projects }));
        let head = self.store.chain().append(&mut tx, &ev).await;
        let head = head.map_err(audit_err)?;
        tx.commit().await.map_err(AccessError::internal)?;
        self.store.chain().committed(head);
        for reader in readers {
            self.calls.close_principal(reader);
        }
        Ok(())
    }

    /// Nobody reads a project of theirs any more. Who did.
    async fn close_projects(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        ctx: &AccessCtx,
        id: PrincipalId,
    ) -> Result<Vec<PrincipalId>, AccessError> {
        let prefix = format!("{id}/");
        let shares: Vec<(i64, String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT id, project_key, member_principal_id, role, (SELECT username FROM accounts \
               WHERE principal_id = member_principal_id) FROM project_members \
             WHERE substr(project_key, 1, 37) = ? AND removed_at IS NULL ORDER BY id",
        )
        .bind(&prefix)
        .fetch_all(&mut **tx)
        .await
        .map_err(AccessError::internal)?;
        let mut readers = Vec::new();
        for (row, project_key, member, role, name) in shares {
            sqlx::query(
                "UPDATE project_members SET removed_at = ?, removed_by = ?, \
                   removed_reason = 'removed' WHERE id = ?",
            )
            .bind(now_ms())
            .bind(ctx.principal_id.to_string())
            .bind(row)
            .execute(&mut **tx)
            .await
            .map_err(AccessError::internal)?;
            readers.extend(member.parse::<PrincipalId>().ok());
            let mut ev = Event::by("member.removed", ctx)
                .target(name.unwrap_or_else(|| member.clone()))
                .subject_principal(member)
                .detail(json!({ "role": role }));
            ev.project_key = Some(project_key);
            let chain = self.store.chain();
            chain.append(tx, &ev).await.map_err(audit_err)?;
        }
        for sql in [
            "DELETE FROM project_role_caps WHERE substr(project_key, 1, 37) = ?",
            "DELETE FROM shared_projects WHERE substr(project_key, 1, 37) = ?",
        ] {
            sqlx::query(sql)
                .bind(&prefix)
                .execute(&mut **tx)
                .await
                .map_err(AccessError::internal)?;
        }
        Ok(readers)
    }

    /// Their folders out of the way, with nothing running as them. What goes
    /// wrong is noted in the row.
    async fn move_files(&self, account: &Account) -> Result<(), AccessError> {
        let id = account.principal_id;
        let _turn = self.turn.lock().await;
        {
            let mut conn = acquire(&self.store).await?;
            // They can't come back before it is done, so this holds.
            if row(&mut conn, id).await?.moved_at.is_some() {
                return Ok(());
            }
        }
        let (reaper, places, theirs) = (self.reaper.clone(), self.places.clone(), account.clone());
        let moved = self
            .children
            .stop_then(id, async move {
                tokio::task::spawn_blocking(move || match reaper.kill_all(&theirs.principal()) {
                    Ok(ReapOutcome::Killed) => places.set_aside(&theirs).map_err(|e| e.to_string()),
                    Ok(other) => Err(format!("not everything of theirs stopped: {other:?}")),
                    Err(e) => Err(format!("not everything of theirs stopped: {e:#}")),
                })
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
            })
            .await;
        let at = moved.is_ok().then(now_ms);
        self.note_files(id, "moved_at", at, moved).await
    }

    /// Delete what was moved. As long as it takes, one person's at a time.
    async fn empty_files(&self, id: PrincipalId) {
        let _one = self.desk.emptying.lock().await;
        if let Err(e) = self.empty_moved(id).await {
            tracing::warn!("deleting the files of {id}: {e}");
        }
    }

    async fn empty_moved(&self, id: PrincipalId) -> Result<(), AccessError> {
        let account = {
            let mut conn = acquire(&self.store).await?;
            let r = row(&mut conn, id).await?;
            if r.moved_at.is_none() || r.deleted_at.is_some() {
                return Ok(());
            }
            let account = accounts::by_id(&mut conn, id).await;
            account
                .map_err(AccessError::internal)?
                .ok_or_else(not_found)?
        };
        let places = self.places.clone();
        let emptied = tokio::task::spawn_blocking(move || places.empty_aside(&account))
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r.map_err(|e| e.to_string()));
        let at = emptied.is_ok().then(now_ms);
        self.note_files(id, "deleted_at", at, emptied).await
    }

    async fn note_files(
        &self,
        id: PrincipalId,
        step: &'static str,
        at: Option<i64>,
        came: Result<(), String>,
    ) -> Result<(), AccessError> {
        if let Err(why) = &came {
            tracing::warn!("deleting the files of {id}: {why}");
        }
        let sql = format!("UPDATE kept_files SET {step} = ?, problem = ? WHERE principal_id = ?");
        sqlx::query(&sql)
            .bind(at)
            .bind(came.err())
            .bind(id.to_string())
            .execute(self.store.pool())
            .await
            .map_err(AccessError::internal)?;
        Ok(())
    }

    /// At boot: files that were given up, and aren't gone yet.
    pub async fn finish_files(&self) -> Result<(), AccessError> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT principal_id FROM kept_files \
             WHERE deleting_at IS NOT NULL AND deleted_at IS NULL",
        )
        .fetch_all(self.store.pool())
        .await
        .map_err(AccessError::internal)?;
        for id in rows.iter().filter_map(|id| id.parse().ok()) {
            let account = {
                let mut conn = acquire(&self.store).await?;
                let account = accounts::by_id(&mut conn, id)
                    .await
                    .map_err(AccessError::internal)?;
                match account {
                    Some(a)
                        if is_ended(&mut conn, &a)
                            .await
                            .map_err(AccessError::internal)? =>
                    {
                        a
                    }
                    _ => continue,
                }
            };
            self.move_files(&account).await?;
            self.empty_files(id).await;
        }
        Ok(())
    }

    /// Tell the owners, once, that it is time to decide.
    pub async fn ask_about_files(&self) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let due: Vec<(String, String)> = sqlx::query_as(
            "SELECT k.principal_id, a.username FROM kept_files k \
               JOIN accounts a ON a.principal_id = k.principal_id \
               JOIN ended_access e ON e.principal_id = k.principal_id \
             WHERE k.ask_at <= ? AND k.told_at IS NULL AND k.deleting_at IS NULL",
        )
        .bind(now_ms())
        .fetch_all(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
        if due.is_empty() {
            return Ok(());
        }
        let owners: Vec<PrincipalId> = accounts::list(&mut conn)
            .await
            .map_err(AccessError::internal)?
            .into_iter()
            .filter(|a| a.is_admin && !a.is_disabled())
            .map(|a| a.principal_id)
            .collect();
        drop(conn);
        for (id, name) in due {
            let title = format!("Decide what happens to {name}’s files");
            let body = "They were kept since their access ended. Keep them longer or delete \
                 them on the People page. Until you decide, nothing is deleted.";
            let mut told = false;
            for owner in &owners {
                told |= self.notice(*owner, &title, body).await;
            }
            // Nobody could be told: the next round tries again.
            if told {
                sqlx::query("UPDATE kept_files SET told_at = ? WHERE principal_id = ?")
                    .bind(now_ms())
                    .bind(id)
                    .execute(self.store.pool())
                    .await
                    .map_err(AccessError::internal)?;
            }
        }
        Ok(())
    }

    /// From the start of the server on.
    pub async fn watch_files(&self) {
        let mut tick = tokio::time::interval(ASK_EVERY);
        loop {
            tick.tick().await;
            if let Err(e) = self.ask_about_files().await {
                tracing::warn!("people: files to decide on: {e}");
            }
        }
    }
}

fn there(kept: &Kept) -> There {
    let mut projects = Size::default();
    for s in kept.projects.iter().flatten() {
        projects.files += s.files;
        projects.bytes += s.bytes;
    }
    There {
        projects: projects.into(),
        outside: kept.outside.into(),
        records: kept.records.into(),
        elsewhere: kept.projects.iter().filter(|p| p.is_none()).count(),
    }
}
