//! Who may use GitHub with the organization's own key, on a server with
//! accounts.
//!
//! * **The key** is the broker's alone, like the shared AI keys
//!   (`super::ai_key`). It is added to a request by [`gateway`], on its way
//!   out. Whoever uses it never sees it.
//! * **What somebody may do** is one of three things ([`Level`]), in some
//!   projects or in all. The owner may do everything. Anybody else, and every
//!   agent, starts with nothing. An agent has the smaller of what it was given
//!   and what its person has ([`Right`]).
//! * **A run without an agent's name** counts as its person's. Nobody can
//!   tell there who is asking, the person or a program, so its changes wait
//!   for an answer at any level.
//! * **What waits** is kept whole ([`asks`]). A person answers, and then
//!   exactly that is sent.
//! * **What can be asked of GitHub at all** is a list ([`words`]).
//!
//! Only the owner gives access and changes the key, at admin strength, as for
//! spending limits.

mod asks;
pub mod gateway;
pub mod words;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};
use tokio::sync::watch;

use super::agents::{is_stopped, known};
use super::ai_key::{Key, Vault};
use super::audit::{AuditVia, Event};
use super::devices::audit_err;
use super::passes::{lock, random, Passes};
use super::rpc::Env;
use super::spending::{
    agent_name, agent_ok, now_ms, own_account, owners, text_ok, username, For, Sql, AGENT, PERSON,
};
use super::store::{AccessStore, StoreTier};
use super::{AccessCtx, AccessError, Code};
use crate::server::shared::ai_account::{Gateway, Need};
use crate::server::shared::spending::Answer;

const GITHUB: &str = "github";
const DAY: i64 = 86_400_000;
const REPOS_MAX: usize = 200;

// ─── in memory ──────────────────────────────────────────────────────────────

struct Home {
    vault: Arc<dyn Vault>,
    upstream: gateway::Upstream,
    /// Where the runs reach the gateway.
    base_url: String,
}

/// The part of this that isn't in the database.
pub struct Runtime {
    /// `None`: there is no gateway, so there is nothing to give access to.
    home: OnceLock<Home>,
    /// One change at a time.
    one: tokio::sync::Mutex<()>,
    passes: Passes,
    key: Mutex<Option<(String, Key)>>,
    changed: watch::Sender<u64>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            home: OnceLock::new(),
            one: tokio::sync::Mutex::new(()),
            passes: Passes::new("ikg"),
            key: Mutex::default(),
            changed: watch::channel(0).0,
        }
    }
}

impl Runtime {
    pub(super) fn bump(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    /// Moves when the key, who may use it or something that waits changed.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub fn version(&self) -> u64 {
        *self.changed.borrow()
    }

    pub fn run_over(&self, who: &str, run: &str) {
        self.passes.run_over(who, run);
    }

    /// A process ended: nothing it started is still running.
    pub fn gone(&self, who: &str, from: &str) {
        self.passes.gone(who, from);
    }

    async fn key(&self, id: &str) -> anyhow::Result<Key> {
        if let Some((_, key)) = lock(&self.key).as_ref().filter(|(i, _)| i == id) {
            return Ok(key.clone());
        }
        let home = self.home.get();
        let home = home.ok_or_else(|| anyhow::anyhow!("no gateway"))?;
        let text = home.vault.get(id).await?;
        let key = Key::saved(text.ok_or_else(|| anyhow::anyhow!("the saved key is missing"))?);
        *lock(&self.key) = Some((id.to_string(), key.clone()));
        Ok(key)
    }
}

async fn open_home(store: &AccessStore, home: Home) -> anyhow::Result<()> {
    asks::count_cut_off(store).await?;
    let id: Option<String> = sqlx::query_scalar("SELECT key_id FROM services WHERE service = ?")
        .bind(GITHUB)
        .fetch_optional(store.pool())
        .await?;
    if let Err(e) = home.vault.keep_only(id.as_slice()).await {
        tracing::warn!("services: couldn't look through the saved keys: {e:#}");
    }
    let _ = store.services().home.set(home);
    Ok(())
}

/// Leave for one run to reach the gateway. What it may do there is looked up
/// with every request, so it is given to everybody: a run that may do nothing
/// can at least ask.
pub(super) async fn leave(store: &AccessStore, from: &str, whose: For, need: Need) -> Sql<Answer> {
    let none = Ok(Answer::Services { gateway: None });
    let ok = text_ok(&whose.run, 256) && text_ok(&whose.session, 256);
    let Some(home) = store.services().home.get().filter(|_| ok) else {
        return none;
    };
    if !agent_ok(whose.agent.as_ref()) || connected(store).await?.is_none() {
        return none;
    }
    let passes = &store.services().passes;
    if need == Need::Kept && passes.has(&whose, "") {
        return Ok(Answer::ServicesKept);
    }
    Ok(Answer::Services {
        gateway: passes.give(whose, from, String::new()).map(|pass| Gateway {
            provider: Default::default(),
            base_url: home.base_url.clone(),
            pass,
        }),
    })
}

struct Connected {
    key_id: String,
    account: String,
    last4: String,
}

async fn connected(store: &AccessStore) -> Sql<Option<Connected>> {
    let row: Option<(String, String, String)> =
        sqlx::query_as("SELECT key_id, account, last4 FROM services WHERE service = ?")
            .bind(GITHUB)
            .fetch_optional(store.pool())
            .await?;
    Ok(row.map(|(key_id, account, last4)| Connected {
        key_id,
        account,
        last4,
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Working,
    /// GitHub turned the key down.
    Refused,
    Unreachable,
}

impl State {
    const fn as_str(self) -> &'static str {
        match self {
            State::Working => "working",
            State::Refused => "refused",
            State::Unreachable => "unreachable",
        }
    }
}

/// What a request showed about the key.
async fn key_is(store: &AccessStore, key_id: &str, state: State) {
    let done = sqlx::query(
        "UPDATE services SET state = ?1, state_at = ?2 WHERE key_id = ?3 AND state <> ?1",
    )
    .bind(state.as_str())
    .bind(now_ms())
    .bind(key_id)
    .execute(store.pool())
    .await;
    match done {
        Ok(done) if done.rows_affected() > 0 => store.services().bump(),
        Ok(_) => {}
        Err(e) => tracing::warn!("services: {e}"),
    }
}

// ─── who may do what ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Look,
    /// Changes wait until somebody has answered.
    Ask,
    Use,
}

impl Level {
    const fn as_str(self) -> &'static str {
        match self {
            Level::Look => "look",
            Level::Ask => "ask",
            Level::Use => "use",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "look" => Some(Level::Look),
            "ask" => Some(Level::Ask),
            "use" => Some(Level::Use),
            _ => None,
        }
    }
}

/// What was given to one person or agent.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Grant {
    level: Level,
    /// `None`: every project the key can see.
    repos: Option<BTreeSet<String>>,
    ask_deletes: bool,
    ends_at: Option<i64>,
}

impl Grant {
    const ALL: Self = Self {
        level: Level::Use,
        repos: None,
        ask_deletes: false,
        ends_at: None,
    };

    /// In one project, or (`None`) across all.
    fn level_in(&self, repo: Option<&str>) -> Option<Level> {
        match (&self.repos, repo) {
            (None, _) => Some(self.level),
            (Some(some), Some(repo)) if some.contains(&repo.to_lowercase()) => Some(self.level),
            _ => None,
        }
    }
}

/// What a run may do right now.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Right {
    person: Option<Grant>,
    /// The agent the run is, and what it was given itself.
    agent: Option<Option<Grant>>,
    /// Everything the agent may do was stopped (`super::agents`).
    stopped: bool,
}

impl Right {
    fn level_in(&self, repo: Option<&str>) -> Option<Level> {
        let of = |g: &Option<Grant>| g.as_ref().and_then(|g| g.level_in(repo));
        let person = of(&self.person)?;
        match &self.agent {
            None => Some(person),
            Some(agent) => Some(person.min(of(agent)?)),
        }
    }

    /// The projects that are named in what there is.
    fn repos(&self) -> Vec<&str> {
        let agent = self.agent.iter().flatten();
        let mut out: Vec<&str> = (self.person.iter().chain(agent))
            .flat_map(|g| g.repos.iter().flatten().map(String::as_str))
            .collect();
        out.sort_unstable();
        out.dedup();
        out
    }

    fn ask_deletes(&self) -> bool {
        let of = |g: &Option<Grant>| g.as_ref().is_some_and(|g| g.ask_deletes);
        of(&self.person) || self.agent.as_ref().is_some_and(of)
    }
}

/// How a grant's subject is written down.
fn subject(who: &str, agent: Option<&str>) -> (&'static str, String) {
    match agent {
        Some(seat) => (AGENT, format!("{who}/{seat}")),
        None => (PERSON, who.to_string()),
    }
}

fn subject_of(whose: &For) -> (&'static str, String) {
    subject(&whose.who, whose.agent.as_ref().map(|a| a.id.as_str()))
}

/// What was given, if that hasn't ended.
async fn grant_of(conn: &mut SqliteConnection, scope: &str, id: &str) -> Sql<Option<Grant>> {
    let row: Option<(String, bool, bool, Option<i64>)> = sqlx::query_as(
        "SELECT level, every_repo, ask_deletes, ends_at FROM service_grants \
         WHERE service = ? AND scope = ? AND subject_id = ? AND (ends_at IS NULL OR ends_at > ?)",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .bind(now_ms())
    .fetch_optional(&mut *conn)
    .await?;
    let Some((level, every, ask_deletes, ends_at)) = row else {
        return Ok(None);
    };
    let Some(level) = Level::parse(&level) else {
        return Ok(None);
    };
    let repos = if every {
        None
    } else {
        Some(BTreeSet::from_iter(repos_of(conn, scope, id).await?))
    };
    Ok(Some(Grant {
        level,
        repos,
        ask_deletes,
        ends_at,
    }))
}

async fn repos_of(conn: &mut SqliteConnection, scope: &str, id: &str) -> Sql<Vec<String>> {
    sqlx::query_scalar(
        "SELECT repo FROM service_grant_repos \
         WHERE service = ? AND scope = ? AND subject_id = ? ORDER BY repo",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .fetch_all(conn)
    .await
}

async fn active(conn: &mut SqliteConnection, who: &str) -> Sql<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM accounts WHERE principal_id = ? AND disabled_at IS NULL",
    )
    .bind(who)
    .fetch_one(conn)
    .await?;
    Ok(n > 0)
}

async fn right(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
    agent: Option<&str>,
) -> Sql<Right> {
    let person = if !active(conn, who).await? {
        None
    } else if owners(store, conn).await?.iter().any(|o| o == who) {
        Some(Grant::ALL)
    } else {
        grant_of(conn, PERSON, who).await?
    };
    let mut stopped = false;
    let agent = match agent {
        None => None,
        Some(seat) => {
            let (scope, id) = subject(who, Some(seat));
            stopped = is_stopped(conn, &id).await?;
            let grant = grant_of(conn, scope, &id).await?;
            Some(grant.filter(|_| !stopped))
        }
    };
    Ok(Right {
        person,
        agent,
        stopped,
    })
}

/// Whether this kind of change was let go by from now on, in this project.
async fn always(
    conn: &mut SqliteConnection,
    whose: &For,
    repo: &str,
    action: &str,
) -> Sql<bool> {
    let (scope, id) = subject_of(whose);
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM service_always WHERE service = ? AND scope = ? AND subject_id = ? \
           AND repo = ? AND action = ?",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .bind(repo.to_lowercase())
    .bind(action)
    .fetch_one(conn)
    .await?;
    Ok(n > 0)
}

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Go,
    Wait,
    No(String),
}

/// What becomes of a request.
async fn verdict(store: &AccessStore, whose: &For, act: &words::Act) -> Sql<Verdict> {
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    let seat = whose.agent.as_ref().map(|a| a.id.as_str());
    let right = right(store, conn, &whose.who, seat).await?;
    let repo = act.repo.as_deref();
    let Some(level) = right.level_in(repo) else {
        return Ok(Verdict::No(why_not(&right, whose, repo)));
    };
    let Some(change) = &act.change else {
        return Ok(Verdict::Go);
    };
    if level == Level::Look {
        return Ok(Verdict::No(format!(
            "{} may only look at {} on GitHub, and not {}. {HOW_TO_ASK}",
            speaker(whose),
            repo.unwrap_or("this"),
            change.words
        )));
    }
    if change.deletes && right.ask_deletes() {
        return Ok(Verdict::Wait);
    }
    if change.quiet || (level == Level::Use && whose.agent.is_some()) {
        return Ok(Verdict::Go);
    }
    let goes = always(conn, whose, repo.unwrap_or_default(), change.action).await?;
    Ok(if goes { Verdict::Go } else { Verdict::Wait })
}

const HOW_TO_ASK: &str =
    "To ask for it, POST /ask to this address with {\"repo\": \"owner/name\", \"level\": \
     \"look\", \"ask\" or \"use\", \"reason\": \"…\"}. A person answers.";

/// To a stopped agent. There is nothing for it to ask for.
const ALLOW_AGAIN: &str = "A person can allow it again there.";

fn speaker(whose: &For) -> String {
    match &whose.agent {
        Some(a) if !a.name.trim().is_empty() => plain(&a.name, 80),
        Some(_) => "This agent".into(),
        None => "You".into(),
    }
}

fn why_not(right: &Right, whose: &For, repo: Option<&str>) -> String {
    let name = speaker(whose);
    if right.stopped {
        return format!("All of {name}'s access is stopped in Ikenga. {ALLOW_AGAIN}");
    }
    let has = |g: &Option<Grant>| g.is_some();
    let person_may = right
        .person
        .as_ref()
        .is_some_and(|p| p.level_in(repo).is_some());
    let within = match repo {
        Some(repo) => format!("{repo} on GitHub"),
        None => "all of GitHub at once".into(),
    };
    match &right.agent {
        _ if !has(&right.person) && whose.agent.is_some() => format!(
            "The person {name} works for has no access to GitHub in Ikenga, so {name} has none \
             either. The owner can give it."
        ),
        Some(agent) if !has(agent) => {
            format!("{name} has no access to GitHub in Ikenga. {HOW_TO_ASK}")
        }
        Some(_) if !person_may => format!(
            "The person {name} works for may not use {within}, so {name} may not either. The \
             owner can change that."
        ),
        None if !has(&right.person) => {
            format!("You have no access to GitHub in Ikenga. {HOW_TO_ASK}")
        }
        _ => format!("{name} may not use {within}. {HOW_TO_ASK}"),
    }
}

/// Somebody else's text, to be shown: on one line, with nothing hidden in it.
fn plain(s: &str, max: usize) -> String {
    let clean = s
        .chars()
        .map(|c| {
            if c.is_control() || words::is_unseen(c) {
                ' '
            } else {
                c
            }
        })
        .collect::<String>();
    let one = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    one.chars().take(max).collect()
}

#[derive(Debug, Clone, Copy)]
enum Count {
    Used,
    Asked,
    Refused,
}

/// One more this week.
async fn count(store: &AccessStore, whose: &For, what: Count) {
    let (scope, id) = subject_of(whose);
    let one = |is: bool| i64::from(is);
    let done = sqlx::query(
        "INSERT INTO service_days (service, scope, subject_id, day, used, asked, refused, last_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT (service, scope, subject_id, day) DO UPDATE SET used = used + excluded.used, \
           asked = asked + excluded.asked, refused = refused + excluded.refused, \
           last_at = excluded.last_at",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .bind(now_ms() / DAY)
    .bind(one(matches!(what, Count::Used)))
    .bind(one(matches!(what, Count::Asked)))
    .bind(one(matches!(what, Count::Refused)))
    .bind(now_ms())
    .execute(store.pool())
    .await;
    if let Err(e) = done {
        tracing::warn!("services: {e}");
    }
}

/// What a run did, for the log.
fn by_run(kind: &'static str, whose: &For, repo: Option<&str>, detail: Value) -> Event {
    let mut ev = Event::new(kind, AuditVia::System).detail(json!({ "service": GITHUB }));
    ev.principal_id = Some(whose.who.clone());
    if let Some(a) = &whose.agent {
        ev = ev.detail(json!({ "agent": plain(&a.name, 80) }));
    }
    if let Some(repo) = repo {
        ev = ev.target(repo);
    }
    ev.detail(detail)
}

/// `who`'s access ended: they and their agents may do nothing with it any
/// more, also when they come back.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn forget(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
) -> Sql<()> {
    for table in ["service_grants", "service_always"] {
        sqlx::query(&format!(
            "DELETE FROM {table} WHERE (scope = 'person' AND subject_id = ?1) \
               OR (scope = 'agent' AND substr(subject_id, 1, length(?1) + 1) = ?1 || '/')"
        ))
        .bind(who)
        .execute(&mut *conn)
        .await?;
    }
    asks::close_all_of(store, conn, who).await
}

/// Once that is so: nothing of theirs goes on with a pass it has.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn let_go(store: &AccessStore, who: &str) {
    let rt = store.services();
    rt.passes.end_where(|p| p.whose.who == who);
    rt.bump();
}

// ─── the commands ───────────────────────────────────────────────────────────

fn invalid(message: &str) -> AccessError {
    AccessError::new(Code::InvalidRequest, message)
}

/// Any change here, and any answer, is a person's, at full strength.
fn a_person(ctx: &AccessCtx) -> Result<(), AccessError> {
    own_account(ctx).map_err(|_| {
        AccessError::new(
            Code::Forbidden,
            "access to services is only for your own account",
        )
    })?;
    if !ctx.admin_strength {
        return Err(AccessError::forbidden_admin());
    }
    Ok(())
}

/// Who may give access and change the key.
fn the_owner(env: &Env<'_>, ctx: &AccessCtx) -> Result<(), AccessError> {
    a_person(ctx)?;
    if env.tier == StoreTier::T1 && !env.principal.is_admin {
        return Err(AccessError::new(
            Code::Forbidden,
            "only the owner can change access to services",
        ));
    }
    Ok(())
}

pub async fn dispatch(
    env: &Env<'_>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    let home = env
        .store
        .filter(|_| env.tier == StoreTier::T1)
        .and_then(|s| Some((s, s.services().home.get()?)));
    let Some((store, home)) = home else {
        own_account(ctx)?;
        return match cmd {
            "services" => Ok(not_here()),
            _ => Err(AccessError::new(
                Code::RequiresT1,
                "Access can only be given on a server where everybody has their own account.",
            )),
        };
    };
    own_account(ctx)?;
    match cmd {
        "services" => {}
        "service_key_test" => {
            the_owner(env, ctx)?;
            let tested = match key_arg(args) {
                Ok(key) => home.test(&key).await.map(|account| (key, account)),
                Err(e) => Err(e),
            };
            return Ok(match tested {
                Ok((key, account)) => {
                    json!({ "ok": true, "account": account, "last4": key.last4() })
                }
                Err(e) if e.code == Code::InvalidRequest => return Err(e),
                Err(e) => json!({
                    "ok": false, "reason": e.code.as_str(), "message": e.message,
                }),
            });
        }
        "service_connect" => {
            the_owner(env, ctx)?;
            connect(store, home, ctx, args).await?;
        }
        "service_disconnect" => {
            the_owner(env, ctx)?;
            disconnect(store, home, ctx).await?;
        }
        "service_repos" => {
            a_person(ctx)?;
            the_owner(env, ctx)?;
            return repos(store, home).await;
        }
        "service_give" => {
            the_owner(env, ctx)?;
            give(store, ctx, args).await?;
        }
        "service_end" => {
            the_owner(env, ctx)?;
            end(store, ctx, args).await?;
        }
        "service_ask" => {
            a_person(ctx)?;
            let whose = For {
                who: ctx.principal_id.to_string(),
                run: "person".into(),
                session: "person".into(),
                agent: None,
            };
            let asked = asks::for_access(store, &whose, args).await?;
            if let asks::Asked::Not(why) = asked {
                return Err(AccessError::new(Code::Conflict, why));
            }
        }
        "service_request" => {
            let id = args["id"].as_str().unwrap_or_default();
            return asks::one(store, ctx, id).await;
        }
        "service_answer" => {
            a_person(ctx)?;
            asks::answer(store, ctx, args).await?;
        }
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

/// Where there is nothing to give access to.
pub fn not_here() -> Value {
    json!({
        "available": false,
        "can_manage": false,
        "key": null,
        "me": null,
        "grants": [],
        "always": [],
        "people": [],
        "agents": [],
        "asks": [],
    })
}

// ─── the key ────────────────────────────────────────────────────────────────

fn key_arg(args: &Value) -> Result<Key, AccessError> {
    let text = args["key"].as_str().ok_or_else(|| invalid("`key` is required"))?;
    let text = text.trim();
    let no = |code, message: &str| Err(AccessError::new(code, message));
    if ["gho_", "ghu_", "ghs_", "ghr_"].iter().any(|p| text.starts_with(p)) {
        return no(
            Code::NotAKey,
            "This is a short-lived sign-in that a program got from GitHub. Make a personal access \
             token instead, in GitHub's developer settings.",
        );
    }
    let ok = (text.starts_with("github_pat_") || text.starts_with("ghp_"))
        && (32..=512).contains(&text.len())
        && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !ok {
        return no(
            Code::NotAKey,
            "This doesn't look like a personal access token from GitHub. Those start with \
             github_pat_ or ghp_.",
        );
    }
    Ok(Key::saved(text.to_string()))
}

impl Home {
    /// Whose key it is. That costs nothing and changes nothing.
    async fn test(&self, key: &Key) -> Result<String, AccessError> {
        let said = self.upstream.whose(key).await;
        said.map_err(|state| match state {
            State::Refused => AccessError::new(
                Code::Refused,
                "GitHub doesn't accept this key. It may have ended or been deleted there.",
            ),
            _ => AccessError::new(
                Code::Unreachable,
                "This server couldn't reach GitHub to test the key. Try again in a moment.",
            ),
        })
    }
}

pub(super) async fn acquire(
    store: &AccessStore,
) -> Result<sqlx::pool::PoolConnection<sqlx::Sqlite>, AccessError> {
    store.pool().acquire().await.map_err(AccessError::internal)
}

pub(super) async fn begin(
    conn: &mut SqliteConnection,
) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>, AccessError> {
    conn.begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(AccessError::internal)
}

/// Write down what was done, and make everything in `tx` so.
pub(super) async fn commit(
    store: &AccessStore,
    mut tx: sqlx::Transaction<'_, sqlx::Sqlite>,
    events: &[&Event],
) -> Result<(), AccessError> {
    let mut head = None;
    for ev in events {
        head = Some(store.chain().append(&mut tx, ev).await.map_err(audit_err)?);
    }
    tx.commit().await.map_err(AccessError::internal)?;
    if let Some(head) = head {
        store.chain().committed(head);
    }
    Ok(())
}

fn about_key(kind: &'static str, ctx: &AccessCtx, account: &str, last4: &str) -> Event {
    Event::by(kind, ctx)
        .target("GitHub")
        .detail(json!({ "service": GITHUB, "account": account, "last4": last4 }))
}

async fn connect(
    store: &AccessStore,
    home: &Home,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let key = key_arg(args)?;
    let rt = store.services();
    let _one = rt.one.lock().await;
    let account = home.test(&key).await?;
    let now = now_ms();
    let id = format!("{GITHUB}-{}", random(16));
    home.vault
        .put(&id, &key)
        .await
        .map_err(AccessError::internal)?;
    let written = async {
        let mut conn = acquire(store).await?;
        let mut tx = begin(&mut conn).await?;
        let old = sqlx::query("DELETE FROM services WHERE service = ?")
            .bind(GITHUB)
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?
            .rows_affected();
        sqlx::query(
            "INSERT INTO services (service, key_id, account, last4, added_at, added_by, \
               tested_at, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'working', ?)",
        )
        .bind(GITHUB)
        .bind(&id)
        .bind(&account)
        .bind(key.last4())
        .bind(now)
        .bind(ctx.principal_id.to_string())
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let kind = if old > 0 {
            "service.replaced"
        } else {
            "service.connected"
        };
        commit(store, tx, &[&about_key(kind, ctx, &account, key.last4())]).await
    };
    let written = written.await;
    if written.is_ok() {
        *lock(&rt.key) = Some((id, key));
        rt.bump();
    }
    // The one that isn't used now, whichever that is.
    let erased = match connected(store).await {
        Ok(kept) => {
            let kept = kept.map(|c| c.key_id);
            home.vault.keep_only(kept.as_slice()).await
        }
        Err(e) => Err(e.into()),
    };
    if let Err(e) = erased {
        tracing::warn!("services: an old key is erased at the next start: {e:#}");
    }
    written
}

/// What was given stays for when a key is added again; nothing can be done
/// with it until then.
async fn disconnect(store: &AccessStore, home: &Home, ctx: &AccessCtx) -> Result<(), AccessError> {
    let rt = store.services();
    let _one = rt.one.lock().await;
    let Some(was) = connected(store).await.map_err(AccessError::internal)? else {
        return Err(not_connected());
    };
    let mut conn = acquire(store).await?;
    let mut tx = begin(&mut conn).await?;
    sqlx::query("DELETE FROM services WHERE service = ?")
        .bind(GITHUB)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
    asks::close_uses(store, &mut tx)
        .await
        .map_err(AccessError::internal)?;
    let ev = about_key("service.disconnected", ctx, &was.account, &was.last4);
    commit(store, tx, &[&ev]).await?;
    drop(conn);
    rt.passes.end_where(|_| true);
    *lock(&rt.key) = None;
    rt.bump();
    home.vault.keep_only(&[]).await.map_err(|e| {
        tracing::error!("services: couldn't erase the key: {e:#}");
        AccessError::new(
            Code::Internal,
            "GitHub is disconnected, but the saved key couldn't be erased from this server. That \
             is tried again when the server starts. To be sure, delete the key on GitHub.",
        )
    })
}

fn not_connected() -> AccessError {
    AccessError::new(Code::NotFound, "GitHub isn't connected.")
}

/// The projects the key can see, to choose from.
async fn repos(store: &AccessStore, home: &Home) -> Result<Value, AccessError> {
    let Some(on) = connected(store).await.map_err(AccessError::internal)? else {
        return Err(not_connected());
    };
    let key = store.services().key(&on.key_id).await;
    let key = key.map_err(AccessError::internal)?;
    match home.upstream.repos(&key).await {
        Ok((repos, more)) => Ok(json!({ "repos": repos, "more": more })),
        Err(state) => {
            key_is(store, &on.key_id, state).await;
            Err(AccessError::new(
                if state == State::Refused {
                    Code::Refused
                } else {
                    Code::Unreachable
                },
                "GitHub didn't say which projects there are. Try again in a moment, or type the \
                 name of one.",
            ))
        }
    }
}

// ─── giving and ending ──────────────────────────────────────────────────────

/// `person` or `agent`, its id, and the person it comes down to.
fn subject_arg(args: &Value) -> Result<(&'static str, String, String), AccessError> {
    let id = args["subject_id"].as_str().unwrap_or_default();
    if !text_ok(id, 256) {
        return Err(invalid("`subject_id` is required"));
    }
    match args["scope"].as_str() {
        Some("person") => Ok((PERSON, id.to_string(), id.to_string())),
        Some("agent") => match id.split_once('/') {
            Some((person, seat)) if !seat.is_empty() => {
                Ok((AGENT, id.to_string(), person.to_string()))
            }
            _ => Err(invalid("an agent's id is its person's and its own")),
        },
        _ => Err(invalid("`scope` must be person or agent")),
    }
}

fn level_arg(args: &Value) -> Result<Level, AccessError> {
    let level = args["level"].as_str().and_then(Level::parse);
    level.ok_or_else(|| invalid("`level` must be look, ask or use"))
}

/// Somebody else's name, to be shown. `None`: there is nothing to see in it.
pub(super) fn shown(name: &str) -> Option<String> {
    Some(plain(name, 80)).filter(|n| !n.is_empty())
}

pub(super) async fn agent_called(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    id: &str,
) -> Sql<String> {
    name_of(store, conn, AGENT, id).await
}

/// Nothing this agent runs goes on with a pass it has.
pub(super) fn stop_agent(store: &AccessStore, who: &str, seat: &str) {
    store.services().passes.end_where(|p| p.whose.is(who, seat));
}

/// What a subject is called now, or was when something was given to it.
async fn name_of(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    scope: &str,
    id: &str,
) -> Sql<String> {
    if scope == PERSON {
        return Ok(username(store, conn, id).await?.unwrap_or_default());
    }
    if let Some(name) = agent_name(conn, id).await? {
        return Ok(plain(&name, 80));
    }
    let seat = id.split_once('/').map_or("", |(_, seat)| seat);
    let who = id.split_once('/').map_or("", |(who, _)| who);
    let name: Option<String> = sqlx::query_scalar(
        "SELECT name FROM (SELECT name, 0 AS n FROM service_grants WHERE scope = 'agent' AND \
           subject_id = ?1 AND name <> '' UNION ALL SELECT agent_name, 1 FROM service_asks \
           WHERE principal_id = ?2 AND agent_id = ?3 AND agent_name <> '') ORDER BY n LIMIT 1",
    )
    .bind(id)
    .bind(who)
    .bind(seat)
    .fetch_optional(conn)
    .await?;
    Ok(name.unwrap_or_default())
}

fn as_json(g: &Grant) -> Value {
    json!({
        "level": g.level.as_str(),
        "repos": g.repos,
        "ends_at": g.ends_at,
        "ask_before_deleting": g.ask_deletes,
    })
}

/// Set what `id` may do, in place of what it could.
async fn put(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    ctx: &AccessCtx,
    scope: &'static str,
    id: &str,
    grant: &Grant,
) -> Result<Event, AccessError> {
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let who = id.split('/').next().unwrap_or_default();
    if !active(conn, who).await.map_err(bad)? {
        return Err(AccessError::new(Code::NotFound, "nobody has that id"));
    }
    let owner = owners(store, conn).await.map_err(bad)?;
    if scope == PERSON && owner.iter().any(|o| o == who) {
        return Err(invalid("The owner may already use everything."));
    }
    let name = name_of(store, conn, scope, id).await.map_err(bad)?;
    let before = grant_of(conn, scope, id).await.map_err(bad)?;
    // What was let go by before belongs to what was given before.
    clear(conn, scope, id).await.map_err(bad)?;
    sqlx::query(
        "INSERT INTO service_grants (service, scope, subject_id, name, level, every_repo, \
           ask_deletes, ends_at, given_at, given_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .bind(&name)
    .bind(grant.level.as_str())
    .bind(grant.repos.is_none())
    .bind(grant.ask_deletes)
    .bind(grant.ends_at)
    .bind(now_ms())
    .bind(ctx.principal_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(bad)?;
    for repo in grant.repos.iter().flatten() {
        sqlx::query(
            "INSERT INTO service_grant_repos (service, scope, subject_id, repo) VALUES (?, ?, ?, ?)",
        )
        .bind(GITHUB)
        .bind(scope)
        .bind(id)
        .bind(repo)
        .execute(&mut *conn)
        .await
        .map_err(bad)?;
    }
    let kind = if before.is_some() {
        "service.access_changed"
    } else {
        "service.access_given"
    };
    Ok(Event::by(kind, ctx)
        .subject_principal(who)
        .target(if name.is_empty() { id } else { &name })
        .detail(json!({
            "service": GITHUB,
            "scope": scope,
            "before": before.as_ref().map(as_json),
            "after": as_json(grant),
        })))
}

async fn clear(conn: &mut SqliteConnection, scope: &str, id: &str) -> Sql<u64> {
    let mut gone = 0;
    // The projects first: not every connection minds the reference.
    for table in ["service_grant_repos", "service_grants", "service_always"] {
        gone += sqlx::query(&format!(
            "DELETE FROM {table} WHERE service = ? AND scope = ? AND subject_id = ?"
        ))
        .bind(GITHUB)
        .bind(scope)
        .bind(id)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    }
    Ok(gone)
}

fn grant_arg(args: &Value) -> Result<Grant, AccessError> {
    let repos = match &args["repos"] {
        Value::Null => None,
        Value::Array(all) if (1..=REPOS_MAX).contains(&all.len()) => Some(
            all.iter()
                .map(|r| {
                    let name = r.as_str().and_then(words::repo_name);
                    name.map(|n| n.to_lowercase()).ok_or_else(|| {
                        invalid("A project on GitHub is written as owner/name.")
                    })
                })
                .collect::<Result<BTreeSet<_>, _>>()?,
        ),
        _ => return Err(invalid("Choose at least one project, or every project.")),
    };
    let ends_at = match &args["ends_at"] {
        Value::Null => None,
        v => Some(
            v.as_i64()
                .filter(|at| *at > now_ms())
                .ok_or_else(|| invalid("The end has to be later than now."))?,
        ),
    };
    Ok(Grant {
        level: level_arg(args)?,
        repos,
        ends_at,
        ask_deletes: args["ask_before_deleting"].as_bool().unwrap_or(false),
    })
}

async fn give(store: &AccessStore, ctx: &AccessCtx, args: &Value) -> Result<(), AccessError> {
    let (scope, id, _) = subject_arg(args)?;
    let grant = grant_arg(args)?;
    let rt = store.services();
    let _one = rt.one.lock().await;
    let mut conn = acquire(store).await?;
    let mut tx = begin(&mut conn).await?;
    let ev = put(store, &mut tx, ctx, scope, &id, &grant).await?;
    // Given with changes to what was asked for: that is answered by this.
    if let Some(ask) = args["ask_id"].as_str() {
        asks::given(store, &mut tx, ctx, ask, &id)
            .await
            .map_err(AccessError::internal)?;
    }
    commit(store, tx, &[&ev]).await?;
    rt.bump();
    Ok(())
}

/// All of it, or (with `repo` and `action`) one kind of change that needed no
/// more asking.
async fn end(store: &AccessStore, ctx: &AccessCtx, args: &Value) -> Result<(), AccessError> {
    let (scope, id, who) = subject_arg(args)?;
    let rt = store.services();
    let _one = rt.one.lock().await;
    let mut conn = acquire(store).await?;
    let mut tx = begin(&mut conn).await?;
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let name = name_of(store, &mut tx, scope, &id).await.map_err(bad)?;
    let mut ev = Event::by("service.access_ended", ctx)
        .subject_principal(who)
        .target(if name.is_empty() { &id } else { &name })
        .detail(json!({ "service": GITHUB, "scope": scope }));
    let gone = match (args["repo"].as_str(), args["action"].as_str()) {
        (Some(repo), Some(action)) => {
            ev = ev.detail(json!({ "always": words::of_action(action), "repo": repo }));
            sqlx::query(
                "DELETE FROM service_always WHERE service = ? AND scope = ? AND subject_id = ? \
                   AND repo = ? AND action = ?",
            )
            .bind(GITHUB)
            .bind(scope)
            .bind(&id)
            .bind(repo.to_lowercase())
            .bind(action)
            .execute(&mut *tx)
            .await
            .map_err(bad)?
            .rows_affected()
        }
        (None, None) => {
            let before = grant_of(&mut tx, scope, &id).await.map_err(bad)?;
            ev = ev.detail(json!({ "before": before.as_ref().map(as_json) }));
            clear(&mut tx, scope, &id).await.map_err(bad)?
        }
        _ => return Err(invalid("`repo` and `action` go together")),
    };
    if gone == 0 {
        return Err(AccessError::new(Code::NotFound, "There is nothing to end."));
    }
    commit(store, tx, &[&ev]).await?;
    rt.bump();
    Ok(())
}

// ─── the page ───────────────────────────────────────────────────────────────

async fn week(conn: &mut SqliteConnection, scope: &str, id: &str) -> Sql<(Value, Option<i64>)> {
    let row: (i64, i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(used), 0), COALESCE(SUM(asked), 0), COALESCE(SUM(refused), 0) \
         FROM service_days WHERE service = ? AND scope = ? AND subject_id = ? AND day > ?",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .bind(now_ms() / DAY - 7)
    .fetch_one(&mut *conn)
    .await?;
    let last: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(last_at) FROM service_days WHERE service = ? AND scope = ? AND \
           subject_id = ? AND used > 0",
    )
    .bind(GITHUB)
    .bind(scope)
    .bind(id)
    .fetch_one(conn)
    .await?;
    let week = json!({ "used": row.0, "asked": row.1, "refused": row.2 });
    Ok((week, last))
}

async fn look(store: &AccessStore, ctx: &AccessCtx, can_manage: bool) -> Sql<Value> {
    let me = ctx.principal_id.to_string();
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    type Row = (String, String, i64, String, i64, String, i64);
    let key: Option<Row> = sqlx::query_as(
        "SELECT account, last4, added_at, added_by, tested_at, state, state_at \
         FROM services WHERE service = ?",
    )
    .bind(GITHUB)
    .fetch_optional(&mut *conn)
    .await?;
    let key = match key {
        None => Value::Null,
        // Others see that there is one, and not whose.
        Some((.., state, state_at)) if !can_manage => {
            json!({ "state": state, "state_at": state_at })
        }
        Some((account, last4, added_at, added_by, tested_at, state, state_at)) => json!({
            "account": account,
            "last4": last4,
            "added_at": added_at,
            "added_by": username(store, conn, &added_by).await?,
            "tested_at": tested_at,
            "state": state,
            "state_at": state_at,
        }),
    };
    let mine = right(store, conn, &me, None).await?.person;

    // Those of other people are for the owner.
    let only = (!can_manage).then_some(me.as_str());
    let ids: Vec<(String, String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT g.scope, g.subject_id, g.given_at, g.ends_at FROM service_grants g \
           JOIN accounts a ON a.principal_id = CASE g.scope WHEN 'agent' \
             THEN substr(g.subject_id, 1, instr(g.subject_id, '/') - 1) ELSE g.subject_id END \
         WHERE g.service = ?1 AND a.disabled_at IS NULL AND (?2 IS NULL OR a.principal_id = ?2) \
         ORDER BY a.username, g.scope DESC, g.name",
    )
    .bind(GITHUB)
    .bind(only)
    .fetch_all(&mut *conn)
    .await?;
    let mut grants = Vec::new();
    for (scope, id, given_at, ends_at) in ids {
        let name = name_of(store, conn, &scope, &id).await?;
        let (week, last) = week(conn, &scope, &id).await?;
        let grant = grant_of(conn, &scope, &id).await?;
        let who = id.split('/').next().unwrap_or_default();
        // What its person may do is the most it can be.
        let person = right(store, conn, who, None).await?.person;
        let mut line = match &grant {
            Some(g) => as_json(g),
            None => json!({ "level": null, "repos": [], "ends_at": ends_at }),
        };
        line["scope"] = json!(scope);
        line["subject_id"] = json!(id);
        line["person_id"] = json!(who);
        line["name"] = json!(name);
        line["given_at"] = json!(given_at);
        line["ended"] = json!(grant.is_none());
        line["person_level"] = json!(person.map(|p| p.level.as_str()));
        line["week"] = week;
        line["last_used_at"] = json!(last);
        grants.push(line);
    }
    let rules: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT scope, subject_id, repo, action FROM service_always WHERE service = ?1 AND \
           (?2 IS NULL OR subject_id = ?2 OR substr(subject_id, 1, length(?2) + 1) = ?2 || '/') \
         ORDER BY subject_id, repo, action",
    )
    .bind(GITHUB)
    .bind(only)
    .fetch_all(&mut *conn)
    .await?;
    let mut always = Vec::new();
    for (scope, id, repo, action) in rules {
        always.push(json!({
            "name": name_of(store, conn, &scope, &id).await?,
            "words": words::of_action(&action),
            "scope": scope,
            "subject_id": id,
            "repo": repo,
            "action": action,
        }));
    }

    let mut people = Vec::new();
    let mut agents = Vec::new();
    if can_manage {
        let owner = owners(store, conn).await?;
        let all: Vec<(String, String)> = sqlx::query_as(
            "SELECT principal_id, username FROM accounts WHERE disabled_at IS NULL \
             ORDER BY username",
        )
        .fetch_all(&mut *conn)
        .await?;
        for id in known(conn).await? {
            let person = id.split('/').next().unwrap_or_default().to_string();
            if all.iter().any(|(p, _)| *p == person) {
                let name = name_of(store, conn, AGENT, &id).await?;
                agents.push(json!({ "id": id, "name": name, "person_id": person }));
            }
        }
        for (id, name) in all {
            let owner = owner.contains(&id);
            people.push(json!({ "id": id, "name": name, "owner": owner }));
        }
    }
    let asks = asks::all(store, conn, &me, can_manage).await?;
    Ok(json!({
        "available": true,
        "can_manage": can_manage,
        "key": key,
        "me": mine.as_ref().map(as_json),
        "grants": grants,
        "always": always,
        "people": people,
        "agents": agents,
        "asks": asks,
    }))
}

#[cfg(test)]
pub(crate) mod tests;
