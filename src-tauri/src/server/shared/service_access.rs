//! A run's way to GitHub, on a server where the owner connected it
//! (`access::services`): an address on this computer and a pass for this one
//! run, never the key. The pass ends when the [`ServiceRun`] is dropped.
//!
//! Every run gets one, also when it may do nothing there yet: it can read what
//! it may do, and ask. **It is never a reason for a run not to start.** When
//! nobody answers, the run goes without.

use std::sync::Arc;
use std::time::Duration;

use super::ai_account::{is_claude, no_proxy_with_us, Gateway, Need};
use super::spending::{Agent, Answer, Say, Spending};
use crate::db::PaDb;
use crate::executor::SpawnSpec;

/// Where a run sends what it would send to `https://api.github.com`.
pub const URL_ENV: &str = "IKENGA_GITHUB_URL";
/// What it says there in place of a GitHub token. Not called a token: some
/// agents keep variables with that word from the commands they start.
pub const PASS_ENV: &str = "IKENGA_GITHUB_PASS";

/// Longer than an answer ever takes, and short enough to wait for.
const PATIENCE: Duration = Duration::from_secs(3);

/// For an agent that takes a note with its start. The address itself says
/// the rest, with what this run may do.
pub const NOTE: &str = "GitHub is connected through Ikenga. Send requests for GitHub's REST API \
     to $IKENGA_GITHUB_URL in place of https://api.github.com, with the header \"Authorization: \
     Bearer $IKENGA_GITHUB_PASS\". You never need a key: Ikenga adds it. Before the first one, \
     GET \"$IKENGA_GITHUB_URL/\" to read what you may do here, how to ask for more, and what to \
     do when a change waits for a person's answer. When something is refused, say so, and don't \
     try another way. The gh command and git don't go this way.";

/// The address and the pass.
#[derive(Clone, PartialEq, Eq)]
pub struct GithubPass(Gateway);

impl std::fmt::Debug for GithubPass {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Debug::fmt(&self.0, f)
    }
}

impl GithubPass {
    /// Give them to what `spec` starts. Everything else stays as it is.
    pub fn set(&self, spec: &mut SpawnSpec) {
        let direct = no_proxy_with_us(spec);
        spec.env(URL_ENV, &self.0.base_url);
        spec.env(PASS_ENV, &self.0.pass);
        spec.env("NO_PROXY", &direct);
        spec.env("no_proxy", &direct);
    }

    #[cfg(test)]
    pub(crate) fn made_up() -> Self {
        Self(Gateway {
            provider: Default::default(),
            base_url: "http://127.0.0.1:1".into(),
            pass: "ikg_made_up".into(),
        })
    }
}

/// A run's leave to go to GitHub, until it is dropped.
pub struct ServiceRun {
    spending: Arc<Spending>,
    run: String,
    session: String,
    agent: Option<Agent>,
    /// `None`: GitHub isn't connected, or nobody answered.
    pass: Option<GithubPass>,
}

impl Drop for ServiceRun {
    fn drop(&mut self) {
        self.spending.say(Say::ServicesOver {
            run: self.run.clone(),
        });
    }
}

impl ServiceRun {
    /// For one process that is about to start. `None`: there is nothing to
    /// connect here.
    pub async fn begin(
        spending: Option<&Arc<Spending>>,
        session: &str,
        agent: Option<Agent>,
    ) -> Option<Self> {
        // Made first: whatever becomes of this future, the pass ends.
        let mut run = Self {
            spending: spending.filter(|s| s.has_accounts())?.clone(),
            run: uuid::Uuid::new_v4().to_string(),
            session: session.to_string(),
            agent,
            pass: None,
        };
        run.pass = run.ask(Need::Pass).await.flatten();
        Some(run)
    }

    pub fn pass(&self) -> Option<GithubPass> {
        self.pass.clone()
    }

    /// Whether what it asks for is this seat's.
    pub fn is_for(&self, agent: Option<&Agent>) -> bool {
        self.agent.as_ref().map(|a| &a.id) == agent.map(|a| &a.id)
    }

    /// Before the process is used again. `true`: there is a new pass, so it
    /// has to be started again to have it. When GitHub was disconnected it
    /// goes on: the pass it has is refused, with the reason.
    pub async fn renew(&mut self) -> bool {
        let Some(answer) = self.ask(Need::Kept).await else {
            return false;
        };
        self.pass = answer;
        self.pass.is_some()
    }

    /// `None`: as it was, or nobody answered.
    async fn ask(&self, need: Need) -> Option<Option<GithubPass>> {
        let say = Say::Services {
            run: self.run.clone(),
            session: self.session.clone(),
            agent: self.agent.clone(),
            need,
        };
        let answer = tokio::time::timeout(PATIENCE, self.spending.ask(say)).await;
        match answer {
            Ok(Some(Answer::Services { gateway })) => Some(gateway.map(GithubPass)),
            Ok(Some(Answer::ServicesKept)) => None,
            _ => {
                tracing::warn!("services: no answer about GitHub for {}", self.session);
                None
            }
        }
    }
}

/// Before terminal `id` runs `cmd`, whatever that is. Keep it until the
/// terminal has ended.
pub async fn for_terminal(
    spending: Option<&Arc<Spending>>,
    db: Option<&PaDb>,
    id: Option<&str>,
    cmd: &[String],
) -> Option<ServiceRun> {
    spending.filter(|s| s.has_accounts())?;
    let agent = match (db, id, cmd.first().is_some_and(|c| is_claude(c))) {
        (Some(db), Some(id), true) => {
            let goes_on = super::ai_account::goes_on(cmd);
            super::spending::agent_of(db, id, "claude-code", goes_on.as_deref()).await
        }
        _ => None,
    };
    ServiceRun::begin(spending, id.unwrap_or("terminal"), agent).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn var(spec: &SpawnSpec, name: &str) -> Option<String> {
        let of = spec.env.vars.iter().filter(|(k, _)| k == name);
        of.last().map(|(_, v)| v.to_string_lossy().into_owned())
    }

    #[test]
    fn it_adds_to_what_a_run_has_and_takes_nothing_away() {
        let mut spec = SpawnSpec::new("sh");
        spec.env_clear();
        spec.env("GITHUB_TOKEN", "their own")
            .env("no_proxy", "intranet.example");
        let shared = Gateway {
            provider: Default::default(),
            base_url: "http://127.0.0.1:2".into(),
            pass: "ikr_made_up".into(),
        };
        shared.set(&mut spec);
        GithubPass::made_up().set(&mut spec);
        let of = |name| var(&spec, name);
        assert_eq!(of(URL_ENV).as_deref(), Some("http://127.0.0.1:1"));
        assert_eq!(of(PASS_ENV).as_deref(), Some("ikg_made_up"));
        assert_eq!(of("GITHUB_TOKEN").as_deref(), Some("their own"));
        assert_eq!(of("ANTHROPIC_AUTH_TOKEN").as_deref(), Some("ikr_made_up"));
        for name in ["NO_PROXY", "no_proxy"] {
            assert_eq!(of(name).as_deref(), Some("intranet.example,127.0.0.1"));
        }
    }

    #[test]
    fn a_pass_isnt_shown_where_it_is_logged() {
        let shown = format!("{:?}", GithubPass::made_up());
        assert!(!shown.contains("ikg_"), "{shown}");
    }

    #[tokio::test]
    async fn a_run_never_waits_long_and_never_fails_for_it() {
        assert!(ServiceRun::begin(None, "s", None).await.is_none());
        let alone = Arc::new(Spending::default());
        assert!(ServiceRun::begin(Some(&alone), "s", None).await.is_none());
        // Nobody answers this one.
        let with_accounts = Spending::with_patience(Duration::from_millis(20));
        let with_accounts = Arc::new(with_accounts.with_accounts());
        let mut run = ServiceRun::begin(Some(&with_accounts), "s", None).await.unwrap();
        assert_eq!(run.pass(), None);
        assert!(!run.renew().await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_terminal_can_go_there_until_it_ends() {
        use crate::access::services::tests::{status, Server};

        let server = Server::new().await;
        let part = server.bos_part();
        let dir = tempfile::tempdir().unwrap();
        let cmd = ["/bin/sh", "-c", "env > seen"].map(str::to_string).to_vec();
        let run = for_terminal(Some(&part), None, Some("t"), &cmd).await.unwrap();
        let pty = Arc::new(crate::pty::PtyManager::new());
        let id = pty.spawn_headless(crate::pty::SpawnOpts {
            terminal_id: Some("t".into()),
            title: None,
            cwd: dir.path().to_string_lossy().into_owned(),
            cmd,
            env: Default::default(),
            rows: 24,
            cols: 80,
            gateway: None,
            github: run.pass(),
        });
        pty.wait_for_exit(&id.await.unwrap()).await;
        let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
        let of = |name: &str| {
            let line = seen.lines().find_map(|l| l.strip_prefix(&format!("{name}=")));
            line.unwrap().to_string()
        };
        let (url, pass) = (of(URL_ENV), of(PASS_ENV));
        assert_eq!(status(&url, &pass, "/").await, 200);
        drop(run);
        for _ in 0..200 {
            if status(&url, &pass, "/").await == 401 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the pass outlived its terminal");
    }
}
