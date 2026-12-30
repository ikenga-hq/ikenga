//! The way from a run to Anthropic, OpenAI or OpenRouter, for runs on a
//! shared key.
//!
//! A run's Claude Code, Codex or OpenCode sends its requests here, on this
//! computer only, with its pass. What may go on (`super::provider::ROUTES`)
//! is sent to one fixed address of the pass's own service with the key in
//! place of the pass, and the answer comes back as it is made. Nothing a
//! request says can change where it goes.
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
//!
//! What the other two do is in `super::provider`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{Request, State as Of};
use axum::http::header::{HeaderMap, HeaderName, HeaderValue};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};

use super::meter::{Asked, Counted, Listed, Meter};
use super::provider::{
    self, comes_back, goes_on, last_words, of_path, only_what_is_counted, Again, Tried, ROUTES,
};
use super::{key_is, still_may, Home, Key, State, Vault};
use crate::access::passes::{Pass, Place, Places};
use crate::access::spending::{after_request, before_request, May};
use crate::access::AccessStore;
use crate::server::shared::ai_provider::Provider::{self, Anthropic, OpenAi, OpenRouter};

const VERSION: &str = "2023-06-01";

/// Where each one's requests go.
const fn base(of: Provider) -> &'static str {
    match of {
        Anthropic => "https://api.anthropic.com",
        OpenAi => "https://api.openai.com",
        OpenRouter => "https://openrouter.ai",
    }
}

/// What Anthropic takes at most. The others name no figure.
const MAX_BODY: usize = 32 * 1024 * 1024;
const BODY_WITHIN: Duration = Duration::from_secs(120);
/// An answer that isn't streamed is kept until it is counted, up to this.
const MAX_WHOLE: usize = 32 * 1024 * 1024;
const MAX_ERROR: usize = 64 * 1024;
/// They send something every few seconds while they work on a stream, and
/// Anthropic at the latest after ten minutes without one.
const SILENT_FOR: Duration = Duration::from_secs(15 * 60);
const EACH_AT_ONCE: usize = 32;
const ALL_AT_ONCE: u32 = 512;
/// How long the server waits, when it stops, for requests to be settled.
const SETTLE_WITHIN: Duration = Duration::from_secs(5);

/// How long OpenRouter's list of prices is good for, and how long a request
/// waits for it at most.
const LIST_FOR: Duration = Duration::from_secs(6 * 60 * 60);
const LIST_WITHIN: Duration = Duration::from_secs(10);
/// After one that didn't come, until it is asked for again.
const LIST_AGAIN: Duration = Duration::from_secs(5 * 60);

fn ended_says(of: Provider) -> String {
    format!(
        "This can't use the shared {} key any more. The key or who may use it has changed, or \
         this was started before the server was. Start it again to go on.",
        of.key()
    )
}

// ─── the services ───────────────────────────────────────────────────────────

/// Where requests go. Only a test can say anywhere else.
pub struct Upstream {
    client: reqwest::Client,
    /// `None`: each at its own ([`base`]).
    stand_in: Option<String>,
    /// What OpenRouter's models cost, by their ids, and when that was asked.
    list: tokio::sync::Mutex<Option<(Instant, HashMap<String, Listed>)>>,
}

impl Upstream {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            client: Self::client().https_only(true).build()?,
            stand_in: None,
            list: Default::default(),
        })
    }

    fn base(&self, of: Provider) -> &str {
        self.stand_in.as_deref().unwrap_or(base(of))
    }

    /// All of them at one address.
    #[cfg(test)]
    pub(super) fn stand_in(base: String) -> Self {
        Self {
            client: Self::client().no_proxy().build().unwrap(),
            stand_in: Some(base),
            list: Default::default(),
        }
    }

    fn client() -> reqwest::ClientBuilder {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(SILENT_FOR)
    }

    fn request(
        &self,
        of: Provider,
        method: Method,
        path: &str,
        key: &Key,
    ) -> Option<reqwest::RequestBuilder> {
        let (name, secret) = match of {
            Anthropic => ("x-api-key", HeaderValue::from_str(key.expose())),
            OpenAi | OpenRouter => (
                "authorization",
                HeaderValue::from_str(&zeroize::Zeroizing::new(format!("Bearer {}", key.expose()))),
            ),
        };
        let mut secret = secret.ok()?;
        secret.set_sensitive(true);
        Some(
            self.client
                .request(method, format!("{}{path}", self.base(of)))
                .header(name, secret)
                .header("accept-encoding", "identity"),
        )
    }

    /// Ask for something that is free, and needs a key that works.
    pub(super) async fn try_key(&self, of: Provider, key: &Key) -> Tried {
        let path = match of {
            Anthropic => "/v1/models?limit=1",
            OpenAi => "/v1/models",
            OpenRouter => "/api/v1/key",
        };
        let Some(mut request) = self.request(of, Method::GET, path, key) else {
            return Tried::Refused;
        };
        if of == Anthropic {
            request = request.header("anthropic-version", VERSION);
        }
        let answer = request.timeout(Duration::from_secs(20)).send().await;
        let answer = match answer {
            Ok(answer) => answer,
            Err(_) => return Tried::Unreachable,
        };
        match answer.status().as_u16() {
            200 if of == OpenRouter => match read_json(answer).await {
                Ok(v) if manages(&v["data"]) => Tried::Manages,
                Ok(v) if v["data"].is_object() => Tried::Works,
                _ => Tried::Unreachable,
            },
            200 => Tried::Works,
            401 | 403 => Tried::Refused,
            _ => Tried::Unreachable,
        }
    }

    /// What OpenRouter's public list says of a model, for what is set aside.
    async fn listed(&self, model: &str) -> Option<Listed> {
        let mut list = self.list.lock().await;
        let good_for = |all: &HashMap<_, _>| if all.is_empty() { LIST_AGAIN } else { LIST_FOR };
        if !list
            .as_ref()
            .is_some_and(|(at, all)| at.elapsed() < good_for(all))
        {
            let asked = self
                .client
                .get(format!("{}/api/v1/models", self.base(OpenRouter)))
                .timeout(LIST_WITHIN)
                .send();
            let new = match asked.await.and_then(|a| a.error_for_status()) {
                Ok(answer) => read_json(answer).await.map(|v| read_list(&v)),
                Err(e) => Err(e),
            };
            let new = new.unwrap_or_else(|e| {
                tracing::warn!("shared key: no price list: {}", e.without_url());
                // The old one is better than none.
                list.take().map(|(_, all)| all).unwrap_or_default()
            });
            *list = Some((Instant::now(), new));
        }
        let (_, all) = list.as_ref()?;
        // `maker/model:nitro` costs what `maker/model` does, or near it.
        let plain = model.split_once(':').map_or(model, |(m, _)| m);
        all.get(model).or_else(|| all.get(plain)).copied()
    }
}

/// `Null` for what isn't JSON.
async fn read_json(answer: reqwest::Response) -> reqwest::Result<Value> {
    let all = answer.bytes().await?;
    Ok(serde_json::from_slice(&all).unwrap_or_default())
}

/// A key of OpenRouter's that is for making other keys.
fn manages(key: &Value) -> bool {
    key["is_management_key"] == true || key["is_provisioning_key"] == true
}

/// Dollars for a token, as text. One that varies has a figure below nothing.
fn read_list(v: &Value) -> HashMap<String, Listed> {
    let price = |v: &Value| {
        let dollars: f64 = v.as_str()?.parse().ok()?;
        (0.0..0.01)
            .contains(&dollars)
            .then(|| (dollars * 1e9).ceil() as i64)
    };
    let all = v["data"].as_array().into_iter().flatten();
    all.filter_map(|m| {
        let listed = Listed {
            input: price(&m["pricing"]["prompt"])?,
            output: price(&m["pricing"]["completion"])?,
        };
        Some((m["id"].as_str()?.to_string(), listed))
    })
    .collect()
}

// ─── the gateway ────────────────────────────────────────────────────────────

struct Gate {
    store: AccessStore,
    places: Arc<Places>,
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
        places: Places::new(ALL_AT_ONCE, EACH_AT_ONCE),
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
        if !self.gate.places.empty_within(SETTLE_WITHIN).await {
            tracing::warn!("shared key: some requests are counted at the next start");
        }
        self.task.abort();
    }
}

/// Says no in the way that suits the program which asked.
#[derive(Clone, Copy)]
struct Says(Provider);

impl Says {
    fn no(self, status: StatusCode, kind: &str, message: &str, again: Again) -> Response {
        provider::refuse(self.0, status, kind, message, again)
    }

    fn ended(self) -> Response {
        self.no(
            StatusCode::FORBIDDEN,
            "permission_error",
            &ended_says(self.0),
            Again::No,
        )
    }

    fn trouble(self, message: &str) -> Response {
        self.no(StatusCode::BAD_GATEWAY, "api_error", message, Again::No)
    }

    fn bad(self, message: &str) -> Response {
        self.no(
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            message,
            Again::No,
        )
    }

    /// As in "the shared Claude key".
    fn key(self) -> &'static str {
        self.0.key()
    }

    fn name(self) -> &'static str {
        self.0.name()
    }
}

/// `?beta=true` and the like. Anything else has no business here.
fn plain_query(q: &str) -> bool {
    q.len() <= 256
        && q.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"=&_-.".contains(&b))
}

fn only(headers: &HeaderMap, of: Provider, which: fn(Provider, &str) -> bool) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in headers {
        if which(of, k.as_str()) {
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
    let path = parts.uri.path().to_string();
    let path = path.as_str();
    let says = Says(of_path(path));
    let route = ROUTES
        .iter()
        .find(|r| r.method == parts.method && r.here == path)
        .cloned();
    let Some(route) = route else {
        return says.no(
            StatusCode::NOT_FOUND,
            "not_found_error",
            &format!("The shared {} key can't be used for this.", says.key()),
            Again::No,
        );
    };
    let of = route.provider;
    let path = match parts.uri.query() {
        None => route.there.to_string(),
        Some(q) if plain_query(q) => format!("{}?{q}", route.there),
        Some(_) => return says.bad("This address isn't understood."),
    };

    // Nothing is read, and nobody else hears anything, without a pass.
    let store = &gate.store;
    let Some(pass) = bearer(&parts.headers).and_then(|t| store.ai_key().passes.get(t)) else {
        return says.ended();
    };
    match still_may(store, &pass).await {
        // A pass is for one service's key, and opens nothing of another's.
        Ok(Some(its)) if its == of => {}
        Ok(Some(_)) => return says.ended(),
        Ok(None) => {
            store.ai_key().end_where(|p| p.id == pass.id);
            return says.ended();
        }
        Err(e) => {
            tracing::warn!("shared key: {e}");
            return says.trouble(&format!(
                "Ikenga couldn't check who may use the shared {} key.",
                says.key()
            ));
        }
    }
    let Some(place) = gate.places.take(&pass.whose.who) else {
        return says.no(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limit_error",
            &format!(
                "Too many requests on the shared {} key at once.",
                says.key()
            ),
            Again::After(3),
        );
    };
    let body = match tokio::time::timeout(BODY_WITHIN, axum::body::to_bytes(body, MAX_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return says.no(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                "This request is too large.",
                Again::No,
            )
        }
        Err(_) => return says.bad("This request didn't arrive."),
    };

    let key = match store.ai_key().key(&pass.key_id).await {
        Ok(key) => key,
        Err(e) => {
            tracing::error!("shared key: {e:#}");
            return says.trouble(&format!(
                "The shared {} key couldn't be opened on this server. The owner can share it \
                 again in Settings.",
                says.key()
            ));
        }
    };
    let Some(home) = store.ai_key().home.get() else {
        return says.ended();
    };
    let (body, asked) = if route.costs {
        let mut v = match serde_json::from_slice::<Value>(&body) {
            Ok(v) if v["model"].is_string() => v,
            _ => return says.bad("This request isn't understood."),
        };
        let body = match only_what_is_counted(of, body, &mut v) {
            Ok(body) => body,
            Err(why) => return says.bad(why),
        };
        let mut asked = Asked::read(of, &v);
        if of == OpenRouter {
            asked.listed = home.upstream.listed(&asked.model).await;
        }
        (body, Some(asked))
    } else {
        (body, None)
    };
    let Some(request) = home.upstream.request(of, route.method, &path, &key) else {
        return says.trouble(&format!("The shared {} key can't be used.", says.key()));
    };
    let request = request
        .headers(only(&parts.headers, of, goes_on))
        .body(body);

    // From here on the request may cost something, so it isn't this one's to
    // give up when whoever asked goes away.
    let (head, answer) = oneshot::channel();
    tokio::spawn(async move {
        let work = Work {
            gate,
            says,
            pass,
            key,
            head: Some(head),
            _place: place,
        };
        work.run(request, asked).await;
    });
    answer.await.unwrap_or_else(|_| {
        says.trouble(&format!(
            "Something went wrong on the way to {}.",
            says.name()
        ))
    })
}

/// One request, from the look at the limits until it is settled.
struct Work {
    gate: Arc<Gate>,
    says: Says,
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
        let says = self.says;
        let mut open = None;
        if let Some(asked) = asked {
            let most = asked.at_most();
            match before_request(&self.gate.store, &self.pass.whose, says.0, most).await {
                Ok(May::Go(id)) => {
                    open = Some(Open {
                        id,
                        meter: Meter::new(asked),
                        sent: Instant::now(),
                    });
                }
                Ok(May::Reached(message)) => {
                    return self.say(says.no(
                        StatusCode::PAYMENT_REQUIRED,
                        "billing_error",
                        &message,
                        Again::No,
                    ));
                }
                Ok(May::Later(message)) => {
                    return self.say(says.no(
                        StatusCode::TOO_MANY_REQUESTS,
                        "rate_limit_error",
                        &message,
                        Again::After(5),
                    ));
                }
                Err(e) => {
                    tracing::warn!("shared key: {e}");
                    return self.say(says.trouble("Ikenga couldn't check the spending limit."));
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
                return self.say(says.ended());
            }
            Some(Ok(answer)) => answer,
            Some(Err(e)) => {
                // Without the address, which is of no use to anybody.
                let e = e.without_url();
                tracing::warn!("shared key: no answer from {}: {e}", says.name());
                let never_sent = e.is_connect() || e.is_builder();
                if never_sent {
                    self.key_is(State::Unreachable).await;
                    self.settle(open, Outcome::Nothing).await;
                } else {
                    self.settle(open, Outcome::CutShort).await;
                }
                return self.say(says.no(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    &format!("This server couldn't reach {}.", says.name()),
                    Again::After(5),
                ));
            }
        };

        let status = answer.status();
        if status == StatusCode::UNAUTHORIZED {
            self.key_is(State::Refused).await;
            self.settle(open, Outcome::Nothing).await;
            return self.say(says.no(
                StatusCode::FORBIDDEN,
                "permission_error",
                &format!(
                    "{} doesn't accept the shared {} key any more. The owner can see this in \
                     Settings and share another one.",
                    says.name(),
                    says.key()
                ),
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

    /// The service's own refusal, in its own words.
    async fn failed(&self, status: StatusCode, mut answer: reqwest::Response) -> Response {
        if status.is_redirection() || status.is_informational() {
            return self.says.trouble(&format!(
                "{} gave an answer that isn't understood.",
                self.says.name()
            ));
        }
        let headers = only(answer.headers(), self.says.0, comes_back);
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
        let headers = only(answer.headers(), self.says.0, comes_back);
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
                Ok(last_words(self.says.0, &ended_says(self.says.0)))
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
