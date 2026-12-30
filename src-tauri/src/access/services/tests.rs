//! Who may use GitHub, what waits for an answer, and what goes on to it: from
//! a run to a stand-in for GitHub on this computer, and back. No key here is a
//! real one.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State as Of};
use axum::response::Response;
use futures_util::future::BoxFuture;

mod agents;

use super::*;
use crate::access::caps::CapSet;
use crate::access::ctx::{RequestMeta, Via};
use crate::access::rpc::PrincipalInfo;
use crate::access::sockets::Registry;
use crate::access::Tier;
use crate::executor::PrincipalId;
use crate::access::spending::{handle, Reader};
use crate::server::shared::spending::{Agent, Spending};

/// Made up.
const KEY: &str = "github_pat_MADEUPFORATEST00000000000000000000000_WXYZ";
const OTHER_KEY: &str = "ghp_ANOTHERMADEUPONE0000000000000000QRST";
const WEB: &str = "acme/web";

// ─── a stand-in for GitHub ──────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Seen {
    what: String,
    headers: axum::http::HeaderMap,
    body: String,
}

struct Hub {
    base: String,
    seen: Mutex<Vec<Seen>>,
    /// Not 0: turn everything down with this.
    status: AtomicU16,
    /// Leave changes without an answer until this is off.
    hold: watch::Sender<bool>,
}

impl Hub {
    async fn start() -> Arc<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let it = Arc::new(Self {
            base: format!("http://{}", listener.local_addr().unwrap()),
            seen: Mutex::default(),
            status: AtomicU16::new(0),
            hold: watch::channel(false).0,
        });
        let app = axum::Router::new()
            .fallback(Self::answer)
            .with_state(it.clone());
        tokio::spawn(async move { axum::serve(listener, app).await });
        it
    }

    /// The changes that arrived.
    fn changes(&self) -> Vec<Seen> {
        let of = |s: &&Seen| !s.what.starts_with("GET ");
        lock(&self.seen).iter().filter(of).cloned().collect()
    }

    fn sent(&self) -> Vec<String> {
        self.changes().into_iter().map(|s| s.what).collect()
    }

    async fn answer(Of(it): Of<Arc<Self>>, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        let what = format!("{} {}", parts.method, parts.uri);
        lock(&it.seen).push(Seen {
            what: what.clone(),
            headers: parts.headers.clone(),
            body: String::from_utf8(body.to_vec()).unwrap(),
        });
        let sent = parts.headers["authorization"].to_str().unwrap().to_string();
        let known = [KEY, OTHER_KEY].iter().any(|k| sent == format!("Bearer {k}"));
        let forced = it.status.load(Ordering::SeqCst);
        let (status, v) = match what.as_str() {
            _ if !known || forced == 401 => (401, json!({ "message": format!("Bad: {sent}") })),
            _ if forced != 0 => (forced, json!({ "message": format!("no, {sent}") })),
            "GET /user" => (200, json!({ "login": "acme-bot" })),
            w if w.starts_with("GET /user/repos") => (
                200,
                json!([{ "full_name": "acme/web" }, { "full_name": "acme/api" }]),
            ),
            "GET /repos/acme/web/pulls/212" => (
                200,
                json!({ "number": 212, "title": "Fix\u{202e} it", "base": { "ref": "main" },
                    "head": { "sha": "abc123" } }),
            ),
            "GET /repos/acme/moved" => (301, json!({ "message": "Moved" })),
            _ => {
                if !what.starts_with("GET ") {
                    let mut hold = it.hold.subscribe();
                    hold.wait_for(|h| !*h).await.unwrap();
                }
                (200, json!({ "did": what, "with": sent }))
            }
        };
        Response::builder()
            .status(status)
            .header("content-type", "application/json; charset=utf-8")
            .header("etag", "\"1\"")
            .header("x-ratelimit-remaining", "7")
            .header("x-oauth-scopes", "repo, admin")
            .header("set-cookie", "a=b")
            .header("location", "http://127.0.0.1:1/elsewhere")
            .header(
                "link",
                format!("<{}/repositories/12/issues?page=2>; rel=\"next\"", it.base),
            )
            .body(Body::from(v.to_string()))
            .unwrap()
    }
}

// ─── a server with two people ───────────────────────────────────────────────

#[derive(Default)]
struct InMemory(Mutex<HashMap<String, String>>);

impl Vault for InMemory {
    fn put<'a>(&'a self, id: &'a str, key: &'a Key) -> BoxFuture<'a, anyhow::Result<()>> {
        lock(&self.0).insert(id.into(), key.expose().into());
        Box::pin(async { Ok(()) })
    }

    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, anyhow::Result<Option<String>>> {
        let found = lock(&self.0).get(id).cloned();
        Box::pin(async move { Ok(found) })
    }

    fn keep_only<'a>(&'a self, ids: &'a [String]) -> BoxFuture<'a, anyhow::Result<()>> {
        lock(&self.0).retain(|k, _| ids.contains(k));
        Box::pin(async { Ok(()) })
    }
}

pub(crate) struct Server {
    store: AccessStore,
    hub: Arc<Hub>,
    vault: Arc<InMemory>,
    _running: gateway::Running,
    sockets: Arc<Registry>,
    ada: PrincipalId,
    bo: PrincipalId,
    dir: tempfile::TempDir,
}

pub(crate) fn mia() -> Option<Agent> {
    Some(Agent {
        id: "seat-1".into(),
        name: "Mia".into(),
    })
}

/// One run, and its way to GitHub.
struct Run(Gateway);

/// Ask as a program would, with the pass it was started with.
pub(crate) async fn status(url: &str, pass: &str, path: &str) -> u16 {
    let run = Run(Gateway {
        provider: Default::default(),
        base_url: url.into(),
        pass: pass.into(),
    });
    run.send("GET", path, Value::Null).await.status
}

/// What came back: the status, Ikenga's own word for it, and what it says.
#[derive(Debug)]
struct Got {
    status: u16,
    state: String,
    headers: reqwest::header::HeaderMap,
    v: Value,
}

impl Got {
    fn message(&self) -> &str {
        self.v["message"].as_str().unwrap_or_default()
    }
}

#[track_caller]
fn is(got: &Got, status: u16, state: &str) {
    assert_eq!((got.status, got.state.as_str()), (status, state), "{got:?}");
}

impl Run {
    async fn send(&self, method: &str, path: &str, body: Value) -> Got {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let mut r = client
            .request(method.parse().unwrap(), format!("{}{path}", self.0.base_url))
            .header("authorization", format!("Bearer {}", self.0.pass))
            .header("cookie", "a=b")
            .header("x-github-otp", "123")
            .header("accept", "application/vnd.github.raw+json");
        if !body.is_null() {
            r = r.body(body.to_string());
        }
        let r = r.send().await.unwrap();
        let headers = r.headers().clone();
        let state = headers.get("x-ikenga-state");
        Got {
            status: r.status().as_u16(),
            state: state.map_or(String::new(), |v| v.to_str().unwrap().into()),
            headers,
            v: serde_json::from_str(&r.text().await.unwrap()).unwrap(),
        }
    }

    async fn look(&self) -> Got {
        self.send("GET", "/repos/acme/web/issues", Value::Null).await
    }

    async fn comment(&self, text: &str) -> Got {
        let body = json!({ "body": text });
        self.send("POST", "/repos/acme/web/issues/1/comments", body)
            .await
    }

    async fn merge(&self) -> Got {
        let body = json!({ "merge_method": "squash" });
        self.send("PUT", "/repos/acme/web/pulls/212/merge", body)
            .await
    }
}

impl Server {
    /// Ada is the owner; Bo isn't. GitHub isn't connected.
    pub(crate) async fn empty() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dir.path().join("accounts.db"))
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal);
        let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
        sqlx::query(
            "CREATE TABLE accounts (principal_id TEXT PRIMARY KEY, username TEXT NOT NULL, \
             is_admin INTEGER NOT NULL, disabled_at INTEGER)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let store = AccessStore::attach_t1(pool).await.unwrap();
        let (ada, bo) = (PrincipalId::new_v7(), PrincipalId::new_v7());
        for (id, name, admin) in [(ada, "ada", 1), (bo, "bo", 0)] {
            sqlx::query("INSERT INTO accounts VALUES (?, ?, ?, NULL)")
                .bind(id.to_string())
                .bind(name)
                .bind(admin)
                .execute(store.pool())
                .await
                .unwrap();
        }
        let hub = Hub::start().await;
        let vault = Arc::new(InMemory::default());
        let upstream = gateway::Upstream::stand_in(hub.base.clone());
        let running = gateway::start(store.clone(), vault.clone(), upstream).await;
        Self {
            store,
            hub,
            vault,
            _running: running.unwrap(),
            sockets: Registry::new(),
            ada,
            bo,
            dir,
        }
    }

    pub(crate) async fn new() -> Self {
        let s = Self::empty().await;
        s.connect().await;
        s
    }

    fn ctx(&self, who: PrincipalId) -> AccessCtx {
        AccessCtx {
            principal_id: who,
            via: Via::Session {
                session_id: "s".into(),
            },
            device_id: None,
            tier: Tier::Full,
            share: None,
            share_headers: false,
            caps: CapSet::ALL,
            admin_strength: true,
            is_admin: who == self.ada,
            meta: RequestMeta::default(),
        }
    }

    async fn call_as(&self, ctx: &AccessCtx, cmd: &str, args: Value) -> Result<Value, AccessError> {
        let is_admin = ctx.principal_id == self.ada;
        let env = Env {
            tier: self.store.meta().tier,
            store: Some(&self.store),
            pairing: None,
            sockets: &*self.sockets,
            principal: PrincipalInfo {
                username: if is_admin { "ada" } else { "bo" }.into(),
                is_admin,
            },
            public_url: None,
            insecure_cookie: false,
        };
        dispatch(&env, ctx, cmd, &args).await
    }

    /// This person's part of the server, connected to the broker's side.
    pub(crate) fn bos_part(&self) -> Arc<Spending> {
        let spending = Arc::new(Spending::default().with_accounts());
        let (s, store, who) = (spending.clone(), self.store.clone(), self.bo.to_string());
        tokio::spawn(async move {
            loop {
                let batch = s.take(Duration::from_secs(5)).await;
                let outcome = handle(&store, &who, Reader::Server, &batch).await;
                s.deliver(outcome.unwrap());
            }
        });
        spending
    }

    pub(crate) async fn connect(&self) {
        self.owner("service_connect", json!({ "key": KEY })).await;
    }

    async fn owner(&self, cmd: &str, args: Value) -> Value {
        let done = self.call_as(&self.ctx(self.ada), cmd, args).await;
        done.unwrap_or_else(|e| panic!("{cmd}: {e:?}"))
    }

    async fn bo(&self, cmd: &str, args: Value) -> Result<Value, AccessError> {
        self.call_as(&self.ctx(self.bo), cmd, args).await
    }

    /// `who` is Bo, or (`mia`) the agent that works for Bo.
    async fn give(&self, who: &str, level: &str, repos: Value) {
        let (scope, id) = match who {
            "bo" => ("person", self.bo.to_string()),
            _ => ("agent", self.mia_id()),
        };
        self.owner(
            "service_give",
            json!({ "scope": scope, "subject_id": id, "level": level, "repos": repos }),
        )
        .await;
    }

    fn mia_id(&self) -> String {
        format!("{}/seat-1", self.bo)
    }

    async fn run_of(&self, who: PrincipalId, run: &str, agent: Option<Agent>) -> Option<Run> {
        let whose = For {
            who: who.to_string(),
            run: run.into(),
            session: "c".into(),
            agent,
        };
        match leave(&self.store, "p", whose, Need::Pass).await.unwrap() {
            Answer::Services { gateway } => gateway.map(Run),
            _ => panic!("not an answer about services"),
        }
    }

    /// A run of Bo's.
    async fn run(&self, agent: Option<Agent>) -> Run {
        let run = if agent.is_some() { "with-mia" } else { "alone" };
        self.run_of(self.bo, run, agent).await.unwrap()
    }

    /// What waits, as `who` sees it.
    async fn waiting(&self, who: PrincipalId) -> Vec<Value> {
        let seen = self.call_as(&self.ctx(who), "services", json!({})).await;
        let asks = seen.unwrap()["asks"].as_array().unwrap().clone();
        asks.into_iter().filter(|a| a["state"] == "waiting").collect()
    }

    async fn answer(&self, who: PrincipalId, answer: &str) -> Result<Value, AccessError> {
        let waits = self.waiting(who).await;
        assert_eq!(waits.len(), 1, "{waits:?}");
        let args = json!({ "id": waits[0]["id"], "answer": answer });
        self.call_as(&self.ctx(who), "service_answer", args).await
    }

    async fn log(&self) -> Vec<(String, Value)> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT kind, detail FROM audit_events WHERE kind LIKE 'service.%' ORDER BY seq",
        )
        .fetch_all(self.store.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(k, d)| (k, serde_json::from_str(&d).unwrap()))
            .collect()
    }

    async fn kinds(&self) -> Vec<String> {
        self.log().await.into_iter().map(|(k, _)| k).collect()
    }

    /// What was put in front of `who`.
    async fn told(&self, who: PrincipalId) -> Vec<Value> {
        let all: Vec<String> = sqlx::query_scalar(
            "SELECT notice FROM spending_notices WHERE principal_id = ? ORDER BY id",
        )
        .bind(who.to_string())
        .fetch_all(self.store.pool())
        .await
        .unwrap();
        all.iter().map(|n| serde_json::from_str(n).unwrap()).collect()
    }

    async fn sql(&self, q: &str) {
        sqlx::query(q).execute(self.store.pool()).await.unwrap();
    }
}

// ─── the key ────────────────────────────────────────────────────────────────

/// Everything this thread logs while the guard is there.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        lock(&self.0).extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn the_key_is_in_no_answer_file_log_or_audit_entry() {
    let log = Log::default();
    let writer = log.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let s = Server::empty().await;
    let mut said = String::new();
    for (cmd, args) in [
        ("service_key_test", json!({ "key": KEY })),
        ("service_connect", json!({ "key": KEY })),
        ("service_repos", json!({})),
        ("services", json!({})),
    ] {
        said += &s.owner(cmd, args).await.to_string();
    }
    assert!(said.contains(r#""last4":"WXYZ""#), "{said}");
    assert!(said.contains("acme/api"), "{said}");
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let (mias, alone) = (s.run(mia()).await, s.run(None).await);
    for status in [0, 404, 500, 302, 401] {
        s.hub.status.store(status, Ordering::SeqCst);
        for got in [mias.look().await, mias.comment("hi").await] {
            said += &format!("{got:?}");
        }
    }
    s.hub.status.store(0, Ordering::SeqCst);
    is(&alone.comment("hi").await, 403, "waiting");
    let id = s.waiting(s.bo).await[0]["id"].clone();
    s.answer(s.bo, "once").await.unwrap();
    said += &format!("{:?}", s.bo("service_request", json!({ "id": id })).await);
    said += &format!("{:?}", alone.comment("hi").await);
    s.hub.status.store(401, Ordering::SeqCst);
    said += &s
        .owner("service_key_test", json!({ "key": OTHER_KEY }))
        .await
        .to_string();
    said += &s.owner("service_disconnect", json!({})).await.to_string();
    said += &format!("{:?}", s.log().await);

    tokio::time::sleep(Duration::from_millis(50)).await;
    let log = String::from_utf8_lossy(&lock(&log.0)).into_owned();
    assert!(!log.is_empty(), "this heard the log");
    let mut files = Vec::new();
    for f in std::fs::read_dir(s.dir.path()).unwrap() {
        files.extend(std::fs::read(f.unwrap().path()).unwrap());
    }
    let files = String::from_utf8_lossy(&files).into_owned();
    for (what, text) in [("an answer", &said), ("the log", &log), ("a file", &files)] {
        for secret in [KEY, OTHER_KEY, &KEY[12..], &mias.0.pass, &alone.0.pass] {
            assert!(!text.contains(secret), "{what} has {secret}");
        }
    }
    assert!(lock(&s.vault.0).is_empty(), "it is erased");
}

#[tokio::test]
async fn only_a_personal_access_token_that_works_is_kept() {
    let s = Server::empty().await;
    let long = "0".repeat(40);
    for (key, reason) in [
        (format!("gho_{long}"), "not_a_key"),
        (format!("sk-ant-api03-{long}"), "not_a_key"),
        ("ghp_short".into(), "not_a_key"),
        (format!("ghp_{long}\nX: y"), "not_a_key"),
        (format!("ghp_{long}"), "refused"),
    ] {
        let got = s.owner("service_key_test", json!({ "key": key })).await;
        assert_eq!((&got["ok"], &got["reason"]), (&json!(false), &json!(reason)));
        let ada = s.ctx(s.ada);
        let e = s.call_as(&ada, "service_connect", json!({ "key": key })).await;
        assert_eq!(e.unwrap_err().code.as_str(), reason);
    }
    assert!(lock(&s.vault.0).is_empty());
    assert!(s.kinds().await.is_empty());

    let v = s.owner("service_connect", json!({ "key": KEY })).await;
    assert_eq!(v["key"]["account"], "acme-bot");
    assert_eq!(v["key"]["added_by"], "ada");
    // A new one takes its place, and what was given stays.
    s.give("bo", "look", Value::Null).await;
    let run = s.run(None).await;
    s.owner("service_connect", json!({ "key": OTHER_KEY })).await;
    assert_eq!(lock(&s.vault.0).values().collect::<Vec<_>>(), [OTHER_KEY]);
    is(&run.look().await, 200, "");
    let last = lock(&s.hub.seen).last().unwrap().clone();
    assert_eq!(last.headers["authorization"], format!("Bearer {OTHER_KEY}"));
    let kinds = s.kinds().await;
    assert_eq!(kinds[0], "service.connected");
    assert!(kinds.contains(&"service.replaced".to_string()));
}

#[tokio::test]
async fn a_key_that_stops_working_shows_and_a_disconnected_one_is_no_way_in() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    let run = s.run(None).await;
    is(&run.comment("waits").await, 403, "waiting");
    s.hub.status.store(401, Ordering::SeqCst);
    let got = run.look().await;
    assert_eq!(got.status, 502);
    assert!(got.message().contains("add another one"), "{got:?}");
    let seen = s.bo("services", json!({})).await.unwrap();
    assert_eq!(seen["key"]["state"], "refused");
    assert_eq!(seen["key"]["last4"], Value::Null, "only for the owner");

    s.hub.status.store(0, Ordering::SeqCst);
    s.owner("service_disconnect", json!({})).await;
    is(&run.look().await, 401, "ended");
    assert!(s.waiting(s.ada).await.is_empty(), "nothing to do it with");
    assert!(s.run_of(s.bo, "later", None).await.is_none());
    assert!(s.hub.sent().is_empty());
}

// ─── who may do what ────────────────────────────────────────────────────────

#[tokio::test]
async fn nobody_but_the_owner_starts_with_anything() {
    let s = Server::new().await;
    let (mias, alone) = (s.run(mia()).await, s.run(None).await);
    for run in [&mias, &alone] {
        is(&run.look().await, 403, "refused");
        is(&run.comment("hi").await, 403, "refused");
    }
    let adas = s.run_of(s.ada, "r", None).await.unwrap();
    is(&adas.look().await, 200, "");
    // Nobody can tell there whether Ada asks, or a program.
    is(&adas.comment("hi").await, 403, "waiting");
    let agent = s.run_of(s.ada, "r2", mia()).await.unwrap();
    is(&agent.look().await, 403, "refused");
    assert!(s.hub.sent().is_empty());

    // An agent can't have what its person hasn't.
    s.give("mia", "use", Value::Null).await;
    let got = mias.look().await;
    is(&got, 403, "refused");
    assert!(got.message().contains("works for"), "{got:?}");
}

#[tokio::test]
async fn an_agent_has_the_smaller_of_two_and_only_in_these_projects() {
    let s = Server::new().await;
    s.give("bo", "ask", json!(["Acme/Web"])).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    is(&run.look().await, 200, "");
    is(&run.comment("hi").await, 403, "waiting");
    let api = "/repos/acme/api/issues";
    is(&run.send("GET", api, Value::Null).await, 403, "refused");
    let across = run.send("GET", "/search/issues?q=x", Value::Null).await;
    is(&across, 403, "refused");

    s.give("bo", "use", Value::Null).await;
    s.give("mia", "look", json!([WEB])).await;
    is(&run.look().await, 200, "");
    let got = run.comment("another").await;
    is(&got, 403, "refused");
    assert!(got.message().contains("may only look at acme/web"), "{got:?}");

    s.give("mia", "use", json!([WEB])).await;
    is(&run.comment("now").await, 200, "");
    assert_eq!(s.hub.sent(), ["POST /repos/acme/web/issues/1/comments"]);

    let there = run.send("GET", "/", Value::Null).await;
    assert_eq!(there.v["projects"], json!({ "acme/web": "use" }));
    assert_eq!(there.v["every_project"], Value::Null);

    // It has ended, and nobody has to do anything for that.
    s.sql("UPDATE service_grants SET ends_at = 5 WHERE scope = 'agent'").await;
    is(&run.look().await, 403, "refused");
    let seen = s.owner("services", json!({})).await;
    let of = |scope: &str| {
        let all = seen["grants"].as_array().unwrap();
        all.iter().find(|g| g["scope"] == scope).unwrap().clone()
    };
    assert_eq!(of("agent")["ended"], true);
    assert_eq!(of("person")["ended"], false);
    assert_eq!(of("agent")["name"], "Mia");
}

#[tokio::test]
async fn what_goes_on_is_what_was_read_and_nothing_else() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    let got = run.comment("hi").await;
    is(&got, 200, "");
    let seen = s.hub.changes().pop().unwrap();
    assert_eq!(seen.body, r#"{"body":"hi"}"#);
    assert_eq!(seen.headers["authorization"], format!("Bearer {KEY}"));
    assert_eq!(seen.headers["user-agent"], "Ikenga");
    for not in ["cookie", "x-github-otp"] {
        assert!(!seen.headers.contains_key(not), "{not}");
    }
    assert_eq!(got.headers["x-ratelimit-remaining"], "7");
    for not in ["set-cookie", "x-oauth-scopes", "location"] {
        assert!(!got.headers.contains_key(not), "{not}");
    }
    let got = run.look().await;
    let next = format!("<{}/repos/acme/web/issues?page=2>; rel=\"next\"", run.0.base_url);
    assert_eq!(got.headers["link"], next);
    assert_eq!(got.headers["etag"], "\"1\"");

    let before = lock(&s.hub.seen).len();
    for (method, path) in [
        ("GET", "/user"),
        ("GET", "/repos/acme/web/hooks"),
        ("DELETE", "/repos/acme/web"),
        ("PUT", "/repos/acme/web/collaborators/eve"),
        ("POST", "/graphql"),
    ] {
        is(&run.send(method, path, Value::Null).await, 403, "refused");
    }
    assert_eq!(lock(&s.hub.seen).len(), before, "none of them went on");
    let moved = run.send("GET", "/repos/acme/moved", Value::Null).await;
    assert_eq!(moved.status, 502);
    assert!(moved.message().contains("another address"), "{moved:?}");

    let stranger = Run(Gateway {
        pass: format!("{}x", run.0.pass),
        ..run.0.clone()
    });
    is(&stranger.look().await, 401, "ended");
    s.store.services().run_over(&s.bo.to_string(), "with-mia");
    is(&run.look().await, 401, "ended");
}

// ─── what waits ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_agent_merges_once_somebody_has_said_yes() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "ask", json!([WEB])).await;
    let run = s.run(mia()).await;
    let got = run.merge().await;
    is(&got, 403, "waiting");
    assert!(s.hub.sent().is_empty(), "nothing was merged");

    // Bo may do that without asking, so Bo is asked.
    let told = s.told(s.bo).await;
    assert_eq!(told.len(), 1);
    let show = told[0].to_string();
    assert!(show.contains("Mia asks before a change on GitHub"), "{show}");
    assert!(show.contains("Merge #212 “Fix it” into main as one commit"), "{show}");
    assert!(s.told(s.ada).await.is_empty());
    let ask = s.waiting(s.bo).await.remove(0);
    assert_eq!(ask["can_answer"], true);
    assert_eq!(ask["can_always"], false, "that is for the owner");
    assert_eq!(s.waiting(s.ada).await[0]["can_always"], true);
    let whole = s.bo("service_request", json!({ "id": ask["id"] })).await.unwrap();
    assert_eq!(whole["method"], "PUT");
    assert_eq!(whole["path"], "/repos/acme/web/pulls/212/merge");
    let shown: Value = serde_json::from_str(whole["body"].as_str().unwrap()).unwrap();
    // Held to what there was when it was asked.
    let held = json!({ "merge_method": "squash", "sha": "abc123" });
    assert_eq!(shown, held);

    // Asking again is the same question.
    is(&run.merge().await, 403, "waiting");
    assert_eq!(s.waiting(s.bo).await.len(), 1);

    s.answer(s.bo, "once").await.unwrap();
    let sent = s.hub.changes();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].what, "PUT /repos/acme/web/pulls/212/merge");
    assert_eq!(serde_json::from_str::<Value>(&sent[0].body).unwrap(), held);
    let got = run.merge().await;
    is(&got, 200, "");
    assert_eq!(got.v["did"], "PUT /repos/acme/web/pulls/212/merge");
    assert_eq!(s.hub.sent().len(), 1, "it was sent once");
    // It has heard that; now it is a new question.
    is(&run.merge().await, 403, "waiting");
    assert_eq!(s.hub.sent().len(), 1);

    let log = s.log().await;
    let kinds: Vec<_> = log.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        kinds[3..],
        ["service.asked", "service.answered", "service.used", "service.asked"]
    );
    assert_eq!(log[5].1["agent"], "Mia");
    let over = s.told(s.bo).await[1].to_string();
    assert!(over.contains(ask["id"].as_str().unwrap()), "{over}");
}

#[tokio::test]
async fn who_waits_on_the_line_hears_the_answer() {
    let s = Arc::new(Server::new().await);
    s.give("bo", "use", Value::Null).await;
    let run = s.run(None).await;
    let asks = tokio::spawn(async move { run.comment("hi").await });
    while s.waiting(s.bo).await.is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    s.answer(s.bo, "once").await.unwrap();
    is(&asks.await.unwrap(), 200, "");
    assert_eq!(s.hub.sent().len(), 1);
}

#[tokio::test]
async fn a_no_holds_for_a_day_and_an_answer_counts_once() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    let run = s.run(None).await;
    is(&run.comment("hi").await, 403, "waiting");
    let id = s.waiting(s.bo).await[0]["id"].clone();
    s.answer(s.bo, "deny").await.unwrap();
    is(&run.comment("hi").await, 403, "denied");
    is(&run.comment("hi").await, 403, "denied");
    assert!(s.waiting(s.ada).await.is_empty());
    let late = json!({ "id": id, "answer": "once" });
    let e = s.bo("service_answer", late).await.unwrap_err();
    assert_eq!(e.code, Code::Conflict);
    assert!(s.hub.sent().is_empty());
    s.sql("UPDATE service_asks SET answered_at = answered_at - 86400001").await;
    is(&run.comment("hi").await, 403, "waiting");
}

#[tokio::test]
async fn always_is_for_one_kind_of_change_in_one_project() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "ask", Value::Null).await;
    let run = s.run(mia()).await;
    is(&run.comment("one").await, 403, "waiting");
    let e = s.answer(s.bo, "always").await.unwrap_err();
    assert_eq!(e.code, Code::Forbidden);
    assert!(s.hub.sent().is_empty());
    s.answer(s.ada, "always").await.unwrap();
    is(&run.comment("one").await, 200, "");
    is(&run.comment("two").await, 200, "");
    assert_eq!(s.hub.sent().len(), 2);
    is(&run.merge().await, 403, "waiting");
    let api = "/repos/acme/api/issues/1/comments";
    let there = run.send("POST", api, json!({ "body": "x" })).await;
    is(&there, 403, "waiting");

    let rules = s.owner("services", json!({})).await["always"].clone();
    assert_eq!(rules[0]["name"], "Mia");
    assert_eq!(rules[0]["words"], "comment");
    let end = json!({ "scope": "agent", "subject_id": s.mia_id(), "repo": WEB, "action": "comment" });
    s.owner("service_end", end).await;
    is(&run.comment("three").await, 403, "waiting");

    // Bo alone decides over what Bo's own runs do.
    let alone = s.run(None).await;
    is(&alone.comment("mine").await, 403, "waiting");
    let all = s.waiting(s.bo).await;
    let mine = all.iter().find(|a| a["agent_id"].is_null()).unwrap();
    let args = json!({ "id": mine["id"], "answer": "always" });
    s.bo("service_answer", args).await.unwrap();
    is(&alone.comment("mine too").await, 200, "");
}

#[tokio::test]
async fn deleting_waits_only_where_that_was_turned_on() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    let gone = |n: u32| format!("/repos/acme/web/issues/comments/{n}");
    is(&run.send("DELETE", &gone(1), Value::Null).await, 200, "");
    let args = json!({ "scope": "agent", "subject_id": s.mia_id(), "level": "use",
        "repos": null, "ask_before_deleting": true });
    s.owner("service_give", args).await;
    is(&run.send("DELETE", &gone(2), Value::Null).await, 403, "waiting");
    is(&run.comment("hi").await, 200, "");
    let ask = s.waiting(s.ada).await.remove(0);
    assert_eq!(ask["deletes"], true);
    assert_eq!(ask["can_always"], false);
    let e = s.answer(s.ada, "always").await.unwrap_err();
    assert_eq!(e.code, Code::Forbidden);
}

#[tokio::test]
async fn only_whoever_may_do_it_can_allow_it() {
    let s = Server::new().await;
    s.give("bo", "ask", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    is(&run.comment("hi").await, 403, "waiting");
    // Bo would have to ask as well.
    assert!(s.told(s.bo).await.is_empty());
    assert_eq!(s.told(s.ada).await.len(), 1);
    assert_eq!(s.waiting(s.bo).await[0]["can_answer"], false);
    let e = s.answer(s.bo, "once").await.unwrap_err();
    assert_eq!(e.code, Code::Forbidden);

    // By the time of the yes it may do nothing there any more.
    s.give("mia", "look", Value::Null).await;
    let e = s.answer(s.ada, "once").await.unwrap_err();
    assert_eq!(e.code, Code::Conflict);
    assert!(s.hub.sent().is_empty());
    s.give("mia", "use", Value::Null).await;

    let mut weak = s.ctx(s.ada);
    weak.admin_strength = false;
    let id = s.waiting(s.ada).await[0]["id"].clone();
    let args = json!({ "id": id, "answer": "once" });
    assert!(s.call_as(&weak, "service_answer", args).await.is_err());
    s.answer(s.ada, "once").await.unwrap();
    assert_eq!(s.hub.sent().len(), 1);
}

#[tokio::test]
async fn what_waits_too_long_is_over_and_there_is_a_most() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    let run = Arc::new(s.run(None).await);
    is(&run.comment("old").await, 403, "waiting");
    s.sql("UPDATE service_asks SET ends_at = 5").await;
    assert!(s.waiting(s.bo).await.is_empty());
    asks::tidy(&s.store).await.unwrap();
    let last = s.told(s.bo).await.pop().unwrap().to_string();
    assert!(last.contains("service-request:"), "{last}");

    let all = (0..20).map(|n| {
        let run = run.clone();
        tokio::spawn(async move { run.comment(&n.to_string()).await })
    });
    for got in futures_util::future::join_all(all).await {
        is(&got.unwrap(), 403, "waiting");
    }
    let got = run.comment("one more").await;
    is(&got, 403, "refused");
    assert!(got.message().starts_with("Too many"), "{got:?}");
    let long = "x".repeat(300 * 1024);
    is(&run.comment(&long).await, 413, "refused");
}

#[tokio::test]
async fn what_was_cut_off_is_said_to_be_unknown() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    let run = s.run(None).await;
    is(&run.comment("hi").await, 403, "waiting");
    // The server stopped in the middle of it.
    s.sql("UPDATE service_asks SET state = 'sending', answered_at = asked_at").await;
    is(&run.comment("hi").await, 403, "waiting");
    asks::count_cut_off(&s.store).await.unwrap();
    is(&run.comment("hi").await, 502, "unknown");
    is(&run.comment("hi").await, 403, "waiting");
    assert!(s.hub.sent().is_empty());
}

// ─── asking for access ──────────────────────────────────────────────────────

#[tokio::test]
async fn an_agent_can_ask_and_only_the_owner_gives() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    let run = s.run(mia()).await;
    let wish = json!({ "repo": WEB, "level": "look", "reason": "To\u{202e} read\nthe issues" });
    is(&run.send("POST", "/ask", wish.clone()).await, 202, "waiting");
    is(&run.send("POST", "/ask", wish.clone()).await, 202, "waiting");
    is(&run.send("POST", "/ask", json!({ "level": "all" })).await, 400, "refused");
    assert_eq!(s.waiting(s.bo).await[0]["can_answer"], false);
    assert!(s.told(s.bo).await.is_empty());
    let ask = s.waiting(s.ada).await.remove(0);
    assert_eq!(ask["reason"], "To read the issues");
    assert_eq!(ask["person_level"], "use");
    assert_eq!(ask["would"]["repos"], json!([WEB]));
    assert_eq!(s.answer(s.bo, "give").await.unwrap_err().code, Code::Forbidden);
    is(&run.look().await, 403, "refused");
    s.answer(s.ada, "give").await.unwrap();
    is(&run.look().await, 200, "");
    is(&run.send("POST", "/ask", wish).await, 409, "refused");

    // More beside what there is.
    let more = json!({ "repo": "acme/api", "level": "ask", "reason": "" });
    is(&run.send("POST", "/ask", more).await, 202, "waiting");
    s.answer(s.ada, "give").await.unwrap();
    let there = run.send("GET", "/", Value::Null).await;
    assert_eq!(there.v["projects"], json!({ "acme/api": "ask", "acme/web": "ask" }));
}

#[tokio::test]
async fn a_person_asks_and_the_owner_changes_it_first() {
    let s = Server::new().await;
    let wish = json!({ "repo": null, "level": "use", "reason": "For the release" });
    s.bo("service_ask", wish.clone()).await.unwrap();
    let ask = s.waiting(s.ada).await.remove(0);
    assert_eq!(ask["agent_id"], Value::Null);
    let title = s.told(s.ada).await[0].to_string();
    assert!(title.contains("bo asks for access to GitHub"), "{title}");
    let args = json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "look",
        "repos": [WEB], "ends_at": now_ms() + DAY, "ask_id": ask["id"] });
    s.owner("service_give", args).await;
    assert!(s.waiting(s.ada).await.is_empty());
    let me = s.bo("services", json!({})).await.unwrap();
    assert_eq!(me["me"]["level"], "look");
    assert_eq!(me["people"], json!([]));

    s.bo("service_ask", wish.clone()).await.unwrap();
    s.answer(s.ada, "deny").await.unwrap();
    assert_eq!(s.bo("service_ask", wish).await.unwrap_err().code, Code::Conflict);
}

#[tokio::test]
async fn only_the_owner_gives_ends_and_changes_the_key() {
    let s = Server::new().await;
    s.give("mia", "look", Value::Null).await;
    let give = json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "use",
        "repos": null });
    for (cmd, args) in [
        ("service_key_test", json!({ "key": KEY })),
        ("service_connect", json!({ "key": KEY })),
        ("service_disconnect", json!({})),
        ("service_repos", json!({})),
        ("service_give", give.clone()),
        ("service_end", json!({ "scope": "agent", "subject_id": s.mia_id() })),
    ] {
        let e = s.bo(cmd, args.clone()).await.unwrap_err();
        assert_eq!(e.code, Code::Forbidden, "{cmd}");
        let mut weak = s.ctx(s.ada);
        weak.admin_strength = false;
        assert!(s.call_as(&weak, cmd, args).await.is_err(), "{cmd}");
    }
    let ada = s.ctx(s.ada);
    for bad in [
        json!({ "scope": "person", "subject_id": s.ada.to_string(), "level": "use", "repos": null }),
        json!({ "scope": "agent", "subject_id": s.bo.to_string(), "level": "use", "repos": null }),
        json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "all", "repos": null }),
        json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "use", "repos": [] }),
        json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "use",
            "repos": ["../x"] }),
        json!({ "scope": "person", "subject_id": s.bo.to_string(), "level": "use", "repos": null,
            "ends_at": 5 }),
        json!({ "scope": "person", "subject_id": "nobody", "level": "use", "repos": null }),
    ] {
        assert!(s.call_as(&ada, "service_give", bad.clone()).await.is_err(), "{bad}");
    }
    // Before and after are in the log.
    s.owner("service_give", give).await;
    s.give("bo", "look", json!([WEB])).await;
    let (kind, detail) = s.log().await.pop().unwrap();
    assert_eq!(kind, "service.access_changed");
    assert_eq!(detail["before"]["level"], "use");
    assert_eq!(detail["after"]["repos"], json!([WEB]));
    s.owner("service_end", json!({ "scope": "agent", "subject_id": s.mia_id() })).await;
    let (kind, detail) = s.log().await.pop().unwrap();
    assert_eq!(kind, "service.access_ended");
    assert_eq!(detail["before"]["level"], "look");
}

#[tokio::test]
async fn nothing_is_left_of_somebody_whose_access_ended() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    is(&s.run(None).await.comment("hi").await, 403, "waiting");
    let bo = s.bo.to_string();
    let mut conn = s.store.pool().acquire().await.unwrap();
    forget(&s.store, &mut conn, &bo).await.unwrap();
    drop(conn);
    let_go(&s.store, &bo);
    is(&run.look().await, 401, "ended");
    let seen = s.owner("services", json!({})).await;
    assert_eq!(seen["grants"], json!([]));
    assert!(s.waiting(s.ada).await.is_empty());
    is(&s.run(mia()).await.look().await, 403, "refused");
}

#[tokio::test]
async fn the_week_counts_what_was_used_asked_and_refused() {
    let s = Server::new().await;
    s.give("bo", "use", json!([WEB])).await;
    s.give("mia", "ask", json!([WEB])).await;
    let run = s.run(mia()).await;
    run.look().await;
    run.look().await;
    run.comment("hi").await;
    run.send("GET", "/repos/acme/api/issues", Value::Null).await;
    let seen = s.owner("services", json!({})).await;
    let all = seen["grants"].as_array().unwrap();
    let mias = all.iter().find(|g| g["scope"] == "agent").unwrap();
    assert_eq!(mias["week"], json!({ "used": 2, "asked": 1, "refused": 1 }));
    // Looking twice is written down once.
    let looks = s.log().await;
    let looks = looks.iter().filter(|(k, _)| k == "service.used").count();
    assert_eq!(looks, 1);
}

#[tokio::test]
async fn without_accounts_there_is_nothing_to_give() {
    let s = Server::new().await;
    let env = Env {
        tier: StoreTier::T0,
        store: Some(&s.store),
        pairing: None,
        sockets: &*s.sockets,
        principal: PrincipalInfo {
            username: "ada".into(),
            is_admin: true,
        },
        public_url: None,
        insecure_cookie: false,
    };
    let ctx = s.ctx(s.ada);
    let v = dispatch(&env, &ctx, "services", &json!({})).await.unwrap();
    assert_eq!(v["available"], false);
    let e = dispatch(&env, &ctx, "service_connect", &json!({ "key": KEY })).await;
    assert_eq!(e.unwrap_err().code, Code::RequiresT1);
}
