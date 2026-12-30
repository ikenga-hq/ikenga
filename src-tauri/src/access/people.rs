//! Ending somebody's access to this server, and giving it back: the People
//! page's `access_people_*` commands, served by the T1 broker as root.
//!
//! "End access" is the account's own off switch (`accounts.disabled_at`) plus
//! what a person expects to go with it, in one transaction: the password,
//! every sign-in, every paired device, every invite that waits, what others
//! shared with them. After it, everything that runs as them is stopped, and
//! then their own keys and AI sign-ins are taken off the server and their
//! scheduled agents switched off (`server::operator::leaving`). Projects,
//! conversations and files stay.
//!
//! The three parts after the transaction can each fail. Each is noted only
//! once it was seen to be done ([`Person`] says which weren't), and tried
//! again on the owner's word and at every start ([`People::finish`]).
//!
//! Coming back opens the account with a new password, and nothing that went
//! comes back by itself. While they are away their spending limit counts as
//! zero (`access::spending`).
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
use zeroize::Zeroizing;

use super::audit::{AuditVia, Event};
use super::policy::audit_err;
use super::share::{now_ms, OwnerCalls};
use super::store::AccessStore;
use super::{
    ai_key, devices, handover, kept_files, leaving, pairing, services, spending, AccessCtx,
    AccessError, Code, Via,
};
use crate::executor::PrincipalId;
use crate::server::broker::children::Children;
use crate::server::operator::accounts::{self, Account};
use crate::server::operator::leaving::{Places, Removed};
use crate::server::operator::password;
use crate::server::operator::provision::{ProvisionError, Provisioner, ReapOutcome, UidReaper};

/// How long an ending waits for the names of somebody's projects.
const ASK_FOR: std::time::Duration = std::time::Duration::from_secs(3);

/// What the broker lends these commands.
pub struct People {
    pub store: AccessStore,
    pub provisioner: Provisioner,
    pub children: Arc<Children>,
    pub reaper: Arc<dyn UidReaper>,
    pub places: Places,
    /// Names of the keys that are set for everyone.
    pub everyone_keys: fn() -> Vec<String>,
    pub calls: Arc<dyn OwnerCalls>,
    pub pairing: Arc<pairing::Registry>,
    /// One ending or return at a time: stopping one person's work must never
    /// meet the start of it.
    pub turn: tokio::sync::Mutex<()>,
    pub desk: handover::Desk,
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
    /// The parts of an ending that can fail, only with `ended`: whether
    /// everything of theirs was seen to stop,
    pub work_stopped: bool,
    /// none of their own keys and AI sign-ins is left here,
    pub keys_removed: bool,
    pub removed: Removed,
    /// and no scheduled agent of theirs is on. The number that were.
    pub agents_off: bool,
    pub agents: i64,
    pub devices: i64,
    pub pending_invites: i64,
    /// That work now, and that stopped with an ending.
    pub outside_links: i64,
    pub paused_links: i64,
    pub shared_projects: Vec<SharedProject>,
    /// With `ended`: what is left for the owner to do.
    pub leaving: Option<leaving::Count>,
    /// With `ended`: the owner had their files deleted.
    pub files_deleted: bool,
}

pub(super) fn not_found() -> AccessError {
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

/// The `access_people_*` commands.
pub async fn dispatch(
    people: &Arc<People>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    if let Some(res) = handover::offers(people, ctx, cmd, args).await {
        return res;
    }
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
            let new = args.get("password").and_then(Value::as_str);
            let new = Zeroizing::new(new.unwrap_or_default().to_string());
            joined(tokio::spawn(
                async move { people.restore(&ctx, id, new).await },
            ))
            .await
        }
        "access_people_leaving" => {
            let mut conn = acquire(&people.store).await?;
            people.leaving(&mut conn, ctx, target()?).await
        }
        "access_people_leaving_answer" => {
            let kind = args.get("kind").and_then(Value::as_str);
            let kind = kind
                .and_then(leaving::Kind::parse)
                .ok_or_else(|| AccessError::new(Code::InvalidRequest, "`kind` is required"))?;
            let change = Change::Answer(kind, args.get("answer").and_then(Value::as_str));
            people
                .change_leaving(ctx, target()?, text(args, "name")?, change)
                .await
        }
        "access_people_leaving_add" => {
            people
                .change_leaving(ctx, target()?, text(args, "name")?, Change::Add)
                .await
        }
        "access_people_leaving_remove" => {
            people
                .change_leaving(ctx, target()?, text(args, "name")?, Change::Remove)
                .await
        }
        cmd if cmd.starts_with("access_people_files") => {
            kept_files::dispatch(people, ctx, target()?, cmd, args).await
        }
        cmd if cmd.starts_with("access_people_handover") => {
            handover::dispatch(people, ctx, target()?, cmd, args).await
        }
        other => Err(AccessError::new(
            Code::NotFound,
            format!("no access command `{other}`"),
        )),
    }
}

/// What the owner does to one line of somebody's list.
enum Change<'a> {
    Answer(leaving::Kind, Option<&'a str>),
    Add,
    Remove,
}

pub(super) fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, AccessError> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AccessError::new(Code::InvalidRequest, format!("`{key}` is required")))
}

async fn joined(
    task: tokio::task::JoinHandle<Result<Person, AccessError>>,
) -> Result<Value, AccessError> {
    let person = task.await.map_err(AccessError::internal)??;
    serde_json::to_value(person).map_err(AccessError::internal)
}

pub(super) async fn acquire(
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
    let (outside_links, paused_links): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*) - COUNT(paused_at), COUNT(paused_at) FROM file_links \
         WHERE owner_principal_id = ? AND revoked_at IS NULL \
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
    let row: Option<Row> = sqlx::query_as(
        "SELECT ended_at, COALESCE((SELECT username FROM accounts a \
           WHERE a.principal_id = e.ended_by), e.ended_by) AS by_whom, stopped_at, \
           keys_removed_at, keys_removed, agents_off_at, agents_off \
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
    let r = row.as_ref();
    let leaving = match r {
        Some(_) => {
            let list = leaving::count(conn, &id).await;
            let (total, left) = handover::count(conn, &id)
                .await
                .map_err(AccessError::internal)?;
            let (asked, unanswered) = kept_files::count(conn, &id, now)
                .await
                .map_err(AccessError::internal)?;
            (list.map_err(AccessError::internal)?).map(|c| leaving::Count {
                total: c.total + total + asked,
                left: c.left + left + unanswered,
            })
        }
        None => None,
    };
    let files_deleted = r.is_some() && kept_files::given_up(conn, account.principal_id).await?.0;
    Ok(Person {
        principal_id: id,
        username: account.username.clone(),
        is_admin: account.is_admin,
        is_you: account.principal_id == ctx.principal_id,
        state,
        ended_at: r.map(|r| r.ended_at),
        ended_by: r.map(|r| r.by_whom.clone()),
        work_stopped: r.is_some_and(|r| r.stopped_at.is_some()),
        keys_removed: r.is_some_and(|r| r.keys_removed_at.is_some()),
        removed: r.map(Row::removed).unwrap_or_default(),
        agents_off: r.is_some_and(|r| r.agents_off_at.is_some()),
        agents: r.map_or(0, |r| r.agents_off),
        devices,
        pending_invites,
        outside_links,
        paused_links,
        shared_projects,
        leaving,
        files_deleted,
    })
}

/// An `ended_access` row, as [`person`] reads it.
#[derive(sqlx::FromRow)]
struct Row {
    ended_at: i64,
    by_whom: String,
    stopped_at: Option<i64>,
    keys_removed_at: Option<i64>,
    keys_removed: Option<String>,
    agents_off_at: Option<i64>,
    agents_off: i64,
}

impl Row {
    fn removed(&self) -> Removed {
        removed(self.keys_removed.as_deref())
    }
}

fn removed(text: Option<&str>) -> Removed {
    text.and_then(|t| serde_json::from_str(t).ok())
        .unwrap_or_default()
}

/// How much an ending took away.
struct Gone {
    devices: usize,
    invites: usize,
    shares: usize,
    links: u64,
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

    /// End `id`'s access; for somebody whose access has ended, try again what
    /// wasn't done.
    async fn end(&self, ctx: &AccessCtx, id: PrincipalId) -> Result<Person, AccessError> {
        let mut conn = acquire(&self.store).await?;
        // What there is to hand over, asked while their part of the server
        // may still run. It doesn't hold the ending up: the list asks again.
        let projects = match self.target(&mut conn, ctx, id).await?.is_disabled() {
            true => None,
            false => tokio::time::timeout(ASK_FOR, self.ask_projects(id))
                .await
                .unwrap_or_default(),
        };
        let _turn = self.turn.lock().await;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let account = self.target(&mut tx, ctx, id).await?;
        let account = if !account.is_disabled() {
            // Before anything of theirs goes: the names go with it.
            let seen = self.keys_seen(&account).await;
            leaving::start(&mut tx, id, &seen)
                .await
                .map_err(AccessError::internal)?;
            for res in [
                handover::forget(&mut tx, id).await,
                handover::withdraw_from(&mut tx, id).await,
            ] {
                res.map_err(AccessError::internal)?;
            }
            if let Some(projects) = &projects {
                handover::note(&mut tx, id, projects)
                    .await
                    .map_err(AccessError::internal)?;
            }
            let (account, head) = self.close_account(&mut tx, ctx, &account).await?;
            tx.commit().await.map_err(AccessError::internal)?;
            self.store.chain().committed(head);
            self.store.spending().bump();
            ai_key::let_go(&self.store, &id.to_string());
            services::let_go(&self.store, &id.to_string());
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
        // They are out. Nothing from here on says otherwise: a part that
        // fails stays open in the row, and the answer says which.
        self.calls.close_principal(id);
        self.cancel_pairings(id);
        self.desk.stop_for(id);
        if let Err(e) = self.finish_ending(&mut conn, &account, Some(ctx)).await {
            tracing::warn!("ending the access of {id}: not noted: {e}");
        }
        // Their next request reads the shared projects, and no more.
        match teammates(&mut conn, id).await {
            Ok(members) => members.into_iter().for_each(|m| {
                self.calls.close_principal(m);
            }),
            Err(e) => tracing::warn!("ending the access of {id}: {e}"),
        }
        person(&mut conn, &account, ctx).await
    }

    /// The names of the keys `account` could have seen until now.
    async fn keys_seen(&self, account: &Account) -> leaving::Seen {
        let (places, everyone, account) =
            (self.places.clone(), self.everyone_keys, account.clone());
        let read = move || leaving::Seen {
            everyone: everyone(),
            account: match places.given_names(&account) {
                Ok(names) => Some(names),
                Err(e) => {
                    tracing::warn!("the keys given to {}: {e}", account.principal_id);
                    None
                }
            },
        };
        tokio::task::spawn_blocking(read).await.unwrap_or_default()
    }

    /// Somebody whose access has ended, with what is left to do.
    async fn leaving(
        &self,
        conn: &mut SqliteConnection,
        ctx: &AccessCtx,
        id: PrincipalId,
    ) -> Result<Value, AccessError> {
        let account = self.ended(conn, ctx, id).await?;
        let list = leaving::read(conn, id)
            .await
            .map_err(AccessError::internal)?;
        let person = person(conn, &account, ctx).await?;
        Ok(json!({ "person": person, "list": list }))
    }

    async fn change_leaving(
        &self,
        ctx: &AccessCtx,
        id: PrincipalId,
        name: &str,
        change: Change<'_>,
    ) -> Result<Value, AccessError> {
        let mut conn = acquire(&self.store).await?;
        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        self.ended(&mut tx, ctx, id).await?;
        let ev = match change {
            Change::Answer(kind, answer) => {
                leaving::answer(&mut tx, ctx, id, kind, name, answer).await?
            }
            Change::Add => {
                leaving::add_place(&mut tx, id, name).await?;
                None
            }
            Change::Remove => {
                leaving::remove_place(&mut tx, id, name).await?;
                None
            }
        };
        let mut head = None;
        if let Some(ev) = ev {
            let new = self.store.chain().append(&mut tx, &ev).await;
            head = Some(new.map_err(audit_err)?);
        }
        tx.commit().await.map_err(AccessError::internal)?;
        if let Some(head) = head {
            self.store.chain().committed(head);
        }
        self.leaving(&mut conn, ctx, id).await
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
        accounts::strip_in(tx, account.principal_id)
            .await
            .map_err(AccessError::internal)?;
        let gone = self.close_grants(tx, ctx, &account).await?;
        spending::close_requests_of(&self.store, tx, &id)
            .await
            .map_err(AccessError::internal)?;
        ai_key::forget(tx, &id)
            .await
            .map_err(AccessError::internal)?;
        services::forget(&self.store, tx, &id)
            .await
            .map_err(AccessError::internal)?;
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
        kept_files::start(tx, &id, now)
            .await
            .map_err(AccessError::internal)?;
        let ev = Event::by("person.access_ended", ctx)
            .subject_principal(id)
            .target(account.username.clone())
            .detail(json!({
                "devices": gone.devices,
                "invites": gone.invites,
                "shares": gone.shares,
                "links": gone.links,
            }))
            .continue_when_degraded();
        let head = self
            .store
            .chain()
            .append(tx, &ev)
            .await
            .map_err(audit_err)?;
        // Last: the one step outside the store.
        self.provisioner
            .lock_identity(&account)
            .map_err(host_error)?;
        // As it is now, without the password and the say over the server.
        let account = accounts::by_id(tx, account.principal_id)
            .await
            .map_err(AccessError::internal)?
            .ok_or_else(not_found)?;
        Ok((account, head))
    }

    /// All that lets them in, or lets others in through them: devices, the
    /// invites they made, what was shared with them, and their outside links
    /// (paused, not gone). Also when they come back, for one that slipped in
    /// at the very moment of the ending.
    async fn close_grants(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        ctx: &AccessCtx,
        account: &Account,
    ) -> Result<Gone, AccessError> {
        let id = account.principal_id.to_string();
        let now = now_ms();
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
        let shares: Vec<(i64, String, String)> = sqlx::query_as(
            "SELECT id, project_key, role FROM project_members \
             WHERE member_principal_id = ? AND removed_at IS NULL",
        )
        .bind(&id)
        .fetch_all(&mut **tx)
        .await
        .map_err(AccessError::internal)?;
        for (row, project_key, role) in &shares {
            sqlx::query(
                "UPDATE project_members SET removed_at = ?, removed_by = ?, \
                   removed_reason = 'removed' WHERE id = ?",
            )
            .bind(now)
            .bind(ctx.principal_id.to_string())
            .bind(row)
            .execute(&mut **tx)
            .await
            .map_err(AccessError::internal)?;
            let mut ev = Event::by("member.removed", ctx)
                .subject_principal(&id)
                .target(account.username.clone())
                .detail(json!({ "role": role }))
                .continue_when_degraded();
            ev.project_key = Some(project_key.clone());
            chain.append(tx, &ev).await.map_err(audit_err)?;
        }
        let links = sqlx::query(
            "UPDATE file_links SET paused_at = ? WHERE owner_principal_id = ? \
             AND revoked_at IS NULL AND paused_at IS NULL",
        )
        .bind(now)
        .bind(&id)
        .execute(&mut **tx)
        .await
        .map_err(AccessError::internal)?
        .rows_affected();
        Ok(Gone {
            devices: devices.len(),
            invites: invites.len(),
            shares: shares.len(),
            links,
        })
    }

    /// A phone or laptop halfway through pairing with them stops there.
    fn cancel_pairings(&self, id: PrincipalId) {
        self.pairing.cancel_all(&id.to_string());
    }

    /// The parts of an ending outside the store: stop everything that runs as
    /// them, and only once that is seen, take their keys and sign-ins away and
    /// switch their agents off. What was done is noted, and nothing else.
    async fn finish_ending(
        &self,
        conn: &mut SqliteConnection,
        account: &Account,
        by: Option<&AccessCtx>,
    ) -> Result<(), AccessError> {
        let id = account.principal_id;
        let (reaper, places, theirs) = (self.reaper.clone(), self.places.clone(), account.clone());
        // No new child of theirs starts before the last of it is done.
        let done = self
            .children
            .stop_then(id, async move {
                tokio::task::spawn_blocking(move || match reaper.kill_all(&theirs.principal()) {
                    Ok(ReapOutcome::Killed) => Ok(places.clear(&theirs)),
                    Ok(other) => Err(format!("{other:?}")),
                    Err(e) => Err(format!("{e:#}")),
                })
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
            })
            .await;
        let cleared = match done {
            Ok(cleared) => cleared,
            Err(why) => {
                tracing::warn!(
                    "ending the access of {id}: its processes were not seen to stop: {why}"
                );
                return Ok(());
            }
        };
        for left in &cleared.keys_left {
            tracing::warn!("ending the access of {id}: not removed: {left}");
        }
        if let Err(e) = &cleared.agents {
            tracing::warn!("ending the access of {id}: scheduled agents not switched off: {e}");
        }
        let now = now_ms();
        let keys_at = cleared.keys_left.is_empty().then_some(now);
        let agents = cleared.agents.as_ref().copied().unwrap_or(0) as i64;
        let agents_at = cleared.agents.is_ok().then_some(now);

        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let before: Option<Option<String>> =
            sqlx::query_scalar("SELECT keys_removed FROM ended_access WHERE principal_id = ?")
                .bind(id.to_string())
                .fetch_optional(&mut *tx)
                .await
                .map_err(AccessError::internal)?;
        let all = removed(before.flatten().as_deref()).and(cleared.removed.clone());
        sqlx::query(
            "UPDATE ended_access SET stopped_at = ?, keys_removed_at = ?, keys_removed = ?, \
               agents_off_at = ?, agents_off = agents_off + ? WHERE principal_id = ?",
        )
        .bind(now)
        .bind(keys_at)
        .bind(serde_json::to_string(&all).map_err(AccessError::internal)?)
        .bind(agents_at)
        .bind(agents)
        .bind(id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let mut events = Vec::new();
        if !cleared.removed.is_empty() {
            let what = serde_json::to_value(&cleared.removed).map_err(AccessError::internal)?;
            events.push(("person.keys_removed", what));
        }
        if agents > 0 {
            events.push(("person.agents_off", json!({ "agents": agents })));
        }
        let mut head = None;
        for (kind, detail) in events {
            let ev = match by {
                Some(ctx) => Event::by(kind, ctx),
                None => Event::new(kind, AuditVia::System),
            }
            .subject_principal(id.to_string())
            .target(account.username.clone())
            .detail(detail);
            let new = self.store.chain().append(&mut tx, &ev).await;
            head = Some(new.map_err(audit_err)?);
        }
        tx.commit().await.map_err(AccessError::internal)?;
        if let Some(head) = head {
            self.store.chain().committed(head);
        }
        Ok(())
    }

    /// The account `id`, if its access was ended from here.
    pub(super) async fn ended(
        &self,
        conn: &mut SqliteConnection,
        ctx: &AccessCtx,
        id: PrincipalId,
    ) -> Result<Account, AccessError> {
        let account = self.target(conn, ctx, id).await?;
        if !account.is_disabled() {
            return Err(AccessError::new(
                Code::Conflict,
                "this person already has access",
            ));
        }
        if !is_ended(conn, &account)
            .await
            .map_err(AccessError::internal)?
        {
            return Err(AccessError::new(
                Code::Conflict,
                "this account was turned off on the server itself, and is turned on there",
            ));
        }
        Ok(account)
    }

    /// Open the account again, with a new password. What went with the ending
    /// stays gone: they pair their devices, are invited, sign in to AI
    /// engines and turn their scheduled agents on again themselves.
    async fn restore(
        &self,
        ctx: &AccessCtx,
        id: PrincipalId,
        new: Zeroizing<String>,
    ) -> Result<Person, AccessError> {
        password::validate_new_password(&new)
            .map_err(|e| AccessError::new(Code::InvalidRequest, format!("the new {e}")))?;
        let _turn = self.turn.lock().await;
        let mut conn = acquire(&self.store).await?;
        let account = self.ended(&mut conn, ctx, id).await?;
        // What is left of the ending comes first: an agent that is still on
        // would start by itself, and a process would find its account open.
        let open = |p: &Person| !(p.work_stopped && p.keys_removed && p.agents_off);
        let mut now = person(&mut conn, &account, ctx).await?;
        if open(&now) {
            self.finish_ending(&mut conn, &account, Some(ctx)).await?;
            now = person(&mut conn, &account, ctx).await?;
        }
        // A key that couldn't be removed is their own, and stays theirs.
        let missing = if !now.work_stopped {
            Some("not everything of theirs has stopped running yet")
        } else if !now.agents_off {
            Some("their scheduled agents couldn't be switched off, and would start again")
        } else {
            None
        };
        if let Some(why) = missing {
            return Err(AccessError::new(Code::InvalidRequest, why));
        }
        let phc = password::hash(new).await.map_err(AccessError::internal)?;

        let mut tx = conn
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(AccessError::internal)?;
        let account = self.ended(&mut tx, ctx, id).await?;
        if handover::is_copying(&mut tx, id)
            .await
            .map_err(AccessError::internal)?
        {
            return Err(AccessError::new(
                Code::InvalidRequest,
                "one of their projects is being copied to its new owner. Wait for it, or stop it",
            ));
        }
        if kept_files::given_up(&mut tx, id).await? == (true, false) {
            return Err(AccessError::new(
                Code::InvalidRequest,
                "their files are still being deleted. Wait for it to finish",
            ));
        }
        for res in [
            kept_files::forget(&mut tx, id).await,
            handover::forget(&mut tx, id).await,
        ] {
            res.map_err(AccessError::internal)?;
        }
        self.close_grants(&mut tx, ctx, &account).await?;
        sqlx::query("DELETE FROM ended_access WHERE principal_id = ?")
            .bind(id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?;
        leaving::forget(&mut tx, id)
            .await
            .map_err(AccessError::internal)?;
        accounts::give_password_in(&mut tx, id, &phc)
            .await
            .map_err(AccessError::internal)?;
        let (account, undo) = self
            .provisioner
            .enable_in(&mut tx, &account.username)
            .await
            .map_err(host_error)?;
        let ev = Event::by("person.access_restored", ctx)
            .subject_principal(id.to_string())
            .target(account.username.clone())
            .detail(json!({ "new_password": true }));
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
        self.store.spending().bump();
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
        let waiting: Vec<String> = sqlx::query_scalar(
            "SELECT principal_id FROM ended_access WHERE stopped_at IS NULL \
               OR keys_removed_at IS NULL OR agents_off_at IS NULL",
        )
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
                self.finish_ending(&mut conn, &account, None).await?;
            }
        }
        Ok(())
    }
}
