//! `/ws/chat/:id` and the `session_*` arms on a real router, driven as the
//! T1 broker drives a principal's child: caps, device and share come from
//! headers. The engine is the session host's stub (docs/chat/spec.md §11.1).

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::Request;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite;
use tower::ServiceExt;

use crate::access::DaemonAccess;
use crate::executor::{ExecutorTier, PrincipalId};
use crate::pty::PtyManager;
use crate::server::rpc_local::DaemonChi;
use crate::server::rpc_shell::PathGuard;
use crate::server::shared::chi_exec::tests::{wait_for, StubResolver};
use crate::server::shared::chi_exec::ChiRuntime;
use crate::server::shared::session_host;
use crate::server::shared::session_host::tests::{said, stub_claude};
use crate::server::ServerConfig;

const TOKEN: &str = "chat-ws-test-token";
const PIN: &str = "1234";
const FULL: &str = "files,sessions,dispatch,approve,settings";
const VIEW: &str = "files,sessions";

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Daemon {
    _tmp: tempfile::TempDir,
    /// The shared project's id. One of its own for each: `access::share`
    /// keeps a project's folder by id for the whole process, which is one
    /// account's server, except here.
    shared: String,
    project: PathBuf,
    other: PathBuf,
    router: Router,
    addr: SocketAddr,
}

#[derive(Clone, Copy)]
struct Who {
    caps: &'static str,
    share: Option<&'static str>,
    /// A linked device, not somebody signed in.
    linked: bool,
}

const PHONE: Who = Who {
    caps: FULL,
    share: None,
    linked: true,
};
const LAPTOP: Who = PHONE;
const SIGNED_IN: Who = Who {
    linked: false,
    ..PHONE
};
const VIEWER: Who = Who {
    caps: VIEW,
    share: None,
    linked: true,
};
/// A share whose member's own caps are everything: the share is what stops it.
const REVIEWER: Who = Who {
    caps: FULL,
    share: Some("reviewer"),
    linked: true,
};

impl Who {
    fn headers(self, shared: &str) -> Vec<(&'static str, String)> {
        let id = || PrincipalId::new_v7().to_string();
        let mut h = vec![
            ("authorization", format!("Bearer {TOKEN}")),
            ("x-ikenga-principal", id()),
            ("x-ikenga-caps", self.caps.to_string()),
        ];
        if self.linked {
            h.push(("x-ikenga-device-name", "Ned%27s%20phone".to_string()));
        }
        if let Some(role) = self.share {
            h.extend([
                ("x-ikenga-share-project", shared.to_string()),
                ("x-ikenga-share-principal", id()),
                ("x-ikenga-share-device", "-".to_string()),
                ("x-ikenga-share-role", role.to_string()),
            ]);
        }
        h
    }
}

async fn daemon() -> Daemon {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let (data, home, work) = (root.join("data"), root.join("home"), root.join("work"));
    let (project, other) = (work.join("proj"), work.join("other"));
    for d in [&data, &home, &project, &other] {
        std::fs::create_dir_all(d).unwrap();
    }
    let roots_file = root.join("roots.json");
    let roots = json!({ "roots": [work.to_string_lossy()] });
    std::fs::write(&roots_file, roots.to_string()).unwrap();
    let shared = format!("shared-{}", uuid::Uuid::new_v4().simple());
    let db = Arc::new(crate::db::PaDb::new(data.join("ikenga.db")));
    let pool = db.ensure_pool().await.unwrap();
    sqlx::query(
        "INSERT INTO projects (id, display_name, root_path, position, is_default, created_at) \
         VALUES (?, 'Shared', ?, 1, 0, 0)",
    )
    .bind(&shared)
    .bind(project.to_string_lossy().into_owned())
    .execute(&pool)
    .await
    .unwrap();
    let router = crate::server::router_for_exec_tests_with_access(
        ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            static_dir: PathBuf::from("no-spa-here"),
            pkgs_dir: None,
            data_dir: Some(data),
            auth_token: Some(TOKEN.into()),
            allowed_origins: vec![],
            idle_timeout_secs: None,
            executor_tier: ExecutorTier::T0,
        },
        Arc::new(PtyManager::new()),
        Some(db),
        Some(home),
        PathGuard::roots(Arc::new(
            crate::fs_roots::FsRoots::load(roots_file).unwrap(),
        )),
        Arc::new(DaemonChi {
            runtime: Arc::new(ChiRuntime::new()),
            resolver: Arc::new(StubResolver(stub_claude())),
            sessions: Default::default(),
        }),
        DaemonAccess::principal_child(Default::default()),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = router.clone();
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            served.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    Daemon {
        _tmp: tmp,
        shared,
        project,
        other,
        router,
        addr,
    }
}

impl Daemon {
    async fn rpc(&self, who: Who, cmd: &str, args: Value) -> Value {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("content-type", "application/json");
        for (k, v) in who.headers(&self.shared) {
            req = req.header(k, v);
        }
        let body = Body::from(json!({ "cmd": cmd, "args": args }).to_string());
        let res = self
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn http(
        &self,
        who: Who,
        method: &str,
        uri: &str,
        body: impl Into<Body>,
    ) -> (u16, axum::http::HeaderMap, Vec<u8>) {
        let mut req = Request::builder().method(method).uri(uri);
        for (k, v) in who.headers(&self.shared) {
            req = req.header(k, v);
        }
        let req = req.body(body.into()).unwrap();
        let res = self.router.clone().oneshot(req).await.unwrap();
        let (status, headers) = (res.status().as_u16(), res.headers().clone());
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, headers, body.to_vec())
    }

    /// Upload as the phone.
    async fn attachment(&self, id: &str, query: &str, body: &'static [u8]) -> Value {
        let uri = format!("/api/sessions/{id}/attachments?{query}");
        let (status, _, body) = self.http(PHONE, "POST", &uri, body).await;
        let body = serde_json::from_slice(&body).unwrap();
        assert_eq!(status, 200, "{body}");
        body
    }

    async fn ok(&self, who: Who, cmd: &str, args: Value) -> Value {
        let res = self.rpc(who, cmd, args).await;
        assert_eq!(res["ok"], true, "{cmd}: {res}");
        res["data"].clone()
    }

    async fn enable(&self) {
        let args =
            json!({ "scope": "personal", "field": "workspace.conversations", "value": true });
        self.ok(PHONE, "settings_write_field", args).await;
    }

    async fn session(&self, cwd: &std::path::Path) -> String {
        let args = json!({ "cwd": cwd.to_string_lossy() });
        let row = self.ok(PHONE, "session_create", args).await;
        row["id"].as_str().unwrap().to_string()
    }

    /// Open the socket and send the first `attach`.
    async fn attach(&self, who: Who, id: &str, from: Option<(&str, u64)>) -> Device {
        use tungstenite::client::IntoClientRequest;
        let mut req = format!("ws://{}/ws/chat/{id}", self.addr)
            .into_client_request()
            .unwrap();
        for (k, v) in who.headers(&self.shared) {
            req.headers_mut().insert(k, v.parse().unwrap());
        }
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let mut d = Device { ws, got: vec![] };
        let mut m = json!({ "type": "attach" });
        if let Some((epoch, seq)) = from {
            m["epoch"] = json!(epoch);
            m["after_seq"] = json!(seq);
        }
        d.send(m).await;
        d
    }
}

struct Device {
    ws: Ws,
    got: Vec<Value>,
}

impl Device {
    async fn send(&mut self, m: Value) {
        let text = tungstenite::Message::Text(m.to_string());
        self.ws.send(text).await.unwrap();
    }

    async fn prompt(&mut self, id: &str, text: &str) {
        let content = json!([{ "type": "text", "text": text }]);
        self.send(json!({ "type": "prompt", "client_id": id, "content": content }))
            .await;
    }

    async fn next(&mut self) -> Option<Value> {
        loop {
            match self.ws.next().await? {
                Ok(tungstenite::Message::Text(t)) => {
                    let v: Value = serde_json::from_str(&t).unwrap();
                    self.got.push(v.clone());
                    return Some(v);
                }
                Ok(tungstenite::Message::Close(c)) => {
                    let code = c.map(|c| u16::from(c.code));
                    self.got.push(json!({ "type": "closed", "code": code }));
                    return None;
                }
                Ok(_) => {}
                Err(_) => return None,
            }
        }
    }

    /// Read until `pred`; the message that matched.
    async fn until(&mut self, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        let found = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(v) = self.next().await {
                if pred(&v) {
                    return Some(v);
                }
            }
            None
        })
        .await;
        match found {
            Ok(Some(v)) => v,
            _ => panic!("never got {what}; got {:#?}", self.got),
        }
    }

    async fn until_event(&mut self, ty: &str) -> Value {
        self.until(ty, |v| v["event"]["type"] == ty).await["event"].clone()
    }

    async fn until_type(&mut self, ty: &str) -> Value {
        self.until(ty, |v| v["type"] == ty).await
    }

    /// Nothing but silence for `ms`.
    async fn quiet(&mut self, ms: u64) {
        if let Ok(m) = tokio::time::timeout(Duration::from_millis(ms), self.next()).await {
            panic!("expected nothing, got {m:?}");
        }
    }

    /// Read until nothing has come for `ms`.
    async fn settle(&mut self, ms: u64) {
        while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(ms), self.next()).await {
        }
    }

    fn events(&self) -> Vec<(u64, Value)> {
        self.got
            .iter()
            .filter(|v| v["type"] == "event")
            .map(|v| (v["seq"].as_u64().unwrap(), v["event"].clone()))
            .collect()
    }
}

fn state_is(s: &'static str) -> impl Fn(&Value) -> bool {
    move |v| v["type"] == "state" && v["session"]["state"] == s
}

#[tokio::test]
async fn it_is_off_until_switched_on() {
    let d = daemon().await;
    let args = json!({ "cwd": d.project.to_string_lossy() });
    let res = d.rpc(PHONE, "session_create", args).await;
    assert_eq!(res["ok"], false);
    assert!(res["error"].as_str().unwrap().contains("disabled"), "{res}");
    d.enable().await;
    let id = d.session(&d.project).await;
    let off = json!({ "scope": "personal", "field": "workspace.conversations", "value": false });
    d.ok(PHONE, "settings_write_field", off).await;
    // What exists stays readable; nothing new runs.
    let mut dev = d.attach(PHONE, &id, None).await;
    dev.until_type("hello").await;
    dev.prompt("a", "hi").await;
    assert_eq!(dev.until_type("error").await["code"], "disabled");
}

/// Drop the socket in the middle of a turn; the device gets every event
/// exactly once, in order, across both connections, and another device
/// replays all of it.
#[tokio::test]
async fn a_dropped_connection_misses_and_repeats_nothing() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut phone = d.attach(PHONE, &id, None).await;
    let hello = phone.until_type("hello").await;
    assert_eq!(hello["last_seq"], 0);
    assert_eq!(hello["can"]["send"], true);
    assert_eq!(hello["capabilities"]["approvals"], true);
    let epoch = hello["epoch"].as_str().unwrap().to_string();
    phone.prompt("a", "hold").await;
    let ack = phone.until_type("ack").await;
    assert_eq!(
        (&ack["re"], &ack["client_id"], &ack["status"]),
        (&json!("prompt"), &json!("a"), &json!("running"))
    );
    phone
        .until("the start of the answer", |v| {
            v["event"]["sessionUpdate"] == "agent_message_chunk"
        })
        .await;
    let seen = phone.events();
    drop(phone);
    std::fs::write(d.project.join("gate"), "").unwrap();

    let last = seen.last().unwrap().0;
    let mut phone = d.attach(PHONE, &id, Some((&epoch, last))).await;
    // The turn may have ended before it was back: then this says so.
    let hello = phone.until_type("hello").await;
    phone.until_event("turn_ended").await;
    if hello["session"]["state"] != "idle" {
        phone.until("idle", state_is("idle")).await;
    }
    assert!(phone.got.iter().all(|v| v["type"] != "reset"));
    let all: Vec<_> = seen.into_iter().chain(phone.events()).collect();
    let seqs: Vec<u64> = all.iter().map(|(s, _)| *s).collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>());
    assert_eq!(said(all.iter().map(|(_, e)| e)), "Hello there.");

    let mut laptop = d.attach(LAPTOP, &id, None).await;
    laptop.until_event("turn_ended").await;
    assert_eq!(laptop.events(), all);
    let page = d
        .ok(
            LAPTOP,
            "session_events",
            json!({ "sessionId": id, "beforeSeq": 3 }),
        )
        .await;
    let page = page["events"].as_array().unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0]["event"], all[0].1);
}

#[tokio::test]
async fn a_device_with_an_old_log_starts_over() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    for from in [("another-epoch", 0), ("another-epoch", 999)] {
        let mut dev = d.attach(PHONE, &id, Some(from)).await;
        let hello = dev.until_type("hello").await;
        let reset = dev.until_type("reset").await;
        assert_eq!(reset["epoch"], hello["epoch"]);
        assert_eq!(reset["after_seq"], 0);
    }
}

/// A lost reply makes a phone send again, on a new socket.
#[tokio::test]
async fn a_resent_message_is_one_turn() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut a = d.attach(PHONE, &id, None).await;
    let mut b = d.attach(PHONE, &id, None).await;
    a.prompt("same", "hello").await;
    b.prompt("same", "hello").await;
    let (x, y) = (a.until_type("ack").await, b.until_type("ack").await);
    let mut got = [x["status"].clone(), y["status"].clone()];
    got.sort_by_key(|s| s == "duplicate");
    assert_eq!(got, [json!("running"), json!("duplicate")]);
    a.until("idle", state_is("idle")).await;
    let turns = a
        .events()
        .iter()
        .filter(|(_, e)| e["type"] == "turn_started")
        .count();
    assert_eq!(turns, 1);
}

/// Two devices see the same events; the first approval wins and the second
/// device is told.
#[tokio::test]
async fn the_first_of_two_devices_approves() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut phone = d.attach(PHONE, &id, None).await;
    let mut laptop = d.attach(LAPTOP, &id, None).await;
    phone.prompt("a", "ask").await;
    let ask = phone.until_event("ask_opened").await;
    assert_eq!(laptop.until_event("ask_opened").await, ask);
    phone.until("needs you", state_is("needs_you")).await;

    // It is an ordinary row in the notification centre.
    let rows = d.ok(PHONE, "notifications_list", json!({})).await;
    let row = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == ask["notification_id"])
        .unwrap_or_else(|| panic!("{rows}"));
    assert_eq!(row["can_decide"], true, "{row}");
    assert!(row.get("can_allow_always").is_none(), "{row}");
    assert_eq!(row["action"]["via"], "session");

    // Someone who may only watch can't decide it.
    let decide = |v: &str| json!({ "notificationId": ask["notification_id"], "decision": v });
    let refused = d
        .rpc(VIEWER, "permission_decide", decide("allow_once"))
        .await;
    assert_eq!(refused["ok"], false, "{refused}");
    d.ok(LAPTOP, "permission_decide", decide("allow_once"))
        .await;
    let late = d.rpc(PHONE, "permission_decide", decide("deny")).await;
    assert_eq!(late["ok"], false, "{late}");

    for dev in [&mut phone, &mut laptop] {
        let r = dev.until_event("ask_resolved").await;
        assert_eq!(r["outcome"], "allowed");
        assert_eq!(r["by"]["via"], "session");
        dev.until("idle", state_is("idle")).await;
    }
    assert_eq!(phone.events(), laptop.events());
    assert!(said(phone.events().iter().map(|(_, e)| e)).contains("Did it."));
}

/// A looser mode answers later asks in advance, so it takes `approve`
/// however it is set.
#[tokio::test]
async fn a_device_that_cannot_approve_cannot_loosen_the_mode() {
    let d = daemon().await;
    d.enable().await;
    let sender = Who {
        caps: "files,sessions,dispatch",
        share: None,
        linked: true,
    };
    let args = |mode: &str| json!({ "cwd": d.project.to_string_lossy(), "mode": mode });
    let res = d.rpc(sender, "session_create", args("auto")).await;
    assert_eq!(res["ok"], false, "{res}");
    d.ok(PHONE, "session_create", args("auto")).await;
    let row = d.ok(sender, "session_create", args("default")).await;
    let mut dev = d.attach(sender, row["id"].as_str().unwrap(), None).await;
    assert_eq!(
        dev.until_type("hello").await["can"],
        json!({"send": true, "set_mode": false, "skip_everything": false, "reason": null})
    );
    dev.send(json!({"type": "set_mode", "mode": "auto"})).await;
    assert_eq!(dev.until_type("error").await["code"], "forbidden");
    // Remote Control would let somebody approve on claude.ai, and Chrome is
    // the person's own browser.
    for typed in ["/remote-control", "/rc phone", "/chrome"] {
        let content = json!([{ "type": "text", "text": typed }]);
        dev.send(json!({ "type": "prompt", "client_id": typed, "content": content }))
            .await;
        let refused = dev.until_type("error").await;
        assert_eq!(refused["code"], "not_from_here", "{typed}");
        assert_eq!(refused["client_id"], typed);
    }
}

/// Nor may it be made the usual from a phone, whatever that may change otherwise.
#[tokio::test]
async fn only_somebody_signed_in_can_make_skipping_the_usual() {
    let d = daemon().await;
    let field = "engines.claudeConversationMode";
    let set = |mode: &str| json!({ "scope": "personal", "field": field, "value": mode });
    let saved = || async {
        let read = json!({ "scope": "personal" });
        let file = d.ok(PHONE, "settings_read_file", read).await;
        file["effective"]["engines"]["claudeConversationMode"].clone()
    };
    let skip = "bypassPermissions";
    let res = d.rpc(PHONE, "settings_write_field", set(skip)).await;
    assert_eq!(res["ok"], false, "{res}");
    assert_eq!(saved().await, "default");
    d.ok(PHONE, "settings_write_field", set("plan")).await;
    d.ok(SIGNED_IN, "settings_write_field", set(skip)).await;
    assert_eq!(saved().await, skip);
    // It is what a person is offered. One that names no mode asks first.
    d.enable().await;
    let args = json!({ "cwd": d.project.to_string_lossy() });
    let row = d.ok(SIGNED_IN, "session_create", args).await;
    let mut desk = d.attach(SIGNED_IN, row["id"].as_str().unwrap(), None).await;
    assert_eq!(desk.until_type("hello").await["session"]["mode"], "default");
    // Back to asking, for whoever may change settings.
    d.ok(PHONE, "settings_write_field", set("default")).await;
}

/// Whoever finds a phone can't switch off what protects from that.
#[tokio::test]
async fn only_somebody_signed_in_can_skip_everything() {
    let d = daemon().await;
    d.enable().await;
    let mode = "bypassPermissions";
    let args = json!({ "cwd": d.project.to_string_lossy(), "mode": mode });
    for who in [PHONE, REVIEWER] {
        let res = d.rpc(who, "session_create", args.clone()).await;
        assert_eq!(res["ok"], false, "{res}");
    }
    let id = d.session(&d.project).await;
    let mut phone = d.attach(PHONE, &id, None).await;
    let can = phone.until_type("hello").await["can"].clone();
    assert_eq!(can["set_mode"], true);
    assert_eq!(can["skip_everything"], false);
    let set = |mode: &str| json!({ "type": "set_mode", "mode": mode });
    phone.send(set(mode)).await;
    assert_eq!(phone.until_type("error").await["code"], "forbidden");

    let mut desk = d.attach(SIGNED_IN, &id, None).await;
    let hello = desk.until_type("hello").await;
    assert_eq!(hello["can"]["skip_everything"], true);
    assert_eq!(hello["session"]["mode"], "default");
    desk.send(set(mode)).await;
    desk.until_type("ack").await;
    phone
        .until("it on the phone", |v| v["session"]["mode"] == mode)
        .await;
    // Off is for everyone who may answer.
    phone.send(set("default")).await;
    phone.until_type("ack").await;
    desk.until("it on the desk", |v| {
        v["type"] == "state" && v["session"]["mode"] == "default"
    })
    .await;
    let row = d.ok(SIGNED_IN, "session_create", args).await;
    assert_eq!(row["mode"], mode);
}

#[tokio::test]
async fn a_view_only_device_watches_and_nothing_else() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut tv = d.attach(VIEWER, &id, None).await;
    let hello = tv.until_type("hello").await;
    assert_eq!(
        hello["can"],
        json!({"send": false, "set_mode": false, "skip_everything": false, "reason": "view_only"})
    );
    for m in [
        json!({"type":"prompt","client_id":"x","content":[{"type":"text","text":"hi"}]}),
        json!({"type":"cancel"}),
        json!({"type":"unqueue","client_id":"x"}),
        json!({"type":"release_queue"}),
        json!({"type":"prepare"}),
        json!({"type":"answer_question","request_id":"r","answers":{"q":"a"}}),
        json!({"type":"set_model","model":"m"}),
        json!({"type":"switch_engine","engine":"codex","model":"m"}),
        json!({"type":"set_mode","mode":"auto"}),
        json!({"type":"from_the_future"}),
        json!({}),
    ] {
        tv.send(m.clone()).await;
        let e = tv.until_type("error").await;
        assert_eq!(e["code"], "forbidden", "{m} -> {e}");
        assert_eq!(e.get("re"), m.get("type"), "{m} -> {e}");
    }
    for cmd in [
        "session_create",
        "session_rename",
        "session_archive",
        "session_delete",
        "session_open_terminal",
        "session_take_back",
        "session_continue",
    ] {
        let args = json!({ "sessionId": id, "title": "t", "externalId": "x" });
        assert_eq!(d.rpc(VIEWER, cmd, args).await["ok"], false, "{cmd}");
    }
    // Watching works.
    let mut phone = d.attach(PHONE, &id, None).await;
    phone.prompt("a", "hello").await;
    tv.until_event("turn_ended").await;
    let turns = tv
        .events()
        .iter()
        .filter(|(_, e)| e["type"] == "turn_started")
        .count();
    assert_eq!(turns, 1);
}

#[tokio::test]
async fn a_share_reads_its_project_and_learns_nothing_else() {
    let d = daemon().await;
    d.enable().await;
    let inside = d.session(&d.project).await;
    let outside = d.session(&d.other).await;
    for id in [&inside, &outside] {
        let mut phone = d.attach(PHONE, id, None).await;
        phone.prompt("a", "hello").await;
        phone.until("idle", state_is("idle")).await;
    }
    // Resolves the share's root for the socket, as the member's page load does.
    let list = d.ok(REVIEWER, "session_list", json!({})).await;
    let ids: Vec<_> = list.as_array().unwrap().iter().map(|s| &s["id"]).collect();
    assert_eq!(ids, [&json!(inside)]);

    let mut member = d.attach(REVIEWER, &inside, None).await;
    let hello = member.until_type("hello").await;
    assert_eq!(hello["can"]["reason"], "share_read_only");
    let end = member.until_event("turn_ended").await;
    assert_eq!(end.get("cost_usd"), None, "{end}");
    assert_eq!(end.get("usage"), None);
    let user = member.events()[1].1.clone();
    assert_eq!(user["type"], "user_message");
    assert_eq!(user.get("from"), None, "not which of the owner's devices");
    member.prompt("m", "do something").await;
    assert_eq!(member.until_type("error").await["code"], "share_read_only");
    let page = d
        .ok(REVIEWER, "session_events", json!({ "sessionId": inside }))
        .await;
    assert!(!page.to_string().contains("cost"), "{page}");

    // A session elsewhere looks exactly like one that doesn't exist.
    let missing = uuid::Uuid::new_v4().to_string();
    let mut answers = Vec::new();
    for id in [&outside, &missing] {
        let mut dev = d.attach(REVIEWER, id, None).await;
        while dev.next().await.is_some() {}
        let get = d
            .rpc(REVIEWER, "session_get", json!({ "sessionId": id }))
            .await;
        answers.push((dev.got, get));
    }
    assert_eq!(answers[0], answers[1]);
    assert_eq!(answers[0].0.last().unwrap()["code"], super::CLOSE_NOT_FOUND);
}

/// Replay is the owner's alone, also for those who may read the conversation. And it works with
/// conversations switched off, as reading does.
#[tokio::test]
async fn nobody_in_a_share_replays_a_conversation() {
    let d = daemon().await;
    d.enable().await;
    let id = d.talk(&d.project, "hello").await;
    d.ok(REVIEWER, "session_events", json!({ "sessionId": id })).await;
    let off = json!({ "scope": "personal", "field": "workspace.conversations", "value": false });
    d.ok(PHONE, "settings_write_field", off).await;
    let page = d
        .ok(PHONE, "conversation_replay_page", json!({ "sessionId": id, "from": 0 }))
        .await;
    assert_eq!(page["status"], "ok", "{page}");
    let wrote = page["entries"].as_array().unwrap();
    let wrote = wrote.iter().find(|e| e["kind"] == "wrote").unwrap();
    assert_eq!(wrote["by"], json!({ "name": "Ned's phone", "owner": true }));
    let step = json!({ "sessionId": id, "off": wrote["off"] });
    let calls = [
        ("conversation_replay_page", json!({ "sessionId": id, "from": 0 })),
        ("conversation_replay_step", step.clone()),
        ("conversation_replay_after", step),
        ("conversation_replay_search", json!({ "sessionId": id, "text": "hello", "from": 0 })),
    ];
    for (cmd, args) in calls {
        for role in ["reviewer", "operator"] {
            let member = Who { share: Some(role), ..REVIEWER };
            let r = d.rpc(member, cmd, args.clone()).await;
            assert_eq!(r["ok"], false, "{role} {cmd}: {r}");
            assert!(!r.to_string().contains("hello"), "{r}");
        }
        d.ok(PHONE, cmd, args).await;
    }
    // One that was never there reads as one whose log is gone, and no log is made for it.
    let none = json!({ "sessionId": uuid::Uuid::new_v4().to_string(), "from": 0 });
    let r = d.ok(PHONE, "conversation_replay_page", none).await;
    assert_eq!(r["status"], "gone");
    let bad = json!({ "sessionId": "../../x", "from": 0 });
    assert_eq!(d.rpc(PHONE, "conversation_replay_page", bad).await["ok"], false);
}

/// A member may answer a request in the shared project. The log says that it wasn't the owner.
#[tokio::test]
async fn the_log_tells_a_members_answer_from_the_owners() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut phone = d.attach(PHONE, &id, None).await;
    let member = Who { share: Some("operator"), ..REVIEWER };
    let signed_in = Who { linked: false, ..member };
    let all = [(member, false), (signed_in, false), (LAPTOP, true)];
    for (n, (who, owner)) in all.into_iter().enumerate() {
        phone.prompt(&format!("p{n}"), "ask").await;
        let ask = phone.until_event("ask_opened").await;
        let decide = json!({ "notificationId": ask["notification_id"], "decision": "allow_once" });
        d.ok(who, "permission_decide", decide).await;
        let done = phone.until_event("ask_resolved").await;
        assert_eq!(done["by"]["owner"], owner, "{done}");
        // Only the server's own token is `operator`, and that has no share. Replay takes it for the
        // owner in logs from before `owner` was written, so a member must never be that.
        assert_ne!(done["by"]["via"], "operator", "{done}");
        phone.until("idle", state_is("idle")).await;
    }
    let started = phone.events().into_iter().map(|(_, e)| e);
    let started = started.filter(|e| e["type"] == "turn_started");
    assert!(started.into_iter().all(|e| e["mode"] == "default"));
}

impl Daemon {
    /// Every answer of a whole search.
    async fn search(&self, who: Who, query: &str) -> Vec<Value> {
        let mut out = vec![
            self.ok(who, "session_search", json!({ "query": query }))
                .await,
        ];
        while let Some(next) = out.last().unwrap()["next"].as_str().map(str::to_string) {
            let args = json!({ "query": query, "next": next });
            out.push(self.ok(who, "session_search", args).await);
        }
        out
    }

    /// A conversation in `cwd` that is called, and was told, `text`.
    async fn talk(&self, cwd: &std::path::Path, text: &str) -> String {
        let id = self.session(cwd).await;
        let mut phone = self.attach(PHONE, &id, None).await;
        phone.prompt("a", text).await;
        phone.until("idle", state_is("idle")).await;
        id
    }
}

fn found(answers: &[Value]) -> Vec<&str> {
    let rows = answers.iter().flat_map(|a| {
        let of = |k: &str| a[k].as_array().unwrap().iter();
        of("titles").chain(of("found")).collect::<Vec<_>>()
    });
    rows.map(|r| r["id"].as_str().unwrap()).collect()
}

/// docs/chat/spec.md §6.7: a share finds what is inside its project, and an
/// answer about something outside it is the answer about nothing at all.
#[tokio::test]
async fn a_share_finds_only_what_is_in_its_project() {
    let d = daemon().await;
    d.enable().await;
    let nothing = d.search(REVIEWER, "platypus").await;
    let inside = d.talk(&d.project, "walrus inside").await;
    let outside = d.talk(&d.other, "walrus platypus outside").await;

    let mut owner = found(&d.search(PHONE, "walrus").await)
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
    owner.sort();
    let mut both = vec![inside.clone(), inside.clone(), outside.clone(), outside];
    both.sort();
    assert_eq!(owner, both, "by name and by message");

    let theirs = d.search(REVIEWER, "walrus").await;
    assert_eq!(found(&theirs), [&inside, &inside]);
    assert!(!json!(theirs).to_string().contains("outside"), "{theirs:?}");
    // The same as before there was one.
    assert_eq!(d.search(REVIEWER, "platypus").await, nothing);
    // A place in the owner's search leads nowhere else.
    let args = json!({ "query": "platypus", "next": "2999|-|0" });
    assert_eq!(
        d.ok(REVIEWER, "session_search", args).await["found"],
        json!([])
    );
}

#[tokio::test]
async fn nobody_finds_what_is_in_another_account() {
    // Each account has a server of its own, with its own data.
    let (ned, ada) = (daemon().await, daemon().await);
    ned.enable().await;
    ada.enable().await;
    let nothing = ada.search(PHONE, "walrus").await;
    ned.talk(&ned.project, "walrus").await;
    assert_eq!(found(&ned.search(PHONE, "walrus").await).len(), 2);
    assert_eq!(ada.search(PHONE, "walrus").await, nothing);
    assert_eq!(ada.search(REVIEWER, "walrus").await, nothing);
}

/// As reading is: a view-only device may, whatever the setting says, but not
/// while the account is locked.
#[tokio::test]
async fn searching_needs_what_reading_needs() {
    let d = daemon().await;
    d.enable().await;
    let id = d.talk(&d.project, "walrus").await;
    let off = json!({ "scope": "personal", "field": "workspace.conversations", "value": false });
    d.ok(PHONE, "settings_write_field", off).await;
    assert_eq!(found(&d.search(VIEWER, "walrus").await), [&id, &id]);
    let nobody = Who {
        caps: "files",
        share: None,
        linked: true,
    };
    let args = json!({ "query": "walrus" });
    let refused = d.rpc(nobody, "session_search", args.clone()).await;
    assert_ne!(refused["ok"], true, "{refused}");
    d.ok(PHONE, "app_lock_set_secret", json!({ "next": PIN }))
        .await;
    d.ok(PHONE, "app_lock_lock", json!({})).await;
    let locked = d.rpc(PHONE, "session_search", args).await;
    assert_ne!(locked["ok"], true, "{locked}");
}

/// docs/chat/spec.md §8: every device sees where control is; a share sees
/// that much and no more, and moves nothing.
#[tokio::test]
async fn a_conversation_in_a_terminal_is_read_only_everywhere() {
    let sender = Who {
        caps: "sessions,dispatch",
        share: None,
        linked: true,
    };
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let session = json!({ "sessionId": id });
    let r = d.rpc(PHONE, "session_open_terminal", session.clone()).await;
    let e = r["error"].as_str().unwrap();
    assert!(e.contains("nothing_to_resume: "), "{e}");
    let mut phone = d.attach(PHONE, &id, None).await;
    let hello = phone.until_type("hello").await;
    assert_eq!(hello["controller"], "conversation");
    assert_eq!(hello["capabilities"]["open_in_terminal"], true);
    phone.prompt("a", "hello").await;
    phone.until("idle", state_is("idle")).await;
    d.ok(REVIEWER, "session_list", json!({})).await;
    for cmd in ["session_open_terminal", "session_take_back"] {
        assert_eq!(d.rpc(REVIEWER, cmd, session.clone()).await["ok"], false);
    }
    let r = d.rpc(REVIEWER, "session_continue", json!({ "externalId": "x" }));
    assert_eq!(r.await["ok"], false);

    let t = d.ok(sender, "session_open_terminal", session.clone()).await;
    let again = d.ok(LAPTOP, "session_open_terminal", session.clone()).await;
    assert_eq!(t, again, "the same terminal, from another device");
    let list = d.ok(LAPTOP, "pty_terminal_list", json!({})).await;
    let held = list.as_array().unwrap();
    let held = held.iter().find(|x| x["pty_id"] == t["pty_id"]).unwrap();
    assert_eq!(held["terminal_id"], t["terminal_id"]);
    let there = phone.until("in a terminal", state_is("in_terminal")).await;
    assert_eq!(there["controller"], "terminal");
    assert_eq!(there["terminal"], t);
    phone.prompt("b", "hello").await;
    assert_eq!(phone.until_type("error").await["code"], "in_terminal");

    let mut member = d.attach(REVIEWER, &id, None).await;
    let hello = member.until_type("hello").await;
    assert_eq!(hello["controller"], "terminal");
    assert_eq!(hello.get("terminal"), None);
    let opened = member.until_event("terminal_opened").await;
    assert_eq!((opened.get("by"), opened.get("terminal_id")), (None, None));
    let get = d.ok(REVIEWER, "session_get", session.clone()).await;
    assert_eq!(get["controller"], "terminal");
    assert!(!get.to_string().contains(t["pty_id"].as_str().unwrap()));

    // Nobody can start a second one by hand from here either.
    let cmd: Vec<String> = serde_json::from_value(held["argv"].clone()).unwrap();
    let spawn = json!({ "cmd": cmd, "cwd": d.project });
    let r = d.rpc(PHONE, "pty_spawn", spawn).await;
    let e = r["error"].as_str().unwrap();
    assert!(e.contains("open_in_conversation"), "{e}");

    let r = d.rpc(PHONE, "session_take_back", session.clone()).await;
    let e = r["error"].as_str().unwrap();
    assert!(e.contains("terminal_running: "), "{e}");
    let end = json!({ "sessionId": id, "end": true });
    d.ok(sender, "session_take_back", end).await;
    let back = phone.until("back", state_is("parked")).await;
    assert_eq!(back["controller"], "conversation");
    assert_eq!(back["terminal"], Value::Null);
    phone.prompt("b", "hello").await;
    phone.until("idle", state_is("idle")).await;
}

/// WP-C (R4-6a): a prompt sent behind the lock screen never runs, and one
/// sent after the unlock does.
#[tokio::test]
async fn chat_prompt_sent_while_locked_never_runs_after_unlock() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    d.ok(PHONE, "app_lock_set_secret", json!({ "next": PIN }))
        .await;
    let mut phone = d.attach(PHONE, &id, None).await;
    phone.until_type("queued").await;
    d.ok(PHONE, "app_lock_lock", json!({})).await;
    phone.prompt("a", "while locked").await;
    phone.quiet(400).await;
    let res = d
        .rpc(PHONE, "app_lock_unlock", json!({ "secret": PIN }))
        .await;
    assert_eq!(res["data"]["ok"], true, "{res}");
    phone.quiet(700).await;
    phone.prompt("b", "after unlock").await;
    phone.until_event("turn_ended").await;
    let sent = phone.events()[1].1["client_id"].clone();
    assert_eq!(sent, "b");
}

/// WP-C round 6: a turn started before the lock keeps running and answers
/// during it; its output waits for the unlock, and a prompt sent meanwhile
/// is not queued behind it.
#[tokio::test]
async fn chat_output_of_a_turn_started_before_the_lock_is_held_until_unlock() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    d.ok(PHONE, "app_lock_set_secret", json!({ "next": PIN }))
        .await;
    let mut phone = d.attach(PHONE, &id, None).await;
    phone.prompt("a", "hold").await;
    phone
        .until("the start of the answer", |v| {
            v["event"]["sessionUpdate"] == "agent_message_chunk"
        })
        .await;

    // The state messages that go with it: nothing else comes until the gate.
    phone.settle(300).await;

    d.ok(PHONE, "app_lock_lock", json!({})).await;
    std::fs::write(d.project.join("gate"), "").unwrap();
    phone.prompt("b", "while locked").await;
    // A device that connects behind the lock screen is told nothing yet.
    let mut laptop = d.attach(LAPTOP, &id, None).await;
    phone.quiet(700).await;
    laptop.quiet(100).await;

    let res = d
        .rpc(PHONE, "app_lock_unlock", json!({ "secret": PIN }))
        .await;
    assert_eq!(res["data"]["ok"], true, "{res}");
    phone.until_event("turn_ended").await;
    laptop.until_event("turn_ended").await;
    phone.until("idle", state_is("idle")).await;
    phone.settle(500).await;
    let events = phone.events();
    assert_eq!(said(events.iter().map(|(_, e)| e)), "Hello there.");
    let prompts = events
        .iter()
        .filter(|(_, e)| e["type"] == "user_message")
        .count();
    assert_eq!(prompts, 1, "the one sent while locked never ran");
}

#[tokio::test]
async fn what_it_cannot_do_is_said() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let mut dev = d.attach(PHONE, &id, None).await;
    dev.until_type("hello").await;
    let image = json!([{ "type": "image", "data": "…" }]);
    for (m, code) in [
        (
            json!({"type":"prompt","client_id":"i","content":image}),
            "unsupported_content",
        ),
        (
            json!({"type":"prompt","client_id":"i","content":[]}),
            "invalid_request",
        ),
        (json!({"type":"prompt"}), "invalid_request"),
        (json!({"type":"made_up"}), "invalid_request"),
        (json!({"type":"set_mode","mode":"yolo"}), "invalid_mode"),
        (json!({"type":"unqueue","client_id":"zz"}), "not_queued"),
        (
            json!({"type":"answer_question","request_id":"zz","answers":{"a":"b"}}),
            "already_resolved",
        ),
    ] {
        dev.send(m.clone()).await;
        assert_eq!(dev.until_type("error").await["code"], code, "{m}");
    }
    dev.send(json!({"type":"cancel"})).await;
    assert_eq!(dev.until_type("ack").await["was_running"], false);
    // The server's own state is no place to work in.
    let args = json!({ "cwd": d.project.parent().unwrap().parent().unwrap().join("data") });
    let res = d.rpc(PHONE, "session_create", args).await;
    assert_eq!(res["ok"], false, "{res}");
    let gone = wait_for(|| async {
        d.ok(PHONE, "session_archive", json!({ "sessionId": id }))
            .await;
        d.ok(PHONE, "session_list", json!({})).await == json!([])
    });
    assert!(gone.await);
}

fn code_of(body: &[u8]) -> String {
    let v: Value = serde_json::from_slice(body).unwrap();
    v["code"].as_str().unwrap_or_default().to_string()
}

/// docs/chat/spec.md §6.6: up, into a message, and back down.
#[tokio::test]
async fn an_attachment_goes_up_into_a_message_and_comes_back() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let png = b"\x89PNG\r\n\x1a\npicture";
    let file = d
        .attachment(&id, "name=a%20b.png&mime=text/plain", png)
        .await;
    assert_eq!(file["name"], "a b.png");
    assert_eq!(file["mime"], "image/png");
    assert_eq!(file["size"], png.len());
    let at = |a: &Value| {
        let a = a["attachmentId"].as_str().unwrap();
        format!("/api/sessions/{id}/attachments/{a}")
    };
    let mut phone = d.attach(PHONE, &id, None).await;
    let block = json!({ "type": "attachment", "id": file["attachmentId"] });
    phone
        .send(json!({ "type": "prompt", "client_id": "a", "content": [block] }))
        .await;
    let said = phone.until_event("user_message").await;
    assert_eq!(said["content"][0]["path"], file["path"]);
    assert_eq!(said["from"]["name"], "Ned's phone");
    phone.until_event("turn_ended").await;
    phone
        .send(json!({ "type": "prompt", "client_id": "b",
            "content": [{ "type": "attachment", "id": "nothing" }] }))
        .await;
    assert_eq!(
        phone.until_type("error").await["code"],
        "unknown_attachment"
    );

    let (status, h, body) = d.http(PHONE, "GET", &at(&file), "").await;
    assert_eq!((status, body.as_slice()), (200, png.as_slice()));
    assert_eq!(h["content-type"], "application/octet-stream");
    assert_eq!(h["x-content-type-options"], "nosniff");
    let (_, h, _) = d
        .http(PHONE, "GET", &format!("{}?inline=1", at(&file)), "")
        .await;
    assert_eq!(h["content-type"], "image/png");
    assert!(h["content-disposition"]
        .to_str()
        .unwrap()
        .starts_with("inline"));
    // A page is never shown on this server's own address.
    let page = d
        .attachment(&id, "name=x.html&mime=text/html", b"<p>")
        .await;
    let (_, h, _) = d
        .http(PHONE, "GET", &format!("{}?inline=1", at(&page)), "")
        .await;
    assert_eq!(h["content-type"], "application/octet-stream");

    let (status, _, body) = d.http(PHONE, "DELETE", &at(&file), "").await;
    assert_eq!((status, code_of(&body).as_str()), (409, "attachment_sent"));
    assert_eq!(d.http(PHONE, "DELETE", &at(&page), "").await.0, 200);
    assert_eq!(d.http(PHONE, "GET", &at(&page), "").await.0, 404);

    // Too much, said in advance or not.
    let uri = format!("/api/sessions/{id}/attachments?name=big");
    let big = vec![0u8; 25 * 1024 * 1024 + 1];
    let (status, _, body) = d.http(PHONE, "POST", &uri, big.clone()).await;
    assert_eq!((status, code_of(&body).as_str()), (413, "too_large"));
    let pieces = futures_util::stream::iter(
        big.chunks(1024 * 1024)
            .map(|c| Ok::<_, std::io::Error>(c.to_vec()))
            .collect::<Vec<_>>(),
    );
    let (status, _, _) = d.http(PHONE, "POST", &uri, Body::from_stream(pieces)).await;
    assert_eq!(status, 413);
    let folder = PathBuf::from(file["path"].as_str().unwrap());
    let folder = folder.parent().unwrap().parent().unwrap();
    assert_eq!(
        std::fs::read_dir(folder).unwrap().count(),
        2,
        "no leftovers"
    );
}

#[tokio::test]
async fn attachments_follow_the_access_rules() {
    let d = daemon().await;
    d.enable().await;
    let id = d.session(&d.project).await;
    let outside = d.session(&d.other).await;
    let uri = |id: &str| format!("/api/sessions/{id}/attachments?name=a.txt");
    let at = |id: &str, a: &Value| {
        let a = a["attachmentId"].as_str().unwrap();
        format!("/api/sessions/{id}/attachments/{a}")
    };
    let sent = d.attachment(&id, "name=sent.txt", b"sent").await;
    let unsent = d.attachment(&id, "name=unsent.txt", b"unsent").await;
    let elsewhere = d.attachment(&outside, "name=else.txt", b"else").await;
    for (id, file) in [(&id, &sent), (&outside, &elsewhere)] {
        let mut phone = d.attach(PHONE, id, None).await;
        let content = json!([
            { "type": "attachment", "id": file["attachmentId"] },
            { "type": "text", "text": "draw" },
        ]);
        phone
            .send(json!({ "type": "prompt", "client_id": "a", "content": content }))
            .await;
        phone.until("idle", state_is("idle")).await;
    }

    // Watching doesn't let anyone add; reading does.
    for who in [VIEWER, REVIEWER] {
        assert_eq!(d.http(who, "POST", &uri(&id), "x").await.0, 403);
        assert_eq!(d.http(who, "DELETE", &at(&id, &unsent), "").await.0, 403);
        assert_eq!(d.http(who, "GET", &at(&id, &sent), "").await.2, b"sent");
    }
    assert_eq!(d.http(VIEWER, "GET", &at(&id, &unsent), "").await.0, 200);
    let nothing = Who {
        caps: "files",
        share: None,
        linked: true,
    };
    assert_eq!(d.http(nothing, "GET", &at(&id, &sent), "").await.0, 403);
    let mut anyone = Request::builder().uri(at(&id, &sent));
    anyone = anyone.header("authorization", "Bearer wrong");
    let req = anyone.body(Body::empty()).unwrap();
    assert_eq!(d.router.clone().oneshot(req).await.unwrap().status(), 401);

    // A share sees neither what wasn't sent nor another project's, and each
    // looks like nothing at all.
    let missing = json!({ "attachmentId": uuid::Uuid::new_v4().to_string() });
    let gone = d.http(REVIEWER, "GET", &at(&id, &missing), "").await;
    assert_eq!(gone.0, 404);
    let hidden = d.http(REVIEWER, "GET", &at(&id, &unsent), "").await;
    assert_eq!((hidden.0, &hidden.2), (gone.0, &gone.2));
    let no_session = d.http(REVIEWER, "GET", &at("nope", &sent), "").await;
    let other = d.http(REVIEWER, "GET", &at(&outside, &elsewhere), "").await;
    assert_eq!((other.0, &other.2), (no_session.0, &no_session.2));

    // It sees the files made in its project, and not where the server keeps
    // the ones attached.
    let page = d
        .ok(REVIEWER, "session_events", json!({ "sessionId": id }))
        .await;
    let all = page["events"].as_array().unwrap();
    let of = |t: &str| -> Vec<&Value> {
        all.iter()
            .map(|e| &e["event"])
            .filter(|e| e["type"] == t)
            .collect()
    };
    assert_eq!(of("user_message")[0]["content"][0]["path"], "sent.txt");
    assert!(!page.to_string().contains("session-files"));
    assert!(!page.to_string().contains("Ned"));
    assert_eq!(of("file").len(), 2);
    assert_eq!(
        d.rpc(REVIEWER, "session_delete", json!({ "sessionId": id }))
            .await["ok"],
        false
    );

    // Locked: nothing in or out.
    d.ok(PHONE, "app_lock_set_secret", json!({ "next": PIN }))
        .await;
    d.ok(PHONE, "app_lock_lock", json!({})).await;
    for (method, uri) in [
        ("POST", uri(&id)),
        ("GET", at(&id, &sent)),
        ("DELETE", at(&id, &unsent)),
    ] {
        assert_eq!(d.http(PHONE, method, &uri, "x").await.0, 423, "{method}");
    }
    d.ok(PHONE, "app_lock_unlock", json!({ "secret": PIN }))
        .await;

    // Off: what is there can be read and deleted, nothing added.
    let off = json!({ "scope": "personal", "field": "workspace.conversations", "value": false });
    d.ok(PHONE, "settings_write_field", off).await;
    let (status, _, body) = d.http(PHONE, "POST", &uri(&id), "x").await;
    assert_eq!((status, code_of(&body).as_str()), (403, "disabled"));
    assert_eq!(d.http(PHONE, "GET", &at(&id, &sent), "").await.0, 200);

    // Deleting ends the socket of whoever was watching.
    let mut watching = d.attach(LAPTOP, &id, None).await;
    watching.until_type("hello").await;
    d.ok(PHONE, "session_delete", json!({ "sessionId": id }))
        .await;
    while watching.next().await.is_some() {}
    let mut again = d.attach(LAPTOP, &id, None).await;
    while again.next().await.is_some() {}
    assert_eq!(again.got.last().unwrap()["code"], super::CLOSE_NOT_FOUND);
    assert_eq!(d.http(PHONE, "GET", &at(&id, &sent), "").await.0, 404);
    assert!(!std::path::Path::new(sent["path"].as_str().unwrap()).exists());
}

/// A file made outside the shared project is not the member's to see.
#[test]
fn a_share_is_not_shown_files_elsewhere() {
    let ctx = crate::access::AccessCtx {
        share: Some(crate::access::ShareCtx {
            project_key: "o/unresolved".into(),
            project_id: "unresolved".into(),
            member_principal_id: None,
            member_device_id: None,
            role: Some(crate::access::Role::Operator),
            artifact_path: None,
            owner_approval: false,
        }),
        ..DaemonAccess::principal_child(Default::default())
            .child_ctx(&Default::default(), Default::default())
    };
    let logged = session_host::log::Logged {
        seq: 3,
        time: 0,
        event: json!({ "type": "file", "path": "/etc/hosts", "name": "hosts" }),
    };
    let seen = session_host::socket::event_message(Some(&ctx), logged);
    assert_eq!(seen["event"], json!({ "type": "hidden" }));
}
