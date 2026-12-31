//! Conversations in the desktop app (docs/chat/spec.md §4, §6): the session
//! host (`server::shared::session_host`) on the app's own `ikenga.db` and
//! data folder, as commands. `ikenga-server` serves the same ones from
//! `server::rpc_sessions`.
//!
//! Following a conversation is a socket there and a Tauri channel here:
//! `session_socket_open` answers with an id and speaks through the channel,
//! `session_socket_send` carries what the view says. What is said is
//! `session_host::socket`, the same code for both.
//!
//! The person at this computer owns everything here, so there are no caps to
//! check, with one exception: when approvals are set to be answered on
//! another device, a looser permission mode can't be chosen here either.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::Engine;
use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, State, Webview};
use tokio::sync::mpsc;

use crate::access::ctx::HostIdentity;
use crate::access::ws::Frame;
use crate::access::{AccessCtx, Cap};
use crate::commands::chi::{ChiCache, ChiRuntime};
use crate::commands::db::PaDb;
use crate::commands::iyke::IykeRuntimeState;
use crate::iyke::hook_settings;
use crate::notifications::{host_side, RelayMirror};
use crate::pty::PtyManager;
use crate::server::shared::ai_account::Account;
use crate::server::shared::claude_sessions::replay;
use crate::server::shared::app_lock::{AppLockState, LOCKED_ERROR};
use crate::server::shared::notifications::routing::HostSide;
use crate::server::shared::session_host::socket::{self, Incoming, Surroundings, Wire};
use crate::server::shared::session_host::store::SessionRow;
use crate::server::shared::session_host::terminal::{
    self, Opened, TerminalInfo, TerminalSpec, Terminals,
};
use crate::server::shared::session_host::{
    self, files, Actor, HostError, NewSession, SessionHandle, SessionHost,
};
use crate::settings::SettingsManager;

type Host<'a> = State<'a, Arc<SessionHost>>;

/// Manage the host, and put right what the last run left mid-turn. The asks
/// it left open are closed by `notifications`' own sweep. Once, in setup,
/// after the database, settings and Chi state.
pub fn install(app: &AppHandle) {
    let env = app.state::<ChiCache>().conversation_env(
        app.state::<Arc<PaDb>>().inner().clone(),
        app.state::<Arc<ChiRuntime>>().inner(),
    );
    let mirror = Arc::new(RelayMirror(app.clone()));
    let terminals = Arc::new(AppTerminals {
        app: app.clone(),
        pty: app.state::<Arc<PtyManager>>().inner().clone(),
    });
    let host = SessionHost::with_mirror(env, Default::default(), Some(mirror));
    let host = host.spending(crate::server::shared::spending::here());
    let host = Arc::new(host.opening(terminals));
    app.manage(host.clone());
    app.manage(Sockets::default());
    tauri::async_runtime::spawn(async move {
        host.keep_tidy();
        host.recover().await;
    });
}

/// Stop every engine and record the turns cut short. Bounded; the app is
/// quitting and waits for it.
pub fn shutdown(app: &AppHandle) {
    if let Some(host) = app.try_state::<Arc<SessionHost>>() {
        let host = host.inner().clone();
        tauri::async_runtime::block_on(async move { host.shutdown().await });
    }
}

/// `session_<verb>: <code>: <message>`, as the server words it.
fn said<T>(cmd: &str, r: Result<T, HostError>) -> Result<T, String> {
    r.map_err(|e| format!("{cmd}: {e}"))
}

/// Whether this computer may choose how asks are answered. Fails closed, as
/// `permission_decide` does.
async fn may_loosen(host: &dyn HostSide) -> Result<(), HostError> {
    match host.host_routing().await {
        Ok(r) if r.routing_ok => Ok(()),
        Ok(_) => Err(HostError::new(
            "forbidden",
            "Approvals are answered on another device, so choose the mode there.",
        )),
        Err(e) => Err(HostError::new("forbidden", e.message)),
    }
}

// ─── the verbs ──────────────────────────────────────────────────────────────

/// Starts no engine: the first prompt does. `ahead`: that is being written
/// (`SessionHost::create_ahead`).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn session_create(
    app: AppHandle,
    host: Host<'_>,
    settings: State<'_, Arc<SettingsManager>>,
    engine_id: Option<String>,
    cwd: Option<String>,
    project_id: Option<String>,
    title: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    account: Option<String>,
    ahead: Option<bool>,
) -> Result<SessionRow, String> {
    let account = Account::option(account.as_deref())
        .map_err(|e| format!("session_create: invalid_request: {e}"))?;
    let new = NewSession {
        engine_id: engine_id.unwrap_or_else(|| "claude-code".to_string()),
        cwd,
        project_id,
        title,
        model,
        effort,
        mode,
        account,
    };
    said(
        "session_create",
        create(&host, &settings, &host_side(&app), new, ahead == Some(true)).await,
    )
}

async fn create(
    host: &SessionHost,
    settings: &SettingsManager,
    side: &dyn HostSide,
    new: NewSession,
    ahead: bool,
) -> Result<SessionRow, HostError> {
    session_host::require_enabled(settings)?;
    if new.loosens_approvals() {
        may_loosen(side).await?;
    }
    let session = if ahead {
        host.create_ahead(new).await?
    } else {
        host.create(new).await?
    };
    let row = session.status.borrow().session.clone();
    Ok(row)
}

/// The models an engine offers in `cwd`; empty when it can't say.
#[tauri::command]
pub async fn session_models(
    host: Host<'_>,
    settings: State<'_, Arc<SettingsManager>>,
    engine_id: String,
    cwd: Option<String>,
) -> Result<Vec<String>, String> {
    let r = match session_host::require_enabled(&settings) {
        Ok(()) => host.models(&engine_id, cwd.as_deref(), None).await,
        Err(e) => Err(e),
    };
    said("session_models", r)
}

#[tauri::command]
pub async fn session_get(host: Host<'_>, session_id: String) -> Result<Value, String> {
    said(
        "session_get",
        host.get(&session_id).await.map(|s| s.describe()),
    )
}

/// Newest activity first.
#[tauri::command]
pub async fn session_list(
    host: Host<'_>,
    archived: Option<bool>,
    limit: Option<i64>,
) -> Result<Vec<SessionRow>, String> {
    let rows = host
        .list(archived.unwrap_or(false), limit.unwrap_or(100))
        .await;
    said("session_list", rows)
}

#[tauri::command]
pub async fn session_rename(
    host: Host<'_>,
    session_id: String,
    title: String,
) -> Result<(), String> {
    let r = async { host.get(&session_id).await?.rename(&title).await }.await;
    said("session_rename", r)
}

/// `archived: false` brings it back.
#[tauri::command]
pub async fn session_archive(
    host: Host<'_>,
    session_id: String,
    archived: Option<bool>,
) -> Result<(), String> {
    let r = async {
        let session = host.get(&session_id).await?;
        session.archive(archived.unwrap_or(true)).await
    }
    .await;
    said("session_archive", r)
}

/// The page of events before `before_seq` (or the newest), oldest first.
#[tauri::command]
pub async fn session_events(
    host: Host<'_>,
    session_id: String,
    before_seq: Option<i64>,
    limit: Option<i64>,
) -> Result<Value, String> {
    let r = async {
        let session = host.get(&session_id).await?;
        session.events_before(None, before_seq, limit.unwrap_or(200))
    }
    .await;
    said("session_events", r)
}

// ─── what was done in a conversation (`claude_sessions::replay::conversation`) ────────────────

#[tauri::command]
pub async fn conversation_replay_page(
    host: Host<'_>,
    session_id: String,
    from: u64,
) -> Result<replay::Page, String> {
    replay_in(&host, &session_id, move |log| replay::conversation::page(log, from)).await
}

#[tauri::command]
pub async fn conversation_replay_step(
    host: Host<'_>,
    session_id: String,
    off: u64,
    result: Option<u64>,
    from: Option<usize>,
) -> Result<replay::Detail, String> {
    let from = from.unwrap_or(0);
    let step = move |log: &Path| replay::conversation::detail(log, off, result, from);
    replay_in(&host, &session_id, step).await
}

#[tauri::command]
pub async fn conversation_replay_after(
    host: Host<'_>,
    session_id: String,
    off: u64,
) -> Result<Vec<replay::After>, String> {
    let after = move |log: &Path| replay::conversation::after(log, off);
    replay_in(&host, &session_id, after).await
}

#[tauri::command]
pub async fn conversation_replay_search(
    host: Host<'_>,
    session_id: String,
    text: String,
    from: u64,
) -> Result<replay::FoundIn, String> {
    let find = move |log: &Path| replay::conversation::search(log, &text, from);
    replay_in(&host, &session_id, find).await
}

async fn replay_in<T: Send + 'static>(
    host: &SessionHost,
    session_id: &str,
    f: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let path = host.log_path(session_id).await.map_err(|e| e.to_string())?;
    // One that isn't there reads as one whose log is gone.
    let path = path.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || f(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// A moment's search through every conversation, archived ones too:
/// `{titles, found, next}`. Call it again with `next` for the rest.
#[tauri::command]
pub async fn session_search(
    host: Host<'_>,
    query: String,
    next: Option<String>,
) -> Result<Value, String> {
    let found = host.search(None, &query, next.as_deref()).await;
    said("session_search", found)
}

/// For good: the row, the log, the attachments and the notifications. The
/// engine's own transcript stays. `busy` while a turn runs.
#[tauri::command]
pub async fn session_delete(host: Host<'_>, session_id: String) -> Result<(), String> {
    said("session_delete", host.delete(&session_id).await)
}

// ─── terminals ──────────────────────────────────────────────────────────────

/// This app's own terminals, not the daemon's: the host has to see when one
/// closes. They end with the app.
struct AppTerminals {
    app: AppHandle,
    pty: Arc<PtyManager>,
}

impl Terminals for AppTerminals {
    fn claude_settings<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Option<PathBuf>> {
        Box::pin(async move {
            let runtime = self.app.try_state::<IykeRuntimeState>()?;
            let guard = runtime.lock().await;
            let rt = guard.as_ref()?;
            let dir = rt.hooks_settings_dir();
            hook_settings::write_for_terminal(dir, rt.port, &rt.token, Some(id))
                .map_err(|e| tracing::warn!("terminal {id}: no claude hooks: {e:#}"))
                .ok()
        })
    }

    fn open(&self, spec: TerminalSpec) -> BoxFuture<'_, Result<Opened, String>> {
        Box::pin(async move {
            let opened = self.pty.spawn(self.app.clone(), terminal::opts(spec)).await;
            let pty_id = opened.map_err(|e| format!("The terminal didn't open: {e}"))?;
            let pid = self.pty.child_pid(&pty_id);
            Ok(Opened { pty_id, pid })
        })
    }

    fn exited(&self, pty_id: String) -> BoxFuture<'static, Option<i32>> {
        terminal::exited(&self.pty, pty_id)
    }
}

/// Continue in the engine's own screen. Answers with the terminal, also when
/// it is in one already.
#[tauri::command]
pub async fn session_open_terminal(
    host: Host<'_>,
    settings: State<'_, Arc<SettingsManager>>,
    lock: State<'_, AppLockState>,
    session_id: String,
    rows: Option<i64>,
    cols: Option<i64>,
) -> Result<TerminalInfo, String> {
    let r = async {
        session_host::require_enabled(&settings)?;
        unlocked(&lock)?;
        let (rows, cols) = terminal::size(rows, cols);
        let session = host.get(&session_id).await?;
        session.open_terminal(this_computer(), rows, cols).await
    }
    .await;
    said("session_open_terminal", r)
}

/// `terminal_running` while the engine is still in its terminal, unless
/// `end` says to end it.
#[tauri::command]
pub async fn session_take_back(
    host: Host<'_>,
    lock: State<'_, AppLockState>,
    session_id: String,
    end: Option<bool>,
) -> Result<(), String> {
    let r = async {
        unlocked(&lock)?;
        let session = host.get(&session_id).await?;
        session
            .take_back(end.unwrap_or(false), this_computer())
            .await
    }
    .await;
    said("session_take_back", r)
}

/// Continue here what began in a terminal under the engine's own id.
#[tauri::command]
pub async fn session_continue(
    host: Host<'_>,
    settings: State<'_, Arc<SettingsManager>>,
    lock: State<'_, AppLockState>,
    engine_id: Option<String>,
    external_id: String,
) -> Result<SessionRow, String> {
    let r = async {
        session_host::require_enabled(&settings)?;
        unlocked(&lock)?;
        let engine = engine_id.as_deref().unwrap_or("claude-code");
        let session = host.adopt(engine, &external_id, |_| Ok(())).await?;
        let row = session.status.borrow().session.clone();
        Ok(row)
    }
    .await;
    said("session_continue", r)
}

fn unlocked(lock: &AppLockState) -> Result<(), HostError> {
    if lock.is_locked() {
        return Err(HostError::new("locked", LOCKED_ERROR));
    }
    Ok(())
}

// ─── files ──────────────────────────────────────────────────────────────────

/// Keep a file for a message that is about to be sent. In one piece, base64:
/// it goes from this page to this process, and is 25 MB at most.
#[tauri::command]
pub async fn session_attach(
    host: Host<'_>,
    settings: State<'_, Arc<SettingsManager>>,
    lock: State<'_, AppLockState>,
    session_id: String,
    name: String,
    mime: Option<String>,
    data: String,
) -> Result<Value, String> {
    let r = attach(&host, &settings, &lock, &session_id, &name, mime, data).await;
    said("session_attach", r)
}

async fn attach(
    host: &SessionHost,
    settings: &SettingsManager,
    lock: &AppLockState,
    session_id: &str,
    name: &str,
    mime: Option<String>,
    data: String,
) -> Result<Value, HostError> {
    session_host::require_enabled(settings)?;
    unlocked(lock)?;
    let session = host.get(session_id).await?;
    // Base64 is 4 characters for 3 bytes: refused before it is decoded.
    if data.len() as u64 / 4 * 3 > files::MAX_BYTES + 3 {
        return Err(files::too_large());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| HostError::new("invalid_request", "The file didn't arrive whole."))?;
    let mut upload = session
        .upload(name, mime.as_deref(), Some(bytes.len() as u64))
        .await?;
    upload.write(&bytes).await?;
    Ok(upload.finish(&session).await?.to_session_file())
}

/// Take back one that no message carries.
#[tauri::command]
pub async fn session_attachment_remove(
    host: Host<'_>,
    session_id: String,
    attachment_id: String,
) -> Result<(), String> {
    let r = async {
        let session = host.get(&session_id).await?;
        session.remove_attachment(&attachment_id).await
    }
    .await;
    said("session_attachment_remove", r)
}

/// An attachment's bytes, as an `ArrayBuffer`.
#[tauri::command]
pub async fn session_attachment_read(
    host: Host<'_>,
    session_id: String,
    attachment_id: String,
) -> Result<Response, String> {
    let r = read_attachment(&host, &session_id, &attachment_id).await;
    said("session_attachment_read", r).map(Response::new)
}

async fn read_attachment(
    host: &SessionHost,
    session_id: &str,
    attachment_id: &str,
) -> Result<Vec<u8>, HostError> {
    let session = host.get(session_id).await?;
    let file = session.attachment(attachment_id, false)?;
    tokio::fs::read(&file.path).await.map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            "not_found"
        } else {
            "internal"
        };
        HostError::new(code, format!("The file couldn't be read ({e})."))
    })
}

// ─── following one ──────────────────────────────────────────────────────────

/// What arrives on the channel: the server's WebSocket messages, and its
/// close.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SocketFrame {
    Message { data: String },
    Close { code: u16, reason: String },
}

/// What a browser reports for a connection that just ended: reconnect.
const CLOSE_ABNORMAL: u16 = 1006;

/// A followed conversation, on one page of one window.
struct Open {
    webview: String,
    tx: mpsc::UnboundedSender<Incoming>,
}

#[derive(Default)]
pub struct Sockets(Arc<Mutex<HashMap<String, Open>>>);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Sockets {
    fn open(
        &self,
        webview: &str,
        session_id: String,
        opened: Result<Arc<SessionHandle>, HostError>,
        channel: Channel<SocketFrame>,
        around: Around,
    ) -> String {
        let socket_id = uuid::Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let webview = webview.to_string();
        lock(&self.0).insert(socket_id.clone(), Open { webview, tx });
        let (all, id, last) = (self.0.clone(), socket_id.clone(), channel.clone());
        tokio::spawn(async move {
            let incoming = futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx));
            socket::serve(
                &session_id,
                opened,
                Out(channel),
                incoming,
                &around,
                // Nobody can revoke this computer, and when the app quits
                // its windows go with it.
                std::future::pending(),
                std::future::pending(),
            )
            .await;
            lock(&all).remove(&id);
            // A WebSocket that goes away tells its page by going away. Here
            // it has to be said; a page that heard why already ignores it.
            let (code, reason) = (CLOSE_ABNORMAL, String::new());
            let _ = last.send(SocketFrame::Close { code, reason });
        });
        socket_id
    }

    fn send(&self, socket_id: &str, message: String) -> bool {
        lock(&self.0)
            .get(socket_id)
            .is_some_and(|open| open.tx.send(Incoming::Text(message)).is_ok())
    }

    /// Dropping its sender ends the connection.
    fn close(&self, socket_id: &str) {
        lock(&self.0).remove(socket_id);
    }

    /// The page that followed these is gone (reloaded, or its window
    /// closed), and it can't say so itself. Left open, each would count as
    /// someone watching, and nobody would be told that a turn ended.
    pub fn close_webview(&self, webview: &str) {
        lock(&self.0).retain(|_, open| open.webview != webview);
    }
}

struct Out(Channel<SocketFrame>);

impl Wire for Out {
    async fn send(&mut self, message: String) -> bool {
        self.0.send(SocketFrame::Message { data: message }).is_ok()
    }

    async fn close(&mut self, code: u16, reason: &'static str) {
        let reason = reason.to_string();
        let _ = self.0.send(SocketFrame::Close { code, reason });
    }
}

/// The person at this computer.
struct Around {
    lock: AppLockState,
    settings: Arc<SettingsManager>,
    side: Arc<dyn HostSide>,
}

impl Surroundings for Around {
    fn share(&self) -> Option<&AccessCtx> {
        None
    }

    fn may(&self, _cap: Cap) -> bool {
        true
    }

    fn lock(&self) -> &AppLockState {
        &self.lock
    }

    fn check(&self, _frame: Frame<'_>) -> Result<(), String> {
        Ok(())
    }

    fn may_start(&self) -> BoxFuture<'_, Result<(), HostError>> {
        Box::pin(async { session_host::require_enabled(&self.settings) })
    }

    fn may_set_mode(&self) -> BoxFuture<'_, Result<(), HostError>> {
        Box::pin(may_loosen(&*self.side))
    }

    fn may_skip_everything(&self) -> bool {
        true
    }

    fn actor(&self) -> Actor {
        this_computer()
    }
}

fn this_computer() -> Actor {
    Actor {
        via: "operator".to_string(),
        device_id: None,
        name: Some(HostIdentity::detect().device_name()),
        owner: Some(true),
    }
}

/// Follow a conversation. One that isn't there is said on the channel, as
/// the server says it on the socket: `not_found`, then close 4404.
#[tauri::command]
pub async fn session_socket_open(
    app: AppHandle,
    webview: Webview,
    host: Host<'_>,
    sockets: State<'_, Sockets>,
    session_id: String,
    channel: Channel<SocketFrame>,
) -> Result<String, String> {
    let around = Around {
        lock: app.state::<AppLockState>().inner().clone(),
        settings: app.state::<Arc<SettingsManager>>().inner().clone(),
        side: Arc::new(host_side(&app)),
    };
    let opened = host.get(&session_id).await;
    Ok(sockets.open(webview.label(), session_id, opened, channel, around))
}

/// `message`: one of the client messages of docs/chat/spec.md §6.1, as JSON.
#[tauri::command]
pub async fn session_socket_send(
    sockets: State<'_, Sockets>,
    socket_id: String,
    message: String,
) -> Result<(), String> {
    if sockets.send(&socket_id, message) {
        Ok(())
    } else {
        Err("session_socket_send: closed: This connection is closed.".to_string())
    }
}

#[tauri::command]
pub async fn session_socket_close(
    sockets: State<'_, Sockets>,
    socket_id: String,
) -> Result<(), String> {
    sockets.close(&socket_id);
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "sessions_tests.rs"]
mod tests;
