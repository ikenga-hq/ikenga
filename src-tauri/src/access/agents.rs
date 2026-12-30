//! The agents a server with accounts knows of, and stopping one.
//!
//! An agent is a seat of a person's. The server learns of one when it runs,
//! asks for something or is given something. Its id is `<person>/<seat>`, as
//! for spending (`super::spending`).
//!
//! **Stopping** takes everything away at once: GitHub (`super::services`), the
//! shared AI keys (`super::ai_key`), and leave to start a run at all, also with
//! its person's own sign-in. What was given isn't forgotten. It counts again
//! when the agent is allowed again. A run that is under way with its person's
//! own sign-in isn't cut off; it just isn't followed by another.
//!
//! The owner may stop any agent. Others may stop their own, and allow them
//! again unless it was the owner who stopped them.

use serde_json::{json, Value};
use sqlx::SqliteConnection;

use super::audit::Event;
use super::rpc::Env;
use super::spending::{now_ms, own_account, owners, text_ok, username, Sql};
use super::store::{AccessStore, StoreTier};
use super::{AccessCtx, AccessError, Code};
use crate::server::shared::spending::Agent;

fn invalid(message: &str) -> AccessError {
    AccessError::new(Code::InvalidRequest, message)
}

/// What the desktop app says instead.
pub const ONLY_ON_A_SERVER: &str =
    "requires_t1: An agent can only be stopped on a server where everybody has their own account.";

/// Where the server knows of no agents: there is one person, and theirs are
/// in the app itself.
pub fn not_here() -> Value {
    json!({ "available": false, "agents": [] })
}

pub(super) async fn is_stopped(conn: &mut SqliteConnection, id: &str) -> Sql<bool> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stopped_agents WHERE agent_id = ?")
        .bind(id)
        .fetch_one(conn)
        .await?;
    Ok(n > 0)
}

/// What a run of a stopped agent is told. `None`: it isn't stopped.
pub(super) async fn why_stopped(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
    agent: Option<&Agent>,
) -> Sql<Option<String>> {
    // Only where there are accounts can one be stopped.
    let Some(agent) = agent.filter(|_| store.meta().tier == StoreTier::T1) else {
        return Ok(None);
    };
    let by_owner: Option<bool> =
        sqlx::query_scalar("SELECT by_owner FROM stopped_agents WHERE agent_id = ?")
            .bind(format!("{who}/{}", agent.id))
            .fetch_optional(conn)
            .await?;
    let name = super::services::shown(&agent.name).unwrap_or_else(|| "This agent".into());
    Ok(by_owner.map(|by_owner| {
        let who = if by_owner { "The owner" } else { "Its person" };
        format!("All of {name}'s access is stopped, so it can't start. {who} can allow it again.")
    }))
}

/// Every agent the server knows of, by id.
pub(super) async fn known(conn: &mut SqliteConnection) -> Sql<Vec<String>> {
    sqlx::query_scalar(
        "SELECT agent_id FROM spending_runs WHERE agent_id <> '' \
         UNION SELECT subject_id FROM service_grants WHERE scope = 'agent' \
         UNION SELECT principal_id || '/' || agent_id FROM service_asks WHERE agent_id IS NOT NULL \
         UNION SELECT subject_id FROM ai_key_users WHERE scope = 'agent' \
         UNION SELECT subject_id FROM spending_limits WHERE scope = 'agent' AND subject_id <> '' \
         UNION SELECT agent_id FROM stopped_agents ORDER BY 1",
    )
    .fetch_all(conn)
    .await
}

// ─── the commands ───────────────────────────────────────────────────────────

pub async fn dispatch(
    env: &Env<'_>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    own_account(ctx)
        .map_err(|_| AccessError::new(Code::Forbidden, "agents are only for your own account"))?;
    let Some(store) = env.store.filter(|_| env.tier == StoreTier::T1) else {
        return match cmd {
            "access_agents" => Ok(not_here()),
            _ => Err(AccessError::new(
                Code::RequiresT1,
                "An agent can only be stopped on a server where everybody has their own account.",
            )),
        };
    };
    match cmd {
        "access_agents" => {}
        "access_agent_stop" => change(env, store, ctx, args, true).await?,
        "access_agent_allow" => change(env, store, ctx, args, false).await?,
        other => {
            return Err(AccessError::new(
                Code::NotFound,
                format!("no access command `{other}`"),
            ))
        }
    }
    look(store, ctx, env.principal.is_admin && ctx.admin_strength)
        .await
        .map_err(AccessError::internal)
}

async fn change(
    env: &Env<'_>,
    store: &AccessStore,
    ctx: &AccessCtx,
    args: &Value,
    stop: bool,
) -> Result<(), AccessError> {
    if !ctx.admin_strength {
        return Err(AccessError::forbidden_admin());
    }
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let id = args["id"].as_str().filter(|id| text_ok(id, 256));
    let id = id.ok_or_else(|| invalid("`id` is required"))?;
    let (who, seat) = id
        .split_once('/')
        .filter(|(who, seat)| !who.is_empty() && !seat.is_empty())
        .ok_or_else(|| invalid("an agent's id is its person's and its own"))?;
    let me = ctx.principal_id.to_string();
    let owner = env.principal.is_admin;
    // The same answer as for one that isn't there: whose it is isn't for them.
    let not_there = || AccessError::new(Code::NotFound, "There is no agent with that id.");
    if !owner && who != me {
        return Err(not_there());
    }
    let mut conn = super::services::acquire(store).await?;
    let mut tx = super::services::begin(&mut conn).await?;
    if !known(&mut tx).await.map_err(bad)?.iter().any(|k| k == id) {
        return Err(not_there());
    }
    let name = name_of(store, &mut tx, id).await.map_err(bad)?;
    let was: Option<bool> =
        sqlx::query_scalar("SELECT by_owner FROM stopped_agents WHERE agent_id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(bad)?;
    if stop {
        // Stopped by its person, the owner can still make it theirs to undo.
        if was == Some(true) || (was == Some(false) && !owner) {
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO stopped_agents (agent_id, name, stopped_at, stopped_by, by_owner) \
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_id) DO UPDATE SET \
               stopped_at = excluded.stopped_at, stopped_by = excluded.stopped_by, \
               by_owner = excluded.by_owner",
        )
        .bind(id)
        .bind(&name)
        .bind(now_ms())
        .bind(&me)
        .bind(owner)
        .execute(&mut *tx)
        .await
        .map_err(bad)?;
    } else {
        match was {
            None => return Ok(()),
            Some(true) if !owner => {
                return Err(AccessError::new(
                    Code::Forbidden,
                    "The owner stopped this agent, so only the owner can allow it again.",
                ))
            }
            Some(_) => {}
        }
        sqlx::query("DELETE FROM stopped_agents WHERE agent_id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(bad)?;
    }
    let kind = if stop {
        "agent.stopped"
    } else {
        "agent.allowed"
    };
    let ev = Event::by(kind, ctx)
        .subject_principal(who)
        .target(if name.is_empty() { id } else { &name })
        .detail(json!({ "scope": "agent" }));
    super::services::commit(store, tx, &[&ev]).await?;
    drop(conn);
    if stop {
        super::ai_key::stop_agent(store, who, seat);
        super::services::stop_agent(store, who, seat);
    }
    // Whatever shows one of these looks again.
    store.ai_key().bump();
    store.services().bump();
    store.spending().bump();
    Ok(())
}

async fn name_of(store: &AccessStore, conn: &mut SqliteConnection, id: &str) -> Sql<String> {
    let name = super::services::agent_called(store, conn, id).await?;
    if !name.is_empty() {
        return Ok(name);
    }
    let kept: Option<String> =
        sqlx::query_scalar("SELECT name FROM stopped_agents WHERE agent_id = ?")
            .bind(id)
            .fetch_optional(conn)
            .await?;
    Ok(kept.unwrap_or_default())
}

/// Those of other people are for the owner.
async fn look(store: &AccessStore, ctx: &AccessCtx, all: bool) -> Sql<Value> {
    let me = ctx.principal_id.to_string();
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    let people: Vec<(String, String)> = sqlx::query_as(
        "SELECT principal_id, username FROM accounts \
         WHERE disabled_at IS NULL AND (?1 OR principal_id = ?2)",
    )
    .bind(all)
    .bind(&me)
    .fetch_all(&mut *conn)
    .await?;
    let owner = owners(store, conn).await?.contains(&me);
    let mut agents = Vec::new();
    for id in known(conn).await? {
        let who = id.split('/').next().unwrap_or_default();
        let Some((_, person)) = people.iter().find(|(p, _)| p == who) else {
            continue;
        };
        let name = name_of(store, conn, &id).await?;
        let stopped: Option<(i64, String, bool)> = sqlx::query_as(
            "SELECT stopped_at, stopped_by, by_owner FROM stopped_agents WHERE agent_id = ?",
        )
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await?;
        let stopped = match stopped {
            None => Value::Null,
            Some((at, by, by_owner)) => json!({
                "at": at,
                "by": username(store, conn, &by).await?,
                "by_me": by == me,
                // Whether whoever looks may allow it again.
                "can_allow": owner || !by_owner,
            }),
        };
        agents.push(json!({
            "id": id,
            "name": name,
            "person_id": who,
            "person": person,
            "mine": who == me,
            "stopped": stopped,
        }));
    }
    agents.sort_by_key(|a| {
        (
            a["name"].to_string().to_lowercase(),
            a["person"].to_string(),
        )
    });
    Ok(json!({ "available": true, "agents": agents }))
}
