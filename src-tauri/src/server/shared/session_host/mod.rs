//! The session host (docs/chat/spec.md §4): conversations the server owns.
//!
//! A session runs whether or not anyone is watching. Devices attach to it,
//! replay its log from wherever they left off, and leave again; none of that
//! touches the engine. One task per session ([`session`]) owns its state, so
//! prompts, approvals, cancels and engine output are handled one at a time.
//!
//! Compiled in the desktop and the daemon alike: nothing here knows about
//! Tauri, axum or `AppState`. The daemon's WebSocket is `server::chat_ws`.
//!
//! * [`log`] — the append-only event log every device reads from.
//! * [`driver`] / [`claude`] / [`opencode`] / [`codex`] — what an engine must do, and
//!   each doing it.
//! * [`store`] — the session's `chi_cache` row.
//! * [`asks`] — its approvals and questions in the notification centre.
//! * [`files`] — what people attach to it, and what the engine makes.
//! * [`search`] / [`find`] — finding words in all of them.
//! * [`terminal`] — the conversation in the engine's own screen, and back.
//! * [`socket`] — one device watching and steering one session.

pub mod asks;
pub mod claude;
mod claude_start;
pub mod codex;
pub mod driver;
pub mod files;
pub mod find;
mod handover;
pub mod log;
pub mod opencode;
pub mod search;
mod session;
pub mod socket;
pub mod store;
pub mod terminal;
#[cfg(all(test, unix))]
pub(crate) mod tests;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, oneshot, watch};

use self::driver::{Driver, DriverCaps, SlashCommand};
use self::files::{Attachment, PromptContent, SessionFiles, Staged};
use self::log::EventLog;
use self::session::Command;
use self::store::SessionRow;
use self::terminal::{TerminalInfo, Terminals};
use super::acp_mode::{AcpSessionMode, MODE_BYPASS};
use super::ai_account::{self, Account};
use super::chi_exec::ChiEnv;
use super::settings::{schema, SettingsManager};
use super::spending::{self, Spending};
use crate::access::AccessCtx;

// ─── vocabulary ─────────────────────────────────────────────────────────────

/// docs/chat/spec.md §4.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveState {
    Starting,
    Idle,
    Running,
    NeedsYou,
    Failed,
    Interrupted,
    Parked,
    InTerminal,
}

impl LiveState {
    pub const fn as_str(self) -> &'static str {
        match self {
            LiveState::Starting => "starting",
            LiveState::Idle => "idle",
            LiveState::Running => "running",
            LiveState::NeedsYou => "needs_you",
            LiveState::Failed => "failed",
            LiveState::Interrupted => "interrupted",
            LiveState::Parked => "parked",
            LiveState::InTerminal => "in_terminal",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [
            LiveState::Starting,
            LiveState::Idle,
            LiveState::Running,
            LiveState::NeedsYou,
            LiveState::Failed,
            LiveState::Interrupted,
            LiveState::Parked,
            LiveState::InTerminal,
        ]
        .into_iter()
        .find(|v| v.as_str() == s)
    }

    /// The `chi_cache.status` value existing readers understand.
    pub const fn status(self) -> &'static str {
        match self {
            LiveState::Starting | LiveState::Running => "running",
            LiveState::NeedsYou => "awaiting_auth",
            LiveState::Failed | LiveState::Interrupted => "failed",
            LiveState::Idle | LiveState::Parked | LiveState::InTerminal => "done",
        }
    }

    /// A turn is under way.
    pub const fn is_busy(self) -> bool {
        matches!(
            self,
            LiveState::Starting | LiveState::Running | LiveState::NeedsYou
        )
    }
}

/// A refusal with a code the clients can rely on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError {
    pub code: &'static str,
    pub message: String,
}

impl HostError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn internal(e: impl std::fmt::Display) -> Self {
        Self::new("internal", e.to_string())
    }

    /// One answer for "doesn't exist" and "not yours to see".
    pub fn not_found() -> Self {
        Self::new("not_found", "There is no such conversation.")
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// The personal setting that lets conversations start. Off until the view
/// ships (docs/chat/spec.md §11). Reading one never needs it.
pub const SETTING: &str = "workspace.conversations";

/// `Ok` when conversations may start work.
pub fn require_enabled(settings: &SettingsManager) -> Result<(), HostError> {
    let on = settings
        .personal_field(SETTING)
        .map_err(HostError::internal)?
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if on {
        Ok(())
    } else {
        Err(HostError::new(
            "disabled",
            "Conversations are turned off (the setting workspace.conversations).",
        ))
    }
}

/// Who did something, as recorded in the log.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Actor {
    /// `session` (signed-in browser), `device` (paired), `operator`.
    pub via: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    /// What people call the device ("Ned's phone").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The one whose conversation it is; `false`: somebody the project is shared with. Missing
    /// where that isn't known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueuedPrompt {
    pub client_id: String,
    pub text: String,
    #[serde(
        default,
        serialize_with = "without_paths",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub attachments: Vec<Attachment>,
    /// In the log only: a share must not learn it from the queue.
    #[serde(default, skip_serializing)]
    pub from: Actor,
}

/// The queue goes to shares too, which aren't told where files are kept.
fn without_paths<S: serde::Serializer>(files: &[Attachment], s: S) -> Result<S::Ok, S::Error> {
    s.collect_seq(
        files.iter().map(
            |a| serde_json::json!({ "id": a.id, "name": a.name, "mime": a.mime, "size": a.size }),
        ),
    )
}

/// What every attached device shows beside the events.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Status {
    #[serde(flatten)]
    pub session: SessionRow,
    pub queue: Vec<QueuedPrompt>,
    /// Why the queue waits for a person instead of the turn: how the last
    /// turn ended (`cancelled`, `error`, `interrupted`, `expired`). Or
    /// `spending_limit`: it goes on by itself once there is something left to
    /// spend.
    pub held: Option<&'static str>,
    /// ms; the running turn's start.
    pub turn_started_at: Option<i64>,
    /// Set while a terminal has the conversation. Left out here because a
    /// share may not see it: [`socket`] says it to those who may.
    #[serde(skip)]
    pub terminal: Option<TerminalInfo>,
    /// What the engine that has the conversation now can do.
    #[serde(skip)]
    pub capabilities: DriverCaps,
    /// Where else it can go. The owner's business, like `terminal`.
    #[serde(skip)]
    pub reach: ReachStatus,
    /// Sent apart, and only when they change: it is a long list.
    #[serde(skip)]
    pub commands: Arc<Vec<SlashCommand>>,
}

/// What `/remote-control` and `/chrome` have turned on (docs/chat/spec.md
/// §5.8).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ReachStatus {
    /// `None`: off.
    pub remote_control: Option<RemoteStatus>,
    pub chrome: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RemoteStatus {
    /// `connecting`, `on`, or `waiting` for the engine to run again.
    pub state: &'static str,
    pub url: Option<String>,
}

impl Status {
    /// Which side has the conversation: this one, or a terminal.
    pub fn controller(&self) -> &'static str {
        if self.terminal.is_some() {
            "terminal"
        } else {
            "conversation"
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptOutcome {
    Running,
    Queued,
    /// Already accepted under this `client_id`; nothing new was started.
    Duplicate,
    /// A command that Ikenga carried out itself: no turn comes of it.
    Done,
}

/// docs/chat/spec.md §4.2, §7, §10.
#[derive(Debug, Clone)]
pub struct Limits {
    pub processes: usize,
    pub queue: usize,
    pub prompt_bytes: usize,
    pub park_after: Duration,
    pub ask_expires: Duration,
    /// How long an interrupted engine gets to wind down.
    pub cancel_grace: Duration,
    /// Streamed text is gathered for this long before it becomes one event.
    pub coalesce: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            processes: 6,
            queue: 20,
            prompt_bytes: 256 * 1024,
            park_after: Duration::from_secs(10 * 60),
            ask_expires: Duration::from_secs(12 * 60 * 60),
            cancel_grace: Duration::from_secs(10),
            coalesce: Duration::from_millis(60),
        }
    }
}

// ─── the process limit ──────────────────────────────────────────────────────

struct Slot {
    /// `None` while a turn runs.
    idle_since: Option<Instant>,
    /// Weak: holding a place must not keep a session's task alive.
    owner: mpsc::WeakUnboundedSender<Command>,
}

/// Which sessions hold an engine process.
#[derive(Default)]
struct Slots(Mutex<HashMap<String, Slot>>);

impl Slots {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Slot>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Take a place for `id`, parking the longest-idle session if they are
    /// all taken. `Err`: every one of them is in the middle of a turn.
    fn acquire(
        &self,
        id: &str,
        max: usize,
        owner: mpsc::WeakUnboundedSender<Command>,
    ) -> Result<(), HostError> {
        let mut slots = self.lock();
        if !slots.contains_key(id) && slots.len() >= max {
            let idlest = slots
                .iter()
                .filter_map(|(k, s)| s.idle_since.map(|t| (t, k.clone())))
                .min()
                .map(|(_, k)| k);
            let Some(slot) = idlest.and_then(|k| slots.remove(&k)) else {
                return Err(HostError::new(
                    "too_many_running",
                    format!("{max} conversations are already working. Wait for one to finish, or stop one."),
                ));
            };
            if let Some(owner) = slot.owner.upgrade() {
                let _ = owner.send(Command::Park);
            }
        }
        slots.insert(
            id.to_string(),
            Slot {
                idle_since: None,
                owner,
            },
        );
        Ok(())
    }

    /// Mark `id` as working. `false`: its place was given away meanwhile.
    fn busy(&self, id: &str) -> bool {
        match self.lock().get_mut(id) {
            Some(s) => {
                s.idle_since = None;
                true
            }
            None => false,
        }
    }

    fn idle(&self, id: &str) {
        if let Some(s) = self.lock().get_mut(id) {
            s.idle_since = Some(Instant::now());
        }
    }

    fn release(&self, id: &str) {
        self.lock().remove(id);
    }

    /// Take a place only if one is free. `false`: there is none.
    fn take_free(&self, id: &str, max: usize, owner: mpsc::WeakUnboundedSender<Command>) -> bool {
        let mut slots = self.lock();
        if slots.len() >= max {
            return false;
        }
        let slot = Slot {
            idle_since: None,
            owner,
        };
        slots.insert(id.to_string(), slot);
        true
    }
}

// ─── the host ───────────────────────────────────────────────────────────────

/// What a session's task needs from its surroundings.
struct Shared {
    env: ChiEnv,
    limits: Limits,
    slots: Slots,
    drivers: HashMap<&'static str, Arc<dyn Driver>>,
    mirror: Option<Arc<dyn asks::AskMirror>>,
    /// `None`: nothing here can open a terminal.
    terminals: Option<Arc<dyn Terminals>>,
    /// `None`: nothing here keeps track of what is spent.
    spending: Option<Arc<Spending>>,
}

impl Shared {
    fn driver(&self, engine_id: &str) -> Result<Arc<dyn Driver>, HostError> {
        self.drivers.get(engine_id).cloned().ok_or_else(|| {
            HostError::new(
                "unsupported_engine",
                format!("Conversations with \"{engine_id}\" aren't supported yet."),
            )
        })
    }
}

pub struct NewSession {
    pub engine_id: String,
    pub cwd: Option<String>,
    pub project_id: Option<String>,
    pub title: Option<String>,
    pub model: Option<String>,
    /// `None`: the engine's usual one.
    pub effort: Option<String>,
    pub mode: Option<String>,
    /// `None`: the person's default.
    pub account: Option<Account>,
}

impl NewSession {
    /// A mode that answers later asks in advance: as for `set_mode`
    /// (`access::ws::frame_needs`), choosing it needs `approve`.
    pub fn loosens_approvals(&self) -> bool {
        !matches!(self.mode.as_deref(), None | Some("default" | "plan"))
    }

    /// [`skips_everything`].
    pub fn skips_everything(&self) -> bool {
        self.mode.as_deref().is_some_and(skips_everything)
    }
}

pub struct SessionHost {
    shared: Arc<Shared>,
    open: tokio::sync::Mutex<HashMap<String, Arc<SessionHandle>>>,
    closing: AtomicBool,
    searching: tokio::sync::Semaphore,
    /// Held while a conversation is taken over from a terminal, so that two
    /// devices asking for the same one get the same one.
    adopting: tokio::sync::Mutex<()>,
}

impl SessionHost {
    pub(crate) fn new(env: ChiEnv, limits: Limits) -> Self {
        Self::with_mirror(env, limits, None)
    }

    /// Say where terminals are opened. Before the first session.
    pub(crate) fn opening(mut self, terminals: Arc<dyn Terminals>) -> Self {
        match Arc::get_mut(&mut self.shared) {
            Some(shared) => shared.terminals = Some(terminals),
            None => debug_assert!(false, "the host is already in use"),
        }
        self
    }

    /// Keep track of what is spent, and hold what is over a limit. Before the
    /// first session.
    pub(crate) fn spending(mut self, spending: Option<Arc<Spending>>) -> Self {
        match Arc::get_mut(&mut self.shared) {
            Some(shared) => shared.spending = spending,
            None => debug_assert!(false, "the host is already in use"),
        }
        self
    }

    pub(crate) fn with_mirror(
        env: ChiEnv,
        limits: Limits,
        mirror: Option<Arc<dyn asks::AskMirror>>,
    ) -> Self {
        let mut drivers: HashMap<&'static str, Arc<dyn Driver>> = HashMap::new();
        drivers.insert("claude-code", Arc::new(claude::ClaudeDriver));
        drivers.insert("codex", Arc::new(codex::CodexDriver));
        drivers.insert("opencode", Arc::new(opencode::OpenCodeDriver));
        Self {
            shared: Arc::new(Shared {
                env,
                limits,
                slots: Slots::default(),
                drivers,
                mirror,
                terminals: None,
                spending: None,
            }),
            open: Default::default(),
            closing: AtomicBool::new(false),
            searching: tokio::sync::Semaphore::new(search::AT_ONCE),
            adopting: Default::default(),
        }
    }

    /// The models `engine_id` offers in `cwd`. Runs the engine's own command
    /// for it, so ask only when somebody wants to choose.
    pub async fn models(
        &self,
        engine_id: &str,
        cwd: Option<&str>,
        account: Option<Account>,
    ) -> Result<Vec<String>, HostError> {
        let env = &self.shared.env;
        let driver = self.shared.driver(engine_id)?;
        let cwd = env.run_cwd(cwd);
        let models = driver
            .models(env, &cwd, account == Some(Account::Shared))
            .await;
        models.map_err(|e| HostError::new("engine_failed", e))
    }

    /// After a restart: every session whose row says it was working (or had
    /// a process) is opened, which closes what its log left open and marks
    /// it interrupted or parked. Call once, at boot.
    pub async fn recover(&self) {
        let ids = match store::stale_ids(&self.shared.env.db).await {
            Ok(ids) => ids,
            Err(e) => {
                tracing::warn!("session host: {e}");
                return;
            }
        };
        for id in ids {
            if let Err(e) = self.get(&id).await {
                tracing::warn!("session {id} not recovered: {e}");
            }
        }
    }

    /// Create a session. No engine is started until the first prompt.
    pub async fn create(&self, new: NewSession) -> Result<Arc<SessionHandle>, HostError> {
        self.create_with(self.usual(new), None, false).await
    }

    /// Create one for somebody who is writing its first message, and get its
    /// engine ready meanwhile. It is in no list until a device opens it or
    /// the message comes. If neither happens it goes away by itself.
    pub async fn create_ahead(&self, new: NewSession) -> Result<Arc<SessionHandle>, HostError> {
        let session = self.create_with(self.usual(new), None, true).await?;
        session.prepare();
        Ok(session)
    }

    /// One of Claude's that names no model gets the one the person set for it.
    fn usual(&self, mut new: NewSession) -> NewSession {
        if new.engine_id == "claude-code" && new.model.is_none() {
            new.model = claude_start::model(&self.shared.env);
        }
        new
    }

    async fn create_with(
        &self,
        new: NewSession,
        external_id: Option<String>,
        ahead: bool,
    ) -> Result<Arc<SessionHandle>, HostError> {
        let env = &self.shared.env;
        let offered = self.shared.driver(&new.engine_id)?.capabilities();
        let mode = parse_mode(new.mode.as_deref().unwrap_or("default"), offered.modes)?;
        let effort = new.effort.as_deref();
        let effort = effort.map(|e| check_effort(e, offered.efforts)).transpose()?;
        // Never taken from the database, so it is chosen once it is open.
        let skip = mode == AcpSessionMode::BypassPermissions;
        let mode = if skip { Default::default() } else { mode };
        let model = new.model.as_deref().map(check_model).transpose()?;
        let title = new.title.as_deref().map(check_title).transpose()?;
        let cwd = env.run_cwd(new.cwd.as_deref());
        if !Path::new(&cwd).is_dir() {
            return Err(HostError::new(
                "invalid_cwd",
                format!("There is no folder at {cwd}."),
            ));
        }
        let project_id = match new.project_id {
            Some(p) => Some(p),
            None => asks::project_of(&env.db, &cwd).await.map(|(id, _)| id),
        };
        let id = uuid::Uuid::new_v4().to_string();
        let account = self
            .account(&new.engine_id, model.as_deref(), &id, new.account)
            .await?;
        env.ensure_cache_dir().map_err(HostError::internal)?;
        let (log, _, _) = EventLog::open(&env.cache_dir, &id).map_err(HostError::internal)?;
        if external_id.is_some() {
            let name = self.shared.driver(&new.engine_id)?.name();
            log.append(&json!({
                "type": "notice",
                "code": "from_terminal",
                "message": format!(
                    "This began in a terminal. {name} remembers what was said there. It isn't shown here."
                ),
            }))
            .map_err(HostError::internal)?;
        }
        let now = super::chi_exec::now_iso();
        let row = SessionRow {
            id: id.clone(),
            engine_id: new.engine_id,
            title,
            cwd,
            project_id,
            model,
            effort,
            mode: mode.as_acp_id().to_string(),
            state: if external_id.is_some() {
                LiveState::Parked
            } else {
                LiveState::Idle
            },
            error: None,
            started_at: Some(now.clone()),
            last_seen_at: Some(now),
            archived_at: None,
            account,
            shares: Vec::new(),
            external_id,
            log_epoch: Some(log.epoch().to_string()),
        };
        let output = env.run_output_path(&id).to_string_lossy().into_owned();
        let session = if ahead {
            let unlisted = Some(session::Unlisted::new(output, &self.shared.limits));
            let session = session::open(self.shared.clone(), row, unlisted)
                .await
                .map_err(HostError::internal)?;
            self.open.lock().await.insert(id, session.clone());
            session
        } else {
            store::insert(&env.db, &row, &output)
                .await
                .map_err(HostError::internal)?;
            self.get(&id).await?
        };
        if skip {
            session.set_mode(MODE_BYPASS).await?;
        }
        Ok(session)
    }

    /// The account a new conversation uses, or why it can't use `wanted`.
    async fn account(
        &self,
        engine_id: &str,
        model: Option<&str>,
        id: &str,
        wanted: Option<Account>,
    ) -> Result<Option<Account>, HostError> {
        let Some(provider) = ai_account::provider_of(engine_id, model) else {
            return match wanted {
                Some(Account::Shared) => Err(HostError::new(
                    ai_account::CODE,
                    ai_account::cant_share(engine_id),
                )),
                _ => Ok(None),
            };
        };
        let spending = self.shared.spending.as_ref();
        ai_account::resolve(spending, provider, id, spending::seat(), wanted)
            .await
            .map_err(|e| HostError::new(ai_account::CODE, e))
    }

    /// The account a conversation from a terminal began with.
    async fn began_with(
        &self,
        engine_id: &str,
        external_id: &str,
    ) -> Result<Option<Account>, HostError> {
        let spending = self.shared.spending.as_ref();
        let provider = ai_account::provider_of(engine_id, None);
        let Some(provider) = provider.filter(|_| spending.is_some_and(|s| s.has_accounts())) else {
            return Ok(None);
        };
        ai_account::goes_on_with(&self.shared.env.db, provider, external_id)
            .await
            .map_err(HostError::internal)
    }

    /// Continue here what began in a terminal: the conversation with the
    /// engine's own id `external_id`. One that is here already is answered
    /// as it is. `may_use` says whether its folder may be used.
    pub async fn adopt(
        &self,
        engine_id: &str,
        external_id: &str,
        may_use: impl FnOnce(&str) -> Result<(), HostError>,
    ) -> Result<Arc<SessionHandle>, HostError> {
        let env = &self.shared.env;
        let driver = self.shared.driver(engine_id)?;
        let _one_at_a_time = self.adopting.lock().await;
        let known = store::by_external_id(&env.db, engine_id, external_id)
            .await
            .map_err(HostError::internal)?;
        if let Some(id) = known {
            return self.get(&id).await;
        }
        let found = driver
            .find(env, external_id)
            .await
            .map_err(|e| HostError::new("unsupported", e))?
            .ok_or_else(|| {
                let name = driver.name();
                HostError::new("not_found", format!("{name} has no such conversation."))
            })?;
        may_use(&found.cwd)?;
        let procs = terminal::Procs::read().await;
        if !driver.holders(&procs, env, external_id).is_empty() {
            let name = driver.name();
            return Err(HostError::new(
                "terminal_running",
                format!("{name} is still running in the terminal. Leave it there first."),
            ));
        }
        let new = NewSession {
            engine_id: engine_id.to_string(),
            cwd: Some(found.cwd),
            project_id: None,
            // Theirs may be longer than ours can be.
            title: found.title.map(|t| t.chars().take(200).collect()),
            model: None,
            effort: None,
            mode: None,
            account: self.began_with(engine_id, external_id).await?,
        };
        self.create_with(new, Some(external_id.to_string()), false)
            .await
    }

    /// Before a terminal runs `cmd`: when that resumes a conversation of
    /// this host by hand, the host lets go of it, or refuses.
    pub async fn let_go_for(&self, cmd: &[String]) -> Result<(), HostError> {
        let open: Vec<_> = self.open.lock().await.values().cloned().collect();
        for session in open {
            let named = {
                let status = session.status.borrow();
                let id = status.session.external_id.as_deref();
                id.is_some_and(|id| cmd.iter().any(|a| a.contains(id)))
            };
            if named && !session.tx.is_closed() {
                session.call(|reply| Command::LetGo { reply }).await?;
            }
        }
        Ok(())
    }

    /// The session, opening it if this process hasn't yet.
    pub async fn get(&self, id: &str) -> Result<Arc<SessionHandle>, HostError> {
        if !log::safe_id(id) {
            return Err(HostError::not_found());
        }
        let mut open = self.open.lock().await;
        if let Some(h) = open.get(id) {
            // Its task ends when it is deleted. After `shutdown` a new one
            // could start an engine nobody would stop.
            if !h.tx.is_closed() || self.closing.load(Ordering::SeqCst) {
                return Ok(h.clone());
            }
            open.remove(id);
        }
        let row = store::get(&self.shared.env.db, id)
            .await
            .map_err(HostError::internal)?
            .ok_or_else(HostError::not_found)?;
        let handle = session::open(self.shared.clone(), row, None)
            .await
            .map_err(HostError::internal)?;
        open.insert(id.to_string(), handle.clone());
        Ok(handle)
    }

    /// Where the log of a conversation is, for looking at it (`claude_sessions::replay`). Without
    /// opening it: that would put right what an engine left, or begin a new one. `None`: there is
    /// no such conversation.
    pub async fn log_path(&self, id: &str) -> Result<Option<std::path::PathBuf>, HostError> {
        if !log::safe_id(id) {
            return Err(HostError::not_found());
        }
        let row = store::get(&self.shared.env.db, id).await;
        let there = row.map_err(HostError::internal)?.is_some();
        Ok(there.then(|| log::path_in(&self.shared.env.cache_dir, id)))
    }

    /// Remove a session for good: its attachments, log, output and
    /// notifications, then its row. The engine's own transcript stays.
    pub async fn delete(&self, id: &str) -> Result<(), HostError> {
        let session = self.get(id).await?;
        session.call(|reply| Command::Delete { reply }).await
    }

    /// Now and every hour, remove attachments that were never sent. Ends
    /// with the host.
    pub fn keep_tidy(self: &Arc<Self>) {
        const EVERY: Duration = Duration::from_secs(60 * 60);
        // A router built outside a runtime (a test's) has nothing to tidy.
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let host = Arc::downgrade(self);
        rt.spawn(async move {
            while let Some(host) = host.upgrade() {
                host.tidy(log::now_ms()).await;
                drop(host);
                tokio::time::sleep(EVERY).await;
            }
        });
    }

    async fn tidy(&self, now: i64) {
        let cache_dir = &self.shared.env.cache_dir;
        let Ok(folders) = std::fs::read_dir(files::root_of(cache_dir)) else {
            return;
        };
        for id in folders
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
        {
            if !log::safe_id(&id) || !SessionFiles::new(cache_dir, &id).has_stale(now) {
                continue;
            }
            match self.get(&id).await {
                Ok(s) => {
                    let _ = s.call(|reply| Command::Tidy { now, reply }).await;
                }
                // No row (an older database was restored): nobody can send
                // these any more either.
                Err(e) if e.code == "not_found" => {
                    SessionFiles::new(cache_dir, &id).remove_stale(now)
                }
                Err(e) => tracing::warn!("session {id}: files not tidied: {e}"),
            }
        }
    }

    /// Newest activity first.
    pub async fn list(&self, archived: bool, limit: i64) -> Result<Vec<SessionRow>, HostError> {
        store::list(&self.shared.env.db, archived, limit)
            .await
            .map_err(HostError::internal)
    }

    pub fn capabilities(&self, engine_id: &str) -> Option<DriverCaps> {
        self.shared.drivers.get(engine_id).map(|d| d.capabilities())
    }

    /// Stop every engine, recording turns cut short. Bounded.
    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let handles: Vec<_> = self.open.lock().await.values().cloned().collect();
        let stops = handles.iter().map(|h| h.shutdown());
        let _ = tokio::time::timeout(
            Duration::from_secs(8),
            futures_util::future::join_all(stops),
        )
        .await;
    }
}

/// One session, as devices and commands reach it. Cheap to clone the `Arc`;
/// dropping it stops nothing.
pub struct SessionHandle {
    pub id: String,
    /// Fixed for the life of the session: what a share is checked against.
    pub cwd: String,
    pub log: Arc<EventLog>,
    /// Changes after each append; the value is the last sequence number.
    pub head: watch::Receiver<u64>,
    pub status: watch::Receiver<Arc<Status>>,
    files: SessionFiles,
    tx: mpsc::UnboundedSender<Command>,
    devices: Arc<AtomicUsize>,
}

/// Counts one attached device until dropped.
pub struct Attached(Arc<AtomicUsize>);

impl Drop for Attached {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SessionHandle {
    pub fn attached(&self) -> Attached {
        self.devices.fetch_add(1, Ordering::SeqCst);
        let _ = self.tx.send(Command::List);
        Attached(self.devices.clone())
    }

    /// Somebody is likely to write here soon: get the engine ready. Nobody
    /// waits for it, and nobody is told when it can't be.
    pub fn prepare(&self) {
        let _ = self.tx.send(Command::Prepare);
    }

    #[cfg(all(test, unix, feature = "desktop"))]
    pub(crate) fn watchers(&self) -> usize {
        self.devices.load(Ordering::SeqCst)
    }

    /// What `session_get` answers.
    pub fn describe(&self) -> Value {
        let status = self.status.borrow().clone();
        let mut out = json!(*status);
        out["controller"] = json!(status.controller());
        out["epoch"] = json!(self.log.epoch());
        out["lastSeq"] = json!(self.log.last_seq());
        out["capabilities"] = json!(status.capabilities);
        out
    }

    /// What `session_events` answers: the page before `before` (or the
    /// newest), oldest first, as `ctx` would have got it over its socket.
    /// `cwd` is what a share is narrowed by.
    pub fn events_before(
        &self,
        ctx: Option<&AccessCtx>,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Value, HostError> {
        let before = before.map_or(u64::MAX, |b| b.max(0) as u64);
        let events: Vec<Value> = self
            .log
            .read_before(before, limit.clamp(1, 500) as usize)
            .map_err(HostError::internal)?
            .into_iter()
            .map(|l| socket::event_message(ctx, l))
            .collect();
        Ok(json!({ "cwd": self.cwd, "epoch": self.log.epoch(), "events": events }))
    }

    async fn call<T>(
        &self,
        make: impl FnOnce(oneshot::Sender<Result<T, HostError>>) -> Command,
    ) -> Result<T, HostError> {
        let gone = || HostError::new("internal", "The conversation stopped unexpectedly.");
        let (tx, rx) = oneshot::channel();
        self.tx.send(make(tx)).map_err(|_| gone())?;
        rx.await.map_err(|_| gone())?
    }

    /// Whether `text` would let something outside Ikenga into the
    /// conversation, which is for who may approve.
    pub(crate) fn opens_up(&self, text: &str) -> bool {
        self.status.borrow().session.engine_id == "claude-code"
            && claude::own_command(text).is_some()
    }

    pub async fn prompt(
        &self,
        client_id: String,
        content: impl Into<PromptContent>,
        from: Actor,
    ) -> Result<PromptOutcome, HostError> {
        let content = content.into();
        self.call(|reply| Command::Prompt {
            client_id,
            content,
            from,
            reply,
        })
        .await
    }

    /// [`files::Upload::finish`].
    async fn keep_upload(&self, staged: Staged) -> Result<Attachment, HostError> {
        self.call(|reply| Command::Attach { staged, reply }).await
    }

    /// Take back an attachment that no message carries.
    pub async fn remove_attachment(&self, id: &str) -> Result<(), HostError> {
        let id = id.to_string();
        self.call(|reply| Command::Detach { id, reply }).await
    }

    pub async fn unqueue(&self, client_id: String) -> Result<(), HostError> {
        self.call(|reply| Command::Unqueue { client_id, reply })
            .await
    }

    /// Run a held queue. Fine when it isn't held; an error when it is empty.
    pub async fn release_queue(&self) -> Result<(), HostError> {
        self.call(|reply| Command::ReleaseQueue { reply }).await
    }

    /// `false`: nothing was running.
    pub async fn cancel(&self) -> Result<bool, HostError> {
        self.call(|reply| Command::Cancel { reply }).await
    }

    /// Only for the `permission_decide` resolver: an approval has no other
    /// way in.
    pub async fn answer_ask(
        &self,
        request_id: String,
        allow: bool,
        by: Actor,
    ) -> Result<(), HostError> {
        self.call(|reply| Command::AnswerAsk {
            request_id,
            allow,
            by,
            reply,
        })
        .await
    }

    pub async fn answer_question(
        &self,
        request_id: String,
        answers: Map<String, Value>,
        by: Actor,
    ) -> Result<(), HostError> {
        self.call(|reply| Command::AnswerQuestion {
            request_id,
            answers,
            by,
            reply,
        })
        .await
    }

    pub async fn set_model(&self, model: &str) -> Result<(), HostError> {
        let model = check_model(model)?;
        self.call(|reply| Command::SetModel { model, reply }).await
    }

    /// `None`: the engine's usual one.
    pub async fn set_effort(&self, effort: Option<&str>) -> Result<(), HostError> {
        let effort = effort.map(str::to_string);
        self.call(|reply| Command::SetEffort { effort, reply })
            .await
    }

    /// Go on with another engine (docs/chat/spec.md §5.6). Between turns
    /// only. `model`: `None` for the one it starts with by itself.
    pub async fn switch_engine(
        &self,
        engine: &str,
        model: Option<&str>,
        by: Actor,
    ) -> Result<(), HostError> {
        let engine = engine.to_string();
        let model = model.map(check_model).transpose()?;
        self.call(|reply| Command::SwitchEngine {
            engine,
            model,
            by,
            reply,
        })
        .await
    }

    pub async fn set_mode(&self, mode: &str) -> Result<(), HostError> {
        let offered = self.status.borrow().capabilities.modes;
        let mode = parse_mode(mode, offered)?;
        self.call(|reply| Command::SetMode { mode, reply }).await
    }

    pub async fn rename(&self, title: &str) -> Result<(), HostError> {
        let title = check_title(title)?;
        self.call(|reply| Command::Rename { title, reply }).await
    }

    pub async fn archive(&self, archived: bool) -> Result<(), HostError> {
        self.call(|reply| Command::Archive { archived, reply })
            .await
    }

    /// Continue in the engine's own screen (docs/chat/spec.md §8). Asked
    /// again, it answers with the terminal that is already there.
    pub async fn open_terminal(
        &self,
        by: Actor,
        rows: u16,
        cols: u16,
    ) -> Result<TerminalInfo, HostError> {
        self.call(|reply| Command::OpenTerminal {
            by,
            rows,
            cols,
            reply,
        })
        .await
    }

    /// Continue here again. While the engine is running in the terminal that
    /// is refused, unless `end` says to end it.
    pub async fn take_back(&self, end: bool, by: Actor) -> Result<(), HostError> {
        self.call(|reply| Command::TakeBack { end, by, reply })
            .await
    }

    async fn shutdown(&self) {
        let _ = self.call(|reply| Command::Shutdown { reply }).await;
    }
}

fn archived() -> HostError {
    HostError::new(
        "archived",
        "This conversation is archived. Restore it to continue.",
    )
}

// ─── input checks ───────────────────────────────────────────────────────────

/// A mode this engine offers.
fn parse_mode(mode: &str, offered: &[&str]) -> Result<AcpSessionMode, HostError> {
    AcpSessionMode::from_acp_id(mode)
        .filter(|_| offered.contains(&mode))
        .ok_or_else(|| {
            HostError::new(
                "invalid_mode",
                format!("The mode must be one of {}.", offered.join(", ")),
            )
        })
}

/// The mode that asks nothing. Only a person at this computer, or signed in
/// with their password, may choose it (docs/chat/spec.md §6.1): a paired
/// phone in the wrong hands must not be able to switch off what protects from
/// that. Leaving it needs what any change of mode needs.
pub fn skips_everything(mode: &str) -> bool {
    mode == MODE_BYPASS
}

/// Why [`skips_everything`] was refused.
pub fn not_from_here() -> HostError {
    HostError::new(
        "forbidden",
        "Skipping all permissions can't be turned on from a linked device. \
         Do it on the computer that runs Ikenga.",
    )
}

/// One the engine offers: it ends up on a command line.
fn check_effort(effort: &str, offered: &[&str]) -> Result<String, HostError> {
    if offered.contains(&effort) {
        return Ok(effort.to_string());
    }
    Err(HostError::new(
        "invalid_effort",
        "This engine doesn't have that effort.",
    ))
}

/// A model name, never something the engine could read as a flag.
fn check_model(model: &str) -> Result<String, HostError> {
    if schema::is_model_name(model) {
        Ok(model.to_string())
    } else {
        Err(HostError::new("invalid_model", "That isn't a model name."))
    }
}

fn check_title(title: &str) -> Result<String, HostError> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() || title.chars().count() > 200 {
        return Err(HostError::new(
            "invalid_title",
            "A title needs between 1 and 200 characters.",
        ));
    }
    Ok(title)
}
