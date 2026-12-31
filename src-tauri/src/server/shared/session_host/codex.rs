//! The Codex driver: the person's own `codex`, signed in by them, run as
//! `codex app-server`: JSON-RPC, a line each, over its input and output.
//! Ikenga never sees, stores or forwards their credentials.
//!
//! * [`wire`] — what it says as driver events.
//! * [`policy`] — what it may do without asking, and what needs a person.
//! * [`gate`] — the hook that makes it ask before every tool call.

mod gate;
mod policy;
mod wire;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, watch, Notify};

use self::gate::{Gate, Installed, Waiting};
use self::policy::{Place, Verdict};
use self::wire::{Call, Out, Request, Shape, Translator};
use super::claude::{clip, engine_path, lock, CLOSE_GRACE, KILL_GRACE};
use super::driver::{
    Driver, DriverCaps, DriverEvent, EventSink, LiveEngine, StartSpec, TerminalStart,
};
use super::files::Attachment;
use super::opencode::{self, end_group};
use super::terminal::Procs;
use crate::executor::PipedOpts;
use crate::server::shared::acp_mode::AcpSessionMode;
use crate::server::shared::chi_exec::{self, ChiEnv, EngineLaunch, StderrTail, ENGINE_PIPED_OPTS};
use crate::server::shared::chi_liveness::{probe_pid, PidProbe};
use crate::server::shared::chi_runner;
use crate::server::shared::service_access::GithubPass;
use crate::server::shared::spending::Billing;

/// How long it gets to come up: the first start in WSL boots the VM.
const START_WAIT: Duration = Duration::from_secs(60);
const CALL_WAIT: Duration = Duration::from_secs(30);
/// Its list can come from the network. Without it any model is taken.
const MODELS_WAIT: Duration = Duration::from_secs(5);
/// Who pays is asked before a turn may start. Without an answer it counts as
/// not known.
const BILLING_WAIT: Duration = Duration::from_secs(10);
/// How long ending what a stopped turn left running may hold up its end.
const CLEAN_WAIT: Duration = Duration::from_secs(2);

/// What a conversation depends on. Codex doesn't start with a setting it
/// doesn't know, so one too old for these is never run without them.
const REQUIRED: &[&str] = &[
    "features.hooks=true",
    // A program in a terminal can be typed into, and Codex doesn't ask before
    // it does: one `bash` allowed would be every command allowed.
    "features.unified_exec_tty=false",
];
/// What it can do without.
const WANTED: &[&str] = &[
    // Codex calls it "under development"; its models can't ask without it.
    "features.default_mode_request_user_input=true",
    // It would start turns of its own.
    "features.goals=false",
];

/// The ones that are only about thinking. A model can have fewer, and is asked.
const EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

const NOT_WAITING: &str = "Codex is no longer waiting for this answer";
const NOT_RUNNING: &str = "Codex is no longer running";
const REFUSED: &str = "The person refused this.";

pub(crate) struct CodexDriver;

impl Driver for CodexDriver {
    fn provider(&self, _model: Option<&str>) -> String {
        "openai".into()
    }

    fn name(&self) -> &'static str {
        "Codex"
    }

    fn capabilities(&self) -> DriverCaps {
        DriverCaps {
            approvals: true,
            // Its own lasts for a session, or for everything everywhere.
            always_allow: false,
            questions: true,
            streaming: true,
            set_model: true,
            efforts: EFFORTS,
            modes: &["plan", "default", "auto", "bypassPermissions"],
            images: true,
            history: false,
            open_in_terminal: true,
        }
    }

    fn start<'a>(
        &'a self,
        env: &'a ChiEnv,
        spec: StartSpec,
        out: EventSink,
    ) -> BoxFuture<'a, Result<Box<dyn LiveEngine>, String>> {
        Box::pin(async move {
            chi_exec::guard_identity()?;
            let resolver = env.reporting_resolver();
            let launch = chi_exec::resolve_engine("codex", &resolver, &spec.cwd).await?;
            not_on_windows(&launch)?;
            let gate = Gate::new()?;
            let server = asking_server(&launch, &spec, &gate).await?;
            let pgid = server.pid;
            match CodexProcess::run(server, gate, spec, &launch, out).await {
                Ok(engine) => Ok(Box::new(engine) as Box<dyn LiveEngine>),
                Err(e) => {
                    end_group(pgid).await;
                    Err(e)
                }
            }
        })
    }

    fn models<'a>(
        &'a self,
        env: &'a ChiEnv,
        cwd: &'a str,
        _shared: bool,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            chi_exec::guard_identity()?;
            let launch = chi_exec::resolve_engine("codex", &env.reporting_resolver(), cwd).await?;
            let server = Server::start(&launch, cwd, None, &[]).await?;
            let models = models(&server.rpc, false).await;
            server.end().await;
            match models {
                Ok(models) if !models.is_empty() => Ok(models.into_iter().map(|(m, _)| m).collect()),
                Ok(_) => Err("Codex didn't list its models.".to_string()),
                Err(e) => Err(format!("Codex didn't list its models: {e}")),
            }
        })
    }

    fn billing<'a>(&'a self, env: &'a ChiEnv, cwd: &'a str) -> BoxFuture<'a, Billing> {
        Box::pin(billing(env, cwd))
    }

    fn end_leftover(&self, pid: u32) -> BoxFuture<'_, ()> {
        // Linux sees the whole command line, others only the program's path.
        let mark = if cfg!(target_os = "linux") {
            gate::FOLDER
        } else {
            "codex"
        };
        Box::pin(async move {
            if probe_pid(pid, mark) == PidProbe::Ours && chi_runner::pid_owned_by_us(pid) {
                tracing::info!("codex session: ending pid {pid}, left by a server that stopped");
                end_group(Some(pid)).await;
            }
        })
    }

    fn terminal_command<'a>(
        &'a self,
        env: &'a ChiEnv,
        start: TerminalStart<'a>,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let launch =
                chi_exec::resolve_engine("codex", &env.reporting_resolver(), start.cwd).await?;
            // It couldn't come back here.
            not_on_windows(&launch)?;
            let args = terminal_args(start.resume, start.model, start.effort);
            Ok(chi_exec::terminal_argv(&launch, &args, start.cwd))
        })
    }

    /// The host's own server isn't among them: nothing on its command line
    /// says which conversation it has.
    fn holders(&self, procs: &Procs, _env: &ChiEnv, external_id: &str) -> HashSet<u32> {
        procs.resuming("codex", external_id)
    }
}

fn not_on_windows(launch: &EngineLaunch) -> Result<(), String> {
    if cfg!(windows) && matches!(launch, EngineLaunch::Native(_)) {
        return Err(
            "Conversations with Codex don't work on Windows itself yet. \
                    Install Codex in WSL, or use it in a terminal."
                .to_string(),
        );
    }
    Ok(())
}

/// Codex's own screen has nothing as strict as the gate: "ask about
/// everything" can't be set there any more. This is the strictest it takes,
/// in every mode, whatever the person's or the project's settings say:
/// nothing it runs can write or reach the network until they allow it.
fn terminal_args(resume: &str, model: Option<&str>, effort: Option<&str>) -> Vec<String> {
    let mut args = [
        "resume",
        resume,
        "--sandbox",
        "read-only",
        "--ask-for-approval",
        "on-request",
        // A person answers, not a model.
        "-c",
        "approvals_reviewer=\"user\"",
        // Its background server would go on with the conversation after the
        // terminal has closed.
        "--no-daemon",
    ]
    .map(str::to_string)
    .to_vec();
    if let Some(m) = model {
        args.extend(["--model".to_string(), m.to_string()]);
    }
    if let Some(e) = effort {
        args.extend(["-c".to_string(), format!("model_reasoning_effort=\"{e}\"")]);
    }
    args
}

// ─── its process ────────────────────────────────────────────────────────────

type Reply = Result<Value, String>;

/// The way in. Closed when the last one is dropped.
#[derive(Clone)]
struct Rpc {
    input: mpsc::UnboundedSender<String>,
    open: Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>,
    next: Arc<AtomicU64>,
}

impl Rpc {
    fn say(&self, v: &Value) -> Result<(), String> {
        let mut line = v.to_string();
        line.push('\n');
        self.input.send(line).map_err(|_| NOT_RUNNING.to_string())
    }

    async fn call(&self, method: &str, params: Value) -> Reply {
        self.call_within(CALL_WAIT, method, params).await
    }

    async fn call_within(&self, wait: Duration, method: &str, params: Value) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        lock(&self.open).insert(id, tx);
        self.say(&json!({ "id": id, "method": method, "params": params }))?;
        match tokio::time::timeout(wait, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(NOT_RUNNING.to_string()),
            Err(_) => {
                lock(&self.open).remove(&id);
                Err("Codex didn't answer.".to_string())
            }
        }
    }

    /// A call nobody waits for. Sent now, so two of them keep their order.
    fn tell(&self, method: &str, params: Value) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let _ = self.say(&json!({ "id": id, "method": method, "params": params }));
    }

    /// Say that `thread` waits for something outside Codex, or no longer. A
    /// script gives up on its call after half a minute otherwise, and the
    /// model goes on without it, before a person has had time to answer.
    fn waits(&self, thread: &str, waits: bool) {
        let method = if waits {
            "thread/increment_elicitation"
        } else {
            "thread/decrement_elicitation"
        };
        self.tell(method, json!({ "threadId": thread }));
    }

    fn answer(&self, id: &Value, result: Value) -> Result<(), String> {
        self.say(&json!({ "id": id, "result": result }))
    }

    fn refuse(&self, id: &Value) {
        let error = json!({ "code": -32601, "message": "Ikenga doesn't support this request." });
        let _ = self.say(&json!({ "id": id, "error": error }));
    }

    /// A reply to one of ours.
    fn replied(&self, v: &Value) {
        let waiting = v["id"].as_u64().and_then(|id| lock(&self.open).remove(&id));
        let Some(waiting) = waiting else { return };
        let _ = waiting.send(match v.get("error") {
            Some(e) => Err(clip(e["message"].as_str().unwrap_or("Codex refused"))
                .0
                .into()),
            None => Ok(v["result"].clone()),
        });
    }
}

struct Server {
    child: Child,
    pid: Option<u32>,
    rpc: Rpc,
    /// What it says of its own accord.
    said: mpsc::UnboundedReceiver<Value>,
    stderr: StderrTail,
}

impl Server {
    async fn end(mut self) {
        let _ = tokio::join!(end_group(self.pid), self.child.wait());
    }

    async fn start(
        launch: &EngineLaunch,
        cwd: &str,
        run: Option<(&Gate, &StartSpec)>,
        settings: &[String],
    ) -> Result<Self, String> {
        let mut args = vec!["app-server".to_string()];
        for s in settings {
            args.extend(["-c".to_string(), s.clone()]);
        }
        let mut cmd = chi_exec::engine_command(launch, &args, cwd, true);
        if let Some((gate, spec)) = run {
            let in_wsl = matches!(launch, EngineLaunch::Wsl { .. });
            if in_wsl {
                let mut names: Vec<String> = std::env::var("WSLENV").into_iter().collect();
                names.push(gate::FOLDER.to_string());
                cmd.env("WSLENV", names.join(":"));
            }
            cmd.env(gate::FOLDER, engine_path(gate.dir(), in_wsl));
            if let Some(gateway) = &spec.gateway {
                gateway.set(&mut cmd);
            }
            if let Some(github) = &spec.github {
                github.set(&mut cmd);
            }
        }
        // Its own process group, so stopping it reaches the commands it
        // started; killed with this process if that is ever dropped.
        let opts = PipedOpts {
            kill_on_drop: true,
            new_process_group: true,
            ..ENGINE_PIPED_OPTS
        };
        let (child, mut stdin, stdout, stderr) = chi_exec::spawn_engine_child_with(cmd, opts)?;
        let stderr = chi_exec::log_stderr("codex", stderr);
        let (input, mut lines) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = lines.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
        let rpc = Rpc {
            input,
            open: Default::default(),
            next: Arc::new(AtomicU64::new(1)),
        };
        let (tell, said) = mpsc::unbounded_channel();
        // Weak, so that reading doesn't keep its input open.
        let (open, input) = (rpc.open.clone(), rpc.input.downgrade());
        let next = rpc.next.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    // Not logged: it is engine output, which can hold anything.
                    tracing::debug!("codex session: a non-JSON line was ignored");
                    continue;
                };
                if v.get("method").is_some() {
                    if tell.send(v).is_err() {
                        break;
                    }
                } else if let Some(input) = input.upgrade() {
                    let (open, next) = (open.clone(), next.clone());
                    Rpc { input, open, next }.replied(&v);
                }
            }
            // Nobody is going to answer these.
            lock(&open).clear();
        });
        let pid = child.id();
        let mut server = Self {
            child,
            pid,
            rpc,
            said,
            stderr,
        };
        let hello = json!({
            "clientInfo": {
                "name": "ikenga", "title": "Ikenga", "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": { "experimentalApi": true },
        });
        let up = tokio::select! {
            up = server.rpc.call_within(START_WAIT, "initialize", hello) => up,
            _ = server.child.wait() => Err(NOT_RUNNING.to_string()),
        };
        if up.is_err() {
            let _ = tokio::join!(end_group(pid), server.child.wait());
            return Err(match server.stderr.cause().await {
                Some(cause) => format!("Codex didn't start: {cause}"),
                None => "Codex didn't start. It may be too old for this: update it, or run \
                         codex in a terminal to see why."
                    .to_string(),
            });
        }
        server
            .rpc
            .say(&json!({ "method": "initialized", "params": {} }))?;
        Ok(server)
    }
}

/// The gate's key and hash, once Codex has said them: they depend on its
/// version alone.
static TRUSTED: Mutex<Option<(String, String)>> = Mutex::new(None);

/// A Codex that asks Ikenga before every tool call, or none at all.
async fn asking_server(
    launch: &EngineLaunch,
    spec: &StartSpec,
    gate: &Gate,
) -> Result<Server, String> {
    let cwd = spec.cwd.as_str();
    let mut trusted = lock(&TRUSTED).clone();
    let mut wanted = WANTED;
    let mut tried = HashSet::new();
    loop {
        let mut settings = vec![gate::config(trusted.as_ref())];
        settings.extend(REQUIRED.iter().chain(wanted).map(|s| s.to_string()));
        let server = match Server::start(launch, cwd, Some((gate, spec)), &settings).await {
            Ok(server) => server,
            Err(_) if !wanted.is_empty() => {
                wanted = &[];
                continue;
            }
            Err(e) => return Err(e),
        };
        match is_guarded(&server.rpc, &engine_cwd(launch, cwd)).await {
            Ok(Installed::Yes) => return Ok(server),
            Ok(Installed::Needs(hash)) if tried.insert(hash.clone()) => {
                server.end().await;
                *lock(&TRUSTED) = Some(hash.clone());
                trusted = Some(hash);
            }
            Ok(_) => {
                server.end().await;
                return Err(
                    "Codex's settings on this computer don't let Ikenga approve what it \
                     does, so it wasn't started."
                        .to_string(),
                );
            }
            Err(e) => {
                server.end().await;
                return Err(e);
            }
        }
    }
}

fn engine_cwd(launch: &EngineLaunch, cwd: &str) -> String {
    let in_wsl = matches!(launch, EngineLaunch::Wsl { .. });
    engine_path(std::path::Path::new(cwd), in_wsl)
}

/// Whether the gate is in place and what it depends on is as we set it. An
/// organisation's own rules can overrule us.
async fn is_guarded(rpc: &Rpc, cwd: &str) -> Result<Installed, String> {
    let features = everything(rpc, "experimentalFeature/list", json!({}), CALL_WAIT).await?;
    let as_set = REQUIRED.iter().all(|setting| {
        let setting = setting.strip_prefix("features.").unwrap_or(setting);
        let (name, on) = setting.split_once('=').unwrap_or((setting, "true"));
        features
            .iter()
            .any(|f| f["name"] == name && f["enabled"] == (on == "true"))
    });
    if !as_set {
        return Ok(Installed::No);
    }
    let hooks = rpc.call("hooks/list", json!({ "cwds": [cwd] })).await?;
    Ok(gate::installed(&hooks))
}

/// All pages of a list.
async fn everything(
    rpc: &Rpc,
    method: &str,
    mut params: Value,
    wait: Duration,
) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    // As good as endless, but not quite.
    for _ in 0..100 {
        let page = rpc.call_within(wait, method, params.clone()).await?;
        all.extend(page["data"].as_array().cloned().unwrap_or_default());
        match page["nextCursor"].as_str() {
            Some(next) => params["cursor"] = json!(next),
            None => break,
        }
    }
    Ok(all)
}

/// Its models, and the efforts each takes.
async fn models(rpc: &Rpc, hidden: bool) -> Result<Vec<(String, Vec<String>)>, String> {
    let wait = if hidden { MODELS_WAIT } else { START_WAIT };
    let params = json!({ "includeHidden": hidden });
    let all = everything(rpc, "model/list", params, wait).await?;
    let known = all.iter().filter_map(|m| {
        let name = m["model"].as_str()?;
        super::check_model(name).ok()?;
        let efforts = m["supportedReasoningEfforts"].as_array();
        let efforts = efforts.into_iter().flatten();
        let efforts = efforts.filter_map(|e| Some(e["reasoningEffort"].as_str()?.to_string()));
        Some((name.to_string(), efforts.collect()))
    });
    Ok(known.collect())
}

/// Codex's own word for how it is signed in. No key or token is in it.
pub(crate) async fn billing(env: &ChiEnv, cwd: &str) -> Billing {
    let ask = async {
        chi_exec::guard_identity().ok()?;
        let launch = chi_exec::resolve_engine("codex", &env.reporting_resolver(), cwd).await;
        let server = Server::start(&launch.ok()?, cwd, None, &[])
            .await
            .ok()?;
        let billing = account(&server.rpc).await;
        server.end().await;
        Some(billing)
    };
    let said = tokio::time::timeout(BILLING_WAIT, ask).await;
    said.ok().flatten().unwrap_or(Billing::Unknown)
}

async fn account(rpc: &Rpc) -> Billing {
    match rpc
        .call_within(MODELS_WAIT, "account/read", json!({}))
        .await
    {
        Ok(said) => billing_of(&said),
        Err(_) => Billing::Unknown,
    }
}

/// Only a plan that one person has for themselves is their own. A company's
/// can be charged by use, and so can whatever has a name we don't know.
fn billing_of(said: &Value) -> Billing {
    let account = &said["account"];
    match account["type"].as_str() {
        Some("apiKey") => Billing::Key,
        Some("chatgpt") if said["requiresOpenaiAuth"] == true => {
            match account["planType"].as_str() {
                Some("free" | "go" | "plus" | "pro" | "prolite" | "promax") => Billing::OwnSignIn,
                _ => Billing::Unknown,
            }
        }
        _ => Billing::Unknown,
    }
}

// ─── a conversation ─────────────────────────────────────────────────────────

/// What waits for a person, and how it is answered.
enum Open {
    Gate { ticket: String, call: Call },
    Native { id: Value, shape: Shape, call: Call },
    Question { id: Value, asked: Value },
}

impl Open {
    fn rpc_id(&self) -> Option<&Value> {
        match self {
            Self::Gate { .. } => None,
            Self::Native { id, .. } | Self::Question { id, .. } => Some(id),
        }
    }
}

/// What the person's side and what Codex says both look at.
struct Shared {
    mode: AcpSessionMode,
    model: Option<String>,
    /// `None`: what it would use by itself.
    effort: Option<String>,
    translator: Translator,
    open: HashMap<String, Open>,
    /// Calls a person allowed, as they saw them. Codex asks again for most,
    /// by itself, after the gate.
    allowed: HashMap<String, Call>,
    /// Calls that came past the gate. One that didn't has got round it.
    passed: HashSet<String>,
    /// Calls held at the gate → the thread that was told to wait.
    held: HashMap<String, String>,
    asked: u64,
}

enum Job {
    Prompt(Value),
    PromptFailed(String),
    /// Something to tell the host, in its turn.
    Tell(Vec<Out>),
}

struct CodexProcess {
    shared: Arc<Mutex<Shared>>,
    gate: Arc<Gate>,
    rpc: Mutex<Option<Rpc>>,
    jobs: mpsc::UnboundedSender<Job>,
    pid: Option<u32>,
    in_wsl: bool,
    thread: String,
    /// What Codex would use by itself.
    model: String,
    effort: Value,
    /// What it has, and the efforts each takes. Empty: it didn't say.
    models: HashMap<String, Vec<String>>,
    stopping: Arc<Notify>,
    exited: watch::Receiver<bool>,
}

/// It asks about everything it can ask about. The gate comes before that,
/// for what it can't.
fn asking() -> Value {
    json!({ "approvalPolicy": "untrusted", "approvalsReviewer": "user" })
}

impl CodexProcess {
    async fn run(
        server: Server,
        gate: Gate,
        spec: StartSpec,
        launch: &EngineLaunch,
        out: EventSink,
    ) -> Result<Self, String> {
        let Server {
            child,
            pid,
            rpc,
            said,
            stderr,
        } = server;
        let in_wsl = matches!(launch, EngineLaunch::Wsl { .. });
        let mut place = Place {
            cwd: engine_cwd(launch, &spec.cwd),
            attachments: spec
                .attachments_dir
                .as_deref()
                .map(|dir| engine_path(dir, in_wsl)),
        };
        // Read-only here, whatever a turn may do: a thread that starts with
        // more makes Codex mark the project as trusted in the person's own
        // settings, which then lets the project's settings in.
        let mut params = asking();
        params["cwd"] = json!(place.cwd);
        params["sandbox"] = json!("read-only");
        let begun = async {
            match &spec.resume {
                None => rpc.call("thread/start", params).await.map(Some),
                Some(id) if uuid::Uuid::parse_str(id).is_err() => Ok(None),
                Some(id) => {
                    params["threadId"] = json!(id);
                    params["excludeTurns"] = json!(true);
                    match rpc.call("thread/resume", params).await {
                        Err(e) if e.contains("no rollout found") => Ok(None),
                        other => other.map(Some),
                    }
                }
            }
        };
        let (begun, known, billing) = tokio::join!(begun, models(&rpc, true), account(&rpc));
        let begun = begun?;
        let thread = begun
            .as_ref()
            .and_then(|b| b["thread"]["id"].as_str())
            .unwrap_or_default()
            .to_string();
        if let Some(b) = &begun {
            let ours = asking();
            let kept = ["approvalPolicy", "approvalsReviewer"]
                .iter()
                .all(|k| b[*k] == ours[*k]);
            if thread.is_empty() || !kept {
                return Err(
                    "Codex's settings on this computer don't let it ask before it \
                            acts, so it wasn't started."
                        .to_string(),
                );
            }
        }
        let field = |k: &str| begun.as_ref().map_or(Value::Null, |b| b[k].clone());
        // As Codex writes it: a folder can have more than one path.
        if let Some(cwd) = field("cwd").as_str() {
            place.cwd = cwd.to_string();
        }
        let model = field("model").as_str().unwrap_or_default().to_string();
        let mut models: HashMap<String, Vec<String>> =
            known.unwrap_or_default().into_iter().collect();
        if !models.is_empty() {
            models.entry(model.clone()).or_default();
        }
        let shared = Arc::new(Mutex::new(Shared {
            mode: spec.mode,
            model: spec.model,
            effort: spec.effort,
            translator: Translator::new(&thread, &place.cwd),
            open: HashMap::new(),
            allowed: HashMap::new(),
            passed: HashSet::new(),
            held: HashMap::new(),
            asked: 0,
        }));
        let gate = Arc::new(gate);
        let (jobs, queue) = mpsc::unbounded_channel();
        let (exited_tx, exited) = watch::channel(false);
        let stopping = Arc::new(Notify::new());
        let process = Self {
            shared: shared.clone(),
            gate: gate.clone(),
            rpc: Mutex::new(Some(rpc.clone())),
            jobs: jobs.clone(),
            pid,
            in_wsl,
            thread: thread.clone(),
            model,
            effort: field("reasoningEffort"),
            models,
            stopping: stopping.clone(),
            exited,
        };
        let conversation = Conversation {
            thread: thread.clone(),
            shared,
            gate,
            rpc,
            jobs: jobs.downgrade(),
            place,
            out: out.clone(),
            // Its request ids start again with every process, ours may not.
            tag: uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
        };
        tokio::spawn(async move {
            // The one to go on with is gone: the host is told the way it
            // expects, by an end without a name.
            let missing = begun.is_none();
            let mut child = child;
            let mut cause = None;
            if missing {
                cause = Some("Codex no longer has it".to_string());
            } else if out
                .send(DriverEvent::Session {
                    external_id: thread,
                })
                .await
                && out.send(DriverEvent::Billing(billing)).await
            {
                cause = conversation.hold(said, queue, &mut child, &stopping).await;
            }
            // Its input closes with this.
            drop(conversation);
            // Collected as it ends: until then its group isn't empty.
            let (_, ended) = tokio::join!(
                end_group(pid),
                tokio::time::timeout(CLOSE_GRACE + KILL_GRACE, child.wait())
            );
            if ended.is_err() {
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
            if cause.is_none() {
                cause = stderr.cause().await;
            }
            let _ = exited_tx.send(true);
            out.send(DriverEvent::Exited { cause }).await;
        });
        // It may have been chosen before Codex could be asked.
        let _ = process.check_effort();
        Ok(process)
    }

    fn job(&self, job: Job) -> Result<(), String> {
        if *self.exited.borrow() {
            return Err(NOT_RUNNING.to_string());
        }
        self.jobs.send(job).map_err(|_| NOT_RUNNING.to_string())
    }

    /// Whether `model` can be told `effort`. One that Codex says nothing
    /// about isn't kept from it.
    fn takes(&self, model: &str, effort: &str) -> bool {
        match self.models.get(model) {
            Some(known) if !known.is_empty() => known.iter().any(|e| e == effort),
            _ => true,
        }
    }

    /// Say so when the model doesn't have the effort that was chosen, and
    /// forget that.
    fn check_effort(&self) -> Result<(), String> {
        let mut s = lock(&self.shared);
        let model = s.model.clone().unwrap_or_else(|| self.model.clone());
        let refused = match &s.effort {
            Some(e) if !self.takes(&model, e) => e.clone(),
            _ => return Ok(()),
        };
        s.effort = None;
        drop(s);
        self.job(Job::Tell(vec![Out::Event(DriverEvent::ControlFailed {
            what: "effort",
            message: format!("{model} doesn't have the effort \"{refused}\"."),
        })]))
    }

    fn rpc(&self) -> Result<Rpc, String> {
        lock(&self.rpc).clone().ok_or_else(|| NOT_RUNNING.into())
    }
}

/// The side that listens to Codex.
struct Conversation {
    thread: String,
    shared: Arc<Mutex<Shared>>,
    gate: Arc<Gate>,
    rpc: Rpc,
    jobs: mpsc::WeakUnboundedSender<Job>,
    place: Place,
    out: EventSink,
    tag: String,
}

impl Conversation {
    /// Until either side ends it. `Some`: why, when it had to be ended.
    async fn hold(
        &self,
        mut said: mpsc::UnboundedReceiver<Value>,
        mut queue: mpsc::UnboundedReceiver<Job>,
        child: &mut Child,
        stopping: &Notify,
    ) -> Option<String> {
        loop {
            let busy = lock(&self.shared).translator.is_busy();
            let look = Duration::from_millis(if busy { 40 } else { 400 });
            let steps = tokio::select! {
                v = said.recv() => match v {
                    Some(v) => match self.said(&v) {
                        Ok(steps) => steps,
                        Err(why) => return Some(why),
                    },
                    None => return None,
                },
                job = queue.recv() => match job {
                    Some(job) => self.job(job),
                    None => return None,
                },
                _ = tokio::time::sleep(look) => Vec::new(),
                _ = child.wait() => return None,
                _ = stopping.notified() => return None,
            };
            if !self.tell(steps).await {
                return None;
            }
            for waiting in self.gate.arrivals() {
                let steps = self.arrived(waiting);
                if !self.tell(steps).await {
                    return None;
                }
            }
        }
    }

    /// `false`: the host is gone.
    async fn tell(&self, steps: Vec<Out>) -> bool {
        for step in steps {
            match step {
                Out::Stop { thread, turn } => self.interrupt(&thread, &turn),
                Out::Event(event) => {
                    if matches!(event, DriverEvent::TurnEnded { .. }) {
                        self.over().await;
                    }
                    if !self.out.send(event).await {
                        return false;
                    }
                }
            }
        }
        true
    }

    /// The turn is over: nothing of it goes on, and nothing of it counts for
    /// the next one.
    async fn over(&self) {
        let cut_short = {
            let mut s = lock(&self.shared);
            s.open.clear();
            s.allowed.clear();
            s.passed.clear();
            for (_, thread) in s.held.drain() {
                self.rpc.waits(&thread, false);
            }
            s.translator.take_cut_short()
        };
        let Some((calls, threads)) = cut_short else {
            return;
        };
        let end = async {
            for thread in threads {
                let params = json!({ "threadId": thread });
                let method = "thread/backgroundTerminals/list";
                let running = everything(&self.rpc, method, params, CLEAN_WAIT).await;
                for t in running.unwrap_or_default() {
                    if !t["itemId"].as_str().is_some_and(|id| calls.contains(id)) {
                        continue;
                    }
                    let params = json!({ "threadId": thread, "processId": t["processId"] });
                    let method = "thread/backgroundTerminals/terminate";
                    if let Err(e) = self.rpc.call(method, params).await {
                        tracing::warn!("codex session: a command is still running: {e}");
                    }
                }
            }
        };
        if tokio::time::timeout(CLEAN_WAIT, end).await.is_err() {
            tracing::warn!("codex session: commands of a stopped turn may still be running");
        }
    }

    fn interrupt(&self, thread: &str, turn: &str) {
        interrupt(&self.rpc, thread, turn);
    }

    fn job(&self, job: Job) -> Vec<Out> {
        match job {
            Job::Tell(steps) => steps,
            Job::PromptFailed(why) => lock(&self.shared).translator.prompt_failed(&why),
            Job::Prompt(params) => {
                lock(&self.shared).translator.prompted();
                let (rpc, jobs) = (self.rpc.clone(), self.jobs.clone());
                tokio::spawn(async move {
                    if let Err(e) = rpc.call("turn/start", params).await {
                        if let Some(jobs) = jobs.upgrade() {
                            let _ = jobs.send(Job::PromptFailed(e));
                        }
                    }
                });
                Vec::new()
            }
        }
    }

    fn said(&self, v: &Value) -> Result<Vec<Out>, String> {
        let p = &v["params"];
        if v.get("id").is_some() {
            return Ok(self.request(v));
        }
        let mut s = lock(&self.shared);
        match v["method"].as_str().unwrap_or_default() {
            "serverRequest/resolved" => {
                // Also the echo of our own answers, which end nothing.
                let ours = s.open.iter();
                let mut ours = ours.filter(|(_, o)| o.rpc_id() == Some(&p["requestId"]));
                let gone = ours.next().map(|(id, _)| id.clone());
                return Ok(gone
                    .into_iter()
                    .map(|request_id| {
                        s.open.remove(&request_id);
                        Out::Event(DriverEvent::Withdrawn { request_id })
                    })
                    .collect());
            }
            "hook/completed" => {
                // It names its run after the call. Not at the answer: the
                // hook takes a moment to see that, and the call to go on.
                let run = p["run"]["id"].as_str().unwrap_or_default();
                let call = s.held.keys().find(|id| run.ends_with(id.as_str()));
                if let Some(thread) = call.cloned().and_then(|id| s.held.remove(&id)) {
                    self.rpc.waits(&thread, false);
                }
            }
            "item/started" if acts(&p["item"]) => {
                let id = p["item"]["id"].as_str().unwrap_or_default();
                if !s.passed.contains(id) {
                    return Err(
                        "it was about to do something without asking Ikenga first".to_string()
                    );
                }
            }
            "thread/settings/updated" => {
                let now = &p["threadSettings"];
                let ours = asking();
                if ["approvalPolicy", "approvalsReviewer"]
                    .iter()
                    .any(|k| now[*k] != ours[*k])
                {
                    return Err("its settings no longer let it ask before it acts".to_string());
                }
            }
            _ => {}
        }
        Ok(s.translator.event(v))
    }

    /// Codex asking by itself. Most of it was decided at the gate; here it
    /// shows more, such as the shell, so it is looked at again.
    fn request(&self, v: &Value) -> Vec<Out> {
        let id = &v["id"];
        let mut s = lock(&self.shared);
        match s.translator.request(v) {
            Request::Approval(call, shape) => {
                let seen = s.allowed.get(&call.id);
                let settled = seen.is_some_and(|seen| call.is_shown_by(seen));
                match policy::decide(&call, s.mode, &self.place, settled) {
                    Verdict::Ask => {
                        let thread = v["params"]["threadId"].as_str();
                        let open = Open::Native {
                            id: id.clone(),
                            shape,
                            call: call.clone(),
                        };
                        self.ask(&mut s, call, thread, open)
                    }
                    verdict => {
                        let _ = self.rpc.answer(id, shape.answer(verdict == Verdict::Allow));
                        Vec::new()
                    }
                }
            }
            Request::Question { questions, asked } => {
                let request_id = self.next_id(&mut s);
                let open = Open::Question {
                    id: id.clone(),
                    asked,
                };
                s.open.insert(request_id.clone(), open);
                vec![Out::Event(DriverEvent::Question {
                    request_id,
                    questions,
                    tool_call_id: None,
                })]
            }
            Request::Permissions => {
                let none = json!({ "permissions": {}, "scope": "turn" });
                let _ = self.rpc.answer(id, none);
                Vec::new()
            }
            Request::Unknown => {
                if v["method"] == "mcpServer/elicitation/request" {
                    let _ = self.rpc.answer(id, Shape::Elicitation.answer(false));
                } else {
                    self.rpc.refuse(id);
                }
                Vec::new()
            }
        }
    }

    /// A call at the gate.
    fn arrived(&self, w: Waiting) -> Vec<Out> {
        let call = Call::from_hook(&w.call);
        let mut s = lock(&self.shared);
        s.passed.insert(call.id.clone());
        let whole = call.inside.as_ref().and_then(|id| s.allowed.get(id));
        // They saw the whole command, and the patch in it.
        let settled = whole.is_some();
        match policy::decide(&call, s.mode, &self.place, settled) {
            Verdict::Allow => {
                if let (true, Some(inside)) = (settled, &call.inside) {
                    // Codex's own question is about the patch alone.
                    s.allowed.insert(inside.clone(), call.clone());
                }
                self.gate.answer(&w.ticket, Ok(()));
                Vec::new()
            }
            Verdict::Refuse(why) => {
                self.gate.answer(&w.ticket, Err(why));
                let mut out = s.translator.show(&call, w.call["agent_id"].as_str());
                out.extend(s.translator.refused(&call.id, why));
                out
            }
            Verdict::Ask => {
                let thread = w.call["agent_id"].as_str();
                let waits = thread.unwrap_or(&self.thread).to_string();
                self.rpc.waits(&waits, true);
                s.held.insert(call.id.clone(), waits);
                let open = Open::Gate {
                    ticket: w.ticket,
                    call: call.clone(),
                };
                self.ask(&mut s, call, thread, open)
            }
        }
    }

    fn next_id(&self, s: &mut Shared) -> String {
        s.asked += 1;
        format!("codex-{}-{}", self.tag, s.asked)
    }

    fn ask(&self, s: &mut Shared, call: Call, thread: Option<&str>, open: Open) -> Vec<Out> {
        let request_id = self.next_id(s);
        s.open.insert(request_id.clone(), open);
        let known = !call.id.is_empty();
        let mut out = Vec::new();
        if known {
            out = s.translator.show(&call, thread);
        }
        out.push(Out::Event(DriverEvent::Ask {
            request_id,
            tool: call.tool.clone(),
            input: call.asked(&self.place.cwd),
            tool_call_id: known.then_some(call.id),
            only_a_person: false,
        }));
        out
    }
}

/// An item that does something on this computer.
fn acts(item: &Value) -> bool {
    let kind = item["type"].as_str().unwrap_or_default();
    matches!(
        kind,
        "commandExecution" | "fileChange" | "mcpToolCall" | "imageView"
    )
}

fn interrupt(rpc: &Rpc, thread: &str, turn: &str) {
    let params = json!({ "threadId": thread, "turnId": turn });
    let rpc = rpc.clone();
    tokio::spawn(async move {
        if let Err(e) = rpc.call("turn/interrupt", params).await {
            // The host stops the process when nothing happens.
            tracing::debug!("codex session: not interrupted: {e}");
        }
    });
}

impl LiveEngine for CodexProcess {
    fn pid(&self) -> Option<u32> {
        self.pid
    }

    fn path(&self, path: &std::path::Path) -> String {
        engine_path(path, self.in_wsl)
    }

    fn prompt<'a>(
        &'a self,
        text: &'a str,
        attachments: &'a [Attachment],
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let parts = opencode::message(text, attachments, self.in_wsl).await;
            let input: Vec<Value> = parts
                .into_iter()
                .map(|p| match p["url"].as_str() {
                    Some(url) => json!({ "type": "image", "url": url }),
                    None => p,
                })
                .collect();
            let (mode, model, chosen) = {
                let s = lock(&self.shared);
                (s.mode, s.model.clone(), s.effort.clone())
            };
            let model = model.unwrap_or_else(|| self.model.clone());
            let effort = match chosen {
                Some(e) if self.takes(&model, &e) => json!(e),
                // Another model may not know this one's.
                _ if model == self.model => self.effort.clone(),
                _ => Value::Null,
            };
            let mut params = asking();
            params["threadId"] = json!(self.thread);
            params["input"] = json!(input);
            params["model"] = json!(model);
            // What a person allows has to work. Nothing runs without that,
            // and a sandbox isn't there on every computer.
            params["sandboxPolicy"] = json!({ "type": "dangerFullAccess" });
            // Always named: it goes on with the last one otherwise.
            params["collaborationMode"] = json!({
                "mode": if mode == AcpSessionMode::Plan { "plan" } else { "default" },
                "settings": {
                    "model": model,
                    "reasoning_effort": effort,
                    "developer_instructions": null,
                },
            });
            self.job(Job::Prompt(params))
        })
    }

    fn interrupt(&self) -> Result<(), String> {
        let rpc = self.rpc()?;
        for (thread, turn) in lock(&self.shared).translator.stop() {
            interrupt(&rpc, &thread, &turn);
        }
        Ok(())
    }

    fn answer_ask(&self, request_id: &str, allow: bool, reason: &str) -> Result<(), String> {
        let mut s = lock(&self.shared);
        let open = s.open.remove(request_id).ok_or(NOT_WAITING)?;
        match open {
            Open::Gate { ticket, call } => {
                if allow {
                    let about = call.inside.clone().unwrap_or_else(|| call.id.clone());
                    s.allowed.insert(about, call);
                    self.gate.answer(&ticket, Ok(()));
                    return Ok(());
                }
                let why = if reason.is_empty() { REFUSED } else { reason };
                self.gate.answer(&ticket, Err(why));
                let steps = s.translator.refused(&call.id, why);
                drop(s);
                self.job(Job::Tell(steps))
            }
            Open::Native { id, shape, call } => {
                if allow {
                    s.allowed.insert(call.id.clone(), call);
                }
                self.rpc()?.answer(&id, shape.answer(allow))
            }
            Open::Question { id, asked } => {
                let none = wire::answers(&asked, &Map::new());
                self.rpc()?.answer(&id, none)
            }
        }
    }

    fn answer_question(
        &self,
        request_id: &str,
        answers: &Map<String, Value>,
    ) -> Result<(), String> {
        let open = lock(&self.shared).open.remove(request_id);
        let Some(Open::Question { id, asked }) = open else {
            return Err(NOT_WAITING.to_string());
        };
        self.rpc()?.answer(&id, wire::answers(&asked, answers))
    }

    /// Counts from the next message.
    fn set_model(&self, model: &str) -> Result<(), String> {
        if !self.models.is_empty() && !self.models.contains_key(model) {
            return self.job(Job::Tell(vec![Out::Event(DriverEvent::ControlFailed {
                what: "model",
                message: format!("Codex doesn't have the model {model}."),
            })]));
        }
        lock(&self.shared).model = Some(model.to_string());
        self.check_effort()
    }

    /// Counts from the next message.
    fn set_effort(&self, effort: Option<&str>) -> Result<(), String> {
        lock(&self.shared).effort = effort.map(str::to_string);
        self.check_effort()
    }

    fn set_mode(&self, mode: AcpSessionMode) -> Result<(), String> {
        lock(&self.shared).mode = mode;
        Ok(())
    }

    fn stop(&self, _now: bool) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            // It keeps everything as it happens: nothing to wait for.
            lock(&self.rpc).take();
            self.stopping.notify_one();
            let mut exited = self.exited.clone();
            let wait = CLOSE_GRACE * 2 + KILL_GRACE;
            let gone = exited.wait_for(|e| *e);
            if tokio::time::timeout(wait, gone).await.is_err() {
                end_group(self.pid).await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_says_who_pays() {
        let plan = |plan: &str| {
            json!({
                "account": { "type": "chatgpt", "email": "ada@example.com", "planType": plan },
                "requiresOpenaiAuth": true,
            })
        };
        assert_eq!(billing_of(&plan("plus")), Billing::OwnSignIn);
        let key = json!({ "account": { "type": "apiKey" }, "requiresOpenaiAuth": true });
        assert_eq!(billing_of(&key), Billing::Key);
        // The model comes from somewhere else, whatever the sign-in is.
        let mut elsewhere = plan("plus");
        elsewhere["requiresOpenaiAuth"] = json!(false);
        for unclear in [
            elsewhere,
            plan("team"),
            plan("self_serve_business_usage_based"),
            plan("a_new_one"),
            json!({ "account": { "type": "amazonBedrock" }, "requiresOpenaiAuth": false }),
            json!({ "account": null, "requiresOpenaiAuth": true }),
            json!({}),
        ] {
            assert_eq!(billing_of(&unclear), Billing::Unknown, "{unclear}");
        }
    }

    /// Never looser than the conversation was, as far as Codex lets us say:
    /// its settings may allow anything, and these come before them.
    #[test]
    fn its_own_screen_starts_as_strict_as_it_can() {
        let args = terminal_args("id", Some("gpt-5.5"), Some("high"));
        let after = |flag: &str| args[args.iter().position(|a| a == flag).unwrap() + 1].clone();
        assert_eq!(args[..2], ["resume", "id"]);
        assert_eq!(after("--sandbox"), "read-only");
        assert_eq!(after("--ask-for-approval"), "on-request");
        assert_eq!(after("-c"), "approvals_reviewer=\"user\"");
        assert_eq!(after("--model"), "gpt-5.5");
        assert!(args.contains(&"--no-daemon".to_string()));
        assert!(args.contains(&"model_reasoning_effort=\"high\"".to_string()));
        let plain = terminal_args("id", None, None);
        assert!(!plain.contains(&"--model".to_string()));
        assert!(!plain.iter().any(|a| a.contains("effort")));
    }
}
