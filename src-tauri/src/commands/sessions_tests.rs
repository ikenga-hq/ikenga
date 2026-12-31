//! The desktop's conversations over a real host and a channel that keeps
//! what it is sent. The engine is the session host's stub.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::json;
use tauri::ipc::InvokeResponseBody;

use super::*;
use crate::access::{AccessError, Code};
use crate::server::shared::app_lock::LockReason;
use crate::server::shared::chi::OutputFiles;
use crate::server::shared::chi_exec::tests::{wait_for, StubResolver};
use crate::server::shared::chi_exec::{ChiEnv, CwdExpansion};
use crate::server::shared::notifications::routing::HostRouting;
use crate::server::shared::session_host::tests::stub_claude;
use crate::settings::SettingsScope;

/// Whether approvals are answered here: `None` when nobody can say.
struct Side(Option<bool>);

impl HostSide for Side {
    fn host_routing(&self) -> BoxFuture<'_, Result<HostRouting, AccessError>> {
        let r = match self.0 {
            Some(routing_ok) => Ok(HostRouting {
                routing_ok,
                ..Default::default()
            }),
            None => Err(AccessError::new(Code::RoutingRefused, "couldn't read it")),
        };
        Box::pin(std::future::ready(r))
    }

    fn audit_local(&self, _: &'static str, _: String, _: Value) -> BoxFuture<'_, ()> {
        Box::pin(std::future::ready(()))
    }
}

struct Desk {
    _tmp: tempfile::TempDir,
    work: PathBuf,
    host: SessionHost,
    settings: Arc<SettingsManager>,
    lock: AppLockState,
    sockets: Sockets,
}

/// One page following one conversation.
struct Page {
    socket: String,
    got: Arc<Mutex<Vec<Value>>>,
}

impl Page {
    /// Every message so far; a close as `{closed: code}`.
    fn got(&self) -> Vec<Value> {
        lock(&self.got).clone()
    }

    async fn until(&self, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        let found = || self.got().into_iter().find(|v| pred(v));
        for _ in 0..500 {
            if let Some(v) = found() {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never got {what}: {:#?}", self.got());
    }

    async fn until_type(&self, ty: &str) -> Value {
        self.until(ty, |v| v["type"] == ty).await
    }

    fn seqs(&self) -> Vec<u64> {
        self.got()
            .iter()
            .filter_map(|v| v["seq"].as_u64())
            .collect()
    }
}

impl Desk {
    async fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (work, home) = (root.join("work"), root.join("home"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let db = Arc::new(PaDb::new(root.join("ikenga.db")));
        let settings = SettingsManager::with_notifier(None, db.clone(), root.clone(), home);
        settings.initialize().await.unwrap();
        let env = ChiEnv {
            db,
            cache_dir: root.join("chi-cache"),
            runtime: Arc::new(ChiRuntime::new()),
            default_cwd: Some(work.clone()),
            files: OutputFiles::AsStored,
            resolver: Arc::new(StubResolver(stub_claude())),
            cwd_expansion: CwdExpansion::Full,
        };
        Self {
            _tmp: tmp,
            work,
            host: SessionHost::with_mirror(env, Default::default(), None),
            settings: Arc::new(settings),
            lock: AppLockState::new(),
            sockets: Sockets::default(),
        }
    }

    async fn switched_on() -> Self {
        let d = Self::new().await;
        d.switch(true).await;
        d
    }

    async fn switch(&self, on: bool) {
        self.settings
            .write_field(
                SettingsScope::Personal,
                None,
                session_host::SETTING,
                json!(on),
                false,
            )
            .await
            .unwrap();
    }

    async fn create(&self, mode: Option<&str>, side: Side) -> Result<SessionRow, HostError> {
        let new = NewSession {
            engine_id: "claude-code".into(),
            cwd: None,
            project_id: None,
            title: None,
            model: None,
            effort: None,
            mode: mode.map(str::to_string),
            account: None,
        };
        create(&self.host, &self.settings, &side, new, false).await
    }

    async fn follow(&self, webview: &str, id: &str, side: Side) -> Page {
        let got: Arc<Mutex<Vec<Value>>> = Default::default();
        let sink = got.clone();
        let channel = Channel::new(move |body| {
            let InvokeResponseBody::Json(raw) = body else {
                panic!("not JSON");
            };
            let frame: Value = serde_json::from_str(&raw).unwrap();
            lock(&sink).push(match frame["kind"].as_str() {
                Some("message") => serde_json::from_str(frame["data"].as_str().unwrap()).unwrap(),
                _ => json!({ "closed": frame["code"], "reason": frame["reason"] }),
            });
            Ok(())
        });
        let around = Around {
            lock: self.lock.clone(),
            settings: self.settings.clone(),
            side: Arc::new(side),
        };
        let opened = self.host.get(id).await;
        let socket = self
            .sockets
            .open(webview, id.to_string(), opened, channel, around);
        Page { socket, got }
    }

    fn say(&self, page: &Page, message: Value) -> bool {
        self.sockets.send(&page.socket, message.to_string())
    }

    fn prompt(&self, page: &Page, id: &str, text: &str) {
        let content = json!([{ "type": "text", "text": text }]);
        let m = json!({ "type": "prompt", "client_id": id, "content": content });
        assert!(self.say(page, m));
    }
}

fn here() -> Side {
    Side(Some(true))
}

fn ended(v: &Value) -> bool {
    v["event"]["type"] == "turn_ended"
}

/// The same conversation as over the WebSocket: a turn, a page that goes
/// away and comes back, every event once and in order.
#[tokio::test]
async fn a_page_follows_leaves_and_picks_up_where_it_was() {
    let d = Desk::switched_on().await;
    let id = d.create(None, here()).await.unwrap().id;
    let page = d.follow("main", &id, here()).await;
    d.say(&page, json!({ "type": "attach" }));
    let hello = page.until_type("hello").await;
    assert_eq!(
        hello["can"],
        json!({ "send": true, "set_mode": true, "skip_everything": true, "reason": null })
    );
    d.prompt(&page, "a", "hold on");
    let ack = page.until_type("ack").await;
    assert_eq!(
        (&ack["re"], &ack["client_id"]),
        (&json!("prompt"), &json!("a"))
    );
    page.until("the reply starting", |v| {
        v["event"]["content"]["text"] == "Hello "
    })
    .await;
    d.sockets.close(&page.socket);
    assert!(!d.say(&page, json!({ "type": "cancel" })), "it is closed");
    let first = page.seqs();
    std::fs::write(d.work.join("gate"), "").unwrap();

    let epoch = hello["epoch"].clone();
    let back = d.follow("main", &id, here()).await;
    let last = *first.last().unwrap();
    d.say(
        &back,
        json!({ "type": "attach", "epoch": epoch, "after_seq": last }),
    );
    let end = back.until("the end", ended).await;
    assert_eq!(end["event"]["reason"], "end_turn");
    let all: Vec<u64> = first.into_iter().chain(back.seqs()).collect();
    assert_eq!(all, (1..=all.len() as u64).collect::<Vec<_>>());
    // `operator`: the person at this computer.
    let session = d.host.get(&id).await.unwrap();
    let stored = session.events_before(None, None, 200).unwrap();
    let asked = stored["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["event"]["type"] == "user_message")
        .unwrap();
    assert_eq!(asked["event"]["from"]["via"], "operator");
}

#[tokio::test]
async fn a_conversation_that_is_not_there_is_refused_for_good() {
    let d = Desk::switched_on().await;
    let page = d.follow("main", "no-such-session", here()).await;
    page.until("the close", |v| v["closed"] == socket::CLOSE_NOT_FOUND)
        .await;
    assert_eq!(page.got()[0]["code"], "not_found");
}

#[tokio::test]
async fn it_is_off_until_switched_on() {
    let d = Desk::new().await;
    assert_eq!(d.create(None, here()).await.unwrap_err().code, "disabled");
    d.switch(true).await;
    let id = d.create(None, here()).await.unwrap().id;
    d.switch(false).await;
    let page = d.follow("main", &id, here()).await;
    d.say(&page, json!({ "type": "attach" }));
    page.until_type("hello").await;
    d.prompt(&page, "a", "hi");
    assert_eq!(page.until_type("error").await["code"], "disabled");
}

/// Approvals sent to another device can't be answered in advance from here.
#[tokio::test]
async fn a_looser_mode_follows_where_approvals_are_answered() {
    let d = Desk::switched_on().await;
    let looser = ["auto", "autoReview", "bypassPermissions"];
    for side in [Some(false), None] {
        let id = d.create(Some("plan"), Side(side)).await.unwrap().id;
        let page = d.follow("main", &id, Side(side)).await;
        for mode in looser {
            let refused = d.create(Some(mode), Side(side)).await.unwrap_err();
            assert_eq!(refused.code, "forbidden");
            d.say(&page, json!({ "type": "set_mode", "mode": mode }));
            assert_eq!(page.until_type("error").await["code"], "forbidden");
        }
        let session = d.host.get(&id).await.unwrap();
        assert_eq!(session.status.borrow().session.mode, "plan");
    }
    for mode in looser {
        assert_eq!(d.create(Some(mode), here()).await.unwrap().mode, mode);
    }
}

#[tokio::test]
async fn nothing_is_said_or_done_while_the_app_is_locked() {
    let d = Desk::switched_on().await;
    let id = d.create(None, here()).await.unwrap().id;
    d.lock.configure(d._tmp.path().join("app-lock.json"));
    d.lock.set_secret(None, "1234".into()).await.unwrap();
    d.lock.lock(LockReason::Manual).unwrap();
    let page = d.follow("main", &id, here()).await;
    d.say(&page, json!({ "type": "attach" }));
    d.prompt(&page, "a", "never");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(page.got(), Vec::<Value>::new());
    assert!(d.lock.unlock("1234".into()).await.unwrap().0.ok);
    assert_eq!(page.until_type("hello").await["last_seq"], 0);
}

/// A reloaded page can't close what it followed. Another window's stay.
#[tokio::test]
async fn a_page_that_goes_away_stops_watching() {
    let d = Desk::switched_on().await;
    let id = d.create(None, here()).await.unwrap().id;
    let gone = d.follow("main", &id, here()).await;
    let stays = d.follow("popout", &id, here()).await;
    d.sockets.close_webview("main");
    assert!(!d.say(&gone, json!({ "type": "attach" })));
    assert!(d.say(&stays, json!({ "type": "attach" })));
    stays.until_type("hello").await;
    d.sockets.close_webview("popout");
    let session = d.host.get(&id).await.unwrap();
    assert!(wait_for(|| async { session.watchers() == 0 }).await);
}

fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

impl Desk {
    async fn attach(&self, id: &str, name: &str, data: String) -> Result<Value, HostError> {
        attach(&self.host, &self.settings, &self.lock, id, name, None, data).await
    }
}

#[tokio::test]
async fn a_file_is_attached_sent_read_and_deleted_with_the_conversation() {
    let d = Desk::switched_on().await;
    let id = d.create(None, here()).await.unwrap().id;
    let page = d.follow("main", &id, here()).await;
    d.say(&page, json!({ "type": "attach" }));
    page.until_type("hello").await;
    let file = d.attach(&id, "notes.txt", base64(b"hi")).await.unwrap();
    assert_eq!(
        (&file["name"], &file["size"]),
        (&json!("notes.txt"), &json!(2))
    );
    let attachment = file["attachmentId"].as_str().unwrap();
    let read = read_attachment(&d.host, &id, attachment).await.unwrap();
    assert_eq!(read, b"hi");

    let content = json!([{ "type": "attachment", "id": attachment }]);
    let m = json!({ "type": "prompt", "client_id": "a", "content": content });
    d.say(&page, m);
    page.until("the end", ended).await;
    let said = page
        .until("the message", |v| v["event"]["type"] == "user_message")
        .await;
    assert_eq!(said["event"]["content"][0]["name"], "notes.txt");

    d.host.delete(&id).await.unwrap();
    // Its page is told to look again, and then that it is gone.
    page.until("the close", |v| v["closed"] == CLOSE_ABNORMAL)
        .await;
    assert!(!std::path::Path::new(file["path"].as_str().unwrap()).exists());
    let again = d.follow("main", &id, here()).await;
    again
        .until("the close", |v| v["closed"] == socket::CLOSE_NOT_FOUND)
        .await;
}

#[tokio::test]
async fn a_file_that_cannot_be_kept_is_refused_with_a_reason() {
    let d = Desk::switched_on().await;
    let id = d.create(None, here()).await.unwrap().id;
    let code = |r: Result<Value, HostError>| r.unwrap_err().code;
    assert_eq!(
        code(d.attach(&id, "x", "not base64!".into()).await),
        "invalid_request"
    );
    let big = "A".repeat((files::MAX_BYTES as usize / 3 + 2) * 4);
    assert_eq!(code(d.attach(&id, "x", big).await), "too_large");
    let missing = read_attachment(&d.host, &id, "no-such-file").await;
    assert_eq!(missing.unwrap_err().code, "not_found");
    d.lock.configure(d._tmp.path().join("app-lock.json"));
    d.lock.set_secret(None, "1234".into()).await.unwrap();
    d.lock.lock(LockReason::Manual).unwrap();
    assert_eq!(code(d.attach(&id, "x", base64(b"hi")).await), "locked");
    d.switch(false).await;
    assert_eq!(code(d.attach(&id, "x", base64(b"hi")).await), "disabled");
}
