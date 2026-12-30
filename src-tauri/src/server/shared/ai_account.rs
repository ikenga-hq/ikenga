//! Which Claude account a run uses, on a server where one Claude key can be
//! shared with everyone (`access::ai_key`): that key, or the person's own
//! sign-in.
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
//! as Claude is set up there.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use super::spending::{Agent, Answer, Say, Spending};
use crate::db::PaDb;
use crate::executor::SpawnSpec;

/// The code of a refusal to use the shared key.
pub const CODE: &str = "shared_key";
/// Emitted, without a payload, when the shared key or who may use it changed.
pub const CHANGED_EVENT: &str = "ai-accounts://changed";

const ONLY_ON_A_SERVER: &str =
    "There is no shared Claude key here. A key can only be shared on a server where everybody \
     has their own account.";
pub const ONLY_CLAUDE: &str = "The shared Claude key is only for Claude.";
const NOT_CHECKED: &str =
    "Ikenga can't check the shared Claude key right now. Try again in a moment, or choose your \
     own Claude sign-in.";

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
    pub base_url: String,
    pub pass: String,
}

impl std::fmt::Debug for Gateway {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Gateway")
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

/// Which account something that starts now uses. `None`: there is nothing to
/// choose here. `Err`: not the one that was asked for, and why.
pub async fn resolve(
    spending: Option<&Arc<Spending>>,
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
        return Ok(Some(Account::Own));
    }
    let answer = spending
        .ask(Say::Account {
            run: format!("ask:{}", uuid::Uuid::new_v4()),
            session: session.to_string(),
            agent,
            account: wanted,
            need: Need::Answer,
        })
        .await;
    match answer {
        Some(Answer::SharedKey { .. }) => Ok(Some(Account::Shared)),
        Some(Answer::OwnAccount) => Ok(Some(Account::Own)),
        Some(Answer::NoAccount { message }) => Err(message),
        _ => Err(NOT_CHECKED.into()),
    }
}

/// A run's leave to use the shared key, until it is dropped.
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
                base_url: String::new(),
                pass: String::new(),
            },
        };
        match run.ask(Need::Pass).await? {
            Some(gateway) => run.gateway = gateway,
            None => return Err(NOT_CHECKED.into()),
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
                account: Some(Account::Shared),
                need,
            })
            .await;
        match answer {
            Some(Answer::SharedKey { gateway }) => Ok(gateway),
            Some(Answer::NoAccount { message }) => Err(message),
            _ => Err(NOT_CHECKED.into()),
        }
    }
}

impl Gateway {
    /// Have the Claude that `spec` starts use this, whatever else `spec` or
    /// the person's own setup says. Last of all that is set.
    pub fn set(&self, spec: &mut SpawnSpec) {
        let direct = no_proxy_with_us(spec);
        let vars = &mut spec.env.vars;
        vars.retain(|(k, _)| !decides_account(&k.to_string_lossy()));
        spec.env("ANTHROPIC_BASE_URL", &self.base_url);
        spec.env("ANTHROPIC_AUTH_TOKEN", &self.pass);
        // Settings files, a key helper and other clouds are left out then:
        // the person's own setup can't send this run somewhere else.
        spec.env("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1");
        spec.env("NO_PROXY", &direct);
        spec.env("no_proxy", &direct);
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

/// Whether an environment variable has a say in where Claude gets its model
/// from, or who pays. A run on the shared key gets none that somebody else
/// set.
pub fn decides_account(name: &str) -> bool {
    let anthropic = name
        .strip_prefix("ANTHROPIC_")
        // Which model to use is still the person's to say.
        .is_some_and(|rest| !rest.ends_with("MODEL") && rest != "BETAS");
    anthropic
        || is_no_proxy(name)
        || name.starts_with("CLAUDE_CODE_USE_")
        || name.starts_with("CLAUDE_CODE_OAUTH_")
        || name.starts_with("CLAUDE_CODE_API_")
        || (name.starts_with("CLAUDE_CODE_SKIP_") && name.ends_with("_AUTH"))
        || name == "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"
        || name == "CLAUDE_CODE_CUSTOM_OAUTH_URL"
}

/// Whether a command is Claude Code, which is all that a shared key is for.
pub fn is_claude(program: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    name == "claude"
}

// ─── what a conversation began with ─────────────────────────────────────────

/// The account Claude's own session `external_id` began with, if that was
/// written down.
pub async fn began_with(db: &PaDb, external_id: &str) -> Result<Option<Account>, String> {
    let pool = db.ensure_pool().await?;
    let found: Option<String> = sqlx::query_scalar(
        "SELECT account FROM ( \
             SELECT account, 0 AS n FROM chi_cache \
              WHERE engine_id = 'claude-code' AND external_id = ?1 AND account IS NOT NULL \
             UNION ALL \
             SELECT account, 1 AS n FROM claude_accounts WHERE external_id = ?1 \
         ) ORDER BY n LIMIT 1",
    )
    .bind(external_id)
    .fetch_optional(&pool)
    .await
    .map_err(|e| format!("claude account: {e}"))?;
    Ok(found.as_deref().and_then(Account::parse))
}

/// For something that goes on with Claude's session `external_id`: what it
/// began with. One from before there was a choice used the person's own
/// sign-in.
pub async fn resolve_going_on(
    spending: Option<&Arc<Spending>>,
    db: &PaDb,
    external_id: &str,
    session: &str,
    agent: Option<Agent>,
) -> Result<Option<Account>, String> {
    if !spending.is_some_and(|s| s.has_accounts()) {
        return Ok(None);
    }
    let began = began_with(db, external_id).await?.unwrap_or(Account::Own);
    resolve(spending, session, agent, Some(began)).await
}

/// Write down what the run or conversation `run_id` uses.
pub async fn keep(db: &PaDb, run_id: &str, account: Account) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    sqlx::query("UPDATE chi_cache SET account = ? WHERE run_id = ?")
        .bind(account.as_str())
        .bind(run_id)
        .execute(&pool)
        .await
        .map_err(|e| format!("claude account: {e}"))?;
    Ok(())
}

// ─── terminals ──────────────────────────────────────────────────────────────

/// Terminals whose Claude was started with a chosen account. One stays here
/// after it ended: its last status line can come late.
fn terminals() -> std::sync::MutexGuard<'static, HashMap<String, Account>> {
    static ALL: OnceLock<Mutex<HashMap<String, Account>>> = OnceLock::new();
    let all = ALL.get_or_init(Default::default);
    all.lock().unwrap_or_else(|e| e.into_inner())
}

/// Which account the Claude in terminal `id` was started with.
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
            tracing::warn!("claude account of terminal {id}: {e}");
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

/// Before terminal `id` runs `cmd`. `Ok(None)`: nothing to set, and Claude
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
    if !cmd.first().is_some_and(|c| is_claude(c)) {
        return match wanted {
            Some(Account::Shared) => Err(ONLY_CLAUDE.into()),
            _ => Ok(None),
        };
    }
    let external_id = goes_on(cmd);
    let agent = match db {
        Some(db) => super::spending::agent_of(db, id, "claude-code", external_id.as_deref()).await,
        None => None,
    };
    let account = match (wanted, &external_id, db) {
        (None, Some(external_id), Some(db)) => {
            resolve_going_on(spending, db, external_id, id, agent.clone()).await?
        }
        _ => resolve(spending, id, agent.clone(), wanted).await?,
    };
    let Some(account) = account else {
        return Ok(None);
    };
    let run = match account {
        Account::Shared => Some(SharedRun::begin(spending, id, agent).await?),
        Account::Own => None,
    };
    now_uses(id, account);
    Ok(run)
}

/// Terminal `id` is about to run a Claude with this account.
pub fn now_uses(id: &str, account: Account) {
    terminals().insert(id.to_string(), account);
}

/// Claude's session that a command line goes on with, where it names one.
pub(super) fn goes_on(cmd: &[String]) -> Option<String> {
    let args = cmd.iter().skip(1);
    let next = args.clone().skip(1).map(Some).chain([None]);
    args.zip(next)
        .filter_map(|(arg, next)| match arg.as_str() {
            "--resume" | "-r" => next.map(String::as_str),
            other => other.strip_prefix("--resume="),
        })
        .find(|id| uuid::Uuid::parse_str(id).is_ok())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run() -> SharedRun {
        SharedRun {
            spending: Arc::default(),
            run: "r".into(),
            session: "s".into(),
            agent: None,
            gateway: Gateway {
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
            assert_eq!(resolve(here, "s", None, None).await, Ok(None));
            let own = resolve(here, "s", None, Some(Account::Own)).await;
            assert_eq!(own, Ok(None));
            let shared = resolve(here, "s", None, Some(Account::Shared)).await;
            assert!(shared.is_err());
            assert!(SharedRun::begin(here, "s", None).await.is_err());
        }
    }

    /// Nobody answers: the run waits for a person, it doesn't pick another
    /// account.
    #[tokio::test]
    async fn no_answer_is_no_leave() {
        let soon = std::time::Duration::from_millis(20);
        let here = Arc::new(Spending::with_patience(soon).with_accounts());
        assert!(resolve(Some(&here), "s", None, None).await.is_err());
        assert!(SharedRun::begin(Some(&here), "s", None).await.is_err());
        let own = resolve(Some(&here), "s", None, Some(Account::Own)).await;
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

    fn cmd(words: &[&str]) -> Vec<String> {
        words.iter().map(|s| s.to_string()).collect()
    }

    /// A Claude in a terminal on the shared key: nothing of what it says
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
        assert!(e.unwrap_err().contains("only for Claude"));

        let run = term("aa-1", &["claude"], None).await.unwrap();
        assert!(run.is_some(), "the default");
        line("aa-1", session).await;
        for _ in 0..200 {
            if began_with(&db, session).await.unwrap().is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(began_with(&db, session).await, Ok(Some(Account::Shared)));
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

    #[test]
    fn only_claude_itself() {
        assert!(is_claude("claude") && is_claude("/home/a/.local/bin/claude"));
        assert!(!is_claude("bash") && !is_claude("claude-code-router") && !is_claude(""));
    }
}
