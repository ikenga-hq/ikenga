//! What a headless run may spend, and what it cost (`shared::spending`).

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt;

use super::{
    engine_command, guard_identity, resolve_engine, spawn_engine_child_with, ChiEnv,
    ENGINE_PIPED_OPTS,
};
use crate::db::PaDb;
use crate::executor::PipedOpts;
use crate::server::shared::ai_account::{self, Account, Gateway, SharedRun};
use crate::server::shared::ai_provider::Provider;
use crate::server::shared::service_access::{GithubPass, ServiceRun};
use crate::server::shared::session_host::codex;
use crate::server::shared::spending::{
    self, claude_goes_elsewhere, Agent, Allowance, Amount, Billing, Cost, Spending, LIMIT_CODE,
    STOPPED_CODE,
};

/// A persistent run with an amount to keep to: the detached runner builds its
/// own argv and can't be told.
pub(super) const LIMIT_NOT_DETACHABLE_WARNING: &str =
    "persistent run fell back to in-process: a spending limit applies, and the detached \
     chi-runner cannot be told how much it may spend, so it will not survive a restart";

/// A persistent run on a shared key: its pass ends with this process.
pub(super) const SHARED_KEY_NOT_DETACHABLE_WARNING: &str =
    "persistent run fell back to in-process: it uses a shared key, which a detached \
     chi-runner cannot, so it will not survive a restart";

/// What a run that used up its amount ends with.
pub(super) const OUT_OF_BUDGET: &str = "Claude stopped because the spending limit is close";

/// One run, from asking for it to its cost.
pub(super) struct Spent {
    spending: Arc<Spending>,
    /// One turn: a resumed run is another.
    turn: String,
    run_id: String,
    engine: String,
    provider: String,
    agent: Option<Agent>,
    billing: Option<Billing>,
    allowance: Option<Allowance>,
    cwd: String,
    resumed: bool,
    account: Option<Account>,
    /// Its leave to use the shared key. The server counts what it asks for.
    shared: Option<SharedRun>,
    /// Its leave to go to GitHub.
    github: Option<ServiceRun>,
}

/// What starts now.
pub(super) struct Starting<'a> {
    pub run_id: &'a str,
    pub engine: &'a str,
    pub model: Option<&'a str>,
    pub cwd: &'a str,
    pub resumes: Option<&'a str>,
}

impl Spent {
    /// `Err` (`spending_limit: …`): a limit is reached, and nothing may start.
    /// `Ok(None)`: nothing here keeps track.
    pub(super) async fn ask(env: &ChiEnv, run: Starting<'_>) -> Result<Option<Self>, String> {
        let Some(spending) = spending::here() else {
            return Ok(None);
        };
        let agent = match spending::seat() {
            Some(seat) => Some(seat),
            None => spending::agent_of(&env.db, run.run_id, run.engine, run.resumes).await,
        };
        let may = spending.not_stopped(agent.as_ref()).await;
        may.map_err(|why| format!("{STOPPED_CODE}: {why}"))?;
        let mut spent = Self {
            spending,
            turn: uuid::Uuid::new_v4().to_string(),
            run_id: run.run_id.into(),
            engine: run.engine.into(),
            provider: provider(run.engine, run.model),
            agent,
            billing: None,
            allowance: None,
            cwd: run.cwd.into(),
            resumed: run.resumes.is_some(),
            account: None,
            shared: None,
            github: None,
        };
        // On a shared key the server keeps count. The others are asked below.
        if let Some(provider) = ai_account::provider_of(run.engine, run.model) {
            spent.choose_account(env, provider, run.resumes).await?;
            if spent.account == Some(Account::Shared) {
                return spent.on_the_shared_key(provider).await.map(Some);
            }
        }
        // A person's own sign-in is in no limit. Only asked now if that
        // matters.
        if spent.spending.limited() != Some(false) {
            spent.who_pays(env).await;
        }
        if spent.billing != Some(Billing::OwnSignIn) {
            // Only Claude can be told how much. The others aren't started
            // once the limit is reached.
            let look_only = run.engine != "claude-code";
            let allowed = spent
                .spending
                .allow_as(&spent.turn, &spent.run_id, spent.agent.clone(), look_only)
                .await;
            spent.allowance = Some(allowed.map_err(|why| format!("{LIMIT_CODE}: {why}"))?);
        }
        Ok(Some(spent))
    }

    async fn choose_account(
        &mut self,
        env: &ChiEnv,
        provider: Provider,
        resumes: Option<&str>,
    ) -> Result<(), String> {
        let (spending, agent) = (Some(&self.spending), self.agent.clone());
        let account = match resumes {
            Some(id) => {
                ai_account::resolve_going_on(spending, &env.db, provider, id, &self.run_id, agent)
                    .await
            }
            None => ai_account::resolve(spending, provider, &self.run_id, agent, None).await,
        };
        self.account = account.map_err(refused)?;
        Ok(())
    }

    async fn on_the_shared_key(mut self, provider: Provider) -> Result<Self, String> {
        let (run, agent) = (&self.run_id, self.agent.clone());
        let look = self.spending.allow_as(&self.turn, run, agent, true).await;
        self.allowance = Some(look.map_err(|why| format!("{LIMIT_CODE}: {why}"))?);
        let shared =
            SharedRun::begin(Some(&self.spending), provider, run, self.agent.clone()).await;
        self.shared = Some(shared.map_err(refused)?);
        Ok(self)
    }

    pub(super) fn account(&self) -> Option<Account> {
        self.account
    }

    pub(super) fn gateway(&self) -> Option<Gateway> {
        self.shared.as_ref().map(SharedRun::gateway)
    }

    /// For what starts now, and ends with this process.
    pub(super) async fn to_github(&mut self) -> Option<GithubPass> {
        let (spending, agent) = (Some(&self.spending), self.agent.clone());
        self.github = ServiceRun::begin(spending, &self.run_id, agent).await;
        self.github.as_ref().and_then(ServiceRun::pass)
    }

    pub(super) fn budget(&self) -> Option<f64> {
        self.allowance.as_ref().and_then(|a| a.budget_usd)
    }

    async fn who_pays(&mut self, env: &ChiEnv) {
        let (engine, cwd) = (self.engine.as_str(), self.cwd.as_str());
        let ask = async {
            match engine {
                "claude-code" => claude_billing(env, cwd).await,
                "codex" => codex::billing(env, cwd).await,
                _ => Billing::Unknown,
            }
        };
        // `codex exec` takes this before any sign-in. Its server doesn't.
        let with_a_key = std::env::var_os("CODEX_API_KEY").is_some_and(|v| !v.is_empty());
        self.billing = Some(if engine == "codex" && with_a_key {
            Billing::Key
        } else {
            self.spending.who_pays(engine, ask).await
        });
    }

    /// The run is over. `total`: Claude's session and what that has cost.
    pub(super) async fn finish(mut self, env: &ChiEnv, total: Option<(String, f64)>) {
        if self.shared.is_some() {
            return;
        }
        if self.engine == "claude-code" && self.billing.is_none() {
            self.who_pays(env).await;
        }
        let amount = match total {
            Some((session, usd)) => Amount::Total {
                meter: format!("{}:{session}", self.engine),
                usd,
                before: (!self.resumed).then_some(0.0),
            },
            None => Amount::NotKnown { usage: None },
        };
        if self.agent.is_none() {
            // It may have been given a seat since.
            self.agent = spending::agent_of(&env.db, &self.run_id, &self.engine, None).await;
        }
        self.spending.record(Cost {
            run: self.turn.clone(),
            session: self.run_id.clone(),
            agent: self.agent.take(),
            engine: self.engine.clone(),
            provider: self.provider.clone(),
            billing: self.billing.unwrap_or(Billing::Unknown),
            at: chrono::Utc::now().timestamp_millis(),
            seq: 0,
            amount,
        });
        // Only now: what it spent must be known before its share is free.
        drop(self.allowance.take());
    }
}

fn refused(why: String) -> String {
    format!("{}: {why}", ai_account::CODE)
}

fn provider(engine: &str, model: Option<&str>) -> String {
    match engine {
        "claude-code" => "anthropic".into(),
        "codex" => "openai".into(),
        "antigravity-cli" => "google".into(),
        _ => match model.and_then(|m| m.split_once('/')) {
            Some((provider, _)) => provider.into(),
            None => engine.into(),
        },
    }
}

/// A run of an engine that is no process of its own (openrouter), which
/// doesn't say what it cost.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) async fn record_not_known(db: &PaDb, run_id: &str, engine: &str) {
    let Some(spending) = spending::here() else {
        return;
    };
    spending.record(Cost {
        run: uuid::Uuid::new_v4().to_string(),
        session: run_id.into(),
        agent: spending::agent_of(db, run_id, engine, None).await,
        engine: engine.into(),
        provider: engine.into(),
        billing: Billing::Key,
        at: chrono::Utc::now().timestamp_millis(),
        seq: 0,
        amount: Amount::NotKnown { usage: None },
    });
}

/// Claude's own word for how it is signed in. No key or token is in it.
pub(crate) async fn claude_billing(env: &ChiEnv, cwd: &str) -> Billing {
    match tokio::time::timeout(Duration::from_secs(10), auth_status(env, cwd)).await {
        Ok(Ok(status)) => billing_of(&status),
        _ => Billing::Unknown,
    }
}

async fn auth_status(env: &ChiEnv, cwd: &str) -> Result<Value, String> {
    guard_identity()?;
    let launch = resolve_engine("claude", &env.reporting_resolver(), cwd).await?;
    let args = ["auth", "status", "--json"].map(str::to_string);
    let cmd = engine_command(&launch, &args, cwd, true);
    let opts = PipedOpts {
        kill_on_drop: true,
        ..ENGINE_PIPED_OPTS
    };
    let (_child, stdin, stdout, stderr) = spawn_engine_child_with(cmd, opts)?;
    drop((stdin, stderr));
    let mut said = String::new();
    let mut stdout = stdout.take(64 * 1024);
    stdout
        .read_to_string(&mut said)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&said).map_err(|e| e.to_string())
}

fn billing_of(status: &Value) -> Billing {
    let text = |k: &str| status[k].as_str().unwrap_or_default();
    match text("authMethod") {
        _ if status["apiKeySource"].is_string() => Billing::Key,
        "claude.ai" | "oauth_token"
            if text("apiProvider") == "firstParty" && !claude_goes_elsewhere() =>
        {
            Billing::OwnSignIn
        }
        "api_key" | "api_key_helper" => Billing::Key,
        _ => Billing::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_says_who_pays() {
        let own = json!({ "authMethod": "claude.ai", "apiProvider": "firstParty" });
        if !claude_goes_elsewhere() {
            assert_eq!(billing_of(&own), Billing::OwnSignIn);
        }
        let key = json!({ "authMethod": "api_key", "apiKeySource": "ANTHROPIC_API_KEY" });
        assert_eq!(billing_of(&key), Billing::Key);
        // A key wins over a sign-in: Claude uses it first.
        let both = json!({
            "authMethod": "claude.ai", "apiProvider": "firstParty",
            "apiKeySource": "ANTHROPIC_API_KEY",
        });
        assert_eq!(billing_of(&both), Billing::Key);
        for unclear in [
            json!({ "authMethod": "none" }),
            json!({ "authMethod": "claude.ai", "apiProvider": "bedrock" }),
            json!({}),
        ] {
            assert_eq!(billing_of(&unclear), Billing::Unknown, "{unclear}");
        }
    }
}
