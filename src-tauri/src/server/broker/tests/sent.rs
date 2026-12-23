//! A message sent by a command on a server with accounts: the broker writes
//! the audit row once the account's own child has accepted it, and the child
//! writes none (it has no store). The children are real daemon routers with
//! real terminals, as in `events`.

use std::collections::HashMap;

use super::events::DaemonLauncher;
use super::*;
use crate::access::t1::{install, T1Access};
use crate::access::{AccessOptions, AccessStore};

struct Sent {
    _tmp: tempfile::TempDir,
    pool: SqlitePool,
    app: Router,
}

async fn harness(launcher: impl FnOnce(&std::path::Path) -> Arc<dyn ChildLauncher>) -> Sent {
    let (tmp, root) = test_support::temp_root();
    let pool = open_accounts(&root, Opener::Broker).await.unwrap();
    let store = AccessStore::attach_t1(pool.clone()).await.unwrap();
    let access = T1Access::new(store, pool.clone(), AccessOptions::default());
    let verifier = tokio::task::spawn_blocking(LoginVerifier::new)
        .await
        .unwrap();
    let mut state =
        BrokerState::new(pool.clone(), Arc::new(verifier), launcher(tmp.path())).unwrap();
    state.hooks = BrokerHooks::access(&install(&access, state.ws.clone()));
    let sessions = backend::open_session_store(&root).await.unwrap();
    let app = router(
        Arc::new(state),
        sessions,
        &tmp.path().join("no-spa"),
        vec![],
        false,
        BrokerExtensions::default(),
    );
    Sent {
        _tmp: tmp,
        pool,
        app,
    }
}

/// `(principal, via, target, cmd)` of every `dispatch.sent`, oldest first.
async fn rows(pool: &SqlitePool) -> Vec<(String, String, String, String)> {
    tokio::time::sleep(Duration::from_millis(200)).await;
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT principal_id, via, target, detail FROM audit_events \
         WHERE kind = 'dispatch.sent' ORDER BY seq",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(p, v, t, detail)| {
            assert!(!detail.contains("launch codes"), "the words: {detail}");
            let detail: Value = serde_json::from_str(&detail).unwrap();
            (p, v, t, detail["cmd"].as_str().unwrap_or("-").to_string())
        })
        .collect()
}

#[tokio::test]
async fn the_broker_records_what_the_child_accepted_once() {
    let h = harness(|tmp| {
        Arc::new(DaemonLauncher {
            root: tmp.join("children"),
            homes: Mutex::new(HashMap::new()),
        })
    })
    .await;
    let ada = insert_account(&h.pool, "ada", 20_001, false)
        .await
        .to_string();
    let cookie = login_cookie(&h.app, "ada").await;
    let call = |cmd: &'static str, args: Value| {
        let (app, cookie) = (h.app.clone(), cookie.clone());
        async move {
            rpc(&app, Some(&cookie), json!({ "cmd": cmd, "args": args }))
                .await
                .1
        }
    };

    // `cat` stands in for a program someone starts and then talks to.
    let opened = call("pty_spawn", json!({ "cmd": ["/bin/cat"], "cwd": "/" })).await;
    assert_eq!(opened["ok"], true, "{opened}");
    let pty = opened["data"]["pty_id"].as_str().unwrap().to_string();
    let message = json!({ "text": "the launch codes", "person": true });
    let said = call("terminal_say", json!({ "id": pty, "message": message })).await;
    assert_eq!(said["ok"], true, "{said}");
    // The same terminal again within ten minutes, by another command.
    call(
        "pty_write",
        json!({ "id": pty, "data": "the launch codes\r" }),
    )
    .await;
    // Refused by the child, and nothing that sends.
    let lost = call("terminal_say", json!({ "id": "gone", "message": message })).await;
    assert_eq!(lost["ok"], false, "{lost}");
    call("pty_resize", json!({ "id": pty, "rows": 30, "cols": 90 })).await;

    let row = |cmd: &str| {
        (
            ada.clone(),
            "session".into(),
            format!("pty · {pty}"),
            cmd.into(),
        )
    };
    assert_eq!(rows(&h.pool).await, [row("pty_spawn"), row("terminal_say")]);
    call("pty_kill", json!({ "id": pty })).await;
}

/// A phone that locks its screen while the message is on its way: it still
/// arrives, and the log has it.
#[tokio::test]
async fn a_client_that_goes_away_leaves_no_gap() {
    let launcher = Arc::new(FakeLauncher::default());
    launcher.delay_ms.store(400, Ordering::SeqCst);
    let child = launcher.clone();
    let h = harness(move |_| child).await;
    let ada = insert_account(&h.pool, "ada", 20_001, false).await;
    let cookie = login_cookie(&h.app, "ada").await;
    let body = json!({ "cmd": "terminal_say", "args": { "id": "away-1", "message": {} } });
    let gone =
        tokio::time::timeout(Duration::from_millis(100), rpc(&h.app, Some(&cookie), body)).await;
    assert!(gone.is_err(), "the client left before the answer");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(launcher.seen_for(ada).requests.lock().unwrap().len(), 1);
    let got = rows(&h.pool).await;
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].2, "pty · away-1");
}

/// The answer reaches the client as the child gave it.
#[tokio::test]
async fn a_recorded_command_is_answered_unchanged() {
    let h = harness(|_| Arc::new(FakeLauncher::default())).await;
    insert_account(&h.pool, "ada", 20_001, false).await;
    let cookie = login_cookie(&h.app, "ada").await;
    let sent = json!({ "cmd": "chi_resume", "args": { "runId": "r-9", "prompt": "go" } });
    let (status, body) = rpc(&h.app, Some(&cookie), sent.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let echoed: Value = serde_json::from_str(body["data"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(echoed, sent);
    assert_eq!(rows(&h.pool).await[0].2, "run · r-9");
}
