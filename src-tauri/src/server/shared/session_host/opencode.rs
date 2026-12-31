//! The OpenCode driver: the person's own `opencode`, signed in by them, run
//! as `opencode serve` on this computer only, behind a password made up for
//! that one process. Messages go in over HTTP, events come back as SSE.
//! Ikenga never sees, stores or forwards their credentials.
//!
//! * [`wire`] — its events as driver events.
//! * [`policy`] — what it may do without asking, and what needs a person.

pub(super) mod policy;
pub(super) mod wire;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, watch, Notify};

pub use self::policy::with as config_with;
use self::policy::{Place, Rules, Verdict};
use self::wire::{Out, Permission, Translator};
use super::claude::{engine_path, lock, CLOSE_GRACE, KILL_GRACE, MAX_PICTURE_BYTES};
use super::driver::{
    Driver, DriverCaps, DriverEvent, EventSink, LiveEngine, StartSpec, TerminalStart,
};
use super::files::{self, Attachment};
use super::terminal::Procs;
use crate::executor::PipedOpts;
use crate::server::shared::acp_mode::AcpSessionMode;
use crate::server::shared::ai_account::Gateway;
use crate::server::shared::ai_provider::Provider;
use crate::server::shared::chi_exec::{self, ChiEnv, EngineLaunch, StderrTail, ENGINE_PIPED_OPTS};
use crate::server::shared::chi_liveness::{probe_pid, PidProbe};
use crate::server::shared::chi_runner;

const USER: &str = "opencode";
/// How long it gets to come up: the first start in WSL boots the VM.
const START_WAIT: Duration = Duration::from_secs(60);
/// Every request is answered at once; the work is reported as events.
const CALL_WAIT: Duration = Duration::from_secs(30);
/// Also how a process left behind is recognised. Nobody types it this way.
const LISTEN_ARG: &str = "--hostname=127.0.0.1";

const PERMISSION: &str = "OPENCODE_PERMISSION";
pub const CONFIG: &str = "OPENCODE_CONFIG_CONTENT";

const NOT_WAITING: &str = "OpenCode is no longer waiting for this answer";
const NOT_RUNNING: &str = "OpenCode is no longer running";

pub(crate) struct OpenCodeDriver;

impl Driver for OpenCodeDriver {
    fn provider(&self, model: Option<&str>) -> String {
        let named = model.and_then(|m| m.split_once('/'));
        named.map_or("unknown", |(provider, _)| provider).to_string()
    }

    fn name(&self) -> &'static str {
        "OpenCode"
    }

    fn capabilities(&self) -> DriverCaps {
        DriverCaps {
            approvals: true,
            always_allow: false,
            questions: true,
            streaming: true,
            set_model: true,
            // Each model has names of its own for it.
            efforts: &[],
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
            let launch = chi_exec::resolve_engine("opencode", &resolver, &spec.cwd).await?;
            let (server, rules) = asking_server(&launch, &spec).await?;
            let pgid = server.pid;
            match OpenCodeProcess::run(server, rules, spec, &launch, out).await {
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
        shared: bool,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            chi_exec::guard_identity()?;
            let launch =
                chi_exec::resolve_engine("opencode", &env.reporting_resolver(), cwd).await?;
            let mut cmd = chi_exec::engine_command(&launch, &["models".to_string()], cwd, true);
            if shared {
                // Those of OpenRouter, which it lists without asking there.
                Gateway::nowhere(Provider::OpenRouter).set(&mut cmd);
            }
            let opts = PipedOpts {
                kill_on_drop: true,
                ..ENGINE_PIPED_OPTS
            };
            let (child, stdin, stdout, stderr) = chi_exec::spawn_engine_child_with(cmd, opts)?;
            drop(stdin);
            let stderr = chi_exec::log_stderr("opencode", stderr);
            let mut lines = BufReader::new(stdout).lines();
            let read = async {
                let mut models = Vec::new();
                while let Ok(Some(line)) = lines.next_line().await {
                    let line = line.trim();
                    if super::check_model(line).is_ok() && line.contains('/') {
                        models.push(line.to_string());
                    }
                }
                models
            };
            let models = tokio::time::timeout(START_WAIT, read).await;
            drop(child);
            match models {
                Ok(models) if !models.is_empty() => Ok(models),
                _ => Err(match stderr.cause().await {
                    Some(cause) => format!("OpenCode didn't list its models: {cause}"),
                    None => "OpenCode didn't list its models.".to_string(),
                }),
            }
        })
    }

    fn end_leftover(&self, pid: u32) -> BoxFuture<'_, ()> {
        // Linux sees the whole command line, others only the program's path.
        let mark = if cfg!(target_os = "linux") {
            LISTEN_ARG
        } else {
            "opencode"
        };
        Box::pin(async move {
            if probe_pid(pid, mark) == PidProbe::Ours && chi_runner::pid_owned_by_us(pid) {
                tracing::info!("opencode session: ending pid {pid}, left by a server that stopped");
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
                chi_exec::resolve_engine("opencode", &env.reporting_resolver(), start.cwd).await?;
            let mut args = ["--session", start.resume].map(str::to_string).to_vec();
            if let Some(m) = start.model {
                args.extend(["--model".to_string(), m.to_string()]);
            }
            Ok(chi_exec::terminal_argv(&launch, &args, start.cwd))
        })
    }

    /// The host's own server isn't among them: nothing on its command line
    /// says which conversation it has.
    fn holders(&self, procs: &Procs, _env: &ChiEnv, external_id: &str) -> HashSet<u32> {
        procs.resuming("opencode", external_id)
    }
}

/// End the process and what it started: the installed command can be a
/// script around the real one.
pub(super) async fn end_group(pid: Option<u32>) {
    let Some(pid) = pid else { return };
    if let Err(e) = chi_runner::kill_process_group(pid, KILL_GRACE).await {
        tracing::warn!("opencode session: could not stop pid {pid}: {e}");
    }
}

// ─── its server ─────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Api {
    http: reqwest::Client,
    base: String,
    password: String,
}

struct ApiError {
    status: Option<u16>,
    message: String,
}

impl Api {
    fn new(base: String, password: String) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            // It is on this computer, whatever proxy the person uses.
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("OpenCode can't be reached: {e}"))?;
        Ok(Self {
            http,
            base,
            password,
        })
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.base))
            .basic_auth(USER, Some(&self.password))
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, ApiError> {
        let lost = |e: reqwest::Error| ApiError {
            status: None,
            // Without the address: it says nothing to the person.
            message: format!("OpenCode didn't answer: {}", e.without_url()),
        };
        let mut request = self.request(method, path).timeout(CALL_WAIT);
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        let response = request.send().await.map_err(lost)?;
        let status = response.status();
        let text = response.text().await.map_err(lost)?;
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if status.is_success() {
            return Ok(value);
        }
        Err(ApiError {
            status: Some(status.as_u16()),
            message: match value["name"].as_str() {
                Some("ConfigJsonError" | "ConfigInvalidError") => format!(
                    "OpenCode can't read its settings ({}). Run opencode in a terminal to see why.",
                    value["data"]["path"].as_str().unwrap_or("opencode.json")
                ),
                Some(_) => wire::error_text(&value),
                None => format!("OpenCode refused ({})", status.as_u16()),
            },
        })
    }

    async fn get(&self, path: &str) -> Result<Value, String> {
        self.call(reqwest::Method::GET, path, None)
            .await
            .map_err(|e| e.message)
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.call(reqwest::Method::POST, path, Some(body)).await
    }
}

struct Server {
    child: Child,
    stdin: ChildStdin,
    pid: Option<u32>,
    api: Api,
    stderr: StderrTail,
}

/// A server that asks before everything, and what the person's rules say.
/// Agents with rules of their own only show once it runs, so it can take a
/// second start to include them.
async fn asking_server(launch: &EngineLaunch, spec: &StartSpec) -> Result<(Server, Rules), String> {
    let mut agents = Vec::new();
    loop {
        let server = Server::start(launch, spec, &agents).await?;
        let rules = async {
            let config = server.api.get("/config").await?;
            let list = server.api.get("/agent").await?;
            Ok::<_, String>(Rules::new(&list, config["default_agent"].as_str()))
        }
        .await;
        let escaping = match &rules {
            Ok(rules) => rules.escaping(),
            Err(_) => Vec::new(),
        };
        if escaping.is_empty() {
            match rules {
                Ok(rules) => return Ok((server, rules)),
                Err(e) => {
                    server.end().await;
                    return Err(e);
                }
            }
        }
        server.end().await;
        if !agents.is_empty() {
            return Err(format!(
                "OpenCode's settings let the agent \"{}\" act without asking, and Ikenga \
                 couldn't change that for this conversation.",
                escaping.join("\", \"")
            ));
        }
        agents = escaping;
    }
}

impl Server {
    async fn end(mut self) {
        let _ = tokio::join!(end_group(self.pid), self.child.wait());
    }

    async fn start(
        launch: &EngineLaunch,
        spec: &StartSpec,
        agents: &[String],
    ) -> Result<Self, String> {
        let cwd = spec.cwd.as_str();
        let args = ["serve", LISTEN_ARG, "--port=0"].map(str::to_string);
        let in_wsl = matches!(launch, EngineLaunch::Wsl { .. });
        let mut cmd = match launch {
            EngineLaunch::Native(_) => chi_exec::engine_command(launch, &args, cwd, true),
            // Ending `wsl.exe` doesn't end what runs inside: there it stops
            // when its input closes.
            EngineLaunch::Wsl { binary, distro } => {
                let shell = EngineLaunch::Wsl {
                    binary: "bash".into(),
                    distro: distro.clone(),
                };
                let script = "\"$0\" \"$@\" < /dev/null & p=$!; cat > /dev/null; kill $p";
                let mut shell_args = vec!["-c".to_string(), script.to_string(), binary.clone()];
                shell_args.extend(args);
                chi_exec::engine_command(&shell, &shell_args, cwd, true)
            }
        };
        let own = |name: &str| std::env::var(name).ok().filter(|_| !in_wsl);
        let password = uuid::Uuid::new_v4().simple().to_string();
        let mut vars = vec![
            ("OPENCODE_SERVER_USERNAME", USER.to_string()),
            ("OPENCODE_SERVER_PASSWORD", password.clone()),
            (PERMISSION, policy::general(own(PERMISSION).as_deref())),
            ("OPENCODE_ENABLE_QUESTION_TOOL", "1".to_string()),
            // Not under a running conversation.
            ("OPENCODE_DISABLE_AUTOUPDATE", "1".to_string()),
        ];
        if !agents.is_empty() {
            vars.push((CONFIG, policy::for_agents(own(CONFIG).as_deref(), agents)));
        }
        if in_wsl {
            let mut names: Vec<String> = std::env::var("WSLENV").into_iter().collect();
            names.extend(vars.iter().map(|(k, _)| k.to_string()));
            cmd.env("WSLENV", names.join(":"));
        }
        for (k, v) in vars {
            cmd.env(k, v);
        }
        if let Some(gateway) = &spec.gateway {
            gateway.set(&mut cmd);
        }
        if let Some(github) = &spec.github {
            github.set(&mut cmd);
        }
        // Its own process group, so stopping it reaches the commands it
        // started; killed with this process if that is ever dropped.
        let opts = PipedOpts {
            kill_on_drop: true,
            new_process_group: true,
            ..ENGINE_PIPED_OPTS
        };
        let (mut child, stdin, stdout, stderr) = chi_exec::spawn_engine_child_with(cmd, opts)?;
        let pid = child.id();
        let stderr = chi_exec::log_stderr("opencode", stderr);
        let base = tokio::select! {
            base = tokio::time::timeout(START_WAIT, address(stdout)) => base.ok().flatten(),
            _ = child.wait() => None,
        };
        let Some(base) = base else {
            let _ = tokio::join!(end_group(pid), child.wait());
            return Err(match stderr.cause().await {
                Some(cause) => format!("OpenCode didn't start: {cause}"),
                None => "OpenCode didn't start. Run opencode in a terminal to see why.".into(),
            });
        };
        let api = Api::new(base, password)?;
        Ok(Self {
            child,
            stdin,
            pid,
            api,
            stderr,
        })
    }
}

/// Where it listens, from what it prints. The rest is read and dropped.
async fn address(stdout: ChildStdout) -> Option<String> {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Some(at) = line.find("http://127.0.0.1:") else {
            continue;
        };
        let url = line[at..].split_whitespace().next()?.trim_end_matches('/');
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        return Some(url.to_string());
    }
    None
}

/// The next event of an SSE stream. `None`: it ended.
struct Events<S> {
    stream: S,
    buffer: Vec<u8>,
}

impl<S, B, E> Events<S>
where
    S: futures_util::Stream<Item = Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
{
    fn new(stream: S) -> Self {
        Self {
            stream,
            buffer: Vec::new(),
        }
    }

    async fn next(&mut self) -> Option<Value> {
        let mut searched = 0;
        loop {
            let end = self.buffer[searched..].iter().position(|b| *b == b'\n');
            if let Some(end) = end.map(|e| searched + e) {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                searched = 0;
                let event = line.strip_prefix(b"data:");
                if let Some(v) = event.and_then(|e| serde_json::from_slice(e).ok()) {
                    return Some(v);
                }
                continue;
            }
            searched = self.buffer.len();
            let bytes = self.stream.next().await?.ok()?;
            self.buffer.extend_from_slice(bytes.as_ref());
        }
    }
}

// ─── a conversation ─────────────────────────────────────────────────────────

/// What the person's side and the events both look at.
struct Shared {
    mode: AcpSessionMode,
    model: Option<String>,
    translator: Translator,
    /// Open requests → the tool call each is about.
    asks: HashMap<String, Option<String>>,
    questions: HashMap<String, Value>,
    /// Calls a person allowed. OpenCode asks more than once about one call
    /// (outside the project, then the edit), and they have seen all of it.
    settled: HashSet<String>,
}

enum Job {
    Prompt(Value),
    Abort,
    /// An answer to one of its questions.
    Reply(String, Value),
    /// Something to tell the host, in its turn.
    Tell(DriverEvent),
}

struct OpenCodeProcess {
    shared: Arc<Mutex<Shared>>,
    jobs: mpsc::UnboundedSender<Job>,
    /// Closing it ends the one inside WSL.
    stdin: Mutex<Option<ChildStdin>>,
    pid: Option<u32>,
    in_wsl: bool,
    main: Option<String>,
    plan: Option<String>,
    /// `provider/model`, all it knows. Empty: it wouldn't say.
    models: HashSet<String>,
    /// Told to end. The reader does it, having the process.
    stopping: Arc<Notify>,
    exited: watch::Receiver<bool>,
}

impl OpenCodeProcess {
    async fn run(
        server: Server,
        rules: Rules,
        spec: StartSpec,
        launch: &EngineLaunch,
        out: EventSink,
    ) -> Result<Self, String> {
        let Server {
            mut child,
            stdin,
            pid,
            api,
            stderr,
        } = server;
        let in_wsl = matches!(launch, EngineLaunch::Wsl { .. });
        let place = Place {
            cwd: engine_path(std::path::Path::new(&spec.cwd), in_wsl),
            attachments: spec
                .attachments_dir
                .as_deref()
                .map(|dir| engine_path(dir, in_wsl)),
        };
        // Listening before anything is asked of it, to miss nothing.
        let stream = api
            .request(reqwest::Method::GET, "/event")
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| format!("OpenCode didn't answer: {}", e.without_url()))?;
        let mut events = Events::new(stream.bytes_stream());

        let session = match &spec.resume {
            None => match api.post("/session", &json!({})).await {
                Ok(info) => Some(info),
                Err(e) => return Err(e.message),
            },
            Some(id)
                if !id.starts_with("ses")
                    || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') =>
            {
                None
            }
            Some(id) => match api
                .call(reqwest::Method::GET, &format!("/session/{id}"), None)
                .await
            {
                Ok(info) => Some(info),
                Err(e) if e.status == Some(404) => None,
                Err(e) => return Err(e.message),
            },
        };
        let id = session.as_ref().and_then(|s| s["id"].as_str());
        let id = id.unwrap_or_default().to_string();
        let mut translator = Translator::new(&id);
        if let Some(info) = &session {
            translator.cost_so_far(info);
            if spec.resume.is_some() {
                let children = api.get(&format!("/session/{id}/children")).await;
                for child in children.ok().iter().filter_map(Value::as_array).flatten() {
                    translator.cost_so_far(child);
                }
            }
        }
        let models = api.get("/config/providers").await.map(|v| models(&v));
        let shared = Arc::new(Mutex::new(Shared {
            mode: spec.mode,
            model: spec.model,
            translator,
            asks: HashMap::new(),
            questions: HashMap::new(),
            settled: HashSet::new(),
        }));
        let (jobs, queue) = mpsc::unbounded_channel();
        let (exited_tx, exited) = watch::channel(false);
        let stopping = Arc::new(Notify::new());
        let process = Self {
            shared: shared.clone(),
            jobs: jobs.clone(),
            stdin: Mutex::new(Some(stdin)),
            pid,
            in_wsl,
            main: rules.main.clone(),
            plan: rules.plan.clone(),
            models: models.unwrap_or_default(),
            stopping: stopping.clone(),
            exited,
        };
        tokio::spawn(work(api, id.clone(), queue, shared.clone(), out.clone()));
        tokio::spawn(async move {
            // The one to go on with is gone: the host is told the way it
            // expects, by an end without a name.
            let mut going = session.is_some();
            if going {
                going = out.send(DriverEvent::Session { external_id: id }).await;
            }
            while going {
                let event = tokio::select! {
                    event = events.next() => event,
                    _ = child.wait() => None,
                    _ = stopping.notified() => None,
                };
                let Some(event) = event else { break };
                // It is reading its settings again, perhaps other ones.
                if event["type"] == "server.instance.disposed" {
                    break;
                }
                for event in handle(&shared, &event, &place, &rules, &jobs) {
                    going = going && out.send(event).await;
                }
            }
            if in_wsl {
                let _ = tokio::time::timeout(CLOSE_GRACE, child.wait()).await;
            }
            // Collected as it ends: until then its group isn't empty.
            let (_, ended) = tokio::join!(
                end_group(pid),
                tokio::time::timeout(CLOSE_GRACE, child.wait())
            );
            if ended.is_err() {
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
            let cause = match session {
                Some(_) => stderr.cause().await,
                None => Some("OpenCode no longer has it".to_string()),
            };
            let _ = exited_tx.send(true);
            out.send(DriverEvent::Exited { cause }).await;
        });
        Ok(process)
    }

    fn job(&self, job: Job) -> Result<(), String> {
        if *self.exited.borrow() {
            return Err(NOT_RUNNING.to_string());
        }
        self.jobs.send(job).map_err(|_| NOT_RUNNING.to_string())
    }
}

fn models(providers: &Value) -> HashSet<String> {
    let mut out = HashSet::new();
    for p in providers["providers"].as_array().into_iter().flatten() {
        let id = p["id"].as_str().unwrap_or_default();
        for m in p["models"].as_object().into_iter().flat_map(Map::keys) {
            out.insert(format!("{id}/{m}"));
        }
    }
    out
}

/// One event: what the host is told. What needs no person is answered here.
fn handle(
    shared: &Mutex<Shared>,
    event: &Value,
    place: &Place,
    rules: &Rules,
    jobs: &mpsc::UnboundedSender<Job>,
) -> Vec<DriverEvent> {
    let mut s = lock(shared);
    let mut out = Vec::new();
    for step in s.translator.event(event) {
        match step {
            Out::Permission(p) => {
                let settled = p.call.as_ref().is_some_and(|c| s.settled.contains(c));
                match policy::decide(&p, s.mode, place, rules, settled) {
                    Verdict::Ask => {
                        s.asks.insert(p.id.clone(), p.call.clone());
                        out.push(ask(p));
                    }
                    verdict => {
                        let _ = jobs.send(permission_reply(&p.id, &verdict));
                    }
                }
            }
            Out::Event(e) => match &e {
                DriverEvent::Question {
                    request_id,
                    questions,
                    ..
                } => {
                    s.questions.insert(request_id.clone(), questions.clone());
                    out.push(e);
                }
                // Also the echo of our own answers, which end nothing.
                DriverEvent::Withdrawn { request_id } => {
                    let asked = s.asks.remove(request_id).is_some();
                    if s.questions.remove(request_id).is_some() || asked {
                        out.push(e);
                    }
                }
                DriverEvent::TurnEnded { .. } => {
                    s.settled.clear();
                    out.push(e);
                }
                _ => out.push(e),
            },
        }
    }
    out
}

fn ask(p: Permission) -> DriverEvent {
    let mut input = p.input;
    if input.as_object().is_none_or(Map::is_empty) {
        input = json!({ "patterns": p.patterns });
    }
    DriverEvent::Ask {
        request_id: p.id,
        tool: p.tool,
        input,
        tool_call_id: p.call,
        only_a_person: false,
    }
}

fn permission_reply(id: &str, verdict: &Verdict) -> Job {
    let body = match verdict {
        Verdict::Refuse(why) => refusal(why),
        _ => json!({ "reply": "once" }),
    };
    Job::Reply(format!("/permission/{id}/reply"), body)
}

/// With a reason the model goes on, knowing it; without one its turn ends.
fn refusal(why: &str) -> Value {
    json!({ "reply": "reject", "message": why })
}

/// Everything said to it, one after the other.
async fn work(
    api: Api,
    session: String,
    mut queue: mpsc::UnboundedReceiver<Job>,
    shared: Arc<Mutex<Shared>>,
    out: EventSink,
) {
    while let Some(job) = queue.recv().await {
        match job {
            Job::Prompt(body) => {
                lock(&shared).translator.prompted();
                let path = format!("/session/{session}/prompt_async");
                if let Err(e) = api.post(&path, &body).await {
                    let ended = lock(&shared).translator.prompt_failed(&e.message);
                    for step in ended {
                        if let Out::Event(e) = step {
                            out.send(e).await;
                        }
                    }
                }
            }
            Job::Abort => {
                let path = format!("/session/{session}/abort");
                if let Err(e) = api.post(&path, &json!({})).await {
                    // The host stops the process when nothing happens.
                    tracing::debug!("opencode session: not interrupted: {}", e.message);
                }
            }
            Job::Reply(path, body) => {
                if let Err(e) = api.post(&path, &body).await {
                    tracing::debug!("opencode session: answer not taken: {}", e.message);
                }
            }
            Job::Tell(event) => {
                out.send(event).await;
            }
        }
    }
}

/// A person's message. Every attachment is named by its path, so OpenCode
/// can also copy or convert it; a picture is shown as well.
pub(super) async fn message(text: &str, attachments: &[Attachment], in_wsl: bool) -> Vec<Value> {
    let mut parts = Vec::new();
    let mut list = String::from("Attached files:");
    for a in attachments {
        let picture = if files::is_picture(&a.mime) && a.size <= MAX_PICTURE_BYTES {
            tokio::fs::read(&a.path).await.ok()
        } else {
            None
        };
        let path = engine_path(&a.path, in_wsl);
        list.push_str(&format!("\n- {path} ({})", a.mime));
        if let Some(bytes) = picture {
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            parts.push(json!({
                "type": "file",
                "mime": a.mime,
                "filename": a.name,
                "url": format!("data:{};base64,{data}", a.mime),
            }));
        }
    }
    let text = match (attachments.is_empty(), text.trim().is_empty()) {
        (true, _) => text.to_string(),
        (false, true) => list,
        (false, false) => format!("{}\n\n{list}", text.trim()),
    };
    parts.insert(0, json!({ "type": "text", "text": text }));
    parts
}

impl LiveEngine for OpenCodeProcess {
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
            let mut body = json!({ "parts": message(text, attachments, self.in_wsl).await });
            let (mode, model) = {
                let s = lock(&self.shared);
                (s.mode, s.model.clone())
            };
            // Always named: it goes on with the last one otherwise.
            let agent = match mode {
                AcpSessionMode::Plan => self.plan.as_ref().or(self.main.as_ref()),
                _ => self.main.as_ref(),
            };
            if let Some(agent) = agent {
                body["agent"] = json!(agent);
            }
            if let Some((provider, model)) = model.as_deref().and_then(|m| m.split_once('/')) {
                body["model"] = json!({ "providerID": provider, "modelID": model });
            }
            self.job(Job::Prompt(body))
        })
    }

    fn interrupt(&self) -> Result<(), String> {
        self.job(Job::Abort)
    }

    fn answer_ask(&self, request_id: &str, allow: bool, reason: &str) -> Result<(), String> {
        let mut s = lock(&self.shared);
        let call = s.asks.remove(request_id).ok_or(NOT_WAITING)?;
        let body = if allow {
            s.settled.extend(call);
            json!({ "reply": "once" })
        } else {
            refusal(reason)
        };
        drop(s);
        self.job(Job::Reply(format!("/permission/{request_id}/reply"), body))
    }

    fn answer_question(
        &self,
        request_id: &str,
        answers: &Map<String, Value>,
    ) -> Result<(), String> {
        let questions = lock(&self.shared).questions.remove(request_id);
        let questions = questions.ok_or(NOT_WAITING)?;
        let answers: Vec<Vec<String>> = questions
            .as_array()
            .into_iter()
            .flatten()
            .map(|q| {
                let answer = q["question"]
                    .as_str()
                    .and_then(|q| answers.get(q)?.as_str());
                answer.map_or_else(Vec::new, |a| wire::choices(q, a))
            })
            .collect();
        self.job(Job::Reply(
            format!("/question/{request_id}/reply"),
            json!({ "answers": answers }),
        ))
    }

    /// Counts from the next message.
    fn set_model(&self, model: &str) -> Result<(), String> {
        if !self.models.is_empty() && !self.models.contains(model) {
            return self.job(Job::Tell(DriverEvent::ControlFailed {
                what: "model",
                message: format!("OpenCode doesn't have the model {model}."),
            }));
        }
        lock(&self.shared).model = Some(model.to_string());
        Ok(())
    }

    fn set_mode(&self, mode: AcpSessionMode) -> Result<(), String> {
        lock(&self.shared).mode = mode;
        Ok(())
    }

    fn stop(&self, _now: bool) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            // It keeps everything as it happens: nothing to wait for.
            lock(&self.stdin).take();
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

    #[tokio::test]
    async fn events_are_read_across_pieces_and_other_lines_are_skipped() {
        let pieces: [&[u8]; 5] = [
            b": hello\n\ndata: {\"a\":",
            b"1}\n",
            b"\nevent: x\ndata: {\"a\":\"\xc3",
            b"\xa9\"}\r\n\r\ndata: nonsense\n\n",
            b"data:{\"a\":3}\n\ndata: {\"cut",
        ];
        let stream = futures_util::stream::iter(pieces.map(Ok::<_, ()>));
        let mut events = Events::new(stream);
        assert_eq!(events.next().await, Some(json!({ "a": 1 })));
        assert_eq!(events.next().await, Some(json!({ "a": "é" })));
        assert_eq!(events.next().await, Some(json!({ "a": 3 })));
        assert_eq!(events.next().await, None);
    }

    #[test]
    fn models_are_named_with_their_provider() {
        let known = models(&json!({ "providers": [
            { "id": "a", "models": { "x": {}, "y/z": {} } },
            { "id": "b", "models": {} },
        ] }));
        assert_eq!(known, HashSet::from(["a/x".into(), "a/y/z".into()]));
    }

    #[tokio::test]
    async fn attachments_are_named_and_pictures_shown() {
        let dir = tempfile::tempdir().unwrap();
        let of = |name: &str, mime: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, "x").unwrap();
            Attachment {
                id: name.into(),
                name: name.into(),
                mime: mime.into(),
                size: 1,
                path,
            }
        };
        let files = [of("a.png", "image/png"), of("b.txt", "text/plain")];
        let parts = message(" Look ", &files, false).await;
        assert_eq!(parts.len(), 2);
        let text = parts[0]["text"].as_str().unwrap();
        assert!(text.starts_with("Look\n\nAttached files:\n- "), "{text}");
        assert!(text.contains("a.png (image/png)") && text.contains("b.txt (text/plain)"));
        assert_eq!(parts[1]["url"], "data:image/png;base64,eA==");
        let plain = message(" as it is ", &[], false).await;
        assert_eq!(plain, [json!({ "type": "text", "text": " as it is " })]);
    }
}
