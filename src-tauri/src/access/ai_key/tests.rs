//! From a run to a stand-in for Anthropic on this computer, and back. No key
//! here is a real one. [`more`] is about OpenAI and OpenRouter.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State as Of};
use axum::response::Response;
use futures_util::StreamExt;

use super::*;
use crate::access::caps::CapSet;
use crate::access::ctx::{RequestMeta, Via};
use crate::access::rpc::PrincipalInfo;
use crate::access::sockets::Registry;
use crate::access::spending::{handle, Reader};
use crate::access::Tier;
use crate::executor::PrincipalId;
use crate::server::shared::ai_account::{resolve, SharedRun};
use crate::server::shared::spending::{Agent, Spending};

mod more;

/// Made up.
pub(crate) const KEY: &str = "sk-ant-api03-MADE-UP-for-a-test-0000000000000000-WXYZ";
pub(crate) fn key() -> Key {
    Key::saved(KEY.into())
}
const OTHER_KEY: &str = "sk-ant-api03-ANOTHER-made-up-one-000000000000000-QRST";

// ─── a stand-in for Anthropic ───────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Seen {
    what: String,
    headers: axum::http::HeaderMap,
    body: String,
}

/// Answers like Anthropic. Each answer has used 1,000 tokens in and 2,000
/// out.
pub(crate) struct Anthropic {
    base: String,
    seen: Mutex<Vec<Seen>>,
    /// Stop in the middle of an answer until this is off.
    hold: watch::Sender<bool>,
    /// Not 0: turn everything down with this.
    status: AtomicU16,
    turned_off: AtomicBool,
}

impl Anthropic {
    async fn start() -> Arc<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let it = Arc::new(Self {
            base: format!("http://{}", listener.local_addr().unwrap()),
            seen: Mutex::default(),
            hold: watch::channel(false).0,
            status: AtomicU16::new(0),
            turned_off: AtomicBool::new(false),
        });
        let app = axum::Router::new()
            .fallback(Self::answer)
            .with_state(it.clone());
        tokio::spawn(async move { axum::serve(listener, app).await });
        it
    }

    fn seen(&self) -> Vec<Seen> {
        lock(&self.seen).clone()
    }

    fn messages(&self) -> usize {
        let of = |s: &&Seen| s.what.starts_with("POST /v1/messages");
        self.seen().iter().filter(of).count()
    }

    async fn answer(Of(it): Of<Arc<Self>>, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();
        lock(&it.seen).push(Seen {
            what: format!("{} {}", parts.method, parts.uri),
            headers: parts.headers.clone(),
            body: body.clone(),
        });
        let say = |status: u16, body: Value| {
            Response::builder()
                .status(status)
                .header("content-type", "application/json")
                .header("request-id", "req_1")
                .header("anthropic-organization-id", "org-secret")
                .header("location", "http://127.0.0.1:1/elsewhere")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        if let Some(answer) = more::answer(&it, &parts, &body) {
            return answer;
        }
        let sent = parts.headers.get("x-api-key").map(|v| v.to_str().unwrap());
        if it.turned_off.load(Ordering::SeqCst) || !matches!(sent, Some(KEY | OTHER_KEY)) {
            let message = format!("invalid x-api-key {}", sent.unwrap_or_default());
            return say(
                401,
                json!({ "type": "error", "error": { "type": "authentication_error", "message": message } }),
            );
        }
        match it.status.load(Ordering::SeqCst) {
            0 => {}
            s => {
                let message = format!("no, {}", sent.unwrap());
                return say(
                    s,
                    json!({ "type": "error", "error": { "type": "x", "message": message } }),
                );
            }
        }
        if parts.uri.path() == "/v1/models" {
            return say(200, json!({ "data": [] }));
        }
        if parts.uri.path().ends_with("count_tokens") {
            return say(200, json!({ "input_tokens": 5 }));
        }
        let asked: Value = serde_json::from_str(&body).unwrap();
        let model = asked["model"].clone();
        let usage = json!({ "input_tokens": 1000, "output_tokens": 1 });
        if asked["stream"] != true {
            let mut hold = it.hold.subscribe();
            hold.wait_for(|h| !*h).await.unwrap();
            return say(
                200,
                json!({ "type": "message", "model": model, "content": [],
                    "usage": { "input_tokens": 1000, "output_tokens": 2000 } }),
            );
        }
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(1);
        let mut hold = it.hold.subscribe();
        tokio::spawn(async move {
            let event = |v: Value| {
                Ok(format!(
                    "event: {}\ndata: {v}\n\n",
                    v["type"].as_str().unwrap()
                ))
            };
            let first = [
                json!({ "type": "message_start", "message": { "model": model, "usage": usage } }),
                json!({ "type": "content_block_delta", "index": 0,
                    "delta": { "type": "text_delta", "text": "Hello" } }),
            ];
            let last = [
                json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" },
                    "usage": { "output_tokens": 2000 } }),
                json!({ "type": "message_stop" }),
            ];
            for e in first {
                let _ = tx.send(event(e)).await;
            }
            tokio::select! {
                _ = hold.wait_for(|h| !*h) => {}
                _ = tx.closed() => return,
            }
            for e in last {
                let _ = tx.send(event(e)).await;
            }
        });
        let body = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|piece| (piece, rx))
        });
        Response::builder()
            .header("content-type", "text/event-stream; charset=utf-8")
            .body(Body::from_stream(body))
            .unwrap()
    }
}

// ─── a server with three people ─────────────────────────────────────────────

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
    pub store: AccessStore,
    pub anthropic: Arc<Anthropic>,
    vault: Arc<InMemory>,
    running: Option<gateway::Running>,
    sockets: Arc<Registry>,
    ada: PrincipalId,
    bo: PrincipalId,
    dir: tempfile::TempDir,
}

fn mia() -> Agent {
    Agent {
        id: "seat-1".into(),
        name: "Mia".into(),
    }
}

impl Server {
    /// Ada is the owner; Bo isn't.
    pub(crate) async fn new() -> Self {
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
        let anthropic = Anthropic::start().await;
        let vault = Arc::new(InMemory::default());
        let upstream = gateway::Upstream::stand_in(anthropic.base.clone());
        let running = gateway::start(store.clone(), vault.clone(), upstream).await;
        Self {
            store,
            anthropic,
            vault,
            running: Some(running.unwrap()),
            sockets: Registry::new(),
            ada,
            bo,
            dir,
        }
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
        if cmd.starts_with("spending_") {
            crate::access::spending::dispatch(&env, ctx, cmd, &args).await
        } else {
            dispatch(&env, ctx, cmd, &args).await
        }
    }

    pub(crate) async fn owner(&self, cmd: &str, args: Value) -> Value {
        let done = self.call_as(&self.ctx(self.ada), cmd, args).await;
        done.unwrap_or_else(|e| panic!("{cmd}: {e:?}"))
    }

    async fn bo(&self, cmd: &str, args: Value) -> Result<Value, AccessError> {
        self.call_as(&self.ctx(self.bo), cmd, args).await
    }

    pub(crate) async fn limit(&self, scope: &str, usd: f64) {
        let limit = json!({ "kind": "amount", "usd": usd });
        let args = json!({ "scope": scope, "subject_id": null, "limit": limit });
        self.owner("spending_set_limit", args).await;
    }

    pub(crate) async fn share_with_everyone(&self) {
        self.limit("person", 100.0).await;
        self.share(KEY, json!({ "kind": "everyone" })).await;
    }

    pub(crate) async fn default_of_bo(&self, account: &str) {
        let args = json!({ "account": account });
        self.bo("ai_account_default", args).await.unwrap();
    }

    async fn share(&self, key: &str, wanted: Value) -> Value {
        let args = json!({ "name": "Team key", "key": key, "use": wanted });
        self.owner("ai_key_share", args).await
    }

    fn chosen(&self, people: &[PrincipalId], agents: &[&str]) -> Value {
        let people: Vec<_> = people.iter().map(|p| p.to_string()).collect();
        json!({ "kind": "chosen", "people": people, "agents": agents })
    }

    /// This person's part of the server, connected to the broker's side.
    fn part_of(&self, who: PrincipalId) -> Arc<Spending> {
        let spending = Arc::new(Spending::default().with_accounts());
        let (s, store, who) = (spending.clone(), self.store.clone(), who.to_string());
        tokio::spawn(async move {
            let mut changed = store.ai_key().changes();
            let mut limits = store.spending().changes();
            loop {
                let batch = tokio::select! {
                    b = s.take(Duration::from_secs(5)) => b,
                    _ = changed.changed() => s.take(Duration::ZERO).await,
                    _ = limits.changed() => s.take(Duration::ZERO).await,
                };
                let outcome = handle(&store, &who, Reader::Server, &batch).await;
                s.deliver(outcome.unwrap());
            }
        });
        spending
    }

    pub(crate) fn bos_part(&self) -> Arc<Spending> {
        self.part_of(self.bo)
    }

    /// What Bo has spent, in dollars.
    pub(crate) async fn spent(&self) -> f64 {
        let seen = self.bo("spending_overview", json!({})).await.unwrap();
        seen["total_usd"].as_f64().unwrap()
    }

    async fn spent_is(&self, usd: f64) {
        for _ in 0..200 {
            if (self.spent().await - usd).abs() < 1e-9 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("spent {}, not {usd}", self.spent().await);
    }
}

/// What `ai_accounts` says of Claude's.
fn claude(seen: &Value) -> &Value {
    &seen["providers"]["anthropic"]
}

fn message(model: &str, stream: bool) -> Value {
    json!({ "model": model, "max_tokens": 4000, "stream": stream,
        "messages": [{ "role": "user", "content": "hi" }] })
}

/// $4 and $20 a million: an answer costs 0.4 + 4 cents.
const OPUS: &str = "claude-opus-5-6";
const OPUS_ANSWER: f64 = 0.044;

async fn json_of(r: reqwest::Response) -> Value {
    serde_json::from_str(&r.text().await.unwrap()).unwrap()
}

async fn ask(run: &SharedRun, path: &str, body: Value) -> reqwest::Response {
    let g = run.gateway();
    client()
        .post(format!("{}{path}", g.base_url))
        .header("authorization", format!("Bearer {}", g.pass))
        .header("x-api-key", "what-the-caller-has")
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "some-beta-2026-01-01")
        .header("anthropic-workspace-id", "elsewhere")
        .header("cookie", "a=b")
        .body(body.to_string())
        .send()
        .await
        .unwrap()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

/// The status, whether to ask again, and the message of a refusal.
async fn refusal(r: reqwest::Response) -> (u16, String, String) {
    let again = r.headers().get("x-should-retry");
    let again = again.map_or(String::new(), |v| v.to_str().unwrap().into());
    let status = r.status().as_u16();
    let body: Value = serde_json::from_str(&r.text().await.unwrap()).unwrap();
    assert_eq!(body["type"], "error");
    let message = body["error"]["message"].as_str().unwrap().to_string();
    (status, again, message)
}

async fn begin_run(s: &Arc<Spending>, session: &str, agent: Option<Agent>) -> SharedRun {
    SharedRun::begin(Some(s), Provider::Anthropic, session, agent)
        .await
        .unwrap()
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
    let s = Server::new().await;
    let mut said = String::new();
    s.limit("person", 1.0).await;
    for (cmd, args) in [
        ("ai_key_test", json!({ "key": KEY })),
        (
            "ai_key_share",
            json!({ "name": "Team", "key": KEY, "use": { "kind": "everyone" } }),
        ),
        ("ai_accounts", json!({})),
        ("ai_key_change", json!({ "name": "Ours" })),
    ] {
        said += &s.owner(cmd, args).await.to_string();
    }
    assert!(said.contains(r#""last4":"WXYZ""#), "{said}");
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    let pass = run.gateway().pass;
    for status in [0, 400, 500, 302] {
        s.anthropic.status.store(status, Ordering::SeqCst);
        let r = ask(&run, "/v1/messages", message("claude-made-up-9", false)).await;
        said += &format!("{:?}", r.headers());
        said += &r.text().await.unwrap();
    }
    s.anthropic.turned_off.store(true, Ordering::SeqCst);
    let r = ask(&run, "/v1/messages", message(OPUS, true)).await;
    said += &r.text().await.unwrap();
    let ada = s.ctx(s.ada);
    let e = s.call_as(
        &ada,
        "ai_key_share",
        json!({ "name": "Team", "key": OTHER_KEY, "use": { "kind": "everyone" } }),
    );
    said += &format!("{:?}", e.await.unwrap_err());
    said += &s.owner("ai_key_stop", json!({})).await.to_string();
    let entries: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT kind, target, detail FROM audit_events WHERE kind LIKE 'ai_key.%' ORDER BY seq",
    )
    .fetch_all(s.store.pool())
    .await
    .unwrap();
    let kinds: Vec<_> = entries.iter().map(|e| e.0.as_str()).collect();
    assert_eq!(kinds, ["ai_key.shared", "ai_key.changed", "ai_key.stopped"]);
    for (_, _, detail) in &entries {
        let detail: Value = serde_json::from_str(detail.as_ref().unwrap()).unwrap();
        let keys: Vec<_> = detail.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["last4", "name", "provider", "session_ref"]);
    }

    let log = String::from_utf8_lossy(&lock(&log.0)).into_owned();
    assert!(log.contains("shared key: no price"), "this heard the log");
    let mut files = Vec::new();
    for f in std::fs::read_dir(s.dir.path()).unwrap() {
        files.extend(std::fs::read(f.unwrap().path()).unwrap());
    }
    let files = String::from_utf8_lossy(&files).into_owned();
    for (what, text) in [("an answer", &said), ("the log", &log), ("a file", &files)] {
        for secret in [
            KEY,
            OTHER_KEY,
            &KEY[12..],
            &pass,
            pass.rsplit('_').next().unwrap(),
        ] {
            assert!(!text.contains(secret), "{what} has {secret}");
        }
    }
    assert!(
        lock(&s.vault.0).is_empty(),
        "it is erased when sharing stops"
    );
}

#[tokio::test]
async fn only_a_console_key_is_sent_or_kept() {
    let s = Server::new().await;
    s.limit("person", 1.0).await;
    let long = "0".repeat(60);
    for (key, reason) in [
        (format!("sk-ant-oat01-{long}"), "subscription_token"),
        (format!("sk-ant-ort01-{long}"), "subscription_token"),
        (format!("sk-ant-admin01-{long}"), "admin_key"),
        (format!("sk-proj-{long}"), "not_a_key"),
        ("sk-ant-api03-short".into(), "not_a_key"),
        (format!("sk-ant-api03-{long}\nX-Other: 1"), "not_a_key"),
        (String::new(), "not_a_key"),
    ] {
        let tested = s.owner("ai_key_test", json!({ "key": key })).await;
        assert_eq!(tested["ok"], false);
        assert_eq!(tested["reason"], reason);
        assert!(!tested["message"].as_str().unwrap().contains(&long));
        let args = json!({ "name": "n", "key": key, "use": { "kind": "everyone" } });
        let e = s.call_as(&s.ctx(s.ada), "ai_key_share", args).await;
        assert_eq!(e.unwrap_err().code.as_str(), reason);
    }
    assert!(s.anthropic.seen().is_empty(), "nothing was sent");

    // One that Anthropic doesn't know, and one it can't be asked about.
    let unknown = format!("sk-ant-api03-{long}");
    let tested = s.owner("ai_key_test", json!({ "key": unknown })).await;
    assert_eq!(tested["reason"], "refused");
    s.anthropic.status.store(500, Ordering::SeqCst);
    let tested = s.owner("ai_key_test", json!({ "key": KEY })).await;
    assert_eq!(tested["reason"], "unreachable");
    let args = json!({ "name": "n", "key": KEY, "use": { "kind": "everyone" } });
    let e = s.call_as(&s.ctx(s.ada), "ai_key_share", args).await;
    assert_eq!(e.unwrap_err().code, Code::Unreachable);
    assert!(lock(&s.vault.0).is_empty());
    assert!(claude(&s.owner("ai_accounts", json!({})).await)["shared"].is_null());
    // The test is the free list, and only that.
    assert!(s
        .anthropic
        .seen()
        .iter()
        .all(|r| r.what == "GET /v1/models?limit=1"));
}

#[tokio::test]
async fn only_the_owner_manages_the_key() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let owner = || s.ctx(s.ada);
    let mut share = owner();
    share.share_headers = true;
    let mut phone = owner();
    phone.via = Via::Device {
        device_id: "d".into(),
    };
    phone.tier = Tier::Approve;
    phone.admin_strength = false;
    let mut callers = vec![s.ctx(s.bo), share, phone];
    // An agent or a package of the owner's comes from inside their part.
    for via in [Via::ChildToken, Via::Relayed] {
        let mut c = owner();
        c.via = via;
        callers.push(c);
    }
    let before = s.owner("ai_accounts", json!({})).await;
    let asked = s.anthropic.seen().len();
    for ctx in &callers {
        for (cmd, args) in [
            ("ai_key_test", json!({ "key": KEY })),
            (
                "ai_key_share",
                json!({ "name": "x", "key": OTHER_KEY, "use": { "kind": "everyone" } }),
            ),
            ("ai_key_change", json!({ "name": "x" })),
            ("ai_key_stop", json!({})),
        ] {
            let e = s.call_as(ctx, cmd, args).await.unwrap_err();
            assert_eq!(e.code, Code::Forbidden, "{cmd} by {:?}", ctx.via);
        }
    }
    assert_eq!(s.owner("ai_accounts", json!({})).await, before);
    assert_eq!(s.anthropic.seen().len(), asked, "no key was tried");
    // A share, an agent and a package see nothing of it either.
    for ctx in [&callers[1], &callers[3], &callers[4]] {
        assert!(s.call_as(ctx, "ai_accounts", json!({})).await.is_err());
        let args = json!({ "account": "own" });
        assert!(s.call_as(ctx, "ai_account_default", args).await.is_err());
    }
}

#[tokio::test]
async fn others_see_only_what_is_theirs() {
    let s = Server::new().await;
    let agent = format!("{}/seat-1", s.bo);
    s.share(KEY, s.chosen(&[s.ada], &[&agent])).await;
    let all = s.owner("ai_accounts", json!({})).await;
    assert_eq!(
        (&all["available"], &all["can_manage"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(all["people"].as_array().unwrap().len(), 2);
    assert_eq!(all["agents"][0]["id"], json!(agent));
    assert_eq!(claude(&all)["shared"]["use"], s.chosen(&[s.ada], &[&agent]));
    assert_eq!(claude(&all)["shared"]["state"], "working");
    assert_eq!(
        claude(&all)["me"],
        json!({ "default": "shared", "may_use_shared": true })
    );

    let bo = s.bo("ai_accounts", json!({})).await.unwrap();
    assert_eq!(
        claude(&bo)["shared"],
        Value::Null,
        "his agent may, he may not"
    );
    assert_eq!(
        claude(&bo)["me"],
        json!({ "default": "own", "may_use_shared": false })
    );
    assert_eq!((&bo["people"], &bo["agents"]), (&json!([]), &json!([])));
    assert_eq!(bo["can_manage"], false);
    let e = s
        .bo("ai_account_default", json!({ "account": "shared" }))
        .await;
    assert_eq!(e.unwrap_err().code, Code::Forbidden);

    s.owner(
        "ai_key_change",
        json!({ "use": s.chosen(&[s.ada, s.bo], &[]) }),
    )
    .await;
    let bo = s.bo("ai_accounts", json!({})).await.unwrap();
    assert_eq!(
        claude(&bo)["shared"]["use"],
        s.chosen(&[s.bo], &[]),
        "not who else"
    );
    let bo = s
        .bo("ai_account_default", json!({ "account": "own" }))
        .await;
    assert_eq!(claude(&bo.unwrap())["me"]["default"], "own");
}

#[tokio::test]
async fn what_makes_no_sense_is_refused() {
    let s = Server::new().await;
    let share = |name: &str, wanted: Value| {
        let args = json!({ "name": name, "key": KEY, "use": wanted });
        let ctx = s.ctx(s.ada);
        let s = &s;
        async move {
            s.call_as(&ctx, "ai_key_share", args)
                .await
                .unwrap_err()
                .code
        }
    };
    let everyone = || json!({ "kind": "everyone" });
    assert_eq!(share("n", everyone()).await, Code::LimitNeeded);
    s.limit("agent", 5.0).await;
    assert_eq!(share("", everyone()).await, Code::InvalidRequest);
    assert_eq!(share(KEY, everyone()).await, Code::InvalidRequest);
    assert_eq!(share("n", s.chosen(&[], &[])).await, Code::InvalidRequest);
    let nobody = s.chosen(&[PrincipalId::new_v7()], &[]);
    assert_eq!(share("n", nobody).await, Code::NotFound);
    assert!(s.anthropic.seen().is_empty(), "said before the key is sent");
    for cmd in ["ai_key_stop", "ai_key_change"] {
        let e = s.call_as(&s.ctx(s.ada), cmd, json!({})).await;
        assert_eq!(e.unwrap_err().code, Code::NotFound);
    }
    s.share(KEY, everyone()).await;
}

#[tokio::test]
async fn the_last_limit_for_everybody_stays_while_everyone_has_the_key() {
    let s = Server::new().await;
    let without = |scope: &str, kind: &str| {
        let args = json!({ "scope": scope, "subject_id": null, "limit": { "kind": kind } });
        let ctx = s.ctx(s.ada);
        let s = &s;
        async move { s.call_as(&ctx, "spending_set_limit", args).await }
    };
    s.share_with_everyone().await;
    for kind in ["none", "default"] {
        let e = without("person", kind).await.unwrap_err();
        assert_eq!(e.code, Code::LimitNeeded, "{kind}");
    }
    // Another amount is fine, and so is taking one of two away.
    s.limit("person", 50.0).await;
    s.limit("agent", 5.0).await;
    without("person", "none").await.unwrap();
    assert_eq!(
        without("agent", "default").await.unwrap_err().code,
        Code::LimitNeeded
    );
    // Not when only some may use the key.
    let some = json!({ "use": s.chosen(&[s.bo], &[]) });
    s.owner("ai_key_change", some).await;
    without("agent", "none").await.unwrap();
}

#[tokio::test]
async fn elsewhere_nothing_can_be_shared() {
    let store = AccessStore::memory_t0().await;
    let sockets = Registry::new();
    let env = Env {
        tier: store.meta().tier,
        store: Some(&store),
        pairing: None,
        sockets: &*sockets,
        principal: PrincipalInfo {
            username: "ned".into(),
            is_admin: true,
        },
        public_url: None,
        insecure_cookie: false,
    };
    let ctx = crate::access::devices::tests::operator_ctx(&store);
    let seen = dispatch(&env, &ctx, "ai_accounts", &json!({})).await;
    assert_eq!(seen.unwrap(), not_here());
    let args = json!({ "name": "n", "key": KEY, "use": { "kind": "everyone" } });
    let e = dispatch(&env, &ctx, "ai_key_share", &args).await;
    assert_eq!(e.unwrap_err().code, Code::RequiresT1);
}

// ─── the way there and back ─────────────────────────────────────────────────

#[tokio::test]
async fn a_run_reaches_anthropic_with_the_key_and_never_sees_it() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    let before = s.anthropic.seen().len();

    let r = ask(&run, "/v1/messages?beta=true", message(OPUS, true)).await;
    assert_eq!(r.status(), 200);
    assert_eq!(
        r.headers()["content-type"],
        "text/event-stream; charset=utf-8"
    );
    let text = r.text().await.unwrap();
    assert!(text.starts_with("event: message_start\n"), "{text}");
    assert!(
        text.trim_end().ends_with(r#"{"type":"message_stop"}"#),
        "{text}"
    );
    s.spent_is(OPUS_ANSWER).await;

    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.headers()["request-id"], "req_1");
    assert!(!r.headers().contains_key("anthropic-organization-id"));
    assert_eq!(json_of(r).await["usage"]["output_tokens"], 2000);
    s.spent_is(2.0 * OPUS_ANSWER).await;

    let r = ask(&run, "/v1/messages/count_tokens", message(OPUS, false)).await;
    assert_eq!(json_of(r).await["input_tokens"], 5);
    s.spent_is(2.0 * OPUS_ANSWER).await;

    let seen = &s.anthropic.seen()[before..];
    let what: Vec<_> = seen.iter().map(|r| r.what.as_str()).collect();
    assert_eq!(
        what,
        [
            "POST /v1/messages?beta=true",
            "POST /v1/messages",
            "POST /v1/messages/count_tokens"
        ]
    );
    for r in seen {
        let keys: Vec<_> = r.headers.get_all("x-api-key").iter().collect();
        assert_eq!(keys, [KEY]);
        assert_eq!(r.headers["anthropic-beta"], "some-beta-2026-01-01");
        for gone in ["authorization", "cookie", "anthropic-workspace-id"] {
            assert!(!r.headers.contains_key(gone), "{gone} was sent on");
        }
    }
    assert_eq!(seen[1].body, message(OPUS, false).to_string());

    let seen = s.bo("spending_overview", json!({})).await.unwrap();
    assert_eq!(seen["own_sign_in_usd"], 0.0);
    let row: (String, String, String) =
        sqlx::query_as("SELECT basis, billing, session_id FROM spending_runs")
            .fetch_one(s.store.pool())
            .await
            .unwrap();
    assert_eq!(row, ("worked_out".into(), "key".into(), "c".into()));
}

#[tokio::test]
async fn nothing_else_can_be_reached_with_it() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    let before = s.anthropic.seen().len();
    for path in [
        "/v1/files",
        "/v1/messages/batches",
        "/v1/organizations/api_keys",
        "/v1/messages/",
        "/v1/messages%2f..%2ffiles",
        "//evil.example/v1/messages",
    ] {
        let r = ask(&run, path, message(OPUS, false)).await;
        assert_eq!(r.status(), 404, "{path}");
    }
    let r = ask(&run, "/v1/messages?x=%0d%0aHost:a", message(OPUS, false)).await;
    assert_eq!(r.status(), 400);
    let r = ask(&run, "/v1/messages", json!({ "no": "model" })).await;
    assert_eq!(r.status(), 400);
    assert_eq!(s.anthropic.seen().len(), before);

    // An answer that points elsewhere isn't followed, or passed on.
    s.anthropic.status.store(302, Ordering::SeqCst);
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 502);
    assert!(!r.headers().contains_key("location"));
    assert_eq!(s.anthropic.seen().len(), before + 1);
    assert_eq!(s.spent().await, 0.0);
}

#[tokio::test]
async fn a_pass_is_for_one_run_until_it_ends() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let (bo, ada) = (s.bos_part(), s.part_of(s.ada));
    let run = begin_run(&bo, "c", None).await;
    let other = begin_run(&ada, "c", None).await;
    let (g, theirs) = (run.gateway(), other.gateway());
    let with = |pass: String| {
        let g = g.clone();
        async move {
            let r = client()
                .post(format!("{}/v1/messages", g.base_url))
                .bearer_auth(pass)
                .body(message(OPUS, false).to_string());
            r.send().await.unwrap()
        }
    };
    let part = |p: &str, n: usize| p.split('_').nth(n).unwrap().to_string();
    let before = s.anthropic.messages();
    for wrong in [
        String::new(),
        "ikr_".into(),
        KEY.into(),
        // The name of one with the secret of another.
        format!("ikr_{}_{}", part(&g.pass, 1), part(&theirs.pass, 2)),
        format!("{}0", g.pass),
        g.pass[..g.pass.len() - 1].into(),
    ] {
        let (status, again, _) = refusal(with(wrong.clone()).await).await;
        assert_eq!((status, again.as_str()), (403, "false"), "{wrong}");
    }
    assert_eq!(s.anthropic.messages(), before);

    // Each counts for its own person.
    assert_eq!(with(theirs.pass.clone()).await.status(), 200);
    assert_eq!(s.spent().await, 0.0);
    assert_eq!(with(g.pass.clone()).await.status(), 200);
    s.spent_is(OPUS_ANSWER).await;

    drop(other);
    for _ in 0..200 {
        if with(theirs.pass.clone()).await.status() == 403 {
            assert_eq!(with(g.pass.clone()).await.status(), 200, "only that one");
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the pass outlived its run");
}

/// One person's part of the server can't end what another's is doing.
#[tokio::test]
async fn a_person_ends_only_their_own_runs() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let mut run = begin_run(&part, "c", None).await;
    let id = s.store.ai_key().passes.all()[0]
        .whose
        .run
        .clone();
    let from = s.store.ai_key().passes.all()[0]
        .from
        .clone();
    s.store.ai_key().run_over(&s.ada.to_string(), &id);
    s.store.ai_key().gone(&s.ada.to_string(), &from);
    assert!(run.still_good().await.unwrap());
    // Bo's part has ended, and with it all it started.
    s.store.ai_key().gone(&s.bo.to_string(), &from);
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 403);
    assert!(!run.still_good().await.unwrap(), "a new one");
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 200);
}

// ─── limits ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn at_the_limit_a_request_is_refused_and_the_owner_is_asked() {
    for stream in [true, false] {
        for scope in ["person", "agent"] {
            let s = Server::new().await;
            s.limit(scope, OPUS_ANSWER).await;
            s.share(KEY, json!({ "kind": "everyone" })).await;
            let part = s.bos_part();
            let agent = (scope == "agent").then(mia);
            let run = begin_run(&part, "c", agent).await;
            // What it leads to can't be known before, so this goes.
            let r = ask(&run, "/v1/messages", message(OPUS, stream)).await;
            assert_eq!(r.status(), 200);
            r.text().await.unwrap();
            s.spent_is(OPUS_ANSWER).await;
            let sent = s.anthropic.messages();

            for _ in 0..2 {
                let r = ask(&run, "/v1/messages", message(OPUS, stream)).await;
                let (status, again, message) = refusal(r).await;
                assert_eq!((status, again.as_str()), (402, "false"));
                assert!(message.contains("limit"), "{message}");
                assert!(message.contains("owner has been asked"), "{message}");
                assert_eq!(message.contains("Mia"), scope == "agent", "{message}");
            }
            assert_eq!(s.anthropic.messages(), sent, "nothing more was sent");
            let seen = s.owner("spending_overview", json!({})).await;
            let asked = seen["requests"].as_array().unwrap();
            assert_eq!(asked.len(), 1, "once: {seen}");

            // Counting is free, so it goes on.
            let r = ask(&run, "/v1/messages/count_tokens", message(OPUS, false)).await;
            assert_eq!(r.status(), 200);
            let decision = json!({ "kind": "allow", "extra_usd": 5.0 });
            let args = json!({ "request_id": asked[0]["id"], "decision": decision });
            s.owner("spending_answer", args).await;
            let r = ask(&run, "/v1/messages", message(OPUS, stream)).await;
            assert_eq!(r.status(), 200);
        }
    }
}

/// An agent of somebody who has reached their own limit stops as well.
#[tokio::test]
async fn an_agent_spends_its_persons_money_too() {
    let s = Server::new().await;
    s.limit("person", OPUS_ANSWER).await;
    s.share(KEY, json!({ "kind": "everyone" })).await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", Some(mia())).await;
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    r.text().await.unwrap();
    s.spent_is(OPUS_ANSWER).await;
    let alone = begin_run(&part, "d", None).await;
    let r = ask(&alone, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 402);
}

/// What one answer can cost is set aside while it is written, so the limit is
/// passed by the answers that were running and by nothing after them.
#[tokio::test]
async fn at_the_edge_of_a_limit_requests_wait_for_each_other() {
    let s = Server::new().await;
    s.limit("person", 0.05).await;
    s.share(KEY, json!({ "kind": "everyone" })).await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    s.anthropic.hold.send_replace(true);
    let mut first = ask(&run, "/v1/messages", message(OPUS, true))
        .await
        .bytes_stream();
    first.next().await.unwrap().unwrap();
    let sent = s.anthropic.messages();
    let r = ask(&run, "/v1/messages", message(OPUS, true)).await;
    assert_eq!(r.headers()["retry-after"], "5");
    let (status, again, _) = refusal(r).await;
    assert_eq!((status, again.as_str()), (429, "true"));
    assert_eq!(s.anthropic.messages(), sent);
    s.anthropic.hold.send_replace(false);
    while first.next().await.is_some() {}
    s.spent_is(OPUS_ANSWER).await;
}

#[tokio::test]
async fn a_model_without_a_price_counts_at_the_highest_one() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    let r = ask(&run, "/v1/messages", message("claude-of-next-year", true)).await;
    r.text().await.unwrap();
    // $15 and $75 a million.
    s.spent_is(0.015 + 0.150).await;
    let usage: String = sqlx::query_scalar("SELECT usage FROM spending_runs")
        .fetch_one(s.store.pool())
        .await
        .unwrap();
    let usage: Value = serde_json::from_str(&usage).unwrap();
    assert_eq!(usage["highest_price_for"], "claude-of-next-year");
}

/// Whoever asked has gone. The answer was made, so it is counted, and never
/// for less than what was seen of it.
#[tokio::test]
async fn an_answer_nobody_waits_for_still_counts() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    s.anthropic.hold.send_replace(true);
    let mut r = ask(&run, "/v1/messages", message(OPUS, true))
        .await
        .bytes_stream();
    r.next().await.unwrap().unwrap();
    drop(r);
    for _ in 0..200 {
        let spent = s.spent().await;
        if spent > 0.0 {
            assert!((0.004..=0.004 + 0.08).contains(&spent), "{spent}");
            let usage: String = sqlx::query_scalar("SELECT usage FROM spending_runs")
                .fetch_one(s.store.pool())
                .await
                .unwrap();
            assert!(usage.contains("estimated"), "{usage}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("it was never counted");
}

#[tokio::test]
async fn what_was_under_way_when_the_server_died_counts_at_its_next_start() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let whose = For {
        who: s.bo.to_string(),
        run: "r".into(),
        session: "c".into(),
        agent: None,
    };
    let go =
        crate::access::spending::before_request(&s.store, &whose, Provider::OpenAi, 70_000).await;
    assert!(matches!(go, Ok(crate::access::spending::May::Go(_))));
    assert_eq!(s.spent().await, 0.0);
    crate::access::spending::count_cut_off(&s.store)
        .await
        .unwrap();
    assert_eq!(s.spent().await, 0.07);
    crate::access::spending::count_cut_off(&s.store)
        .await
        .unwrap();
    assert_eq!(s.spent().await, 0.07, "once");
}

#[tokio::test]
async fn an_answer_that_was_refused_costs_nothing() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    s.anthropic.status.store(529, Ordering::SeqCst);
    let r = ask(&run, "/v1/messages", message(OPUS, true)).await;
    let (status, _, message) = refusal(r).await;
    assert_eq!(
        (status, message.as_str()),
        (529, "no, …"),
        "as Anthropic says it"
    );
    s.anthropic.status.store(0, Ordering::SeqCst);
    s.anthropic.turned_off.store(true, Ordering::SeqCst);
    let r = ask(&run, "/v1/messages", self::message(OPUS, true)).await;
    let (status, again, message) = refusal(r).await;
    assert_eq!((status, again.as_str()), (403, "false"));
    assert!(message.contains("doesn't accept"), "{message}");
    assert_eq!(s.spent().await, 0.0);
    let seen = s.owner("ai_accounts", json!({})).await;
    assert_eq!(claude(&seen)["shared"]["state"], "refused");
}

// ─── when it may not be used any more ───────────────────────────────────────

#[tokio::test]
async fn whoever_loses_access_loses_it_in_the_middle_of_an_answer() {
    let s = Server::new().await;
    s.limit("person", 100.0).await;
    let agent = format!("{}/seat-1", s.bo);
    s.share(KEY, s.chosen(&[s.ada, s.bo], &[&agent])).await;
    let part = s.bos_part();
    let mut mine = begin_run(&part, "c", None).await;
    let mias = begin_run(&part, "d", Some(mia())).await;
    s.anthropic.hold.send_replace(true);
    let r = ask(&mine, "/v1/messages", message(OPUS, true)).await;
    s.owner(
        "ai_key_change",
        json!({ "use": s.chosen(&[s.ada], &[&agent]) }),
    )
    .await;
    let text = tokio::time::timeout(Duration::from_secs(5), r.text()).await;
    let text = text.expect("the answer ends at once").unwrap();
    assert!(text.contains("event: error"), "{text}");
    assert!(
        text.contains("can't use the shared Claude key any more"),
        "{text}"
    );
    s.anthropic.hold.send_replace(false);

    let r = ask(&mine, "/v1/messages", message(OPUS, true)).await;
    assert_eq!(refusal(r).await.0, 403);
    // It isn't moved to another account: it is told why.
    let e = mine.still_good().await.unwrap_err();
    assert!(e.contains("isn't shared with you"), "{e}");
    let r = ask(&mias, "/v1/messages", message(OPUS, true)).await;
    assert_eq!(r.status(), 200, "Mia still may");
    let e = SharedRun::begin(
        Some(&part),
        Provider::Anthropic,
        "e",
        Some(Agent {
            id: "seat-2".into(),
            name: "Lu".into(),
        }),
    );
    assert!(e.await.unwrap_err().contains("isn't shared with Lu"));

    // An account that is turned off takes its agents along.
    sqlx::query("UPDATE accounts SET disabled_at = 1 WHERE principal_id = ?")
        .bind(s.bo.to_string())
        .execute(s.store.pool())
        .await
        .unwrap();
    let r = ask(&mias, "/v1/messages", message(OPUS, true)).await;
    assert_eq!(refusal(r).await.0, 403);
}

#[tokio::test]
async fn a_new_key_or_none_ends_every_pass() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let mut run = begin_run(&part, "c", None).await;
    let args = json!({ "name": "New", "key": OTHER_KEY, "use": { "kind": "everyone" } });
    let now = s.owner("ai_key_share", args).await;
    assert_eq!(claude(&now)["shared"]["last4"], "QRST");
    let kept: Vec<String> = lock(&s.vault.0).values().cloned().collect();
    assert_eq!(kept, [OTHER_KEY], "the old one is erased");
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 403);
    // Started again, it goes on with the new one.
    assert!(!run.still_good().await.unwrap());
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 200);
    assert_eq!(
        s.anthropic.seen().last().unwrap().headers["x-api-key"],
        OTHER_KEY
    );

    let now = s.owner("ai_key_stop", json!({})).await;
    assert_eq!(claude(&now)["shared"], Value::Null);
    assert!(lock(&s.vault.0).is_empty());
    let r = ask(&run, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 403);
    assert!(run
        .still_good()
        .await
        .unwrap_err()
        .contains("No Claude key is shared"));
    let kinds: Vec<String> =
        sqlx::query_scalar("SELECT kind FROM audit_events WHERE kind LIKE 'ai_key.%' ORDER BY seq")
            .fetch_all(s.store.pool())
            .await
            .unwrap();
    assert_eq!(
        kinds,
        ["ai_key.shared", "ai_key.replaced", "ai_key.stopped"]
    );
}

#[tokio::test]
async fn when_the_server_stops_every_pass_is_over() {
    let mut s = Server::new().await;
    s.share_with_everyone().await;
    let part = s.bos_part();
    let run = begin_run(&part, "c", None).await;
    s.running.take().unwrap().stop().await;
    assert!(s.store.ai_key().passes.all().is_empty());
    let g = run.gateway();
    let r = client()
        .get(format!("{}/v1/models", g.base_url))
        .bearer_auth(g.pass);
    assert!(r.send().await.map_or(true, |r| r.status() == 403));
}

// ─── which account ──────────────────────────────────────────────────────────

#[tokio::test]
async fn a_run_uses_what_was_asked_for_or_the_persons_default() {
    let s = Server::new().await;
    let part = s.bos_part();
    let which = |wanted: Option<Account>, agent: Option<Agent>| {
        let part = part.clone();
        async move { resolve(Some(&part), Provider::Anthropic, "c", agent, wanted).await }
    };
    use Account::{Own, Shared};
    assert_eq!(which(None, None).await, Ok(Some(Own)), "nothing is shared");
    let e = which(Some(Shared), None).await.unwrap_err();
    assert!(e.contains("No Claude key is shared"), "{e}");

    s.share_with_everyone().await;
    assert_eq!(which(None, None).await, Ok(Some(Shared)));
    assert_eq!(which(None, Some(mia())).await, Ok(Some(Shared)));
    assert_eq!(which(Some(Own), None).await, Ok(Some(Own)));
    s.bo("ai_account_default", json!({ "account": "own" }))
        .await
        .unwrap();
    assert_eq!(which(None, None).await, Ok(Some(Own)));
    assert_eq!(
        which(None, Some(mia())).await,
        Ok(Some(Own)),
        "as its person"
    );
    assert_eq!(which(Some(Shared), None).await, Ok(Some(Shared)));

    s.bo("ai_account_default", json!({ "account": "shared" }))
        .await
        .unwrap();
    s.owner("ai_key_change", json!({ "use": s.chosen(&[s.bo], &[]) }))
        .await;
    assert_eq!(which(None, None).await, Ok(Some(Shared)));
    assert_eq!(
        which(None, Some(mia())).await,
        Ok(Some(Own)),
        "she isn't chosen"
    );
    let e = which(Some(Shared), Some(mia())).await.unwrap_err();
    assert!(e.contains("isn't shared with Mia"), "{e}");
}
