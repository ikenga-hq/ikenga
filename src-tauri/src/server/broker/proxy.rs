//! The broker's reverse proxy (G-PRINCIPAL §3 topology B; G-ACCESS R-3,
//! R-6 `<broker-proxy>`): a resolved principal's `/api/rpc` and `/pkgs/*`
//! (HTTP) and `/ws/*` (WebSocket) go to **that principal's** child and no
//! other — the child is chosen from the [`PrincipalCtx`], never from
//! anything the client sent.
//!
//! On the way through:
//!
//! * every client `X-Ikenga-*` header is stripped, as are `Cookie` (the
//!   broker's session cookie never reaches a child), `Authorization` and
//!   `Origin` (the broker has already applied the gate; the child sees a
//!   loopback request with its own per-child bearer);
//! * `X-Ikenga-Principal: <principal_id>` is added **for logging only** —
//!   the child never authorizes on it (§3);
//! * R-3 hooks: an `/api/rpc` body is parsed into `{cmd, args}` and
//!   [`RpcAuthorizer::authorize_rpc`] decides before anything is forwarded
//!   (default: allow); a `cmd` starting `access_` never reaches a child — the
//!   broker's [`AccessHandler`] answers it (default: `not_found`); and every
//!   client→child WebSocket data frame — **text and binary**, since the PTY
//!   socket takes binary frames as raw stdin — passes [`WsFrameHook`]
//!   (default: pass);
//! * a forwarded path is the path the broker routed and authorized: one with
//!   a dot-segment (raw or percent-encoded) or a backslash is refused, since
//!   the child's URL parser would resolve it to another route.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::{request::Parts, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio_tungstenite::tungstenite;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use super::children::ChildEndpoint;
use super::ws_registry::WsKey;
use super::BrokerState;
use crate::executor::Principal;
use crate::server::auth::{json_error, BoxFuture, Epochs, PrincipalCtx};

/// The largest `/api/rpc` body the broker parses (file writes ride RPC).
pub const MAX_RPC_BODY: usize = 64 * 1024 * 1024;

/// The R-3 verdict on one RPC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny {
        status: StatusCode,
        code: &'static str,
        message: String,
    },
}

/// R-3: called with the parsed `{cmd, args}` before an RPC is proxied.
pub trait RpcAuthorizer: Send + Sync {
    fn authorize_rpc<'a>(
        &'a self,
        ctx: &'a PrincipalCtx,
        req: &'a Parts,
        cmd: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, Decision>;

    /// Whether [`answered`](Self::answered) wants this command's answer.
    fn follows(&self, _cmd: &str) -> bool {
        false
    }

    /// The child answered an allowed command this hook [`follows`](Self::follows)
    /// with `{ok, data, …}`. Must not wait: the answer is on its way back.
    fn answered(&self, _narrowing: &Narrowing, _cmd: &str, _args: &Value, _reply: &Value) {}
}

/// The default: every resolved principal may call every arm of its own
/// child (topology B makes that safe by construction).
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowAll;

impl RpcAuthorizer for AllowAll {
    fn authorize_rpc<'a>(
        &'a self,
        _ctx: &'a PrincipalCtx,
        _req: &'a Parts,
        _cmd: &'a str,
        _args: &'a Value,
    ) -> BoxFuture<'a, Decision> {
        Box::pin(async { Decision::Allow })
    }
}

/// R-3: the broker-side `access_*` arms.
pub trait AccessHandler: Send + Sync {
    fn handle<'a>(
        &'a self,
        ctx: &'a PrincipalCtx,
        req: &'a Parts,
        cmd: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, Response>;
}

/// The default until WP-74: no `access_*` arm exists.
#[derive(Debug, Default, Clone, Copy)]
pub struct AccessNotFound;

impl AccessHandler for AccessNotFound {
    fn handle<'a>(
        &'a self,
        _ctx: &'a PrincipalCtx,
        _req: &'a Parts,
        cmd: &'a str,
        _args: &'a Value,
    ) -> BoxFuture<'a, Response> {
        let msg = format!("not_found: no access command `{cmd}`");
        Box::pin(async move { json_error(StatusCode::NOT_FOUND, "not_found", &msg) })
    }
}

/// What to do with one client→child data frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameDecision {
    Pass,
    /// Swallow this frame; keep the socket.
    Drop,
    /// Swallow this frame and answer the client with this text control
    /// frame (G-ACCESS §1.6's `{type:"error",code:"forbidden",…}` refusal);
    /// keep the socket.
    Reply(String),
    /// Close the socket with this code and reason.
    Close {
        code: u16,
        reason: String,
    },
}

/// One client→child data frame, as the hook sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientFrame<'a> {
    Text(&'a str),
    /// `pty_ws` writes a binary frame straight to the PTY's stdin, so a
    /// read-only / share policy (WP-74) **must** gate these as well as text.
    Binary(&'a [u8]),
}

/// R-3: the client→child WebSocket frame hook. It sees every text **and**
/// binary frame (R-3 names a text-frame hook; binary frames are PTY input
/// too, so a hook that saw only text could be bypassed). Ping, pong and
/// close are control frames and pass.
///
/// `narrowing` is the socket's [`Narrowing`], decided once at the handshake
/// (G-ACCESS §1.4: effective caps are per handshake, never re-read per
/// frame from shared state).
pub trait WsFrameHook: Send + Sync {
    fn client_frame(
        &self,
        ctx: &PrincipalCtx,
        narrowing: &Narrowing,
        path: &str,
        frame: ClientFrame<'_>,
    ) -> FrameDecision;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct PassFrames;

impl WsFrameHook for PassFrames {
    fn client_frame(
        &self,
        _ctx: &PrincipalCtx,
        _narrowing: &Narrowing,
        _path: &str,
        _frame: ClientFrame<'_>,
    ) -> FrameDecision {
        FrameDecision::Pass
    }
}

/// G-ACCESS §1.4 / §4.5.2–§4.5.3: what one proxied request or WebSocket is
/// narrowed to, decided **once** — per request, or per WebSocket handshake —
/// by the [`Narrower`] hook before anything is proxied.
#[derive(Clone, Default)]
pub struct Narrowing {
    /// Set on the upstream request after every client `X-Ikenga-*` header
    /// was stripped: `X-Ikenga-Caps` on every request, plus the
    /// `X-Ikenga-Share-*` set on a share (§4.5.3).
    pub headers: Vec<(HeaderName, HeaderValue)>,
    /// The child to proxy to. `None` = the caller's own; a share routes into
    /// the Owner's child (§4.5.1 — `access::share::broker_select`, WP-76).
    /// `X-Ikenga-Principal` names the target.
    pub target: Option<Principal>,
    /// The hook's own per-request / per-socket snapshot (WP-74a: the
    /// broker's `AccessCtx`). [`rpc_proxy`] puts the whole `Narrowing` in
    /// the request extensions before [`RpcAuthorizer`] / [`AccessHandler`]
    /// run, and [`WsFrameHook`] receives it per frame, so neither recomputes
    /// it nor reads a shared cache.
    pub snapshot: Option<Arc<dyn std::any::Any + Send + Sync>>,
}

impl std::fmt::Debug for Narrowing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Narrowing")
            .field("headers", &self.headers)
            .field("target", &self.target.as_ref().map(|p| p.id))
            .field("snapshot", &self.snapshot.is_some())
            .finish()
    }
}

impl Narrowing {
    /// A header this narrowing sets, as text.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.as_str() == name)
            .and_then(|(_, v)| v.to_str().ok())
    }

    /// The hook's snapshot, if it is a `T`.
    pub fn snapshot<T: std::any::Any + Send + Sync>(&self) -> Option<&T> {
        self.snapshot.as_deref().and_then(|s| s.downcast_ref::<T>())
    }
}

/// Why a request was refused before it was proxied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

/// G-ACCESS §4.5.2–§4.5.3: decide a request's / socket's [`Narrowing`]
/// (effective caps, share selection, target child). A refusal answers the
/// client and nothing is proxied (e.g. a share that doesn't exist: `404`).
pub trait Narrower: Send + Sync {
    fn narrow<'a>(
        &'a self,
        ctx: &'a PrincipalCtx,
        req: &'a Parts,
    ) -> BoxFuture<'a, Result<Narrowing, Refusal>>;
}

/// WP-20's default: no narrowing headers, the caller's own child.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoNarrowing;

impl Narrower for NoNarrowing {
    fn narrow<'a>(
        &'a self,
        _ctx: &'a PrincipalCtx,
        _req: &'a Parts,
    ) -> BoxFuture<'a, Result<Narrowing, Refusal>> {
        Box::pin(async { Ok(Narrowing::default()) })
    }
}

fn refused(r: Refusal) -> Response {
    json_error(r.status, r.code, &r.message)
}

/// The narrowing header (§4.5.3). Set only by the broker; a client's copy is
/// stripped with every other `x-ikenga-*` header.
pub const CAPS_HEADER: &str = "x-ikenga-caps";
pub use crate::access::ADMIN_HEADER;

/// The header the broker adds for the child's logs.
pub const PRINCIPAL_HEADER: &str = "x-ikenga-principal";

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

/// The header names a `Connection:` value lists: hop-by-hop for this one
/// connection (RFC 9110 §7.6.1), so never forwarded.
fn connection_listed(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(axum::http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

/// The client headers a child may see.
pub fn upstream_headers(client: &HeaderMap) -> HeaderMap {
    let listed = connection_listed(client);
    let mut out = HeaderMap::new();
    for (name, value) in client {
        let n = name.as_str();
        if HOP_BY_HOP.contains(&n)
            || listed.iter().any(|l| l == n)
            || n.starts_with("x-ikenga-")
            || n.starts_with("sec-websocket-")
            || matches!(
                n,
                "host" | "content-length" | "cookie" | "authorization" | "origin"
            )
        {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out
}

/// The child response headers a client may see.
fn downstream_headers(child: &HeaderMap) -> HeaderMap {
    let listed = connection_listed(child);
    let mut out = HeaderMap::new();
    for (name, value) in child {
        let n = name.as_str();
        if HOP_BY_HOP.contains(&n) || n == "set-cookie" || listed.iter().any(|l| l == n) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out
}

/// Drop any `token=` from a query: under T1 it grants nothing, and it must
/// not be forwarded as if it were the child's credential. The key is
/// compared percent-decoded (`%74oken=` is the same parameter to the child).
pub fn strip_token_param(query: Option<&str>) -> Option<String> {
    strip_params(query, &["token"])
}

/// Drop every `keys` parameter (compared percent-decoded) from a query.
fn strip_params(query: Option<&str>, keys: &[&str]) -> Option<String> {
    let kept: Vec<&str> = query?
        .split('&')
        .filter(|p| {
            let key = p.split('=').next().unwrap_or_default().replace('+', " ");
            let key = percent_encoding::percent_decode_str(&key).decode_utf8_lossy();
            !p.is_empty() && !keys.contains(&key.as_ref())
        })
        .collect();
    (!kept.is_empty()).then(|| kept.join("&"))
}

/// Whether `path` reaches the child as the very route the broker matched:
/// no segment that is, once percent-decoded, `.` or `..` (the child's URL
/// parser resolves those, so `/pkgs/../api/rpc` would arrive as
/// `/api/rpc`), and no backslash, raw or encoded (a URL parser treats it as
/// `/` for http). A path that fails is refused, never normalised.
pub fn is_routable_path(path: &str) -> bool {
    path.starts_with('/')
        && path.split('/').all(|seg| {
            let decoded = percent_encoding::percent_decode_str(seg).collect::<Vec<u8>>();
            decoded != b"." && decoded != b".." && !decoded.contains(&b'\\')
        })
}

/// The path and query to forward — without `token=` and without the share
/// selector `share=` (G-ACCESS §4.5.2 step 6: the broker strips it; the
/// child learns the share only from `X-Ikenga-Share-*`) — or `None` if the
/// path isn't [routable](is_routable_path).
fn path_and_query(uri: &axum::http::Uri) -> Option<String> {
    let path = uri.path();
    if !is_routable_path(path) {
        return None;
    }
    Some(match strip_params(uri.query(), &["token", "share"]) {
        Some(q) => format!("{path}?{q}"),
        None => path.to_string(),
    })
}

fn bad_path() -> Response {
    json_error(
        StatusCode::BAD_REQUEST,
        "bad_request",
        "path segments `.`/`..` and backslashes are not allowed",
    )
}

fn child_unavailable(e: &anyhow::Error) -> Response {
    tracing::error!("principal child unavailable: {e:#}");
    json_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "child_unavailable",
        "your workspace process could not be started; try again shortly",
    )
}

/// Forward one HTTP request to the principal's child. A refused connection
/// (the child exited between requests) relaunches it and retries once — the
/// request never reached the old child, so the retry can't double it.
async fn forward(
    state: &BrokerState,
    narrowing: &Narrowing,
    ctx: &PrincipalCtx,
    method: Method,
    path_and_query: &str,
    headers: &HeaderMap,
    body: impl Into<Payload>,
) -> Response {
    let target = narrowing.target.as_ref().unwrap_or(&ctx.principal);
    forward_to(
        state,
        Reach::Launch(target),
        &narrowing.headers,
        method,
        path_and_query,
        headers,
        body.into(),
    )
    .await
}

/// A request body on its way to a child.
enum Payload {
    Whole(Bytes),
    /// Passed on as it arrives. It can be sent once, so it is only taken when
    /// the child's connection asks for it: a refused connection never does,
    /// and the retry still has it.
    Stream(Arc<std::sync::Mutex<Option<Body>>>),
}

impl From<Bytes> for Payload {
    fn from(b: Bytes) -> Self {
        Payload::Whole(b)
    }
}

impl From<Body> for Payload {
    fn from(b: Body) -> Self {
        Payload::Stream(Arc::new(std::sync::Mutex::new(Some(b))))
    }
}

impl Payload {
    fn to_body(&self) -> reqwest::Body {
        let slot = match self {
            Payload::Whole(b) => return b.clone().into(),
            Payload::Stream(slot) => slot.clone(),
        };
        let taken = futures_util::stream::once(async move {
            let body = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            body.map(Body::into_data_stream)
                .ok_or_else(|| axum::Error::new("the upload was already sent"))
        });
        reqwest::Body::wrap_stream(futures_util::TryStreamExt::try_flatten(taken))
    }
}

/// Which child a forwarded request goes to, and whether it may be started.
enum Reach<'a> {
    /// An authenticated principal's child, launched if it is not running.
    Launch(&'a Principal),
    /// A child that must already be running (capability-token requests).
    RunningOnly(crate::executor::PrincipalId),
}

async fn forward_to(
    state: &BrokerState,
    reach: Reach<'_>,
    extra_headers: &[(HeaderName, HeaderValue)],
    method: Method,
    path_and_query: &str,
    headers: &HeaderMap,
    body: Payload,
) -> Response {
    let mut headers = upstream_headers(headers);
    for (name, value) in extra_headers {
        headers.insert(name.clone(), value.clone());
    }
    let target_id = match &reach {
        Reach::Launch(p) => p.id,
        Reach::RunningOnly(id) => *id,
    };
    let principal = target_id.to_string();
    for attempt in 0..2 {
        let endpoint = match &reach {
            Reach::Launch(target) => match state.children.endpoint(target).await {
                Ok(e) => e,
                Err(e) => return child_unavailable(&e),
            },
            Reach::RunningOnly(id) => match state.children.running_endpoint(*id).await {
                Some(e) => e,
                None => return (StatusCode::NOT_FOUND, "not found").into_response(),
            },
        };
        let sent = state
            .http
            .request(
                method.clone(),
                format!("http://{}{path_and_query}", endpoint.addr),
            )
            .headers(headers.clone())
            .bearer_auth(&*endpoint.token)
            .header(PRINCIPAL_HEADER, &principal)
            .body(body.to_body())
            .send()
            .await;
        match sent {
            Ok(resp) => {
                let mut out = Response::builder().status(resp.status());
                if let Some(h) = out.headers_mut() {
                    *h = downstream_headers(resp.headers());
                }
                return out
                    .body(Body::from_stream(resp.bytes_stream()))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            }
            Err(e) if e.is_connect() && attempt == 0 => {
                state.children.invalidate(target_id, &endpoint).await;
            }
            Err(e) => {
                tracing::warn!("proxy to principal child {target_id}: {e}");
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "bad_gateway",
                    "your workspace process did not answer",
                );
            }
        }
    }
    json_error(
        StatusCode::BAD_GATEWAY,
        "bad_gateway",
        "your workspace process did not answer",
    )
}

// ─── G-ACCESS §4.5 share functions (WP-76) ──────────────────────────────────

/// The broker's handle on owner children for the access layer
/// (`access::share::OwnerCalls`, installed at broker boot): the two
/// `internal` arms — `share_project_info` (validate a project on invite
/// issue, warm the child's share-root cache on a share's WebSocket
/// handshake) and `notifications_record_access` (the first `invite`
/// producer) — and closing a member's sockets when its caps change.
///
/// An internal call is the broker's own request: the per-child bearer, the
/// [`crate::access::INTERNAL_CALL_HEADER`] marker, `X-Ikenga-Principal` for
/// the child's logs, and **no** caps or share header (§4.5.3: an internal
/// arm refuses any). It is never a relayed client request.
pub struct ShareChildCalls {
    pub pool: sqlx::SqlitePool,
    pub children: Arc<super::children::Children>,
    pub http: reqwest::Client,
    pub ws: Arc<super::ws_registry::WsRegistry>,
}

impl ShareChildCalls {
    pub fn new(state: &BrokerState) -> Self {
        Self {
            pool: state.pool.clone(),
            children: state.children.clone(),
            http: state.http.clone(),
            ws: state.ws.clone(),
        }
    }

    async fn owner(
        &self,
        id: crate::executor::PrincipalId,
        cmd: &str,
    ) -> Result<Principal, crate::access::AccessError> {
        use crate::access::{AccessError, Code};
        let mut conn = self.pool.acquire().await.map_err(AccessError::internal)?;
        match crate::server::operator::accounts::by_id(&mut conn, id)
            .await
            .map_err(AccessError::internal)?
        {
            Some(a) if !a.is_disabled() => Ok(a.principal()),
            // Their projects are still read (`access::people`), so one can
            // still be looked up; nothing else is asked of them.
            Some(a)
                if ["share_project_info", "handover_projects", "handover_export"].contains(&cmd)
                    && crate::access::people::is_ended(&mut conn, &a)
                        .await
                        .map_err(AccessError::internal)? =>
            {
                Ok(a.principal())
            }
            _ => Err(AccessError::new(Code::NotFound, "no such project")),
        }
    }
}

/// `"<code>: <message>"` (the child's RPC error) → an access error.
fn child_error(raw: &str) -> crate::access::AccessError {
    use crate::access::{AccessError, Code};
    let (head, msg) = raw.split_once(':').unwrap_or(("", raw));
    let code = match head.trim() {
        "not_found" => Code::NotFound,
        "forbidden" => Code::Forbidden,
        "invalid_request" => Code::InvalidRequest,
        "gone" => Code::Gone,
        "conflict" => Code::Conflict,
        _ => Code::Internal,
    };
    AccessError::new(code, msg.trim().to_string())
}

impl crate::access::share::OwnerCalls for ShareChildCalls {
    fn call<'a>(
        &'a self,
        owner: crate::executor::PrincipalId,
        cmd: &'a str,
        args: Value,
    ) -> crate::access::share::BoxFuture<'a, Result<Value, crate::access::AccessError>> {
        Box::pin(async move {
            use crate::access::{AccessError, Code};
            let principal = self.owner(owner, cmd).await?;
            let body = serde_json::json!({ "cmd": cmd, "args": args });
            for attempt in 0..2 {
                let endpoint = self.children.endpoint(&principal).await.map_err(|e| {
                    AccessError::new(
                        Code::Internal,
                        format!("the owner's workspace is unavailable: {e:#}"),
                    )
                })?;
                let sent = self
                    .http
                    .post(format!("http://{}/api/rpc", endpoint.addr))
                    .bearer_auth(&*endpoint.token)
                    .header(PRINCIPAL_HEADER, principal.id.to_string())
                    .header(crate::access::INTERNAL_CALL_HEADER, "1")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(body.to_string())
                    .send()
                    .await;
                match sent {
                    Ok(resp) => {
                        let bytes = resp.bytes().await.map_err(AccessError::internal)?;
                        let v: Value =
                            serde_json::from_slice(&bytes).map_err(AccessError::internal)?;
                        if v.get("ok").and_then(Value::as_bool) == Some(true) {
                            return Ok(v.get("data").cloned().unwrap_or(Value::Null));
                        }
                        let err = v
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("internal: error");
                        return Err(child_error(err));
                    }
                    Err(e) if e.is_connect() && attempt == 0 => {
                        self.children.invalidate(principal.id, &endpoint).await;
                    }
                    Err(e) => return Err(AccessError::internal(e)),
                }
            }
            Err(AccessError::new(
                Code::Internal,
                "the owner's workspace did not answer",
            ))
        })
    }

    fn close_principal(&self, principal: crate::executor::PrincipalId) -> usize {
        let close = crate::access::sockets::Close::CAPS_CHANGED;
        self.ws.close_where(
            super::ws_registry::CloseReason {
                code: close.code,
                reason: close.reason,
            },
            |k| k.principal_id == principal,
        )
    }
}

/// A child's answer, read here and passed on unchanged. `None` when it is not
/// JSON the broker can read.
async fn read_reply(resp: Response) -> (Response, Option<Value>) {
    let (parts, body) = resp.into_parts();
    match axum::body::to_bytes(body, MAX_RPC_BODY).await {
        Ok(bytes) => {
            let reply = serde_json::from_slice(&bytes).ok();
            (Response::from_parts(parts, Body::from(bytes)), reply)
        }
        Err(e) => {
            tracing::warn!("a principal child's answer broke off: {e}");
            let lost = json_error(
                StatusCode::BAD_GATEWAY,
                "bad_gateway",
                "your workspace process did not answer",
            );
            (lost, None)
        }
    }
}

/// `POST /api/rpc` → R-3 → the principal's child.
pub async fn rpc_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_RPC_BODY).await {
        Ok(b) => b,
        Err(_) => {
            return json_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                "request body too large",
            )
        }
    };
    // Fail closed: what the broker can't parse it can't authorize.
    let Ok(Value::Object(mut payload)) = serde_json::from_slice::<Value>(&bytes) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "expected a JSON object {cmd, args}",
        );
    };
    let Some(Value::String(cmd)) = payload.remove("cmd") else {
        return json_error(StatusCode::BAD_REQUEST, "bad_request", "missing `cmd`");
    };
    let args = payload.remove("args").unwrap_or(Value::Null);

    // Decided once; the authorizer and the access handler read it back from
    // the request extensions.
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    parts.extensions.insert(narrowing.clone());

    if crate::access::is_broker_arm(&cmd) {
        // WP-C (R4-6a): the broker serves `access_*` itself, so the child's
        // lock gate never sees them. The lock lives in the caller's child:
        // ask it first, and refuse while locked. `server_health` stays
        // exempt, as it is on T0 (`rpc::APP_LOCK_EXEMPT_CMDS`).
        if cmd != "server_health" {
            match account_locked(&state, &ctx.principal).await {
                Ok(false) => {}
                Ok(true) => {
                    return axum::Json(serde_json::json!({
                        "ok": false,
                        "error": crate::server::shared::app_lock::LOCKED_ERROR,
                    }))
                    .into_response()
                }
                Err(res) => return res,
            }
        }
        return state.hooks.access.handle(&ctx, &parts, &cmd, &args).await;
    }
    match state
        .hooks
        .authorizer
        .authorize_rpc(&ctx, &parts, &cmd, &args)
        .await
    {
        Decision::Allow => {}
        Decision::Deny {
            status,
            code,
            message,
        } => return json_error(status, code, &message),
    }
    // Share mode: the Operator gate on the owner's drafts, and the ledger
    // approval for a commit, written by the broker as the authenticated
    // viewer; an approved commit is answered here and never forwarded
    // (`approvals`).
    let mut annotate_list = None;
    let owner_rows = OwnerRows {
        state: &state,
        narrowing: &narrowing,
        ctx: &ctx,
    };
    let bytes =
        match super::approvals::gate(&state.approvals, &ctx, &narrowing, &owner_rows, &cmd, &args)
            .await
        {
            Ok(super::approvals::Gated::Unchanged) => bytes,
            Ok(super::approvals::Gated::AnnotateList(view)) => {
                annotate_list = Some(view);
                bytes
            }
            Ok(super::approvals::Gated::Approved { draft_id }) => {
                return (
                    StatusCode::OK,
                    axum::Json(serde_json::json!({
                        "ok": true,
                        "data": { "draftId": draft_id, "approved": true },
                    })),
                )
                    .into_response();
            }
            Err(res) => return res,
        };
    // An admin's `fs_roots_*` call naming another principal goes to that
    // principal's child (`fs_roots_admin`); everything else is unchanged.
    let (narrowing, bytes) =
        match super::fs_roots_admin::route(&state, &ctx, narrowing, &cmd, &args, bytes).await {
            Ok(routed) => routed,
            Err(res) => return res,
        };
    if let Some(view) = annotate_list {
        // The rows are read, filtered to what the viewer may see and rewritten
        // here, so ask the child for an uncompressed body.
        let mut headers = parts.headers.clone();
        headers.remove(axum::http::header::ACCEPT_ENCODING);
        let resp = forward(
            &state,
            &narrowing,
            &ctx,
            Method::POST,
            "/api/rpc",
            &headers,
            bytes,
        )
        .await;
        return super::approvals::annotate_list(&state.approvals, resp, &view).await;
    }
    if state.hooks.authorizer.follows(&cmd) {
        // On a task of its own: a client that goes away neither cuts the
        // command short nor leaves it out of the audit log.
        let sent = tokio::spawn(async move {
            let mut headers = parts.headers;
            headers.remove(axum::http::header::ACCEPT_ENCODING);
            let resp = forward(
                &state,
                &narrowing,
                &ctx,
                Method::POST,
                "/api/rpc",
                &headers,
                bytes,
            )
            .await;
            let (resp, reply) = read_reply(resp).await;
            match reply {
                Some(reply) => state
                    .hooks
                    .authorizer
                    .answered(&narrowing, &cmd, &args, &reply),
                None => tracing::warn!("the answer to {cmd} was unreadable; not audited"),
            }
            resp
        });
        return sent.await.unwrap_or_else(|e| {
            tracing::error!("rpc proxy: {e}");
            json_error(
                StatusCode::BAD_GATEWAY,
                "bad_gateway",
                "your workspace process did not answer",
            )
        });
    }
    forward(
        &state,
        &narrowing,
        &ctx,
        Method::POST,
        "/api/rpc",
        &parts.headers,
        bytes,
    )
    .await
}

/// The owner's drafts, read through the owner's child with the viewer's own share
/// headers, for `approvals::gate`'s by-id checks: which row is this id, whatever
/// its status. A reply the broker cannot read in full is an error (the caller
/// fails closed), never "no such row".
struct OwnerRows<'a> {
    state: &'a BrokerState,
    narrowing: &'a Narrowing,
    ctx: &'a PrincipalCtx,
}

impl super::approvals::RowSource for OwnerRows<'_> {
    fn find<'a>(&'a self, draft_id: &'a str) -> BoxFuture<'a, Result<Option<Value>, ()>> {
        Box::pin(async move {
            let mut headers = HeaderMap::new();
            headers.insert(
                axum::http::header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            // `None` is the gate's active set (awaiting, edited, committed,
            // failed); the rest are the statuses it leaves out. The commands
            // that follow cannot act on those, but their answer must not tell
            // a viewer that a row they may not see exists.
            for status in [None, Some("sent"), Some("sending"), Some("rejected")] {
                let body = serde_json::json!({
                    "cmd": "pa_actions_list",
                    "args": { "status": status },
                });
                let resp = forward(
                    self.state,
                    self.narrowing,
                    self.ctx,
                    Method::POST,
                    "/api/rpc",
                    &headers,
                    Bytes::from(body.to_string()),
                )
                .await;
                if !resp.status().is_success()
                    || resp
                        .headers()
                        .contains_key(axum::http::header::CONTENT_ENCODING)
                {
                    return Err(());
                }
                let bytes = axum::body::to_bytes(resp.into_body(), super::approvals::MAX_LIST_BODY)
                    .await
                    .map_err(|_| ())?;
                let reply: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
                if reply.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(());
                }
                let rows = reply.get("data").and_then(Value::as_array).ok_or(())?;
                if let Some(row) = rows.iter().find(|r| r["id"].as_str() == Some(draft_id)) {
                    return Ok(Some(row.clone()));
                }
            }
            Ok(None)
        })
    }
}

/// Whether `principal`'s account is app-locked (WP-C), asked of its child as
/// an internal call (`app_lock_status`, the per-child bearer, no caps).
/// Fails closed: an answer the broker can't read is an error response, never
/// "unlocked".
async fn account_locked(state: &BrokerState, principal: &Principal) -> Result<bool, Response> {
    let body = serde_json::json!({ "cmd": "app_lock_status", "args": {} }).to_string();
    let unreadable = || {
        json_error(
            StatusCode::BAD_GATEWAY,
            "bad_gateway",
            "could not check whether your workspace is locked",
        )
    };
    for attempt in 0..2 {
        let endpoint = state
            .children
            .endpoint(principal)
            .await
            .map_err(|e| child_unavailable(&e))?;
        let sent = state
            .http
            .post(format!("http://{}/api/rpc", endpoint.addr))
            .bearer_auth(&*endpoint.token)
            .header(PRINCIPAL_HEADER, principal.id.to_string())
            .header(crate::access::INTERNAL_CALL_HEADER, "1")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .send()
            .await;
        match sent {
            Ok(resp) => {
                let bytes = resp.bytes().await.map_err(|_| unreadable())?;
                let v: Value = serde_json::from_slice(&bytes).map_err(|_| unreadable())?;
                if v.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(unreadable());
                }
                return v
                    .pointer("/data/locked")
                    .and_then(Value::as_bool)
                    .ok_or_else(unreadable);
            }
            Err(e) if e.is_connect() && attempt == 0 => {
                state.children.invalidate(principal.id, &endpoint).await;
            }
            Err(e) => {
                tracing::warn!("app lock check on principal child {}: {e}", principal.id);
                return Err(unreadable());
            }
        }
    }
    Err(unreadable())
}

/// `GET /pkgs/*` → the principal's child (its read-only pkg server).
pub async fn pkgs_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (parts, _body) = req.into_parts();
    if !matches!(parts.method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    forward(
        &state,
        &narrowing,
        &ctx,
        parts.method.clone(),
        &pq,
        &parts.headers,
        Bytes::new(),
    )
    .await
}

/// `GET|HEAD /api/fs/download?path=…` → the principal's (or, under a share, the
/// owner's) child, streamed through unbuffered (`forward` pipes the body).
///
/// Authorized as the `fs_read` arm it serves: the same `authorize_rpc` call
/// the RPC path makes, so class and caps are the same (`shared[Files]`) and a
/// share read is audited by the same hook. The child re-checks and narrows.
pub async fn fs_download_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (mut parts, _body) = req.into_parts();
    if !matches!(parts.method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let path = axum::extract::Query::<std::collections::HashMap<String, String>>::try_from_uri(
        &parts.uri,
    )
    .ok()
    .and_then(|q| q.0.get("path").cloned())
    .filter(|p| !p.is_empty());
    let Some(path) = path else {
        return json_error(StatusCode::BAD_REQUEST, "bad_request", "path is required");
    };
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    parts.extensions.insert(narrowing.clone());
    let args = serde_json::json!({ "path": path });
    match state
        .hooks
        .authorizer
        .authorize_rpc(&ctx, &parts, "fs_read", &args)
        .await
    {
        Decision::Allow => {}
        Decision::Deny {
            status,
            code,
            message,
        } => return json_error(status, code, &message),
    }
    forward(
        &state,
        &narrowing,
        &ctx,
        parts.method.clone(),
        &pq,
        &parts.headers,
        Bytes::new(),
    )
    .await
}

/// `/api/sessions/:id/attachments[/:attachment]` → the principal's (or, under
/// a share, the owner's) child. An upload is passed on as it arrives, never
/// held here.
///
/// Authorized as the `session_*` arm with the same rule
/// (`session_files::acts_as`), so class, caps and audit are that arm's. The
/// child re-checks, narrows, and enforces the size.
pub async fn session_files_proxy(
    State(state): State<Arc<BrokerState>>,
    axum::extract::Path(at): axum::extract::Path<std::collections::HashMap<String, String>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    parts.extensions.insert(narrowing.clone());
    let cmd = crate::server::session_files::acts_as(&parts.method);
    let args = serde_json::json!({ "sessionId": at.get("id") });
    let authorizer = &state.hooks.authorizer;
    if let Decision::Deny {
        status,
        code,
        message,
    } = authorizer.authorize_rpc(&ctx, &parts, cmd, &args).await
    {
        return json_error(status, code, &message);
    }
    let upload = parts.method == Method::POST;
    // The child counts what arrives; this only answers before it all does.
    let declared: Option<u64> = parts
        .headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse().ok());
    let max = crate::server::shared::session_host::files::MAX_BYTES;
    if upload && declared.is_some_and(|n| n > max) {
        let e = crate::server::shared::session_host::files::too_large();
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, e.code, &e.message);
    }
    let body = if upload {
        Payload::from(body)
    } else {
        Payload::from(Bytes::new())
    };
    forward(
        &state,
        &narrowing,
        &ctx,
        parts.method.clone(),
        &pq,
        &parts.headers,
        body,
    )
    .await
}

/// `GET /api/backup/export` → the principal's child.
pub async fn backup_export_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (parts, _body) = req.into_parts();
    if !matches!(parts.method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    forward(
        &state,
        &narrowing,
        &ctx,
        parts.method,
        &pq,
        &parts.headers,
        Bytes::new(),
    )
    .await
}

/// `POST /api/backup/import` → the principal's child.
pub async fn backup_import_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    if parts.method != Method::POST {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    let Some(_permit) = state.uploads.try_acquire(ctx.principal.id) else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let bytes = match tokio::time::timeout(
        state.uploads.read_timeout,
        axum::body::to_bytes(body, 100 * 1024 * 1024),
    )
    .await
    {
        Ok(Ok(b)) => b,
        Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    forward(
        &state,
        &narrowing,
        &ctx,
        parts.method,
        &pq,
        &parts.headers,
        bytes,
    )
    .await
}

/// The principal a viewer mount token names: its child mints
/// `<principal uuid, 32 hex (simple form)>_<random hex>`.
pub fn viewer_token_principal(token: &str) -> Option<crate::executor::PrincipalId> {
    let (prefix, rest) = token.split_once('_')?;
    if prefix.len() != 32 || rest.is_empty() || !prefix.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let uuid = uuid::Uuid::try_parse(prefix).ok()?;
    // `PrincipalId::from_str` is the canonical (lowercase, hyphenated, v7) gate.
    uuid.hyphenated().to_string().parse().ok()
}

/// `GET|HEAD|OPTIONS /__viewer/<token>/*` → the token's principal's child.
///
/// Deliberately outside `require_principal`: a viewer page is sandboxed to an
/// opaque origin, so its sub-resource requests carry no session cookie. The
/// URL token is the credential (see `ViewerService::register`). The broker
/// therefore (1) routes by the principal prefix inside the token, (2) only
/// ever to a child that is **already running** — it never launches one for a
/// cookie-less request, and a mount lives in the child's memory, so no child
/// means no valid token — and (3) lets the child validate the token itself.
pub async fn viewer_proxy(State(state): State<Arc<BrokerState>>, req: Request) -> Response {
    let (parts, _body) = req.into_parts();
    if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let token = parts
        .uri
        .path()
        .strip_prefix("/__viewer/")
        .and_then(|tail| tail.split('/').next());
    let Some(pid) = token.and_then(viewer_token_principal) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    // OPTIONS (CORS preflight from the sandboxed page) is answered by the
    // child too, so one code path owns the viewer's headers.
    forward_to(
        &state,
        Reach::RunningOnly(pid),
        &[],
        parts.method.clone(),
        &pq,
        &parts.headers,
        Bytes::new().into(),
    )
    .await
}

/// `GET /__pkg/<token>/…` — a package's own static files for its opaque frame,
/// which sends no cookie, so this is outside `require_principal` just like the
/// viewer mounts. Routing works exactly the same way: the token is prefixed
/// `<principal-uuid-simple>_<random>` by the minting child, so the principal is
/// read straight from it; the request is forwarded to that person's child only
/// if it is ALREADY running (`Reach::RunningOnly`) — never launched, so a stale
/// token cannot start a child. The child authorizes the token itself
/// (`pkg_static::mount_pkg`) and serves with CORS. GET/HEAD/OPTIONS only; a
/// traversal in the path is refused by the child's `safe_join`, the same guard
/// the viewer mounts rely on.
///
/// Device revoke: the broker (not the child) answers `access_device_revoke`, so
/// the child's `revoke_mounts_for` never runs for a broker-fronted session; a
/// `/__pkg` address therefore survives a revoke until it idles out (~1h). It
/// serves only that package's own static code — never account data — so the
/// window is acceptable, and the child still stops serving once it idles the
/// mount out or the child is not running.
pub async fn pkg_mount_proxy(State(state): State<Arc<BrokerState>>, req: Request) -> Response {
    let (parts, _body) = req.into_parts();
    if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Some(pq) = path_and_query(&parts.uri) else {
        return bad_path();
    };
    let token = parts
        .uri
        .path()
        .strip_prefix("/__pkg/")
        .and_then(|tail| tail.split('/').next());
    // Same token shape as the viewer mounts, so the same parser reads the
    // principal; an unprefixed or malformed token resolves to nobody → 404.
    let Some(pid) = token.and_then(viewer_token_principal) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    forward_to(
        &state,
        Reach::RunningOnly(pid),
        &[],
        parts.method.clone(),
        &pq,
        &parts.headers,
        Bytes::new().into(),
    )
    .await
}

/// How long the broker waits for a child to accept a WebSocket handshake.
pub const UPSTREAM_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

type Upstream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_upstream(
    endpoint: &ChildEndpoint,
    target: &Principal,
    path_and_query: &str,
    narrowing: &Narrowing,
) -> Result<Upstream, tungstenite::Error> {
    let mut request = format!("ws://{}{path_and_query}", endpoint.addr).into_client_request()?;
    let h = request.headers_mut();
    h.insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {}", endpoint.token))
            .map_err(|e| tungstenite::Error::HttpFormat(e.into()))?,
    );
    h.insert(
        HeaderName::from_static(PRINCIPAL_HEADER),
        HeaderValue::from_str(&target.id.to_string())
            .map_err(|e| tungstenite::Error::HttpFormat(e.into()))?,
    );
    for (name, value) in &narrowing.headers {
        h.insert(name.clone(), value.clone());
    }
    let (ws, _) = tokio::time::timeout(
        UPSTREAM_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| {
        tungstenite::Error::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "the principal child did not complete the WebSocket handshake",
        ))
    })??;
    Ok(ws)
}

fn is_refused(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(io) if io.kind() == std::io::ErrorKind::ConnectionRefused)
}

/// `GET /ws/*` (upgrade) → the principal's child. The upstream socket is
/// opened **before** the client's upgrade completes, so a child that can't
/// be reached is an HTTP error, not an instantly-closed socket.
///
/// I-8 across the handshake: the socket is registered **first**, before a
/// child is launched or reached (that can take up to `READY_TIMEOUT`), so a
/// logout, password change or epoch bump that lands meanwhile reaches it —
/// and one that landed between resolution and registration is caught by
/// [`WsRegistry::register`](super::ws_registry::WsRegistry::register)
/// itself. Then the [`StillValid`](super::ws_registry::StillValid) check
/// runs once, for CLI writes whose re-check pass already went by.
pub async fn ws_proxy(
    State(state): State<Arc<BrokerState>>,
    Extension(ctx): Extension<PrincipalCtx>,
    Extension(epochs): Extension<Epochs>,
    req: Request,
) -> Response {
    let (mut parts, _body) = req.into_parts();
    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };
    let uri = parts.uri.clone();
    let Some(pq) = path_and_query(&uri) else {
        return bad_path();
    };
    let key = WsKey::from_ctx(&ctx, epochs);
    let mut registration = state.ws.register(key.clone());
    match state.hooks.still_valid.still_valid(&key).await {
        Ok(true) => {}
        Ok(false) => return revoked_handshake(),
        Err(e) => {
            tracing::warn!("ws handshake re-check for {}: {e:#}", ctx.principal.id);
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "could not confirm the session; try again",
            );
        }
    }
    // G-ACCESS §1.4: the socket's caps (and share selection) are decided
    // once, here; the frame hook reads this snapshot for the socket's life.
    let narrowing = match state.hooks.narrower.narrow(&ctx, &parts).await {
        Ok(n) => n,
        Err(r) => return refused(r),
    };
    let target = narrowing
        .target
        .clone()
        .unwrap_or_else(|| ctx.principal.clone());
    let mut upstream = None;
    for attempt in 0..2 {
        let endpoint = match state.children.endpoint(&target).await {
            Ok(e) => e,
            Err(e) => return child_unavailable(&e),
        };
        match connect_upstream(&endpoint, &target, &pq, &narrowing).await {
            Ok(up) => {
                upstream = Some(up);
                break;
            }
            Err(e) if is_refused(&e) && attempt == 0 => {
                state.children.invalidate(target.id, &endpoint).await;
            }
            Err(tungstenite::Error::Http(resp)) => {
                let status =
                    StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
                return status.into_response();
            }
            Err(e) => {
                tracing::warn!("ws proxy to principal child {}: {e}", target.id);
                return StatusCode::BAD_GATEWAY.into_response();
            }
        }
    }
    let Some(mut upstream) = upstream else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    // Revoked while the child was launched or reached: refuse the upgrade.
    if registration.revoked().is_some() {
        let _ = upstream.close(None).await;
        return revoked_handshake();
    }
    let path = uri.path().to_string();
    ws.on_upgrade(move |client| async move {
        pump(state, ctx, narrowing, path, client, upstream, registration).await;
    })
}

fn revoked_handshake() -> Response {
    json_error(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "the session was revoked",
    )
}

fn to_upstream(msg: Message) -> tungstenite::Message {
    match msg {
        Message::Text(t) => tungstenite::Message::Text(t),
        Message::Binary(b) => tungstenite::Message::Binary(b),
        Message::Ping(p) => tungstenite::Message::Ping(p),
        Message::Pong(p) => tungstenite::Message::Pong(p),
        Message::Close(f) => {
            tungstenite::Message::Close(f.map(|f| tungstenite::protocol::CloseFrame {
                code: f.code.into(),
                reason: f.reason,
            }))
        }
    }
}

fn to_client(msg: tungstenite::Message) -> Option<Message> {
    Some(match msg {
        tungstenite::Message::Text(t) => Message::Text(t),
        tungstenite::Message::Binary(b) => Message::Binary(b),
        tungstenite::Message::Ping(p) => Message::Ping(p),
        tungstenite::Message::Pong(p) => Message::Pong(p),
        tungstenite::Message::Close(f) => Message::Close(f.map(|f| CloseFrame {
            code: f.code.into(),
            reason: f.reason,
        })),
        tungstenite::Message::Frame(_) => return None,
    })
}

fn close_frame(code: u16, reason: impl Into<String>) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into().into(),
    }))
}

/// Shuttle frames both ways until either side closes or the registry says
/// the credential was revoked (then: close `4401` to the client, close the
/// child's socket — the PTY or run behind it lives on).
async fn pump(
    state: Arc<BrokerState>,
    ctx: PrincipalCtx,
    narrowing: Narrowing,
    path: String,
    client: WebSocket,
    upstream: Upstream,
    mut registration: super::ws_registry::WsRegistration,
) {
    let (mut client_tx, mut client_rx) = client.split();
    let (mut up_tx, mut up_rx) = upstream.split();
    loop {
        tokio::select! {
            reason = &mut registration.closed => {
                if let Ok(reason) = reason {
                    let _ = client_tx.send(close_frame(reason.code, reason.reason)).await;
                }
                let _ = up_tx.send(tungstenite::Message::Close(None)).await;
                break;
            }
            msg = client_rx.next() => match msg {
                Some(Ok(Message::Close(frame))) => {
                    let _ = up_tx.send(to_upstream(Message::Close(frame))).await;
                    break;
                }
                Some(Ok(msg)) => {
                    let decision = match &msg {
                        Message::Text(t) => {
                            state.hooks.ws_frames.client_frame(&ctx, &narrowing, &path, ClientFrame::Text(t))
                        }
                        Message::Binary(b) => {
                            state.hooks.ws_frames.client_frame(&ctx, &narrowing, &path, ClientFrame::Binary(b))
                        }
                        // Ping / pong: control frames, not input.
                        _ => FrameDecision::Pass,
                    };
                    match decision {
                        FrameDecision::Pass => {
                            if up_tx.send(to_upstream(msg)).await.is_err() {
                                let _ = client_tx.send(close_frame(1011, "upstream gone")).await;
                                break;
                            }
                        }
                        FrameDecision::Drop => {}
                        FrameDecision::Reply(text) => {
                            if client_tx.send(Message::Text(text)).await.is_err() {
                                let _ = up_tx.send(tungstenite::Message::Close(None)).await;
                                break;
                            }
                        }
                        FrameDecision::Close { code, reason } => {
                            let _ = client_tx.send(close_frame(code, reason)).await;
                            let _ = up_tx.send(tungstenite::Message::Close(None)).await;
                            break;
                        }
                    }
                }
                Some(Err(_)) | None => {
                    let _ = up_tx.send(tungstenite::Message::Close(None)).await;
                    break;
                }
            },
            msg = up_rx.next() => match msg {
                Some(Ok(m)) => {
                    let closing = matches!(m, tungstenite::Message::Close(_));
                    if let Some(m) = to_client(m) {
                        if client_tx.send(m).await.is_err() {
                            let _ = up_tx.send(tungstenite::Message::Close(None)).await;
                            break;
                        }
                    }
                    if closing {
                        break;
                    }
                }
                Some(Err(_)) | None => {
                    let _ = client_tx.send(close_frame(1011, "upstream gone")).await;
                    break;
                }
            },
        }
    }
    let _ = client_tx.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_x_ikenga_headers_cookies_and_credentials_never_reach_a_child() {
        let mut h = HeaderMap::new();
        for (k, v) in [
            ("x-ikenga-principal", "someone-else"),
            ("x-ikenga-caps", "all"),
            ("X-Ikenga-Share-Owner", "x"),
            ("cookie", "ikenga_session=abc"),
            ("authorization", "Bearer guessed"),
            ("origin", "https://ik.example"),
            ("host", "ik.example"),
            ("connection", "keep-alive"),
            ("content-type", "application/json"),
            ("accept-language", "en"),
        ] {
            h.append(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        let up = upstream_headers(&h);
        let names: Vec<&str> = up.keys().map(|k| k.as_str()).collect();
        assert_eq!(names, ["content-type", "accept-language"]);
    }

    #[test]
    fn token_params_are_dropped_from_forwarded_queries() {
        assert_eq!(strip_token_param(None), None);
        assert_eq!(strip_token_param(Some("token=abc")), None);
        assert_eq!(
            strip_token_param(Some("spawn=true&token=abc&cols=80")).as_deref(),
            Some("spawn=true&cols=80")
        );
        // L74-1: the broker decides nothing from the rest of the query; it
        // forwards every other parameter byte for byte, so the child's
        // `Query<PtyQuery>` decodes exactly what the client sent and
        // re-checks `spawn` against `X-Ikenga-Caps` itself.
        assert_eq!(
            strip_token_param(Some("sp%61wn=tru%65&%74oken=abc&spawn=true")).as_deref(),
            Some("sp%61wn=tru%65&spawn=true")
        );
        assert_eq!(
            strip_token_param(Some("tokens=1")).as_deref(),
            Some("tokens=1")
        );
        // S3-5: an encoded key is the same parameter to the child.
        assert_eq!(
            strip_token_param(Some("%74oken=abc&a=1&%54OKEN=x")).as_deref(),
            Some("a=1&%54OKEN=x")
        );
        // G-ACCESS §4.5.2 step 6: the share selector is stripped too.
        assert_eq!(
            strip_params(Some("share=o%2Fp&cols=80&%73hare=x"), &["token", "share"]).as_deref(),
            Some("cols=80")
        );
    }

    /// S3-5: the child must see the route the broker matched.
    #[test]
    fn dot_segments_and_backslashes_are_not_routable() {
        for ok in [
            "/pkgs/studio/index.html",
            "/ws/pty/abc",
            "/pkgs/a/..b/c.js",
            "/pkgs/a/.hidden",
            "/pkgs/a//b",
        ] {
            assert!(is_routable_path(ok), "{ok}");
        }
        for bad in [
            "/pkgs/../api/rpc",
            "/pkgs/./x",
            "/pkgs/%2e%2e/api/rpc",
            "/pkgs/.%2E/api/rpc",
            "/pkgs/%2e/x",
            "/pkgs/a/..",
            "/pkgs/..%5capi/rpc",
            "/pkgs/a\\b",
            "pkgs/x",
        ] {
            assert!(!is_routable_path(bad), "{bad}");
        }
    }

    /// S3-8: a header named in `Connection:` is hop-by-hop for that hop.
    #[test]
    fn headers_named_by_connection_are_not_forwarded() {
        let mut h = HeaderMap::new();
        h.insert("connection", "close, X-Foo".parse().unwrap());
        h.insert("x-foo", "1".parse().unwrap());
        h.insert("x-bar", "2".parse().unwrap());
        let up = upstream_headers(&h);
        let names: Vec<&str> = up.keys().map(|k| k.as_str()).collect();
        assert_eq!(names, ["x-bar"]);
        let down = downstream_headers(&h);
        let names: Vec<&str> = down.keys().map(|k| k.as_str()).collect();
        assert_eq!(names, ["x-bar"]);
    }
}
