//! One Claude Console key for everyone, on a server with accounts: who may
//! use it, and the passes their runs reach it with.
//!
//! * **The key** is the broker's alone. It is sealed beside the server's
//!   other secrets ([`Vault`]) and added to a request by [`gateway`], on its
//!   way out. No answer, error, log line or audit entry has more of it than
//!   the last four characters, and no person's process gets any of it.
//! * **A pass** is what a run gets instead: a long random number that the
//!   gateway takes for one run of one person or agent ([`account`]). Every
//!   program on the computer can reach the gateway, so the pass is all that
//!   tells one from another. It ends with the run, with the process that
//!   started it, and when the key or who may use it changes.
//! * **Who may change any of this.** The owner, at admin strength, exactly
//!   as for spending limits ([`authorize`]). Everybody chooses for
//!   themselves what their own runs use.
//! * **What it costs** is worked out by the gateway for each request, and
//!   the spending limits are looked at before each one
//!   (`super::spending::before_request`).

pub mod gateway;
mod meter;
pub mod prices;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::future::BoxFuture;
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{Connection, SqliteConnection};
use tokio::sync::watch;
use zeroize::Zeroizing;

use super::audit::Event;
use super::devices::audit_err;
use super::rpc::Env;
use super::spending::{
    agent_name, agent_ok, has_default_limit, now_ms, text_ok, username, For, Sql, AGENT, PERSON,
};
use super::store::{AccessStore, StoreTier};
use super::{AccessCtx, AccessError, Cap, Code};
use crate::server::shared::ai_account::{Account, Gateway, Need};
use crate::server::shared::spending::Answer;

const NAME_MAX: usize = 80;
/// More runs than anybody has at once.
const PASSES_EACH: usize = 1_000;

// ─── the key ────────────────────────────────────────────────────────────────

/// A Console key. It never prints itself, and is wiped when it is dropped.
#[derive(Clone)]
pub struct Key(Arc<Zeroizing<String>>);

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Key(…)")
    }
}

/// Why a key isn't taken. The code is the `reason` that `ai_key_test` gives.
type NotTaken = AccessError;

impl Key {
    /// Only a Console key gets further than this: anything else is refused
    /// before it is sent or saved.
    pub fn read(text: &str) -> Result<Self, NotTaken> {
        let text = text.trim();
        let no = |code, message: &str| Err(AccessError::new(code, message));
        if text.starts_with("sk-ant-oat") || text.starts_with("sk-ant-ort") {
            return no(
                Code::SubscriptionToken,
                "This is a sign-in to somebody's own Claude plan, which is only for that person. \
                 To share, use an API key from the Claude Console.",
            );
        }
        if text.starts_with("sk-ant-admin") {
            return no(
                Code::AdminKey,
                "This is an admin key. It manages a Claude Console organization and can't run \
                 Claude. Use an ordinary API key.",
            );
        }
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        if !text.starts_with("sk-ant-api")
            || !(32..=512).contains(&text.len())
            || !text.chars().all(plain)
        {
            return no(
                Code::NotAKey,
                "This doesn't look like an API key from the Claude Console. Those start with \
                 sk-ant-api.",
            );
        }
        Ok(Self(Arc::new(Zeroizing::new(text.to_string()))))
    }

    /// One that was taken before.
    fn saved(text: String) -> Self {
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

/// Where the key is kept, by its `key_id`.
pub trait Vault: Send + Sync {
    fn put<'a>(&'a self, id: &'a str, key: &'a Key) -> BoxFuture<'a, anyhow::Result<()>>;
    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, anyhow::Result<Option<String>>>;
    /// Erase every other one.
    fn keep_only<'a>(&'a self, id: Option<&'a str>) -> BoxFuture<'a, anyhow::Result<()>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Working,
    /// Anthropic turned the key down.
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
    passes: Mutex<HashMap<String, Arc<Pass>>>,
    /// The key in use and the state it was last seen in, by `key_id`.
    key: Mutex<Option<(String, Key)>>,
    seen: Mutex<Option<(String, State)>>,
    changed: watch::Sender<u64>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            home: OnceLock::new(),
            one: tokio::sync::Mutex::new(()),
            passes: Mutex::default(),
            key: Mutex::default(),
            seen: Mutex::default(),
            changed: watch::channel(0).0,
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Leave for one run to use the shared key.
struct Pass {
    id: String,
    /// Only the hash: the pass itself is with the run.
    hash: String,
    whose: For,
    /// The process it was given to.
    from: String,
    key_id: String,
    ended: watch::Sender<bool>,
}

fn hash(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

fn random(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut b);
    hex::encode(b)
}

impl Runtime {
    fn bump(&self) {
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
        lock(&self.passes).retain(|_, p| {
            let over = over(p);
            if over {
                p.ended.send_replace(true);
            }
            !over
        });
    }

    pub fn run_over(&self, who: &str, run: &str) {
        self.end_where(|p| p.whose.who == who && p.whose.run == run);
    }

    /// A process ended: nothing it started is still running.
    pub fn gone(&self, who: &str, from: &str) {
        self.end_where(|p| p.whose.who == who && p.from == from);
    }

    /// A new pass for a run, in place of any it had.
    fn give(&self, whose: For, from: &str, key_id: String) -> Option<String> {
        self.run_over(&whose.who, &whose.run);
        let mut passes = lock(&self.passes);
        let has = passes.values().filter(|p| p.whose.who == whose.who).count();
        if has >= PASSES_EACH {
            return None;
        }
        let (id, secret) = (random(8), random(32));
        let text = format!("ikr_{id}_{secret}");
        let pass = Pass {
            id: id.clone(),
            hash: hash(&secret),
            whose,
            from: from.to_string(),
            key_id,
            ended: watch::channel(false).0,
        };
        passes.insert(id, Arc::new(pass));
        Some(text)
    }

    /// Whose pass this is, while it is good.
    fn pass(&self, text: &str) -> Option<Arc<Pass>> {
        let (id, secret) = text.strip_prefix("ikr_")?.split_once('_')?;
        let pass = lock(&self.passes).get(id).cloned()?;
        super::http::ct_eq(&hash(secret), &pass.hash).then_some(pass)
    }

    fn has_pass(&self, whose: &For, key_id: &str) -> bool {
        lock(&self.passes)
            .values()
            .any(|p| p.whose == *whose && p.key_id == key_id)
    }

    async fn key(&self, id: &str) -> anyhow::Result<Key> {
        if let Some((_, key)) = lock(&self.key).as_ref().filter(|(i, _)| i == id) {
            return Ok(key.clone());
        }
        let home = self
            .home
            .get()
            .ok_or_else(|| anyhow::anyhow!("no gateway"))?;
        let text = home.vault.get(id).await?;
        let key = Key::saved(text.ok_or_else(|| anyhow::anyhow!("the saved key is missing"))?);
        *lock(&self.key) = Some((id.to_string(), key.clone()));
        Ok(key)
    }
}

/// Before anything else may use the store: which key is kept, and what the
/// last run of the server left behind.
async fn open_home(store: &AccessStore, home: Home) -> anyhow::Result<()> {
    super::spending::count_cut_off(store).await?;
    let id: Option<String> = sqlx::query_scalar("SELECT key_id FROM ai_key")
        .fetch_optional(store.pool())
        .await?;
    if let Err(e) = home.vault.keep_only(id.as_deref()).await {
        tracing::warn!("shared key: couldn't look through the saved keys: {e:#}");
    }
    let _ = store.ai_key().home.set(home);
    Ok(())
}

/// What a request showed about the key. Written down only when it is news.
async fn key_is(store: &AccessStore, key_id: &str, state: State) {
    let rt = store.ai_key();
    let now = (key_id.to_string(), state);
    if lock(&rt.seen).as_ref() == Some(&now) {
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
            *lock(&rt.seen) = Some(now);
            if done.rows_affected() > 0 {
                rt.bump();
            }
        }
        Err(e) => tracing::warn!("shared key: {e}"),
    }
}

// ─── who may use it ─────────────────────────────────────────────────────────

/// The id of the shared key, if this person, or this agent of theirs, may use
/// it. An agent has to be chosen itself: that its person is isn't enough.
async fn may_use(
    conn: &mut SqliteConnection,
    who: &str,
    agent: Option<&str>,
) -> Sql<Option<String>> {
    let (scope, subject) = match agent {
        Some(seat) => (AGENT, format!("{who}/{seat}")),
        None => (PERSON, who.to_string()),
    };
    sqlx::query_scalar(
        "SELECT key_id FROM ai_key WHERE \
           EXISTS (SELECT 1 FROM accounts WHERE principal_id = ?1 AND disabled_at IS NULL) \
           AND (use_kind = 'everyone' OR EXISTS \
             (SELECT 1 FROM ai_key_users WHERE scope = ?2 AND subject_id = ?3))",
    )
    .bind(who)
    .bind(scope)
    .bind(subject)
    .fetch_optional(conn)
    .await
}

/// Whether everyone may use the key and no limit for everybody is left, which
/// isn't let happen: whoever is new would spend without one.
pub(super) async fn needs_default_limit(conn: &mut SqliteConnection) -> Sql<bool> {
    let all: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_key WHERE use_kind = 'everyone'")
        .fetch_one(&mut *conn)
        .await?;
    Ok(all > 0 && !has_default_limit(conn).await?)
}

async fn chosen_default(conn: &mut SqliteConnection, who: &str) -> Sql<Option<Account>> {
    let account: Option<String> =
        sqlx::query_scalar("SELECT account FROM ai_account_defaults WHERE principal_id = ?")
            .bind(who)
            .fetch_optional(conn)
            .await?;
    Ok(account.as_deref().and_then(Account::parse))
}

const NONE_SHARED: &str =
    "No Claude key is shared on this server now. Choose your own Claude sign-in instead.";

/// Which account a run uses, and a pass if it needs one. It is what was asked
/// for, or a refusal: a run never moves to the other account by itself. Only
/// where nothing was asked for does the person's default decide.
pub(super) async fn account(
    store: &AccessStore,
    from: &str,
    whose: For,
    wanted: Option<Account>,
    need: Need,
) -> Sql<Answer> {
    let no = |message: String| Ok(Answer::NoAccount { message });
    if !text_ok(&whose.run, 256) || !text_ok(&whose.session, 256) || !agent_ok(whose.agent.as_ref())
    {
        return no("Ikenga couldn't tell which Claude account this uses.".into());
    }
    if wanted == Some(Account::Own) {
        return Ok(Answer::OwnAccount);
    }
    let rt = store.ai_key();
    let home = rt.home.get();
    let Some(home) = home.filter(|_| store.meta().tier == StoreTier::T1) else {
        return match wanted {
            None => Ok(Answer::OwnAccount),
            Some(_) => no(NONE_SHARED.into()),
        };
    };
    let mut conn = store.pool().acquire().await?;
    let seat = whose.agent.as_ref().map(|a| a.id.as_str());
    let key = may_use(&mut conn, &whose.who, seat).await?;
    if wanted.is_none()
        && (key.is_none() || chosen_default(&mut conn, &whose.who).await? == Some(Account::Own))
    {
        return Ok(Answer::OwnAccount);
    }
    let Some(key) = key else {
        let any: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_key")
            .fetch_one(&mut *conn)
            .await?;
        return no(match &whose.agent {
            _ if any == 0 => NONE_SHARED.into(),
            Some(a) => format!(
                "The shared Claude key isn't shared with {}. The owner can change that, or \
                 choose your own Claude sign-in instead.",
                a.name
            ),
            None => "The shared Claude key isn't shared with you. The owner can change that, or \
                     choose your own Claude sign-in instead."
                .into(),
        });
    };
    if need == Need::Answer || (need == Need::Kept && rt.has_pass(&whose, &key)) {
        return Ok(Answer::SharedKey { gateway: None });
    }
    match rt.give(whose, from, key) {
        Some(pass) => Ok(Answer::SharedKey {
            gateway: Some(Gateway {
                base_url: home.base_url.clone(),
                pass,
            }),
        }),
        None => no("Too many runs use the shared Claude key at once.".into()),
    }
}

/// Whether a pass may be used for one more request.
async fn still_may(store: &AccessStore, pass: &Pass) -> Sql<bool> {
    let mut conn = store.pool().acquire().await?;
    let seat = pass.whose.agent.as_ref().map(|a| a.id.as_str());
    let key = may_use(&mut conn, &pass.whose.who, seat).await?;
    Ok(key.as_deref() == Some(&pass.key_id) && !*pass.ended.borrow())
}

/// End the passes of everybody who may not use the key any more.
async fn look_again(store: &AccessStore) {
    let passes: Vec<Arc<Pass>> = lock(&store.ai_key().passes).values().cloned().collect();
    for pass in passes {
        // Not being able to tell is no leave to go on.
        if !still_may(store, &pass).await.unwrap_or(false) {
            store.ai_key().end_where(|p| p.id == pass.id);
        }
    }
}

/// `who`'s access ended. They and their agents are chosen no more, also when
/// they come back: whether they may use the key then is asked anew.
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
            "only the owner can change the shared key",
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
    if name.contains("sk-ant-") {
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
            let tested = match key_arg(args) {
                Ok(key) => test(home, &key).await.map(|()| key),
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
            stop(store, home, ctx).await?;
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
    json!({
        "available": false,
        "can_manage": false,
        "shared": null,
        "me": { "default": "own", "may_use_shared": false },
        "people": [],
        "agents": [],
    })
}

fn key_arg(args: &Value) -> Result<Key, AccessError> {
    Key::read(
        args["key"]
            .as_str()
            .ok_or_else(|| invalid("`key` is required"))?,
    )
}

/// Ask Anthropic for its list of models, which costs nothing.
async fn test(home: &Home, key: &Key) -> Result<(), NotTaken> {
    match home.upstream.try_key(key).await {
        State::Working => Ok(()),
        State::Refused => Err(AccessError::new(
            Code::Refused,
            "Anthropic doesn't accept this key. It may have been deleted or turned off in the \
             Claude Console.",
        )),
        State::Unreachable => Err(AccessError::new(
            Code::Unreachable,
            "This server couldn't reach Anthropic to test the key. Try again in a moment.",
        )),
    }
}

async fn begin(
    conn: &mut SqliteConnection,
) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>, AccessError> {
    conn.begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(AccessError::internal)
}

/// Set who may use it, once that makes sense.
async fn put_use(conn: &mut SqliteConnection, wanted: &Use) -> Result<(), AccessError> {
    sqlx::query("DELETE FROM ai_key_users")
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
        sqlx::query("INSERT INTO ai_key_users (scope, subject_id) VALUES (?, ?)")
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
    name: &str,
    last4: &str,
) -> Result<(), AccessError> {
    let ev = Event::by(kind, ctx)
        .target(name)
        .detail(json!({ "name": name, "last4": last4 }));
    let head = store
        .chain()
        .append(&mut tx, &ev)
        .await
        .map_err(audit_err)?;
    tx.commit().await.map_err(AccessError::internal)?;
    store.chain().committed(head);
    Ok(())
}

/// Share a key, in place of the one that is shared now if there is one.
async fn share(
    store: &AccessStore,
    home: &Home,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let name = name_of(&args["name"])?;
    let wanted = Use::read(&args["use"])?;
    let key = key_arg(args)?;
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
        put_use(&mut tx, &wanted).await?;
        tx.rollback().await.map_err(AccessError::internal)?;
    }
    test(home, &key).await?;
    let tested_at = now_ms();
    let id = format!("key-{}", random(16));
    home.vault
        .put(&id, &key)
        .await
        .map_err(AccessError::internal)?;

    let written = async {
        let mut conn = acquire().await?;
        let mut tx = begin(&mut conn).await?;
        put_use(&mut tx, &wanted).await?;
        let old = sqlx::query("DELETE FROM ai_key")
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?
            .rows_affected();
        sqlx::query(
            "INSERT INTO ai_key (one, key_id, name, last4, added_at, tested_at, use_kind, state, \
               state_at) VALUES (1, ?, ?, ?, ?, ?, ?, 'working', ?)",
        )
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
        commit(store, tx, ctx, kind, &name, key.last4()).await
    };
    let written = written.await;
    if written.is_ok() {
        *lock(&rt.key) = Some((id.clone(), key));
        // A pass is for the key it was given for.
        look_again(store).await;
        rt.bump();
    }
    // The one that isn't used now, whichever that is.
    let kept: Result<Option<String>, _> = sqlx::query_scalar("SELECT key_id FROM ai_key")
        .fetch_optional(store.pool())
        .await;
    let erased = match kept {
        Ok(kept) => home.vault.keep_only(kept.as_deref()).await,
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
    let rt = store.ai_key();
    let _one = rt.one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let Some((now, last4)) = shared_now(&mut conn).await? else {
        return Err(nothing_shared());
    };
    let name = name.unwrap_or(now);
    let mut tx = begin(&mut conn).await?;
    if let Some(wanted) = &wanted {
        put_use(&mut tx, wanted).await?;
    }
    sqlx::query("UPDATE ai_key SET name = ?, use_kind = COALESCE(?, use_kind)")
        .bind(&name)
        .bind(wanted.as_ref().map(Use::kind))
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
    commit(store, tx, ctx, "ai_key.changed", &name, &last4).await?;
    drop(conn);
    look_again(store).await;
    rt.bump();
    Ok(())
}

async fn stop(store: &AccessStore, home: &Home, ctx: &AccessCtx) -> Result<(), AccessError> {
    let rt = store.ai_key();
    let _one = rt.one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let Some((name, last4)) = shared_now(&mut conn).await? else {
        return Err(nothing_shared());
    };
    let mut tx = begin(&mut conn).await?;
    for table in ["ai_key", "ai_key_users"] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(&mut *tx)
            .await
            .map_err(AccessError::internal)?;
    }
    commit(store, tx, ctx, "ai_key.stopped", &name, &last4).await?;
    drop(conn);
    rt.end_where(|_| true);
    *lock(&rt.key) = None;
    rt.bump();
    home.vault.keep_only(None).await.map_err(|e| {
        tracing::error!("shared key: couldn't erase it: {e:#}");
        AccessError::new(
            Code::Internal,
            "Sharing has stopped, but the saved key couldn't be erased from this server. That is \
             tried again when the server starts. To be sure, delete the key in the Claude Console.",
        )
    })
}

async fn shared_now(conn: &mut SqliteConnection) -> Result<Option<(String, String)>, AccessError> {
    sqlx::query_as("SELECT name, last4 FROM ai_key")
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
    let me = ctx.principal_id.to_string();
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    if account == Account::Shared
        && may_use(&mut conn, &me, None)
            .await
            .map_err(AccessError::internal)?
            .is_none()
    {
        return Err(AccessError::new(
            Code::Forbidden,
            "No Claude key is shared with you.",
        ));
    }
    sqlx::query(
        "INSERT INTO ai_account_defaults (principal_id, account) VALUES (?, ?) \
         ON CONFLICT (principal_id) DO UPDATE SET account = excluded.account",
    )
    .bind(&me)
    .bind(account.as_str())
    .execute(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    store.ai_key().bump();
    Ok(())
}

async fn look(store: &AccessStore, ctx: &AccessCtx, can_manage: bool) -> Sql<Value> {
    let me = ctx.principal_id.to_string();
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    let mine = may_use(conn, &me, None).await?.is_some();
    let default = match chosen_default(conn, &me).await? {
        Some(Account::Own) => Account::Own,
        _ if mine => Account::Shared,
        _ => Account::Own,
    };
    let only = (!can_manage).then_some(me.as_str());

    type Row = (String, String, i64, i64, String, String, i64);
    let row: Option<Row> = sqlx::query_as(
        "SELECT name, last4, added_at, tested_at, use_kind, state, state_at FROM ai_key",
    )
    .fetch_optional(&mut *conn)
    .await?;
    // Somebody else sees it only while they may use it, and of who else may,
    // nothing.
    let users: Vec<(String, String)> = sqlx::query_as(
        "SELECT u.scope, u.subject_id FROM ai_key_users u JOIN accounts a ON a.principal_id = \
           CASE u.scope WHEN 'agent' THEN substr(u.subject_id, 1, instr(u.subject_id, '/') - 1) \
           ELSE u.subject_id END \
         WHERE a.disabled_at IS NULL AND (?1 IS NULL OR a.principal_id = ?1) \
         ORDER BY u.subject_id",
    )
    .bind(only)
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
        // Those that have run, which is all the server knows of them.
        let ran: Vec<String> = sqlx::query_scalar(
            "SELECT agent_id FROM spending_runs WHERE agent_id <> '' \
             UNION SELECT subject_id FROM ai_key_users WHERE scope = 'agent' ORDER BY 1",
        )
        .fetch_all(&mut *conn)
        .await?;
        for id in ran {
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
        "shared": shared,
        "me": { "default": default.as_str(), "may_use_shared": mine },
        "people": people,
        "agents": agents,
    }))
}

#[cfg(test)]
pub(crate) mod tests;
