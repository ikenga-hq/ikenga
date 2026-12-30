//! The way from a run to GitHub, for everybody who may use the
//! organization's key.
//!
//! It answers on this computer only, in GitHub's own shape, so that any
//! program that lets one choose the address can use it. A run says who it is
//! with its pass. What may go on (`super::words`, `super::verdict`) is sent to
//! one fixed address with the key in place of the pass.
//!
//! What waits for a person is said with status 403 and `x-ikenga-state`: a
//! program must not take it for done.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Request, State as Of};
use axum::http::header::{HeaderMap, HeaderValue};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};

use super::asks::{self, Asked, Became};
use super::words::{self, Act, Change};
use super::{
    acquire, begin, by_run, commit, connected, count, key_is, plain, right, speaker, verdict, AccessStore, Count, Home,
    Event, Key, State, Vault, Verdict, HOW_TO_ASK,
};
use crate::access::passes::{lock, Pass, Places};

const GITHUB_API: &str = "https://api.github.com";
const VERSION: &str = "2022-11-28";
const AGENT: &str = "Ikenga";

const MAX_BODY: usize = 10 * 1024 * 1024;
/// What waits is kept, and somebody has to be able to read it.
const MAX_KEPT: usize = 256 * 1024;
const MAX_ANSWER: usize = 32 * 1024 * 1024;
const BODY_WITHIN: Duration = Duration::from_secs(60);
const ANSWER_WITHIN: Duration = Duration::from_secs(60);
const EACH_AT_ONCE: usize = 32;
const ALL_AT_ONCE: u32 = 256;
const SETTLE_WITHIN: Duration = Duration::from_secs(5);
const TIDY_EVERY: Duration = Duration::from_secs(600);

const ENDED: &str = "This can't use GitHub through Ikenga any more, or never could. Start it \
     again from Ikenga to go on.";

// ─── GitHub ─────────────────────────────────────────────────────────────────

/// Where requests go. Only a test can say anywhere else.
#[derive(Clone)]
pub struct Upstream {
    client: reqwest::Client,
    base: String,
}

/// A request that may go to GitHub.
pub(super) struct Wish {
    pub method: Method,
    /// With what follows the `?`.
    pub path: String,
    pub headers: HeaderMap,
    pub body: Bytes,
}

#[derive(Default)]
pub(super) struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub headers: HeaderMap,
    pub body: Bytes,
}

pub(super) enum Sent {
    Said(Reply),
    /// GitHub wasn't reached: nothing happened there.
    NotSent,
    /// It was sent, and nobody knows what came of it.
    Broke,
}

fn message(status: StatusCode, text: &str) -> Reply {
    Reply {
        status: status.as_u16(),
        content_type: Some("application/json".into()),
        headers: HeaderMap::new(),
        body: json!({ "message": text }).to_string().into(),
    }
}

impl Sent {
    /// What this says about the key.
    pub fn shows(&self) -> Option<State> {
        match self {
            Sent::Said(r) if r.status == 401 => Some(State::Refused),
            Sent::Said(_) => Some(State::Working),
            Sent::NotSent => Some(State::Unreachable),
            Sent::Broke => None,
        }
    }

    /// For whoever asked. `None`: nobody knows.
    pub fn into_reply(self) -> Option<Reply> {
        match self {
            Sent::Said(r) if r.status == 401 => Some(message(
                StatusCode::BAD_GATEWAY,
                "GitHub doesn't accept Ikenga's key any more. The owner can see this in Ikenga \
                 and add another one.",
            )),
            // A project that has moved, or a file kept somewhere else. The
            // key goes nowhere but to one address.
            Sent::Said(r) if (300..400).contains(&r.status) && r.status != 304 => Some(message(
                StatusCode::BAD_GATEWAY,
                "GitHub answered that this is kept at another address, and Ikenga doesn't go \
                 there. If the project has a new name, use that.",
            )),
            Sent::Said(r) => Some(r),
            Sent::NotSent => Some(message(
                StatusCode::BAD_GATEWAY,
                "This server couldn't reach GitHub. Nothing was sent.",
            )),
            Sent::Broke => None,
        }
    }
}

impl Upstream {
    pub fn github() -> anyhow::Result<Self> {
        Ok(Self {
            client: Self::client().https_only(true).build()?,
            base: GITHUB_API.into(),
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
            .timeout(ANSWER_WITHIN)
            .user_agent(AGENT)
    }

    pub(super) async fn send(&self, key: &Key, wish: Wish) -> Sent {
        let Ok(mut secret) = HeaderValue::from_str(&format!("Bearer {}", key.expose())) else {
            return Sent::NotSent;
        };
        secret.set_sensitive(true);
        let mut request = self
            .client
            .request(wish.method, format!("{}{}", self.base, wish.path))
            .header("accept", "application/vnd.github+json")
            .header("x-github-api-version", VERSION)
            .headers(wish.headers)
            .header("authorization", secret)
            .header("accept-encoding", "identity");
        if !wish.body.is_empty() {
            request = request
                .header("content-type", "application/json")
                .body(wish.body);
        }
        let mut answer = match request.send().await {
            Ok(answer) => answer,
            Err(e) => {
                let never = e.is_connect() || e.is_builder();
                tracing::warn!("services: no answer from GitHub: {}", e.without_url());
                return if never { Sent::NotSent } else { Sent::Broke };
            }
        };
        let headers = answer.headers().clone();
        let status = answer.status().as_u16();
        let mut body = Vec::new();
        loop {
            match answer.chunk().await {
                Ok(Some(piece)) if body.len() + piece.len() <= MAX_ANSWER => {
                    body.extend_from_slice(&piece)
                }
                Ok(Some(_)) => {
                    return Sent::Said(message(
                        StatusCode::BAD_GATEWAY,
                        "GitHub's answer is too long to pass on. Ask for less of it at a time.",
                    ))
                }
                Ok(None) => break,
                Err(e) => {
                    tracing::warn!("services: an answer broke off: {}", e.without_url());
                    return Sent::Broke;
                }
            }
        }
        // It never has the key in it. If it ever did, this is where it stops.
        let secret = key.expose().as_bytes();
        let body = if body.windows(secret.len()).any(|w| w == secret) {
            let text = String::from_utf8_lossy(&body);
            text.replace(key.expose(), "…").into_bytes()
        } else {
            body
        };
        Sent::Said(Reply {
            status,
            content_type: headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string),
            headers,
            body: body.into(),
        })
    }

    async fn look(&self, key: &Key, path: &str) -> Result<(Value, HeaderMap), State> {
        let wish = Wish {
            method: Method::GET,
            path: path.into(),
            headers: HeaderMap::new(),
            body: Bytes::new(),
        };
        match self.send(key, wish).await {
            Sent::Said(r) if r.status == 200 => {
                let v = serde_json::from_slice(&r.body).map_err(|_| State::Unreachable)?;
                Ok((v, r.headers))
            }
            Sent::Said(r) if r.status == 401 => Err(State::Refused),
            _ => Err(State::Unreachable),
        }
    }

    pub(super) async fn whose(&self, key: &Key) -> Result<String, State> {
        let (v, _) = self.look(key, "/user").await?;
        let login = plain(v["login"].as_str().unwrap_or_default(), 100);
        if login.is_empty() {
            return Err(State::Unreachable);
        }
        Ok(login)
    }

    /// The projects the key can see, the busiest first, and whether there are
    /// more.
    pub(super) async fn repos(&self, key: &Key) -> Result<(Vec<String>, bool), State> {
        let mut names = Vec::new();
        for page in 1..=3 {
            let path = format!("/user/repos?per_page=100&sort=pushed&page={page}");
            let (v, _) = self.look(key, &path).await?;
            let all = v.as_array().ok_or(State::Unreachable)?;
            names.extend(
                all.iter()
                    .filter_map(|r| words::repo_name(r["full_name"].as_str()?)),
            );
            if all.len() < 100 {
                return Ok((names, false));
            }
        }
        Ok((names, true))
    }
}

/// Before somebody is asked about it: what they would otherwise have to look
/// up. For a merge that is what is merged, and it is held to what the pull
/// request has in it now.
pub(super) async fn made_clear(
    store: &AccessStore,
    wish: Wish,
    change: &Change,
) -> (Wish, Option<String>) {
    if change.action != "pull.merge" {
        return (wish, None);
    }
    let Some(pull) = wish.path.strip_suffix("/merge") else {
        return (wish, None);
    };
    let seen = async {
        let on = connected(store).await.ok()??;
        let key = store.services().key(&on.key_id).await.ok()?;
        let home = store.services().home.get()?;
        let (v, _) = home.upstream.look(&key, pull).await.ok()?;
        Some(v)
    };
    let Some(pull) = seen.await else {
        return (wish, None);
    };
    let number = pull["number"].as_u64().unwrap_or_default();
    let title = plain(pull["title"].as_str().unwrap_or_default(), 100);
    let base = plain(pull["base"]["ref"].as_str().unwrap_or_default(), 80);
    let head = pull["head"]["sha"].as_str().unwrap_or_default();
    let mut body = match words::body_of(&wish.body) {
        Some(Value::Null) => json!({}),
        Some(v) => v,
        None => return (wish, None),
    };
    if number == 0 || head.is_empty() || !body.is_object() {
        return (wish, None);
    }
    if !body["sha"].is_string() {
        body["sha"] = json!(head);
    }
    let how = match body["merge_method"].as_str() {
        Some("squash") => " as one commit",
        Some("rebase") => " by rebasing",
        _ => "",
    };
    let words = format!("merge #{number} “{title}” into {base}{how}");
    let wish = Wish {
        body: body.to_string().into(),
        ..wish
    };
    (wish, Some(words))
}

// ─── the gateway ────────────────────────────────────────────────────────────

struct Gate {
    store: AccessStore,
    base_url: String,
    places: Arc<Places>,
    /// Which run has looked at which project: written down once.
    looked: Mutex<HashSet<(String, String)>>,
}

/// The gateway of this process. Requests are taken until [`Running::stop`].
pub struct Running {
    gate: Arc<Gate>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

/// Start it, and give access to what there is. Once per store.
pub async fn start(
    store: AccessStore,
    vault: Arc<dyn Vault>,
    upstream: Upstream,
) -> anyhow::Result<Running> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let base_url = format!("http://{}", listener.local_addr()?);
    let gate = Arc::new(Gate {
        store: store.clone(),
        base_url: base_url.clone(),
        places: Places::new(ALL_AT_ONCE, EACH_AT_ONCE),
        looked: Mutex::default(),
    });
    let home = Home {
        vault,
        upstream,
        base_url,
    };
    super::open_home(&store, home).await?;
    let app = axum::Router::new().fallback(serve).with_state(gate.clone());
    let answering = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("services: the gateway stopped: {e}");
        }
    });
    let tidying = tokio::spawn(async move {
        loop {
            tokio::time::sleep(TIDY_EVERY).await;
            if let Err(e) = asks::tidy(&store).await {
                tracing::warn!("services: {e}");
            }
        }
    });
    Ok(Running {
        gate,
        tasks: vec![answering, tidying],
    })
}

impl Running {
    /// End every pass, and give the changes under way a moment.
    pub async fn stop(self) {
        self.gate.store.services().passes.end_where(|_| true);
        for task in &self.tasks {
            task.abort();
        }
        if !self.gate.places.empty_within(SETTLE_WITHIN).await {
            tracing::warn!("services: some requests were still being answered");
        }
    }
}

fn respond(reply: Reply) -> Response {
    let mut r = Response::new(Body::from(reply.body));
    *r.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
    *r.headers_mut() = reply.headers;
    let kind = reply.content_type.as_deref().unwrap_or("application/json");
    if let Ok(kind) = HeaderValue::from_str(kind) {
        r.headers_mut().insert("content-type", kind);
    }
    r
}

/// On an answer to a question that was asked: which.
#[derive(Clone)]
struct Heard(String);

fn heard(mut r: Response, ask: Option<String>) -> Response {
    if let Some(ask) = ask {
        r.extensions_mut().insert(Heard(ask));
    }
    r
}

/// Ikenga's own answer. `state` tells a program why, in one word.
fn say(status: StatusCode, state: &'static str, text: &str) -> Response {
    let mut r = respond(message(status, text));
    r.headers_mut()
        .insert("x-ikenga-state", HeaderValue::from_static(state));
    r
}

fn trouble(text: &str) -> Response {
    say(StatusCode::BAD_GATEWAY, "trouble", text)
}

/// A header of a program's that GitHub should see.
fn goes_on(name: &str) -> bool {
    matches!(
        name,
        "accept" | "if-none-match" | "if-modified-since" | "x-github-api-version"
    )
}

/// A header of GitHub's that a program should see.
fn comes_back(name: &str) -> bool {
    matches!(name, "etag" | "last-modified" | "retry-after")
        || name.starts_with("x-ratelimit-")
        || name == "x-github-request-id"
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

/// The next page, by way of this gateway. GitHub names a project by a number
/// there.
fn pages(link: &str, base: &str, here: &str, repo: Option<&str>) -> Option<HeaderValue> {
    let mut out = Vec::new();
    for part in link.split(", ") {
        let (url, rel) = part.strip_prefix('<')?.split_once('>')?;
        let path = url.strip_prefix(base)?;
        let path = match (path.strip_prefix("/repositories/"), repo) {
            (Some(rest), Some(repo)) => {
                let (_, rest) = rest.split_once('/')?;
                format!("/repos/{repo}/{rest}")
            }
            _ => path.to_string(),
        };
        out.push(format!("<{here}{path}>{rel}"));
    }
    HeaderValue::from_str(&out.join(", ")).ok()
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let v = headers.get("authorization")?.to_str().ok()?;
    let (kind, pass) = v.split_once(' ')?;
    let ok = kind.eq_ignore_ascii_case("bearer") || kind.eq_ignore_ascii_case("token");
    ok.then(|| pass.trim())
}

async fn serve(Of(gate): Of<Arc<Gate>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let store = &gate.store;
    let Some(pass) = bearer(&parts.headers).and_then(|t| store.services().passes.get(t)) else {
        return say(StatusCode::UNAUTHORIZED, "ended", ENDED);
    };
    let Some(place) = gate.places.take(&pass.whose.who) else {
        return say(
            StatusCode::TOO_MANY_REQUESTS,
            "busy",
            "Too many requests to GitHub at once. Try again in a few seconds.",
        );
    };
    let body = match tokio::time::timeout(BODY_WITHIN, axum::body::to_bytes(body, MAX_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return say(
                StatusCode::PAYLOAD_TOO_LARGE,
                "refused",
                "This is too much for one request.",
            )
        }
        Err(_) => return say(StatusCode::BAD_REQUEST, "refused", "This didn't arrive."),
    };
    let path = parts.uri.path();
    if parts.method == Method::GET && path == "/" {
        return what_there_is(&gate, &pass).await;
    }
    if parts.method == Method::POST && path == "/ask" {
        return ask(&gate, &pass, &body).await;
    }
    let query = parts.uri.query();
    let act = match words::read(parts.method.as_str(), path, query, &body) {
        Ok(act) => act,
        Err(why) => {
            count(store, &pass.whose, Count::Refused).await;
            return say(StatusCode::FORBIDDEN, "refused", why);
        }
    };
    let body = match &act.change {
        // What was read is what is sent, to the letter.
        Some(_) => match words::body_of(&body) {
            None | Some(Value::Null) => Bytes::new(),
            Some(v) => v.to_string().into(),
        },
        None => Bytes::new(),
    };
    let wish = Wish {
        path: match query {
            Some(q) if !q.is_empty() => format!("{path}?{q}"),
            _ => path.to_string(),
        },
        method: parts.method,
        headers: only(&parts.headers, goes_on),
        body,
    };
    let seen = store.clone();
    // A change goes on when the run that asked for it has gone.
    let work = tokio::spawn(async move {
        let _place = place;
        go(gate, pass, act, wish).await
    });
    let mut r = work
        .await
        .unwrap_or_else(|_| trouble("Something went wrong on the way to GitHub."));
    // Not in the work: that goes on when nobody is there to hear it.
    if let Some(Heard(ask)) = r.extensions_mut().remove() {
        asks::told(&seen, &ask).await;
    }
    r
}

async fn go(gate: Arc<Gate>, pass: Arc<Pass>, act: Act, wish: Wish) -> Response {
    let store = &gate.store;
    let whose = &pass.whose;
    let broke = |e: &dyn std::fmt::Display| {
        tracing::warn!("services: {e}");
        trouble("Ikenga couldn't check what this may do. Nothing was sent.")
    };
    let verdict = match verdict(store, whose, &act).await {
        Ok(v) => v,
        Err(e) => return broke(&e),
    };
    if let Verdict::No(why) = &verdict {
        count(store, whose, Count::Refused).await;
        let ev = by_run(
            "service.refused",
            whose,
            act.repo.as_deref(),
            json!({
                "action": act.change.as_ref().map(|c| &c.words),
                "method": wish.method.as_str(),
                "path": wish.path,
            }),
        );
        // Once is enough to know that it tries.
        let what = act.change.as_ref().map_or("look", |c| c.action);
        let place = act.repo.as_deref().unwrap_or_default().to_lowercase();
        if gate.first(&pass, &format!("no {what} {place}")) {
            note(store, &ev).await;
        }
        return say(StatusCode::FORBIDDEN, "refused", why);
    }
    if act.change.is_some() {
        let digest = asks::digest_of(whose, &wish);
        let became = if verdict == Verdict::Wait {
            if wish.body.len() > MAX_KEPT {
                return say(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "refused",
                    "Somebody has to read this before it is sent, and it is too long for that. \
                     Make it smaller.",
                );
            }
            let kept = Wish {
                method: wish.method.clone(),
                path: wish.path.clone(),
                headers: HeaderMap::new(),
                body: wish.body.clone(),
            };
            asks::wait(store, whose, &digest, kept, &act).await
        } else {
            asks::before_sending(store, whose, &digest).await
        };
        match became {
            Err(e) => return broke(&e),
            Ok(Became::Free) if verdict == Verdict::Go => {}
            Ok(Became::Said(ask, reply)) => return heard(respond(reply), Some(ask)),
            Ok(became) => return still(became),
        }
    }

    let on = match connected(store).await {
        Ok(Some(on)) => on,
        Ok(None) => return say(StatusCode::FORBIDDEN, "ended", ENDED),
        Err(e) => return broke(&e),
    };
    let key = store.services().key(&on.key_id).await;
    let (Ok(key), Some(home)) = (key, store.services().home.get()) else {
        return trouble(
            "The key for GitHub couldn't be opened on this server. The owner can add it again.",
        );
    };
    let ev = by_run(
        "service.used",
        whose,
        act.repo.as_deref(),
        json!({ "method": wish.method.as_str() }),
    );
    match &act.change {
        Some(change) => {
            let ev = ev.detail(json!({ "action": change.words, "path": wish.path }));
            if !note(store, &ev).await {
                return trouble("Ikenga couldn't write this down, so nothing was sent.");
            }
        }
        None => {
            let place = act.repo.as_deref().unwrap_or_default().to_lowercase();
            if gate.first(&pass, &format!("look {place}")) {
                note(store, &ev.detail(json!({ "action": "look" }))).await;
            }
        }
    }
    count(store, whose, Count::Used).await;
    let sent = home.upstream.send(&key, wish).await;
    if let Some(state) = sent.shows() {
        key_is(store, &on.key_id, state).await;
    }
    let Some(mut reply) = sent.into_reply() else {
        return still(Became::Unknown(None));
    };
    let link = reply.headers.get("link").and_then(|v| v.to_str().ok());
    let link = link.and_then(|l| {
        pages(l, &home.upstream.base, &gate.base_url, act.repo.as_deref())
    });
    reply.headers = only(&reply.headers, comes_back);
    if let Some(link) = link {
        reply.headers.insert("link", link);
    }
    respond(reply)
}

/// There is no answer from GitHub to pass on.
fn still(became: Became) -> Response {
    let no = StatusCode::FORBIDDEN;
    match became {
        Became::Waits | Became::Free | Became::Said(..) => say(
            no,
            "waiting",
            "This waits for a person's answer in Ikenga. Nothing was sent to GitHub yet. Send \
             the same request again later: it isn't sent twice, and you get GitHub's answer \
             once somebody has allowed it. Go on with something else until then.",
        ),
        Became::Denied => say(
            no,
            "denied",
            "A person was asked about this in Ikenga and said no. Nothing was sent. Don't try \
             to do it another way.",
        ),
        Became::Unknown(ask) => heard(
            say(
                StatusCode::BAD_GATEWAY,
                "unknown",
                "This was sent to GitHub, but no answer came back. Look there whether it was \
                 done before you send it again.",
            ),
            ask,
        ),
        Became::Not(why) => say(no, "refused", &why),
    }
}

/// Write one thing down. `false`: it couldn't be.
async fn note(store: &AccessStore, ev: &Event) -> bool {
    let done = async {
        let mut conn = acquire(store).await?;
        let tx = begin(&mut conn).await?;
        commit(store, tx, &[ev]).await
    };
    match done.await {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!("services: {}", e.message);
            false
        }
    }
}

impl Gate {
    fn first(&self, pass: &Pass, what: &str) -> bool {
        let mut looked = lock(&self.looked);
        if looked.len() >= 10_000 {
            looked.clear();
        }
        looked.insert((pass.id.clone(), what.to_string()))
    }
}

/// `GET /`: what this run may use, and how to ask for more.
async fn what_there_is(gate: &Gate, pass: &Pass) -> Response {
    let store = &gate.store;
    let whose = &pass.whose;
    let seat = whose.agent.as_ref().map(|a| a.id.as_str());
    let right = async {
        let mut conn = store.pool().acquire().await?;
        right(store, &mut conn, &whose.who, seat).await
    };
    let right = match right.await {
        Ok(right) => right,
        Err(e) => {
            tracing::warn!("services: {e}");
            return trouble("Ikenga couldn't look up what this may do.");
        }
    };
    let all = right.level_in(None).map(|l| l.as_str());
    let mut repos = serde_json::Map::new();
    for repo in right.repos() {
        if let Some(level) = right.level_in(Some(repo)) {
            repos.insert(repo.to_string(), json!(level.as_str()));
        }
    }
    let v = json!({
        "who": speaker(whose),
        "every_project": all,
        "projects": repos,
        "levels": {
            "look": "read code, issues, pull requests, releases and workflow runs",
            "ask": "change them too; a person answers before each change is sent",
            "use": if whose.agent.is_some() {
                "change them too, without asking"
            } else {
                "change them too; this run has no agent's name, so a person still answers first"
            },
        },
        "how": format!(
            "Send requests as to GitHub's REST API, version {VERSION}, with this address in \
             place of {GITHUB_API} and the pass as the token. Changes take JSON in the body. \
             Status 403 with the header x-ikenga-state: waiting means that a person has been \
             asked: send the same request again later."
        ),
        "how_to_ask": HOW_TO_ASK,
    });
    respond(Reply {
        status: 200,
        content_type: Some("application/json".into()),
        headers: HeaderMap::new(),
        body: serde_json::to_string_pretty(&v).unwrap_or_default().into(),
    })
}

/// `POST /ask`.
async fn ask(gate: &Gate, pass: &Pass, body: &[u8]) -> Response {
    let Some(args) = words::body_of(body).filter(Value::is_object) else {
        return say(StatusCode::BAD_REQUEST, "refused", HOW_TO_ASK);
    };
    match asks::for_access(&gate.store, &pass.whose, &args).await {
        Ok(Asked::Waiting) => say(
            StatusCode::ACCEPTED,
            "waiting",
            "The owner has been asked in Ikenga. GET / on this address shows when there is an \
             answer. Go on with something else until then.",
        ),
        Ok(Asked::Not(why)) => say(StatusCode::CONFLICT, "refused", &why),
        Err(e) if e.code == crate::access::Code::InvalidRequest => {
            say(StatusCode::BAD_REQUEST, "refused", &e.message)
        }
        Err(_) => trouble("Ikenga couldn't write this down. Try again in a moment."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_next_page_is_here_too() {
        let base = "https://api.github.com";
        let link = "<https://api.github.com/repositories/12/issues?page=2>; rel=\"next\", \
                    <https://api.github.com/repositories/12/issues?page=9>; rel=\"last\"";
        let got = pages(link, base, "http://127.0.0.1:1", Some("o/r")).unwrap();
        assert_eq!(
            got,
            "<http://127.0.0.1:1/repos/o/r/issues?page=2>; rel=\"next\", \
             <http://127.0.0.1:1/repos/o/r/issues?page=9>; rel=\"last\""
        );
        let elsewhere = "<https://example.com/x>; rel=\"next\"";
        assert!(pages(elsewhere, base, "http://127.0.0.1:1", None).is_none());
    }
}
