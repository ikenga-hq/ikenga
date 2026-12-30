//! Which account a run of Claude, Codex or OpenCode uses, on a server where a
//! key can be shared for each (`access::ai_key`): that key, or the person's
//! own sign-in.
//!
//! A run on the shared key gets the address of the server's own gateway and a
//! pass for this one run ([`SharedRun`]), never the key. The pass ends when
//! the [`SharedRun`] is dropped.
//!
//! **A run never moves to the other account by itself.** What was chosen is
//! used, or the run doesn't start and says why. A conversation goes on with
//! the account it began with.
//!
//! Where nobody else can sign in (the desktop app, a server for one person)
//! there is nothing to choose: [`resolve`] says `None` and everything works
//! as the engine is set up there.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::ai_provider::Provider;
use super::session_host::opencode;
use super::spending::{Agent, Answer, Say, Spending};
use crate::db::PaDb;
use crate::executor::SpawnSpec;

/// The code of a refusal to use a shared key.
pub const CODE: &str = "shared_key";
/// Emitted, without a payload, when a shared key or who may use it changed.
pub const CHANGED_EVENT: &str = "ai-accounts://changed";

const ONLY_ON_A_SERVER: &str =
    "There is no shared key here. A key can only be shared on a server where everybody \
     has their own account.";
const ONLY_FOR_THESE: &str = "A shared key is only for Claude, Codex and OpenCode.";
const ONLY_OPENROUTER: &str =
    "The shared OpenRouter key is only for OpenRouter's models. Choose a model whose name begins \
     with openrouter/, or your own OpenCode sign-in.";

/// Where a run finds its pass, unless its engine has a name of its own for it.
const PASS: &str = "IKENGA_AI_PASS";
/// What Codex calls the shared key, in its own notes of a session as well.
const CODEX_PROVIDER: &str = "ikenga";

fn not_checked(provider: Provider) -> String {
    format!(
        "Ikenga can't check the shared {} key right now. Try again in a moment, or choose your \
         own {} sign-in.",
        provider.key(),
        provider.program()
    )
}

/// Whose key a run of `engine` could share. `None`: nobody's, or not with this
/// model.
pub fn provider_of(engine: &str, model: Option<&str>) -> Option<Provider> {
    let provider = Provider::of_engine(engine)?;
    may_use_model(provider, model).then_some(provider)
}

/// Why something of `engine` can't use a shared key at all.
pub fn cant_share(engine: &str) -> &'static str {
    match Provider::of_engine(engine) {
        Some(Provider::OpenRouter) => ONLY_OPENROUTER,
        _ => ONLY_FOR_THESE,
    }
}

/// OpenCode brings in the models of many services, each with its own sign-in.
pub fn may_use_model(provider: Provider, model: Option<&str>) -> bool {
    provider != Provider::OpenRouter || model.is_none_or(|m| m.starts_with("openrouter/"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Account {
    Shared,
    Own,
}

impl Account {
    pub const fn as_str(self) -> &'static str {
        match self {
            Account::Shared => "shared",
            Account::Own => "own",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "shared" => Some(Account::Shared),
            "own" => Some(Account::Own),
            _ => None,
        }
    }

    /// The `account` of a start option: left out, or one of the two.
    pub fn option(s: Option<&str>) -> Result<Option<Self>, String> {
        match s {
            None => Ok(None),
            Some(s) => Self::parse(s)
                .map(Some)
                .ok_or_else(|| "`account` must be shared or own".to_string()),
        }
    }
}

/// What a run asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Need {
    /// Only which account it would be.
    Answer,
    Pass,
    /// A pass, unless the one it has is still good.
    Kept,
}

/// Where a run on the shared key sends its requests, and its pass.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Gateway {
    #[serde(default)]
    pub provider: Provider,
    pub base_url: String,
    pub pass: String,
}

impl std::fmt::Debug for Gateway {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Gateway")
            .field("provider", &self.provider)
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

/// Which account something that starts now uses. `None`: there is nothing to
/// choose here. `Err`: not the one that was asked for, and why.
pub async fn resolve(
    spending: Option<&Arc<Spending>>,
    provider: Provider,
    session: &str,
    agent: Option<Agent>,
    wanted: Option<Account>,
) -> Result<Option<Account>, String> {
    let Some(spending) = spending.filter(|s| s.has_accounts()) else {
        return match wanted {
            Some(Account::Shared) => Err(ONLY_ON_A_SERVER.into()),
            _ => Ok(None),
        };
    };
    if wanted == Some(Account::Own) {
        // Nobody has to be asked for it, but whether the agent may start at all.
        spending.not_stopped(agent.as_ref()).await?;
        return Ok(Some(Account::Own));
    }
    let answer = spending
        .ask(Say::Account {
            run: format!("ask:{}", uuid::Uuid::new_v4()),
            session: session.to_string(),
            agent,
            provider,
            account: wanted,
            need: Need::Answer,
        })
        .await;
    match answer {
        Some(Answer::SharedKey { .. }) => Ok(Some(Account::Shared)),
        Some(Answer::OwnAccount) => Ok(Some(Account::Own)),
        Some(Answer::NoAccount { message }) => Err(message),
        _ => Err(not_checked(provider)),
    }
}

/// A run's leave to use a shared key, until it is dropped.
pub struct SharedRun {
    spending: Arc<Spending>,
    run: String,
    session: String,
    agent: Option<Agent>,
    gateway: Gateway,
}

impl std::fmt::Debug for SharedRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharedRun")
            .field("run", &self.run)
            .finish_non_exhaustive()
    }
}

impl Drop for SharedRun {
    fn drop(&mut self) {
        self.spending.say(Say::AccountOver {
            run: self.run.clone(),
        });
    }
}

impl SharedRun {
    /// A pass for one process that is about to start.
    pub async fn begin(
        spending: Option<&Arc<Spending>>,
        provider: Provider,
        session: &str,
        agent: Option<Agent>,
    ) -> Result<Self, String> {
        let spending = spending
            .filter(|s| s.has_accounts())
            .ok_or(ONLY_ON_A_SERVER)?
            .clone();
        // Made first: whatever becomes of this future, the pass ends.
        let mut run = Self {
            spending,
            run: uuid::Uuid::new_v4().to_string(),
            session: session.to_string(),
            agent,
            gateway: Gateway {
                provider,
                base_url: String::new(),
                pass: String::new(),
            },
        };
        match run.ask(Need::Pass).await? {
            Some(gateway) => run.gateway = gateway,
            None => return Err(not_checked(provider)),
        }
        Ok(run)
    }

    pub fn gateway(&self) -> Gateway {
        self.gateway.clone()
    }

    /// Whether what it asks for counts for this seat.
    pub fn is_for(&self, agent: Option<&Agent>) -> bool {
        self.agent.as_ref().map(|a| &a.id) == agent.map(|a| &a.id)
    }

    /// Before the process is used again. `false`: its pass had ended, and it
    /// has to be started again with the new one.
    pub async fn still_good(&mut self) -> Result<bool, String> {
        Ok(match self.ask(Need::Kept).await? {
            None => true,
            Some(gateway) => {
                self.gateway = gateway;
                false
            }
        })
    }

    async fn ask(&self, need: Need) -> Result<Option<Gateway>, String> {
        let answer = self
            .spending
            .ask(Say::Account {
                run: self.run.clone(),
                session: self.session.clone(),
                agent: self.agent.clone(),
                provider: self.gateway.provider,
                account: Some(Account::Shared),
                need,
            })
            .await;
        match answer {
            Some(Answer::SharedKey { gateway }) => Ok(gateway),
            Some(Answer::NoAccount { message }) => Err(message),
            _ => Err(not_checked(self.gateway.provider)),
        }
    }
}

impl Gateway {
    /// For something that sends nothing, but should see what is on offer.
    pub fn nowhere(provider: Provider) -> Self {
        Self {
            provider,
            base_url: "http://127.0.0.1:9".into(),
            pass: "none".into(),
        }
    }

    /// Have what `spec` starts use this, whatever else `spec` or the person's
    /// own setup says. Last of all that is set. `spec` runs the engine itself,
    /// not a shell with it: a shared key is only on a Linux server.
    pub fn set(&self, spec: &mut SpawnSpec) {
        let direct = no_proxy_with_us(spec);
        let vars = &mut spec.env.vars;
        vars.retain(|(k, _)| !decides_account(self.provider, &k.to_string_lossy()));
        match self.provider {
            Provider::Anthropic => {
                spec.env("ANTHROPIC_BASE_URL", &self.base_url);
                spec.env("ANTHROPIC_AUTH_TOKEN", &self.pass);
                // Settings files, a key helper and other clouds are left out
                // then: the person's own setup can't send this run somewhere
                // else.
                spec.env("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1");
            }
            Provider::OpenAi => {
                spec.env(PASS, &self.pass);
                // Before a subcommand and its own. These win over every
                // settings file (tried with 0.180).
                let ours = self.codex_settings();
                let ours = ours.iter().flat_map(|s| ["-c".into(), s.into()]);
                spec.args.splice(0..0, ours);
            }
            Provider::OpenRouter => {
                spec.env(PASS, &self.pass);
                let mut own = None;
                spec.env.vars.retain(|(k, v)| {
                    let config = k == opencode::CONFIG;
                    if config {
                        own = v.to_str().map(str::to_string);
                    }
                    !config
                });
                let ours = opencode::config_with(own.as_deref(), self.opencode_settings(spec));
                spec.env(opencode::CONFIG, ours);
            }
        }
        spec.env("NO_PROXY", &direct);
        spec.env("no_proxy", &direct);
    }

    /// A service of its own, since its built-in ones go by the sign-in.
    fn codex_settings(&self) -> [String; 2] {
        [
            format!("model_provider={CODEX_PROVIDER:?}"),
            format!(
                "model_providers.{CODEX_PROVIDER}={{name=\"Shared OpenAI key\",base_url={:?},\
                 env_key={PASS:?},wire_api=\"responses\",supports_websockets=false,\
                 requires_openai_auth=false}}",
                self.base_url
            ),
        ]
    }

    /// OpenRouter and nothing else, so that no model of another service is
    /// used on somebody's own account.
    fn opencode_settings(&self, spec: &SpawnSpec) -> Value {
        let mut ours = json!({
            "enabled_providers": ["openrouter"],
            "disabled_providers": [],
            "provider": { "openrouter": { "options": {
                "baseURL": self.base_url, "apiKey": format!("{{env:{PASS}}}"),
            } } },
        });
        let named = |a: &OsString| {
            let a = a.to_string_lossy();
            a == "-m" || a == "--model" || a.starts_with("--model=")
        };
        if !spec.args.iter().any(named) {
            // The person's usual model may be another service's, and OpenCode
            // would stop there. Without one it picks one itself.
            ours["model"] = json!("");
        }
        ours
    }
}

/// Takes out what `spec` says goes past a proxy, and gives that back with this
/// computer added: what runs here is reached directly, so nothing between may
/// see it.
pub(super) fn no_proxy_with_us(spec: &mut SpawnSpec) -> OsString {
    debug_assert!(spec.env.clear, "what is inherited can't be taken out");
    let mut direct = OsString::new();
    spec.env.vars.retain(|(k, v)| {
        let mine = is_no_proxy(&k.to_string_lossy());
        if mine {
            direct = v.clone();
        }
        !mine
    });
    let here = {
        let all = direct.to_string_lossy();
        all.trim() == "*" || all.split(',').any(|h| h.trim() == "127.0.0.1")
    };
    if !here {
        if !direct.is_empty() {
            direct.push(",");
        }
        direct.push("127.0.0.1");
    }
    direct
}

fn is_no_proxy(name: &str) -> bool {
    name.eq_ignore_ascii_case("no_proxy")
}

/// Whether an environment variable has a say in where the engine gets its
/// model from, or who pays. A run on the shared key gets none that somebody
/// else set.
pub fn decides_account(provider: Provider, name: &str) -> bool {
    let decides = match provider {
        Provider::Anthropic => decides_for_claude(name),
        Provider::OpenAi => {
            name.starts_with("OPENAI_")
                || name.starts_with("CODEX_OSS_")
                || matches!(name, "CODEX_API_KEY" | "CODEX_ACCESS_TOKEN")
        }
        Provider::OpenRouter => name.starts_with("OPENROUTER_"),
    };
    decides || name == PASS || is_no_proxy(name)
}

fn decides_for_claude(name: &str) -> bool {
    let anthropic = name
        .strip_prefix("ANTHROPIC_")
        // Which model to use is still the person's to say.
        .is_some_and(|rest| !rest.ends_with("MODEL") && rest != "BETAS");
    anthropic
        || name.starts_with("CLAUDE_CODE_USE_")
        || name.starts_with("CLAUDE_CODE_OAUTH_")
        || name.starts_with("CLAUDE_CODE_API_")
        || (name.starts_with("CLAUDE_CODE_SKIP_") && name.ends_with("_AUTH"))
        || name == "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"
        || name == "CLAUDE_CODE_CUSTOM_OAUTH_URL"
}

/// Whether a command is Claude Code.
pub fn is_claude(program: &str) -> bool {
    Provider::of_command(program) == Some(Provider::Anthropic)
}

// ─── what a conversation began with ─────────────────────────────────────────

/// The account the engine's own session `external_id` began with, if that was
/// written down.
pub async fn began_with(
    db: &PaDb,
    provider: Provider,
    external_id: &str,
) -> Result<Option<Account>, String> {
    let pool = db.ensure_pool().await?;
    let found: Option<String> = sqlx::query_scalar(
        "SELECT account FROM ( \
             SELECT account, 0 AS n FROM chi_cache \
              WHERE engine_id = ?2 AND external_id = ?1 AND account IS NOT NULL \
             UNION ALL \
             SELECT account, 1 AS n FROM claude_accounts \
              WHERE external_id = ?1 \
         ) ORDER BY n LIMIT 1",
    )
    .bind(external_id)
    .bind(provider.engine())
    .fetch_optional(&pool)
    .await
    .map_err(|e| format!("account: {e}"))?;
    if let Some(account) = found.as_deref().and_then(Account::parse) {
        return Ok(Some(account));
    }
    if provider != Provider::OpenAi {
        return Ok(None);
    }
    let id = external_id.to_string();
    let read = tokio::task::spawn_blocking(move || codex_began_with(&codex_home()?, &id)).await;
    Ok(read.unwrap_or_default())
}

/// What to ask for when something goes on with the session `external_id`: what
/// it began with. `None`: nobody can tell, so what is usual now.
pub async fn goes_on_with(
    db: &PaDb,
    provider: Provider,
    external_id: &str,
) -> Result<Option<Account>, String> {
    if let Some(account) = began_with(db, provider, external_id).await? {
        return Ok(Some(account));
    }
    // One from before there was a choice used the person's own sign-in. Of
    // OpenCode's in a terminal nothing says what they used.
    let before = provider != Provider::OpenRouter || {
        let pool = db.ensure_pool().await?;
        let known: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM chi_cache WHERE engine_id = ? AND external_id = ? LIMIT 1",
        )
        .bind(provider.engine())
        .bind(external_id)
        .fetch_optional(&pool)
        .await
        .map_err(|e| format!("account: {e}"))?;
        known.is_some()
    };
    Ok(before.then_some(Account::Own))
}

fn codex_home() -> Option<PathBuf> {
    let set = std::env::var_os("CODEX_HOME").filter(|d| !d.is_empty());
    set.map(PathBuf::from)
        .or_else(|| Some(crate::platform::home_dir()?.join(".codex")))
}

/// Codex writes down in a session's first line which service it used
/// (0.180: `sessions/<year>/<month>/<day>/rollout-<when>-<id>.jsonl`).
fn codex_began_with(home: &Path, id: &str) -> Option<Account> {
    use std::io::{BufRead, Read};
    if uuid::Uuid::parse_str(id).is_err() {
        return None;
    }
    let end = format!("-{id}.jsonl");
    let mut dirs = vec![(home.join("sessions"), 0)];
    let file = loop {
        let (dir, depth) = dirs.pop()?;
        let mut found = None;
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() && depth < 3 {
                dirs.push((entry.path(), depth + 1));
            } else if kind.is_file() && entry.file_name().to_string_lossy().ends_with(&end) {
                found = Some(entry.path());
            }
        }
        if let Some(found) = found {
            break found;
        }
    };
    // It holds Codex's instructions too.
    let mut first = String::new();
    let file = std::fs::File::open(file).ok()?.take(4 << 20);
    std::io::BufReader::new(file).read_line(&mut first).ok()?;
    let first: Value = serde_json::from_str(&first).ok()?;
    let service = first["payload"]["model_provider"].as_str()?;
    Some(match service {
        CODEX_PROVIDER => Account::Shared,
        _ => Account::Own,
    })
}

/// For something that goes on with the engine's session `external_id`.
pub async fn resolve_going_on(
    spending: Option<&Arc<Spending>>,
    db: &PaDb,
    provider: Provider,
    external_id: &str,
    session: &str,
    agent: Option<Agent>,
) -> Result<Option<Account>, String> {
    if !spending.is_some_and(|s| s.has_accounts()) {
        return Ok(None);
    }
    let began = goes_on_with(db, provider, external_id).await?;
    resolve(spending, provider, session, agent, began).await
}

/// Write down what the run or conversation `run_id` uses.
pub async fn keep(db: &PaDb, run_id: &str, account: Account) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query("UPDATE chi_cache SET account = ? WHERE run_id = ?")
        .bind(account.as_str())
        .bind(run_id)
        .execute(&pool)
        .await
        .map_err(|e| format!("account: {e}"))?;
    Ok(())
}

// ─── terminals ──────────────────────────────────────────────────────────────

/// Terminals whose Claude, Codex or OpenCode was started with a chosen account. One stays here
/// after it ended: its last status line can come late.
fn terminals() -> std::sync::MutexGuard<'static, HashMap<String, Account>> {
    static ALL: OnceLock<Mutex<HashMap<String, Account>>> = OnceLock::new();
    let all = ALL.get_or_init(Default::default);
    all.lock().unwrap_or_else(|e| e.into_inner())
}

/// Which account the engine in terminal `id` was started with.
pub fn of_terminal(id: &str) -> Option<Account> {
    terminals().get(id).copied()
}

/// Write down what Claude's session `external_id` in terminal `id` uses, for
/// going on with it later. Called with every status line.
pub fn keep_for_terminal(db: Option<Arc<PaDb>>, id: &str, external_id: &str) {
    static KEPT: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    let (Some(db), Some(account)) = (db, of_terminal(id)) else {
        return;
    };
    let this = (id.to_string(), external_id.to_string());
    {
        let mut kept = KEPT
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if kept.len() >= 512 {
            kept.clear();
        }
        if !kept.insert(this.clone()) {
            return;
        }
    }
    tokio::spawn(async move {
        let (id, external_id) = this;
        if let Err(e) = keep_session(&db, &external_id, account).await {
            tracing::warn!("account of terminal {id}: {e}");
        }
    });
}

pub(super) async fn keep_session(
    db: &PaDb,
    external_id: &str,
    account: Account,
) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query(
        "INSERT INTO claude_accounts (external_id, account, at) VALUES (?, ?, ?) \
         ON CONFLICT (external_id) DO UPDATE SET account = excluded.account, at = excluded.at",
    )
    .bind(external_id)
    .bind(account.as_str())
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Before terminal `id` runs `cmd`. `Ok(None)`: nothing to set, and the engine
/// uses the person's own sign-in as anywhere else. Keep the [`SharedRun`]
/// until the terminal has ended.
pub async fn for_terminal(
    spending: Option<&Arc<Spending>>,
    db: Option<&PaDb>,
    id: &str,
    cmd: &[String],
    wanted: Option<Account>,
) -> Result<Option<SharedRun>, String> {
    terminals().remove(id);
    let Some(provider) = provider_of_command(cmd) else {
        return match wanted {
            Some(Account::Shared) => {
                let engine = cmd.first().and_then(|c| Provider::of_command(c));
                Err(cant_share(engine.map_or("", Provider::engine)).into())
            }
            _ => Ok(None),
        };
    };
    let external_id = goes_on(cmd);
    let agent = match db {
        Some(db) => {
            let engine = provider.engine();
            super::spending::agent_of(db, id, engine, external_id.as_deref()).await
        }
        None => None,
    };
    let account = match (wanted, &external_id, db) {
        (None, Some(external_id), Some(db)) => {
            resolve_going_on(spending, db, provider, external_id, id, agent.clone()).await?
        }
        _ => resolve(spending, provider, id, agent.clone(), wanted).await?,
    };
    let Some(account) = account else {
        return Ok(None);
    };
    let run = match account {
        Account::Shared => Some(SharedRun::begin(spending, provider, id, agent).await?),
        Account::Own => None,
    };
    now_uses(id, account);
    Ok(run)
}

/// Terminal `id` is about to run its engine with this account.
pub fn now_uses(id: &str, account: Account) {
    terminals().insert(id.to_string(), account);
}

/// What Codex and OpenCode have besides runs, by its first word. None of it
/// needs the key, and signing in must not go by the shared one.
const NO_RUN: &str =
    "agent app-server archive attach auth completion db debug delete doctor exec-server \
    export features github help import login logout mcp migrate-nfs-db migrate-rollouts \
    models plug plugin providers queue remote-control sandbox session stats unarchive \
    uninstall update upgrade --version --help";

/// Whose key what a terminal is about to run could share.
pub fn provider_of_command(cmd: &[String]) -> Option<Provider> {
    let (program, args) = cmd.split_first()?;
    let provider = Provider::of_command(program)?;
    if provider == Provider::Anthropic {
        return Some(provider);
    }
    let other = args
        .first()
        .is_some_and(|a| NO_RUN.split(' ').any(|n| n == a));
    (!other && may_use_model(provider, named(args, &["--model", "-m"]))).then_some(provider)
}

/// The value one of these options has, as `--name value` or `--name=value`.
fn named<'a>(args: &'a [String], names: &[&str]) -> Option<&'a str> {
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if names.contains(&arg.as_str()) {
            return args.next().map(String::as_str);
        }
        let long = names
            .iter()
            .find_map(|n| arg.strip_prefix(n)?.strip_prefix('='));
        if long.is_some() {
            return long;
        }
    }
    None
}

/// The engine's session that a command line goes on with, where it names one.
pub(super) fn goes_on(cmd: &[String]) -> Option<String> {
    let (program, args) = cmd.split_first()?;
    let is_uuid = |id: &&str| uuid::Uuid::parse_str(id).is_ok();
    let id = match Provider::of_command(program)? {
        Provider::Anthropic => {
            // `--resume` can stand without one.
            let next = args.iter().skip(1).map(Some).chain([None]);
            args.iter()
                .zip(next)
                .filter_map(|(arg, next)| match arg.as_str() {
                    "--resume" | "-r" => next.map(String::as_str),
                    other => other.strip_prefix("--resume="),
                })
                .find(is_uuid)
        }
        Provider::OpenAi => {
            let after = args.iter().skip_while(|a| *a != "resume" && *a != "fork");
            after.map(String::as_str).find(is_uuid)
        }
        Provider::OpenRouter => {
            named(args, &["--session", "-s"]).filter(|id| id.starts_with("ses_"))
        }
    };
    id.map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Provider::{Anthropic, OpenAi, OpenRouter};

    fn run() -> SharedRun {
        run_of(Anthropic)
    }

    fn run_of(provider: Provider) -> SharedRun {
        SharedRun {
            spending: Arc::default(),
            run: "r".into(),
            session: "s".into(),
            agent: None,
            gateway: Gateway {
                provider,
                base_url: "http://127.0.0.1:1".into(),
                pass: "ikr_made_up".into(),
            },
        }
    }

    #[test]
    fn nothing_set_elsewhere_decides_for_a_shared_run() {
        let mut spec = SpawnSpec::new("claude");
        spec.env_clear();
        for (k, v) in [
            ("PATH", "/bin"),
            ("ANTHROPIC_API_KEY", "mine"),
            ("ANTHROPIC_BASE_URL", "http://elsewhere"),
            ("ANTHROPIC_CUSTOM_HEADERS", "x: y"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "mine"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("ANTHROPIC_MODEL", "opus"),
            ("no_proxy", "example.com"),
        ] {
            spec.env(k, v);
        }
        run().gateway().set(&mut spec);
        let get = |k: &str| {
            let all = spec.env.vars.iter().filter(|(n, _)| n == k);
            let all: Vec<_> = all.map(|(_, v)| v.to_str().unwrap()).collect();
            assert!(all.len() <= 1, "{k} is set twice");
            all.first().copied()
        };
        assert_eq!(get("ANTHROPIC_BASE_URL"), Some("http://127.0.0.1:1"));
        assert_eq!(get("ANTHROPIC_AUTH_TOKEN"), Some("ikr_made_up"));
        assert_eq!(get("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"), Some("1"));
        assert_eq!(get("NO_PROXY"), Some("example.com,127.0.0.1"));
        assert_eq!(get("ANTHROPIC_API_KEY"), None);
        assert_eq!(get("ANTHROPIC_CUSTOM_HEADERS"), None);
        assert_eq!(get("CLAUDE_CODE_OAUTH_TOKEN"), None);
        assert_eq!(get("CLAUDE_CODE_USE_BEDROCK"), None);
        assert_eq!(get("ANTHROPIC_MODEL"), Some("opus"));
        assert_eq!(get("PATH"), Some("/bin"));
    }

    #[test]
    fn a_pass_is_never_printed() {
        let r = run();
        assert!(!format!("{r:?} {:?}", r.gateway).contains("made_up"));
        let answer = Answer::SharedKey {
            gateway: Some(r.gateway.clone()),
        };
        assert!(!format!("{answer:?}").contains("made_up"));
    }

    #[tokio::test]
    async fn without_accounts_there_is_nothing_to_choose() {
        for here in [None, Some(&Arc::new(Spending::default()))] {
            assert_eq!(resolve(here, OpenAi, "s", None, None).await, Ok(None));
            let own = resolve(here, OpenAi, "s", None, Some(Account::Own)).await;
            assert_eq!(own, Ok(None));
            let shared = resolve(here, OpenAi, "s", None, Some(Account::Shared)).await;
            assert!(shared.is_err());
            assert!(SharedRun::begin(here, OpenAi, "s", None).await.is_err());
        }
    }

    /// Nobody answers: the run waits for a person, it doesn't pick another
    /// account.
    #[tokio::test]
    async fn no_answer_is_no_leave() {
        let soon = std::time::Duration::from_millis(20);
        let here = Arc::new(Spending::with_patience(soon).with_accounts());
        assert!(resolve(Some(&here), Anthropic, "s", None, None)
            .await
            .is_err());
        assert!(SharedRun::begin(Some(&here), Anthropic, "s", None)
            .await
            .is_err());
        let own = resolve(Some(&here), Anthropic, "s", None, Some(Account::Own)).await;
        assert_eq!(own, Ok(Some(Account::Own)));
        // The questions were taken back, and the pass is over if it was given.
        let left = here.take(std::time::Duration::ZERO).await.messages;
        assert!(matches!(&left[..], [m] if matches!(m.say, Say::AccountOver { .. })));
    }

    #[test]
    fn a_command_names_what_it_goes_on_with() {
        let of = |cmd: &[&str]| goes_on(&cmd.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let id = "6f1e2d3c-0000-4000-8000-000000000001";
        assert_eq!(of(&["claude"]), None);
        assert_eq!(of(&["claude", "--continue"]), None);
        assert_eq!(of(&["claude", "--resume"]), None);
        assert_eq!(of(&["claude", "--resume", "--model"]), None);
        assert_eq!(of(&["claude", "--session-id", id]), None, "a new one");
        assert_eq!(of(&["claude", "-r", id]).as_deref(), Some(id));
        assert_eq!(
            of(&["claude", "--model", "m", "--resume", id]).as_deref(),
            Some(id)
        );
        assert_eq!(
            of(&["claude", &format!("--resume={id}")]).as_deref(),
            Some(id)
        );
    }

    #[test]
    fn so_does_one_of_the_others() {
        let of = |words: &[&str]| goes_on(&cmd(words));
        let id = "019f5c4e-0000-7000-8000-000000000001";
        assert_eq!(of(&["codex", "resume", id]).as_deref(), Some(id));
        assert_eq!(
            of(&["codex", "-m", "gpt-6.2-sol", "fork", id]).as_deref(),
            Some(id)
        );
        assert_eq!(of(&["codex", "resume", "--last"]), None);
        assert_eq!(of(&["codex", "resume"]), None);
        assert_eq!(of(&["codex", id]), None, "that is what it is asked");
        let id = "ses_4a1b2c";
        assert_eq!(of(&["opencode", "-s", id]).as_deref(), Some(id));
        assert_eq!(of(&["opencode", "--session", id]).as_deref(), Some(id));
        assert_eq!(
            of(&["opencode", &format!("--session={id}")]).as_deref(),
            Some(id)
        );
        assert_eq!(of(&["opencode", "--continue"]), None);
        assert_eq!(of(&["bash", "-s", id]), None);
    }

    fn set_in(provider: Provider, spec: &mut SpawnSpec) -> HashMap<String, String> {
        run_of(provider).gateway().set(spec);
        let all = spec.env.vars.iter();
        let text = |s: &OsString| s.to_str().unwrap().to_string();
        let vars: HashMap<_, _> = all.map(|(k, v)| (text(k), text(v))).collect();
        assert_eq!(vars.len(), spec.env.vars.len(), "nothing is set twice");
        assert_eq!(vars["IKENGA_AI_PASS"], "ikr_made_up");
        assert_eq!(vars["NO_PROXY"], "127.0.0.1");
        vars
    }

    #[test]
    fn codex_is_told_before_anything_else() {
        let mut spec = SpawnSpec::new("codex");
        spec.env_clear();
        spec.env("OPENAI_API_KEY", "mine");
        spec.env("CODEX_API_KEY", "mine");
        spec.env("CODEX_HOME", "/home/a/.codex");
        spec.args
            .extend(["app-server".into(), "-c".into(), "model=\"m\"".into()]);
        let vars = set_in(OpenAi, &mut spec);
        assert!(!vars.values().any(|v| v == "mine"));
        assert_eq!(vars["CODEX_HOME"], "/home/a/.codex");
        let args: Vec<_> = spec.args.iter().map(|a| a.to_str().unwrap()).collect();
        assert_eq!((args[0], args[1]), ("-c", "model_provider=\"ikenga\""));
        assert_eq!(args[2], "-c");
        assert!(
            args[3].starts_with("model_providers.ikenga={"),
            "{}",
            args[3]
        );
        assert!(args[3].contains("base_url=\"http://127.0.0.1:1\""));
        assert!(
            !args[3].contains("ikr_"),
            "the pass is not for everybody to read"
        );
        assert_eq!(&args[4..], ["app-server", "-c", "model=\"m\""]);
    }

    #[test]
    fn opencode_gets_openrouter_and_nothing_else() {
        let mut spec = SpawnSpec::new("opencode");
        spec.env_clear();
        spec.env("OPENROUTER_API_KEY", "mine");
        spec.env("ANTHROPIC_API_KEY", "for another service");
        spec.env(
            "OPENCODE_CONFIG_CONTENT",
            r#"{"theme":"dark","enabled_providers":["anthropic"],"provider":{"openrouter":{"models":{"a/b":{}}}}}"#,
        );
        let vars = set_in(OpenRouter, &mut spec);
        assert!(!vars.contains_key("OPENROUTER_API_KEY"));
        let config: Value = serde_json::from_str(&vars["OPENCODE_CONFIG_CONTENT"]).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["enabled_providers"], json!(["openrouter"]));
        assert_eq!(config["model"], "");
        let of = &config["provider"]["openrouter"];
        assert_eq!(of["models"], json!({ "a/b": {} }));
        assert_eq!(of["options"]["baseURL"], "http://127.0.0.1:1");
        assert_eq!(of["options"]["apiKey"], "{env:IKENGA_AI_PASS}");

        for named in [["-m", "openrouter/a/b"], ["--model", "openrouter/a/b"]] {
            let mut spec = SpawnSpec::new("opencode");
            spec.env_clear();
            spec.args.extend(named.map(OsString::from));
            let vars = set_in(OpenRouter, &mut spec);
            let config: Value = serde_json::from_str(&vars["OPENCODE_CONFIG_CONTENT"]).unwrap();
            assert!(config.get("model").is_none());
        }
    }

    #[test]
    fn only_openrouters_models_go_on_its_key() {
        for (engine, model, whose) in [
            ("claude-code", Some("opus"), Some(Anthropic)),
            ("codex", None, Some(OpenAi)),
            ("opencode", None, Some(OpenRouter)),
            ("opencode", Some("openrouter/a/b"), Some(OpenRouter)),
            ("opencode", Some("anthropic/claude"), None),
            ("another", None, None),
        ] {
            assert_eq!(provider_of(engine, model), whose, "{engine} {model:?}");
        }
        assert!(cant_share("opencode").contains("openrouter/"));
        let of = |words: &[&str]| provider_of_command(&cmd(words));
        assert_eq!(of(&["opencode"]), Some(OpenRouter));
        assert_eq!(of(&["opencode", "-m", "openai/x"]), None);
        assert_eq!(of(&["opencode", "--model=openrouter/x"]), Some(OpenRouter));
        assert_eq!(of(&["codex", "login"]), None);
        assert_eq!(of(&["claude", "mcp", "list"]).is_some(), true);
    }

    #[tokio::test]
    async fn codexs_own_note_says_what_a_session_used() {
        let home = tempfile::tempdir().unwrap();
        let day = home.path().join("sessions/2026/12/29");
        std::fs::create_dir_all(&day).unwrap();
        let ids = [
            "019f5c4e-0000-7000-8000-000000000001",
            "019f5c4e-0000-7000-8000-000000000002",
            "019f5c4e-0000-7000-8000-000000000003",
        ];
        for (id, service) in [(ids[0], "ikenga"), (ids[1], "openai")] {
            let line = json!({ "type": "session_meta", "payload": { "model_provider": service } });
            let name = format!("rollout-2026-12-29T10-00-00-{id}.jsonl");
            std::fs::write(day.join(name), format!("{line}\n{{}}\n")).unwrap();
        }
        let of = |id| codex_began_with(home.path(), id);
        assert_eq!(of(ids[0]), Some(Account::Shared));
        assert_eq!(of(ids[1]), Some(Account::Own));
        assert_eq!(of(ids[2]), None);
        assert_eq!(of("../../x"), None);
    }

    /// Of OpenCode's sessions nobody writes down what they used, but a run
    /// or conversation here does.
    #[tokio::test]
    async fn a_session_nobody_knows_goes_on_with_what_is_usual() {
        let tmp = tempfile::tempdir().unwrap();
        let db = PaDb::new(tmp.path().join("ikenga.db"));
        let on = |p, id: &'static str| goes_on_with(&db, p, id);
        assert_eq!(on(OpenRouter, "ses_1").await, Ok(None));
        assert_eq!(on(Anthropic, "s-1").await, Ok(Some(Account::Own)));
    }

    fn cmd(words: &[&str]) -> Vec<String> {
        words.iter().map(|s| s.to_string()).collect()
    }

    /// Something in a terminal on a shared key: nothing of what it says
    /// about money is counted, and going on with it later uses the key again.
    #[tokio::test]
    async fn a_terminal_uses_what_it_was_started_with() {
        use crate::access::ai_key::tests::Server;
        use crate::server::shared::spending;
        let server = Server::new().await;
        server.share_with_everyone().await;
        let part = server.bos_part();
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(PaDb::new(tmp.path().join("ikenga.db")));
        let term = |id: &'static str, words: &[&str], wanted| {
            let (part, db, cmd) = (part.clone(), db.clone(), cmd(words));
            async move { for_terminal(Some(&part), Some(&db), id, &cmd, wanted).await }
        };
        let session = "6f1e2d3c-0000-4000-8000-000000000002";
        let line = |id: &'static str, session: &str| {
            let line = serde_json::json!({
                "session_id": session, "cost": { "total_cost_usd": 3.0 },
                "context_window": { "current_usage": { "output_tokens": 1 } },
            });
            let (part, db) = (part.clone(), db.clone());
            async move {
                let hear = async { spending::on_statusline(Some(db), id, &line) };
                spending::IN_TEST.scope(part, hear).await;
            }
        };

        assert!(term("aa-sh", &["bash"], None).await.unwrap().is_none());
        let e = term("aa-sh", &["bash"], Some(Account::Shared)).await;
        assert!(e
            .unwrap_err()
            .contains("only for Claude, Codex and OpenCode"));

        let run = term("aa-1", &["claude"], None).await.unwrap();
        assert!(run.is_some(), "the default");
        line("aa-1", session).await;
        for _ in 0..200 {
            if began_with(&db, Anthropic, session).await.unwrap().is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(
            began_with(&db, Anthropic, session).await,
            Ok(Some(Account::Shared))
        );
        let left = part.take(std::time::Duration::ZERO).await.messages;
        let costs = left.iter().filter(|m| matches!(m.say, Say::Cost(_)));
        assert_eq!(costs.count(), 0, "it would be counted twice");

        server.default_of_bo("own").await;
        let on = ["claude", "--resume", session];
        assert!(term("aa-2", &on, None).await.unwrap().is_some());
        assert!(term("aa-3", &["claude"], None).await.unwrap().is_none());
        assert_eq!(of_terminal("aa-3"), Some(Account::Own));
        // The person's own, from before there was a choice.
        let old = ["claude", "-r", "6f1e2d3c-0000-4000-8000-000000000003"];
        server.default_of_bo("shared").await;
        assert!(term("aa-4", &old, None).await.unwrap().is_none());

        server.owner("ai_key_stop", serde_json::json!({})).await;
        let e = term("aa-5", &on, None).await.unwrap_err();
        assert!(e.contains("No Claude key is shared"), "{e}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn what_a_terminal_inherits_doesnt_decide() {
        let dir = tempfile::tempdir().unwrap();
        let pty = Arc::new(crate::pty::PtyManager::new());
        let env = [
            ("ANTHROPIC_API_KEY", "mine"),
            ("ANTHROPIC_BASE_URL", "http://elsewhere"),
        ];
        let print = |to: &str| cmd(&["/bin/sh", "-c", &format!("env | grep ^ANTHROPIC > {to}")]);
        for (name, gateway) in [("shared", Some(run().gateway())), ("own", None)] {
            let id = pty.spawn_headless(crate::pty::SpawnOpts {
                terminal_id: None,
                title: None,
                cwd: dir.path().to_string_lossy().into_owned(),
                cmd: print(name),
                env: env.map(|(k, v)| (k.to_string(), v.to_string())).into(),
                rows: 24,
                cols: 80,
                gateway,
                github: None,
            });
            pty.wait_for_exit(&id.await.unwrap()).await;
        }
        let read = |name| {
            let env = std::fs::read_to_string(dir.path().join(name)).unwrap();
            env.lines().map(str::to_string).collect::<Vec<_>>()
        };
        let has = |env: &[String], line: &str| env.iter().any(|l| l == line);
        let shared = read("shared");
        assert!(has(&shared, "ANTHROPIC_BASE_URL=http://127.0.0.1:1"));
        assert!(has(&shared, "ANTHROPIC_AUTH_TOKEN=ikr_made_up"));
        assert!(!shared.iter().any(|l| l.starts_with("ANTHROPIC_API_KEY")));
        let own = read("own");
        assert!(has(&own, "ANTHROPIC_API_KEY=mine"));
        assert!(has(&own, "ANTHROPIC_BASE_URL=http://elsewhere"));
        assert!(!own.iter().any(|l| l.contains("ikr_")));
    }

    /// Somebody else's Codex is told apart from Claude: each has its own key.
    #[tokio::test]
    async fn a_terminal_gets_the_key_of_its_own_service() {
        use crate::access::ai_key::tests::Server;
        let server = Server::new().await;
        server.share_with_everyone().await;
        let part = server.bos_part();
        let term = |words: &[&str], wanted| {
            let (part, cmd) = (part.clone(), cmd(words));
            async move { for_terminal(Some(&part), None, "ab-1", &cmd, wanted).await }
        };
        assert!(term(&["codex"], None).await.unwrap().is_none(), "his own");
        let e = term(&["codex"], Some(Account::Shared)).await.unwrap_err();
        assert!(e.contains("No OpenAI key is shared"), "{e}");
        server.share_too(OpenAi).await;
        let run = term(&["codex"], None).await.unwrap().unwrap();
        assert_eq!(run.gateway().provider, OpenAi);
        assert!(run.gateway().base_url.ends_with("/openai/v1"));
        let e = term(&["opencode", "-m", "openai/x"], Some(Account::Shared)).await;
        assert!(e.unwrap_err().contains("only for OpenRouter's models"));
    }

    #[test]
    fn only_claude_itself() {
        assert!(is_claude("claude") && is_claude("/home/a/.local/bin/claude"));
        assert!(!is_claude("bash") && !is_claude("claude-code-router") && !is_claude(""));
    }
}
