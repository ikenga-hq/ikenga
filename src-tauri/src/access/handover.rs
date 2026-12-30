//! Giving the projects of somebody who left to somebody else: the
//! `access_people_handover*` commands of the owner of the server, and the
//! `access_people_offer*` ones of whoever is offered a project.
//!
//! A project changes hands in this order, and nothing changes for anybody
//! before the last step:
//!
//! 1. The owner picks somebody. If that isn't themselves, it is an offer,
//!    and that person says yes or no.
//! 2. The old owner's part of the server lists what Ikenga keeps about the
//!    project (`access::handover_child`), and root copies the project, its
//!    conversations and that list into the new owner's home folder and
//!    compares every file (`server::operator::handover`).
//! 3. The new owner's part of the server puts it in its place.
//! 4. One transaction here moves the people it is shared with, their roles
//!    and what was set for it.
//!
//! The original stays as it is with the old owner, closed. Whoever still
//! knows the project under its old key is led to the new one
//! ([`moved_to`]).
//!
//! `to_root` is set between 2 and 3. A server that stops before it forgets
//! the copy; one that stops after it finishes the hand-over at its next
//! start ([`People::finish_handovers`]).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};

use super::audit::{AuditVia, Event};
use super::handover_child::Rows;
use super::people::{acquire, not_found, text, People};
use super::policy::audit_err;
use super::share::now_ms;
use super::{kept_files, AccessCtx, AccessError, Code, Via};
use crate::executor::PrincipalId;
use crate::server::operator::accounts::{self, Account};
use crate::server::operator::handover::{Packed, Progress, Talks, Way};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// The copies that are being made.
#[derive(Default)]
pub struct Desk {
    /// One at a time: each reads and writes a whole project.
    one: tokio::sync::Mutex<()>,
    now: Mutex<HashMap<String, Arc<Copying>>>,
    /// One at a time too: the files somebody left are deleted
    /// (`access::kept_files`).
    pub(super) emptying: tokio::sync::Mutex<()>,
}

struct Copying {
    to: PrincipalId,
    progress: Progress,
}

impl Desk {
    fn begin(&self, id: &str, to: PrincipalId) -> Arc<Copying> {
        let c = Arc::new(Copying {
            to,
            progress: Progress::default(),
        });
        self.all().insert(id.to_string(), c.clone());
        c
    }

    fn all(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Copying>>> {
        self.now.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn stop(&self, id: &str) {
        if let Some(c) = self.all().get(id) {
            c.progress.stop.store(true, Relaxed);
        }
    }

    /// Nothing more is copied to `to`.
    pub fn stop_for(&self, to: PrincipalId) {
        for c in self.all().values().filter(|c| c.to == to) {
            c.progress.stop.store(true, Relaxed);
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct Row {
    id: String,
    from_principal: String,
    from_project: String,
    name: String,
    state: String,
    to_principal: Option<String>,
    offered_at: Option<i64>,
    offered_by: Option<String>,
    declined_by: Option<String>,
    problem: Option<String>,
    to_root: Option<String>,
    to_project: Option<String>,
    done_at: Option<i64>,
    going_on: Option<i64>,
    read_only: Option<i64>,
}

const ROW: &str = "SELECT id, from_principal, from_project, name, state, to_principal, \
   offered_at, offered_by, declined_by, problem, to_root, to_project, done_at, going_on, read_only \
   FROM handovers";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Who {
    pub principal_id: String,
    pub username: String,
}

/// One project of somebody who left.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub project_id: String,
    pub name: String,
    pub state: String,
    /// Who it is offered to, being copied to, or with now.
    pub to: Option<Who>,
    /// Its id among the projects of whoever has it now.
    pub to_project: Option<String>,
    pub offered_at: Option<i64>,
    pub done_at: Option<i64>,
    /// Said no to the last offer.
    pub declined_by: Option<String>,
    pub problem: Option<String>,
    /// While it is copied. `total` is 0 until it has been measured.
    pub copied: Option<u64>,
    pub total: Option<u64>,
    pub going_on: Option<i64>,
    pub read_only: Option<i64>,
    /// Who works in it.
    pub people: Vec<Who>,
}

/// What `access_people_offers` says of a project that is offered to you.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub id: String,
    pub name: String,
    /// Whose it was, and who offers it.
    pub from: String,
    pub offered_by: String,
    pub offered_at: i64,
    /// `offered`, `copying` once you said yes, and `done` for a day after.
    pub state: String,
    /// Its id among your projects, once it is.
    pub project_id: Option<String>,
    pub copied: Option<u64>,
    pub total: Option<u64>,
}

/// Your own sign-in or your own device with full access: the one who is
/// offered a project needs no say over the server.
fn yourself(ctx: &AccessCtx) -> Result<(), AccessError> {
    if ctx.share.is_some() || ctx.share_headers || matches!(ctx.via, Via::ChildToken | Via::Relayed)
    {
        return Err(AccessError::new(
            Code::Forbidden,
            "this is only for your own account",
        ));
    }
    if !ctx.admin_strength {
        return Err(AccessError::forbidden_admin());
    }
    Ok(())
}

/// The arms of whoever is offered a project; `None` for the owner's arms.
pub(super) async fn offers(
    people: &Arc<People>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Option<Result<Value, AccessError>> {
    let res = match cmd {
        "access_people_offers" => match yourself(ctx) {
            Ok(()) => people.offers_to(ctx.principal_id).await,
            Err(e) => Err(e),
        },
        "access_people_offer_answer" => match yourself(ctx) {
            Ok(()) => answer(people, ctx, args).await,
            Err(e) => Err(e),
        },
        _ => return None,
    };
    Some(res)
}

async fn answer(people: &Arc<People>, ctx: &AccessCtx, args: &Value) -> Result<Value, AccessError> {
    let id = text(args, "id")?;
    let take = args.get("take").and_then(Value::as_bool);
    let take =
        take.ok_or_else(|| AccessError::new(Code::InvalidRequest, "`take` is true or false"))?;
    if people.answer_offer(ctx, id, take).await? {
        people.clone().copy_later(id.to_string());
    }
    people.offers_to(ctx.principal_id).await
}

/// The owner's arms. The caller has checked who it is.
pub(super) async fn dispatch(
    people: &Arc<People>,
    ctx: &AccessCtx,
    id: PrincipalId,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    match cmd {
        "access_people_handover" => {}
        "access_people_handover_look" => {
            return people.look(ctx, id, text(args, "projectId")?).await;
        }
        "access_people_handover_start" => {
            let to = text(args, "to")?.parse().map_err(|_| not_found())?;
            let project = text(args, "projectId")?;
            let (row, copy) = people.offer(ctx, id, project, to).await?;
            match copy {
                true => people.clone().copy_later(row.id),
                false => people.tell(&row, to).await,
            }
        }
        "access_people_handover_cancel" => {
            people.cancel(ctx, id, text(args, "projectId")?).await?;
        }
        "access_people_handover_keep" => {
            let keep = args.get("keep").and_then(Value::as_bool).unwrap_or(true);
            people.keep(ctx, id, text(args, "projectId")?, keep).await?;
        }
        other => {
            return Err(AccessError::new(
                Code::NotFound,
                format!("no access command `{other}`"),
            ))
        }
    }
    people.handover(ctx, id).await
}

/// Where a project went that isn't under `from`/`project` any more.
pub async fn moved_to(
    conn: &mut SqliteConnection,
    from: PrincipalId,
    project: &str,
) -> Result<Option<(PrincipalId, String)>, sqlx::Error> {
    let (mut from, mut project) = (from.to_string(), project.to_string());
    let mut found = None;
    // As often as it changed hands. The later one counts, so it ends.
    let mut after = 0;
    for _ in 0..20 {
        let next: Option<(String, String, i64)> = sqlx::query_as(
            "SELECT to_principal, to_project, done_at FROM handovers \
             WHERE from_principal = ? AND from_project = ? AND state = 'done' AND done_at >= ? \
             ORDER BY done_at DESC, rowid DESC LIMIT 1",
        )
        .bind(&from)
        .bind(&project)
        .bind(after)
        .fetch_optional(&mut *conn)
        .await?;
        let Some((to, new, at)) = next else { break };
        let Ok(id) = to.parse() else { break };
        found = Some((id, new.clone()));
        (from, project, after) = (to, new, at);
    }
    Ok(found)
}

/// How many projects of somebody who left there are, and how many of them
/// nobody has decided on or are under way.
pub(super) async fn count(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(state NOT IN ('kept', 'done')), 0) FROM handovers h \
         WHERE from_principal = ? AND (state <> 'done' OR done_at >= \
           (SELECT ended_at FROM ended_access e WHERE e.principal_id = h.from_principal))",
    )
    .bind(id)
    .fetch_one(conn)
    .await
}

/// The projects somebody who leaves has, for the list.
pub(super) async fn note(
    conn: &mut SqliteConnection,
    id: PrincipalId,
    found: &Value,
) -> Result<(), sqlx::Error> {
    let id = id.to_string();
    let mut there = Vec::new();
    for p in found["projects"].as_array().into_iter().flatten() {
        let (Some(project), Some(name)) = (p["id"].as_str(), p["name"].as_str()) else {
            continue;
        };
        there.push(project);
        // One that was handed over since the ending is done with.
        sqlx::query(
            "INSERT INTO handovers (id, from_principal, from_project, name, noted_at) \
             SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM handovers \
               WHERE from_principal = ?2 AND from_project = ?3 AND (state <> 'done' \
                 OR done_at >= (SELECT ended_at FROM ended_access WHERE principal_id = ?2)))",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&id)
        .bind(project)
        .bind(name)
        .bind(now_ms())
        .execute(&mut *conn)
        .await?;
    }
    // Deleted before the ending was seen through; nothing to decide on.
    let open: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, from_project FROM handovers WHERE from_principal = ? AND state = 'open'",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?;
    for (row, _) in open.iter().filter(|(_, p)| !there.contains(&p.as_str())) {
        sqlx::query("DELETE FROM handovers WHERE id = ? AND state = 'open'")
            .bind(row)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Before an ending and at a return: what wasn't done is nobody's concern
/// any more. Where a project went stays.
pub(super) async fn forget(conn: &mut SqliteConnection, id: PrincipalId) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM handovers WHERE from_principal = ? AND state <> 'done'")
        .bind(id.to_string())
        .execute(conn)
        .await?;
    Ok(())
}

/// Somebody whose access ends has nothing to answer any more.
pub(super) async fn withdraw_from(
    conn: &mut SqliteConnection,
    to: PrincipalId,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE handovers SET state = 'open', to_principal = NULL, offered_at = NULL, \
           offered_by = NULL WHERE to_principal = ? AND state = 'offered'",
    )
    .bind(to.to_string())
    .execute(conn)
    .await?;
    Ok(())
}

pub(super) async fn is_copying(
    conn: &mut SqliteConnection,
    from: PrincipalId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM handovers WHERE from_principal = ? AND state = 'copying')",
    )
    .bind(from.to_string())
    .fetch_one(conn)
    .await
}

async fn username(conn: &mut SqliteConnection, id: &str) -> Result<String, AccessError> {
    let name: Option<String> =
        sqlx::query_scalar("SELECT username FROM accounts WHERE principal_id = ?")
            .bind(id)
            .fetch_optional(conn)
            .await
            .map_err(AccessError::internal)?;
    Ok(name.unwrap_or_else(|| "somebody".into()))
}

async fn row(conn: &mut SqliteConnection, id: &str) -> Result<Option<Row>, AccessError> {
    sqlx::query_as(&format!("{ROW} WHERE id = ?"))
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(AccessError::internal)
}

/// The one that isn't done.
async fn undecided(
    conn: &mut SqliteConnection,
    from: PrincipalId,
    project: &str,
) -> Result<Row, AccessError> {
    sqlx::query_as(&format!(
        "{ROW} WHERE from_principal = ? AND from_project = ? AND state <> 'done'"
    ))
    .bind(from.to_string())
    .bind(project)
    .fetch_optional(conn)
    .await
    .map_err(AccessError::internal)?
    .ok_or_else(|| AccessError::new(Code::NotFound, "that project isn't on the list any more"))
}

fn conflict(why: &str) -> AccessError {
    AccessError::new(Code::Conflict, why)
}

/// Said to the owner. An error of ours has no place in it.
fn reason(e: &AccessError) -> String {
    match e.code {
        Code::Internal => "something went wrong on the server".into(),
        _ => e.message.clone(),
    }
}

impl People {
    /// What `handover_projects` says; `None`: their part of the server didn't.
    pub(super) async fn ask_projects(&self, id: PrincipalId) -> Option<Value> {
        match self.calls.call(id, "handover_projects", json!({})).await {
            Ok(found) => Some(found),
            Err(e) => {
                tracing::warn!("the projects of {id}: {e}");
                None
            }
        }
    }

    async fn handover(&self, ctx: &AccessCtx, from: PrincipalId) -> Result<Value, AccessError> {
        let mut conn = acquire(&self.store).await?;
        self.ended(&mut conn, ctx, from).await?;
        // With their files the list went too, and the rows stay as they were.
        let gone = kept_files::given_up(&mut conn, from).await?.0;
        let found = match gone {
            true => None,
            false => self.ask_projects(from).await,
        };
        if let Some(found) = &found {
            let mut tx = conn
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(AccessError::internal)?;
            note(&mut tx, from, found)
                .await
                .map_err(AccessError::internal)?;
            tx.commit().await.map_err(AccessError::internal)?;
        }
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "{ROW} h WHERE from_principal = ? AND (state <> 'done' OR done_at >= \
               (SELECT ended_at FROM ended_access e WHERE e.principal_id = h.from_principal)) \
             ORDER BY rowid"
        ))
        .bind(from.to_string())
        .fetch_all(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
        let mut projects = Vec::new();
        for r in rows {
            projects.push(self.show(&mut conn, r).await?);
        }
        let mut candidates = Vec::new();
        for a in accounts::list(&mut conn)
            .await
            .map_err(AccessError::internal)?
        {
            if !a.is_disabled() && a.principal_id != from {
                candidates.push(Who {
                    principal_id: a.principal_id.to_string(),
                    username: a.username,
                });
            }
        }
        Ok(
            json!({ "projects": projects, "known": gone || found.is_some(), "candidates": candidates }),
        )
    }

    async fn show(&self, conn: &mut SqliteConnection, r: Row) -> Result<Project, AccessError> {
        let key = format!("{}/{}", r.from_principal, r.from_project);
        let people: Vec<(String, String)> = sqlx::query_as(
            "SELECT a.principal_id, a.username FROM project_members m \
               JOIN accounts a ON a.principal_id = m.member_principal_id \
             WHERE m.project_key = ? AND m.removed_at IS NULL AND a.disabled_at IS NULL \
               AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY m.added_at",
        )
        .bind(key)
        .bind(now_ms())
        .fetch_all(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
        let who = |(principal_id, username)| Who {
            principal_id,
            username,
        };
        let to = match &r.to_principal {
            Some(to) => Some(who((to.clone(), username(conn, to).await?))),
            None => None,
        };
        let declined_by = match &r.declined_by {
            Some(by) => Some(username(conn, by).await?),
            None => None,
        };
        let (copied, total) = self.progress(&r);
        Ok(Project {
            project_id: r.from_project,
            name: r.name,
            state: r.state,
            to,
            offered_at: r.offered_at,
            done_at: r.done_at,
            declined_by,
            problem: r.problem,
            to_project: r.to_project,
            copied,
            total,
            going_on: r.going_on,
            read_only: r.read_only,
            people: people.into_iter().map(who).collect(),
        })
    }

    fn progress(&self, r: &Row) -> (Option<u64>, Option<u64>) {
        if r.state != "copying" {
            return (None, None);
        }
        let all = self.desk.all();
        let p = all.get(&r.id).map(|c| &c.progress);
        let of = |f: fn(&Progress) -> &std::sync::atomic::AtomicU64| {
            Some(p.map_or(0, |p| f(p).load(Relaxed)))
        };
        (of(|p| &p.bytes), of(|p| &p.total))
    }

    /// How big a project is, and which of its files may hold a key. Names,
    /// never what is in them.
    async fn look(
        &self,
        ctx: &AccessCtx,
        from: PrincipalId,
        project: &str,
    ) -> Result<Value, AccessError> {
        let account = {
            let mut conn = acquire(&self.store).await?;
            undecided(&mut conn, from, project).await?;
            self.ended(&mut conn, ctx, from).await?
        };
        let root = self.root_of(from, project).await?;
        let places = self.places.clone();
        let look = tokio::task::spawn_blocking(move || places.look(&account, &root))
            .await
            .map_err(AccessError::internal)?
            .map_err(|e| conflict(&e.to_string()))?;
        serde_json::to_value(look).map_err(AccessError::internal)
    }

    async fn root_of(&self, from: PrincipalId, project: &str) -> Result<PathBuf, AccessError> {
        let info = super::share::owner_project_info(&*self.calls, from, project).await?;
        Ok(PathBuf::from(info.root))
    }

    /// Offer a project to `to`, or start to copy it when that is the owner
    /// who asks. `true`: it is to be copied now.
    async fn offer(
        &self,
        ctx: &AccessCtx,
        from: PrincipalId,
        project: &str,
        to: PrincipalId,
    ) -> Result<(Row, bool), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let leaver = self.ended(&mut tx, ctx, from).await?;
        kept_files::still_there(&mut tx, from).await?;
        let stopped: bool = sqlx::query_scalar(
            "SELECT stopped_at IS NOT NULL FROM ended_access WHERE principal_id = ?",
        )
        .bind(from.to_string())
        .fetch_one(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        if !stopped {
            return Err(conflict(
                "not everything of theirs has stopped running yet, so a copy could be incomplete",
            ));
        }
        let old = undecided(&mut tx, from, project).await?;
        if old.state == "copying" {
            return Err(conflict("it is being copied already"));
        }
        let person = accounts::by_id(&mut tx, to)
            .await
            .map_err(AccessError::internal)?
            .filter(|a| !a.is_disabled())
            .ok_or_else(not_found)?;
        let now = to == ctx.principal_id;
        sqlx::query(
            "UPDATE handovers SET state = ?, to_principal = ?, offered_at = ?, offered_by = ?, \
               declined_by = NULL, problem = NULL, to_root = NULL WHERE id = ?",
        )
        .bind(if now { "copying" } else { "offered" })
        .bind(to.to_string())
        .bind(now_ms())
        .bind(ctx.principal_id.to_string())
        .bind(&old.id)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let mut ev = Event::by("ownership.offered", ctx)
            .subject_principal(to.to_string())
            .target(old.name.clone())
            .detail(json!({ "from": leaver.username, "to": person.username }));
        ev.project_key = Some(format!("{from}/{project}"));
        let head = self.store.chain().append(&mut tx, &ev).await;
        let head = head.map_err(audit_err)?;
        let new = row(&mut tx, &old.id).await?.ok_or_else(not_found)?;
        tx.commit().await.map_err(AccessError::internal)?;
        self.store.chain().committed(head);
        Ok((new, now))
    }

    /// A notice to whoever is offered a project. The offer is on their People
    /// page with or without it.
    async fn tell(&self, r: &Row, to: PrincipalId) {
        let name = match acquire(&self.store).await {
            Ok(mut conn) => username(&mut conn, &r.from_principal).await.ok(),
            Err(_) => None,
        };
        let body = format!(
            "It was {}’s. Say on the People page whether you take it over.",
            name.as_deref().unwrap_or("a teammate")
        );
        self.notice(to, &format!("{} needs a new owner", r.name), &body)
            .await;
    }

    /// Whether it got there.
    pub(super) async fn notice(&self, to: PrincipalId, title: &str, body: &str) -> bool {
        let args = json!({ "kind": "invite", "title": title, "body": body });
        let told = self
            .calls
            .call(to, "notifications_record_access", args)
            .await;
        if let Err(e) = &told {
            tracing::warn!("people: {to} wasn't told: {e}");
        }
        told.is_ok()
    }

    async fn cancel(
        &self,
        ctx: &AccessCtx,
        from: PrincipalId,
        project: &str,
    ) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        self.ended(&mut conn, ctx, from).await?;
        let r = undecided(&mut conn, from, project).await?;
        match r.state.as_str() {
            "offered" => {
                let done = sqlx::query(
                    "UPDATE handovers SET state = 'open', to_principal = NULL, \
                       offered_at = NULL, offered_by = NULL WHERE id = ? AND state = 'offered'",
                )
                .bind(&r.id)
                .execute(&mut *conn)
                .await
                .map_err(AccessError::internal)?;
                if done.rows_affected() == 0 {
                    return Err(conflict("they have just said yes to it"));
                }
            }
            // The copy ends itself, and says so in the row.
            "copying" if r.to_root.is_none() => self.desk.stop(&r.id),
            "copying" => return Err(conflict("it is almost done, and can't be stopped now")),
            _ => {}
        }
        Ok(())
    }

    async fn keep(
        &self,
        ctx: &AccessCtx,
        from: PrincipalId,
        project: &str,
        keep: bool,
    ) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        self.ended(&mut conn, ctx, from).await?;
        kept_files::still_there(&mut conn, from).await?;
        let r = undecided(&mut conn, from, project).await?;
        let (was, new) = match keep {
            true => ("open", "kept"),
            false => ("kept", "open"),
        };
        let done = sqlx::query(
            "UPDATE handovers SET state = ?, problem = NULL, declined_by = NULL \
             WHERE id = ? AND state = ? AND NOT EXISTS (SELECT 1 FROM kept_files \
               WHERE principal_id = from_principal AND deleting_at IS NOT NULL)",
        )
        .bind(new)
        .bind(&r.id)
        .bind(was)
        .execute(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
        if done.rows_affected() == 0 && r.state != new {
            return Err(conflict("it is already offered to somebody"));
        }
        Ok(())
    }

    async fn offers_to(&self, me: PrincipalId) -> Result<Value, AccessError> {
        let mut conn = acquire(&self.store).await?;
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "{ROW} WHERE to_principal = ? AND (state IN ('offered', 'copying') \
               OR (state = 'done' AND done_at > ?)) ORDER BY offered_at"
        ))
        .bind(me.to_string())
        .bind(now_ms() - DAY_MS)
        .fetch_all(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
        let mut offers = Vec::new();
        for r in rows {
            // The owner sees what they took themselves on their own page.
            if r.offered_by.as_deref() == Some(&me.to_string()) {
                continue;
            }
            let (copied, total) = self.progress(&r);
            offers.push(Offer {
                from: username(&mut conn, &r.from_principal).await?,
                offered_by: username(&mut conn, r.offered_by.as_deref().unwrap_or("")).await?,
                offered_at: r.offered_at.unwrap_or(0),
                state: r.state,
                project_id: r.to_project,
                copied,
                total,
                id: r.id,
                name: r.name,
            });
        }
        Ok(json!({ "offers": offers }))
    }

    /// `true`: it is to be copied now.
    async fn answer_offer(
        &self,
        ctx: &AccessCtx,
        id: &str,
        take: bool,
    ) -> Result<bool, AccessError> {
        let me = ctx.principal_id.to_string();
        let gone = || AccessError::new(Code::NotFound, "it isn't offered to you any more");
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let r = row(&mut tx, id).await?.ok_or_else(gone)?;
        if r.state != "offered" || r.to_principal.as_deref() != Some(&me) {
            return Err(gone());
        }
        if take {
            sqlx::query("UPDATE handovers SET state = 'copying' WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(AccessError::internal)?;
            tx.commit().await.map_err(AccessError::internal)?;
            return Ok(true);
        }
        sqlx::query(
            "UPDATE handovers SET state = 'open', declined_by = to_principal, \
               to_principal = NULL, offered_at = NULL, offered_by = NULL WHERE id = ?",
        )
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let from = username(&mut tx, &r.from_principal).await?;
        let mut ev = Event::by("ownership.declined", ctx)
            .subject_principal(me)
            .target(r.name.clone())
            .detail(json!({ "from": from }));
        ev.project_key = Some(format!("{}/{}", r.from_principal, r.from_project));
        let head = self.store.chain().append(&mut tx, &ev).await;
        let head = head.map_err(audit_err)?;
        tx.commit().await.map_err(AccessError::internal)?;
        self.store.chain().committed(head);
        Ok(false)
    }

    /// On its own task: it goes on when the page is closed.
    fn copy_later(self: Arc<Self>, id: String) {
        tokio::spawn(async move { self.copy(&id).await });
    }

    /// Copy one, and switch. What goes wrong ends up in its row.
    async fn copy(&self, id: &str) {
        let Ok((r, _, to)) = self.party(id).await else {
            return self.failed(id, "one of the two has no access to this server").await;
        };
        let to = to.principal_id;
        let copying = self.desk.begin(id, to);
        let _one = self.desk.one.lock().await;
        let done = self.copy_and_switch(id, &copying).await;
        self.desk.all().remove(id);
        let here = done.is_ok();
        if let Err(e) = done {
            tracing::warn!("the hand-over {id}: {e}");
            self.failed(id, &reason(&e)).await;
        }
        // Whoever took it themselves is looking at it.
        if r.offered_by != r.to_principal {
            let (title, body) = match here {
                true => ("is yours now", "It’s in your projects."),
                false => (
                    "couldn’t be copied to you",
                    "Nothing was handed over. Whoever offered it sees why, and can offer it again.",
                ),
            };
            self.notice(to, &format!("{} {title}", r.name), body).await;
        }
    }

    async fn failed(&self, id: &str, why: &str) {
        let done = sqlx::query(
            "UPDATE handovers SET state = 'open', to_principal = NULL, offered_at = NULL, \
               offered_by = NULL, to_root = NULL, problem = ? WHERE id = ? AND state = 'copying'",
        )
        .bind(why)
        .bind(id)
        .execute(self.store.pool())
        .await;
        if let Err(e) = done {
            tracing::warn!("the hand-over {id}: not noted: {e}");
        }
    }

    /// The row with its two accounts, as they have to be: one that ended, and
    /// one that is on.
    async fn party(&self, id: &str) -> Result<(Row, Account, Account), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let r = row(&mut conn, id).await?.ok_or_else(not_found)?;
        let account = |id: &str| id.parse::<PrincipalId>().map_err(|_| not_found());
        let (from, to) = (
            account(&r.from_principal)?,
            account(r.to_principal.as_deref().unwrap_or(""))?,
        );
        let from = accounts::by_id(&mut conn, from)
            .await
            .map_err(AccessError::internal)?
            .ok_or_else(not_found)?;
        let to = accounts::by_id(&mut conn, to)
            .await
            .map_err(AccessError::internal)?
            .filter(|a| !a.is_disabled())
            .ok_or_else(|| conflict("the new owner has no access to this server any more"))?;
        if r.state != "copying"
            || !super::people::is_ended(&mut conn, &from)
                .await
                .map_err(AccessError::internal)?
        {
            return Err(conflict("the hand-over was taken back"));
        }
        Ok((r, from, to))
    }

    async fn copy_and_switch(&self, id: &str, copying: &Arc<Copying>) -> Result<(), AccessError> {
        let (r, from, to) = self.party(id).await?;
        let rows = self
            .calls
            .call(
                from.principal_id,
                "handover_export",
                json!({ "projectId": r.from_project }),
            )
            .await?;
        let read: Rows = serde_json::from_value(rows.clone()).map_err(AccessError::internal)?;
        let (packed, root) = {
            let (places, copying, id) = (self.places.clone(), copying.clone(), id.to_string());
            let (from, to) = (from.clone(), to.clone());
            let pack = move || -> std::io::Result<(Packed, PathBuf)> {
                let to_data = places.root.principal_data(to.principal_id);
                let way = Way {
                    to_root: places.new_place(&to, &read.root)?,
                    to_data: to_data.canonicalize()?,
                    from_root: read.root,
                    from_data: read.data,
                };
                let talks = Talks {
                    conversations: read.conversations.into_iter().map(|c| c.run_id).collect(),
                    deleted: read.deleted,
                };
                let rows = rows.to_string();
                let packed = places.pack(
                    &from,
                    &to,
                    &id,
                    &way,
                    &talks,
                    rows.as_bytes(),
                    &copying.progress,
                )?;
                Ok((packed, way.to_root))
            };
            tokio::task::spawn_blocking(pack)
                .await
                .map_err(AccessError::internal)?
                .map_err(|e| conflict(&e.to_string()))?
        };
        // From here on nobody's access starts or ends meanwhile.
        let _turn = self.turn.lock().await;
        let ready = match self.party(id).await {
            Ok(_) if copying.progress.stop.load(Relaxed) => Err(conflict("it was stopped")),
            Ok(_) => sqlx::query("UPDATE handovers SET to_root = ? WHERE id = ?")
                .bind(root.to_string_lossy().into_owned())
                .bind(id)
                .execute(self.store.pool())
                .await
                .map(|_| ())
                .map_err(AccessError::internal),
            Err(e) => Err(e),
        };
        if let Err(e) = ready {
            self.remove_parcel(&to, id).await;
            return Err(e);
        }
        let done = self.place(&r, &from, &to, &root, &packed.key_files).await;
        self.remove_parcel(&to, id).await;
        done
    }

    async fn remove_parcel(&self, to: &Account, id: &str) {
        let (places, to, id) = (self.places.clone(), to.clone(), id.to_string());
        let gone = tokio::task::spawn_blocking(move || places.remove_parcel(&to, &id)).await;
        if let Ok(Err(e)) = gone {
            tracing::warn!("a hand-over's own folder wasn't removed: {e}");
        }
    }

    /// Steps 3 and 4: into its place, and the switch.
    async fn place(
        &self,
        r: &Row,
        from: &Account,
        to: &Account,
        root: &Path,
        key_files: &[String],
    ) -> Result<(), AccessError> {
        let args = json!({
            "id": r.id,
            "root": root,
            "from": r.from_principal,
            "me": to.principal_id.to_string(),
        });
        let made = self
            .calls
            .call(to.principal_id, "handover_import", args.clone())
            .await?;
        let switched = self.switch(r, from, to, &made, key_files).await;
        if switched.is_err() {
            if let Err(e) = self
                .calls
                .call(to.principal_id, "handover_forget", args)
                .await
            {
                tracing::warn!("the hand-over {}: its copy wasn't taken back: {e}", r.id);
            }
        }
        switched
    }

    async fn switch(
        &self,
        r: &Row,
        from: &Account,
        to: &Account,
        made: &Value,
        key_files: &[String],
    ) -> Result<(), AccessError> {
        let project = made["projectId"]
            .as_str()
            .ok_or_else(|| AccessError::internal("the new owner's workspace said no project"))?;
        let me = to.principal_id.to_string();
        let old = format!("{}/{}", r.from_principal, r.from_project);
        let new = format!("{me}/{project}");
        let now = now_ms();
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let by = r.offered_by.clone();
        // Nobody gets in through what an earlier project of that id had.
        for sql in [
            "UPDATE project_members SET removed_at = ?1, removed_by = ?2, \
               removed_reason = 'removed' WHERE project_key = ?3 AND removed_at IS NULL",
            // The new owner needs no share of their own project.
            "UPDATE project_members SET removed_at = ?1, removed_by = ?2, \
               removed_reason = 'removed' WHERE project_key = ?4 AND removed_at IS NULL \
               AND member_principal_id = ?5",
            "DELETE FROM project_role_caps WHERE project_key = ?3",
            "DELETE FROM shared_projects WHERE project_key = ?3",
            "UPDATE project_members SET project_key = ?3 \
               WHERE project_key = ?4 AND removed_at IS NULL",
            "UPDATE project_role_caps SET project_key = ?3 WHERE project_key = ?4",
            "UPDATE shared_projects SET project_key = ?3, owner_principal_id = ?5, \
               project_id = ?6, updated_at = ?1 WHERE project_key = ?4",
        ] {
            sqlx::query(sql)
                .bind(now)
                .bind(by.as_deref().unwrap_or(&me))
                .bind(&new)
                .bind(&old)
                .bind(&me)
                .bind(project)
                .execute(&mut *tx)
                .await
                .map_err(AccessError::internal)?;
        }
        let done = sqlx::query(
            "UPDATE handovers SET state = 'done', to_project = ?, done_at = ?, going_on = ?, \
               read_only = ? WHERE id = ? AND state = 'copying'",
        )
        .bind(project)
        .bind(now)
        .bind(made["goingOn"].as_i64())
        .bind(made["readOnly"].as_i64())
        .bind(&r.id)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        if done.rows_affected() == 0 {
            return Err(conflict("the hand-over was taken back"));
        }
        for file in key_files {
            super::leaving::add_file(&mut tx, &r.from_principal, &format!("{}/{file}", r.name))
                .await
                .map_err(AccessError::internal)?;
        }
        let mut ev = Event::new("ownership.accepted", AuditVia::System)
            .subject_principal(me)
            .target(r.name.clone())
            .detail(json!({ "from": from.username, "to": to.username }));
        ev.project_key = Some(new.clone());
        let head = self.store.chain().append(&mut tx, &ev).await;
        let head = head.map_err(audit_err)?;
        let members: Vec<String> = sqlx::query_scalar(
            "SELECT member_principal_id FROM project_members \
             WHERE project_key = ? AND removed_at IS NULL",
        )
        .bind(&new)
        .fetch_all(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        tx.commit().await.map_err(AccessError::internal)?;
        self.store.chain().committed(head);
        // What they have open reads the original until it connects again.
        for id in members.iter().filter_map(|m| m.parse().ok()) {
            self.calls.close_principal(id);
        }
        self.calls.close_principal(to.principal_id);
        Ok(())
    }

    /// At boot: hand-overs the server was stopped in the middle of. One whose
    /// copy was complete is finished, any other starts over.
    pub async fn finish_handovers(&self) -> Result<(), AccessError> {
        let rows: Vec<Row> = sqlx::query_as(&format!("{ROW} WHERE state IN ('copying', 'done')"))
            .fetch_all(self.store.pool())
            .await
            .map_err(AccessError::internal)?;
        for r in rows {
            let to = match r.to_principal.as_deref().unwrap_or("").parse() {
                Ok(id) => accounts::by_id(&mut *acquire(&self.store).await?, id)
                    .await
                    .map_err(AccessError::internal)?,
                Err(_) => None,
            };
            if r.state == "copying" {
                let _turn = self.turn.lock().await;
                let done = match (&r.to_root, self.party(&r.id).await) {
                    (Some(root), Ok((_, from, to))) => {
                        let keys = self.key_files(&from, &r).await;
                        self.place(&r, &from, &to, Path::new(root), &keys).await
                    }
                    (_, Err(e)) => Err(e),
                    (None, _) => Err(conflict("the server was restarted while it was copied")),
                };
                if let Err(e) = done {
                    tracing::warn!("the hand-over {}: {e}", r.id);
                    self.failed(&r.id, &reason(&e)).await;
                }
            }
            if let Some(to) = to {
                self.remove_parcel(&to, &r.id).await;
            }
        }
        Ok(())
    }

    async fn key_files(&self, from: &Account, r: &Row) -> Vec<String> {
        let Ok(root) = self.root_of(from.principal_id, &r.from_project).await else {
            return Vec::new();
        };
        let (places, from) = (self.places.clone(), from.clone());
        let look = tokio::task::spawn_blocking(move || places.look(&from, &root)).await;
        match look {
            Ok(Ok(look)) => look.key_files,
            _ => Vec::new(),
        }
    }
}
