//! Spending, on the side that runs engines: ask before a turn, say what it
//! cost, and hear when limits change.
//!
//! The amounts and limits live in the access store (`access::spending`),
//! which most processes that run an engine must not open. So everything goes
//! through one [`Spending`]: a queue of [`Say`]s, carried to whoever has the
//! store and answered with an [`Outcome`].
//!
//! | process | carried by |
//! |---|---|
//! | the daemon of one person | a task beside the store (`access::spending::serve_here`) |
//! | a person's part of a server with accounts | the broker, which fetches it (`server::spending_channel`) |
//! | the desktop app | a call to its daemon (`commands::spending`) |
//!
//! Nothing here names the person. Whoever has the store knows whose process
//! it is talking to.
//!
//! **When the store can't be reached.** Costs are kept and sent later. A turn
//! waits [`PATIENCE`] for its answer; without one it goes ahead if the last
//! answer said that no limit applies here, and otherwise it waits in the
//! conversation and is tried again. A desktop that has no lasting daemon can
//! have no limits, so nothing waits there.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{oneshot, watch, Notify};
use tokio::time::Instant;

use crate::db::PaDb;
use crate::server::shared::ai_account::{self, Account, Gateway, Need};
use crate::server::shared::ai_provider::Provider;
use crate::server::shared::notifications::{self, Coalesce, NewNotification, NotificationKind};

/// The code of a refusal, and of the notice in the conversation.
pub const LIMIT_CODE: &str = "spending_limit";
/// The code of the notice that an engine's costs are in no figure.
pub const NOT_COUNTED: &str = "cost_not_counted";
/// Emitted, without a payload, when anything about spending changed.
pub const CHANGED_EVENT: &str = "spending://changed";

/// How long a turn waits to hear whether it may start.
pub const PATIENCE: Duration = Duration::from_secs(8);
/// A conversation held at a limit looks again this often: a month ends
/// without anybody saying so.
pub const LOOK_AGAIN: Duration = Duration::from_secs(30);
/// How long an engine's word on who pays is good for elsewhere.
const PAID_BY_FOR: Duration = Duration::from_secs(300);
/// More unsent costs than this, and the oldest are dropped.
const CAPACITY: usize = 4096;

/// The code of a refusal to start an agent whose access was stopped.
pub const STOPPED_CODE: &str = "agent_stopped";
const NOT_TOLD: &str =
    "Ikenga can't check right now whether this agent may start, so nothing was started. Try again \
     in a moment.";
const NOT_CHECKED: &str =
    "Ikenga can't check the spending limit right now, so this waits. It is tried again by itself.";

/// Who pays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Billing {
    /// A key: every use is charged.
    Key,
    /// The person's own plan. Theirs to see, and in no limit.
    OwnSignIn,
    Unknown,
}

impl Billing {
    pub const fn as_str(self) -> &'static str {
        match self {
            Billing::Key => "key",
            Billing::OwnSignIn => "own_sign_in",
            Billing::Unknown => "unknown",
        }
    }

    /// From what Claude says its key comes from (`apiKeySource`). With a
    /// gateway or another cloud it says "none" too, so those stay unknown.
    pub fn of_claude(key_source: &str, elsewhere: bool) -> Self {
        match key_source {
            "none" | "oauth" if elsewhere => Billing::Unknown,
            "none" | "oauth" => Billing::OwnSignIn,
            "" => Billing::Unknown,
            _ => Billing::Key,
        }
    }
}

/// Whether Claude is set up to reach its model some other way than Anthropic
/// with the person's sign-in. Only whether these are set, never their values.
pub fn claude_goes_elsewhere() -> bool {
    [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ]
    .iter()
    .any(|name| std::env::var_os(name).is_some_and(|v| !v.is_empty()))
}

/// The seat a run belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Amount {
    /// The engine's running total for one of its own sessions.
    Total {
        /// `<engine>:<its session id>`: the same wherever that session is
        /// carried on, so moving it to a terminal and back counts once.
        meter: String,
        usd: f64,
        /// Where the total stood before this, if this meter has never been
        /// seen. `None`: it had started already and nobody knows.
        before: Option<f64>,
    },
    /// The engine doesn't say, and there are no prices to work it out from.
    NotKnown { usage: Option<Value> },
}

/// What one run cost, or has cost so far.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cost {
    /// One row: a turn, or a terminal with one engine session.
    pub run: String,
    /// The conversation or terminal it happened in.
    pub session: String,
    pub agent: Option<Agent>,
    pub engine: String,
    pub provider: String,
    pub billing: Billing,
    /// Unix ms.
    pub at: i64,
    /// Rises with every report of this process: tells a report that is sent
    /// twice, or late, from a new one. Set by [`Spending::record`].
    #[serde(default)]
    pub seq: i64,
    pub amount: Amount,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "say", rename_all = "snake_case")]
pub enum Say {
    /// May this run start, and what may it spend?
    Reserve {
        run: String,
        session: String,
        agent: Option<Agent>,
        /// Only whether a limit is reached, so nothing is set aside: for an
        /// engine that can't be told what it may spend, and on the shared key,
        /// where each request is counted by itself.
        #[serde(default)]
        look_only: bool,
    },
    /// May this agent start anything? Asked before each of its runs, also one
    /// that no limit counts (`access::agents`).
    Stopped {
        agent: Agent,
    },
    Cost(Cost),
    /// The run is over: what it left of its share is free again.
    Release {
        run: String,
    },
    /// Which account does this run use, and what does it need for it
    /// (`server::shared::ai_account`)?
    Account {
        run: String,
        session: String,
        agent: Option<Agent>,
        /// Whose key it would be.
        #[serde(default)]
        provider: Provider,
        /// `None`: the person's default.
        account: Option<Account>,
        need: Need,
    },
    /// The run is over, and its pass with it.
    AccountOver {
        run: String,
    },
    /// Leave for this run to reach the services that are connected
    /// (`server::shared::service_access`).
    Services {
        run: String,
        session: String,
        agent: Option<Agent>,
        need: Need,
    },
    ServicesOver {
        run: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: u64,
    #[serde(flatten)]
    pub say: Say,
}

/// Everything not yet acknowledged, oldest first. Sent again whole until it
/// is.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Batch {
    /// Which process this is: shares set aside for it end with it.
    pub from: String,
    pub messages: Vec<Message>,
    /// The newest notice taken in: those up to it needn't be kept.
    #[serde(default)]
    pub shown: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "answer", rename_all = "snake_case")]
pub enum Answer {
    /// `None`: no limit applies.
    Go {
        budget_usd: Option<f64>,
    },
    Wait {
        message: String,
    },
    /// The person's own sign-in.
    OwnAccount,
    /// The shared key. `None`: the pass this run has is still good, or
    /// none was asked for.
    SharedKey {
        gateway: Option<Gateway>,
    },
    /// Not with the account that was asked for, and why.
    NoAccount {
        message: String,
    },
    /// Where the run reaches GitHub. `None`: it isn't connected.
    Services {
        gateway: Option<Gateway>,
    },
    /// The pass this run has is still good.
    ServicesKept,
}

/// Something to show in the person's notifications.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "notice", rename_all = "snake_case")]
pub enum Notice {
    Show {
        key: String,
        title: String,
        body: String,
        action: Value,
        /// It waits for an answer. Otherwise it is only news.
        needs_you: bool,
    },
    Over {
        key: String,
    },
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Outcome {
    /// Every message dealt with, and the answers to those that asked.
    pub done: Vec<(u64, Option<Answer>)>,
    /// By rising number; they come again until [`Batch::shown`] says so.
    #[serde(default)]
    pub notices: Vec<(i64, Notice)>,
    /// Something about spending changed since the last outcome.
    #[serde(default)]
    pub changed: bool,
    /// Whether any limit can apply to this person or their agents. `None`:
    /// not looked at.
    #[serde(default)]
    pub limited: Option<bool>,
    /// The shared key or GitHub's, or who may use one, changed since the last
    /// outcome.
    #[serde(default)]
    pub accounts_changed: bool,
}

struct State {
    next: u64,
    out: VecDeque<Message>,
    asked: HashMap<u64, oneshot::Sender<Answer>>,
    /// Runs with a share, so the carrier knows to keep in touch.
    reserved: usize,
    limited: Option<bool>,
    dropped: u64,
    seq: i64,
    shown: i64,
}

pub struct Spending {
    from: String,
    state: Mutex<State>,
    waiting: Notify,
    changed: watch::Sender<u64>,
    patience: Duration,
    /// Who pays for each engine here, as far as it was asked, and when.
    paid_by: Mutex<HashMap<String, (Instant, Billing)>>,
    /// This is a person's part of a server with accounts, where an AI key
    /// can be shared.
    accounts: bool,
}

impl Default for Spending {
    fn default() -> Self {
        Self::with_patience(PATIENCE)
    }
}

impl Spending {
    pub fn with_patience(patience: Duration) -> Self {
        Self {
            from: uuid::Uuid::new_v4().to_string(),
            state: Mutex::new(State {
                next: 1,
                out: VecDeque::new(),
                asked: HashMap::new(),
                reserved: 0,
                limited: None,
                dropped: 0,
                seq: 0,
                shown: 0,
            }),
            waiting: Notify::new(),
            changed: watch::channel(0).0,
            patience,
            paid_by: Mutex::default(),
            accounts: false,
        }
    }

    pub fn with_accounts(mut self) -> Self {
        self.accounts = true;
        self
    }

    pub fn has_accounts(&self) -> bool {
        self.accounts
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn push(state: &mut State, say: Say) -> u64 {
        if state.out.len() >= CAPACITY {
            // A question or a release is small and must not be lost.
            if let Some(i) = state.out.iter().position(|m| matches!(m.say, Say::Cost(_))) {
                state.out.remove(i);
                state.dropped += 1;
                if state.dropped == 1 {
                    tracing::warn!("spending: costs can't be saved, and the oldest are dropped");
                }
            }
        }
        let id = state.next;
        state.next += 1;
        state.out.push_back(Message { id, say });
        id
    }

    // ── for whoever runs an engine ──────────────────────────────────────

    /// Ask to start `run`. `Err`: it has to wait, and why, in plain words.
    /// Keep the [`Allowance`] until the run is over.
    pub async fn allow(
        self: &Arc<Self>,
        run: &str,
        session: &str,
        agent: Option<Agent>,
    ) -> Result<Allowance, String> {
        self.allow_as(run, session, agent, false).await
    }

    /// `look_only`: see [`Say::Reserve`].
    pub async fn allow_as(
        self: &Arc<Self>,
        run: &str,
        session: &str,
        agent: Option<Agent>,
        look_only: bool,
    ) -> Result<Allowance, String> {
        let (tx, rx) = oneshot::channel();
        // Made first: whatever happens to this future, the share is given
        // back.
        let mut allowance = Allowance {
            spending: self.clone(),
            run: run.to_string(),
            budget_usd: None,
        };
        let id = {
            let mut state = self.lock();
            state.reserved += 1;
            let id = Self::push(
                &mut state,
                Say::Reserve {
                    run: run.to_string(),
                    session: session.to_string(),
                    agent,
                    look_only,
                },
            );
            state.asked.insert(id, tx);
            id
        };
        self.waiting.notify_one();
        match tokio::time::timeout(self.patience, rx).await {
            Ok(Ok(Answer::Go { budget_usd })) => {
                allowance.budget_usd = budget_usd;
                Ok(allowance)
            }
            Ok(Ok(Answer::Wait { message })) => Err(message),
            _ => {
                let mut state = self.lock();
                state.asked.remove(&id);
                state.out.retain(|m| m.id != id);
                match state.limited {
                    Some(false) => Ok(allowance),
                    _ => {
                        // The allowance locks to give the share back.
                        drop(state);
                        Err(NOT_CHECKED.to_string())
                    }
                }
            }
        }
    }

    /// Before anything of `agent`'s starts. `Err`: its access was stopped, or
    /// nobody could say whether it was.
    pub async fn not_stopped(&self, agent: Option<&Agent>) -> Result<(), String> {
        let Some(agent) = agent.filter(|_| self.accounts).cloned() else {
            return Ok(());
        };
        match self.ask(Say::Stopped { agent }).await {
            Some(Answer::Go { .. }) => Ok(()),
            Some(Answer::Wait { message }) => Err(message),
            _ => Err(NOT_TOLD.into()),
        }
    }

    /// Ask for something and wait for the answer. `None`: there was none in
    /// time, and the question is taken back.
    pub(super) async fn ask(&self, say: Say) -> Option<Answer> {
        /// Also when nobody waits for it any more.
        struct TakeBack<'a>(&'a Spending, u64);
        impl Drop for TakeBack<'_> {
            fn drop(&mut self) {
                let mut state = self.0.lock();
                state.asked.remove(&self.1);
                state.out.retain(|m| m.id != self.1);
            }
        }
        let (tx, rx) = oneshot::channel();
        let question = {
            let mut state = self.lock();
            let id = Self::push(&mut state, say);
            state.asked.insert(id, tx);
            TakeBack(self, id)
        };
        self.waiting.notify_one();
        let answer = tokio::time::timeout(self.patience, rx).await;
        drop(question);
        answer.ok()?.ok()
    }

    pub(super) fn say(&self, say: Say) {
        Self::push(&mut self.lock(), say);
        self.waiting.notify_one();
    }

    /// Who pays for `engine` here: `ask`, at most once in [`PAID_BY_FOR`].
    pub async fn who_pays(&self, engine: &str, ask: impl Future<Output = Billing>) -> Billing {
        let known = {
            let paid_by = self.paid_by.lock().unwrap_or_else(|e| e.into_inner());
            paid_by.get(engine).copied()
        };
        if let Some((_, billing)) = known.filter(|(t, _)| t.elapsed() < PAID_BY_FOR) {
            return billing;
        }
        let billing = ask.await;
        self.now_paid_by(engine, billing);
        billing
    }

    /// The engine said so itself.
    pub fn now_paid_by(&self, engine: &str, billing: Billing) {
        let mut paid_by = self.paid_by.lock().unwrap_or_else(|e| e.into_inner());
        paid_by.insert(engine.to_string(), (Instant::now(), billing));
    }

    /// The next [`Cost::seq`], for a report that isn't recorded at once.
    pub fn stamp(&self) -> i64 {
        // The clock, so that it goes on rising after a restart.
        let now = chrono::Utc::now().timestamp_micros();
        let mut state = self.lock();
        state.seq = now.max(state.seq + 1);
        state.seq
    }

    /// Say what a run has cost. Never waits.
    pub fn record(&self, mut cost: Cost) {
        if cost.seq == 0 {
            cost.seq = self.stamp();
        }
        {
            let mut state = self.lock();
            supersede(&mut state.out, &mut cost);
            Self::push(&mut state, Say::Cost(cost));
        }
        self.waiting.notify_one();
    }

    /// Moves when a limit, an answer or an amount changed.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    // ── for whoever carries it ──────────────────────────────────────────

    /// What to carry, waiting up to `wait` for the first message.
    pub async fn take(&self, wait: Duration) -> Batch {
        let deadline = Instant::now() + wait;
        loop {
            let (messages, shown) = {
                let state = self.lock();
                let messages: Vec<Message> = state.out.iter().cloned().collect();
                (messages, state.shown)
            };
            let left = deadline.saturating_duration_since(Instant::now());
            if !messages.is_empty() || left.is_zero() {
                return Batch {
                    from: self.from.clone(),
                    messages,
                    shown,
                };
            }
            let _ = tokio::time::timeout(left, self.waiting.notified()).await;
        }
    }

    /// Whether a run here has a share set aside: the store lets go of the
    /// shares of a process it hasn't heard from.
    pub fn holds_shares(&self) -> bool {
        self.lock().reserved > 0
    }

    /// Take in an outcome. The notices are the caller's to show ([`show`]).
    pub fn deliver(&self, outcome: Outcome) -> Vec<Notice> {
        let mut answers = Vec::new();
        let mut notices = Vec::new();
        {
            let mut state = self.lock();
            for (id, notice) in outcome.notices {
                if id > state.shown {
                    state.shown = id;
                    notices.push(notice);
                }
            }
            if outcome.limited.is_some() {
                state.limited = outcome.limited;
            }
            for (id, answer) in outcome.done {
                state.out.retain(|m| m.id != id);
                if let (Some(tx), Some(answer)) = (state.asked.remove(&id), answer) {
                    answers.push((tx, answer));
                }
            }
        }
        for (tx, answer) in answers {
            let _ = tx.send(answer);
        }
        if outcome.changed {
            self.changed.send_modify(|n| *n += 1);
        }
        notices
    }

    /// There is no store, so there are no limits and nowhere to keep costs.
    pub fn nothing_kept(&self) {
        let done = {
            let state = self.lock();
            let answer = |m: &Message| match m.say {
                Say::Reserve { .. } | Say::Stopped { .. } => Some(Answer::Go { budget_usd: None }),
                Say::Account { .. } => Some(Answer::OwnAccount),
                Say::Services { .. } => Some(Answer::Services { gateway: None }),
                _ => None,
            };
            state.out.iter().map(|m| (m.id, answer(m))).collect()
        };
        self.deliver(Outcome {
            done,
            ..Outcome::default()
        });
    }

    /// The last word on whether limits can apply here.
    pub fn limited(&self) -> Option<bool> {
        self.lock().limited
    }

    /// Before the first outcome: what the last process here was told.
    pub fn assume_limited(&self, limited: bool) {
        self.lock().limited.get_or_insert(limited);
    }

    fn release(&self, run: &str) {
        {
            let mut state = self.lock();
            state.reserved = state.reserved.saturating_sub(1);
            Self::push(&mut state, Say::Release { run: run.into() });
        }
        self.waiting.notify_one();
    }
}

/// A later total says all an unsent one did, so only the later one is kept.
fn supersede(out: &mut VecDeque<Message>, cost: &mut Cost) {
    let Amount::Total { meter, usd, before } = &mut cost.amount else {
        return;
    };
    let earlier = out.iter().position(|m| {
        matches!(&m.say, Say::Cost(c)
            if c.run == cost.run && c.billing == cost.billing && c.agent == cost.agent
                && month_of(c.at) == month_of(cost.at)
                && matches!(&c.amount, Amount::Total { meter: m, usd: u, .. }
                    if m == meter && *u <= *usd))
    });
    // One that asked in between may depend on the order.
    if let Some(i) = earlier {
        if out.iter().skip(i).all(|m| matches!(m.say, Say::Cost(_))) {
            if let Some(Message {
                say:
                    Say::Cost(Cost {
                        amount: Amount::Total { before: b, .. },
                        ..
                    }),
                ..
            }) = out.remove(i)
            {
                *before = b;
            }
        }
    }
}

/// `YYYY-MM` where this computer is.
pub fn month_of(at_ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(at_ms).earliest() {
        Some(t) => t.format("%Y-%m").to_string(),
        None => "1970-01".to_string(),
    }
}

/// A run's leave to spend. Dropping it gives back what was set aside, so
/// every way a turn can end does.
pub struct Allowance {
    spending: Arc<Spending>,
    run: String,
    /// What it may spend. `None`: no limit applies.
    pub budget_usd: Option<f64>,
}

impl std::fmt::Debug for Allowance {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Allowance")
            .field("budget_usd", &self.budget_usd)
            .finish()
    }
}

impl Drop for Allowance {
    fn drop(&mut self) {
        self.spending.release(&self.run);
    }
}

// ─── this process's one ─────────────────────────────────────────────────────

static HERE: OnceLock<Arc<Spending>> = OnceLock::new();

/// Once per process, before anything runs an engine.
pub fn install(spending: Arc<Spending>) {
    if HERE.set(spending).is_err() {
        tracing::warn!("spending: already set up; keeping the first");
    }
}

/// `None`: nothing here keeps track (tests, and a daemon without a data
/// folder).
pub fn here() -> Option<Arc<Spending>> {
    #[cfg(test)]
    if let Ok(spending) = IN_TEST.try_with(Clone::clone) {
        return Some(spending);
    }
    HERE.get().cloned()
}

#[cfg(test)]
tokio::task_local! {
    /// Stands in for [`HERE`], which every test in the process would share.
    pub(crate) static IN_TEST: Arc<Spending>;
}

/// `work` for a task of its own, with [`IN_TEST`] as it is here.
#[cfg(test)]
pub(crate) fn in_this_test<F: std::future::Future>(
    work: F,
) -> impl std::future::Future<Output = F::Output> {
    let here = IN_TEST.try_with(Clone::clone).ok();
    async move {
        match here {
            Some(spending) => IN_TEST.scope(spending, work).await,
            None => work.await,
        }
    }
}

tokio::task_local! {
    static SEAT: Agent;
}

/// Run `f`, which may start a run for this seat: the run is bound to the seat
/// only once it has started.
pub async fn for_seat<F: Future>(seat: Agent, f: F) -> F::Output {
    SEAT.scope(seat, f).await
}

/// The seat [`for_seat`] is starting a run for.
pub fn seat() -> Option<Agent> {
    SEAT.try_with(Clone::clone).ok()
}

// ─── the person's own database ──────────────────────────────────────────────

/// The seat that has this conversation or terminal, by its own id or by the
/// engine's session.
pub async fn agent_of(
    db: &PaDb,
    session: &str,
    engine: &str,
    external_id: Option<&str>,
) -> Option<Agent> {
    let pool = db.ensure_pool().await.ok()?;
    let found: Result<Option<(String, String)>, _> = sqlx::query_as(
        "SELECT id, name FROM iyke_seats \
         WHERE session_ref = ?1 OR (engine_id = ?2 AND external_id = ?3) \
         ORDER BY session_ref = ?1 DESC LIMIT 1",
    )
    .bind(session)
    .bind(engine)
    .bind(external_id)
    .fetch_optional(&pool)
    .await;
    match found {
        Ok(row) => row.map(|(id, name)| Agent { id, name }),
        Err(e) => {
            tracing::warn!("spending: seats: {e}");
            None
        }
    }
}

/// Put notices in the person's notifications.
pub async fn show(db: &PaDb, notices: Vec<Notice>) {
    for notice in notices {
        match notice {
            Notice::Show {
                key,
                title,
                body,
                action,
                needs_you,
            } => {
                notifications::record_with_db(
                    db,
                    NewNotification {
                        kind: NotificationKind::System,
                        title,
                        body: Some(body),
                        action: Some(action),
                        source: "spending".into(),
                        dedupe_key: Some(key.clone()),
                        coalesce: if needs_you {
                            Coalesce::WhileUnresolved
                        } else {
                            Coalesce::Once
                        },
                    },
                )
                .await;
                if !needs_you {
                    // Told, and nothing to do: it must not wait for an answer.
                    notifications::resolve_key_with_db(db, &key).await;
                }
            }
            Notice::Over { key } => notifications::resolve_key_with_db(db, &key).await,
        }
    }
}

// ─── terminals ──────────────────────────────────────────────────────────────

/// What Claude's status line in a terminal says about money. `None`: nothing
/// spent yet.
///
/// The total belongs to the Claude session, which can outlive the terminal
/// and be carried on elsewhere; the store takes only what was added.
pub fn terminal_cost(terminal: &str, line: &Value, now: i64) -> Option<Cost> {
    let session = line["session_id"].as_str().filter(|s| !s.is_empty())?;
    let usd = line["cost"]["total_cost_usd"]
        .as_f64()
        .filter(|t| t.is_finite() && *t > 0.0)?;
    // Before its first answer here, a total comes from an earlier sitting.
    let fresh = line["context_window"]["current_usage"].is_object();
    Some(Cost {
        run: format!("term:{terminal}:{session}"),
        session: terminal.to_string(),
        agent: None,
        engine: "claude-code".into(),
        provider: "anthropic".into(),
        // Claude only has these for somebody signed in with a plan.
        billing: if line["rate_limits"].is_object() {
            Billing::OwnSignIn
        } else {
            Billing::Unknown
        },
        at: now,
        seq: 0,
        amount: Amount::Total {
            meter: format!("claude-code:{session}"),
            usd,
            before: Some(if fresh { 0.0 } else { usd }),
        },
    })
}

/// Record a status line. Claude sends one every few hundred milliseconds
/// while it works, nearly always with the same total.
pub fn on_statusline(db: Option<Arc<PaDb>>, terminal: &str, line: &Value) {
    static LAST: OnceLock<Mutex<HashMap<String, (u64, Billing)>>> = OnceLock::new();
    let Some(spending) = here() else { return };
    if let Some(session) = line["session_id"].as_str().filter(|s| !s.is_empty()) {
        ai_account::keep_for_terminal(db.clone(), terminal, session);
    }
    if ai_account::of_terminal(terminal) == Some(Account::Shared) {
        // The server counts each request then. What Claude says would come
        // on top.
        return;
    }
    let Some(mut cost) = terminal_cost(terminal, line, chrono::Utc::now().timestamp_millis())
    else {
        return;
    };
    let Amount::Total { usd, .. } = &cost.amount else {
        return;
    };
    let now = (usd.to_bits(), cost.billing);
    {
        let last = LAST.get_or_init(Default::default);
        let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
        if last.get(&cost.run) == Some(&now) {
            return;
        }
        if last.len() >= 512 {
            last.clear();
        }
        last.insert(cost.run.clone(), now);
    }
    cost.seq = spending.stamp();
    let external = line["session_id"].as_str().unwrap_or_default().to_string();
    tokio::spawn(async move {
        if let Some(db) = db {
            cost.agent = agent_of(&db, &cost.session, &cost.engine, Some(&external)).await;
        }
        spending.record(cost);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cost(run: &str, usd: f64) -> Cost {
        Cost {
            run: run.into(),
            session: "s".into(),
            agent: None,
            engine: "claude-code".into(),
            provider: "anthropic".into(),
            billing: Billing::Key,
            at: 1_700_000_000_000,
            seq: 0,
            amount: Amount::Total {
                meter: "claude-code:x".into(),
                usd,
                before: Some(0.0),
            },
        }
    }

    #[test]
    fn who_pays_is_read_from_what_claude_says() {
        assert_eq!(Billing::of_claude("ANTHROPIC_API_KEY", false), Billing::Key);
        assert_eq!(Billing::of_claude("apiKeyHelper", true), Billing::Key);
        assert_eq!(Billing::of_claude("none", false), Billing::OwnSignIn);
        assert_eq!(Billing::of_claude("none", true), Billing::Unknown);
        assert_eq!(Billing::of_claude("", false), Billing::Unknown);
    }

    #[test]
    fn a_status_line_says_what_was_spent_and_who_pays() {
        let line = |v: Value| terminal_cost("t1", &v, 5);
        assert_eq!(line(json!({ "session_id": "a" })), None);
        assert_eq!(
            line(json!({ "session_id": "a", "cost": { "total_cost_usd": 0 } })),
            None
        );
        let used = json!({ "output_tokens": 3 });
        let c = line(json!({
            "session_id": "a", "cost": { "total_cost_usd": 0.5 },
            "context_window": { "current_usage": used },
        }))
        .unwrap();
        assert_eq!((c.run.as_str(), c.billing), ("term:t1:a", Billing::Unknown));
        assert!(matches!(c.amount, Amount::Total { before: Some(b), .. } if b == 0.0));
        // Opened again on an old conversation: that total isn't new.
        let c = line(json!({
            "session_id": "a", "cost": { "total_cost_usd": 0.5 },
            "context_window": { "current_usage": null }, "rate_limits": {},
        }))
        .unwrap();
        assert_eq!(c.billing, Billing::OwnSignIn);
        assert!(matches!(c.amount, Amount::Total { before: Some(b), .. } if b == 0.5));
    }

    #[tokio::test]
    async fn what_was_not_acknowledged_is_sent_again_in_order() {
        let s = Arc::new(Spending::default());
        s.record(cost("a", 0.1));
        s.record(cost("b", 0.2));
        // A later total of the same run replaces the one not sent yet.
        s.record(cost("b", 0.3));
        let first = s.take(Duration::ZERO).await;
        assert_eq!(first.messages.len(), 2);
        let again = s.take(Duration::ZERO).await;
        assert_eq!(again.messages, first.messages);
        let seqs: Vec<i64> = first
            .messages
            .iter()
            .filter_map(|m| match &m.say {
                Say::Cost(c) => Some(c.seq),
                _ => None,
            })
            .collect();
        assert!(seqs[0] < seqs[1]);
        s.deliver(Outcome {
            done: vec![(first.messages[0].id, None)],
            ..Outcome::default()
        });
        let rest = s.take(Duration::ZERO).await;
        assert_eq!(rest.messages, first.messages[1..]);
    }

    /// Nobody answers: only a person known to have no limit goes ahead.
    #[tokio::test]
    async fn without_an_answer_a_limit_is_assumed_unless_known_otherwise() {
        let s = Arc::new(Spending::with_patience(Duration::from_millis(20)));
        assert_eq!(s.allow("r", "s", None).await.unwrap_err(), NOT_CHECKED);
        s.deliver(Outcome {
            limited: Some(true),
            ..Outcome::default()
        });
        assert!(s.allow("r", "s", None).await.is_err());
        s.deliver(Outcome {
            limited: Some(false),
            ..Outcome::default()
        });
        let ok = s.allow("r", "s", None).await.unwrap();
        assert_eq!(ok.budget_usd, None);
        assert!(s.holds_shares());
        drop(ok);
        assert!(!s.holds_shares());
        // What it asked is gone; that it is over is said.
        let left = s.take(Duration::ZERO).await.messages;
        assert!(left.iter().all(|m| matches!(m.say, Say::Release { .. })));
    }

    #[tokio::test]
    async fn without_a_store_everything_goes_ahead() {
        let s = Arc::new(Spending::default());
        let asking = tokio::spawn({
            let s = s.clone();
            async move { s.allow("r", "s", None).await.map(|a| a.budget_usd) }
        });
        s.take(Duration::from_secs(5)).await;
        s.nothing_kept();
        assert_eq!(asking.await.unwrap(), Ok(None));
    }
}
