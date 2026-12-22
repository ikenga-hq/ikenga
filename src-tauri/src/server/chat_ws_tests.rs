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
use crate::server::shared::session_host::tests::{said, stub_claude};
use crate::server::ServerConfig;

const TOKEN: &str = "chat-ws-test-token";
const PROJECT: &str = "chat-shared-proj";
const PIN: &str = "1234";
const FULL: &str = "files,sessions,dispatch,approve,settings";
const VIEW: &str = "files,sessions";

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Daemon {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    other: PathBuf,
    router: Router,
    addr: SocketAddr,
}

#[derive(Clone, Copy)]
struct Who {
    caps: &'static str,
    share: Option<&'static str>,
}

const PHONE: Who = Who {
    caps: FULL,
    share: None,
};
const LAPTOP: Who = PHONE;
const VIEWER: Who = Who {
    caps: VIEW,
    share: None,
};
/// A share whose member's own caps are everything: the share is what stops it.
const REVIEWER: Who = Who {
    caps: FULL,
    share: Some("reviewer"),
};

impl Who {
    fn headers(self) -> Vec<(&'static str, String)> {
        let id = || PrincipalId::new_v7().to_string();
        let mut h = vec![
            ("authorization", format!("Bearer {TOKEN}")),
            ("x-ikenga-principal", id()),
            ("x-ikenga-caps", self.caps.to_string()),
        ];
        if let Some(role) = self.share {
            h.extend([
                ("x-ikenga-share-project", PROJECT.to_string()),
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
    let db = Arc::new(crate::db::PaDb::new(data.join("ikenga.db")));
    let pool = db.ensure_pool().await.unwrap();
    sqlx::query(
        "INSERT INTO projects (id, display_name, root_path, position, is_default, created_at) \
         VALUES (?, 'Shared', ?, 1, 0, 0)",
    )
    .bind(PROJECT)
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
        for (k, v) in who.headers() {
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
        for (k, v) in who.headers() {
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
    phone.until_event("turn_ended").await;
    phone.until("idle", state_is("idle")).await;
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
    assert_eq!(row["can_allow_always"], false);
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
    };
    let args = |mode: &str| json!({ "cwd": d.project.to_string_lossy(), "mode": mode });
    let res = d.rpc(sender, "session_create", args("auto")).await;
    assert_eq!(res["ok"], false, "{res}");
    d.ok(PHONE, "session_create", args("auto")).await;
    let row = d.ok(sender, "session_create", args("default")).await;
    let mut dev = d.attach(sender, row["id"].as_str().unwrap(), None).await;
    assert_eq!(
        dev.until_type("hello").await["can"],
        json!({"send": true, "set_mode": false, "reason": null})
    );
    dev.send(json!({"type": "set_mode", "mode": "auto"})).await;
    assert_eq!(dev.until_type("error").await["code"], "forbidden");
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
        json!({"send": false, "set_mode": false, "reason": "view_only"})
    );
    for m in [
        json!({"type":"prompt","client_id":"x","content":[{"type":"text","text":"hi"}]}),
        json!({"type":"cancel"}),
        json!({"type":"unqueue","client_id":"x"}),
        json!({"type":"release_queue"}),
        json!({"type":"answer_question","request_id":"r","answers":{"q":"a"}}),
        json!({"type":"set_model","model":"m"}),
        json!({"type":"set_mode","mode":"auto"}),
        json!({"type":"from_the_future"}),
        json!({}),
    ] {
        tv.send(m.clone()).await;
        let e = tv.until_type("error").await;
        assert_eq!(e["code"], "forbidden", "{m} -> {e}");
        assert_eq!(e.get("re"), m.get("type"), "{m} -> {e}");
    }
    for cmd in ["session_create", "session_rename", "session_archive"] {
        let args = json!({ "sessionId": id, "title": "t" });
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
        (
            json!({"type":"set_mode","mode":"bypassPermissions"}),
            "invalid_mode",
        ),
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
