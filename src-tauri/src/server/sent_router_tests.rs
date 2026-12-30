//! A message sent by a command on one person's Ikenga: the real router, a real
//! terminal and a paired device. The device's messages are in the audit log;
//! refused ones and the operator's (the desktop, or its token in a browser)
//! are not.

use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::access::caps::Tier;
use crate::access::devices::tests::pair;
use crate::access::{AccessStore, DaemonAccess};

const TOKEN: &str = "sent-router-test-token";

fn router(root: &std::path::Path, store: AccessStore) -> Router {
    crate::server::build_router(
        crate::server::ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            static_dir: root.join("no-spa-here"),
            pkgs_dir: None,
            data_dir: Some(root.to_path_buf()),
            auth_token: Some(TOKEN.into()),
            allowed_origins: vec![],
            idle_timeout_secs: None,
            executor_tier: crate::executor::ExecutorTier::T0,
        },
        Arc::new(crate::pty::PtyManager::new()),
        Arc::new(crate::engines::EngineRegistry::new()),
        None,
        None,
        Some(root.to_path_buf()),
        crate::server::rpc_shell::PathGuard::allowlist(),
        None,
        DaemonAccess::with_store(store),
        None,
        crate::server::UpdateSource::Default,
    )
}

async fn rpc(router: &Router, bearer: &str, cmd: &str, args: Value) -> Value {
    let req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {bearer}"))
        .header("content-type", "application/json")
        .body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
        .unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn a_paired_devices_messages_are_in_the_log_and_the_desktops_are_not() {
    let tmp = tempfile::tempdir().unwrap();
    let store = AccessStore::memory_t0().await;
    let (device, phone) = pair(&store, Tier::Dispatch).await;
    let (_, watcher) = pair(&store, Tier::View).await;
    let r = router(tmp.path(), store.clone());

    // Something that waits for what is typed.
    let waits = if cfg!(windows) { "cmd" } else { "/bin/cat" };
    let open = json!({ "cmd": [waits], "cwd": "/" });
    let opened = rpc(&r, TOKEN, "pty_spawn", open).await;
    let pty = opened["data"]["pty_id"]
        .as_str()
        .expect("a terminal")
        .to_string();
    let say = |id: &str| json!({ "id": id, "message": { "text": "hello", "person": true } });

    // The operator: sent, not recorded.
    assert_eq!(rpc(&r, TOKEN, "terminal_say", say(&pty)).await["ok"], true);
    // A device that may only watch, and a terminal that isn't there.
    assert_eq!(
        rpc(&r, &watcher, "terminal_say", say(&pty)).await["ok"],
        false
    );
    assert_eq!(
        rpc(&r, &phone, "terminal_say", say("gone")).await["ok"],
        false
    );
    // The phone, twice.
    assert_eq!(rpc(&r, &phone, "terminal_say", say(&pty)).await["ok"], true);
    assert_eq!(rpc(&r, &phone, "terminal_say", say(&pty)).await["ok"], true);

    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let rows: Vec<(Option<String>, String, String)> = sqlx::query_as(
        "SELECT device_id, via, target FROM audit_events WHERE kind = 'dispatch.sent'",
    )
    .fetch_all(store.pool())
    .await
    .unwrap();
    assert_eq!(
        rows,
        [(
            Some(device.device_id),
            "device".into(),
            format!("pty · {pty}")
        )]
    );
    rpc(&r, TOKEN, "pty_kill", json!({ "id": pty })).await;
}
