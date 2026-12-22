//! `/ws/chat/:id` — one device watching (and steering) one conversation
//! (docs/chat/spec.md §6).
//!
//! The conversation belongs to the session host (`shared::session_host`), not
//! to this socket: closing it stops nothing. The socket keeps one number, the
//! last event it sent, and reads what comes after it from the session's log.
//! So a device that is slow, locked or reconnecting is only behind, never
//! missing something, and never holds up the engine or another device.
//!
//! Client → server: `attach`, `prompt`, `unqueue`, `release_queue`, `cancel`,
//! `answer_question`, `set_model`, `set_mode`. `access::ws` says what each
//! needs. Server → client: `hello`, `reset`, `event`, `state`, `queued`,
//! `ack`, `error`. Permission asks are NOT answered here but through
//! `permission_decide`, which checks who may.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::response::IntoResponse;
use axum::Extension;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tracing::info;

use super::pty_ws::{close_message, closed, SocketAccess};
use super::shared::session_host::{log::Logged, HostError, SessionHandle, Status};
use super::{rpc_sessions, AppState};
use crate::access::sockets::Close;
use crate::access::ws::{Frame, Route};
use crate::access::{AccessCtx, Cap, DaemonAccess};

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
/// The server is stopping; reconnect.
const CLOSE_GOING_AWAY: u16 = 1001;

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
    Cancel,
    AnswerQuestion {
        request_id: String,
        answers: Map<String, Value>,
    },
    SetModel {
        model: String,
    },
    SetMode {
        mode: String,
    },
}

pub async fn chat_ws_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    access: Option<Extension<Arc<DaemonAccess>>>,
    ctx: Option<Extension<AccessCtx>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    // G-ACCESS §1.6: attaching needs `sessions`, checked at the handshake.
    let guard = SocketAccess::new(access.map(|Extension(a)| a), ctx.map(|Extension(c)| c))
        .with_target(format!("chat · {id}"));
    ws.on_upgrade(move |socket| super::activity::track_ws(serve(socket, state, id, guard)))
}

/// Why a socket stopped being served.
enum End {
    /// The other side went away, or takes nothing any more.
    Gone,
    Closed(Close),
}

struct Device {
    tx: SplitSink<WebSocket, Message>,
    session: Arc<SessionHandle>,
    ctx: Option<AccessCtx>,
    /// Last event sent; `None` until the device attached.
    cursor: Option<u64>,
}

/// `Err` ends the socket. Polls `close` too, so a revoked device is cut off
/// even while a send to it is stuck.
async fn send(
    tx: &mut SplitSink<WebSocket, Message>,
    close: &mut (impl std::future::Future<Output = Close> + Unpin),
    message: &Value,
) -> Result<(), End> {
    tokio::select! {
        biased;
        c = close => Err(End::Closed(c)),
        sent = tokio::time::timeout(SEND_TIMEOUT, tx.send(Message::Text(message.to_string()))) => {
            match sent {
                Ok(Ok(())) => Ok(()),
                _ => Err(End::Gone),
            }
        }
    }
}

fn error(e: &HostError) -> Value {
    json!({ "type": "error", "code": e.code, "message": e.message })
}

async fn serve(socket: WebSocket, state: Arc<AppState>, id: String, mut guard: SocketAccess) {
    let (mut tx, mut rx) = socket.split();
    let close = closed(guard.take_closed());
    tokio::pin!(close);
    let mut shutdown = state.shutdown_tx.subscribe();

    let session = match rpc_sessions::open_for(&state, guard.ctx.as_ref(), &id).await {
        Ok(s) => s,
        Err(e) => {
            // Not even that much is said behind a lock screen.
            state.app_lock.wait_unlocked().await;
            if send(&mut tx, &mut close, &error(&e)).await.is_ok() {
                let frame = CloseFrame {
                    code: CLOSE_NOT_FOUND,
                    reason: e.code.into(),
                };
                let _ = tx.send(Message::Close(Some(frame))).await;
                // Read what it had sent already (its `attach`): hanging up on
                // unread data can cost it the close code, and it would
                // reconnect forever.
                let drain = async { while let Some(Ok(_)) = rx.next().await {} };
                let _ = tokio::time::timeout(Duration::from_secs(2), drain).await;
            }
            return;
        }
    };
    let _attached = session.attached();
    let mut head = session.head.clone();
    let mut status = session.status.clone();
    let mut lock = state.app_lock.subscribe_lock();
    let mut device = Device {
        tx,
        session,
        ctx: guard.ctx.clone(),
        cursor: None,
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
                let more = device.events(&mut close, &state).await?;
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
            _ = shutdown.recv() => break End::Closed(Close {
                code: CLOSE_GOING_AWAY,
                reason: "server stopping",
            }),
            next = rx.next() => match next {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break End::Gone,
                Some(Ok(m)) => m,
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
            Message::Text(t) => Frame::Text(t),
            Message::Binary(b) => Frame::Binary(b),
            _ => continue,
        };
        let parsed = match frame {
            Frame::Text(t) => serde_json::from_str::<ClientMessage>(t),
            Frame::Binary(_) => serde_json::from_str("null"),
        };
        // WP-C (R4-6a): what arrives while the account is locked is dropped,
        // never kept for later: it must not run when someone unlocks. Read
        // from the lock itself, not from what the loop last saw. Attaching
        // runs nothing, and nothing is sent back until the unlock.
        if state.app_lock.is_locked() && !matches!(parsed, Ok(ClientMessage::Attach { .. })) {
            dropped += 1;
            if dropped.is_power_of_two() {
                info!("chat {id}: dropped {dropped} frame(s) while locked");
            }
            continue;
        }
        let reply = match guard.check(Route::Chat, frame) {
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
                        Ok(m) => act(&state, &device.session, guard.ctx.as_ref(), m).await,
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
        if state.app_lock.is_locked() {
            continue;
        }
        if let Err(end) = send(&mut device.tx, &mut close, &reply).await {
            break end;
        }
    };
    if let End::Closed(c) = &end {
        let _ =
            tokio::time::timeout(Duration::from_secs(1), device.tx.send(close_message(c))).await;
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
    state: &AppState,
    session: &SessionHandle,
    ctx: Option<&AccessCtx>,
    message: ClientMessage,
) -> Result<Value, HostError> {
    // docs/chat/spec.md §9.2: a share watches. Its member's words must not
    // run under the owner's login.
    if ctx.is_some_and(|c| c.share.is_some()) {
        return Err(HostError::new(
            "share_read_only",
            "Shared conversations can only be read.",
        ));
    }
    let by = rpc_sessions::actor(ctx);
    match message {
        // Handled by the socket's own loop.
        ClientMessage::Attach { .. } => Ok(json!({})),
        ClientMessage::Prompt { client_id, content } => {
            rpc_sessions::require_enabled(state).await?;
            let outcome = session.prompt(client_id, text_of(&content)?, by).await?;
            Ok(json!({ "status": outcome }))
        }
        ClientMessage::Unqueue { client_id } => {
            session.unqueue(client_id).await.map(|()| json!({}))
        }
        ClientMessage::ReleaseQueue => {
            rpc_sessions::require_enabled(state).await?;
            session.release_queue().await.map(|()| json!({}))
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
        ClientMessage::SetModel { model } => session.set_model(&model).await.map(|()| json!({})),
        ClientMessage::SetMode { mode } => session.set_mode(&mode).await.map(|()| json!({})),
    }
}

/// A prompt's text blocks, joined. Anything else is refused, not left out.
fn text_of(content: &[Value]) -> Result<String, HostError> {
    let texts: Option<Vec<&str>> = content
        .iter()
        .map(|b| match b["type"].as_str() {
            Some("text") => b["text"].as_str(),
            _ => None,
        })
        .collect();
    texts.map(|t| t.join("\n\n")).ok_or_else(|| {
        HostError::new(
            "unsupported_content",
            "Only text can be sent for now, not images or files.",
        )
    })
}

/// What this person may do here, so the view can say so before they try.
fn permissions(ctx: Option<&AccessCtx>) -> Value {
    let may = |cap| ctx.is_some_and(|c| c.share.is_none() && c.caps.contains(cap));
    let reason = match ctx {
        Some(c) if c.share.is_some() => Some("share_read_only"),
        _ if !may(Cap::Dispatch) => Some("view_only"),
        _ => None,
    };
    json!({
        "send": may(Cap::Dispatch),
        "set_mode": may(Cap::Approve),
        "reason": reason,
    })
}

impl Device {
    fn state_message(&self, kind: &str, status: &Status) -> Value {
        json!({
            "type": kind,
            "session": status.session,
            "turn_started_at": status.turn_started_at,
            // The terminal hand-off (§8) is not built: always this side.
            "controller": "conversation",
        })
    }

    fn queue_message(&self, status: &Status) -> Value {
        json!({ "type": "queued", "prompts": status.queue, "held": status.held })
    }

    async fn hello(
        &mut self,
        close: &mut (impl std::future::Future<Output = Close> + Unpin),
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
        hello["capabilities"] = json!(self.session.capabilities);
        hello["can"] = permissions(self.ctx.as_ref());
        send(&mut self.tx, close, &hello).await?;
        if from.is_some() && resumed.is_none() {
            let reset = json!({ "type": "reset", "epoch": log.epoch(), "after_seq": cursor });
            send(&mut self.tx, close, &reset).await?;
        }
        let queue = self.queue_message(status);
        send(&mut self.tx, close, &queue).await?;
        self.cursor = Some(cursor);
        Ok(())
    }

    async fn status(
        &mut self,
        close: &mut (impl std::future::Future<Output = Close> + Unpin),
        status: &Status,
    ) -> Result<(), End> {
        let state = self.state_message("state", status);
        send(&mut self.tx, close, &state).await?;
        let queue = self.queue_message(status);
        send(&mut self.tx, close, &queue).await
    }

    /// Send the next page of events. `true`: there are more.
    async fn events(
        &mut self,
        close: &mut (impl std::future::Future<Output = Close> + Unpin),
        state: &AppState,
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
            if state.app_lock.is_locked() {
                return Ok(false);
            }
            let seq = logged.seq;
            send(
                &mut self.tx,
                close,
                &event_message(self.ctx.as_ref(), logged),
            )
            .await?;
            self.cursor = Some(seq);
        }
        Ok(self.cursor < Some(self.session.log.last_seq()))
    }
}

/// One logged event as this device may see it. An event a share must not
/// see is replaced, not skipped, so its numbers still have no gaps.
pub(super) fn event_message(ctx: Option<&AccessCtx>, logged: Logged) -> Value {
    let Logged {
        seq,
        time,
        mut event,
    } = logged;
    if let Some(ctx) = ctx.filter(|c| c.share.is_some()) {
        // Which of the owner's devices did something is theirs to know.
        for key in ["from", "by"] {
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

#[cfg(all(test, unix))]
#[path = "chat_ws_tests.rs"]
mod tests;
