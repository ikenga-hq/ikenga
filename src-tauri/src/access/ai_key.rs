//! A key for everyone, on a server with accounts: one for each service there
//! is (`shared::ai_provider`), who may use it, and the passes their runs
//! reach it with.
//!
//! * **The key** is the broker's alone. It is sealed beside the server's
//!   other secrets ([`Vault`]) and added to a request by [`gateway`], on its
//!   way out. No answer, error, log line or audit entry has more of it than
//!   the last four characters, and no person's process gets any of it.
//! * **A pass** is what a run gets instead ([`account`], `super::passes`). It
//!   ends with the run, with the process that started it, and when the key or
//!   who may use it changes.
//! * **Who may change any of this.** The owner, at admin strength, exactly
//!   as for spending limits ([`authorize`]). Everybody chooses for
//!   themselves what their own runs use.
//! * **What it costs** is worked out by the gateway for each request, and
//!   the spending limits are looked at before each one
//!   (`super::spending::before_request`).

pub mod gateway;
mod meter;
pub mod prices;
mod provider;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};
use tokio::sync::watch;
use zeroize::Zeroizing;

use super::audit::Event;
use super::devices::audit_err;
use super::passes::{lock, random, Pass, Passes};
use super::rpc::Env;
use super::spending::{
    agent_name, agent_ok, has_default_limit, now_ms, text_ok, username, For, Sql, AGENT, PERSON,
};
use super::store::{AccessStore, StoreTier};
use super::{AccessCtx, AccessError, Cap, Code};
use crate::server::shared::ai_account::{Account, Gateway, Need};
use crate::server::shared::ai_provider::Provider;
use crate::server::shared::spending::Answer;

const NAME_MAX: usize = 80;

// ─── the key ────────────────────────────────────────────────────────────────

/// An API key. It never prints itself, and is wiped when it is dropped.
#[derive(Clone)]
pub struct Key(Arc<Zeroizing<String>>);

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Key(…)")
    }
}

impl Key {
    /// One that was taken before.
    pub(super) fn saved(text: String) -> Self {
        Self(Arc::new(Zeroizing::new(text)))
    }

    pub fn last4(&self) -> &str {
        self.0.get(self.0.len().saturating_sub(4)..).unwrap_or("")
    }

    /// For the header it is sent in, and the vault.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

/// Where the keys are kept, each by its `key_id`.
pub trait Vault: Send + Sync {
    fn put<'a>(&'a self, id: &'a str, key: &'a Key) -> BoxFuture<'a, anyhow::Result<()>>;
    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, anyhow::Result<Option<String>>>;
    /// Erase every other one.
    fn keep_only<'a>(&'a self, ids: &'a [String]) -> BoxFuture<'a, anyhow::Result<()>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Working,
    /// The service turned the key down.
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

// ─── in memory ──────────────────────────────────────────────────────────────

struct Home {
    vault: Arc<dyn Vault>,
    upstream: gateway::Upstream,
    /// Where the runs reach the gateway.
    base_url: String,
}

/// The part of this that isn't in the database.
pub struct Runtime {
    /// `None`: there is no gateway, so nothing can be shared.
    home: OnceLock<Home>,
    /// One change at a time.
    one: tokio::sync::Mutex<()>,
    passes: Passes,
    /// The keys in use and the state each was last seen in, by `key_id`.
    keys: Mutex<HashMap<String, Key>>,
    seen: Mutex<HashMap<String, State>>,
    changed: watch::Sender<u64>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            home: OnceLock::new(),
            one: tokio::sync::Mutex::new(()),
            passes: Passes::new("ikr"),
            keys: Mutex::default(),
            seen: Mutex::default(),
            changed: watch::channel(0).0,
        }
    }
}

impl Runtime {
    pub(super) fn bump(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    /// Moves when the key, its state or who may use it changed.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub fn version(&self) -> u64 {
        *self.changed.borrow()
    }

    fn end_where(&self, over: impl Fn(&Pass) -> bool) {
        self.passes.end_where(over);
    }

    pub fn run_over(&self, who: &str, run: &str) {
        self.passes.run_over(who, run);
    }

    /// A process ended: nothing it started is still running.
    pub fn gone(&self, who: &str, from: &str) {
        self.passes.gone(who, from);
    }

    async fn key(&self, id: &str) -> anyhow::Result<Key> {
        if let Some(key) = lock(&self.keys).get(id) {
            return Ok(key.clone());
        }
        let home = self
            .home
            .get()
            .ok_or_else(|| anyhow::anyhow!("no gateway"))?;
        let text = home.vault.get(id).await?;
        let key = Key::saved(text.ok_or_else(|| anyhow::anyhow!("the saved key is missing"))?);
        lock(&self.keys).insert(id.to_string(), key.clone());
        Ok(key)
    }

    /// Those that aren't used any more.
    fn drop_keys_but(&self, ids: &[String]) {
        lock(&self.keys).retain(|id, _| ids.contains(id));
        lock(&self.seen).retain(|id, _| ids.contains(id));
    }
}

async fn key_ids(store: &AccessStore) -> Sql<Vec<String>> {
    sqlx::query_scalar("SELECT key_id FROM ai_key")
        .fetch_all(store.pool())
        .await
}

/// Before anything else may use the store: which keys are kept, and what the
/// last run of the server left behind.
async fn open_home(store: &AccessStore, home: Home) -> anyhow::Result<()> {
    super::spending::count_cut_off(store).await?;
    let ids = key_ids(store).await?;
    if let Err(e) = home.vault.keep_only(&ids).await {
        tracing::warn!("shared key: couldn't look through the saved keys: {e:#}");
    }
    let _ = store.ai_key().home.set(home);
    Ok(())
}

/// What a request showed about the key. Written down only when it is news.
async fn key_is(store: &AccessStore, key_id: &str, state: State) {
    let rt = store.ai_key();
    if lock(&rt.seen).get(key_id) == Some(&state) {
        return;
    }
    let done = sqlx::query(
        "UPDATE ai_key SET state = ?1, state_at = ?2 WHERE key_id = ?3 AND state <> ?1",
    )
    .bind(state.as_str())
    .bind(now_ms())
    .bind(key_id)
    .execute(store.pool())
    .await;
    match done {
        Ok(done) => {
            lock(&rt.seen).insert(key_id.to_string(), state);
            if done.rows_affected() > 0 {
                rt.bump();
            }
        }
        Err(e) => tracing::warn!("shared key: {e}"),
    }
}

// ─── who may use it ─────────────────────────────────────────────────────────

/// The id of a service's shared key, if this person, or this agent of theirs,
/// may use it. An agent has to be chosen itself: that its person is isn't enough.
async fn may_use(
    conn: &mut SqliteConnection,
    provider: Provider,
    who: &str,
    agent: Option<&str>,
) -> Sql<Option<String>> {
    let (scope, subject) = match agent {
        Some(seat) => (AGENT, format!("{who}/{seat}")),
        None => (PERSON, who.to_string()),
    };
    if agent.is_some() && super::agents::is_stopped(conn, &subject).await? {
        return Ok(None);
    }
    sqlx::query_scalar(
        "SELECT key_id FROM ai_key WHERE provider = ?4 AND \
           EXISTS (SELECT 1 FROM accounts WHERE principal_id = ?1 AND disabled_at IS NULL) \
           AND (use_kind = 'everyone' OR EXISTS \
             (SELECT 1 FROM ai_key_users WHERE provider = ?4 AND scope = ?2 AND subject_id = ?3))",
    )
    .bind(who)
    .bind(scope)
    .bind(subject)
    .bind(provider.as_str())
    .fetch_optional(conn)
    .await
}

/// Whether everyone may use a key and no limit for everybody is left, which
/// isn't let happen: whoever is new would spend without one.
pub(super) async fn needs_default_limit(conn: &mut SqliteConnection) -> Sql<bool> {
    let all: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_key WHERE use_kind = 'everyone'")
        .fetch_one(&mut *conn)
        .await?;
    Ok(all > 0 && !has_default_limit(conn).await?)
}

async fn chosen_default(
    conn: &mut SqliteConnection,
    provider: Provider,
    who: &str,
) -> Sql<Option<Account>> {
    let account: Option<String> = sqlx::query_scalar(
        "SELECT account FROM ai_account_defaults WHERE principal_id = ? AND provider = ?",
    )
    .bind(who)
    .bind(provider.as_str())
    .fetch_optional(conn)
    .await?;
    Ok(account.as_deref().and_then(Account::parse))
}

fn none_shared(p: Provider) -> String {
    format!(
        "No {} key is shared on this server now. Choose your own {} sign-in instead.",
        p.key(),
        p.program()
    )
}

/// Which account a run uses, and a pass if it needs one. It is what was asked
/// for, or a refusal: a run never moves to the other account by itself. Only
/// where nothing was asked for does the person's default decide.
pub(super) async fn account(
    store: &AccessStore,
    from: &str,
    whose: For,
    provider: Provider,
    wanted: Option<Account>,
    need: Need,
) -> Sql<Answer> {
    let no = |message: String| Ok(Answer::NoAccount { message });
    if !text_ok(&whose.run, 256) || !text_ok(&whose.session, 256) || !agent_ok(whose.agent.as_ref())
    {
        return no(format!(
            "Ikenga couldn't tell which {} account this uses.",
            provider.program()
        ));
    }
    {
        let mut conn = store.pool().acquire().await?;
        let agent = whose.agent.as_ref();
        if let Some(why) = super::agents::why_stopped(store, &mut conn, &whose.who, agent).await? {
            return no(why);
        }
    }
    if wanted == Some(Account::Own) {
        return Ok(Answer::OwnAccount);
    }
    let rt = store.ai_key();
    let home = rt.home.get();
    let Some(home) = home.filter(|_| store.meta().tier == StoreTier::T1) else {
        return match wanted {
            None => Ok(Answer::OwnAccount),
            Some(_) => no(none_shared(provider)),
        };
    };
    let mut conn = store.pool().acquire().await?;
    let seat = whose.agent.as_ref().map(|a| a.id.as_str());
    let key = may_use(&mut conn, provider, &whose.who, seat).await?;
    if wanted.is_none()
        && (key.is_none()
            || chosen_default(&mut conn, provider, &whose.who).await? == Some(Account::Own))
    {
        return Ok(Answer::OwnAccount);
    }
    let Some(key) = key else {
        let any: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_key WHERE provider = ?")
            .bind(provider.as_str())
            .fetch_one(&mut *conn)
            .await?;
        let with = match &whose.agent {
            _ if any == 0 => return no(none_shared(provider)),
            Some(a) => a.name.as_str(),
            None => "you",
        };
        return no(format!(
            "The shared {} key isn't shared with {with}. The owner can change that, or choose \
             your own {} sign-in instead.",
            provider.key(),
            provider.program()
        ));
    };
    if need == Need::Answer || (need == Need::Kept && rt.passes.has(&whose, &key)) {
        return Ok(Answer::SharedKey { gateway: None });
    }
    match rt.passes.give(whose, from, key) {
        Some(pass) => Ok(Answer::SharedKey {
            gateway: Some(Gateway {
                provider,
                base_url: provider::address(provider, &home.base_url),
                pass,
            }),
        }),
        None => no(format!(
            "Too many runs use the shared {} key at once.",
            provider.key()
        )),
    }
}

/// Whose key a pass may be used with for one more request, if it may.
async fn still_may(store: &AccessStore, pass: &Pass) -> Sql<Option<Provider>> {
    let mut conn = store.pool().acquire().await?;
    let seat = pass.whose.agent.as_ref().map(|a| a.id.as_str());
    let of: Option<String> = sqlx::query_scalar("SELECT provider FROM ai_key WHERE key_id = ?")
        .bind(&pass.key_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(of) = of.as_deref().and_then(Provider::parse) else {
        return Ok(None);
    };
    let key = may_use(&mut conn, of, &pass.whose.who, seat).await?;
    Ok((key.as_deref() == Some(&pass.key_id) && !*pass.ended.borrow()).then_some(of))
}

/// End the passes of everybody who may not use their key any more.
async fn look_again(store: &AccessStore) {
    for pass in store.ai_key().passes.all() {
        // Not being able to tell is no leave to go on.
        if !matches!(still_may(store, &pass).await, Ok(Some(_))) {
            store.ai_key().end_where(|p| p.id == pass.id);
        }
    }
}

/// `who`'s access ended. They and their agents are chosen no more, also when
/// they come back: whether they may use a key then is asked anew.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn forget(conn: &mut SqliteConnection, who: &str) -> Sql<()> {
    sqlx::query(
        "DELETE FROM ai_key_users WHERE (scope = 'person' AND subject_id = ?1) \
           OR (scope = 'agent' AND substr(subject_id, 1, length(?1) + 1) = ?1 || '/')",
    )
    .bind(who)
    .execute(conn)
    .await?;
    Ok(())
}

/// Once that is so: nothing of theirs goes on with a pass it has.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn let_go(store: &AccessStore, who: &str) {
    let rt = store.ai_key();
    rt.end_where(|p| p.whose.who == who);
    rt.bump();
}

/// Nothing this agent runs goes on with a pass it has.
pub(super) fn stop_agent(store: &AccessStore, who: &str, seat: &str) {
    store.ai_key().end_where(|p| p.whose.is(who, seat));
}

// ─── the commands ───────────────────────────────────────────────────────────

fn own_account(ctx: &AccessCtx) -> Result<(), AccessError> {
    super::spending::own_account(ctx)
        .map_err(|_| AccessError::new(Code::Forbidden, "AI accounts are only for your own account"))
}

/// Who may share a key and change it: whoever may set spending limits.
fn authorize(env: &Env<'_>, ctx: &AccessCtx) -> Result<(), AccessError> {
    own_account(ctx)?;
    match env.tier {
        StoreTier::T1 if !env.principal.is_admin => Err(AccessError::new(
            Code::Forbidden,
            "only the owner can change a shared key",
        )),
        _ if !ctx.admin_strength => Err(AccessError::forbidden_admin()),
        _ => Ok(()),
    }
}

fn invalid(message: &str) -> AccessError {
    AccessError::new(Code::InvalidRequest, message)
}

/// Who a key is shared with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Use {
    Everyone,
    Chosen {
        people: Vec<String>,
        agents: Vec<String>,
    },
}

impl Use {
    fn read(v: &Value) -> Result<Self, AccessError> {
        let ids = |k: &str| -> Result<Vec<String>, AccessError> {
            let wrong = || invalid("`use` must list ids of people and agents");
            let all = v[k].as_array().filter(|a| a.len() <= 10_000);
            let mut ids = all
                .ok_or_else(wrong)?
                .iter()
                .map(|id| {
                    id.as_str()
                        .filter(|id| text_ok(id, 256))
                        .map(str::to_string)
                        .ok_or_else(wrong)
                })
                .collect::<Result<Vec<_>, _>>()?;
            ids.sort();
            ids.dedup();
            Ok(ids)
        };
        match v["kind"].as_str() {
            Some("everyone") => Ok(Use::Everyone),
            Some("chosen") => {
                let (people, agents) = (ids("people")?, ids("agents")?);
                if people.is_empty() && agents.is_empty() {
                    return Err(invalid("Choose at least one person or agent."));
                }
                Ok(Use::Chosen { people, agents })
            }
            _ => Err(invalid("`use.kind` must be everyone or chosen")),
        }
    }

    const fn kind(&self) -> &'static str {
        match self {
            Use::Everyone => "everyone",
            Use::Chosen { .. } => "chosen",
        }
    }
}

fn name_of(v: &Value) -> Result<String, AccessError> {
    let name = v.as_str().unwrap_or_default().trim();
    if name.is_empty() || name.chars().count() > NAME_MAX || name.chars().any(char::is_control) {
        return Err(invalid("The name must have between 1 and 80 characters."));
    }
    // Somebody pastes the key into the wrong box, and the name is for
    // everybody to see.
    if provider::has_a_key(name) {
        return Err(invalid("The name can't have a key in it."));
    }
    Ok(name.to_string())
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
        .and_then(|s| Some((s, s.ai_key().home.get()?)));
    let Some((store, home)) = home else {
        own_account(ctx)?;
        return match cmd {
            "ai_accounts" => Ok(not_here()),
            _ => Err(AccessError::new(
                Code::RequiresT1,
                "A key can only be shared on a server where everybody has their own account.",
            )),
        };
    };
    match cmd {
        "ai_accounts" => {}
        "ai_key_test" => {
            authorize(env, ctx)?;
            let provider = provider_arg(args)?;
            let tested = match key_arg(provider, args) {
                Ok(key) => test(home, provider, &key).await.map(|()| key),
                Err(e) => Err(e),
            };
            return Ok(match tested {
                Ok(key) => json!({ "ok": true, "last4": key.last4() }),
                Err(e) if e.code == Code::InvalidRequest => return Err(e),
                Err(e) => json!({
                    "ok": false, "reason": e.code.as_str(), "message": e.message,
                }),
            });
        }
        "ai_key_share" => {
            authorize(env, ctx)?;
            share(store, home, ctx, args).await?;
        }
        "ai_key_change" => {
            authorize(env, ctx)?;
            change(store, ctx, args).await?;
        }
        "ai_key_stop" => {
            authorize(env, ctx)?;
            stop(store, home, ctx, args).await?;
        }
        "ai_account_default" => {
            own_account(ctx)?;
            // What a run uses is for somebody who may start one.
            if !ctx.has(Cap::Dispatch) && !ctx.admin_strength {
                return Err(AccessError::missing(super::CapSet::of(&[Cap::Dispatch])));
            }
            set_default(store, ctx, args).await?;
        }
        other => {
            return Err(AccessError::new(
                Code::NotFound,
                format!("no access command `{other}`"),
            ))
        }
    }
    own_account(ctx)?;
    look(store, ctx, authorize(env, ctx).is_ok())
        .await
        .map_err(AccessError::internal)
}

/// Where there is nothing to share.
pub fn not_here() -> Value {
    let each = Provider::ALL.map(|p| {
        let one = json!({
            "shared": null, "me": { "default": "own", "may_use_shared": false },
        });
        (p.as_str().to_string(), one)
    });
    json!({
        "available": false,
        "can_manage": false,
        "providers": serde_json::Map::from_iter(each),
        "people": [],
        "agents": [],
    })
}

/// Which service's key it is about. Not said: Claude's.
fn provider_arg(args: &Value) -> Result<Provider, AccessError> {
    match &args["provider"] {
        Value::Null => Ok(Provider::default()),
        v => v
            .as_str()
            .and_then(Provider::parse)
            .ok_or_else(|| invalid("`provider` must be anthropic, openai or openrouter")),
    }
}

fn key_arg(provider: Provider, args: &Value) -> Result<Key, AccessError> {
    let text = args["key"].as_str();
    provider::read_key(provider, text.ok_or_else(|| invalid("`key` is required"))?)
}

/// Ask the service for something that costs nothing.
async fn test(home: &Home, provider: Provider, key: &Key) -> Result<(), AccessError> {
    let tried = home.upstream.try_key(provider, key).await;
    provider::not_taken(provider, tried).map_or(Ok(()), Err)
}

async fn begin(
    conn: &mut SqliteConnection,
) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>, AccessError> {
    conn.begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(AccessError::internal)
}

/// Set who may use it, once that makes sense.
async fn put_use(
    conn: &mut SqliteConnection,
    provider: Provider,
    wanted: &Use,
) -> Result<(), AccessError> {
    sqlx::query("DELETE FROM ai_key_users WHERE provider = ?")
        .bind(provider.as_str())
        .execute(&mut *conn)
        .await
        .map_err(AccessError::internal)?;
    let (people, agents) = match wanted {
        Use::Everyone => {
            if !has_default_limit(conn)
                .await
                .map_err(AccessError::internal)?
            {
                return Err(AccessError::new(
                    Code::LimitNeeded,
                    "Set a spending limit for everybody first, for people or for agents. Then \
                     the key can be shared with everyone.",
                ));
            }
            return Ok(());
        }
        Use::Chosen { people, agents } => (people, agents),
    };
    let each = people.iter().map(|p| (PERSON, p, p.as_str()));
    let each = each.chain(agents.iter().map(|a| {
        let person = a.split_once('/').filter(|(_, seat)| !seat.is_empty());
        (AGENT, a, person.map_or("", |(person, _)| person))
    }));
    for (scope, id, person) in each {
        let known: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM accounts WHERE principal_id = ?")
            .bind(person)
            .fetch_one(&mut *conn)
            .await
            .map_err(AccessError::internal)?;
        if known == 0 {
            return Err(AccessError::new(Code::NotFound, "nobody has that id"));
        }
        sqlx::query("INSERT INTO ai_key_users (provider, scope, subject_id) VALUES (?, ?, ?)")
            .bind(provider.as_str())
            .bind(scope)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(AccessError::internal)?;
    }
    Ok(())
}

/// Write down that `kind` was done, and make everything in `tx` so.
async fn commit(
    store: &AccessStore,
    mut tx: sqlx::Transaction<'_, sqlx::Sqlite>,
    ctx: &AccessCtx,
    kind: &'static str,
    provider: Provider,
    name: &str,
    last4: &str,
) -> Result<(), AccessError> {
    let ev = Event::by(kind, ctx)
        .target(name)
        .detail(json!({ "provider": provider, "name": name, "last4": last4 }));
    let head = store
        .chain()
        .append(&mut tx, &ev)
        .await
        .map_err(audit_err)?;
    tx.commit().await.map_err(AccessError::internal)?;
    store.chain().committed(head);
    Ok(())
}

/// Share a key, in place of the same service's that is shared now if there is
/// one.
async fn share(
    store: &AccessStore,
    home: &Home,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let name = name_of(&args["name"])?;
    let wanted = Use::read(&args["use"])?;
    let provider = provider_arg(args)?;
    let key = key_arg(provider, args)?;
    let rt = store.ai_key();
    let _one = rt.one.lock().await;
    let acquire = || async {
        let conn = store.pool().acquire().await;
        conn.map_err(AccessError::internal)
    };
    {
        // Whatever is wrong with this is said before the key is sent anywhere.
        let mut conn = acquire().await?;
        let mut tx = begin(&mut conn).await?;
        put_use(&mut tx, provider, &wanted).await?;
        tx.rollback().await.map_err(AccessError::internal)?;
    }
    test(home, provider, &key).await?;
    let tested_at = now_ms();
    let id = format!("key-{}", random(16));
    home.vault
        .put(&id, &key)
        .await
        .map_err(AccessError::internal)?;

    let written = async {
        let mut conn = acquire().await?;
        let mut tx = begin(&mut conn).await?;
        put_use(&mut tx, provider, &wanted).await?;
        let old = sqlx::query("DELETE FROM ai_key WHERE provider = ?")
            .bind(provider.as_str())
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?
            .rows_affected();
        sqlx::query(
            "INSERT INTO ai_key (provider, key_id, name, last4, added_at, tested_at, use_kind, state, \
               state_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'working', ?)",
        )
        .bind(provider.as_str())
        .bind(&id)
        .bind(&name)
        .bind(key.last4())
        .bind(tested_at)
        .bind(tested_at)
        .bind(wanted.kind())
        .bind(tested_at)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
        let kind = if old > 0 {
            "ai_key.replaced"
        } else {
            "ai_key.shared"
        };
        commit(store, tx, ctx, kind, provider, &name, key.last4()).await
    };
    let written = written.await;
    if written.is_ok() {
        lock(&rt.keys).insert(id.clone(), key);
        // A pass is for the key it was given for.
        look_again(store).await;
        rt.bump();
    }
    // The one that isn't used now, whichever that is.
    let erased = match key_ids(store).await {
        Ok(kept) => {
            rt.drop_keys_but(&kept);
            home.vault.keep_only(&kept).await
        }
        Err(e) => Err(e.into()),
    };
    if let Err(e) = erased {
        tracing::warn!("shared key: an old key is erased at the next start: {e:#}");
    }
    written
}

async fn change(store: &AccessStore, ctx: &AccessCtx, args: &Value) -> Result<(), AccessError> {
    let name = match &args["name"] {
        Value::Null => None,
        v => Some(name_of(v)?),
    };
    let wanted = match &args["use"] {
        Value::Null => None,
        v => Some(Use::read(v)?),
    };
    let provider = provider_arg(args)?;
    let rt = store.ai_key();
    let _one = rt.one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let Some((now, last4)) = shared_now(&mut conn, provider).await? else {
        return Err(nothing_shared());
    };
    let name = name.unwrap_or(now);
    let mut tx = begin(&mut conn).await?;
    if let Some(wanted) = &wanted {
        put_use(&mut tx, provider, wanted).await?;
    }
    sqlx::query("UPDATE ai_key SET name = ?, use_kind = COALESCE(?, use_kind) WHERE provider = ?")
        .bind(&name)
        .bind(wanted.as_ref().map(Use::kind))
        .bind(provider.as_str())
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
    commit(store, tx, ctx, "ai_key.changed", provider, &name, &last4).await?;
    drop(conn);
    look_again(store).await;
    rt.bump();
    Ok(())
}

async fn stop(
    store: &AccessStore,
    home: &Home,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let provider = provider_arg(args)?;
    let rt = store.ai_key();
    let _one = rt.one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let Some((name, last4)) = shared_now(&mut conn, provider).await? else {
        return Err(nothing_shared());
    };
    let mut tx = begin(&mut conn).await?;
    for table in ["ai_key", "ai_key_users"] {
        sqlx::query(&format!("DELETE FROM {table} WHERE provider = ?"))
            .bind(provider.as_str())
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?;
    }
    commit(store, tx, ctx, "ai_key.stopped", provider, &name, &last4).await?;
    drop(conn);
    look_again(store).await;
    rt.bump();
    let erased = match key_ids(store).await {
        Ok(kept) => {
            rt.drop_keys_but(&kept);
            home.vault.keep_only(&kept).await
        }
        Err(e) => Err(e.into()),
    };
    erased.map_err(|e| {
        tracing::error!("shared key: couldn't erase it: {e:#}");
        AccessError::new(
            Code::Internal,
            format!(
                "Sharing has stopped, but the saved key couldn't be erased from this server. \
                 That is tried again when the server starts. To be sure, delete the key in {}.",
                provider.console()
            ),
        )
    })
}

async fn shared_now(
    conn: &mut SqliteConnection,
    provider: Provider,
) -> Result<Option<(String, String)>, AccessError> {
    sqlx::query_as("SELECT name, last4 FROM ai_key WHERE provider = ?")
        .bind(provider.as_str())
        .fetch_optional(conn)
        .await
        .map_err(AccessError::internal)
}

fn nothing_shared() -> AccessError {
    AccessError::new(Code::NotFound, "No key is shared.")
}

async fn set_default(
    store: &AccessStore,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let account = args["account"]
        .as_str()
        .and_then(Account::parse)
        .ok_or_else(|| invalid("`account` must be shared or own"))?;
    let provider = provider_arg(args)?;
    let me = ctx.principal_id.to_string();
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    if account == Account::Shared
        && may_use(&mut conn, provider, &me, None)
            .await
            .map_err(AccessError::internal)?
            .is_none()
    {
        return Err(AccessError::new(
            Code::Forbidden,
            format!("No {} key is shared with you.", provider.key()),
        ));
    }
    sqlx::query(
        "INSERT INTO ai_account_defaults (principal_id, provider, account) VALUES (?, ?, ?) \
         ON CONFLICT (principal_id, provider) DO UPDATE SET account = excluded.account",
    )
    .bind(&me)
    .bind(provider.as_str())
    .bind(account.as_str())
    .execute(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    store.ai_key().bump();
    Ok(())
}

/// One service's key, as `me` may see it, and what their own runs use.
async fn look_at(
    conn: &mut SqliteConnection,
    provider: Provider,
    me: &str,
    can_manage: bool,
) -> Sql<Value> {
    let mine = may_use(conn, provider, me, None).await?.is_some();
    let default = match chosen_default(conn, provider, me).await? {
        Some(Account::Own) => Account::Own,
        _ if mine => Account::Shared,
        _ => Account::Own,
    };
    let only = (!can_manage).then_some(me);

    type Row = (String, String, i64, i64, String, String, i64);
    let row: Option<Row> = sqlx::query_as(
        "SELECT name, last4, added_at, tested_at, use_kind, state, state_at FROM ai_key \
         WHERE provider = ?",
    )
    .bind(provider.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    // Somebody else sees it only while they may use it, and of who else may,
    // nothing.
    let users: Vec<(String, String)> = sqlx::query_as(
        "SELECT u.scope, u.subject_id FROM ai_key_users u JOIN accounts a ON a.principal_id = \
           CASE u.scope WHEN 'agent' THEN substr(u.subject_id, 1, instr(u.subject_id, '/') - 1) \
           ELSE u.subject_id END \
         WHERE a.disabled_at IS NULL AND (?1 IS NULL OR a.principal_id = ?1) AND u.provider = ?2 \
         ORDER BY u.subject_id",
    )
    .bind(only)
    .bind(provider.as_str())
    .fetch_all(&mut *conn)
    .await?;
    let ids = |scope: &str| -> Vec<String> {
        let of = users.iter().filter(|(s, _)| s == scope);
        of.map(|(_, id)| id.clone()).collect()
    };
    let shared = row.filter(|_| can_manage || mine).map(
        |(name, last4, added_at, tested_at, kind, state, state_at)| {
            let used_by = match kind.as_str() {
                "everyone" => Use::Everyone,
                _ => Use::Chosen {
                    people: ids(PERSON),
                    agents: ids(AGENT),
                },
            };
            json!({
                "name": name,
                "last4": last4,
                "added_at": added_at,
                "tested_at": tested_at,
                "use": used_by,
                "state": state,
                "state_at": state_at,
            })
        },
    );
    Ok(json!({
        "shared": shared,
        "me": { "default": default.as_str(), "may_use_shared": mine },
    }))
}

async fn look(store: &AccessStore, ctx: &AccessCtx, can_manage: bool) -> Sql<Value> {
    let me = ctx.principal_id.to_string();
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    let mut providers = serde_json::Map::new();
    for p in Provider::ALL {
        let one = look_at(conn, p, &me, can_manage).await?;
        providers.insert(p.as_str().into(), one);
    }

    let mut people = Vec::new();
    let mut agents = Vec::new();
    if can_manage {
        let all: Vec<String> = sqlx::query_scalar(
            "SELECT principal_id FROM accounts WHERE disabled_at IS NULL ORDER BY username",
        )
        .fetch_all(&mut *conn)
        .await?;
        for id in &all {
            let name = username(store, conn, id).await?.unwrap_or_default();
            people.push(json!({ "id": id, "name": name }));
        }
        for id in super::agents::known(conn).await? {
            let person = id.split('/').next().unwrap_or_default().to_string();
            if all.contains(&person) {
                let name = agent_name(conn, &id).await?.unwrap_or_default();
                agents.push(json!({ "id": id, "name": name, "person_id": person }));
            }
        }
    }
    Ok(json!({
        "available": true,
        "can_manage": can_manage,
        "providers": providers,
        "people": people,
        "agents": agents,
    }))
}

#[cfg(test)]
pub(crate) mod tests;
