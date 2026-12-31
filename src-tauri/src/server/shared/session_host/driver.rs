//! What the host needs from an engine (docs/chat/spec.md §5): a process it
//! can prompt, interrupt, answer and stop, reporting through one channel.
//! The host never looks at an engine's own wire format.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::mpsc;

use super::files::Attachment;
use super::terminal::Procs;
use crate::server::shared::acp_mode::AcpSessionMode;
use crate::server::shared::ai_account::Gateway;
use crate::server::shared::chi_exec::ChiEnv;
use crate::server::shared::service_access::GithubPass;
use crate::server::shared::spending::Billing;

/// What an engine can do. The view leaves out a control the engine can't
/// honour, rather than showing it disabled.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DriverCaps {
    pub approvals: bool,
    pub always_allow: bool,
    pub questions: bool,
    pub streaming: bool,
    pub set_model: bool,
    /// How much it can be told to think, least first. Empty: it can't be told.
    pub efforts: &'static [&'static str],
    /// Permission modes on offer.
    pub modes: &'static [&'static str],
    pub images: bool,
    pub history: bool,
    pub open_in_terminal: bool,
}

pub struct StartSpec {
    pub cwd: String,
    pub model: Option<String>,
    /// One of its `efforts`, or `None` for what it does by itself.
    pub effort: Option<String>,
    pub mode: AcpSessionMode,
    /// The engine's own session id, when there is a conversation to continue.
    pub resume: Option<String>,
    /// The session's own attachments: readable without asking, and nothing
    /// else outside its folder is.
    pub attachments_dir: Option<PathBuf>,
    /// What the process may spend before it has to stop. Only for an engine
    /// that [`Driver::has_budget`].
    pub max_budget_usd: Option<f64>,
    /// For a run on a shared key.
    pub gateway: Option<Gateway>,
    /// Its way to GitHub, when that is connected.
    pub github: Option<GithubPass>,
    /// With its way into the person's browser.
    pub chrome: bool,
}

/// A command that Ikenga has to carry out, because the engine only takes it
/// typed in its own screen (docs/chat/spec.md §5.8).
#[derive(Debug, Clone, PartialEq)]
pub enum OwnCommand {
    /// Let the person go on from another device, through the engine's maker.
    RemoteControl { name: Option<String> },
    /// `None`: the other way round from how it is.
    Chrome { on: Option<bool> },
}

/// Something to type after `/`, as the engine lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SlashCommand {
    /// Without the `/`.
    pub name: String,
    pub description: String,
    /// What can follow it: `[name]`.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub hint: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

/// Whether the engine can use the person's browser.
#[derive(Debug, Clone, PartialEq)]
pub enum Browser {
    Connected,
    /// It would, but the browser isn't there yet. `link`: what helps.
    Missing { why: String, link: Option<String> },
    /// Not here, whatever the person does in the browser.
    Unavailable { why: String },
}

/// The engine's own screen, continuing a conversation.
pub struct TerminalStart<'a> {
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub mode: AcpSessionMode,
    pub chrome: bool,
    pub resume: &'a str,
    /// `Terminals::claude_settings`, when the engine asked for them.
    pub settings: Option<&'a Path>,
}

/// A conversation that began outside Ikenga, as the engine knows it.
pub struct Found {
    pub cwd: String,
    pub title: Option<String>,
}

/// How a turn ended, as the engine tells it.
#[derive(Debug, Clone, PartialEq)]
pub enum TurnEnd {
    Done,
    /// The engine stopped because it was told to.
    Interrupted,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum DriverEvent {
    /// The engine named its session (the id a resume needs).
    Session { external_id: String },
    /// Who pays for what it does.
    Billing(Billing),
    /// Conversation content: an ACP `SessionUpdate`, or an Ikenga event.
    Event(Value),
    /// The engine changed its own permission mode (leaving plan mode).
    Mode(AcpSessionMode),
    /// A tool call waiting for a yes or no.
    Ask {
        request_id: String,
        tool: String,
        input: Value,
        tool_call_id: Option<String>,
        /// Also when everything is skipped.
        only_a_person: bool,
    },
    Question {
        request_id: String,
        questions: Value,
        tool_call_id: Option<String>,
    },
    /// The engine no longer wants the answer.
    Withdrawn { request_id: String },
    /// Remote control is on, at this address, or why it isn't.
    Remote(Result<Option<String>, String>),
    /// What a person sent from the other device.
    FromRemote { text: String },
    Browser(Browser),
    /// All there are now, in the engine's own order.
    Commands(Vec<SlashCommand>),
    /// A control the engine refused, e.g. an unknown model.
    ControlFailed { what: &'static str, message: String },
    TurnEnded {
        end: TurnEnd,
        /// The engine's running total for the session, when it keeps one.
        total_cost_usd: Option<f64>,
        usage: Option<Value>,
    },
    /// The process is gone. Nothing follows. `cause` is a classified reason,
    /// never raw engine output.
    Exited { cause: Option<String> },
}

/// Driver events, tagged with the process they came from: a stopped
/// process's last words must not be taken for its successor's.
#[derive(Clone)]
pub struct EventSink {
    pub generation: u64,
    pub tx: mpsc::Sender<(u64, DriverEvent)>,
}

impl EventSink {
    /// Waits when the host is behind, which holds back only this engine's
    /// output pipe. `false`: the host is gone.
    pub async fn send(&self, event: DriverEvent) -> bool {
        self.tx.send((self.generation, event)).await.is_ok()
    }
}

pub(crate) trait Driver: Send + Sync {
    /// What people call it.
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> DriverCaps;
    /// `message`, when it is a command Ikenga carries out for this engine.
    fn own_command(&self, _message: &str) -> Option<OwnCommand> {
        None
    }
    /// Whether the person set the engine to use their browser everywhere.
    fn chrome_by_default(&self, _env: &ChiEnv) -> bool {
        false
    }
    fn start<'a>(
        &'a self,
        env: &'a ChiEnv,
        spec: StartSpec,
        out: EventSink,
    ) -> BoxFuture<'a, Result<Box<dyn LiveEngine>, String>>;
    /// Whether to start it once somebody has the conversation open, not only
    /// with their message (docs/chat/spec.md §4.5).
    fn starts_ahead(&self) -> bool {
        false
    }
    /// The models it can use in `cwd`, as `set_model` takes them. Empty for
    /// an engine that can't say. `shared`: with the key that is shared for it.
    fn models<'a>(
        &'a self,
        _env: &'a ChiEnv,
        _cwd: &'a str,
        _shared: bool,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// The effort of a conversation that has none of its own, where the
    /// person set one for this engine.
    fn usual_effort(&self, _env: &ChiEnv) -> Option<String> {
        None
    }
    /// Whether it can be told what it may spend. Any other engine is only
    /// held between turns: a turn of its can end past the limit.
    fn has_budget(&self) -> bool {
        false
    }
    /// Whose models `model` is one of: `anthropic`, `openai`, …
    fn provider(&self, model: Option<&str>) -> String;
    /// Who will pay in `cwd`, before it has run there.
    fn billing<'a>(&'a self, _env: &'a ChiEnv, _cwd: &'a str) -> BoxFuture<'a, Billing> {
        Box::pin(async { Billing::Unknown })
    }
    /// End a process of an earlier server, by its recorded pid. It may be
    /// long gone and the pid another program's, so only one that is
    /// recognisably this engine is touched.
    fn end_leftover(&self, pid: u32) -> BoxFuture<'_, ()>;

    // The terminal side (docs/chat/spec.md §8), for an engine whose
    // capabilities say `open_in_terminal`.

    /// Whether it takes `Terminals::claude_settings`.
    fn reports_to_ikenga(&self) -> bool {
        false
    }
    /// The command that opens a conversation in the engine's own screen.
    fn terminal_command<'a>(
        &'a self,
        _env: &'a ChiEnv,
        _start: TerminalStart<'a>,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async { Err(format!("{} can't be opened in a terminal.", self.name())) })
    }
    /// The processes that have the conversation `external_id` open, the
    /// host's own included.
    fn holders(&self, procs: &Procs, _env: &ChiEnv, external_id: &str) -> HashSet<u32>;
    /// Look up a conversation that began in a terminal. `Err`: this engine
    /// can't say.
    fn find<'a>(
        &'a self,
        _env: &'a ChiEnv,
        _external_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<Found>, String>> {
        Box::pin(async {
            Err(format!(
                "Conversations {} began in a terminal can't be continued here.",
                self.name()
            ))
        })
    }
}

/// A running engine process. Nothing here waits on the engine: every message
/// is queued to its input, so the host can't deadlock against a full pipe.
pub trait LiveEngine: Send + Sync {
    fn pid(&self) -> Option<u32>;
    /// Reads the attachments first, hence the future.
    fn prompt<'a>(
        &'a self,
        text: &'a str,
        attachments: &'a [Attachment],
    ) -> BoxFuture<'a, Result<(), String>>;
    /// `path` as this engine finds it.
    fn path(&self, path: &Path) -> String {
        path.display().to_string()
    }
    fn interrupt(&self) -> Result<(), String>;
    fn answer_ask(&self, request_id: &str, allow: bool, reason: &str) -> Result<(), String>;
    fn answer_question(&self, request_id: &str, answers: &Map<String, Value>)
        -> Result<(), String>;
    fn set_model(&self, model: &str) -> Result<(), String>;
    /// `None`: what it does by itself. Only for an engine with `efforts`.
    fn set_effort(&self, _effort: Option<&str>) -> Result<(), String> {
        Ok(())
    }
    fn set_mode(&self, mode: AcpSessionMode) -> Result<(), String>;
    /// Answered with [`DriverEvent::Remote`] when `on`.
    fn set_remote(&self, _on: bool, _name: Option<&str>) -> Result<(), String> {
        Err("not supported".to_string())
    }
    /// Answered with [`DriverEvent::Browser`].
    fn look_for_browser(&self) -> Result<(), String> {
        Err("not supported".to_string())
    }
    /// End the process: politely (close its input, wait) unless `now`.
    /// Returns once it is gone.
    fn stop(&self, now: bool) -> BoxFuture<'_, ()>;
}
