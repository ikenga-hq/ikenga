//! `access_overview` on a server with accounts: which keys an administrator
//! set, whom they reach, and everyone's agents. Names only.
//!
//! The desktop answers the same command from its own files (`overview`). Here
//! the broker answers. It has the store and may read which keys are set for an
//! account, but not what a person's own part of the server holds: that part is
//! asked, and only while it runs ([`Facts`]). Opening the page starts nobody's.
//!
//! * **Who sees what.** An administrator, on a device with full control, sees
//!   the keys set for everyone and for each account, and everyone's agents.
//!   Anyone else sees their own part of the same.
//! * **Own keys.** A person's own keys are in the answer to that person and in
//!   no other. No answer says that somebody else has any.
//! * **Packages** are in the caller's own row only.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::audit::chain::now_ms;
use super::audit::keys::{self, Entry, Reach};
use super::audit::{AuditVia, Event};
use super::ctx::{AccessCtx, Via};
use super::overview::{AgentAccess, Ask, AskState, PackageAccess, SavedKey, Way};
use super::rpc::Env;
use super::{AccessError, AccessStore, Cap, Code, StoreTier};
use crate::secrets::scope::glob_match;

/// More accounts than this are cut off, by name.
const MAX_PEOPLE: i64 = 200;
const MAX_AGENTS: usize = 500;
const MAX_NAME: usize = 100;
/// A list of agents younger than this is not asked for again when the page
/// opens.
const FRESH_MS: i64 = 30 * 1000;

// ─── what a person's own part of the server says ────────────────────────────

/// Its answer to the broker (`server::access_part`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Part {
    /// `None`: they couldn't be read, so what was last seen stays.
    pub agents: Option<Vec<AgentAccess>>,
    /// Only in the answer to a question from the person themselves.
    pub own: Option<Own>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Own {
    /// Full names in their own store. `None`: locked, or it can't be read.
    pub keys: Option<Vec<String>>,
    pub packages: Vec<OwnPackage>,
}

/// An installed package, before anyone looked at which keys there are.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OwnPackage {
    pub id: String,
    pub name: String,
    /// The keys that it asks for.
    pub wants: Vec<String>,
    pub mentions: Vec<String>,
    /// It has a program that runs on the server.
    pub programs: bool,
}

/// The keys set for one account, as its file is now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AccountKeys {
    pub person_id: String,
    /// `None`: the file is there but isn't used, for a reason in the log.
    pub names: Option<Vec<String>>,
    /// Their part of the server runs with other keys than the ones set now.
    /// `None`: can't tell.
    pub restart_needed: Option<bool>,
}

/// What only the broker can find out.
pub trait Facts: Send + Sync {
    /// Names of the keys that are set for everyone.
    fn everyone(&self) -> Vec<String>;
    /// Every account, or `only` this one.
    fn accounts(&self, only: Option<String>) -> BoxFuture<'_, Vec<AccountKeys>>;
    /// Asks those of `who` whose part is running, and starts nobody's. `own`:
    /// the one who is asking, if they are among them.
    fn parts(&self, who: Vec<String>, own: Option<String>) -> BoxFuture<'_, Vec<(String, Part)>>;
}

static FACTS: Mutex<Option<Arc<dyn Facts>>> = Mutex::new(None);

/// The broker's own. Once per process.
pub fn install(facts: Arc<dyn Facts>) {
    *FACTS.lock().unwrap_or_else(|e| e.into_inner()) = Some(facts);
}

fn installed() -> Option<Arc<dyn Facts>> {
    FACTS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

// ─── the answer ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct OrgKey {
    name: String,
    reach: &'static str,
    person_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    id: String,
    name: String,
    me: bool,
    disabled: bool,
    agents: Vec<AgentAccess>,
    agents_seen_at: Option<i64>,
    restart_needed: Option<bool>,
    packages: Option<Vec<PackageAccess>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Unreadable {
    reach: &'static str,
    person_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerAccess {
    server: bool,
    view: &'static str,
    keys: Vec<OrgKey>,
    own_keys: Option<Vec<SavedKey>>,
    people: Vec<Person>,
    unreadable: Vec<Unreadable>,
}

/// An administrator, signed in as themselves on a device with full control.
pub fn sees_all(env: &Env<'_>, ctx: &AccessCtx) -> bool {
    env.tier == StoreTier::T1
        && env.principal.is_admin
        && ctx.admin_strength
        && own_account(ctx).is_ok()
}

fn own_account(ctx: &AccessCtx) -> Result<(), AccessError> {
    if ctx.share.is_some() || ctx.share_headers || matches!(ctx.via, Via::ChildToken | Via::Relayed)
    {
        return Err(AccessError::new(
            Code::Forbidden,
            "access is only shown for your own account",
        ));
    }
    Ok(())
}

pub async fn overview(env: &Env<'_>, ctx: &AccessCtx) -> Result<Value, AccessError> {
    own_account(ctx)?;
    if env.tier != StoreTier::T1 {
        return Err(AccessError::new(
            Code::RequiresT1,
            "who can use which key is shown in the Ikenga app on that computer",
        ));
    }
    let facts = installed().ok_or_else(AccessError::store_unavailable)?;
    answer(env, ctx, &*facts, now_ms()).await
}

async fn answer(
    env: &Env<'_>,
    ctx: &AccessCtx,
    facts: &dyn Facts,
    now: i64,
) -> Result<Value, AccessError> {
    own_account(ctx)?;
    let store = env.store.ok_or_else(AccessError::store_unavailable)?;
    let me = ctx.principal_id.to_string();
    let all = sees_all(env, ctx);
    let accounts: Vec<(String, String, Option<i64>)> = sqlx::query_as(
        "SELECT principal_id, username, disabled_at FROM accounts \
         WHERE ? OR principal_id = ? \
         ORDER BY principal_id <> ?, username COLLATE NOCASE LIMIT ?",
    )
    .bind(all)
    .bind(&me)
    .bind(&me)
    .bind(MAX_PEOPLE)
    .fetch_all(store.pool())
    .await
    .map_err(AccessError::internal)?;

    let mut seen = agent_lists(store).await?;
    // Their own part is always asked for the caller, who gets their own keys
    // and packages from it.
    let ask = accounts
        .iter()
        .filter(|(id, _, disabled)| {
            disabled.is_none()
                && (*id == me || seen.get(id).is_none_or(|(_, at)| now - at > FRESH_MS))
        })
        .map(|(id, ..)| id.clone())
        .collect();
    let mut own = None;
    for (id, part) in facts.parts(ask, Some(me.clone())).await {
        if let Some(agents) = part.agents {
            let agents = saw_agents(store, &id, agents, now).await?;
            seen.insert(id.clone(), (agents, now));
        }
        if id == me {
            own = part.own;
        }
    }

    let mut account_keys: HashMap<String, AccountKeys> = facts
        .accounts((!all).then(|| me.clone()))
        .await
        .into_iter()
        .map(|a| (a.person_id.clone(), a))
        .collect();
    let mut keys: Vec<OrgKey> = facts
        .everyone()
        .into_iter()
        .map(|name| OrgKey {
            name,
            reach: Reach::Everyone.as_str(),
            person_id: None,
        })
        .collect();
    let mut people = Vec::with_capacity(accounts.len());
    let mut unreadable = Vec::new();
    for (id, name, disabled_at) in accounts {
        let disabled = disabled_at.is_some();
        let set = account_keys.remove(&id).unwrap_or_default();
        let names = match set.names {
            Some(mut names) => {
                names.sort();
                names
            }
            None => {
                unreadable.push(Unreadable {
                    reach: Reach::Account.as_str(),
                    person_id: Some(id.clone()),
                });
                Vec::new()
            }
        };
        let mine = id == me;
        let packages = mine
            .then(|| own.as_ref())
            .flatten()
            .map(|own| packages(&own.packages, &names));
        keys.extend(names.into_iter().map(|name| OrgKey {
            name,
            reach: Reach::Account.as_str(),
            person_id: Some(id.clone()),
        }));
        let (agents, seen_at) = match seen.remove(&id) {
            Some((agents, at)) if !disabled => (agents, Some(at)),
            _ => (Vec::new(), None),
        };
        people.push(Person {
            me: mine,
            id,
            name,
            disabled,
            agents,
            agents_seen_at: seen_at,
            restart_needed: set.restart_needed,
            packages,
        });
    }
    // The names of someone's own keys are a setting of theirs: a device that
    // may not see settings gets none.
    let own_keys = own
        .filter(|_| ctx.has(Cap::Settings))
        .and_then(|o| o.keys)
        .map(|names| super::overview::saved_keys(&names));
    let out = ServerAccess {
        server: true,
        view: if all { "all" } else { "own" },
        keys,
        own_keys,
        people,
        unreadable,
    };
    serde_json::to_value(out).map_err(AccessError::internal)
}

/// On a server Ikenga hands keys to a package in one way only: its program
/// starts with every key that is set for the account, asked for or not
/// (`executor::t1_account_env`). A package without a program there gets none.
fn packages(installed: &[OwnPackage], account_keys: &[String]) -> Vec<PackageAccess> {
    let ask = |key: &str, state: AskState| Ask {
        key: key.to_string(),
        way: Way::Start,
        state,
        from: (state == AskState::Can).then(|| SavedKey {
            name: key.to_string(),
            scope: Reach::Account.as_str(),
            scope_id: None,
        }),
    };
    let mut out: Vec<PackageAccess> = installed
        .iter()
        .map(|p| {
            let mut asks = Vec::new();
            if p.programs {
                asks.extend(account_keys.iter().map(|k| ask(k, AskState::Can)));
            }
            let unmet = if p.programs {
                AskState::Missing
            } else {
                AskState::NotHere
            };
            for key in &p.wants {
                if !asks.iter().any(|a| a.key == *key) {
                    asks.push(ask(key, unmet));
                }
            }
            let mentions = p
                .mentions
                .iter()
                .filter(|g| !asks.iter().any(|a| glob_match(g, &a.key)))
                .cloned()
                .collect();
            PackageAccess {
                id: p.id.clone(),
                name: p.name.clone(),
                project_id: None,
                asks,
                mentions,
            }
        })
        .collect();
    out.sort_by_key(|p| p.name.to_lowercase());
    out
}

// ─── the lists of agents ────────────────────────────────────────────────────

/// A name that someone gave an agent, made safe to put beside others: one
/// line, no characters that turn the text around it, and not too long.
fn tidy(name: &str) -> String {
    let turns = |c: char| matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}');
    name.chars()
        .filter(|c| !c.is_control() && !turns(*c))
        .take(MAX_NAME)
        .collect::<String>()
        .trim()
        .to_string()
}

/// Keeps what the part of `person_id` said, as said by that person, and gives
/// it back as kept.
pub(crate) async fn saw_agents(
    store: &AccessStore,
    person_id: &str,
    said: Vec<AgentAccess>,
    now: i64,
) -> Result<Vec<AgentAccess>, AccessError> {
    let mut names = BTreeSet::new();
    let agents: Vec<AgentAccess> = said
        .into_iter()
        .map(|a| AgentAccess {
            name: tidy(&a.name),
            projects: a.projects,
        })
        .filter(|a| !a.name.is_empty() && names.insert(a.name.clone()))
        .take(MAX_AGENTS)
        .collect();
    sqlx::query(
        "INSERT INTO agent_lists (principal_id, agents, seen_at) VALUES (?, ?, ?) \
         ON CONFLICT (principal_id) DO UPDATE SET agents = excluded.agents, seen_at = excluded.seen_at",
    )
    .bind(person_id)
    .bind(serde_json::to_string(&agents).map_err(AccessError::internal)?)
    .bind(now)
    .execute(store.pool())
    .await
    .map_err(AccessError::internal)?;
    Ok(agents)
}

async fn agent_lists(
    store: &AccessStore,
) -> Result<HashMap<String, (Vec<AgentAccess>, i64)>, AccessError> {
    let rows: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT principal_id, agents, seen_at FROM agent_lists")
            .fetch_all(store.pool())
            .await
            .map_err(AccessError::internal)?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, agents, at)| Some((id, (serde_json::from_str(&agents).ok()?, at))))
        .collect())
}

/// Forgets the agents of everyone whose account is turned off.
pub(crate) async fn forget_disabled(store: &AccessStore) -> Result<(), AccessError> {
    sqlx::query(
        "DELETE FROM agent_lists WHERE principal_id NOT IN \
         (SELECT principal_id FROM accounts WHERE disabled_at IS NULL)",
    )
    .execute(store.pool())
    .await
    .map_err(AccessError::internal)?;
    Ok(())
}

// ─── the key log ────────────────────────────────────────────────────────────

/// Someone's part of the server started with these keys: each is given out,
/// and what differs from the last time was changed since.
pub(crate) async fn started(
    store: &AccessStore,
    person_id: &str,
    names: &[String],
) -> Result<(), AccessError> {
    note_list(store, Reach::Account, person_id, names).await?;
    for name in names {
        log(store, keys::handed_out(name), Some(person_id)).await?;
    }
    Ok(())
}

/// The server started with these keys for everyone.
pub(crate) async fn everyone(store: &AccessStore, names: &[String]) -> Result<(), AccessError> {
    note_list(store, Reach::Everyone, "", names).await
}

/// Logs what was added and removed since the list was last kept. The first
/// list of all is kept without a word: nothing says when those were set.
async fn note_list(
    store: &AccessStore,
    reach: Reach,
    person_id: &str,
    names: &[String],
) -> Result<(), AccessError> {
    let now: BTreeSet<&str> = names.iter().map(String::as_str).collect();
    let before: Option<String> =
        sqlx::query_scalar("SELECT names FROM key_lists WHERE reach = ? AND principal_id = ?")
            .bind(reach.as_str())
            .bind(person_id)
            .fetch_optional(store.pool())
            .await
            .map_err(AccessError::internal)?;
    if let Some(before) = &before {
        let before: BTreeSet<&str> = serde_json::from_str(before).unwrap_or_default();
        if before == now {
            return Ok(());
        }
        let person = (reach == Reach::Account).then_some(person_id);
        for name in now.difference(&before) {
            log(store, keys::list_changed(reach, name, true), person).await?;
        }
        for name in before.difference(&now) {
            log(store, keys::list_changed(reach, name, false), person).await?;
        }
    }
    sqlx::query(
        "INSERT INTO key_lists (reach, principal_id, names, at_ms) VALUES (?, ?, ?, ?) \
         ON CONFLICT (reach, principal_id) DO UPDATE SET names = excluded.names, at_ms = excluded.at_ms",
    )
    .bind(reach.as_str())
    .bind(person_id)
    .bind(json!(now).to_string())
    .bind(now_ms())
    .execute(store.pool())
    .await
    .map_err(AccessError::internal)?;
    Ok(())
}

async fn log(
    store: &AccessStore,
    entry: Entry,
    person_id: Option<&str>,
) -> Result<(), AccessError> {
    let mut ev = Event::new(entry.kind, AuditVia::System)
        .target(entry.target)
        .detail(entry.detail);
    if let Some(id) = person_id {
        ev = ev.subject_principal(id);
    }
    let said = {
        let mut conn = store
            .pool()
            .acquire()
            .await
            .map_err(AccessError::internal)?;
        keys::already_said(&mut conn, &ev, now_ms())
            .await
            .map_err(AccessError::internal)?
    };
    if said {
        return Ok(());
    }
    super::audit::record(store, &ev)
        .await
        .map_err(super::devices::audit_err)?;
    Ok(())
}

#[cfg(test)]
#[path = "org_tests.rs"]
mod tests;
