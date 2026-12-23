//! `/ws/chat/:id` — one device watching (and steering) one conversation
//! (docs/chat/spec.md §6). What is said over it is `session_host::socket`,
//! which the desktop shares; here is only the WebSocket, and who is on it.

use std::sync::Arc;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::response::IntoResponse;
use axum::Extension;
use futures_util::future::BoxFuture;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};

use super::pty_ws::{closed, SocketAccess};
use super::shared::app_lock::AppLockState;
#[cfg(all(test, unix))]
use super::shared::session_host::socket::CLOSE_NOT_FOUND;
use super::shared::session_host::socket::{self, Incoming, Surroundings, Wire};
use super::shared::session_host::{Actor, HostError};
use super::{rpc_sessions, AppState};
use crate::access::ws::{Frame, Route};
use crate::access::{AccessCtx, Cap, DaemonAccess};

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

struct Socket(SplitSink<WebSocket, Message>);

impl Wire for Socket {
    async fn send(&mut self, message: String) -> bool {
        self.0.send(Message::Text(message)).await.is_ok()
    }

    async fn close(&mut self, code: u16, reason: &'static str) {
        let frame = CloseFrame {
            code,
            reason: reason.into(),
        };
        let _ = self.0.send(Message::Close(Some(frame))).await;
    }
}

struct Around {
    state: Arc<AppState>,
    access: SocketAccess,
}

impl Surroundings for Around {
    fn share(&self) -> Option<&AccessCtx> {
        self.access.ctx.as_ref().filter(|c| c.share.is_some())
    }

    fn may(&self, cap: Cap) -> bool {
        self.access.may(cap)
    }

    fn lock(&self) -> &AppLockState {
        &self.state.app_lock
    }

    fn check(&self, frame: Frame<'_>) -> Result<(), String> {
        self.access.check(Route::Chat, frame)
    }

    fn may_start(&self) -> BoxFuture<'_, Result<(), HostError>> {
        Box::pin(rpc_sessions::require_enabled(&self.state))
    }

    fn may_skip_everything(&self) -> bool {
        rpc_sessions::may_skip_everything(self.access.ctx.as_ref())
    }

    fn actor(&self) -> Actor {
        rpc_sessions::actor(self.access.ctx.as_ref())
    }
}

async fn serve(ws: WebSocket, state: Arc<AppState>, id: String, mut access: SocketAccess) {
    let (tx, rx) = ws.split();
    let incoming = rx.filter_map(|m| {
        std::future::ready(match m {
            Ok(Message::Text(t)) => Some(Incoming::Text(t)),
            Ok(Message::Binary(b)) => Some(Incoming::Binary(b)),
            Ok(Message::Close(_)) | Err(_) => Some(Incoming::Closed),
            Ok(_) => None,
        })
    });
    let close = closed(access.take_closed());
    let mut shutdown = state.shutdown_tx.subscribe();
    let stopping = async move {
        let _ = shutdown.recv().await;
    };
    let opened = rpc_sessions::open_for(&state, access.ctx.as_ref(), &id).await;
    let around = Around { state, access };
    socket::serve(&id, opened, Socket(tx), incoming, &around, close, stopping).await;
}

#[cfg(all(test, unix))]
#[path = "chat_ws_tests.rs"]
mod tests;
