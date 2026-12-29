//! Ending somebody's access to this server, and giving it back: the People
//! page's `access_people_*` commands, served by the T1 broker as root.
//!
//! "End access" is the account's own off switch (`accounts.disabled_at`) plus
//! what a person expects to go with it, in one transaction: every sign-in,
//! every paired device, every invite that waits. After it, everything that
//! runs as them is stopped. Nothing of theirs is deleted.
//!
//! What it adds over `accounts disable` is an `ended_access` row. While it
//! belongs to the account's present "off" ([`is_ended`]), the people they had
//! shared a project with go on reading it (`share::select_membership`), and
//! only that: [`super::owner_off_allows`] is the whole list. The project is
//! read by a child of the ended account started read only
//! (`server::broker::children`).
//!
//! Who may: an admin of the server, signed in as themselves, never for
//! themselves. There is no way here for an agent, a package or a paired phone
//! below full access.

use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};

use super::audit::{AuditVia, Event};
use super::policy::audit_err;
use super::share::{now_ms, OwnerCalls};
use super::store::AccessStore;
use super::{devices, pairing, AccessCtx, AccessError, Code, Via};
use crate::executor::PrincipalId;
use crate::server::broker::children::Children;
use crate::server::operator::accounts::{self, Account};
use crate::server::operator::provision::{ProvisionError, Provisioner, ReapOutcome, UidReaper};

/// What the broker lends these commands.
pub struct People {
    pub store: AccessStore,
    pub provisioner: Provisioner,
    pub children: Arc<Children>,
    pub reaper: Arc<dyn UidReaper>,
    pub calls: Arc<dyn OwnerCalls>,
    pub pairing: Arc<pairing::Registry>,
    /// One ending or return at a time: stopping one person's work must never
    /// meet the start of it.
    pub turn: tokio::sync::Mutex<()>,
}

/// A project somebody shares, and who reads it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedProject {
    pub project_id: String,
    pub name: String,
    pub people: Vec<String>,
}

/// `on`; `ended` from here; `off` some other way (`accounts disable`), which
/// only whoever runs the server can undo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PersonState {
    On,
    Ended,
    Off,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub principal_id: String,
    pub username: String,
    pub is_admin: bool,
    pub is_you: bool,
    pub state: PersonState,
    pub ended_at: Option<i64>,
    pub ended_by: Option<String>,
    /// Only with `ended`: whether everything of theirs was seen to stop.
    pub work_stopped: bool,
    pub devices: i64,
    pub pending_invites: i64,
    pub outside_links: i64,
    pub shared_projects: Vec<SharedProject>,
}

fn not_found() -> AccessError {
    AccessError::new(Code::NotFound, "no such person on this server")
}

fn host_error(e: ProvisionError) -> AccessError {
    match e {
        ProvisionError::Drift(why) => AccessError::new(Code::Conflict, why),
        e => AccessError::internal(e),
    }
}

/// Whether `account` is off because an admin ended its access here.
pub async fn is_ended(conn: &mut SqliteConnection, account: &Account) -> Result<bool, sqlx::Error> {
    let Some(disabled_at) = account.disabled_at else {
        return Ok(false);
    };
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM ended_access WHERE principal_id = ? AND disabled_at = ?",
    )
    .bind(account.principal_id.to_string())
    .bind(disabled_at)
    .fetch_one(&mut *conn)
    .await?;
    Ok(n > 0)
}

/// An admin's own sign-in or own device with full access. Never through a
/// share, and never a call that only passed through a person's own part of
/// the server (where their agents and packages are).
fn authorize(ctx: &AccessCtx) -> Result<(), AccessError> {
    if ctx.share.is_some() || ctx.share_headers || matches!(ctx.via, Via::ChildToken | Via::Relayed)
    {
        return Err(AccessError::new(
            Code::Forbidden,
            "this is only for your own account",
        ));
    }
    if !ctx.is_admin {
        return Err(AccessError::new(
            Code::Forbidden,
            "only the owner of this server can do this",
        ));
    }
    if !ctx.admin_strength {
        return Err(AccessError::forbidden_admin());
    }
    Ok(())
}

/// `access_people_list`, `access_people_end`, `access_people_restore`.
pub async fn dispatch(
    people: &Arc<People>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    authorize(ctx)?;
    let target = || {
        args.get("principalId")
            .and_then(Value::as_str)
            .ok_or_else(|| AccessError::new(Code::InvalidRequest, "`principalId` is required"))?
            .parse::<PrincipalId>()
            .map_err(|_| not_found())
    };
    match cmd {
        "access_people_list" => {
            let mut conn = acquire(&people.store).await?;
            let mut out = Vec::new();
            for a in accounts::list(&mut conn)
                .await
                .map_err(AccessError::internal)?
            {
                out.push(person(&mut conn, &a, ctx).await?);
            }
            Ok(json!({ "people": out }))
        }
        // On their own tasks: a page that is closed meanwhile must not leave
        // half of it undone.
        "access_people_end" => {
            let (people, ctx, id) = (people.clone(), ctx.clone(), target()?);
            joined(tokio::spawn(async move { people.end(&ctx, id).await })).await
        }
        "access_people_restore" => {
            let (people, ctx, id) = (people.clone(), ctx.clone(), target()?);
            joined(tokio::spawn(async move { people.restore(&ctx, id).await })).await
        }
        other => Err(AccessError::new(
            Code::NotFound,
            format!("no access command `{other}`"),
        )),
    }
}

async fn joined(
    task: tokio::task::JoinHandle<Result<Person, AccessError>>,
) -> Result<Value, AccessError> {
    let person = task.await.map_err(AccessError::internal)??;
    serde_json::to_value(person).map_err(AccessError::internal)
}

async fn acquire(
    store: &AccessStore,
) -> Result<sqlx::pool::PoolConnection<sqlx::Sqlite>, AccessError> {
    store.pool().acquire().await.map_err(AccessError::internal)
}

/// Everybody a project of `owner` is shared with.
async fn teammates(
    conn: &mut SqliteConnection,
    owner: PrincipalId,
) -> Result<Vec<PrincipalId>, AccessError> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT member_principal_id FROM project_members \
         WHERE substr(project_key, 1, 37) = ? AND removed_at IS NULL",
    )
    .bind(format!("{owner}/"))
    .fetch_all(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    Ok(ids.iter().filter_map(|id| id.parse().ok()).collect())
}

async fn person(
    conn: &mut SqliteConnection,
    account: &Account,
    ctx: &AccessCtx,
) -> Result<Person, AccessError> {
    let id = account.principal_id.to_string();
    let prefix = format!("{id}/");
    let now = now_ms();
    let count = |sql: &'static str| sqlx::query_scalar::<_, i64>(sql);
    let devices = count(
        "SELECT COUNT(*) FROM devices \
         WHERE principal_id = ? AND kind = 'paired' AND revoked_at IS NULL",
    )
    .bind(&id)
    .fetch_one(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    let pending_invites = count(
        "SELECT COUNT(*) FROM invites WHERE (issued_by = ? OR substr(project_key, 1, 37) = ?) \
         AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    )
    .bind(&id)
    .bind(&prefix)
    .bind(now)
    .fetch_one(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    let outside_links = count(
        "SELECT COUNT(*) FROM file_links WHERE owner_principal_id = ? AND revoked_at IS NULL \
         AND (expires_at IS NULL OR expires_at > ?)",
    )
    .bind(&id)
    .bind(now)
    .fetch_one(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    let rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT m.project_key, \
           (SELECT display_name FROM shared_projects s WHERE s.project_key = m.project_key), \
           (SELECT username FROM accounts a WHERE a.principal_id = m.member_principal_id) \
         FROM project_members m \
         WHERE substr(m.project_key, 1, 37) = ? AND m.removed_at IS NULL \
           AND (m.expires_at IS NULL OR m.expires_at > ?) \
         ORDER BY m.project_key, m.added_at",
    )
    .bind(&prefix)
    .bind(now)
    .fetch_all(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    let mut shared_projects: Vec<SharedProject> = Vec::new();
    for (key, name, member) in rows {
        let project_id = key[prefix.len()..].to_string();
        if shared_projects.last().map(|p| &p.project_id) != Some(&project_id) {
            shared_projects.push(SharedProject {
                name: name.unwrap_or_else(|| project_id.clone()),
                project_id,
                people: Vec::new(),
            });
        }
        if let (Some(p), Some(member)) = (shared_projects.last_mut(), member) {
            p.people.push(member);
        }
    }
    let row: Option<(i64, String, Option<i64>)> = sqlx::query_as(
        "SELECT ended_at, COALESCE((SELECT username FROM accounts a \
           WHERE a.principal_id = e.ended_by), e.ended_by), stopped_at \
         FROM ended_access e WHERE principal_id = ? AND disabled_at = ?",
    )
    .bind(&id)
    .bind(account.disabled_at)
    .fetch_optional(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    let state = match (&row, account.is_disabled()) {
        (_, false) => PersonState::On,
        (Some(_), true) => PersonState::Ended,
        (None, true) => PersonState::Off,
    };
    let row = row.filter(|_| state == PersonState::Ended);
    Ok(Person {
        principal_id: id,
        username: account.username.clone(),
        is_admin: account.is_admin,
        is_you: account.principal_id == ctx.principal_id,
        state,
        ended_at: row.as_ref().map(|r| r.0),
        ended_by: row.as_ref().map(|r| r.1.clone()),
        work_stopped: row.as_ref().is_some_and(|r| r.2.is_some()),
        devices,
        pending_invites,
        outside_links,
        shared_projects,
    })
}

impl People {
    /// The account `id`, inside the transaction that changes it, with the
    /// caller checked again there: two admins can press at the same moment,
    /// and one of them has to be left.
    async fn target(
        &self,
        conn: &mut SqliteConnection,
        ctx: &AccessCtx,
        id: PrincipalId,
    ) -> Result<Account, AccessError> {
        if id == ctx.principal_id {
            return Err(AccessError::new(
                Code::InvalidRequest,
                "you can't end your own access: another owner has to do it",
            ));
        }
        let caller = accounts::by_id(conn, ctx.principal_id)
            .await
            .map_err(AccessError::internal)?;
        if !caller.is_some_and(|a| a.is_admin && !a.is_disabled()) {
            return Err(AccessError::new(
                Code::Forbidden,
                "only the owner of this server can do this",
            ));
        }
        accounts::by_id(conn, id)
            .await
            .map_err(AccessError::internal)?
            .ok_or_else(not_found)
    }

    /// End `id`'s access; for somebody whose access has ended, try again to
    /// stop what was still running.
    async fn end(&self, ctx: &AccessCtx, id: PrincipalId) -> Result<Person, AccessError> {
        let _turn = self.turn.lock().await;
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let account = self.target(&mut tx, ctx, id).await?;
        let account = if !account.is_disabled() {
            let (account, head) = self.close_account(&mut tx, ctx, &account).await?;
            tx.commit().await.map_err(AccessError::internal)?;
            self.store.chain().committed(head);
            account
        } else if is_ended(&mut tx, &account)
            .await
            .map_err(AccessError::internal)?
        {
            tx.rollback().await.map_err(AccessError::internal)?;
            account
        } else {
            return Err(AccessError::new(
                Code::Conflict,
                "this account was turned off on the server itself",
            ));
        };
        self.calls.close_principal(id);
        self.cancel_pairings(id);
        self.stop_work(&mut conn, &account).await?;
        // Their next request reads the shared projects, and no more.
        for member in teammates(&mut conn, id).await? {
            self.calls.close_principal(member);
        }
        person(&mut conn, &account, ctx).await
    }

    /// Everything that is a record: all of it, or none.
    async fn close_account(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        ctx: &AccessCtx,
        account: &Account,
    ) -> Result<(Account, super::audit::chain::Head), AccessError> {
        let id = account.principal_id.to_string();
        let now = now_ms();
        let account = self
            .provisioner
            .disable_rows_in(tx, &account.username)
            .await
            .map_err(host_error)?;
        let chain = self.store.chain();
        let devices =
            devices::revoke_all_for_sessions_revoked(tx, chain, &id, AuditVia::of(&ctx.via))
                .await
                .map_err(AccessError::internal)?;
        let invites: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT invite_id, project_key, invitee_label FROM invites \
             WHERE (issued_by = ? OR substr(project_key, 1, 37) = ?) \
               AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        )
        .bind(&id)
        .bind(format!("{id}/"))
        .bind(now)
        .fetch_all(&mut **tx)
        .await
        .map_err(AccessError::internal)?;
        for (invite_id, project_key, label) in &invites {
            sqlx::query(
                "UPDATE invites SET revoked_at = ?, revoked_by = ?, revoked_reason = 'revoked' \
                 WHERE invite_id = ?",
            )
            .bind(now)
            .bind(ctx.principal_id.to_string())
            .bind(invite_id)
            .execute(&mut **tx)
            .await
            .map_err(AccessError::internal)?;
            let mut ev = Event::by("invite.revoked", ctx)
                .target(label.clone().unwrap_or_else(|| "link".into()))
                .detail(json!({ "invite_id": invite_id, "reason": "revoked" }))
                .continue_when_degraded();
            ev.project_key = Some(project_key.clone());
            chain.append(tx, &ev).await.map_err(audit_err)?;
        }
        sqlx::query(
            "INSERT OR REPLACE INTO ended_access (principal_id, disabled_at, ended_at, ended_by) \
             VALUES (?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(account.disabled_at)
        .bind(now)
        .bind(ctx.principal_id.to_string())
        .execute(&mut **tx)
        .await
        .map_err(AccessError::internal)?;
        let ev = Event::by("person.access_ended", ctx)
            .subject_principal(id)
            .target(account.username.clone())
            .detail(json!({ "devices": devices.len(), "invites": invites.len() }))
            .continue_when_degraded();
        let head = chain.append(tx, &ev).await.map_err(audit_err)?;
        // Last: the one step outside the store.
        self.provisioner
            .lock_identity(&account)
            .map_err(host_error)?;
        Ok((account, head))
    }

    /// A phone or laptop halfway through pairing with them stops there.
    fn cancel_pairings(&self, id: PrincipalId) {
        self.pairing.cancel_all(&id.to_string());
    }

    /// Stop everything that runs as them, and note it only once that is seen.
    async fn stop_work(
        &self,
        conn: &mut SqliteConnection,
        account: &Account,
    ) -> Result<(), AccessError> {
        let (reaper, principal) = (self.reaper.clone(), account.principal());
        let outcome = self
            .children
            .stop_then(account.principal_id, async move {
                tokio::task::spawn_blocking(move || {
                    reaper
                        .kill_all(&principal)
                        .unwrap_or_else(|e| ReapOutcome::Failed(format!("{e:#}")))
                })
                .await
                .unwrap_or_else(|e| ReapOutcome::Failed(e.to_string()))
            })
            .await;
        if outcome != ReapOutcome::Killed {
            tracing::warn!(
                "ending the access of {}: its processes were not seen to stop: {outcome:?}",
                account.principal_id
            );
            return Ok(());
        }
        sqlx::query("UPDATE ended_access SET stopped_at = ? WHERE principal_id = ?")
            .bind(now_ms())
            .bind(account.principal_id.to_string())
            .execute(&mut *conn)
            .await
            .map_err(AccessError::internal)?;
        Ok(())
    }

    /// Open the account again. What went with the ending stays gone: devices
    /// are paired again, invites are sent again.
    async fn restore(&self, ctx: &AccessCtx, id: PrincipalId) -> Result<Person, AccessError> {
        let _turn = self.turn.lock().await;
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let account = self.target(&mut tx, ctx, id).await?;
        if !account.is_disabled() {
            return Err(AccessError::new(
                Code::Conflict,
                "this person already has access",
            ));
        }
        if !is_ended(&mut tx, &account)
            .await
            .map_err(AccessError::internal)?
        {
            return Err(AccessError::new(
                Code::Conflict,
                "this account was turned off on the server itself, and is turned on there",
            ));
        }
        sqlx::query("DELETE FROM ended_access WHERE principal_id = ?")
            .bind(id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?;
        // One let in at the very moment of the ending.
        devices::revoke_all_for_sessions_revoked(
            &mut tx,
            self.store.chain(),
            &id.to_string(),
            AuditVia::of(&ctx.via),
        )
        .await
        .map_err(AccessError::internal)?;
        let (account, undo) = self
            .provisioner
            .enable_in(&mut tx, &account.username)
            .await
            .map_err(host_error)?;
        let ev = Event::by("person.access_restored", ctx)
            .subject_principal(id.to_string())
            .target(account.username.clone());
        let head = match self.store.chain().append(&mut tx, &ev).await {
            Ok(head) => head,
            Err(e) => {
                self.provisioner.undo_enable(&account, undo);
                return Err(audit_err(e));
            }
        };
        if let Err(e) = tx.commit().await {
            self.provisioner.undo_enable(&account, undo);
            return Err(AccessError::internal(e));
        }
        self.store.chain().committed(head);
        // The read-only child makes way for their own.
        self.children.stop(id).await;
        for member in teammates(&mut conn, id).await? {
            self.calls.close_principal(member);
        }
        person(&mut conn, &account, ctx).await
    }

    /// At boot: an ending the server was stopped in the middle of.
    pub async fn finish(&self) -> Result<(), AccessError> {
        let mut conn = acquire(&self.store).await?;
        let waiting: Vec<String> =
            sqlx::query_scalar("SELECT principal_id FROM ended_access WHERE stopped_at IS NULL")
                .fetch_all(&mut *conn)
                .await
                .map_err(AccessError::internal)?;
        for id in waiting.iter().filter_map(|id| id.parse().ok()) {
            let _turn = self.turn.lock().await;
            let Some(account) = accounts::by_id(&mut conn, id)
                .await
                .map_err(AccessError::internal)?
            else {
                continue;
            };
            if is_ended(&mut conn, &account)
                .await
                .map_err(AccessError::internal)?
            {
                self.stop_work(&mut conn, &account).await?;
            }
        }
        Ok(())
    }
}
