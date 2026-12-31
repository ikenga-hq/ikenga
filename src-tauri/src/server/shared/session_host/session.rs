//! One session's task. It is the only thing that changes the session: every
//! device action arrives as a [`Command`], every engine message as a
//! [`DriverEvent`], and they are handled one after the other. That is what
//! makes "one turn at a time", "first answer wins" and "logged before sent"
//! hold without locks.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::claude_start;
use super::driver::{
    Driver, DriverCaps, DriverEvent, EventSink, LiveEngine, SlashCommand, StartSpec,
    TerminalStart, TurnEnd,
};
use super::files::{self, Attachment, Making, PromptContent, SessionFiles, Staged};
use super::handover::{self, Handover};
use super::log::{is_answer, now_ms, Engines, EventLog, Kept, Scan};
use super::store::{self, SessionRow};
use super::terminal::{Procs, TerminalInfo, TerminalSpec, Terminals};
use super::{
    asks, Actor, HostError, LiveState, PromptOutcome, QueuedPrompt, SessionHandle, Shared, Status,
};
use crate::access::KeepAlive;
use crate::server::shared::acp_mode::{AcpSessionMode, MODE_AUTO, MODE_DEFAULT, MODE_PLAN};
use crate::server::shared::ai_account::{self, Account, SharedRun};
use crate::server::shared::chi_exec::{self, now_iso};
use crate::server::shared::chi_runner;
use crate::server::shared::service_access::{GithubPass, ServiceRun};
use crate::server::shared::spending::{
    self, Agent, Allowance, Amount, Billing, Cost, Spending, LIMIT_CODE, NOT_COUNTED,
};

mod reach;
use reach::Reach;

type Reply<T> = oneshot::Sender<Result<T, HostError>>;

pub(super) enum Command {
    Prompt {
        client_id: String,
        content: PromptContent,
        from: Actor,
        reply: Reply<PromptOutcome>,
    },
    /// An upload is whole.
    Attach {
        staged: Staged,
        reply: Reply<Attachment>,
    },
    /// Take back an attachment.
    Detach {
        id: String,
        reply: Reply<()>,
    },
    /// Remove attachments nobody sent.
    Tidy {
        now: i64,
        reply: Reply<()>,
    },
    Unqueue {
        client_id: String,
        reply: Reply<()>,
    },
    ReleaseQueue {
        reply: Reply<()>,
    },
    Cancel {
        reply: Reply<bool>,
    },
    AnswerAsk {
        request_id: String,
        allow: bool,
        by: Actor,
        reply: Reply<()>,
    },
    AnswerQuestion {
        request_id: String,
        answers: Map<String, Value>,
        by: Actor,
        reply: Reply<()>,
    },
    SetModel {
        model: String,
        reply: Reply<()>,
    },
    SetEffort {
        effort: Option<String>,
        reply: Reply<()>,
    },
    SwitchEngine {
        engine: String,
        model: Option<String>,
        by: Actor,
        reply: Reply<()>,
    },
    SetMode {
        mode: AcpSessionMode,
        reply: Reply<()>,
    },
    Rename {
        title: String,
        reply: Reply<()>,
    },
    Archive {
        archived: bool,
        reply: Reply<()>,
    },
    Delete {
        reply: Reply<()>,
    },
    /// Another session needs this one's place.
    Park,
    /// Get the engine ready for a message that is likely to come.
    Prepare,
    /// A device has it open, so it belongs in the lists.
    List,
    OpenTerminal {
        by: Actor,
        rows: u16,
        cols: u16,
        reply: Reply<TerminalInfo>,
    },
    /// The process in terminal `pty_id` has ended.
    TerminalExited {
        pty_id: String,
        code: Option<i32>,
    },
    TakeBack {
        end: bool,
        by: Actor,
        reply: Reply<()>,
    },
    /// A terminal is about to resume this conversation by hand: `Err` if it
    /// must not, else this side has let go of it.
    LetGo {
        reply: Reply<()>,
    },
    Shutdown {
        reply: Reply<()>,
    },
}

struct Turn {
    id: String,
    started: Instant,
    started_at: i64,
    /// When it was told to stop.
    cancelled: Option<Instant>,
    /// The reply so far, for the run's output file.
    text: String,
    agent: Option<Agent>,
    /// What it may spend; given back when the turn is dropped.
    allowance: Option<Allowance>,
    _keep: KeepAlive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    Done,
    Cancelled,
    Failed,
    /// The engine or the server went away.
    Interrupted,
    /// Nobody answered in time.
    Expired,
    /// Nothing ended: a spending limit is in the way of the next one.
    Limit,
}

impl End {
    fn as_str(self) -> &'static str {
        match self {
            End::Done => "end_turn",
            End::Cancelled => "cancelled",
            End::Failed => "error",
            End::Interrupted => "interrupted",
            End::Expired => "expired",
            End::Limit => LIMIT_CODE,
        }
    }
}

struct Open {
    notification_id: Option<i64>,
    opened: Instant,
    /// A question's `questions`; unused for an approval.
    questions: Value,
}

/// A conversation that has no row yet: its first message is being written.
pub(super) struct Unlisted {
    output: String,
    /// When it goes away if nothing comes.
    until: Instant,
}

impl Unlisted {
    pub fn new(output: String, limits: &super::Limits) -> Self {
        Self {
            output,
            until: Instant::now() + limits.park_after,
        }
    }
}

type Started = Result<Box<dyn LiveEngine>, String>;

/// Resolves once the engine that was started ahead is there, or isn't.
async fn started(ahead: &mut Option<JoinHandle<Started>>) -> Started {
    match ahead {
        Some(task) => task.await.unwrap_or_else(|e| Err(e.to_string())),
        None => std::future::pending().await,
    }
}

/// The terminal that has the conversation. While this is set, the host runs
/// no engine of its own (docs/chat/spec.md §8).
struct Handed {
    info: TerminalInfo,
    pid: Option<u32>,
    /// Set once the process in the terminal has ended, to its exit code. The
    /// engine can still be on its way out: the installed command may be a
    /// script around the real one.
    exit: Option<Option<i32>>,
    /// When to look again whether it has gone.
    look: Option<Instant>,
    /// Who ended it from here.
    ended_by: Option<Actor>,
    /// Its leave to use a shared key, which ends with it.
    _run: Option<SharedRun>,
    /// And to go to GitHub.
    _github: Option<ServiceRun>,
    /// It closed because this process is stopping.
    lost: bool,
}

/// A tool call under way that may leave a file behind.
struct Working {
    what: Making,
    started: SystemTime,
}

/// Streamed text waiting to become one event.
struct Pending {
    /// The first piece, whose text grows.
    update: Value,
    since: Instant,
}

const MAX_CLIENT_ID: usize = 128;
const MAX_ANSWER_BYTES: usize = 16 * 1024;
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// A streamed piece is written out once it reaches this size.
const FLUSH_BYTES: usize = 2 * 1024;

/// How often to look for an engine that nothing will report the end of.
const LOOK_AGAIN: Duration = Duration::from_secs(2);
/// How long an engine gets to leave its terminal when told to.
const TERMINAL_GRACE: Duration = Duration::from_secs(3);
/// A terminal that failed this soon never really opened.
const FAILED_AT_ONCE_MS: i64 = 5_000;

const WITH_A_KEY: &str = "Claude is paid for with a key here, so the spending limit \
applies after all. Send the message again to go on.";

/// The modes that mean the same with every engine, as Ikenga itself decides
/// what they let through (`codex::policy`, `opencode::policy`). Only these go
/// along to another one: a switch must never ask less than before.
const GO_ALONG: [&str; 3] = [MODE_DEFAULT, MODE_AUTO, MODE_PLAN];

const RESTARTED: &str = "The server stopped during this turn.";

struct Session {
    shared: Arc<Shared>,
    driver: Arc<dyn Driver>,
    row: SessionRow,
    saved: SessionRow,
    log: Arc<EventLog>,
    files: SessionFiles,
    head: watch::Sender<u64>,
    status: watch::Sender<Arc<Status>>,
    devices: Arc<AtomicUsize>,
    me: mpsc::WeakUnboundedSender<Command>,

    engine: Option<Box<dyn LiveEngine>>,
    /// One that is starting before anybody has asked it anything. Never
    /// beside `engine`.
    ahead: Option<JoinHandle<Started>>,
    unlisted: Option<Unlisted>,
    /// Its time as an unlisted one is over, and it was removed.
    gone: bool,
    generation: u64,
    events_tx: mpsc::Sender<(u64, DriverEvent)>,
    events: mpsc::Receiver<(u64, DriverEvent)>,
    /// The running process has named its session.
    named: bool,

    terminal: Option<Handed>,

    turn: Option<Turn>,
    queue: VecDeque<QueuedPrompt>,
    /// Set after a turn that didn't finish: what waits was written expecting
    /// it to, so a person decides whether it still runs. Never set while the
    /// queue is empty.
    held: Option<End>,
    /// Every accepted `client_id`.
    accepted: HashSet<String>,
    asks: HashMap<String, Open>,
    questions: HashMap<String, Open>,
    pending: Option<Pending>,
    /// By tool call id, for this turn.
    working: HashMap<String, Working>,
    /// The state each file was last shown in this turn, so the next command
    /// to mention it doesn't show it again.
    shown: HashMap<PathBuf, SystemTime>,
    /// Attachments in a message that was sent on to the engine.
    carried: HashSet<String>,
    idle_since: Option<Instant>,
    /// What the conversation has cost, whoever answered.
    total_cost: Option<f64>,
    /// The engine's own running total.
    engine_cost: Option<f64>,

    // What is spent (`shared::spending`).
    billing: Option<Billing>,
    /// The engines that had it before it came here, so that it had cost
    /// something and nobody knows how much.
    began_elsewhere: HashSet<String>,
    /// What the running process was told it may spend, and where its engine's
    /// total stood when it started.
    budget: Option<f64>,
    cost_at_start: Option<f64>,
    /// Moves when what is held at a limit might be able to go on.
    spending_moved: Option<watch::Receiver<u64>>,
    /// While it is held at a limit: when to try again anyway.
    try_again: Option<Instant>,
    /// The last thing said about the limit, so it isn't said twice.
    limit_said: Option<String>,
    /// The running process's leave to use a shared key.
    run: Option<SharedRun>,
    /// And to go to GitHub.
    github: Option<ServiceRun>,

    /// The engines that were said to spend without being counted.
    not_counted_said: HashSet<String>,
    /// A turn has finished in this conversation, so the engine has it.
    established: bool,
    /// Who else has had it. `current` and `established` are only for the
    /// scan: `row` and the field above are what counts here.
    engines: Engines,
    /// What to go back to if the engine refuses a change.
    before_model: Option<Option<String>>,
    before_effort: Option<Option<String>>,
    before_mode: Option<String>,
    log_error: Option<String>,
    reach: Reach,
    /// As its engine last listed them.
    commands: Arc<Vec<SlashCommand>>,
}

/// The account of an engine that goes on with what another began: the person's
/// own sign-in. `None` where there is nothing to choose.
fn new_here(shared: &Shared, engine: &str, model: Option<&str>) -> Option<Account> {
    let accounts = shared.spending.as_ref().is_some_and(|s| s.has_accounts());
    let choice = accounts && ai_account::provider_of(engine, model).is_some();
    choice.then_some(Account::Own)
}

/// The engines that go on with a shared key when they are asked again.
fn shares(engines: &Engines, now: &str) -> Vec<String> {
    let kept = engines.kept.iter().filter(|(engine, _)| *engine != now);
    let shared = kept.filter(|(_, k)| k.account == Some(Account::Shared));
    shared.map(|(engine, _)| engine.clone()).collect()
}

/// Load a session and start its task, first closing whatever a previous
/// process left open.
pub(super) async fn open(
    shared: Arc<Shared>,
    mut row: SessionRow,
    unlisted: Option<Unlisted>,
) -> Result<Arc<SessionHandle>, String> {
    let stored = row.clone();
    shared.env.ensure_cache_dir()?;
    let (dir, id) = (shared.env.cache_dir.clone(), row.id.clone());
    let (log, scan, created) = tokio::task::spawn_blocking(move || EventLog::open(&dir, &id))
        .await
        .map_err(|e| format!("open session log: {e}"))??;
    let log = Arc::new(log);
    if let Some((engine, model)) = &scan.engines.current {
        // The server went away after a switch was logged and before the row
        // said so. The log is the conversation.
        if *engine != row.engine_id {
            let known = scan.engines.kept.get(engine);
            row.external_id = known.and_then(|k| k.external_id.clone());
            row.engine_id = engine.clone();
            row.model = model.clone();
            row.effort = known.and_then(|k| k.effort.clone());
            row.account = match known {
                Some(k) => k.account,
                None => new_here(&shared, engine, model.as_deref()),
            };
        }
    }
    row.shares = shares(&scan.engines, &row.engine_id);
    let driver = shared.driver(&row.engine_id).map_err(|e| e.message)?;
    // The row can be written by `db_exec`: that must not be a way to skip
    // everything, so nobody's choice of that outlives this process.
    let stopped_skipping = super::skips_everything(&row.mode);
    if stopped_skipping || super::parse_mode(&row.mode, driver.capabilities().modes).is_err() {
        row.mode = MODE_DEFAULT.to_string();
    }
    // Nor a way onto the engine's command line.
    let efforts = driver.capabilities().efforts;
    row.effort = row.effort.filter(|e| efforts.contains(&e.as_str()));
    let (tx, commands) = mpsc::unbounded_channel();
    let (events_tx, events) = mpsc::channel(256);
    let (head, head_rx) = watch::channel(log.last_seq());
    let devices = Arc::new(AtomicUsize::new(0));
    let status = Arc::new(Status {
        session: row.clone(),
        queue: Vec::new(),
        held: None,
        turn_started_at: None,
        terminal: None,
        capabilities: capabilities(&shared, &*driver),
        reach: Default::default(),
        commands: Default::default(),
    });
    let (status, status_rx) = watch::channel(status);
    let files = SessionFiles::new(&shared.env.cache_dir, &row.id);
    let handle = Arc::new(SessionHandle {
        id: row.id.clone(),
        cwd: row.cwd.clone(),
        log: log.clone(),
        head: head_rx,
        status: status_rx,
        files: files.clone(),
        tx: tx.clone(),
        devices: devices.clone(),
    });
    let mut session = Session {
        driver,
        saved: stored,
        row,
        log,
        files,
        head,
        status,
        devices,
        me: tx.downgrade(),
        engine: None,
        ahead: None,
        unlisted,
        gone: false,
        generation: 0,
        events_tx,
        events,
        named: false,
        terminal: None,
        turn: None,
        queue: VecDeque::new(),
        held: None,
        accepted: HashSet::new(),
        asks: HashMap::new(),
        questions: HashMap::new(),
        pending: None,
        working: HashMap::new(),
        shown: HashMap::new(),
        carried: HashSet::new(),
        idle_since: None,
        total_cost: None,
        engine_cost: None,
        billing: None,
        began_elsewhere: HashSet::new(),
        budget: None,
        cost_at_start: None,
        spending_moved: shared.spending.as_ref().map(|s| s.changes()),
        try_again: None,
        limit_said: None,
        run: None,
        github: None,
        not_counted_said: HashSet::new(),
        established: false,
        engines: Engines::default(),
        before_model: None,
        before_effort: None,
        before_mode: None,
        log_error: None,
        reach: Reach::default(),
        commands: Default::default(),
        shared,
    };
    session.recover(scan, created).await;
    if stopped_skipping {
        session.mode_is(MODE_DEFAULT);
        session.emit(notice(
            "asks_again",
            "Ikenga was restarted, so this conversation asks first again.",
        ));
        session.changed().await;
    }
    tokio::spawn(session.run(commands));
    Ok(handle)
}

/// What `driver` can do here.
fn capabilities(shared: &Shared, driver: &dyn Driver) -> DriverCaps {
    let mut capabilities = driver.capabilities();
    capabilities.open_in_terminal &= shared.terminals.is_some();
    capabilities
}

impl Session {
    // ── recovery ────────────────────────────────────────────────────────

    async fn recover(&mut self, scan: Scan, created: bool) {
        let pid = store::engine_pid(&self.shared.env.db, &self.row.id).await;
        let was_in_terminal = scan.terminal.is_some() || self.row.state == LiveState::InTerminal;
        if was_in_terminal {
            // The terminal closed with the server, but its engine may not
            // have. It is a person's, so it isn't ended for them.
            self.find_terminal(scan.terminal.as_ref(), pid.ok().flatten())
                .await;
        } else if let Ok(Some(pid)) = pid {
            // A server that crashed can leave its engine finishing the turn.
            // One conversation, one engine: end it before anything resumes.
            self.driver.end_leftover(pid).await;
            self.record_pid(None).await;
        }
        let history_missing = created
            && self.row.log_epoch.is_some()
            && self.row.log_epoch.as_deref() != Some(self.log.epoch());
        self.row.log_epoch = Some(self.log.epoch().to_string());
        self.total_cost = scan.total_cost_usd;
        self.engine_cost = scan.engine_cost_usd;
        self.not_counted_said = scan.not_counted;
        self.engines = scan.engines;
        self.reach.chrome = scan.chrome;
        self.established = if self.engines.kept.is_empty() {
            self.log.last_seq() > 0 && scan.open_turn.is_none()
        } else {
            self.engines.established
        };
        self.starts_afresh();
        if self.row.external_id.is_none() {
            self.counts_afresh();
        }
        let now = (&self.row.engine_id, &self.row.external_id, self.engine_cost);
        let left = self.engines.kept.iter();
        let left = left.map(|(engine, k)| (engine, &k.external_id, k.cost_usd));
        self.began_elsewhere = left
            .chain([now])
            .filter(|(_, id, cost)| id.is_some() && cost.is_none())
            .map(|(engine, _, _)| engine.clone())
            .collect();
        if history_missing {
            self.emit(notice(
                "history_missing",
                &format!(
                    "The earlier part of this conversation is no longer stored here. {} still has it.",
                    self.driver.name()
                ),
            ));
        }
        for id in &scan.open_asks {
            // The row itself is closed, and its expiry audited, by the
            // boot sweep (`routing::sweep_orphaned_asks`).
            self.emit(json!({
                "type": "ask_resolved", "request_id": id, "outcome": End::Interrupted.as_str(),
            }));
        }
        for id in &scan.open_questions {
            self.emit(json!({
                "type": "question_resolved", "request_id": id,
                "outcome": End::Interrupted.as_str(),
            }));
            asks::resolve(&self.shared.env.db, &asks::question_key(&self.row.id, id)).await;
        }
        self.queue = scan
            .queued
            .into_iter()
            .filter_map(|q| serde_json::from_value(q).ok())
            .map(|mut p: QueuedPrompt| {
                // The data dir may have moved since this was logged.
                for a in &mut p.attachments {
                    if let Ok(found) = self.files.resolve(std::slice::from_ref(&a.id)) {
                        *a = found.into_iter().next().unwrap_or_else(|| a.clone());
                    }
                }
                p
            })
            .collect();
        self.hold_queue(match scan.last_end.as_deref() {
            _ if scan.at_limit && scan.open_turn.is_none() => End::Limit,
            Some("cancelled") if scan.open_turn.is_none() => End::Cancelled,
            Some("error") if scan.open_turn.is_none() => End::Failed,
            Some("expired") if scan.open_turn.is_none() => End::Expired,
            _ => End::Interrupted,
        });
        let cut_short = scan.open_turn.is_some();
        if let Some(turn) = &scan.open_turn {
            self.emit(json!({
                "type": "turn_ended", "turn_id": turn,
                "reason": End::Interrupted.as_str(), "error": RESTARTED,
            }));
        }
        self.accepted = scan.client_ids;
        self.carried = scan.attachments;
        let state = self.row.state;
        if self.terminal.is_some() {
            self.row.state = LiveState::InTerminal;
        } else if was_in_terminal {
            self.row.state = LiveState::Parked;
            if scan.terminal.is_some() {
                self.emit(json!({
                    "type": "terminal_closed", "reason": "lost", "message": self.lost(),
                }));
            }
        } else if cut_short {
            self.row.state = LiveState::Interrupted;
            self.row.error = Some(RESTARTED.to_string());
        } else if state.is_busy() || (state == LiveState::Idle && self.log.last_seq() > 0) {
            self.row.state = LiveState::Parked;
        }
        self.changed().await;
        if cut_short {
            self.notify("failed").await;
        }
    }

    // ── the loop ────────────────────────────────────────────────────────

    async fn run(mut self, mut commands: mpsc::UnboundedReceiver<Command>) {
        loop {
            let deadline = self.deadline();
            let timer = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                command = commands.recv() => match command {
                    Some(Command::Shutdown { reply }) => {
                        self.shutdown().await;
                        let _ = reply.send(Ok(()));
                        return;
                    }
                    Some(Command::Delete { reply }) => {
                        if self.turn.is_some() {
                            let _ = reply.send(Err(HostError::new(
                                "busy",
                                "Stop the current turn before deleting this conversation.",
                            )));
                            continue;
                        }
                        if let Err(e) = self.not_in_terminal() {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                        // Even when it fails halfway: what is left has to be
                        // opened afresh.
                        let r = self.delete().await;
                        drop(commands);
                        let _ = reply.send(r);
                        return;
                    }
                    Some(command) => self.command(command).await,
                    // The host is gone.
                    None => {
                        self.stop_engine(true).await;
                        return;
                    }
                },
                Some((generation, event)) = self.events.recv() => {
                    if generation == self.generation {
                        self.engine_event(event).await;
                    }
                }
                engine = started(&mut self.ahead), if self.ahead.is_some() => {
                    self.ahead = None;
                    self.is_ready(engine).await;
                }
                _ = moved(&mut self.spending_moved), if self.held == Some(End::Limit) => {
                    self.try_again = Some(Instant::now());
                }
                _ = timer => self.on_timer().await,
            }
            if self.gone {
                return;
            }
            self.look_at_limit();
            if let Some(e) = self.log_error.take() {
                self.log_failed(e).await;
            }
            self.start_queued().await;
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let limits = &self.shared.limits;
        let oldest = |m: &HashMap<String, Open>| m.values().map(|o| o.opened).min();
        [
            self.pending.as_ref().map(|p| p.since + limits.coalesce),
            self.turn
                .as_ref()
                .and_then(|t| t.cancelled)
                .map(|t| t + limits.cancel_grace),
            oldest(&self.asks).map(|t| t + limits.ask_expires),
            oldest(&self.questions).map(|t| t + limits.ask_expires),
            self.idle_since
                .filter(|_| self.engine.is_some())
                .map(|t| t + limits.park_after),
            self.terminal.as_ref().and_then(|t| t.look),
            self.try_again,
            self.unlisted.as_ref().map(|u| u.until),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    async fn on_timer(&mut self) {
        let now = Instant::now();
        let limits = self.shared.limits.clone();
        let due = |since: Option<Instant>, after: Duration| since.is_some_and(|t| t + after <= now);
        if due(self.pending.as_ref().map(|p| p.since), limits.coalesce) {
            self.flush();
        }
        if due(
            self.turn.as_ref().and_then(|t| t.cancelled),
            limits.cancel_grace,
        ) {
            // It didn't stop when asked, so it is stopped.
            self.stop_engine(true).await;
            self.end_turn(End::Cancelled, None, None, None).await;
        }
        let unanswered = self
            .asks
            .values()
            .chain(self.questions.values())
            .any(|o| due(Some(o.opened), limits.ask_expires));
        if unanswered {
            for (id, _) in self.asks.iter() {
                if let Some(engine) = &self.engine {
                    let _ = engine.answer_ask(id, false, "Nobody answered in time.");
                }
            }
            self.stop_engine(true).await;
            let hours = limits.ask_expires.as_secs() / 3600;
            self.end_turn(
                End::Expired,
                Some(format!(
                    "Nobody answered within {hours} hours, so the request was refused and the conversation was paused."
                )),
                None,
                None,
            )
            .await;
        }
        if self.turn.is_none() && due(self.idle_since, limits.park_after) {
            self.park().await;
        }
        if due(self.unlisted.as_ref().map(|u| u.until), Duration::ZERO) {
            self.forget().await;
            return;
        }
        let look = self.terminal.as_ref().and_then(|t| t.look);
        if due(look, Duration::ZERO) {
            self.terminal_over().await;
        }
    }

    // ── the log and the row ─────────────────────────────────────────────

    /// Log an event, then let devices see it. Never the other way round.
    fn emit(&mut self, event: Value) {
        self.flush();
        self.append(&event);
    }

    fn append(&mut self, event: &Value) {
        match self.log.append(event) {
            Ok(seq) => {
                self.head.send_replace(seq);
            }
            Err(e) => self.log_error = Some(e),
        }
    }

    fn flush(&mut self) {
        if let Some(p) = self.pending.take() {
            self.append(&p.update);
        }
    }

    /// Streamed text arrives a word at a time; join the pieces of one
    /// message that come close together.
    fn stream(&mut self, update: Value) {
        let same = |a: &Value, b: &Value| {
            ["sessionUpdate", "messageId", "_meta"]
                .iter()
                .all(|k| a.get(*k) == b.get(*k))
        };
        if self
            .pending
            .as_ref()
            .is_some_and(|p| !same(&p.update, &update))
        {
            self.flush();
        }
        let full = match &mut self.pending {
            Some(p) => {
                let mut text = p.update["content"]["text"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                text.push_str(update["content"]["text"].as_str().unwrap_or_default());
                let full = text.len() >= FLUSH_BYTES;
                p.update["content"]["text"] = Value::String(text);
                full
            }
            None => {
                self.pending = Some(Pending {
                    update,
                    since: Instant::now(),
                });
                false
            }
        };
        if full {
            self.flush();
        }
    }

    /// Tell devices, then store the row if it changed.
    async fn changed(&mut self) {
        let status = Status {
            session: self.row.clone(),
            queue: self.queue.iter().cloned().collect(),
            held: self.held.map(End::as_str),
            turn_started_at: self.turn.as_ref().map(|t| t.started_at),
            terminal: self.terminal.as_ref().map(|t| t.info.clone()),
            capabilities: capabilities(&self.shared, &*self.driver),
            reach: self.reach.status(self.engine.is_some()),
            commands: self.commands.clone(),
        };
        self.status.send_if_modified(|s| {
            let changed = **s != status;
            if changed {
                *s = Arc::new(status);
            }
            changed
        });
        if self.row != self.saved {
            match store::update(&self.shared.env.db, &self.row).await {
                Ok(()) => self.saved = self.row.clone(),
                // The log is the conversation; the row catches up next time.
                Err(e) => tracing::warn!("session {}: {e}", self.row.id),
            }
        }
    }

    /// The person can't be shown a turn that can't be recorded, so it ends.
    async fn log_failed(&mut self, error: String) {
        tracing::error!("session {}: {error}", self.row.id);
        self.stop_engine(true).await;
        self.pending = None;
        self.turn = None;
        self.queue.clear();
        self.held = None;
        self.idle_since = None;
        for key in self.request_keys() {
            asks::resolve(&self.shared.env.db, &key).await;
        }
        for request in self.asks.keys() {
            self.unmirror(request, "cancelled");
        }
        self.asks.clear();
        self.questions.clear();
        self.row.state = LiveState::Failed;
        self.row.error = Some(format!("This conversation can't be saved ({error})."));
        self.changed().await;
        self.log_error = None;
    }

    /// An approval is over: it must not stay open on another device.
    fn unmirror(&self, request: &str, outcome: &'static str) {
        if let Some(mirror) = &self.shared.mirror {
            mirror.closed(&asks::ask_key(&self.row.id, request), outcome);
        }
    }

    fn request_keys(&self) -> Vec<String> {
        let id = &self.row.id;
        self.asks
            .keys()
            .map(|r| asks::ask_key(id, r))
            .chain(self.questions.keys().map(|r| asks::question_key(id, r)))
            .collect()
    }

    /// Only when nobody was there to see it.
    async fn notify(&self, status: &str) {
        if self.devices.load(Ordering::SeqCst) == 0 {
            chi_exec::notify_run_terminal(
                &self.shared.env.db,
                &self.row.id,
                status,
                self.row.error.as_deref(),
                None,
            )
            .await;
        }
    }

    // ── the engine process ──────────────────────────────────────────────

    async fn start_engine(&mut self) -> Result<(), String> {
        let engine = match self.ahead.take() {
            // It was asked for the same way. If it didn't come up, the next
            // one says why, or does.
            Some(task) => match started(&mut Some(task)).await {
                Ok(engine) => engine,
                Err(_) => self.start_now().await?,
            },
            None => self.start_now().await?,
        };
        self.record_pid(engine.pid()).await;
        self.engine = Some(engine);
        self.connect();
        Ok(())
    }

    async fn start_now(&mut self) -> Started {
        let (spec, sink) = self.start_spec();
        self.driver.start(&self.shared.env, spec, sink).await
    }

    fn start_spec(&mut self) -> (StartSpec, EventSink) {
        let budget = self.turn.as_ref().and_then(|t| t.allowance.as_ref());
        self.budget = budget.and_then(|a| a.budget_usd);
        self.cost_at_start = self.engine_cost;
        self.generation += 1;
        self.named = false;
        let spec = StartSpec {
            cwd: self.row.cwd.clone(),
            model: self.row.model.clone(),
            effort: self.effort(),
            mode: self.mode(),
            resume: self.row.external_id.clone(),
            attachments_dir: self.files.readable_dir(),
            max_budget_usd: self.budget,
            gateway: self.run.as_ref().map(SharedRun::gateway),
            github: self.github.as_ref().and_then(ServiceRun::pass),
            chrome: self.with_chrome(),
        };
        let sink = EventSink {
            generation: self.generation,
            tx: self.events_tx.clone(),
        };
        (spec, sink)
    }

    /// Start the engine before anybody has written, so that the answer
    /// doesn't have to wait for it. Only what no message would be refused,
    /// and only where there is room: it is nobody's turn yet. The rest starts
    /// with the message, which is where a person is told what is wrong.
    async fn prepare(&mut self) {
        if self.engine.is_some() || self.ahead.is_some() {
            if self.engine.is_some() && self.turn.is_none() {
                // Somebody is writing: not the moment to stop it.
                self.is_idle();
            }
            return;
        }
        let waits = self.turn.is_some() || !self.queue.is_empty();
        if waits || !self.driver.starts_ahead() || self.is_shared() || self.may_start().is_err() {
            return;
        }
        if let Some(spending) = self.shared.spending.clone() {
            // One within a limit is told how much when it starts, and that is
            // only known with the message.
            if spending.limited() != Some(false) {
                self.ask_who_pays(&spending).await;
                if self.billing != Some(Billing::OwnSignIn) {
                    return;
                }
            }
        }
        if self.alone().await.is_err() {
            return;
        }
        let agent = self.agent().await;
        if self.not_stopped(agent.as_ref()).await.is_err() {
            return;
        }
        let (max, me) = (self.shared.limits.processes, self.me.clone());
        if !self.shared.slots.take_free(&self.row.id, max, me) {
            return;
        }
        self.renew_github(agent.as_ref()).await;
        let (spec, sink) = self.start_spec();
        let (driver, shared) = (self.driver.clone(), self.shared.clone());
        // Looking for the engine can take seconds. A message that comes
        // meanwhile must not wait to be shown.
        self.ahead = Some(tokio::spawn(async move {
            driver.start(&shared.env, spec, sink).await
        }));
    }

    /// Wait for one that is starting ahead.
    async fn settle(&mut self) {
        if self.ahead.is_some() {
            let engine = started(&mut self.ahead).await;
            self.ahead = None;
            self.is_ready(engine).await;
        }
    }

    async fn is_ready(&mut self, engine: Started) {
        match engine {
            Ok(engine) => {
                self.record_pid(engine.pid()).await;
                self.engine = Some(engine);
                self.connect();
                self.is_idle();
                if self.row.state == LiveState::Parked {
                    self.row.state = LiveState::Idle;
                }
                self.changed().await;
            }
            Err(e) => {
                tracing::debug!("session {}: not started ahead: {e}", self.row.id);
                self.github = None;
                self.shared.slots.release(&self.row.id);
            }
        }
    }

    fn is_idle(&mut self) {
        if self.reach.remote.is_some() {
            // Somebody can write from elsewhere at any time, so it stays.
            self.idle_since = None;
            return;
        }
        self.idle_since = Some(Instant::now());
        self.shared.slots.idle(&self.row.id);
    }

    /// It is a conversation now: give it its row.
    async fn list(&mut self) -> Result<(), String> {
        let Some(new) = &self.unlisted else {
            return Ok(());
        };
        store::insert(&self.shared.env.db, &self.row, &new.output).await?;
        self.unlisted = None;
        self.saved = self.row.clone();
        self.record_pid(self.engine.as_ref().and_then(|e| e.pid()))
            .await;
        Ok(())
    }

    /// Nobody wrote its first message.
    async fn forget(&mut self) {
        if let Err(e) = self.delete().await {
            tracing::warn!("session {}: {}", self.row.id, e.message);
        }
        self.gone = true;
    }

    async fn record_pid(&self, pid: Option<u32>) {
        if let Err(e) = store::set_engine_pid(&self.shared.env.db, &self.row.id, pid).await {
            tracing::warn!("session {}: {e}", self.row.id);
        }
    }

    /// End the process and give up its place. Its remaining output is
    /// dropped: whatever it was doing is over.
    async fn stop_engine(&mut self, now: bool) {
        if let Some(task) = self.ahead.take() {
            task.abort();
            // Too late to take back: it is there, and has to go.
            if let Ok(Ok(engine)) = task.await {
                self.engine = Some(engine);
            }
        }
        if let Some(engine) = self.engine.take() {
            self.generation += 1;
            let stopping = engine.stop(now);
            tokio::pin!(stopping);
            loop {
                tokio::select! {
                    _ = &mut stopping => break,
                    // Keep its output moving, or it could never finish.
                    Some(_) = self.events.recv() => {}
                }
            }
            self.record_pid(None).await;
        }
        self.run = None;
        self.github = None;
        self.idle_since = None;
        self.shared.slots.release(&self.row.id);
    }

    async fn park(&mut self) {
        self.reach.remote = None;
        self.stop_engine(false).await;
        if self.row.state == LiveState::Idle {
            self.row.state = LiveState::Parked;
        }
        self.changed().await;
    }

    async fn shutdown(&mut self) {
        if self.unlisted.is_some() {
            self.forget().await;
            return;
        }
        let cut_short = self.turn.is_some();
        if let Some(t) = &mut self.terminal {
            t.lost = true;
            // Terminals end with this process. Seeing it through here is
            // what lets the next one start from a conversation that is free.
            self.end_terminal().await;
            self.terminal_over().await;
        }
        self.stop_engine(cut_short).await;
        if cut_short {
            self.end_turn(End::Interrupted, Some(RESTARTED.into()), None, None)
                .await;
        } else {
            self.flush();
            if self.row.state == LiveState::Idle && self.log.last_seq() > 0 {
                self.row.state = LiveState::Parked;
            }
            self.changed().await;
        }
    }

    /// Everything Ikenga keeps of this conversation. The row goes last: as
    /// long as anything else is left, there is something to delete again.
    async fn delete(&mut self) -> Result<(), HostError> {
        self.stop_engine(false).await;
        let (files, dir) = (self.files.clone(), self.shared.env.cache_dir.clone());
        let mine = format!("{}.", self.row.id);
        // Claude may have it from before a switch, or from after one.
        let claude = if self.row.engine_id == "claude-code" {
            self.row.external_id.clone()
        } else {
            let kept = self.engines.kept.get("claude-code");
            kept.and_then(|k| k.external_id.clone())
        };
        // The log, one set aside as unreadable, and the output file.
        let erased = tokio::task::spawn_blocking(move || {
            if let Some(id) = claude {
                store::note_hidden(&dir, &id, now_ms())?;
            }
            files.remove_all()?;
            for entry in std::fs::read_dir(dir)? {
                let entry = entry?;
                if entry.file_name().to_string_lossy().starts_with(&mine) {
                    std::fs::remove_file(entry.path())?;
                }
            }
            Ok::<_, std::io::Error>(())
        });
        erased
            .await
            .map_err(HostError::internal)?
            .map_err(|e| HostError::new("internal", format!("It couldn't be deleted ({e}).")))?;
        let db = &self.shared.env.db;
        asks::forget(db, &self.row.id)
            .await
            .map_err(HostError::internal)?;
        store::delete(db, &self.row.id)
            .await
            .map_err(HostError::internal)
    }

    // ── turns ───────────────────────────────────────────────────────────

    /// Start a turn. `Err` leaves nothing behind: the prompt was not taken
    /// and the same `client_id` can be sent again.
    async fn begin(&mut self, prompt: QueuedPrompt) -> Result<(), HostError> {
        // The only place that starts the host's engine, so it is checked here
        // too, whoever calls.
        self.not_in_terminal()?;
        let ahead = self.ahead.is_some();
        if !ahead {
            // Looked at when that was started.
            self.alone().await?;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let agent = self.agent().await;
        self.not_stopped(agent.as_ref()).await?;
        let allowance = self.allow(&id, agent.clone()).await?;
        let mut renewed = self.renew_pass(agent.as_ref()).await?;
        renewed |= self.renew_github(agent.as_ref()).await;
        // It can't be told a new amount, or given a new pass, while it runs.
        let there = ahead || self.engine.is_some();
        let refill = there
            && (renewed || self.needs_refill(allowance.as_ref()) || self.chrome_has_changed());
        if !there || refill || !self.shared.slots.busy(&self.row.id) {
            // Its place was given away: that process must be gone before
            // another one resumes the same conversation.
            let (run, github) = (self.run.take(), self.github.take());
            self.stop_engine(false).await;
            self.shared.slots.acquire(
                &self.row.id,
                self.shared.limits.processes,
                self.me.clone(),
            )?;
            self.run = run;
            self.github = github;
        }
        self.accepted.insert(prompt.client_id.clone());
        if self.row.title.is_none() {
            self.row.title = title_of(&prompt.text)
                .or_else(|| prompt.attachments.first().map(|a| a.name.clone()));
        }
        let starting = self.engine.is_none();
        let known = self.log.last_seq();
        let telling = self.engines.behind.is_some() && !handover::is_command(&prompt.text);
        self.engines.telling = telling;
        let mut content: Vec<Value> = prompt.attachments.iter().map(|a| a.to_block()).collect();
        if !prompt.text.is_empty() {
            content.push(json!({ "type": "text", "text": prompt.text }));
        }
        self.open_turn(id, "prompt", agent, allowance);
        let mut message = json!({
            "type": "user_message",
            "client_id": prompt.client_id,
            "content": content,
            "from": prompt.from,
        });
        if telling {
            message["told"] = json!(true);
        }
        self.emit(message);
        self.carried
            .extend(prompt.attachments.iter().map(|a| a.id.clone()));
        if starting {
            self.row.state = LiveState::Starting;
            self.changed().await;
            let resuming = self.row.external_id.is_some();
            if let Err(e) = self.start_engine().await {
                self.stop_engine(true).await;
                self.end_turn(End::Failed, Some(e), None, None).await;
                return Ok(());
            }
            if resuming && !refill && !ahead {
                self.emit(notice("resumed", "The conversation was picked up again."));
            }
            self.row.state = LiveState::Running;
        }
        self.changed().await;
        let earlier = if telling {
            self.earlier(known)
        } else {
            Ok(None)
        };
        let text = match earlier {
            Ok(None) => prompt.text,
            Ok(Some(h)) => handover::with(&h.text, &prompt.text),
            Err(e) => {
                // It must not answer as if there had been nothing before.
                self.stop_engine(true).await;
                let error = format!("The earlier conversation couldn't be read ({e}).");
                self.end_turn(End::Failed, Some(error), None, None).await;
                return Ok(());
            }
        };
        // A process that just died also reports it, which ends the turn.
        if let Some(engine) = &self.engine {
            if let Err(e) = engine.prompt(&text, &prompt.attachments).await {
                tracing::debug!("session {}: prompt not written: {e}", self.row.id);
            }
        }
        Ok(())
    }

    fn open_turn(
        &mut self,
        id: String,
        origin: &str,
        agent: Option<Agent>,
        allowance: Option<Allowance>,
    ) {
        self.limit_said = None;
        let turn = Turn {
            id,
            started: Instant::now(),
            started_at: now_ms(),
            cancelled: None,
            text: String::new(),
            agent,
            allowance,
            _keep: KeepAlive::hold(),
        };
        self.emit(json!({
            "type": "turn_started", "turn_id": turn.id, "origin": origin, "mode": self.row.mode,
            "engine": self.row.engine_id,
        }));
        self.turn = Some(turn);
        self.idle_since = None;
        self.row.state = LiveState::Running;
        self.row.error = None;
        self.row.last_seen_at = Some(now_iso());
    }

    /// The engine started working on its own (a background command it was
    /// watching finished). That is a turn like any other.
    async fn ensure_turn(&mut self) {
        if self.turn.is_none() {
            self.shared.slots.busy(&self.row.id);
            let agent = self.agent().await;
            // Nobody started it, so nobody is refused. What its process may
            // spend still holds.
            self.open_turn(uuid::Uuid::new_v4().to_string(), "engine", agent, None);
            self.changed().await;
        }
    }

    async fn end_turn(
        &mut self,
        end: End,
        error: Option<String>,
        total_cost: Option<f64>,
        usage: Option<Value>,
    ) {
        let Some(turn) = self.turn.take() else { return };
        self.close_requests(end).await;
        self.working.clear();
        self.shown.clear();
        if end != End::Done {
            self.hold_queue(end);
        }
        let mut event = json!({
            "type": "turn_ended",
            "turn_id": turn.id,
            "reason": end.as_str(),
            "duration_ms": turn.started.elapsed().as_millis() as u64,
        });
        if let Some(e) = &error {
            event["error"] = json!(e);
        }
        let not_known = self.record_cost(&turn, end, total_cost, usage.as_ref());
        if let Some(total) = total_cost {
            // The engine counts up over the whole conversation, or over its
            // own part of one that had others.
            let before = self.engine_cost.filter(|b| *b <= total).unwrap_or(0.0);
            let cost = total - before;
            let spent = match self.total_cost {
                Some(spent) if self.engine_cost != Some(spent) => spent + cost,
                _ => total,
            };
            event["cost_usd"] = json!(cost);
            event["cost_total_usd"] = json!(spent);
            if spent != total {
                event["cost_engine_usd"] = json!(total);
            }
            self.total_cost = Some(spent);
            self.engine_cost = Some(total);
        }
        if let Some(u) = usage {
            event["usage"] = u;
        }
        self.emit(event);
        if not_known {
            self.say_not_counted();
        }
        if matches!(end, End::Done | End::Cancelled) {
            self.established = true;
        }
        if end == End::Done {
            self.engines.answered();
        }
        self.engines.telling = false;
        self.row.state = match end {
            End::Failed => LiveState::Failed,
            End::Interrupted => LiveState::Interrupted,
            End::Expired | End::Limit => LiveState::Parked,
            End::Done | End::Cancelled if self.engine.is_some() => LiveState::Idle,
            End::Done | End::Cancelled => LiveState::Parked,
        };
        self.row.error = error;
        self.row.last_seen_at = Some(now_iso());
        if self.engine.is_some() {
            self.is_idle();
        }
        let path = self.shared.env.run_output_path(&self.row.id);
        if let Err(e) =
            chi_exec::write_output_file(&path, &turn.text, self.row.error.as_deref()).await
        {
            tracing::warn!("session {}: {e}", self.row.id);
        }
        self.changed().await;
        match end {
            End::Done if self.queue.is_empty() => self.notify("done").await,
            End::Failed | End::Interrupted | End::Expired => self.notify("failed").await,
            End::Done | End::Cancelled | End::Limit => {}
        }
    }

    /// Close every open request because the turn is over.
    async fn close_requests(&mut self, end: End) {
        let keys = self.request_keys();
        let outcome = match end {
            // The engine finished without waiting for the answer.
            End::Done | End::Failed => End::Cancelled.as_str(),
            other => other.as_str(),
        };
        for (id, open) in std::mem::take(&mut self.asks) {
            let gone = if end == End::Expired {
                "timed_out"
            } else {
                "cancelled"
            };
            self.unmirror(&id, gone);
            self.emit(json!({
                "type": "ask_resolved", "request_id": id,
                "notification_id": open.notification_id, "outcome": outcome,
            }));
        }
        for (id, _) in std::mem::take(&mut self.questions) {
            self.emit(json!({
                "type": "question_resolved", "request_id": id, "outcome": outcome,
            }));
        }
        for key in keys {
            asks::resolve(&self.shared.env.db, &key).await;
        }
    }

    fn hold_queue(&mut self, end: End) {
        self.held = (!self.queue.is_empty()).then_some(end);
        self.try_again =
            (self.held == Some(End::Limit)).then(|| Instant::now() + spending::LOOK_AGAIN);
    }

    /// What is held at a limit doesn't wait for a person here, but for more
    /// to spend: another go at it when that may have come.
    fn look_at_limit(&mut self) {
        if self.held != Some(End::Limit) {
            self.try_again = None;
        } else if self.try_again.is_none_or(|t| t <= Instant::now()) {
            if self.turn.is_none() && self.may_start().is_ok() {
                // `start_queued` is next.
                self.held = None;
            } else {
                self.try_again = Some(Instant::now() + spending::LOOK_AGAIN);
            }
        }
    }

    /// Say why it didn't start, unless that was said already.
    fn refused(&mut self, e: &HostError) {
        if e.code == LIMIT_CODE {
            if self.limit_said.as_ref() == Some(&e.message) {
                return;
            }
            self.limit_said = Some(e.message.clone());
        }
        self.emit(notice(e.code, &e.message));
    }

    async fn start_queued(&mut self) {
        while self.turn.is_none() && self.held.is_none() && !self.queue.is_empty() {
            if let Err(e) = self.start_next().await {
                // It keeps its place; a person can try again.
                self.refused(&e);
                self.changed().await;
            }
        }
    }

    /// Start the first waiting prompt. If it can't start, the queue is held.
    async fn start_next(&mut self) -> Result<(), HostError> {
        let Some(next) = self.queue.pop_front() else {
            return Ok(());
        };
        let started = self.begin(next.clone()).await;
        if let Err(e) = &started {
            self.queue.push_front(next);
            self.hold_queue(if e.code == LIMIT_CODE {
                End::Limit
            } else {
                End::Failed
            });
        }
        started
    }

    async fn release_queue(&mut self) -> Result<(), HostError> {
        if self.queue.is_empty() {
            return Err(HostError::new("not_queued", "No messages are waiting."));
        }
        self.may_start()?;
        self.held = None;
        if self.turn.is_none() {
            let started = self.start_next().await;
            self.changed().await;
            return started;
        }
        self.changed().await;
        Ok(())
    }

    /// Whether anything may be started here at all.
    fn may_start(&self) -> Result<(), HostError> {
        if self.row.archived_at.is_some() {
            return Err(super::archived());
        }
        self.not_in_terminal()
    }

    fn not_in_terminal(&self) -> Result<(), HostError> {
        if self.terminal.is_none() {
            return Ok(());
        }
        Err(HostError::new(
            "in_terminal",
            "This conversation is open in a terminal. Take it back first.",
        ))
    }

    // ── what is spent ───────────────────────────────────────────────────

    /// The engine that has the conversation now runs on a shared key. The server
    /// counts each of its requests then, so what it says itself about money is
    /// left out.
    fn is_shared(&self) -> bool {
        self.row.account == Some(Account::Shared)
    }

    /// Before the shared key is used. `true`: there is a new pass, which a
    /// process that runs already doesn't have. `Err`: it can't be used any
    /// more. That is said, and nothing else is used instead.
    async fn renew_pass(&mut self, agent: Option<&Agent>) -> Result<bool, HostError> {
        if !self.is_shared() {
            return Ok(false);
        }
        let refused = |e| HostError::new(ai_account::CODE, e);
        if let Some(run) = self.run.as_mut().filter(|r| r.is_for(agent)) {
            return run.still_good().await.map(|good| !good).map_err(refused);
        }
        self.run = Some(self.new_run(agent.cloned()).await?);
        Ok(true)
    }

    /// The same for GitHub, which is never a reason not to go on. `true`: it
    /// can only go there after it was started again.
    async fn renew_github(&mut self, agent: Option<&Agent>) -> bool {
        if let Some(run) = self.github.as_mut().filter(|r| r.is_for(agent)) {
            return run.renew().await;
        }
        self.github = self.new_github(agent.cloned()).await;
        self.github.as_ref().is_some_and(|r| r.pass().is_some())
    }

    async fn new_github(&self, agent: Option<Agent>) -> Option<ServiceRun> {
        ServiceRun::begin(self.shared.spending.as_ref(), &self.row.id, agent).await
    }

    async fn new_run(&self, agent: Option<Agent>) -> Result<SharedRun, HostError> {
        let refused = |e| HostError::new(ai_account::CODE, e);
        let provider = ai_account::provider_of(&self.row.engine_id, self.row.model.as_deref())
            .ok_or_else(|| refused(ai_account::cant_share(&self.row.engine_id).to_string()))?;
        SharedRun::begin(self.shared.spending.as_ref(), provider, &self.row.id, agent)
            .await
            .map_err(refused)
    }

    async fn agent(&self) -> Option<Agent> {
        self.shared.spending.as_ref()?;
        let (db, id) = (&self.shared.env.db, &self.row.id);
        let now = (&self.row.engine_id, &self.row.external_id);
        // A seat can know it by what another engine had of it.
        let before = self.engines.kept.iter().map(|(e, k)| (e, &k.external_id));
        for (engine, external_id) in std::iter::once(now).chain(before) {
            let agent = spending::agent_of(db, id, engine, external_id.as_deref()).await;
            if agent.is_some() {
                return agent;
            }
        }
        None
    }

    /// Whether the engine had this before it came here.
    fn from_elsewhere(&self) -> bool {
        self.began_elsewhere.contains(&self.row.engine_id)
    }

    async fn not_stopped(&self, agent: Option<&Agent>) -> Result<(), HostError> {
        let Some(spending) = &self.shared.spending else {
            return Ok(());
        };
        let may = spending.not_stopped(agent).await;
        may.map_err(|why| HostError::new(spending::STOPPED_CODE, why))
    }

    /// Leave to spend on one turn. `None`: no limit can apply to it.
    async fn allow(
        &mut self,
        turn: &str,
        agent: Option<Agent>,
    ) -> Result<Option<Allowance>, HostError> {
        let Some(spending) = self.shared.spending.clone() else {
            return Ok(None);
        };
        // The server holds these to a limit itself, whatever the engine can.
        if self.is_shared() {
            let look = spending.allow_as(turn, &self.row.id, agent, true).await;
            return look
                .map(Some)
                .map_err(|message| HostError::new(LIMIT_CODE, message));
        }
        // A person's own sign-in is in no limit. Only asked if that matters.
        if spending.limited() != Some(false) {
            self.ask_who_pays(&spending).await;
        }
        if self.billing == Some(Billing::OwnSignIn) {
            return Ok(None);
        }
        // One that can't be told how much only has to find that something is
        // left.
        let look_only = !self.driver.has_budget();
        let allowed = spending
            .allow_as(turn, &self.row.id, agent, look_only)
            .await;
        allowed
            .map(Some)
            .map_err(|message| HostError::new(LIMIT_CODE, message))
    }

    async fn ask_who_pays(&mut self, spending: &Spending) {
        if self.billing.is_none() {
            let ask = self.driver.billing(&self.shared.env, &self.row.cwd);
            let billing = spending.who_pays(&self.row.engine_id, ask).await;
            self.billing = Some(billing).filter(|b| *b != Billing::Unknown);
        }
    }

    /// Whether the running process was told an amount that no longer fits: it
    /// could spend too much, or would stop much too early.
    fn needs_refill(&self, allowance: Option<&Allowance>) -> bool {
        match (self.budget, allowance.and_then(|a| a.budget_usd)) {
            (None, None) => false,
            (Some(had), Some(may)) => {
                let spent = match (self.engine_cost, self.cost_at_start) {
                    (Some(now), Some(then)) => now - then,
                    (Some(now), None) if !self.from_elsewhere() => now,
                    (None, _) => 0.0,
                    _ => return true,
                };
                !(may / 2.0..=may).contains(&(had - spent))
            }
            _ => true,
        }
    }

    /// The engine said who pays. That can be news in the middle of a turn
    /// that was let through because the person's own sign-in would.
    async fn paid_by(&mut self, billing: Billing) {
        let before = self.billing.replace(billing);
        if let Some(spending) = &self.shared.spending {
            spending.now_paid_by(&self.row.engine_id, billing);
        }
        if before == Some(billing) {
            return;
        }
        let Some(turn) = &mut self.turn else { return };
        if billing == Billing::OwnSignIn {
            turn.allowance = None;
            return;
        }
        if turn.allowance.is_some() || before != Some(Billing::OwnSignIn) {
            return;
        }
        let (id, agent) = (turn.id.clone(), turn.agent.clone());
        let stop = match self.allow(&id, agent).await {
            Ok(None) => return,
            Ok(Some(a)) if a.budget_usd.is_none() => {
                if let Some(turn) = &mut self.turn {
                    turn.allowance = Some(a);
                }
                return;
            }
            // It was started without an amount.
            Ok(Some(_)) => WITH_A_KEY.to_string(),
            Err(e) => e.message,
        };
        self.stop_engine(true).await;
        self.end_turn(End::Failed, Some(stop), None, None).await;
    }

    /// Once for each engine: what it costs can't be counted, so a limit is
    /// looser than it seems.
    fn say_not_counted(&mut self) {
        let limited = self.shared.spending.as_ref().and_then(|s| s.limited());
        if limited != Some(true) || self.billing == Some(Billing::OwnSignIn) {
            return;
        }
        let engine = self.row.engine_id.clone();
        if !self.not_counted_said.insert(engine.clone()) {
            return;
        }
        let name = self.driver.name();
        let mut said = notice(
            NOT_COUNTED,
            &format!(
                "{name} doesn't say what this costs, so the spending limit doesn't count it. \
                 Once the limit is reached, {name} waits for the owner too."
            ),
        );
        said["engine"] = json!(engine);
        self.emit(said);
    }

    /// `true`: it cost something, and nobody knows how much.
    fn record_cost(
        &self,
        turn: &Turn,
        end: End,
        total: Option<f64>,
        usage: Option<&Value>,
    ) -> bool {
        let Some(spending) = self.shared.spending.as_ref().filter(|_| !self.is_shared()) else {
            return false;
        };
        let engine = &self.row.engine_id;
        let amount = match (total, &self.row.external_id) {
            (Some(usd), Some(id)) => Amount::Total {
                meter: format!("{engine}:{id}"),
                usd,
                // Its own, and not what others in this conversation cost.
                before: match self.engine_cost {
                    Some(before) => Some(before),
                    None => (!self.from_elsewhere()).then_some(0.0),
                },
            },
            _ if matches!(end, End::Done | End::Cancelled) && usage.is_some() => {
                Amount::NotKnown {
                    usage: usage.cloned(),
                }
            }
            // Cut short: Claude's next total has it.
            _ => return false,
        };
        let not_known = matches!(amount, Amount::NotKnown { .. });
        spending.record(Cost {
            run: turn.id.clone(),
            session: self.row.id.clone(),
            agent: turn.agent.clone(),
            engine: engine.clone(),
            provider: self.driver.provider(self.row.model.as_deref()),
            billing: self.billing.unwrap_or(Billing::Unknown),
            at: now_ms(),
            seq: 0,
            amount,
        });
        not_known
    }

    // ── the terminal ────────────────────────────────────────────────────

    /// `Err` when another process has this conversation open: somebody
    /// resumed it by hand. Two at once would each miss what the other did.
    async fn alone(&mut self) -> Result<(), HostError> {
        let Some(id) = &self.row.external_id else {
            return Ok(());
        };
        let procs = Procs::read().await;
        let ours = self.engine.as_ref().and_then(|e| e.pid());
        let mut others = self.driver.holders(&procs, &self.shared.env, id);
        others.retain(|p| !ours.is_some_and(|ours| procs.is_from(*p, ours)));
        if others.is_empty() {
            return Ok(());
        }
        // Ours no longer knows the whole conversation.
        self.park().await;
        let name = self.driver.name();
        Err(HostError::new(
            "open_elsewhere",
            format!(
                "{name} has this conversation open in another terminal. Leave {name} there first."
            ),
        ))
    }

    fn kept_by_engine(&self) -> String {
        format!(
            "{} remembers what was said there. It isn't shown here.",
            self.driver.name()
        )
    }

    fn lost(&self) -> String {
        format!(
            "Back from the terminal, which closed when Ikenga stopped. {}",
            self.kept_by_engine()
        )
    }

    /// After a restart: whether the engine is still in its terminal.
    async fn find_terminal(&mut self, opened: Option<&Value>, pid: Option<u32>) {
        let Some(id) = &self.row.external_id else {
            self.record_pid(None).await;
            return;
        };
        let procs = Procs::read().await;
        let holders = self.driver.holders(&procs, &self.shared.env, id);
        // Without a pid the server stopped between opening it and noting
        // it down: then whoever has the conversation counts.
        let root = match pid {
            Some(root) => holders
                .iter()
                .any(|p| procs.is_from(*p, root))
                .then_some(root),
            None => holders.iter().next().map(|p| procs.root_of(*p)),
        };
        self.record_pid(root).await;
        if root.is_none() {
            return;
        }
        let text = |k: &str| opened.and_then(|o| o[k].as_str()).map(str::to_string);
        let by = opened.and_then(|o| serde_json::from_value(o["by"].clone()).ok());
        self.terminal = Some(Handed {
            info: TerminalInfo {
                terminal_id: text("terminal_id").unwrap_or_default(),
                pty_id: None,
                since: opened
                    .and_then(|o| o["since"].as_i64())
                    .unwrap_or_else(now_ms),
                by: by.unwrap_or_default(),
            },
            pid: root,
            exit: Some(None),
            look: Some(Instant::now() + LOOK_AGAIN),
            ended_by: None,
            _run: None,
            _github: None,
            lost: false,
        });
    }

    /// Stop the host's own engine, then open the engine's own screen on the
    /// same conversation. In that order, and with nothing else handled in
    /// between: at no point are there two.
    async fn open_terminal(
        &mut self,
        by: Actor,
        rows: u16,
        cols: u16,
    ) -> Result<TerminalInfo, HostError> {
        if let Some(t) = &self.terminal {
            // Pressed twice, or on two devices: it is the same terminal.
            return Ok(t.info.clone());
        }
        self.may_start()?;
        let name = self.driver.name();
        let terminals = self
            .shared
            .terminals
            .clone()
            .filter(|_| self.driver.capabilities().open_in_terminal)
            .ok_or_else(|| {
                HostError::new(
                    "unsupported",
                    format!("{name} can't be opened in a terminal here."),
                )
            })?;
        if self.turn.is_some() {
            return Err(HostError::new(
                "busy",
                format!("Wait until {name} has finished, or stop it first."),
            ));
        }
        let Some(external_id) = self.row.external_id.clone() else {
            return Err(HostError::new(
                "nothing_to_resume",
                format!("{name} hasn't started on this conversation yet. Send a message first."),
            ));
        };
        // Its own screen shows, and continues, only what it knows itself.
        let missed = self.earlier(self.log.last_seq());
        if missed.map_err(HostError::internal)?.is_some() {
            return Err(HostError::new(
                "nothing_to_resume",
                format!("{name} hasn't been told what happened since. Send a message first."),
            ));
        }
        self.settle().await;
        self.alone().await?;
        let agent = self.agent().await;
        let run = if self.is_shared() {
            Some(self.new_run(agent.clone()).await?)
        } else {
            None
        };
        let github = self.new_github(agent).await;
        self.park().await;

        let id = uuid::Uuid::new_v4().to_string();
        if let Some(account) = self.row.account {
            ai_account::now_uses(&id, account);
        }
        let gateway = run.as_ref().map(SharedRun::gateway);
        let passes = (gateway, github.as_ref().and_then(ServiceRun::pass));
        let opened = self
            .hand_over(&*terminals, &id, &external_id, (rows, cols), passes)
            .await;
        let (info, pid) = match opened {
            Ok(opened) => (
                TerminalInfo {
                    terminal_id: id,
                    pty_id: Some(opened.pty_id),
                    since: now_ms(),
                    by,
                },
                opened.pid,
            ),
            Err(e) => {
                terminals.forget(&id);
                self.row.state = LiveState::Parked;
                self.changed().await;
                return Err(HostError::new("terminal_failed", e));
            }
        };
        self.record_pid(pid).await;
        self.terminal = Some(Handed {
            info: info.clone(),
            pid,
            exit: None,
            look: None,
            ended_by: None,
            _run: run,
            _github: github,
            lost: false,
        });
        if let Some(pty_id) = info.pty_id.clone() {
            let (exited, me) = (terminals.exited(pty_id.clone()), self.me.clone());
            tokio::spawn(async move {
                let code = exited.await;
                if let Some(me) = me.upgrade() {
                    let _ = me.send(Command::TerminalExited { pty_id, code });
                }
            });
        }
        self.emit(json!({
            "type": "terminal_opened",
            "terminal_id": info.terminal_id,
            "since": info.since,
            "by": info.by,
            "message": format!("Continued in a terminal, in {name}'s own screen."),
        }));
        self.changed().await;
        Ok(info)
    }

    async fn hand_over(
        &mut self,
        terminals: &dyn Terminals,
        id: &str,
        external_id: &str,
        (rows, cols): (u16, u16),
        (gateway, github): (Option<ai_account::Gateway>, Option<GithubPass>),
    ) -> Result<super::terminal::Opened, String> {
        let settings = if self.driver.reports_to_ikenga() {
            terminals.claude_settings(id).await
        } else {
            None
        };
        let effort = self.effort();
        let chrome = self.with_chrome();
        let start = TerminalStart {
            cwd: &self.row.cwd,
            model: self.row.model.as_deref(),
            effort: effort.as_deref(),
            mode: self.mode(),
            chrome,
            resume: external_id,
            settings: settings.as_deref(),
        };
        let cmd = self
            .driver
            .terminal_command(&self.shared.env, start)
            .await?;
        // Written down before it is true: a server that dies here must not
        // come back thinking the conversation is its own.
        self.row.state = LiveState::InTerminal;
        self.row.error = None;
        self.row.last_seen_at = Some(now_iso());
        store::update(&self.shared.env.db, &self.row).await?;
        self.saved = self.row.clone();
        let title = self.row.title.clone();
        let spec = TerminalSpec {
            id: id.to_string(),
            title: title.unwrap_or_else(|| self.driver.name().to_string()),
            cwd: self.row.cwd.clone(),
            cmd,
            rows,
            cols,
            gateway,
            github,
        };
        terminals.open(spec).await
    }

    /// Whether the terminal's engine has gone. If so, the conversation is
    /// this side's again; if not, look again soon.
    async fn terminal_over(&mut self) -> bool {
        let Some(t) = &self.terminal else { return true };
        if t.exit.is_none() {
            return false;
        }
        if let (Some(root), Some(id)) = (t.pid, &self.row.external_id) {
            let procs = Procs::read().await;
            let holders = self.driver.holders(&procs, &self.shared.env, id);
            if holders.iter().any(|p| procs.is_from(*p, root)) {
                let wait = if t.info.pty_id.is_some() {
                    Duration::from_millis(200)
                } else {
                    LOOK_AGAIN
                };
                if let Some(t) = &mut self.terminal {
                    t.look = Some(Instant::now() + wait);
                }
                return false;
            }
        }
        let Some(t) = self.terminal.take() else {
            return true;
        };
        self.record_pid(None).await;
        let ms = now_ms() - t.info.since;
        let name = self.driver.name();
        let code = t.exit.flatten();
        // Later on, a code says little: a closed terminal gives one too.
        let failed = code.filter(|c| *c != 0 && t.ended_by.is_none() && ms < FAILED_AT_ONCE_MS);
        let message = match failed {
            _ if t.lost => self.lost(),
            Some(c) => format!("{name} couldn't continue this in a terminal (exit code {c})."),
            None => format!("Back from the terminal. {}", self.kept_by_engine()),
        };
        let reason = match &t.ended_by {
            _ if t.lost => "lost",
            Some(_) => "ended",
            None => "exited",
        };
        let mut event = json!({
            "type": "terminal_closed",
            "reason": reason,
            "duration_ms": ms,
            "message": message,
        });
        if let Some(by) = t.ended_by {
            event["by"] = json!(by);
        }
        if let Some(code) = code {
            event["exit_code"] = json!(code);
        }
        self.emit(event);
        self.row.state = LiveState::Parked;
        self.row.last_seen_at = Some(now_iso());
        self.changed().await;
        true
    }

    /// Tell the engine in the terminal to leave, and end it if it doesn't.
    async fn end_terminal(&mut self) {
        let Some(t) = &self.terminal else { return };
        // It leads its session, so this reaches the engine inside a script.
        // `terminal_over` decides whether that was enough.
        if let Some(root) = t
            .pid
            .filter(|p| chi_runner::pid_owned_by_us(*p) || t.exit.is_some())
        {
            if let Err(e) = chi_runner::kill_process_group(root, TERMINAL_GRACE).await {
                tracing::warn!("session {}: terminal not ended: {e}", self.row.id);
            }
        }
        if let (None, Some(pty_id), Some(terminals)) =
            (t.exit, t.info.pty_id.clone(), &self.shared.terminals)
        {
            let exited = terminals.exited(pty_id);
            if let Ok(code) = tokio::time::timeout(TERMINAL_GRACE, exited).await {
                if let Some(t) = &mut self.terminal {
                    t.exit = Some(code);
                }
            }
        }
    }

    async fn take_back(&mut self, end: bool, by: Actor) -> Result<(), HostError> {
        if self.terminal_over().await {
            return Ok(());
        }
        let name = self.driver.name();
        let running = |what: &str| HostError::new("terminal_running", format!("{name} {what}"));
        if !end {
            return Err(running("is still running in the terminal."));
        }
        if let Some(t) = &mut self.terminal {
            t.ended_by = Some(by);
        }
        self.end_terminal().await;
        for _ in 0..10 {
            if self.terminal_over().await {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if let Some(t) = &mut self.terminal {
            t.ended_by = None;
        }
        Err(running("didn't stop. Close it in the terminal."))
    }

    async fn let_go(&mut self) -> Result<(), HostError> {
        let taken = |where_: &str| {
            HostError::new(
                "open_in_conversation",
                format!("Ikenga has this conversation open {where_}, so it can't be resumed here."),
            )
        };
        if self.terminal.is_some() {
            return Err(taken("in another terminal"));
        }
        if self.turn.is_some() {
            return Err(taken("and is working in it"));
        }
        if self.engine.is_some() || self.ahead.is_some() {
            self.park().await;
        }
        Ok(())
    }

    // ── what the engine says ────────────────────────────────────────────

    async fn engine_event(&mut self, event: DriverEvent) {
        // It speaks, so it is there.
        self.settle().await;
        match event {
            DriverEvent::Session { external_id } => {
                self.named = true;
                if self.row.external_id.as_deref() != Some(&external_id) {
                    self.row.external_id = Some(external_id);
                    self.changed().await;
                }
            }
            DriverEvent::Billing(_) if self.is_shared() => {}
            DriverEvent::Billing(billing) => self.paid_by(billing).await,
            DriverEvent::Event(update) => self.content(update).await,
            DriverEvent::Mode(mode) => {
                if self.row.mode != mode.as_acp_id() {
                    self.mode_is(mode.as_acp_id());
                    self.changed().await;
                }
            }
            DriverEvent::Ask {
                request_id,
                tool,
                input,
                tool_call_id,
                ..
            } => self.ask(request_id, tool, input, tool_call_id).await,
            DriverEvent::Question {
                request_id,
                questions,
                tool_call_id,
            } => self.question(request_id, questions, tool_call_id).await,
            DriverEvent::Withdrawn { request_id } => self.withdrawn(&request_id).await,
            DriverEvent::Remote(is) => self.remote_is(is).await,
            DriverEvent::FromRemote { text } => self.from_remote(text).await,
            DriverEvent::Browser(found) => self.browser_is(found).await,
            DriverEvent::Commands(all) => {
                if *self.commands != all {
                    self.commands = Arc::new(all);
                    self.changed().await;
                }
            }
            DriverEvent::ControlFailed { what, message } => match what {
                "model" => {
                    if let Some(model) = self.before_model.take() {
                        self.row.model = model;
                    }
                    self.emit(notice("model_refused", &message));
                    self.changed().await;
                }
                "effort" => {
                    self.row.effort = self.before_effort.take().flatten();
                    self.emit(notice("effort_refused", &message));
                    self.changed().await;
                }
                "mode" => {
                    if let Some(mode) = self.before_mode.take() {
                        // The engine asks again from the moment it was told
                        // to, whatever became of the mode that was to follow.
                        let skipped = super::skips_everything(&mode);
                        self.mode_is(if skipped { MODE_DEFAULT } else { &mode });
                    }
                    self.emit(notice("mode_refused", &message));
                    self.changed().await;
                }
                // A refused interrupt is settled by the grace period.
                _ => {}
            },
            DriverEvent::TurnEnded {
                end,
                total_cost_usd,
                usage,
            } => {
                let cancelled = self.turn.as_ref().is_some_and(|t| t.cancelled.is_some());
                let (end, error) = match end {
                    TurnEnd::Done => (End::Done, None),
                    TurnEnd::Interrupted => (End::Cancelled, None),
                    TurnEnd::Failed(_) if cancelled => (End::Cancelled, None),
                    TurnEnd::Failed(e) => (End::Failed, Some(e)),
                };
                self.end_turn(end, error, total_cost_usd, usage).await;
            }
            DriverEvent::Exited { cause } => self.exited(cause).await,
        }
    }

    async fn content(&mut self, update: Value) {
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        let (text, content) = match kind {
            "agent_message_chunk" | "agent_thought_chunk" => (true, true),
            "tool_call" => (false, true),
            _ => (false, false),
        };
        if content {
            self.ensure_turn().await;
        }
        if is_answer(&update) {
            self.engines.answered();
        }
        if kind == "agent_message_chunk" && update.get("_meta").is_none() {
            if let Some(turn) = &mut self.turn {
                let piece = update["content"]["text"].as_str().unwrap_or_default();
                if turn.text.len() + piece.len() <= MAX_OUTPUT_BYTES {
                    turn.text.push_str(piece);
                }
            }
        }
        if text {
            self.stream(update);
            return;
        }
        if kind == "tool_call" {
            if let (Some(id), Some(what)) = (update["toolCallId"].as_str(), Making::of(&update)) {
                let started = SystemTime::now();
                self.working
                    .insert(id.to_string(), Working { what, started });
            }
        }
        let made = self.made_by(&update).await;
        self.emit(update);
        for event in made {
            self.emit(event);
        }
    }

    /// The `file` events of a tool call that `update` says has finished.
    async fn made_by(&mut self, update: &Value) -> Vec<Value> {
        let failed = match update["status"].as_str() {
            Some("completed") => false,
            Some("failed") => true,
            _ => return Vec::new(),
        };
        let id = update["toolCallId"].as_str().unwrap_or_default();
        let Some(Working { what, started }) = self.working.remove(id) else {
            return Vec::new();
        };
        let output: Vec<&str> = update["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["content"]["text"].as_str())
            .collect();
        let (output, cwd) = (output.join("\n"), self.row.cwd.clone());
        let edited = matches!(what, Making::Edit(_));
        let made = tokio::task::spawn_blocking(move || {
            files::made_by(&what, &output, &cwd, started, failed)
        })
        .await
        .unwrap_or_default();
        made.into_iter()
            .filter(|m| {
                let before = self.shown.insert(m.path.clone(), m.modified);
                edited || before != Some(m.modified)
            })
            .map(|m| m.event(id))
            .collect()
    }

    fn expires_at(&self) -> i64 {
        now_ms() + self.shared.limits.ask_expires.as_millis() as i64
    }

    async fn ask(
        &mut self,
        request_id: String,
        tool: String,
        input: Value,
        tool_call_id: Option<String>,
    ) {
        self.ensure_turn().await;
        let refuse = |s: &Self, why: &str| {
            if let Some(engine) = &s.engine {
                let _ = engine.answer_ask(&request_id, false, why);
            }
        };
        if self.turn.as_ref().is_some_and(|t| t.cancelled.is_some()) {
            refuse(self, "The person stopped this turn.");
            return;
        }
        let expires_at = self.expires_at();
        let recorded = asks::record_ask(
            &self.shared.env.db,
            &self.row,
            self.driver.name(),
            &request_id,
            &tool,
            &input,
            expires_at,
        )
        .await;
        let id = match recorded {
            Ok((row, attribution)) => {
                if let Some(mirror) = &self.shared.mirror {
                    mirror.opened(&row, &attribution, expires_at);
                }
                row.id
            }
            Err(e) => {
                // Nobody could see it to answer it, so it is refused.
                tracing::warn!("session {}: approval not recorded: {e}", self.row.id);
                refuse(self, "Ikenga couldn't ask the person, so this was refused.");
                self.emit(notice(
                    "ask_failed",
                    "An approval couldn't be recorded, so it was refused.",
                ));
                return;
            }
        };
        self.emit(json!({
            "type": "ask_opened",
            "request_id": request_id,
            "notification_id": id,
            "tool": tool,
            "tool_call_id": tool_call_id,
            "expires_at": expires_at,
        }));
        self.asks.insert(
            request_id,
            Open {
                notification_id: Some(id),
                opened: Instant::now(),
                questions: Value::Null,
            },
        );
        self.settle_state().await;
    }

    async fn question(
        &mut self,
        request_id: String,
        questions: Value,
        tool_call_id: Option<String>,
    ) {
        self.ensure_turn().await;
        if self.turn.as_ref().is_some_and(|t| t.cancelled.is_some()) {
            if let Some(engine) = &self.engine {
                let _ = engine.answer_ask(&request_id, false, "The person stopped this turn.");
            }
            return;
        }
        let expires_at = self.expires_at();
        let notification_id = asks::record_question(
            &self.shared.env.db,
            &self.row,
            self.driver.name(),
            &request_id,
            &questions,
            expires_at,
        )
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("session {}: question not announced: {e}", self.row.id);
            None
        });
        self.emit(json!({
            "type": "question_opened",
            "request_id": request_id,
            "notification_id": notification_id,
            "questions": questions,
            "tool_call_id": tool_call_id,
            "expires_at": expires_at,
        }));
        self.questions.insert(
            request_id,
            Open {
                notification_id,
                opened: Instant::now(),
                questions,
            },
        );
        self.settle_state().await;
    }

    async fn withdrawn(&mut self, request_id: &str) {
        let outcome = End::Cancelled.as_str();
        if let Some(open) = self.asks.remove(request_id) {
            self.emit(json!({
                "type": "ask_resolved", "request_id": request_id,
                "notification_id": open.notification_id, "outcome": outcome,
            }));
            self.unmirror(request_id, "cancelled");
            let key = asks::ask_key(&self.row.id, request_id);
            asks::resolve(&self.shared.env.db, &key).await;
        } else if self.questions.remove(request_id).is_some() {
            self.emit(json!({
                "type": "question_resolved", "request_id": request_id, "outcome": outcome,
            }));
            let key = asks::question_key(&self.row.id, request_id);
            asks::resolve(&self.shared.env.db, &key).await;
        }
        self.settle_state().await;
    }

    /// `needs_you` while anything is open, else `running`.
    async fn settle_state(&mut self) {
        if self.turn.is_some() {
            self.row.state = if self.asks.is_empty() && self.questions.is_empty() {
                LiveState::Running
            } else {
                LiveState::NeedsYou
            };
        }
        self.changed().await;
    }

    async fn exited(&mut self, cause: Option<String>) {
        self.engine = None;
        self.run = None;
        self.github = None;
        self.record_pid(None).await;
        self.idle_since = None;
        self.shared.slots.release(&self.row.id);
        let resume_refused = !self.named && self.row.external_id.is_some();
        if resume_refused && !self.established {
            // The engine never kept this conversation, so there is nothing
            // to resume: the next prompt starts it afresh.
            self.row.external_id = None;
            self.counts_afresh();
            self.starts_afresh();
        }
        match &self.turn {
            Some(t) if t.cancelled.is_some() => {
                self.end_turn(End::Cancelled, None, None, None).await
            }
            Some(_) => {
                let name = self.driver.name();
                let what = if resume_refused {
                    format!("{name} couldn't pick this conversation up again")
                } else {
                    format!("{name} stopped unexpectedly")
                };
                let error = match cause {
                    Some(c) => format!("{what}: {c}"),
                    None => format!("{what}."),
                };
                self.end_turn(End::Interrupted, Some(error), None, None)
                    .await;
            }
            None => {
                self.flush();
                if self.row.state == LiveState::Idle {
                    self.row.state = LiveState::Parked;
                }
                self.changed().await;
            }
        }
    }

    // ── what people do ──────────────────────────────────────────────────

    async fn command(&mut self, command: Command) {
        match command {
            Command::Prompt {
                client_id,
                content,
                from,
                reply,
            } => {
                let r = self.prompt(client_id, content, from).await;
                let _ = reply.send(r);
            }
            Command::Attach { staged, reply } => {
                let _ = reply.send(self.files.add(staged));
            }
            Command::Detach { id, reply } => {
                let _ = reply.send(self.files.remove(&id));
            }
            Command::Tidy { now, reply } => {
                self.files.remove_stale(now);
                let _ = reply.send(Ok(()));
            }
            Command::Unqueue { client_id, reply } => {
                let (taken, rest): (VecDeque<_>, _) = std::mem::take(&mut self.queue)
                    .into_iter()
                    .partition(|p| p.client_id == client_id);
                self.queue = rest;
                if self.queue.is_empty() {
                    self.held = None;
                }
                let r = if let Some(taken) = taken.front() {
                    self.release_attachments(&taken.attachments);
                    self.emit(json!({
                        "type": "prompt_unqueued", "client_id": client_id, "reason": "removed",
                    }));
                    self.changed().await;
                    Ok(())
                } else {
                    Err(HostError::new(
                        "not_queued",
                        "That message isn't waiting any more.",
                    ))
                };
                let _ = reply.send(r);
            }
            Command::ReleaseQueue { reply } => {
                let r = self.release_queue().await;
                let _ = reply.send(r);
            }
            Command::Cancel { reply } => {
                let r = self.cancel().await;
                let _ = reply.send(Ok(r));
            }
            Command::AnswerAsk {
                request_id,
                allow,
                by,
                reply,
            } => {
                let r = self.answer_ask(request_id, allow, by).await;
                let _ = reply.send(r);
            }
            Command::AnswerQuestion {
                request_id,
                answers,
                by,
                reply,
            } => {
                let r = self.answer_question(request_id, answers, by).await;
                let _ = reply.send(r);
            }
            Command::SetModel { reply, .. } if self.terminal.is_some() => {
                let _ = reply.send(self.not_in_terminal());
            }
            Command::SetEffort { reply, .. } if self.terminal.is_some() => {
                let _ = reply.send(self.not_in_terminal());
            }
            Command::SetMode { reply, .. } if self.terminal.is_some() => {
                let _ = reply.send(self.not_in_terminal());
            }
            Command::OpenTerminal {
                by,
                rows,
                cols,
                reply,
            } => {
                let r = self.open_terminal(by, rows, cols).await;
                let _ = reply.send(r);
            }
            Command::TerminalExited { pty_id, code } => {
                let Some(t) = &mut self.terminal else { return };
                if t.info.pty_id.as_ref() == Some(&pty_id) {
                    t.exit = Some(code);
                    self.terminal_over().await;
                }
            }
            Command::TakeBack { end, by, reply } => {
                let r = self.take_back(end, by).await;
                let _ = reply.send(r);
            }
            Command::LetGo { reply } => {
                let r = self.let_go().await;
                let _ = reply.send(r);
            }
            Command::SetModel { model, reply } => {
                let r = self.may_use(&self.row.engine_id, Some(&model), self.row.account);
                if r.is_ok() {
                    self.set_model(model).await;
                }
                let _ = reply.send(r);
            }
            Command::SetEffort { effort, reply } => {
                let _ = reply.send(self.set_effort(effort).await);
            }
            Command::SwitchEngine {
                engine,
                model,
                by,
                reply,
            } => {
                let r = self.switch_engine(engine, model, by).await;
                let _ = reply.send(r);
            }
            Command::SetMode { mode, reply } => {
                // Asked when another engine had it.
                let offered = self.driver.capabilities().modes;
                if let Err(e) = super::parse_mode(mode.as_acp_id(), offered) {
                    let _ = reply.send(Err(e));
                    return;
                }
                if self.row.mode != mode.as_acp_id() {
                    self.settle().await;
                    self.before_mode = Some(self.row.mode.clone());
                    if let Some(engine) = &self.engine {
                        let _ = engine.set_mode(mode);
                    }
                    self.mode_is(mode.as_acp_id());
                    self.changed().await;
                }
                let _ = reply.send(Ok(()));
            }
            Command::Rename { title, reply } => {
                self.row.title = Some(title);
                self.changed().await;
                let _ = reply.send(Ok(()));
            }
            Command::Archive { archived, reply } => {
                let r = if archived && self.terminal.is_some() {
                    self.not_in_terminal()
                } else if archived && self.turn.is_some() {
                    Err(HostError::new(
                        "busy",
                        "Stop the current turn before archiving this conversation.",
                    ))
                } else {
                    if archived {
                        self.park().await;
                    }
                    self.row.archived_at = archived.then(now_ms);
                    self.changed().await;
                    Ok(())
                };
                let _ = reply.send(r);
            }
            Command::Park => {
                if self.turn.is_none() && self.engine.is_some() {
                    self.park().await;
                }
            }
            Command::Prepare => self.prepare().await,
            Command::List => {
                if let Err(e) = self.list().await {
                    tracing::warn!("session {}: {e}", self.row.id);
                }
            }
            // Handled by the loop, which they end.
            Command::Shutdown { .. } | Command::Delete { .. } => {}
        }
    }

    /// Whether `engine` can use `model` on this account.
    fn may_use(
        &self,
        engine: &str,
        model: Option<&str>,
        account: Option<Account>,
    ) -> Result<(), HostError> {
        let shared = account == Some(Account::Shared);
        if shared && ai_account::provider_of(engine, model).is_none() {
            let why = ai_account::cant_share(engine);
            return Err(HostError::new(ai_account::CODE, why));
        }
        Ok(())
    }

    async fn set_model(&mut self, model: String) {
        if self.row.model.as_deref() == Some(&model) {
            return;
        }
        self.settle().await;
        self.before_model = Some(self.row.model.replace(model.clone()));
        // If the new model refuses the effort, the one before is no better.
        self.before_effort = None;
        if let Some(engine) = &self.engine {
            let _ = engine.set_model(&model);
        }
        let mut event = notice("model_changed", &format!("Model changed to {model}."));
        event["model"] = json!(model);
        self.emit(event);
        self.changed().await;
    }

    /// What the engine is told: this conversation's own, or the person's usual.
    fn effort(&self) -> Option<String> {
        let own = self.row.effort.clone();
        own.or_else(|| self.driver.usual_effort(&self.shared.env))
    }

    async fn set_effort(&mut self, effort: Option<String>) -> Result<(), HostError> {
        // Asked here: another engine may have had it when this was sent.
        if let Some(e) = &effort {
            super::check_effort(e, self.driver.capabilities().efforts)?;
        }
        if self.row.effort == effort {
            return Ok(());
        }
        self.settle().await;
        let message = match &effort {
            Some(e) => format!("Effort changed to {e}."),
            None => "Effort is back to the default.".to_string(),
        };
        self.before_effort = Some(std::mem::replace(&mut self.row.effort, effort));
        if let Some(engine) = &self.engine {
            let _ = engine.set_effort(self.effort().as_deref());
        }
        let mut event = notice("effort_changed", &message);
        event["effort"] = json!(self.row.effort);
        self.emit(event);
        self.changed().await;
        Ok(())
    }

    // ── another engine ──────────────────────────────────────────────────

    /// Let `engine` go on with the conversation. The one that had it keeps
    /// its own record, so that it can be asked again; the new one is told
    /// what it doesn't know with the next message (`handover`).
    async fn switch_engine(
        &mut self,
        engine: String,
        model: Option<String>,
        by: Actor,
    ) -> Result<(), HostError> {
        self.may_start()?;
        let driver = self.shared.driver(&engine)?;
        if engine == self.row.engine_id {
            // Two devices at once, or only another model of the same one.
            if let Some(model) = model {
                self.may_use(&engine, Some(&model), self.row.account)?;
                self.set_model(model).await;
            }
            return Ok(());
        }
        let left = self.driver.name();
        if self.turn.is_some() {
            return Err(HostError::new(
                "busy",
                format!("Wait until {left} has finished, or stop it first."),
            ));
        }
        // Where none is named, Claude goes on with the one it had in this
        // conversation, or begins with the person's usual one.
        let model = match self.engines.kept.get(&engine) {
            _ if model.is_some() || engine != "claude-code" => model,
            Some(before) => before.model.clone(),
            None => claude_start::model(&self.shared.env),
        };
        // Each has an account of its own here. One that is new goes by the
        // person's own sign-in: a shared key is only used where it was chosen.
        let account = match self.engines.kept.get(&engine) {
            Some(before) => before.account,
            None => new_here(&self.shared, &engine, model.as_deref()),
        };
        self.may_use(&engine, model.as_deref(), account)?;
        // At no point are there two.
        self.reach = Reach::default();
        self.commands = Default::default();
        self.stop_engine(false).await;
        self.flush();
        let last = self.log.last_seq();
        let external_id = self.row.external_id.take();
        if let Some(id) = &external_id {
            if self.row.engine_id == "claude-code" {
                self.hide_claudes_record(id).await;
            }
            // While it has the conversation, the row says this.
            if let Some(account) = self.row.account {
                let db = &self.shared.env.db;
                if let Err(e) = ai_account::keep_session(db, id, account).await {
                    tracing::warn!("session {}: {e}", self.row.id);
                }
            }
        }
        let kept = Kept {
            // Without a record of its own it knows nothing.
            seen: match external_id {
                Some(_) => self.engines.behind.unwrap_or(last),
                None => 0,
            },
            external_id,
            cost_usd: self.engine_cost,
            established: self.established,
            model: self.row.model.clone(),
            effort: self.row.effort.clone(),
            account: self.row.account,
        };
        let previous = json!({
            "engine": self.row.engine_id, "name": left, "model": self.row.model,
        });
        let known = self
            .engines
            .switch(&self.row.engine_id, kept.clone(), &engine, model.clone());
        let again = known.external_id.is_some();
        self.driver = driver;
        self.row.engine_id = engine;
        self.row.model = model;
        // Each has its own words for it.
        self.row.effort = known.effort;
        self.row.external_id = known.external_id;
        self.row.account = account;
        self.row.shares = shares(&self.engines, &self.row.engine_id);
        self.established = known.established;
        self.engine_cost = known.cost_usd;
        // Who paid for the other one says nothing about this one.
        self.billing = None;
        if self.held == Some(End::Limit) {
            // What applies to this one may be something else.
            self.try_again = Some(Instant::now());
        }
        self.before_model = None;
        self.before_effort = None;
        self.before_mode = None;
        self.starts_afresh();

        let name = self.driver.name();
        let offered = self.driver.capabilities().modes;
        let mode = self.row.mode.as_str();
        let asks_again = !(GO_ALONG.contains(&mode) && offered.contains(&mode));
        // Only to say how much there is: it is written again when it is sent.
        let earlier = self.earlier(last).unwrap_or_default();
        let mut message = match &earlier {
            None => format!("{name} answers from here."),
            Some(_) if again => format!(
                "{name} answers here again. With your next message it is told what was said and \
                 done in the meantime."
            ),
            Some(_) => format!(
                "{name} answers from here. With your next message it gets what was said so far, \
                 word for word, and a line for each step that was taken."
            ),
        };
        if let Some(n) = earlier.as_ref().map(|h| h.left_out).filter(|n| *n > 0) {
            message.push_str(&format!(" {n} older messages don't fit and are left out."));
        }
        if asks_again {
            message.push_str(" It asks first, whatever was set before.");
        }
        self.emit(json!({
            "type": "engine_changed",
            "engine": self.row.engine_id,
            "name": name,
            "model": self.row.model,
            "previous": previous,
            "carried": earlier.map(|h| json!({ "messages": h.messages, "left_out": h.left_out })),
            "message": message,
            "by": by,
            "kept": kept,
        }));
        if asks_again {
            self.mode_is(MODE_DEFAULT);
        }
        // What went wrong before was the other one's.
        self.row.error = None;
        self.row.state = if last > 0 {
            LiveState::Parked
        } else {
            LiveState::Idle
        };
        self.row.last_seen_at = Some(now_iso());
        self.changed().await;
        Ok(())
    }

    /// Claude's record of what was said before the switch is part of this
    /// conversation, not a session to go on with besides. While Claude has the
    /// conversation, the row says so; from here on this does.
    async fn hide_claudes_record(&self, id: &str) {
        let (dir, id) = (self.shared.env.cache_dir.clone(), id.to_string());
        let noted = tokio::task::spawn_blocking(move || store::note_hidden(&dir, &id, now_ms()));
        // It is listed twice then, which is no reason not to switch.
        if let Ok(Err(e)) = noted.await {
            tracing::warn!("session {}: Claude's record stays listed: {e}", self.row.id);
        }
    }

    /// An engine without a record of its own has to be told everything, once
    /// others have had the conversation too.
    fn starts_afresh(&mut self) {
        if self.row.external_id.is_none() && !self.engines.kept.is_empty() {
            self.engines.behind = Some(0);
        }
    }

    /// And it counts what it costs from nothing again.
    fn counts_afresh(&mut self) {
        self.engine_cost = None;
        self.began_elsewhere.remove(&self.row.engine_id);
    }

    /// What the engine hasn't been told of the events up to `upto`.
    fn earlier(&self, upto: u64) -> Result<Option<Handover>, String> {
        let Some(after) = self.engines.behind else {
            return Ok(None);
        };
        let name = self.driver.name();
        let first = self.engines.first.as_deref();
        let first = first.and_then(|id| self.shared.driver(id).ok());
        let to = handover::For {
            name,
            before: match first {
                Some(first) if after == 0 => first.name(),
                _ => name,
            },
            again: after > 0,
            path: &|p| match &self.engine {
                Some(engine) => engine.path(p),
                None => p.display().to_string(),
            },
        };
        handover::write(&self.log, after, upto, &to)
    }

    fn mode(&self) -> AcpSessionMode {
        AcpSessionMode::from_acp_id(&self.row.mode).unwrap_or_default()
    }

    fn mode_is(&mut self, mode: &str) {
        self.row.mode = mode.to_string();
        self.emit(json!({ "sessionUpdate": "current_mode_update", "currentModeId": mode }));
    }

    /// A message that carried these won't be sent: unless another carries
    /// them too, they can be taken back.
    fn release_attachments(&self, attachments: &[Attachment]) {
        let waiting = |id: &str| {
            let mut queued = self.queue.iter().flat_map(|p| &p.attachments);
            queued.any(|a| a.id == id)
        };
        let free = attachments
            .iter()
            .map(|a| a.id.as_str())
            .filter(|id| !self.carried.contains(*id) && !waiting(id));
        if let Err(e) = self.files.set_sent(free, false) {
            // They stay until the conversation is deleted.
            tracing::warn!("session {}: {e}", self.row.id);
        }
    }

    async fn prompt(
        &mut self,
        client_id: String,
        content: PromptContent,
        from: Actor,
    ) -> Result<PromptOutcome, HostError> {
        let id = &client_id;
        if id.is_empty() || id.len() > MAX_CLIENT_ID {
            return Err(HostError::new(
                "invalid_request",
                "`client_id` must be 1 to 128 characters.",
            ));
        }
        // First: a resend of something already accepted always gets the same
        // answer, whatever has happened since.
        if self.accepted.contains(id) {
            return Ok(PromptOutcome::Duplicate);
        }
        self.may_start()?;
        if content.text.trim().is_empty() && content.attachments.is_empty() {
            return Err(HostError::new("invalid_request", "The message is empty."));
        }
        let limits = &self.shared.limits;
        if content.text.len() > limits.prompt_bytes {
            return Err(HostError::new(
                "too_large",
                format!("Messages can be up to {} KB.", limits.prompt_bytes / 1024),
            ));
        }
        // Behind the ones that wait for more to spend.
        let behind = self.held == Some(End::Limit);
        if (self.turn.is_some() || behind) && self.queue.len() >= limits.queue {
            return Err(HostError::new(
                "queue_full",
                format!("{} messages are already waiting.", limits.queue),
            ));
        }
        self.list().await.map_err(HostError::internal)?;
        if content.attachments.is_empty() {
            if let Some(command) = self.driver.own_command(&content.text) {
                self.own_command(command, &client_id, content.text.trim(), from)
                    .await?;
                return Ok(PromptOutcome::Done);
            }
        }
        let prompt = QueuedPrompt {
            attachments: self.files.resolve(&content.attachments)?,
            client_id,
            text: content.text,
            from,
        };
        // Before it is logged: a crash in between keeps a file for nothing,
        // never the other way round.
        self.files
            .set_sent(content.attachments.iter().map(String::as_str), true)?;
        let mut limit = None;
        if self.turn.is_none() && !behind {
            match self.begin(prompt.clone()).await {
                Ok(()) => {
                    // Carrying on says the rest may follow, once this turn is
                    // done. Unless it is over already: then it didn't start.
                    if self.turn.is_some() {
                        self.held = None;
                        self.changed().await;
                    }
                    return Ok(PromptOutcome::Running);
                }
                // It is kept, and starts by itself once it may.
                Err(e) if e.code == LIMIT_CODE => limit = Some(e),
                Err(e) => {
                    self.release_attachments(&prompt.attachments);
                    return Err(e);
                }
            }
        }
        self.accepted.insert(prompt.client_id.clone());
        let mut event = json!({
            "type": "prompt_queued", "client_id": prompt.client_id, "text": prompt.text,
            "from": prompt.from,
        });
        if !prompt.attachments.is_empty() {
            let blocks: Vec<Value> = prompt.attachments.iter().map(|a| a.to_block()).collect();
            event["attachments"] = json!(blocks);
        }
        self.emit(event);
        self.queue.push_back(prompt);
        if let Some(e) = limit {
            self.hold_queue(End::Limit);
            self.refused(&e);
        } else if behind {
            // Somebody is here: look again now.
            self.try_again = Some(Instant::now());
        } else {
            self.held = None;
        }
        self.changed().await;
        Ok(PromptOutcome::Queued)
    }

    async fn cancel(&mut self) -> bool {
        let Some(turn) = &mut self.turn else {
            return false;
        };
        let again = turn.cancelled.is_some();
        turn.cancelled.get_or_insert_with(Instant::now);
        self.hold_queue(End::Cancelled);
        if !again {
            self.close_requests(End::Cancelled).await;
            if let Some(engine) = &self.engine {
                let _ = engine.interrupt();
            }
        }
        self.settle_state().await;
        true
    }

    async fn answer_ask(
        &mut self,
        request_id: String,
        allow: bool,
        by: Actor,
    ) -> Result<(), HostError> {
        let over = || HostError::new("already_resolved", "This request is no longer open.");
        let open = self.asks.remove(&request_id).ok_or_else(over)?;
        let sent = self
            .engine
            .as_ref()
            .map(|e| e.answer_ask(&request_id, allow, "The person refused this."));
        let delivered = matches!(sent, Some(Ok(())));
        self.unmirror(&request_id, "decided_on_host");
        self.emit(json!({
            "type": "ask_resolved",
            "request_id": request_id,
            "notification_id": open.notification_id,
            "outcome": match (delivered, allow) {
                (false, _) => End::Cancelled.as_str(),
                (true, true) => "allowed",
                (true, false) => "denied",
            },
            "by": by,
        }));
        self.settle_state().await;
        delivered.then_some(()).ok_or_else(over)
    }

    async fn answer_question(
        &mut self,
        request_id: String,
        answers: Map<String, Value>,
        by: Actor,
    ) -> Result<(), HostError> {
        let over = || {
            HostError::new(
                "already_resolved",
                "This question was already answered, or is no longer open.",
            )
        };
        let open = self.questions.get(&request_id).ok_or_else(over)?;
        let answers = check_answers(&open.questions, answers)?;
        let sent = self
            .engine
            .as_ref()
            .map(|e| e.answer_question(&request_id, &answers));
        self.questions.remove(&request_id);
        let delivered = matches!(sent, Some(Ok(())));
        self.emit(json!({
            "type": "question_resolved",
            "request_id": request_id,
            "outcome": if delivered { "answered" } else { End::Cancelled.as_str() },
            "answers": answers,
            "by": by,
        }));
        let key = asks::question_key(&self.row.id, &request_id);
        asks::resolve(&self.shared.env.db, &key).await;
        self.settle_state().await;
        delivered.then_some(()).ok_or_else(over)
    }
}

/// Answers keyed by the question's own text, as text: several choices are
/// joined, as Claude's own prompt does.
fn check_answers(
    questions: &Value,
    answers: Map<String, Value>,
) -> Result<Map<String, Value>, HostError> {
    let bad = |m: &str| HostError::new("invalid_answer", m);
    if answers.is_empty() {
        return Err(bad("Answer at least one question."));
    }
    let asked: HashSet<&str> = questions
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| q["question"].as_str())
        .collect();
    let mut out = Map::new();
    for (question, answer) in answers {
        if !asked.contains(question.as_str()) {
            return Err(bad(
                "One of the answers is for a question that wasn't asked.",
            ));
        }
        let text = match &answer {
            Value::String(s) => s.trim().to_string(),
            Value::Array(items) => items
                .iter()
                .map(|i| i.as_str().map(str::trim))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| bad("An answer must be text, or a list of choices."))?
                .join(", "),
            _ => return Err(bad("An answer must be text, or a list of choices.")),
        };
        if text.is_empty() || text.len() > MAX_ANSWER_BYTES {
            return Err(bad("An answer is empty or too long."));
        }
        out.insert(question, Value::String(text));
    }
    Ok(out)
}

async fn moved(changes: &mut Option<watch::Receiver<u64>>) {
    match changes {
        Some(rx) => {
            if rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
        None => std::future::pending().await,
    }
}

fn notice(code: &str, message: &str) -> Value {
    json!({ "type": "notice", "code": code, "message": message })
}

fn title_of(prompt: &str) -> Option<String> {
    let line = prompt.lines().map(str::trim).find(|l| !l.is_empty())?;
    let short: String = line.chars().take(80).collect();
    Some(if line.chars().count() > 80 {
        format!("{short}…")
    } else {
        short
    })
}
