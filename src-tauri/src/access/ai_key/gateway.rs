//! The way from a run to Anthropic, for runs on the shared key.
//!
//! A run's Claude Code sends its requests here, on this computer only, with
//! its pass. What may go on ([`ROUTES`]) is sent to one fixed address with
//! the key in place of the pass, and the answer comes back as it is made.
//! Nothing a request says can change where it goes.
//!
//! Before each message the spending limits are looked at, and afterwards what
//! it cost is worked out from the answer (`super::meter`). A request is
//! settled whatever becomes of it: each has a task of its own, which goes on
//! when the run that asked has gone.
//!
//! **What Claude Code does with a refusal** (tried with 2.1.358): it shows
//! the message, and asks again only where that can help.
//!
//! | | status | asked again |
//! |---|---|---|
//! | a limit is reached | 402 | no |
//! | the pass has ended, or the key is turned down | 403 | no |
//! | what is left is set aside for answers being made | 429 | after a while |

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{Request, State as Of};
use axum::http::header::{HeaderMap, HeaderName, HeaderValue};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch, OwnedSemaphorePermit, Semaphore};

use super::meter::{Asked, Counted, Meter};
use super::{key_is, lock, still_may, Home, Key, Pass, State, Vault};
use crate::access::spending::{after_request, before_request, May};
use crate::access::AccessStore;

const ANTHROPIC: &str = "https://api.anthropic.com";
const VERSION: &str = "2023-06-01";

/// All that is sent on, and whether it costs anything.
const ROUTES: [(Method, &str, bool); 3] = [
    (Method::POST, "/v1/messages", true),
    (Method::POST, "/v1/messages/count_tokens", false),
    (Method::GET, "/v1/models", false),
];

/// What Anthropic takes at most.
const MAX_BODY: usize = 32 * 1024 * 1024;
const BODY_WITHIN: Duration = Duration::from_secs(120);
/// An answer that isn't streamed is kept until it is counted, up to this.
const MAX_WHOLE: usize = 32 * 1024 * 1024;
const MAX_ERROR: usize = 64 * 1024;
/// Anthropic sends something every few seconds while it works on a stream,
/// and at the latest after ten minutes without one.
const SILENT_FOR: Duration = Duration::from_secs(15 * 60);
const EACH_AT_ONCE: usize = 32;
const ALL_AT_ONCE: usize = 512;
/// How long the server waits, when it stops, for requests to be settled.
const SETTLE_WITHIN: Duration = Duration::from_secs(5);

const ENDED: &str =
    "This can't use the shared Claude key any more. The key or who may use it has changed, or \
     this was started before the server was. Start it again to go on.";

// ─── Anthropic ──────────────────────────────────────────────────────────────

/// Where requests go. Only a test can say anywhere else.
pub struct Upstream {
    client: reqwest::Client,
    base: String,
}

impl Upstream {
    pub fn anthropic() -> anyhow::Result<Self> {
        Ok(Self {
            client: Self::client().https_only(true).build()?,
            base: ANTHROPIC.into(),
        })
    }

    #[cfg(test)]
    pub(super) fn stand_in(base: String) -> Self {
        Self {
            client: Self::client().no_proxy().build().unwrap(),
            base,
        }
    }

    fn client() -> reqwest::ClientBuilder {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(SILENT_FOR)
    }

    fn request(&self, method: Method, path: &str, key: &Key) -> Option<reqwest::RequestBuilder> {
        let mut secret = HeaderValue::from_str(key.expose()).ok()?;
        secret.set_sensitive(true);
        Some(
            self.client
                .request(method, format!("{}{path}", self.base))
                .header("x-api-key", secret)
                .header("accept-encoding", "identity"),
        )
    }

    /// The list of models: it is free, and needs a key that works.
    pub(super) async fn try_key(&self, key: &Key) -> State {
        let Some(request) = self.request(Method::GET, "/v1/models?limit=1", key) else {
            return State::Refused;
        };
        let answer = request
            .header("anthropic-version", VERSION)
            .timeout(Duration::from_secs(20))
            .send()
            .await;
        match answer.map(|a| a.status().as_u16()) {
            Ok(200) => State::Working,
            Ok(401 | 403) => State::Refused,
            _ => State::Unreachable,
        }
    }
}

// ─── the gateway ────────────────────────────────────────────────────────────

struct Gate {
    store: AccessStore,
    at_once: Mutex<HashMap<String, usize>>,
    all: Arc<Semaphore>,
}

/// The gateway of this process. Requests are taken until [`Running::stop`].
pub struct Running {
    gate: Arc<Gate>,
    task: tokio::task::JoinHandle<()>,
}

/// Start it, and share what there is to share. Once per store.
pub async fn start(
    store: AccessStore,
    vault: Arc<dyn Vault>,
    upstream: Upstream,
) -> anyhow::Result<Running> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let base_url = format!("http://{}", listener.local_addr()?);
    let gate = Arc::new(Gate {
        store: store.clone(),
        at_once: Mutex::default(),
        all: Arc::new(Semaphore::new(ALL_AT_ONCE)),
    });
    let home = Home {
        vault,
        upstream,
        base_url,
    };
    super::open_home(&store, home).await?;
    let app = axum::Router::new().fallback(serve).with_state(gate.clone());
    let task = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("shared key: the gateway stopped: {e}");
        }
    });
    Ok(Running { gate, task })
}

impl Running {
    /// End every pass, and give the requests under way a moment to be
    /// settled. Those that aren't are counted at the next start.
    pub async fn stop(self) {
        self.gate.store.ai_key().end_where(|_| true);
        let all = self.gate.all.acquire_many(ALL_AT_ONCE as u32);
        if tokio::time::timeout(SETTLE_WITHIN, all).await.is_err() {
            tracing::warn!("shared key: some requests are counted at the next start");
        }
        self.task.abort();
    }
}

/// One of the requests a person has under way.
struct Place {
    gate: Arc<Gate>,
    who: String,
    _all: OwnedSemaphorePermit,
}

impl Place {
    fn take(gate: &Arc<Gate>, who: &str) -> Option<Self> {
        let all = gate.all.clone().try_acquire_owned().ok()?;
        let mut at_once = lock(&gate.at_once);
        let n = at_once.entry(who.to_string()).or_default();
        if *n >= EACH_AT_ONCE {
            return None;
        }
        *n += 1;
        Some(Self {
            gate: gate.clone(),
            who: who.to_string(),
            _all: all,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut at_once = lock(&self.gate.at_once);
        if let Some(n) = at_once.get_mut(&self.who) {
            *n -= 1;
            if *n == 0 {
                at_once.remove(&self.who);
            }
        }
    }
}

enum Again {
    No,
    After(u32),
}

fn refuse(status: StatusCode, kind: &str, message: &str, again: Again) -> Response {
    let body = json!({ "type": "error", "error": { "type": kind, "message": message } });
    let mut r = Response::new(Body::from(body.to_string()));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static("application/json"));
    match again {
        Again::No => {
            h.insert("x-should-retry", HeaderValue::from_static("false"));
        }
        Again::After(seconds) => {
            h.insert("x-should-retry", HeaderValue::from_static("true"));
            h.insert("retry-after", HeaderValue::from(seconds));
        }
    }
    r
}

fn ended() -> Response {
    refuse(StatusCode::FORBIDDEN, "permission_error", ENDED, Again::No)
}

fn trouble(message: &str) -> Response {
    refuse(StatusCode::BAD_GATEWAY, "api_error", message, Again::No)
}

/// `?beta=true` and the like. Anything else has no business here.
fn plain_query(q: &str) -> bool {
    q.len() <= 256
        && q.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"=&_-.".contains(&b))
}

/// A header of Claude Code's that Anthropic should see. Never one that says
/// who is asking: that is the key's to say.
fn goes_on(name: &str) -> bool {
    matches!(name, "content-type" | "accept" | "user-agent" | "x-app")
        || (name.starts_with("anthropic-") && name != "anthropic-workspace-id")
        || name.starts_with("x-claude-code-")
        || name.starts_with("x-stainless-")
}

/// A header of Anthropic's that Claude Code should see.
fn comes_back(name: &str) -> bool {
    matches!(
        name,
        "content-type"
            | "request-id"
            | "retry-after"
            | "retry-after-ms"
            | "x-should-retry"
            | "cache-control"
    ) || (name.starts_with("anthropic-") && name != "anthropic-organization-id")
}

fn only(headers: &HeaderMap, which: fn(&str) -> bool) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in headers {
        if which(k.as_str()) {
            out.append(k, v.clone());
        }
    }
    out
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let v = headers.get("authorization")?.to_str().ok()?;
    v.strip_prefix("Bearer ").map(str::trim)
}

async fn serve(Of(gate): Of<Arc<Gate>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    let route = ROUTES
        .iter()
        .find(|(method, p, _)| *method == parts.method && *p == path);
    let Some((method, path, costs)) = route.cloned() else {
        return refuse(
            StatusCode::NOT_FOUND,
            "not_found_error",
            "The shared Claude key can't be used for this.",
            Again::No,
        );
    };
    let path = match parts.uri.query() {
        None => path.to_string(),
        Some(q) if plain_query(q) => format!("{path}?{q}"),
        Some(_) => return bad("This address isn't understood."),
    };

    // Nothing is read, and nobody else hears anything, without a pass.
    let store = &gate.store;
    let Some(pass) = bearer(&parts.headers).and_then(|t| store.ai_key().pass(t)) else {
        return ended();
    };
    match still_may(store, &pass).await {
        Ok(true) => {}
        Ok(false) => {
            store.ai_key().end_where(|p| p.id == pass.id);
            return ended();
        }
        Err(e) => {
            tracing::warn!("shared key: {e}");
            return trouble("Ikenga couldn't check who may use the shared Claude key.");
        }
    }
    let Some(place) = Place::take(&gate, &pass.whose.who) else {
        return refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limit_error",
            "Too many requests on the shared Claude key at once.",
            Again::After(3),
        );
    };
    let body = match tokio::time::timeout(BODY_WITHIN, axum::body::to_bytes(body, MAX_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                "This request is too large.",
                Again::No,
            )
        }
        Err(_) => return bad("This request didn't arrive."),
    };
    let asked = if costs {
        match serde_json::from_slice::<Value>(&body) {
            Ok(v) if v["model"].is_string() => Some(Asked::read(&v)),
            _ => return bad("This request isn't understood."),
        }
    } else {
        None
    };

    let key = match store.ai_key().key(&pass.key_id).await {
        Ok(key) => key,
        Err(e) => {
            tracing::error!("shared key: {e:#}");
            return trouble(
                "The shared Claude key couldn't be opened on this server. The owner can share \
                 it again in Settings.",
            );
        }
    };
    let Some(home) = store.ai_key().home.get() else {
        return ended();
    };
    let Some(request) = home.upstream.request(method, &path, &key) else {
        return trouble("The shared Claude key can't be used.");
    };
    let request = request.headers(only(&parts.headers, goes_on)).body(body);

    // From here on the request may cost something, so it isn't this one's to
    // give up when whoever asked goes away.
    let (head, answer) = oneshot::channel();
    tokio::spawn(async move {
        let work = Work {
            gate,
            pass,
            key,
            head: Some(head),
            _place: place,
        };
        work.run(request, asked).await;
    });
    answer
        .await
        .unwrap_or_else(|_| trouble("Something went wrong on the way to Anthropic."))
}

fn bad(message: &str) -> Response {
    refuse(
        StatusCode::BAD_REQUEST,
        "invalid_request_error",
        message,
        Again::No,
    )
}

/// One request, from the look at the limits until it is settled.
struct Work {
    gate: Arc<Gate>,
    pass: Arc<Pass>,
    key: Key,
    head: Option<oneshot::Sender<Response>>,
    _place: Place,
}

/// What a request that was let through will be settled with.
struct Open {
    id: String,
    meter: Meter,
    sent: Instant,
}

async fn is_over(ended: &mut watch::Receiver<bool>) {
    // An error is a pass that nobody has any more.
    let _ = ended.wait_for(|e| *e).await;
}

impl Work {
    fn say(&mut self, r: Response) {
        if let Some(head) = self.head.take() {
            let _ = head.send(r);
        }
    }

    async fn run(mut self, request: reqwest::RequestBuilder, asked: Option<Asked>) {
        let mut open = None;
        if let Some(asked) = asked {
            match before_request(&self.gate.store, &self.pass.whose, asked.at_most()).await {
                Ok(May::Go(id)) => {
                    open = Some(Open {
                        id,
                        meter: Meter::new(asked),
                        sent: Instant::now(),
                    });
                }
                Ok(May::Reached(message)) => {
                    return self.say(refuse(
                        StatusCode::PAYMENT_REQUIRED,
                        "billing_error",
                        &message,
                        Again::No,
                    ));
                }
                Ok(May::Later(message)) => {
                    return self.say(refuse(
                        StatusCode::TOO_MANY_REQUESTS,
                        "rate_limit_error",
                        &message,
                        Again::After(5),
                    ));
                }
                Err(e) => {
                    tracing::warn!("shared key: {e}");
                    return self.say(trouble("Ikenga couldn't check the spending limit."));
                }
            }
        }

        let mut ended_now = self.pass.ended.subscribe();
        let answer = {
            let mut head = self.head.take();
            let gone = async {
                match head.as_mut() {
                    Some(h) => h.closed().await,
                    None => std::future::pending().await,
                }
            };
            let got = tokio::select! {
                a = request.send() => Some(a),
                _ = is_over(&mut ended_now) => None,
                _ = gone => None,
            };
            self.head = head;
            got
        };
        let answer = match answer {
            None => {
                self.settle(open, Outcome::CutShort).await;
                return self.say(ended());
            }
            Some(Ok(answer)) => answer,
            Some(Err(e)) => {
                // Without the address, which is of no use to anybody.
                let e = e.without_url();
                tracing::warn!("shared key: no answer from Anthropic: {e}");
                let never_sent = e.is_connect() || e.is_builder();
                if never_sent {
                    self.key_is(State::Unreachable).await;
                    self.settle(open, Outcome::Nothing).await;
                } else {
                    self.settle(open, Outcome::CutShort).await;
                }
                return self.say(refuse(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "This server couldn't reach Anthropic.",
                    Again::After(5),
                ));
            }
        };

        let status = answer.status();
        if status == StatusCode::UNAUTHORIZED {
            self.key_is(State::Refused).await;
            self.settle(open, Outcome::Nothing).await;
            return self.say(refuse(
                StatusCode::FORBIDDEN,
                "permission_error",
                "Anthropic doesn't accept the shared Claude key any more. The owner can see this \
                 in Settings and share another one.",
                Again::No,
            ));
        }
        if !status.is_success() {
            self.settle(open, Outcome::Nothing).await;
            let r = self.failed(status, answer).await;
            return self.say(r);
        }
        self.key_is(State::Working).await;
        self.pass_on(answer, open, ended_now).await;
    }

    /// Anthropic's own refusal, in its own words.
    async fn failed(&self, status: StatusCode, mut answer: reqwest::Response) -> Response {
        if status.is_redirection() || status.is_informational() {
            return trouble("Anthropic gave an answer that isn't understood.");
        }
        let headers = only(answer.headers(), comes_back);
        let mut body = Vec::new();
        while let Ok(Some(piece)) = answer.chunk().await {
            body.extend_from_slice(&piece);
            if body.len() > MAX_ERROR {
                body.truncate(MAX_ERROR);
                break;
            }
        }
        // It never has the key in it. If it ever did, this is where it stops.
        let text = String::from_utf8_lossy(&body).replace(self.key.expose(), "…");
        let mut r = Response::new(Body::from(text));
        *r.status_mut() = status;
        *r.headers_mut() = headers;
        r
    }

    async fn pass_on(
        mut self,
        mut answer: reqwest::Response,
        mut open: Option<Open>,
        mut ended_now: watch::Receiver<bool>,
    ) {
        let headers = only(answer.headers(), comes_back);
        let stream = headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("text/event-stream"));
        let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
        let mut r = Response::new(Body::from_stream(futures_util::stream::unfold(
            rx,
            |mut rx| async move { rx.recv().await.map(|piece| (piece, rx)) },
        )));
        *r.status_mut() = answer.status();
        *r.headers_mut() = headers;
        r.headers_mut().insert(
            HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        );
        self.say(r);

        let mut whole = Vec::new();
        let how = loop {
            let piece = tokio::select! {
                biased;
                _ = is_over(&mut ended_now) => break Outcome::CutShort,
                _ = tx.closed() => break Outcome::CutShort,
                piece = answer.chunk() => piece,
            };
            let piece = match piece {
                Ok(Some(piece)) => piece,
                Ok(None) => break Outcome::Ended,
                Err(e) => {
                    tracing::warn!("shared key: an answer broke off: {}", e.without_url());
                    let _ = tx
                        .send(Err(std::io::Error::other("the answer broke off")))
                        .await;
                    break Outcome::CutShort;
                }
            };
            if let Some(o) = &mut open {
                if stream {
                    o.meter.piece(&piece);
                } else if whole.len() + piece.len() <= MAX_WHOLE {
                    whole.extend_from_slice(&piece);
                }
            }
            // Before the last piece, so that whatever is asked next is
            // looked at with this one counted.
            if open.as_ref().is_some_and(|o| o.meter.is_over()) {
                self.settle(open.take(), Outcome::Ended).await;
            }
            tokio::select! {
                sent = tx.send(Ok(piece)) => if sent.is_err() { break Outcome::CutShort },
                _ = is_over(&mut ended_now) => break Outcome::CutShort,
            }
        };
        if let (Some(o), false) = (&mut open, stream) {
            o.meter.whole(&whole);
        }
        self.settle(open, how).await;
        if how == Outcome::CutShort && *ended_now.borrow() {
            let last = if stream {
                let e = json!({ "type": "error", "error": {
                    "type": "permission_error", "message": ENDED,
                }});
                Ok(Bytes::from(format!("event: error\ndata: {e}\n\n")))
            } else {
                Err(std::io::Error::other("the pass has ended"))
            };
            let _ = tokio::time::timeout(Duration::from_secs(1), tx.send(last)).await;
        }
    }

    async fn key_is(&self, state: State) {
        key_is(&self.gate.store, &self.pass.key_id, state).await;
    }

    async fn settle(&self, open: Option<Open>, how: Outcome) {
        let Some(Open { id, meter, sent }) = open else {
            return;
        };
        let took = sent.elapsed();
        let Counted {
            micros,
            no_price_for,
            estimated,
        } = match how {
            Outcome::Nothing => Counted {
                micros: 0,
                no_price_for: None,
                estimated: false,
            },
            Outcome::Ended => meter.ended(took),
            Outcome::CutShort => meter.cut_short(took),
        };
        let mut mark = serde_json::Map::new();
        if let Some(model) = no_price_for {
            tracing::warn!("shared key: no price for {model:?}, counted at the highest");
            mark.insert("highest_price_for".into(), model.into());
        }
        if estimated {
            mark.insert("estimated".into(), true.into());
        }
        let mark = (!mark.is_empty()).then_some(Value::Object(mark));
        let whose = &self.pass.whose;
        if let Err(e) = after_request(&self.gate.store, &id, whose, micros, mark.as_ref()).await {
            tracing::error!("shared key: a cost couldn't be saved: {e}");
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    /// Nothing was made, so nothing is charged.
    Nothing,
    Ended,
    CutShort,
}
