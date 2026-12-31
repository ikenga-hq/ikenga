//! One device's connection to one conversation (docs/chat/spec.md §6): what
//! is said, in which order, and what a locked or slow device gets. The same
//! code serves `ikenga-server`'s `/ws/chat/:id` (`server::chat_ws`) and the
//! desktop's `session_socket_*` commands (`commands::sessions`); each brings
//! a [`Wire`] to write to, a stream to read from, and its [`Surroundings`].
//!
//! The conversation belongs to the host, not to this connection: closing it
//! stops nothing. It keeps one number, the last event it sent, and reads what
//! comes after it from the session's log. So a device that is slow, locked or
//! reconnecting is only behind, never missing something, and never holds up
//! the engine or another device.
//!
//! Client → server: `attach`, `prompt`, `unqueue`, `release_queue`, `cancel`,
//! `answer_question`, `set_model`, `set_effort`, `switch_engine`, `set_mode`. `access::ws` says what each
//! needs. Server → client: `hello`, `reset`, `event`, `state`, `queued`,
//! `commands`, `ack`, `error`. Permission asks are NOT answered here but through
//! `permission_decide`, which checks who may.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::{Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tracing::info;

use super::driver::SlashCommand;
use super::files::PromptContent;
use super::log::Logged;
use super::{Actor, HostError, SessionHandle, Status};
use crate::access::sockets::Close;
use crate::access::ws::Frame;
use crate::access::{AccessCtx, Cap};
use crate::server::shared::app_lock::AppLockState;

/// What a device with nothing stored gets; older events are paged in with
/// `session_events`.
const RECENT_EVENTS: u64 = 200;
const PAGE: usize = 100;
/// A device that takes nothing for this long is dropped. It comes back from
/// where it was.
const SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// The conversation doesn't exist, or not for this account. Final: the
/// client stops reconnecting.
pub const CLOSE_NOT_FOUND: u16 = 4404;
/// The host is stopping; reconnect.
const CLOSE_GOING_AWAY: u16 = 1001;

/// The way out to the device.
pub trait Wire: Send {
    /// `false`: the other side is gone.
    fn send(&mut self, message: String) -> impl Future<Output = bool> + Send;
    fn close(&mut self, code: u16, reason: &'static str) -> impl Future<Output = ()> + Send;
}

/// What the device sent. The stream ends with the connection.
pub enum Incoming {
    Text(String),
    Binary(Vec<u8>),
    /// It is leaving.
    Closed,
}

/// Who is on the other end, and the process this runs in.
pub trait Surroundings: Send + Sync {
    /// Set for someone in a share: they see less, and only watch.
    fn share(&self) -> Option<&AccessCtx>;
    fn may(&self, cap: Cap) -> bool;
    fn lock(&self) -> &AppLockState;
    /// Whether this device's caps cover `frame`; the refusal if not.
    fn check(&self, frame: Frame<'_>) -> Result<(), String>;
    /// Whether new work may start here (the setting).
    fn may_start(&self) -> BoxFuture<'_, Result<(), HostError>>;
    /// Whether the permission mode may be changed here, beyond the caps.
    fn may_set_mode(&self) -> BoxFuture<'_, Result<(), HostError>> {
        Box::pin(std::future::ready(Ok(())))
    }
    /// Whether this person may choose the mode that asks nothing
    /// ([`super::skips_everything`]).
    fn may_skip_everything(&self) -> bool;
    /// Who is acting, for the log.
    fn actor(&self) -> Actor;
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    Attach {
        #[serde(default)]
        epoch: Option<String>,
        #[serde(default)]
        after_seq: Option<u64>,
    },
    Prompt {
        client_id: String,
        content: Vec<Value>,
    },
    Unqueue {
        client_id: String,
    },
    ReleaseQueue,
    Prepare,
    Cancel,
    AnswerQuestion {
        request_id: String,
        answers: Map<String, Value>,
    },
    SetModel {
        model: String,
    },
    /// `null`: the engine's usual one.
    SetEffort {
        effort: Option<String>,
    },
    SwitchEngine {
        engine: String,
        #[serde(default)]
        model: Option<String>,
    },
    SetMode {
        mode: String,
    },
}

/// Why a connection stopped being served.
enum End {
    /// The other side went away, or takes nothing any more.
    Gone,
    Closed(Close),
}

struct Device<'a, W, S> {
    wire: W,
    session: Arc<SessionHandle>,
    around: &'a S,
    /// Last event sent; `None` until the device attached.
    cursor: Option<u64>,
    /// The commands it was last told.
    commands: Arc<Vec<SlashCommand>>,
}

/// `Err` ends the connection. Polls `close` too, so a revoked device is cut
/// off even while a send to it is stuck.
async fn send(
    wire: &mut impl Wire,
    close: &mut (impl Future<Output = Close> + Unpin),
    message: &Value,
) -> Result<(), End> {
    tokio::select! {
        biased;
        c = close => Err(End::Closed(c)),
        sent = tokio::time::timeout(SEND_TIMEOUT, wire.send(message.to_string())) => {
            match sent {
                Ok(true) => Ok(()),
                _ => Err(End::Gone),
            }
        }
    }
}

fn error(e: &HostError) -> Value {
    json!({ "type": "error", "code": e.code, "message": e.message })
}

/// Serve one connection until it ends. `opened` is the conversation, or why
/// this device can't have it. `closed` cuts the device off; `stopping` is
/// this process going away.
pub async fn serve<W: Wire, S: Surroundings>(
    id: &str,
    opened: Result<Arc<SessionHandle>, HostError>,
    mut wire: W,
    mut incoming: impl Stream<Item = Incoming> + Unpin,
    around: &S,
    closed: impl Future<Output = Close>,
    stopping: impl Future<Output = ()>,
) {
    let app_lock = around.lock();
    let close = closed;
    tokio::pin!(close);
    tokio::pin!(stopping);
    let session = match opened {
        Ok(s) => s,
        Err(e) => {
            // Not even that much is said behind a lock screen.
            app_lock.wait_unlocked().await;
            if send(&mut wire, &mut close, &error(&e)).await.is_ok() {
                wire.close(CLOSE_NOT_FOUND, e.code).await;
                // Read what it had sent already (its `attach`): hanging up on
                // unread data can cost it the close code, and it would
                // reconnect forever.
                let drain = async { while incoming.next().await.is_some() {} };
                let _ = tokio::time::timeout(Duration::from_secs(2), drain).await;
            }
            return;
        }
    };
    let _attached = session.attached();
    let mut head = session.head.clone();
    let mut status = session.status.clone();
    let mut lock = app_lock.subscribe_lock();
    let mut device = Device {
        wire,
        session,
        around,
        cursor: None,
        commands: Default::default(),
    };
    info!("chat {id}: device attached");
    let mut dropped: u64 = 0;
    // Set by `attach`, sent once the account is unlocked.
    let mut hello: Option<Option<(String, u64)>> = None;

    let end = loop {
        let locked = *lock.borrow_and_update();
        let mut behind = false;
        if !locked {
            let caught_up = async {
                if let Some(from) = hello.take() {
                    let now = status.borrow_and_update().clone();
                    device.hello(&mut close, from, &now).await?;
                }
                head.borrow_and_update();
                let more = device.events(&mut close).await?;
                // After the events that led to it: a device never hears
                // "idle" before it has the end of the turn.
                if !more && device.cursor.is_some() && status.has_changed().unwrap_or(false) {
                    let now = status.borrow_and_update().clone();
                    device.status(&mut close, &now).await?;
                }
                Ok::<bool, End>(more)
            };
            match caught_up.await {
                Ok(more) => behind = more,
                Err(end) => break end,
            }
        }
        let attached = device.cursor.is_some() && !locked;
        let message = tokio::select! {
            biased;
            c = &mut close => break End::Closed(c),
            _ = &mut stopping => break End::Closed(Close {
                code: CLOSE_GOING_AWAY,
                reason: "server stopping",
            }),
            next = incoming.next() => match next {
                Some(Incoming::Closed) | None => break End::Gone,
                Some(m) => m,
            },
            _ = std::future::ready(()), if behind => continue,
            changed = lock.changed() => {
                if changed.is_err() { break End::Gone }
                continue
            }
            changed = head.changed(), if attached => {
                if changed.is_err() { break End::Gone }
                continue
            }
            changed = status.changed(), if attached => {
                if changed.is_err() { break End::Gone }
                // Seen by `has_changed` at the top.
                status.mark_changed();
                continue
            }
        };
        let frame = match &message {
            Incoming::Text(t) => Frame::Text(t),
            Incoming::Binary(b) => Frame::Binary(b),
            Incoming::Closed => break End::Gone,
        };
        let parsed = match frame {
            Frame::Text(t) => serde_json::from_str::<ClientMessage>(t),
            Frame::Binary(_) => serde_json::from_str("null"),
        };
        // WP-C (R4-6a): what arrives while the account is locked is dropped,
        // never kept for later: it must not run when someone unlocks. Read
        // from the lock itself, not from what the loop last saw. Attaching
        // runs nothing, and nothing is sent back until the unlock.
        if app_lock.is_locked() && !matches!(parsed, Ok(ClientMessage::Attach { .. })) {
            dropped += 1;
            if dropped.is_power_of_two() {
                info!("chat {id}: dropped {dropped} frame(s) while locked");
            }
            continue;
        }
        let reply = match around.check(frame) {
            Err(refusal) => {
                let mut v: Value = serde_json::from_str(&refusal).unwrap_or_default();
                if let Frame::Text(t) = frame {
                    name_request(&mut v, t);
                }
                v
            }
            Ok(()) => match parsed {
                Ok(ClientMessage::Attach { epoch, after_seq }) => {
                    hello = Some(epoch.zip(after_seq));
                    continue;
                }
                other => {
                    let result = match other {
                        Ok(m) => act(around, &device.session, m).await,
                        Err(_) => Err(HostError::new(
                            "invalid_request",
                            "That message isn't one this server understands.",
                        )),
                    };
                    let mut v = match result {
                        Ok(extra) => {
                            let mut v = json!({ "type": "ack" });
                            if let (Some(to), Value::Object(from)) = (v.as_object_mut(), extra) {
                                to.extend(from);
                            }
                            v
                        }
                        Err(e) => error(&e),
                    };
                    if let Frame::Text(t) = frame {
                        name_request(&mut v, t);
                    }
                    v
                }
            },
        };
        if app_lock.is_locked() {
            continue;
        }
        if let Err(end) = send(&mut device.wire, &mut close, &reply).await {
            break end;
        }
    };
    if let End::Closed(c) = &end {
        let _ =
            tokio::time::timeout(Duration::from_secs(1), device.wire.close(c.code, c.reason)).await;
    }
    info!("chat {id}: device left");
}

/// Say which message a reply is for: its type, and the id it carried.
fn name_request(reply: &mut Value, request: &str) {
    let Ok(request) = serde_json::from_str::<Value>(request) else {
        return;
    };
    for (from, to) in [
        ("type", "re"),
        ("client_id", "client_id"),
        ("request_id", "request_id"),
    ] {
        if let Some(s) = request.get(from).and_then(Value::as_str) {
            reply[to] = json!(s.chars().take(128).collect::<String>());
        }
    }
}

/// Do what a device asked. The caps were checked per message
/// (`access::ws::frame_needs`); this checks what caps don't cover.
async fn act(
    around: &impl Surroundings,
    session: &SessionHandle,
    message: ClientMessage,
) -> Result<Value, HostError> {
    // docs/chat/spec.md §9.2: a share watches. Its member's words must not
    // run under the owner's login.
    if around.share().is_some() {
        return Err(HostError::new(
            "share_read_only",
            "Shared conversations can only be read.",
        ));
    }
    let by = around.actor();
    match message {
        // Handled by the socket's own loop.
        ClientMessage::Attach { .. } => Ok(json!({})),
        ClientMessage::Prompt { client_id, content } => {
            around.may_start().await?;
            let content = PromptContent::parse(&content)?;
            if session.opens_up(&content.text) && !around.may(Cap::Approve) {
                return Err(HostError::new(
                    "not_from_here",
                    "Turning this on or off needs permission to approve.",
                ));
            }
            let outcome = session.prompt(client_id, content, by).await?;
            Ok(json!({ "status": outcome }))
        }
        ClientMessage::Unqueue { client_id } => {
            session.unqueue(client_id).await.map(|()| json!({}))
        }
        ClientMessage::ReleaseQueue => {
            around.may_start().await?;
            session.release_queue().await.map(|()| json!({}))
        }
        ClientMessage::Prepare => {
            around.may_start().await?;
            session.prepare();
            Ok(json!({}))
        }
        ClientMessage::Cancel => session
            .cancel()
            .await
            .map(|running| json!({ "was_running": running })),
        ClientMessage::AnswerQuestion {
            request_id,
            answers,
        } => session
            .answer_question(request_id, answers, by)
            .await
            .map(|()| json!({})),
        ClientMessage::SwitchEngine { engine, model } => session
            .switch_engine(&engine, model.as_deref(), by)
            .await
            .map(|()| json!({})),
        ClientMessage::SetModel { model } => session.set_model(&model).await.map(|()| json!({})),
        ClientMessage::SetEffort { effort } => session
            .set_effort(effort.as_deref())
            .await
            .map(|()| json!({})),
        ClientMessage::SetMode { mode } => {
            around.may_set_mode().await?;
            if super::skips_everything(&mode) && !around.may_skip_everything() {
                return Err(super::not_from_here());
            }
            session.set_mode(&mode).await.map(|()| json!({}))
        }
    }
}

/// What this person may do here, so the view can say so before they try.
fn permissions(around: &impl Surroundings) -> Value {
    let shared = around.share().is_some();
    let may = |cap| !shared && around.may(cap);
    let reason = if shared {
        Some("share_read_only")
    } else if !may(Cap::Dispatch) {
        Some("view_only")
    } else {
        None
    };
    json!({
        "send": may(Cap::Dispatch),
        "set_mode": may(Cap::Approve),
        "skip_everything": may(Cap::Approve) && around.may_skip_everything(),
        "reason": reason,
    })
}

impl<W: Wire, S: Surroundings> Device<'_, W, S> {
    fn state_message(&self, kind: &str, status: &Status) -> Value {
        let mut message = json!({
            "type": kind,
            "session": status.session,
            "turn_started_at": status.turn_started_at,
            "controller": status.controller(),
            // Another engine can have it since the last one.
            "capabilities": status.capabilities,
        });
        if self.around.share().is_none() {
            message["terminal"] = json!(status.terminal);
            message["reach"] = json!(status.reach);
        }
        message
    }

    fn queue_message(&self, status: &Status) -> Value {
        json!({ "type": "queued", "prompts": status.queue, "held": status.held })
    }

    async fn hello(
        &mut self,
        close: &mut (impl Future<Output = Close> + Unpin),
        from: Option<(String, u64)>,
        status: &Status,
    ) -> Result<(), End> {
        let log = &self.session.log;
        let last = log.last_seq();
        let resumed = from
            .as_ref()
            .filter(|(epoch, after)| epoch == log.epoch() && *after <= last)
            .map(|(_, after)| *after);
        let cursor = resumed.unwrap_or_else(|| log.recent_start(RECENT_EVENTS));
        let mut hello = self.state_message("hello", status);
        hello["epoch"] = json!(log.epoch());
        hello["first_seq"] = json!(if last == 0 { 0 } else { 1 });
        hello["last_seq"] = json!(last);
        hello["after_seq"] = json!(cursor);
        hello["can"] = permissions(self.around);
        send(&mut self.wire, close, &hello).await?;
        if from.is_some() && resumed.is_none() {
            let reset = json!({ "type": "reset", "epoch": log.epoch(), "after_seq": cursor });
            send(&mut self.wire, close, &reset).await?;
        }
        let queue = self.queue_message(status);
        send(&mut self.wire, close, &queue).await?;
        // It may be another one that attached on the same connection.
        self.commands = Default::default();
        self.commands(close, status).await?;
        self.cursor = Some(cursor);
        Ok(())
    }

    async fn status(
        &mut self,
        close: &mut (impl Future<Output = Close> + Unpin),
        status: &Status,
    ) -> Result<(), End> {
        let state = self.state_message("state", status);
        send(&mut self.wire, close, &state).await?;
        let queue = self.queue_message(status);
        send(&mut self.wire, close, &queue).await?;
        self.commands(close, status).await
    }

    /// Not in a share, which can't send any.
    async fn commands(
        &mut self,
        close: &mut (impl Future<Output = Close> + Unpin),
        status: &Status,
    ) -> Result<(), End> {
        if self.around.share().is_some() || self.commands == status.commands {
            return Ok(());
        }
        let message = json!({ "type": "commands", "commands": &*status.commands });
        send(&mut self.wire, close, &message).await?;
        self.commands = status.commands.clone();
        Ok(())
    }

    /// Send the next page of events. `true`: there are more.
    async fn events(
        &mut self,
        close: &mut (impl Future<Output = Close> + Unpin),
    ) -> Result<bool, End> {
        let Some(cursor) = self.cursor else {
            return Ok(false);
        };
        let page = match self.session.log.read_after(cursor, PAGE) {
            Ok(p) => p,
            Err(e) => {
                // It reconnects and tries again from the same place.
                tracing::error!("chat {}: {e}", self.session.id);
                return Err(End::Gone);
            }
        };
        for logged in page {
            // Checked per event: a lock takes effect at once, and the rest
            // is still in the log after the unlock.
            if self.around.lock().is_locked() {
                return Ok(false);
            }
            let seq = logged.seq;
            send(
                &mut self.wire,
                close,
                &event_message(self.around.share(), logged),
            )
            .await?;
            self.cursor = Some(seq);
        }
        Ok(self.cursor < Some(self.session.log.last_seq()))
    }
}

/// One logged event as this device may see it. An event a share must not
/// see is replaced, not skipped, so its numbers still have no gaps.
pub fn event_message(ctx: Option<&AccessCtx>, logged: Logged) -> Value {
    let Logged {
        seq,
        time,
        mut event,
    } = logged;
    if event["type"] == "engine_changed" {
        // What another process could resume the engine left behind with: as
        // `SessionRow::external_id`, for no device.
        if let Some(map) = event.as_object_mut() {
            map.remove("kept");
        }
    }
    if let Some(ctx) = ctx.filter(|c| c.share.is_some()) {
        // Which of the owner's devices did something is theirs to know.
        for key in ["from", "by", "terminal_id", "url"] {
            if let Some(map) = event.as_object_mut() {
                map.remove(key);
            }
        }
        if !crate::access::share::chat_event(ctx, &mut event) {
            event = json!({ "type": "hidden" });
        }
    }
    json!({ "type": "event", "seq": seq, "time": time, "event": event })
}
