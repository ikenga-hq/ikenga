//! End-to-end router test of the T1 child's share pre-hook (G-ACCESS
//! §4.5.4, WP-76 deferred → WP-78a): a principal child's router with a
//! fixture fs allowlist, driven over HTTP the way the broker relays a
//! member's request — the per-child token, `X-Ikenga-Caps` and the
//! `X-Ikenga-Share-*` set. Covers one allowed arm served on the narrowed
//! `PathGuard`, one refusal for a path outside the share that the router's
//! own guard admits, and the Reviewer cost strip.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use super::rpc_shell::PathGuard;
use super::ServerConfig;
use crate::access::DaemonAccess;
use crate::engines::EngineRegistry;
use crate::executor::{ExecutorTier, PrincipalId};
use crate::pty::PtyManager;

const TOKEN: &str = "per-child-token-for-tests";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";
const PROJECT: &str = "shared-proj";

struct Child {
    _tmp: tempfile::TempDir,
    router: Router,
    project: PathBuf,
    outside: PathBuf,
    pkgs: PathBuf,
    home: PathBuf,
    data: PathBuf,
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// A transcript under `cwd` whose `result` envelope carries usage and cost.
fn transcript(cwd: &str) -> String {
    [
        json!({
            "type": "user", "sessionId": SESSION, "cwd": cwd,
            "timestamp": "2026-10-01T10:00:00Z", "uuid": "u1",
            "message": { "role": "user", "content": [{ "type": "text", "text": "hi" }] },
        }),
        json!({
            "type": "result", "sessionId": SESSION, "cwd": cwd,
            "usage": { "input_tokens": 10, "output_tokens": 5 },
            "total_cost_usd": 0.42, "stop_reason": "end_turn", "duration_ms": 900,
        }),
    ]
    .iter()
    .map(|v| format!("{v}\n"))
    .collect()
}

async fn child() -> Child {
    child_with_pkg(None).await
}

/// `pkg_id`: the daemon is given a `--pkgs-dir` (`Child::pkgs`) already holding
/// that pkg (the index is built once, at router construction).
async fn child_with_pkg(pkg_id: Option<&str>) -> Child {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let data = root.join("data");
    let home = root.join("home");
    let work = root.join("work");
    let project = work.join("proj");
    let outside = work.join("not-shared.txt");
    let pkgs = root.join("pkgs");
    if let Some(id) = pkg_id {
        write(
            &pkgs.join(id).join("manifest.json"),
            &json!({
                "id": id, "name": format!("N {id}"), "version": "0.1.0", "ikenga_api": "1",
                "settings": { "schema": [
                    { "key": "columns", "type": "number", "label": "Columns", "default": 3 },
                    { "key": "api_key", "type": "secret", "label": "Key" },
                ] },
            })
            .to_string(),
        );
    }
    std::fs::create_dir_all(&data).unwrap();
    write(&project.join("docs/brief.md"), "the brief");
    write(&outside, "the Owner's other file");
    write(
        &home.join(format!(".claude/projects/-proj/{SESSION}.jsonl")),
        &transcript(&project.to_string_lossy()),
    );

    let roots_file = root.join("fs_roots.json");
    std::fs::write(
        &roots_file,
        json!({ "roots": [work.to_string_lossy()] }).to_string(),
    )
    .unwrap();
    let roots = crate::fs_roots::FsRoots::load(roots_file).unwrap();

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

    let config = ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        static_dir: PathBuf::from("no-spa-here"),
        pkgs_dir: pkg_id.map(|_| pkgs.clone()),
        data_dir: Some(data.clone()),
        auth_token: Some(TOKEN.into()),
        allowed_origins: vec![],
        idle_timeout_secs: None,
        executor_tier: ExecutorTier::T0,
    };
    let router = super::build_router(
        config,
        Arc::new(PtyManager::new()),
        Arc::new(EngineRegistry::new()),
        Some(db),
        None,
        Some(home.clone()),
        PathGuard::roots(Arc::new(roots)),
        None,
        DaemonAccess::principal_child(Default::default()),
        None,
        super::UpdateSource::Default,
    );
    Child {
        _tmp: tmp,
        router,
        project,
        outside,
        pkgs,
        home,
        data,
    }
}

/// A member's request as the broker relays it into the Owner's child; with
/// `role: None`, the Owner's own (own-workspace) request.
async fn call(c: &Child, role: Option<&str>, cmd: &str, args: Value) -> Value {
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string());
    match role {
        Some(role) => {
            req = req
                .header("x-ikenga-caps", "files,sessions")
                .header("x-ikenga-share-project", PROJECT)
                .header(
                    "x-ikenga-share-principal",
                    PrincipalId::new_v7().to_string(),
                )
                .header("x-ikenga-share-device", "-")
                .header("x-ikenga-share-role", role)
        }
        None => req = req.header("x-ikenga-caps", "files,sessions"),
    }
    let res = c
        .router
        .clone()
        .oneshot(
            req.body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn has_cost_key(v: &Value) -> bool {
    match v {
        Value::Object(map) => map
            .iter()
            .any(|(k, child)| crate::access::share::is_cost_key(k) || has_cost_key(child)),
        Value::Array(items) => items.iter().any(has_cost_key),
        _ => false,
    }
}

/// `fs_read` answers the desktop's `{ bytes, mime }` shape, not a bare string.
fn read_text(resp: &Value) -> String {
    let bytes: Vec<u8> = resp["data"]["bytes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|b| b.as_u64().map(|b| b as u8))
                .collect()
        })
        .unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

#[tokio::test]
async fn the_share_prehook_end_to_end() {
    let c = child().await;
    let inside = c.project.join("docs/brief.md");
    let s = |p: &Path| p.to_string_lossy().into_owned();

    // The Owner's own request: the router's guard admits both files.
    let own = call(&c, None, "fs_read", json!({ "path": s(&c.outside) })).await;
    assert_eq!(read_text(&own), "the Owner's other file", "{own}");

    // 1. An allowed arm, served on the narrowed guard.
    let read = call(
        &c,
        Some("operator"),
        "fs_read",
        json!({ "path": s(&inside) }),
    )
    .await;
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read_text(&read), "the brief");

    // 2. A path the router's guard admits but the share doesn't: refused.
    let refused = call(
        &c,
        Some("operator"),
        "fs_read",
        json!({ "path": s(&c.outside) }),
    )
    .await;
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused.get("data").map_or(true, Value::is_null),
        "{refused}"
    );
    let climb = format!("{}/../not-shared.txt", s(&c.project));
    let refused = call(&c, Some("operator"), "fs_read", json!({ "path": climb })).await;
    assert_eq!(refused["ok"], false, "`..` never climbs out: {refused}");

    // 3. The Reviewer cost strip: the same transcript, with and without.
    let args = json!({ "sessionId": SESSION });
    let owner = call(&c, None, "claude_read_jsonl", args.clone()).await;
    assert_eq!(owner["ok"], true, "{owner}");
    assert!(has_cost_key(&owner["data"]), "the Owner sees cost: {owner}");
    let operator = call(&c, Some("operator"), "claude_read_jsonl", args.clone()).await;
    assert_eq!(operator["ok"], true, "{operator}");
    assert!(has_cost_key(&operator["data"]), "an Operator keeps cost");
    let reviewer = call(&c, Some("reviewer"), "claude_read_jsonl", args).await;
    assert_eq!(reviewer["ok"], true, "{reviewer}");
    assert!(!has_cost_key(&reviewer["data"]), "{reviewer}");
    assert_eq!(
        reviewer["data"].as_array().map(Vec::len),
        operator["data"].as_array().map(Vec::len),
        "only cost fields go, never the events"
    );
}

/// What a session did isn't for those a project is shared with, whatever they may do in it.
#[tokio::test]
async fn nobody_in_a_share_sees_what_a_session_did() {
    let c = child().await;
    let calls = [
        ("session_replay_page", json!({ "sessionId": SESSION, "from": 0 })),
        (
            "session_replay_after",
            json!({ "sessionId": SESSION, "off": 0, "part": 0, "result": 0 }),
        ),
        (
            "session_replay_step",
            json!({ "sessionId": SESSION, "off": 0, "part": 0 }),
        ),
        ("session_replay_cost", json!({ "sessionId": SESSION })),
        ("past_sessions_page", json!({})),
        ("past_sessions_wsl", json!({})),
        ("past_session_touched", json!({ "sessionId": SESSION })),
        ("term_hooks_places", json!({})),
        (
            "session_replay_search",
            json!({ "sessionId": SESSION, "text": "a", "from": 0 }),
        ),
    ];
    for (name, args) in calls {
        for role in ["operator", "reviewer"] {
            let r = call(&c, Some(role), name, args.clone()).await;
            assert_eq!(r["ok"], false, "{role} {name}: {r}");
            assert!(r.get("data").map_or(true, Value::is_null), "{r}");
        }
        let owner = call(&c, None, name, args).await;
        assert_eq!(owner["ok"], true, "{name}: {owner}");
    }
}

/// Nor which one runs in a terminal (`hooks://place`): a member's page gets no live events at all.
#[tokio::test]
async fn a_members_page_isnt_told_which_session_runs() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let c = child().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = c.router.clone();
    tokio::spawn(async move { axum::serve(listener, router).await });
    let open = |role: Option<&str>| {
        let mut req = format!("ws://{addr}/ws/events").into_client_request().unwrap();
        let mut set = |k: &'static str, v: String| req.headers_mut().insert(k, v.parse().unwrap());
        set("authorization", format!("Bearer {TOKEN}"));
        set("x-ikenga-principal", PrincipalId::new_v7().to_string());
        set("x-ikenga-caps", "files,sessions".into());
        if let Some(role) = role {
            set("x-ikenga-share-project", PROJECT.into());
            set("x-ikenga-share-principal", PrincipalId::new_v7().to_string());
            set("x-ikenga-share-device", "-".into());
            set("x-ikenga-share-role", role.into());
        }
        tokio_tungstenite::connect_async(req)
    };
    for role in ["operator", "reviewer"] {
        assert!(open(Some(role)).await.is_err(), "{role}");
    }
    let (mut owner, _) = open(None).await.unwrap();
    let ready = futures_util::StreamExt::next(&mut owner).await.unwrap().unwrap();
    let ready: Value = serde_json::from_str(ready.to_text().unwrap()).unwrap();
    let all = ready["events"].as_array().unwrap();
    assert!(all.contains(&json!("hooks://place")), "{ready}");
}

/// A member previews a page in the shared project. The mount is confined to
/// the share: the project root (and below) works, anything above it, though
/// the Owner's own allowlist admits it, is refused, and so is a page outside
/// the share.
#[tokio::test]
async fn a_share_member_cannot_widen_a_viewer_root_past_the_shared_project() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let page = c.project.join("docs/brief.md");
    let work = c.project.parent().unwrap().to_path_buf();

    let ok = call(
        &c,
        Some("operator"),
        "viewer_serve",
        json!({ "rootDir": s(&c.project), "filePath": s(&page) }),
    )
    .await;
    assert_eq!(ok["ok"], true, "{ok}");
    let below = call(
        &c,
        Some("operator"),
        "viewer_serve",
        json!({ "rootDir": s(&c.project.join("docs")), "filePath": s(&page) }),
    )
    .await;
    assert_eq!(below["ok"], true, "{below}");

    // Above the project: the Owner may mount `work`, a member may not.
    let owner = call(
        &c,
        None,
        "viewer_serve",
        json!({ "rootDir": s(&work), "filePath": s(&page) }),
    )
    .await;
    assert_eq!(
        owner["ok"], false,
        "{owner}: the project bound applies to the Owner too"
    );
    let widened = call(
        &c,
        Some("operator"),
        "viewer_serve",
        json!({ "rootDir": s(&work), "filePath": s(&page) }),
    )
    .await;
    assert_eq!(widened["ok"], false, "{widened}");

    // A page outside the share, with its own directory as the root.
    let outside = call(
        &c,
        Some("operator"),
        "viewer_serve",
        json!({ "rootDir": s(&work), "filePath": s(&c.outside) }),
    )
    .await;
    assert_eq!(outside["ok"], false, "{outside}");
}

/// On a server: who may write in a shared project can keep a page and put it
/// back, but not delete a copy; who only reads can do neither.
#[tokio::test]
async fn a_member_who_may_write_keeps_a_page_and_never_deletes_a_copy() {
    let c = child().await;
    let root = c.project.to_string_lossy().into_owned();
    write(&c.project.join("docs/page.html"), "old");
    let keep = json!({ "root": root, "path": "docs/page.html" });
    const WRITES: &str = "files,sessions,dispatch";

    let r = call_with_caps(&c, Some("guest"), "files", "page_copy_keep", keep.clone()).await;
    assert_eq!(r["ok"], false, "{r}");
    let r = call_with_caps(&c, Some("operator"), WRITES, "page_copy_keep", keep).await;
    assert_eq!(r["ok"], true, "{r}");
    let id = r["data"].clone();
    write(&c.project.join("docs/page.html"), "new");

    let back = json!({ "root": root, "id": id, "name": "page-v2.html" });
    let r = call_with_caps(&c, Some("guest"), "files", "page_copy_put_back", back.clone()).await;
    assert_eq!(r["ok"], false, "{r}");
    let r = call_with_caps(&c, Some("operator"), WRITES, "page_copy_put_back", back).await;
    assert_eq!(r["data"], "docs/page-v2.html", "{r}");
    let put = std::fs::read_to_string(c.project.join("docs/page-v2.html")).unwrap();
    assert_eq!(put, "old");

    let delete = json!({ "root": root, "ids": [id] });
    let r = call_with_caps(&c, Some("operator"), WRITES, "changes_delete_copies", delete.clone()).await;
    assert_eq!(r["ok"], false, "{r}");
    let r = call_with_caps(&c, None, WRITES, "changes_delete_copies", delete).await;
    assert_eq!((&r["ok"], &r["data"]), (&json!(true), &json!([])), "{r}");
}

/// Unsaved text is shown only for who may save it: not to a role that reads,
/// nor outside the share; and nobody can change or stop another's.
#[tokio::test]
async fn a_share_member_previews_unsaved_text_only_where_they_may_save_it() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let owner = PrincipalId::new_v7().to_string();
    let (ada, bo) = (PrincipalId::new_v7(), PrincipalId::new_v7());
    let ask = |who: Option<PrincipalId>, caps: &'static str, cmd: &'static str, args: Value| {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("authorization", format!("Bearer {TOKEN}"))
            .header("content-type", "application/json")
            .header("x-ikenga-principal", owner.clone())
            .header("x-ikenga-caps", caps);
        if let Some(who) = who {
            req = req
                .header("x-ikenga-share-project", PROJECT)
                .header("x-ikenga-share-principal", who.to_string())
                .header("x-ikenga-share-device", "-")
                .header("x-ikenga-share-role", "operator");
        }
        let req = req
            .body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
            .unwrap();
        let router = c.router.clone();
        async move {
            let res = router.oneshot(req).await.unwrap();
            let body = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice::<Value>(&body).unwrap()
        }
    };
    const MAY_SAVE: &str = "files,sessions,dispatch";
    let page = c.project.join("docs/page.html");
    write(&page, "<p>saved</p>");
    let args = json!({ "rootDir": s(&c.project), "filePath": s(&page), "text": "<p>mine</p>", "token": null });

    let made = ask(Some(ada), MAY_SAVE, "viewer_draft", args.clone()).await;
    assert_eq!(made["ok"], true, "{made}");
    let token = made["data"]["token"].clone();
    let url = made["data"]["url"].as_str().unwrap().to_string();
    assert_eq!(viewer_get(&c, &url, "docs/page.html").await, 200);

    // Who only reads. The same person too, once they may no longer save.
    let mut keep = args.clone();
    keep["token"] = token.clone();
    for (who, args) in [(bo, args.clone()), (ada, keep.clone())] {
        let r = ask(Some(who), "files,sessions", "viewer_draft", args).await;
        assert_eq!(r["ok"], false, "{r}");
        assert!(!r.to_string().contains("mine"), "{r}");
    }
    let outside = c.outside.with_extension("html");
    write(&outside, "x");
    let args = json!({ "rootDir": s(outside.parent().unwrap()), "filePath": s(&outside), "text": "x" });
    let r = ask(Some(ada), MAY_SAVE, "viewer_draft", args).await;
    assert_eq!(r["ok"], false, "{r}");

    // Another member, and the Owner, with the token.
    let stop = json!({ "token": token });
    for who in [Some(bo), None] {
        for (cmd, args) in [("viewer_draft", &keep), ("viewer_stop", &stop)] {
            let r = ask(who, MAY_SAVE, cmd, args.clone()).await;
            assert!(r["error"].as_str().unwrap().contains("has ended"), "{cmd}: {r}");
        }
    }
    assert_eq!(viewer_get(&c, &url, "docs/page.html").await, 200);
    let r = ask(Some(ada), MAY_SAVE, "viewer_draft", keep).await;
    assert_eq!(r["ok"], true, "{r}");
    let r = ask(Some(ada), MAY_SAVE, "viewer_stop", stop).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_ne!(viewer_get(&c, &url, "docs/page.html").await, 200);
}

/// The same relay with an explicit caps header.
async fn call_with_caps(
    c: &Child,
    role: Option<&str>,
    caps: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string())
        .header("x-ikenga-caps", caps);
    if let Some(role) = role {
        req = req
            .header("x-ikenga-share-project", PROJECT)
            .header(
                "x-ikenga-share-principal",
                PrincipalId::new_v7().to_string(),
            )
            .header("x-ikenga-share-device", "-")
            .header("x-ikenga-share-role", role);
    }
    let res = c
        .router
        .clone()
        .oneshot(
            req.body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

/// The broker's own `internal` call into this child (§4.5.3): the per-child
/// token and the internal-call marker, no caps and no share headers.
async fn broker_call(c: &Child, cmd: &str, args: Value) -> Value {
    let req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string())
        .header(crate::access::INTERNAL_CALL_HEADER, "1")
        .body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
        .unwrap();
    let res = c.router.clone().oneshot(req).await.unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

/// WP-P10: the Chi write arms are owner-class. A Chi run executes as the
/// child's principal (the Owner) with the Owner's engine logins, so a share
/// member — even an operator holding `dispatch` — may not start, resume or
/// cancel one in the Owner's child; the refusal comes before the arm, so no
/// row is ever written. The Owner's own request needs `dispatch`.
#[tokio::test]
async fn chi_write_arms_are_owner_only_in_a_principal_child() {
    let c = child().await;
    let run = json!({ "opts": { "engineId": "cursor-agent", "prompt": "hi", "cwd": "/tmp" } });
    let all = "files,sessions,dispatch,approve,install,settings,secrets";

    for (cmd, args) in [
        ("chi_run", run.clone()),
        ("chi_resume", json!({ "runId": "r1", "prompt": "x" })),
        ("chi_cancel", json!({ "runId": "r1" })),
    ] {
        let shared = call_with_caps(&c, Some("operator"), all, cmd, args.clone()).await;
        assert_eq!(shared["ok"], false, "{cmd}: {shared}");
        assert!(
            shared["error"].as_str().unwrap().starts_with("forbidden"),
            "{cmd}: {shared}"
        );
        let no_dispatch = call_with_caps(&c, None, "files,sessions", cmd, args).await;
        assert_eq!(
            no_dispatch["error"], "forbidden: missing=dispatch",
            "{cmd}: {no_dispatch}"
        );
    }
    let listed = call_with_caps(
        &c,
        None,
        all,
        "chi_list",
        json!({ "engineId": "cursor-agent" }),
    )
    .await;
    assert_eq!(
        listed["data"],
        json!([]),
        "no refused call wrote a row: {listed}"
    );

    // The Owner's own request with `dispatch` reaches the arm (cursor-agent
    // then fails to start, leaving a failed row of the Owner's).
    let own = call_with_caps(&c, None, all, "chi_run", run).await;
    assert_eq!(own["ok"], false, "{own}");
    assert!(
        own["error"]
            .as_str()
            .unwrap()
            .contains("cursor-agent runtime not implemented"),
        "{own}"
    );
    let listed = call_with_caps(
        &c,
        None,
        all,
        "chi_list",
        json!({ "engineId": "cursor-agent" }),
    )
    .await;
    assert_eq!(listed["data"][0]["status"], "failed", "{listed}");
}

/// Gap audit 2026-10-06 rank 2: inviting to the built-in Default project
/// failed with a bare "no such project". Default has no folder, and §4.5.4
/// confines a share to the project root, so it can't be shared — but the
/// broker's `share_project_info` now says so instead of claiming it does
/// not exist. An unknown id stays `not_found`; a rooted project resolves.
#[tokio::test]
async fn share_project_info_says_why_a_folderless_project_cannot_be_shared() {
    let c = child().await;
    let shared = broker_call(&c, "share_project_info", json!({ "projectId": PROJECT })).await;
    assert_eq!(shared["ok"], true, "{shared}");
    assert_eq!(shared["data"]["name"], "Shared");

    let default = broker_call(&c, "share_project_info", json!({ "projectId": "default" })).await;
    assert_eq!(
        default["error"],
        format!(
            "invalid_request: {}",
            crate::access::share::NO_FOLDER_TO_SHARE
        ),
        "{default}"
    );

    let unknown = broker_call(&c, "share_project_info", json!({ "projectId": "nope" })).await;
    assert_eq!(unknown["error"], "not_found: no such project", "{unknown}");

    // A member's relayed request still gets a uniform `not_found` for a
    // folderless project (the share pre-hook's own resolution).
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string())
        .header("x-ikenga-caps", "files,sessions")
        .header("x-ikenga-share-project", "default")
        .header(
            "x-ikenga-share-principal",
            PrincipalId::new_v7().to_string(),
        )
        .header("x-ikenga-share-device", "-")
        .header("x-ikenga-share-role", "operator");
    req = req.header("x-ikenga-share-policy", "owner-approval");
    let res = c
        .router
        .clone()
        .oneshot(
            req.body(Body::from(
                json!({ "cmd": "fs_list", "args": { "path": "/" } }).to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["error"], "not_found: no such project", "{body}");
}

// Git status and changes are read in a sandbox that is made for Unix only.
#[cfg(unix)]
#[tokio::test]
async fn git_status_under_share_confinement() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();

    // 1. Inside the shared project: git_status is allowed for a share member (viewer).
    // (c.project is not a git repo, so it returns ok: true with data: null).
    let inside = call(
        &c,
        Some("viewer"),
        "git_status",
        json!({ "root": s(&c.project) }),
    )
    .await;
    assert_eq!(inside["ok"], true, "{inside}");
    assert_eq!(inside["data"], Value::Null);

    // 1b. Once the shared project is a repository, the member reads its state.
    assert!(std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(&c.project)
        .output()
        .unwrap()
        .status
        .success());
    let repo = call(
        &c,
        Some("viewer"),
        "git_status",
        json!({ "root": s(&c.project) }),
    )
    .await;
    assert_eq!(repo["ok"], true, "{repo}");
    assert!(repo["data"]["branch"].is_string(), "{repo}");

    // 2. A path outside the shared project: refused for a share member.
    let outside_dir = c.outside.parent().unwrap();
    let refused = call(
        &c,
        Some("viewer"),
        "git_status",
        json!({ "root": s(outside_dir) }),
    )
    .await;
    assert_eq!(refused["ok"], false, "{refused}");

    // 3. A request specifying a different projectId: refused.
    let bad_proj = call(
        &c,
        Some("viewer"),
        "git_status",
        json!({ "root": s(&c.project), "projectId": "other-project" }),
    )
    .await;
    assert_eq!(bad_proj["ok"], false, "{bad_proj}");
    assert!(
        bad_proj["error"]
            .as_str()
            .unwrap()
            .contains("must name the shared project"),
        "{bad_proj}"
    );

    // 4. A principal without the Files capability: refused (the pre-hook, not
    // the arm), whether it holds other capabilities or none.
    for caps in ["sessions", ""] {
        let no_files = call_with_caps(
            &c,
            Some("viewer"),
            caps,
            "git_status",
            json!({ "root": s(&c.project) }),
        )
        .await;
        assert_eq!(no_files["ok"], false, "caps `{caps}`: {no_files}");
    }
}

/// Changes tab: a viewer reads; an operator stages, reverts and commits, and
/// undoes their own commit. No hook of the project runs for it.
// Git status and changes are read in a sandbox that is made for Unix only.
#[cfg(unix)]
#[tokio::test]
async fn changes_under_a_share_follow_the_role() {
    let c = child().await;
    // What the member does is noted for the Owner's audit log.
    let notes = Arc::new(crate::access::audit::child::Outbox::new());
    crate::server::hook_asks::TEST_OUTBOX.with(|t| *t.borrow_mut() = Some(notes.clone()));
    const WRITER: &str = "files,sessions,dispatch,approve";
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let git = |args: &[&str]| {
        assert!(std::process::Command::new("git")
            .args(args)
            .current_dir(&c.project)
            .output()
            .unwrap()
            .status
            .success());
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "o"]);
    git(&["config", "user.email", "o@example.com"]);
    git(&["commit", "-q", "--allow-empty", "-m", "the owner's"]);
    std::fs::write(c.project.join("new.txt"), "x\n").unwrap();
    let root = json!({ "root": s(&c.project) });
    let view = call(&c, Some("viewer"), "changes_view", root.clone()).await;
    assert_eq!(view["ok"], true, "{view}");
    let file = view["data"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "new.txt")
        .unwrap()
        .clone();
    let items = json!([{ "path": "new.txt", "seen": file["seen"] }]);
    let stage = json!({ "root": s(&c.project), "items": items, "on": true });
    let revert = json!({ "root": s(&c.project), "items": items });
    for (cmd, args) in [("changes_stage", &stage), ("changes_revert", &revert)] {
        let no = call(&c, Some("viewer"), cmd, args.clone()).await;
        assert_eq!(no["ok"], false, "{cmd}: {no}");
    }
    assert!(c.project.join("new.txt").exists());
    let ok = call_with_caps(&c, Some("operator"), WRITER, "changes_stage", stage).await;
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["data"]["refused"], Value::Null, "{ok}");
    let sent = notes.take(std::time::Duration::ZERO).await.notes;
    assert_eq!(sent.len(), 1, "one done, two refused: {sent:?}");
    assert_eq!(sent[0].kind.unwrap().as_str(), "changes.staged");
    assert_eq!(sent[0].target.as_deref(), Some("new.txt"));
    assert!(sent[0].by.as_ref().unwrap().principal_id.is_some());
    let view = &ok["data"]["view"];
    let ticked: Vec<Value> = view["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["tick"] != "out")
        .map(|f| json!({ "path": f["path"], "seen": f["seen"] }))
        .collect();
    let mut commit = json!({ "root": s(&c.project), "request": {
        "message": "from a member", "head": view["head"], "branch": view["branch"],
        "staged": view["staged"], "files": ticked,
    } });
    let on = json!({ "root": s(&c.project), "id": "x" });
    let of = json!({ "root": s(&c.project), "oid": view["head"] });
    let ids = json!({ "root": s(&c.project), "ids": [] });
    // Whoever may only look can't; and only the Owner deletes copies.
    for (role, caps, cmd, args) in [
        ("viewer", "files,sessions", "changes_commit", commit.clone()),
        ("viewer", "files,sessions", "changes_commit_stop", on),
        ("viewer", "files,sessions", "changes_undo_commit", of.clone()),
        ("operator", WRITER, "changes_delete_copies", ids),
    ] {
        let no = call_with_caps(&c, Some(role), caps, cmd, args).await;
        assert_eq!(no["ok"], false, "{role} {cmd}: {no}");
        assert!(no["error"].as_str().unwrap().contains("forbidden"), "{no}");
    }
    // Not without a name: never the Owner's instead.
    let no = call_with_caps(&c, Some("operator"), WRITER, "changes_commit", commit.clone()).await;
    assert_eq!(no["ok"], false, "{no}");
    commit["author"] = json!({ "name": "o" });
    let no = call_with_caps(&c, Some("operator"), WRITER, "changes_commit", commit.clone()).await;
    assert_eq!(no["data"]["refused"]["code"], "author", "{no}");
    std::fs::create_dir_all(c.project.join(".git/hooks")).unwrap();
    let hook = c.project.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\ntouch ran\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    commit["author"] = json!({ "name": "Ada" });
    let made = call_with_caps(&c, Some("operator"), WRITER, "changes_commit", commit).await;
    assert_eq!(made["data"]["committed"]["state"], "committed", "{made}");
    assert!(!c.project.join("ran").exists());
    // The Owner's own commit isn't the member's to undo. (`call` names a new
    // member each time, so theirs isn't either: see `undo_for`'s own test.)
    let no = call_with_caps(&c, Some("operator"), WRITER, "changes_undo_commit", of).await;
    assert_eq!(no["data"]["refused"]["code"], "notYours", "{no}");
    // The Owner's log has what it had before: nothing about commits.
    assert!(notes.take(std::time::Duration::ZERO).await.notes.is_empty());
    // Outside the shared project, or naming another one.
    let outside = json!({ "root": s(c.outside.parent().unwrap()) });
    let no = call(&c, Some("operator"), "changes_view", outside).await;
    assert_eq!(no["ok"], false, "{no}");
    let other = json!({ "root": s(&c.project), "projectId": "other-project" });
    let no = call(&c, Some("operator"), "changes_view", other).await;
    assert!(no["error"].as_str().unwrap().contains("must name the shared project"), "{no}");
}

/// Every command a member can write a path with, aimed at the project's `.git`,
/// and those that read a file.
#[tokio::test]
async fn no_command_of_a_share_gets_into_the_git_folder() {
    let c = child().await;
    const WRITER: &str = "files,sessions,dispatch,approve,install,settings";
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=o", "-c", "user.email=o@example.com"])
            // After a commit git tidies up by itself, a moment longer, with a file in there.
            .args(["-c", "maintenance.auto=false", "-c", "gc.auto=0"])
            .args(args)
            .current_dir(&c.project)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    git(&["init", "-q"]);
    git(&["add", "-A"]);
    git(&["commit", "-qm", "first"]);
    let oid = git(&["rev-parse", "HEAD"]);
    let at = |p: &str| c.project.join(p).to_string_lossy().into_owned();
    let which = json!({ "kind": "commit", "oid": oid });
    let snapshot = || {
        let mut all = Vec::new();
        let mut todo = vec![c.project.join(".git")];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                match e.path().is_dir() {
                    true => todo.push(e.path()),
                    false => all.push((e.path(), std::fs::read(e.path()).unwrap())),
                }
            }
        }
        all.sort();
        all
    };
    let before = snapshot();
    let root = at("");
    let root = root.trim_end_matches('/');
    let calls = [
        ("fs_write", json!({ "path": at(".git/hooks/pre-commit"), "content": "x" })),
        ("fs_write", json!({ "path": ".git/config", "content": "x" })),
        ("fs_write", json!({ "path": at(".git/new"), "bytes": [1], "createNew": true })),
        ("fs_write", json!({ "path": at(".git/new"), "content": "x", "expect": "-" })),
        ("fs_mkdir", json!({ "path": at(".git/hooks/deep/er") })),
        ("fs_mkdir", json!({ "path": at("lib/.git") })),
        ("fs_rename", json!({ "from": at("docs"), "toName": ".git" })),
        ("fs_rename", json!({ "from": at("docs/brief.md"), "toName": "pre-commit", "toDir": at(".git/hooks") })),
        ("fs_rename", json!({ "from": at(".git/config"), "toName": "config.txt", "toDir": root })),
        ("fs_rename", json!({ "from": at(".git"), "toName": "old" })),
        ("fs_trash", json!({ "path": at(".git") })),
        ("fs_trash", json!({ "path": at(".git/hooks") })),
        ("atelier_file_write", json!({ "projectRoot": at(".git"), "skill": "s", "file": "f", "content": "x" })),
        ("changes_view", json!({ "root": at(".git") })),
        ("changes_start_tracking", json!({ "root": at(".git/hooks") })),
        ("changes_restore_version", json!({ "root": root, "path": ".git/config", "from": "docs/brief.md", "which": which, "expect": "-" })),
        ("changes_copy_version", json!({ "root": root, "path": ".git/config", "from": "docs/brief.md", "which": which, "name": "x" })),
        ("changes_copy_version", json!({ "root": root, "path": "docs/brief.md", "from": "docs/brief.md", "which": which, "name": ".git" })),
        ("page_copy_keep", json!({ "root": root, "path": ".git/config" })),
    ];
    for (cmd, args) in calls {
        let r = call_with_caps(&c, Some("operator"), WRITER, cmd, args.clone()).await;
        assert_eq!(r["ok"], false, "{cmd} {args}: {r}");
        assert_eq!(snapshot(), before, "{cmd} {args}");
        assert!(c.project.join("docs/brief.md").exists(), "{cmd} {args}");
    }
    for (cmd, path) in [
        ("fs_read", at(".git/config")),
        ("fs_read", ".git/HEAD".to_string()),
        ("fs_stat", at(".git/config")),
        ("fs_list", at(".git")),
    ] {
        let r = call_with_caps(&c, Some("operator"), WRITER, cmd, json!({ "path": path })).await;
        assert_eq!(r["ok"], false, "{cmd} {path}: {r}");
    }
    let site = json!({ "rootDir": root, "filePath": at(".git/config") });
    let r = call_with_caps(&c, Some("operator"), WRITER, "viewer_serve", site).await;
    assert_eq!(r["ok"], false, "{r}");
    // What isn't in it is written as before, and git is read.
    let ok = json!({ "path": at("docs/new.md"), "content": "x" });
    let r = call_with_caps(&c, Some("operator"), WRITER, "fs_write", ok).await;
    assert_eq!(r["ok"], true, "{r}");
    for (cmd, args) in [
        ("git_status", json!({ "root": root })),
        ("action_git_branch", json!({ "root": root })),
        ("changes_view", json!({ "root": root })),
    ] {
        // Its sandbox is made for Unix only; the others answer everywhere.
        if cfg!(windows) && cmd == "git_status" {
            continue;
        }
        let r = call_with_caps(&c, Some("operator"), WRITER, cmd, args).await;
        assert_eq!(r["ok"], true, "{cmd}: {r}");
        assert!(!r["data"].is_null(), "{cmd}: {r}");
        assert_ne!(r["data"]["state"], "noRepo", "{cmd}: {r}");
    }
    // The owner's own request isn't held to it.
    let own = json!({ "path": at(".git/description"), "content": "mine" });
    let r = call_with_caps(&c, None, WRITER, "fs_write", own).await;
    assert_eq!(r["ok"], true, "{r}");
}

/// A pkg view in a share reads its own manifest to check declared capabilities
/// (`pkg-iframe-host` `checkPkgManifest`); that was owner-only, which broke every
/// pkg view for an Operator in a shared project. An indexed pkg answers by exact
/// path even though it lives outside the share; any other path stays confined to
/// the shared project.
#[tokio::test]
async fn a_share_member_reads_an_indexed_pkgs_manifest_and_nothing_outside_the_share() {
    let c = child_with_pkg(Some("com.test.outbound")).await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let indexed = c.pkgs.join("com.test.outbound");

    // 1. The indexed pkg (outside the shared project) previews for a viewer.
    let res = call(
        &c,
        Some("viewer"),
        "pkg_preview_manifest",
        json!({ "installPath": s(&indexed) }),
    )
    .await;
    assert_eq!(res["ok"], true, "{res}");
    assert_eq!(res["data"]["id"], "com.test.outbound");

    // 2. A manifest the index does not name, outside the share: refused.
    let other = c.pkgs.join("not-indexed");
    write(
        &other.join("manifest.json"),
        r#"{"id":"com.test.other","name":"N","version":"0.1.0","ikenga_api":"1"}"#,
    );
    let refused = call(
        &c,
        Some("viewer"),
        "pkg_preview_manifest",
        json!({ "installPath": s(&other) }),
    )
    .await;
    assert_eq!(refused["ok"], false, "{refused}");

    // 3. A manifest inside the shared project reads through the narrowed guard.
    let inside = c.project.join("my-pkg");
    write(
        &inside.join("manifest.json"),
        r#"{"id":"com.test.mine","name":"N","version":"0.1.0","ikenga_api":"1"}"#,
    );
    let ok = call(
        &c,
        Some("viewer"),
        "pkg_preview_manifest",
        json!({ "installPath": s(&inside) }),
    )
    .await;
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["data"]["id"], "com.test.mine");
}

/// A member's `GET /api/fs/download`, as the broker relays it into the Owner's
/// child: per-child token, caps header and (for a member) the share set.
async fn download(c: &Child, role: Option<&str>, caps: &str, path: &str) -> (u16, Vec<u8>, String) {
    let mut req = Request::builder()
        .method("GET")
        .uri(format!("/api/fs/download?path={path}"))
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string())
        .header("x-ikenga-caps", caps);
    if let Some(role) = role {
        req = req
            .header("x-ikenga-share-project", PROJECT)
            .header(
                "x-ikenga-share-principal",
                PrincipalId::new_v7().to_string(),
            )
            .header("x-ikenga-share-device", "-")
            .header("x-ikenga-share-role", role);
    }
    let res = c
        .router
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let disposition = res
        .headers()
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, body.to_vec(), disposition)
}

/// WP-04: `GET /api/fs/download` serves on the share-narrowed guard. A member
/// gets the shared project's file and nothing the Owner's allowlist admits
/// beyond it; the Owner's own request still reads the wider allowlist.
#[tokio::test]
async fn a_share_member_download_is_narrowed_to_the_shared_project() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let inside = s(&c.project.join("docs/brief.md"));

    // 1. Inside the project: exact bytes, as an attachment.
    let (status, body, disposition) = download(&c, Some("operator"), "files,sessions", &inside).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"the brief");
    assert!(disposition.starts_with("attachment"), "{disposition}");

    // 2. A file the router's own guard admits but the share does not: 404.
    let (status, body, _) = download(&c, Some("operator"), "files,sessions", &s(&c.outside)).await;
    assert_eq!(status, 404);
    assert!(!String::from_utf8_lossy(&body).contains("Owner's other file"));

    // 3. A `..` climb out of the project: 404.
    let climb = format!("{}/../not-shared.txt", s(&c.project));
    let (status, _, _) = download(&c, Some("operator"), "files,sessions", &climb).await;
    assert_eq!(status, 404, "`..` never climbs out");

    // 4. No Files capability: refused before any read.
    let (status, _, _) = download(&c, Some("operator"), "sessions", &inside).await;
    assert!(status == 403 || status == 401, "no files cap: {status}");

    // 5. The Owner's own request (no share headers) still reads the wider root.
    let (status, body, _) = download(&c, None, "files,sessions", &s(&c.outside)).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"the Owner's other file");
}

/// A Guest's request through an artifact-scope share of `artifact`
/// (project-relative), as the broker relays it into the Owner's child.
async fn call_artifact(c: &Child, artifact: &str, cmd: &str, args: Value) -> Value {
    call_one_file(c, "guest", "files", artifact, cmd, args).await
}

/// [`call_artifact`] with any role and caps.
async fn call_one_file(
    c: &Child,
    role: &str,
    caps: &str,
    artifact: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .header("x-ikenga-principal", PrincipalId::new_v7().to_string())
        .header("x-ikenga-caps", caps)
        .header("x-ikenga-share-project", PROJECT)
        .header(
            "x-ikenga-share-principal",
            PrincipalId::new_v7().to_string(),
        )
        .header("x-ikenga-share-device", "-")
        .header("x-ikenga-share-role", role)
        .header("x-ikenga-share-artifact", artifact);
    let res = c
        .router
        .clone()
        .oneshot(
            req.body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

/// The Changes commands and `git_status` for someone who was shared ONE file:
/// every one refuses, whatever is named as the root and whatever their role
/// and caps allow, and nothing about the repository is in the answer.
#[tokio::test]
async fn a_one_file_member_gets_nothing_from_git() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let git = |args: &[&str]| {
        assert!(std::process::Command::new("git")
            .args(["-c", "user.name=o", "-c", "user.email=o@example.com"])
            .args(args)
            .current_dir(&c.project)
            .output()
            .unwrap()
            .status
            .success());
    };
    git(&["init", "-q", "-b", "hidden-branch"]);
    git(&["add", "-A"]);
    git(&["commit", "-qm", "first"]);
    let file = c.project.join("docs/brief.md");
    let before = std::fs::read(&file).unwrap();
    std::fs::write(&file, "changed by the owner").unwrap();
    let oid = "a".repeat(40);
    let item = json!([{ "path": "docs/brief.md", "seen": "x" }]);
    let request = json!({ "message": "m", "head": null, "branch": null, "staged": "", "files": [] });
    let calls = [
        ("git_status", json!({})),
        ("changes_view", json!({})),
        ("changes_file", json!({ "path": "docs/brief.md" })),
        ("changes_commits_since", json!({ "since": oid })),
        ("changes_show_commit", json!({ "oid": oid })),
        ("changes_history", json!({ "path": "docs/brief.md" })),
        (
            "changes_version",
            json!({ "path": "docs/brief.md", "which": { "kind": "commit", "oid": oid } }),
        ),
        ("changes_copies", json!({})),
        ("changes_last_by", json!({ "path": "docs/brief.md" })),
        ("page_copy_keep", json!({ "path": "docs/brief.md" })),
        ("page_copy_put_back", json!({ "id": "0".repeat(32), "name": "b.md" })),
        ("changes_stage", json!({ "items": item, "on": true })),
        ("changes_revert", json!({ "items": item })),
        ("changes_restore", json!({ "copy": "0".repeat(32) })),
        ("changes_leave_interrupted", json!({ "copy": "0".repeat(32) })),
        (
            "changes_restore_version",
            json!({ "path": "docs/brief.md", "from": "docs/brief.md", "expect": "-",
                "which": { "kind": "commit", "oid": oid } }),
        ),
        (
            "changes_copy_version",
            json!({ "path": "docs/brief.md", "from": "docs/brief.md", "name": "b.md",
                "which": { "kind": "commit", "oid": oid } }),
        ),
        ("changes_start_tracking", json!({})),
        ("changes_commit", json!({ "request": request, "author": { "name": "Ada" } })),
        ("changes_commit_progress", json!({ "id": "x" })),
        ("changes_commit_stop", json!({ "id": "x" })),
        ("changes_undo_commit", json!({ "oid": oid })),
        ("changes_delete_copies", json!({ "ids": [] })),
        ("changes_copies_everywhere", json!({})),
        ("changes_delete_left_copies", json!({})),
    ];
    // A new command has to be added here.
    let served = crate::access::rpc_requirements::RPC_REQUIREMENTS
        .iter()
        .filter(|(n, _)| n.starts_with("changes_") || n.starts_with("page_copy_"))
        .count();
    assert_eq!(calls.len(), served + 1);
    let everything = "files,sessions,dispatch,approve,install,settings,secrets";
    for role in ["guest", "reviewer", "operator"] {
        for root in [
            s(&c.project),
            s(&c.project.join("docs")),
            s(&file),
            ".".into(),
            "docs/brief.md".into(),
        ] {
            for (cmd, args) in &calls {
                let mut args = args.clone();
                args["root"] = json!(root);
                let r = call_one_file(&c, role, everything, "docs/brief.md", cmd, args).await;
                assert_eq!(r["ok"], false, "{role} {cmd} {root}: {r}");
                let said = r.to_string();
                assert!(!said.contains("hidden-branch"), "{cmd}: {said}");
                assert!(r["error"].as_str().unwrap().contains("forbidden"), "{cmd}: {said}");
            }
        }
    }
    assert_eq!(std::fs::read(&file).unwrap(), b"changed by the owner");
    assert_ne!(before, b"changed by the owner");
}

/// Search in files, for the people a project is shared with: they find what they
/// can open, and nothing in the answer tells of the rest.
#[tokio::test]
async fn a_member_finds_text_only_in_files_they_can_open() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let p = &c.project;
    write(&p.join("docs/token.md"), "a token here");
    write(&p.join(".env"), "token=1");
    write(&p.join("sub/deep/a.ts"), "token");
    for git in [".git/config", "sub/.GIT/config", "sub/git~1/config", ".git ./x"] {
        write(&p.join(git), "token in git");
    }
    let outside = c.outside.parent().unwrap().join("other");
    write(&outside.join("secret.txt"), "token outside");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, p.join("way-out")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), p.join("secret.txt")).unwrap();
        // One that leads back in is no other file either.
        std::os::unix::fs::symlink(p.join(".env"), p.join("env.txt")).unwrap();
    }
    let ask = |roots: &[&Path], all: bool| {
        let roots: Vec<_> = roots.iter().map(|r| s(r)).collect();
        json!({ "roots": roots, "query": "token", "showHidden": all, "showIgnored": all })
    };
    let names = |r: &Value| -> Vec<String> {
        assert_eq!(r["ok"], true, "{r}");
        r["data"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| Path::new(f["path"].as_str().unwrap()).strip_prefix(p).unwrap())
            .map(|f| f.to_string_lossy().replace('\\', "/"))
            .collect()
    };

    for role in ["guest", "reviewer", "operator"] {
        let r = call(&c, Some(role), "fs_search_text", ask(&[p], false)).await;
        assert_eq!(names(&r), ["docs/token.md", "sub/deep/a.ts"], "{role}");
        // Hidden files only when asked for, and those they can open today.
        let r = call(&c, Some(role), "fs_search_text", ask(&[p], true)).await;
        assert_eq!(names(&r), [".env", "docs/token.md", "sub/deep/a.ts"], "{role}");
        let env = call(&c, Some(role), "fs_read", json!({ "path": s(&p.join(".env")) })).await;
        assert_eq!(env["ok"], true, "{role}");
        assert!(!r.to_string().contains("in git") && !r.to_string().contains("outside"));

        let r = call(&c, Some(role), "fs_search_text", ask(&[&p.join("sub")], true)).await;
        assert_eq!(names(&r), ["sub/deep/a.ts"], "{role}");

        for no in [outside.as_path(), &p.join("way-out"), &p.join(".git"), &p.join("sub/.GIT"),
            &p.join("sub/../.git"), p.parent().unwrap()]
        {
            let r = call(&c, Some(role), "fs_search_text", ask(&[no], true)).await;
            assert_eq!(r["ok"], false, "{role} {}: {r}", no.display());
            assert!(!r.to_string().contains("token"), "{r}");
        }
        // Beside one that is theirs, it is only named as not opened.
        let r = call(&c, Some(role), "fs_search_text", ask(&[&outside, &p.join("docs")], true)).await;
        assert_eq!(names(&r), ["docs/token.md"], "{role}");

        // One file: no folder to look in, not the file's own either.
        for root in [p.as_path(), &p.join("docs"), &p.join("docs/token.md")] {
            let args = ask(&[root], true);
            let r = call_one_file(&c, role, "files", "docs/token.md", "fs_search_text", args).await;
            assert_eq!(r["ok"], false, "{role} {}: {r}", root.display());
        }
    }
    // Without the right to read files there is no search in them.
    let args = ask(&[&p.join("docs")], false);
    let r = call_one_file(&c, "guest", "sessions", "docs/token.md", "fs_search_text", args).await;
    assert_eq!(r["ok"], false);

    // The Owner has the folder beside it, but not git's own files either.
    let r = call(&c, None, "fs_search_text", ask(&[&outside], true)).await;
    assert!(r.to_string().contains("token outside") || r.to_string().contains(" outside"), "{r}");
    let r = call(&c, None, "fs_search_text", ask(&[p], true)).await;
    assert!(!r.to_string().contains("in git"), "{r}");
}

/// "Broken" beside a link that is only listed as itself would say which of the two leads to
/// something outside of the share.
#[cfg(unix)]
#[tokio::test]
async fn a_member_is_not_told_which_links_lead_nowhere() {
    let c = child().await;
    let p = &c.project;
    let outside = c.outside.parent().unwrap();
    write(&outside.join("there.txt"), "x");
    std::os::unix::fs::symlink(outside.join("there.txt"), p.join("one")).unwrap();
    std::os::unix::fs::symlink(outside.join("not-there"), p.join("two")).unwrap();
    let args = json!({ "dir": p.to_string_lossy() });
    let links = |r: &Value| -> Vec<Value> {
        assert_eq!(r["ok"], true, "{r}");
        let mut links = r["data"].as_array().unwrap().clone();
        links.retain(|e| e["name"] == "one" || e["name"] == "two");
        links.sort_by_key(|e| e["name"].to_string());
        assert_eq!(links.len(), 2, "{r}");
        links
    };
    for role in ["guest", "reviewer", "operator"] {
        let r = call(&c, Some(role), "fs_list", args.clone()).await;
        assert!(!r.to_string().contains("broken"), "{role}: {r}");
        assert!(links(&r).iter().all(|e| e.get("link").is_none()), "{role}: {r}");
        let mut keys = links(&r).into_iter().map(|e| {
            let keys = e.as_object().unwrap().keys().cloned();
            keys.collect::<Vec<_>>()
        });
        assert_eq!(keys.next(), keys.next(), "{role}");
    }
    // The Owner is.
    let r = links(&call(&c, None, "fs_list", args).await);
    assert!(r[0].get("broken").is_none());
    assert_eq!(r[1]["broken"], true);
}

/// What the Owner set for themselves isn't in any answer about the shared project's settings
/// or actions, whatever the role: no value, no path, and nothing that differs by what is set.
#[tokio::test]
async fn settings_answers_in_a_share_hold_only_the_projects() {
    const SETS: &str = "files,sessions,dispatch,approve,install,settings";
    let c = child().await;
    let own = c.home.join(".ikenga/settings.json");
    let project = c.project.join(".ikenga/settings.json");
    let read = json!({ "scope": "project", "projectId": PROJECT });
    let write_one = json!({
        "scope": "project", "projectId": PROJECT, "field": "engines.resumeTerminals", "value": false
    });
    let asked = |cmd: &'static str| match cmd {
        "settings_write_field" => write_one.clone(),
        "settings_read_file" => read.clone(),
        _ => json!({ "projectId": PROJECT }),
    };
    let cmds = [
        "settings_read_file",
        "settings_write_field",
        "actions_read_files",
        "actions_trust_status",
    ];
    // Nothing set, much set, and a file that can't be read as settings.
    let much = json!({
        "$schema": "urn:ikenga:settings:v1", "version": 1,
        "workspace": { "userName": "OWNER-NAME", "sidebarCollapsed": true },
        "engines": {
            "customShellProfiles": [{ "id": "OWNER-SHELL" }], "resumeTerminals": true,
            "claudeTerminalsAsk": true
        },
        "projects": { "extraRoots": ["/OWNER-FOLDER"] },
        "storage": { "screenshotDirectory": "/OWNER-SHOTS" },
        "appearance": { "theme": "C" }
    });
    let kept = json!({
        "$schema": "urn:ikenga:settings:v1", "version": 1,
        "workspace": { "artifact": { "stackMode": "expanded" } }
    });
    let states = [None, Some(much.to_string()), Some("{ OWNER-BROKEN".to_string())];
    for role in ["guest", "reviewer", "operator"] {
        for cmd in cmds {
            let caps = if role == "guest" { "files,sessions" } else { SETS };
            let mut answers = Vec::new();
            for state in &states {
                write(&project, &kept.to_string());
                match state {
                    Some(text) => write(&own, text),
                    None => drop(std::fs::remove_file(&own)),
                }
                let r = call_with_caps(&c, Some(role), caps, cmd, asked(cmd)).await;
                let text = r.to_string();
                assert!(!text.contains("OWNER"), "{role} {cmd}: {text}");
                for private in [&c.home, &c.data] {
                    let private = private.to_string_lossy();
                    assert!(!text.contains(private.as_ref()), "{role} {cmd}: {text}");
                }
                answers.push(text);
            }
            answers.dedup();
            assert_eq!(answers.len(), 1, "{role} {cmd}: {answers:#?}");
        }
    }

    // What the project's own file says is there, and the rest are the defaults.
    write(&own, &much.to_string());
    write(&project, &kept.to_string());
    let r = call_with_caps(&c, Some("operator"), SETS, "settings_write_field", write_one).await;
    assert_eq!(r["ok"], true, "{r}");
    for r in [r, call(&c, Some("guest"), "settings_read_file", read.clone()).await] {
        let of = |path: &str| r["data"]["effective"].pointer(path).cloned();
        assert_eq!(of("/workspace/artifact/stackMode"), Some(json!("expanded")), "{r}");
        assert_eq!(of("/engines/resumeTerminals"), Some(json!(false)), "{r}");
        assert_eq!(of("/workspace/userName"), Some(json!("")), "{r}");
        assert_eq!(r["data"]["projectPresent"], true);
    }
    // The write went to the project's file, and the Owner reads their own as ever.
    assert!(std::fs::read_to_string(&project).unwrap().contains("resumeTerminals"));
    let r = call(&c, None, "settings_read_file", read).await;
    assert_eq!(r["data"]["effective"]["workspace"]["userName"], "OWNER-NAME", "{r}");
    assert_eq!(r["data"]["personalPath"], own.to_string_lossy().as_ref());
}

/// A package's settings, in a share, are what it came with, whatever is stored.
#[tokio::test]
async fn a_packages_settings_in_a_share_are_the_ones_it_came_with() {
    const PKG: &str = "com.test.kept";
    let c = child_with_pkg(Some(PKG)).await;
    let db = Arc::new(crate::db::PaDb::new(c.data.join("ikenga.db")));
    let pool = db.ensure_pool().await.unwrap();
    let ask = || json!({ "pkgId": PKG });
    let none = json!({ "pkgId": "com.test.none" });
    let mut answers = Vec::new();
    for stored in [None, Some("columns"), Some("api_key"), Some("gone")] {
        if let Some(key) = stored {
            sqlx::query(
                "INSERT INTO pkg_installed (id, version, ikenga_api, manifest_json, \
                 install_path, enabled, installed_at) VALUES (?, '1', '1', '{}', '/x', 1, 0) \
                 ON CONFLICT DO NOTHING",
            )
            .bind(PKG)
            .execute(&pool)
            .await
            .unwrap();
            crate::pkg::settings_values::set(&db, PKG, key, &json!("OWNER")).await.unwrap();
        }
        for role in ["guest", "reviewer", "operator"] {
            let r = call(&c, Some(role), "pkg_settings_get", ask()).await;
            assert_eq!(r["data"]["values"], json!({ "columns": 3 }), "{role}: {r}");
            assert!(!r.to_string().contains("OWNER"), "{role}: {r}");
            answers.push(r.to_string());
            let r = call(&c, Some(role), "pkg_settings_get", none.clone()).await;
            assert_eq!(r["data"]["values"], json!({}), "{role}: {r}");
        }
    }
    answers.dedup();
    assert_eq!(answers.len(), 1, "{answers:#?}");

    // The Owner has their own, and no key among them, stored as one or not.
    let r = call(&c, None, "pkg_settings_get", ask()).await;
    assert_eq!(r["data"]["values"], json!({ "columns": "OWNER" }), "{r}");
    let set = |key: &str| json!({ "pkgId": PKG, "key": key, "value": "x" });
    let mine = |args| call_with_caps(&c, None, "files,settings", "pkg_settings_set", args);
    let r = mine(set("api_key")).await;
    assert!(r["error"].as_str().unwrap().contains("Settings, Secrets"), "{r}");
    let r = mine(set("columns")).await;
    assert_eq!(r["ok"], true, "{r}");
}

/// Someone who may change files may rename and delete a link in the project, wherever it
/// leads, and is told nothing about where that is.
#[cfg(unix)]
#[tokio::test]
async fn a_member_changes_a_link_itself_and_learns_nothing_of_its_end() {
    let c = child().await;
    let p = &c.project;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let outside = c.outside.parent().unwrap().join("other");
    write(&outside.join("there.txt"), "kept");
    write(&p.join("own.txt"), "own");
    write(&p.join(".git/config"), "git");
    let ends = [
        ("own", p.join("own.txt")),
        ("there", outside.join("there.txt")),
        ("not-there", outside.join("no.txt")),
        ("folder", outside.clone()),
        ("git-dir", p.join(".git")),
    ];
    for role in ["guest", "reviewer", "operator"] {
        for (name, end) in &ends {
            let _ = std::fs::remove_file(p.join(name));
            std::os::unix::fs::symlink(end, p.join(name)).unwrap();
        }
        let may = role == "operator";
        let caps = if may { "files,sessions,dispatch" } else { "files,sessions" };
        let mut answers = Vec::new();
        for (name, end) in &ends {
            let args = json!({ "from": s(&p.join(name)), "toName": format!("{name}-new") });
            let renamed = call_with_caps(&c, Some(role), caps, "fs_rename", args).await;
            assert_eq!(renamed["ok"], may, "{role} {name}: {renamed}");
            let now = p.join(if may { format!("{name}-new") } else { name.to_string() });
            assert_eq!(&std::fs::read_link(&now).unwrap(), end, "{role} {name}");
            let args = json!({ "path": s(&now) });
            let trashed = call_with_caps(&c, Some(role), caps, "fs_trash", args).await;
            assert_eq!(trashed["ok"], may, "{role} {name}: {trashed}");
            assert_eq!(now.symlink_metadata().is_err(), may, "{role} {name}");
            answers.push(format!("{renamed}{trashed}").replace(name, "X"));
        }
        // The same answer for each, but for its own name.
        answers.dedup();
        assert_eq!(answers.len(), 1, "{role}: {answers:?}");
    }
    assert_eq!(std::fs::read_to_string(outside.join("there.txt")).unwrap(), "kept");
    assert_eq!(std::fs::read_to_string(p.join("own.txt")).unwrap(), "own");
    assert!(p.join(".git/config").exists());

    // By no name does one get at a `.git` that is a link, nor at one in a folder outside.
    std::os::unix::fs::symlink(&outside, p.join("way-out")).unwrap();
    std::os::unix::fs::symlink(&outside, outside.join("deep")).unwrap();
    std::fs::create_dir(p.join("repo")).unwrap();
    std::os::unix::fs::symlink(p.join(".git"), p.join("repo/.git")).unwrap();
    std::os::unix::fs::symlink(p.join(".git"), p.join("repo/.GIT ")).unwrap();
    for no in ["repo/.git", "repo/.git/", "repo/./.git", "repo/.GIT ", "way-out/deep"] {
        let at = format!("{}/{no}", s(p));
        for (cmd, args) in [
            ("fs_trash", json!({ "path": at })),
            ("fs_rename", json!({ "from": at, "toName": "x" })),
        ] {
            let caps = "files,sessions,dispatch";
            let r = call_with_caps(&c, Some("operator"), caps, cmd, args).await;
            assert_eq!(r["ok"], false, "{cmd} {no}: {r}");
        }
        assert!(p.join(no.trim_end_matches('/')).symlink_metadata().is_ok(), "{no}");
    }
}

/// A share of one file names that file, and gives nothing to rename or delete: not when it
/// is a link, nor by a link that leads to it.
#[cfg(unix)]
#[tokio::test]
async fn a_one_file_member_changes_no_link() {
    let c = child().await;
    let p = &c.project;
    write(&p.join("page.html"), "page");
    std::os::unix::fs::symlink("page.html", p.join("shared.html")).unwrap();
    for shared in ["shared.html", "page.html"] {
        for at in ["shared.html", "page.html"] {
            let at = p.join(at).to_string_lossy().into_owned();
            for (cmd, args) in [
                ("fs_trash", json!({ "path": at })),
                ("fs_rename", json!({ "from": at, "toName": "x.html" })),
            ] {
                let caps = "files,sessions,dispatch";
                let r = call_one_file(&c, "operator", caps, shared, cmd, args).await;
                assert_eq!(r["ok"], false, "{shared} {cmd} {at}: {r}");
            }
        }
    }
    assert!(p.join("shared.html").symlink_metadata().unwrap().is_symlink());
    assert_eq!(std::fs::read_to_string(p.join("page.html")).unwrap(), "page");
}

/// `GET /__viewer/<token>/<rel>`: the status a mounted path answers.
async fn viewer_get(c: &Child, url: &str, rel: &str) -> u16 {
    let res = c
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("{url}{rel}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    res.status().as_u16()
}

/// The quiet refusal a share member gets for anything outside the share.
fn refused_quietly(v: &Value) -> bool {
    v["ok"] == false
        && v["error"]
            .as_str()
            .is_some_and(|e| e.ends_with(super::rpc_shell::SHARE_REFUSAL))
}

/// Live defects D1/D2 (box-files): a Guest shared ONE file that sits in its
/// project root. A relative path resolves against the project root (the
/// artifact path is project-relative), the files beside the shared one read
/// (fs_read and the viewer mount, so markdown / html assets load), and
/// nothing else does: no sub-folder, no parent, no home, no `/etc`, no
/// `..` climb, no listing.
#[tokio::test]
async fn an_artifact_guest_reads_its_file_relatively_and_the_files_beside_it() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    write(
        &c.project.join("notes.md"),
        "# Notes\n\n![chart](./chart.png)\n",
    );
    write(&c.project.join("chart.png"), "png bytes");
    let home_file = c
        .project
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("home/home-secret.txt");
    write(&home_file, "home");
    let guest = |cmd: &'static str, args: Value| {
        let c = &c;
        async move { call_artifact(c, "notes.md", cmd, args).await }
    };

    // D1: the shared file by its project-relative path, and absolutely.
    for p in [
        "notes.md",
        "./notes.md",
        s(&c.project.join("notes.md")).as_str(),
    ] {
        let r = guest("fs_read", json!({ "path": p })).await;
        assert_eq!(r["ok"], true, "{p}: {r}");
        assert!(read_text(&r).starts_with("# Notes"), "{p}");
    }
    let st = guest("fs_stat", json!({ "path": "notes.md" })).await;
    assert_eq!(st["ok"], true, "{st}");

    // D2: a file beside it, both spellings.
    for p in ["chart.png", s(&c.project.join("chart.png")).as_str()] {
        let r = guest("fs_read", json!({ "path": p })).await;
        assert_eq!(r["ok"], true, "{p}: {r}");
        assert_eq!(read_text(&r), "png bytes");
    }

    // Still refused, every one with the same quiet text.
    let refusals = [
        s(&c.project.join("docs/brief.md")), // a sub-folder of the root
        "docs/brief.md".to_string(),
        s(&c.outside), // beside the project folder
        "../not-shared.txt".to_string(),
        "x/../../not-shared.txt".to_string(),
        "docs/../../not-shared.txt".to_string(),
        s(&home_file),
        "/etc/hostname".to_string(),
        "~/home-secret.txt".to_string(),
    ];
    for p in &refusals {
        let r = guest("fs_read", json!({ "path": p })).await;
        assert!(refused_quietly(&r), "{p}: {r}");
        assert!(!r.to_string().contains(&s(&c.project)), "{p}: {r}");
    }
    let list = guest("fs_list", json!({ "dir": s(&c.project) })).await;
    assert!(refused_quietly(&list), "a listing names no sibling: {list}");
    let list = guest("fs_list", json!({ "dir": "." })).await;
    assert!(refused_quietly(&list), "{list}");
    let write_sib = guest(
        "fs_write",
        json!({ "path": "chart.png", "contents": [1, 2, 3] }),
    )
    .await;
    assert_eq!(
        write_sib["ok"], false,
        "sibling grant is read-only: {write_sib}"
    );

    // The viewer mount of the file's folder serves the files beside it and
    // nothing below them.
    let mount = guest(
        "viewer_serve",
        json!({ "rootDir": s(&c.project), "filePath": s(&c.project.join("notes.md")) }),
    )
    .await;
    assert_eq!(mount["ok"], true, "{mount}");
    let url = mount["data"]["url"].as_str().unwrap().to_string();
    assert_eq!(viewer_get(&c, &url, "notes.md").await, 200);
    assert_eq!(viewer_get(&c, &url, "chart.png").await, 200);
    assert_eq!(viewer_get(&c, &url, "docs/brief.md").await, 404);
    assert_eq!(viewer_get(&c, &url, "docs/").await, 404);
    // A mount above the folder is refused outright.
    let wide = guest(
        "viewer_serve",
        json!({ "rootDir": s(c.project.parent().unwrap()), "filePath": s(&c.project.join("notes.md")) }),
    )
    .await;
    assert!(refused_quietly(&wide), "{wide}");
}

/// The nested case keeps its folder grant and refuses the folder's parent:
/// a Guest shared `docs/brief.md` reads `docs/` (and below) but not a file
/// in the project root, and its relative paths are project-relative too.
#[tokio::test]
async fn an_artifact_guest_in_a_sub_folder_reads_that_folder_only() {
    let c = child().await;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    write(&c.project.join("docs/img/a.png"), "a");
    write(&c.project.join("top.md"), "top");
    let guest = |cmd: &'static str, args: Value| {
        let c = &c;
        async move { call_artifact(c, "docs/brief.md", cmd, args).await }
    };
    for p in ["docs/brief.md", "docs/img/a.png"] {
        let r = guest("fs_read", json!({ "path": p })).await;
        assert_eq!(r["ok"], true, "{p}: {r}");
    }
    for p in [
        "top.md".to_string(),
        s(&c.project.join("top.md")),
        "docs/../top.md".to_string(),
        "brief.md".to_string(), // relative to the project root, not docs/
    ] {
        let r = guest("fs_read", json!({ "path": p })).await;
        assert!(refused_quietly(&r), "{p}: {r}");
    }
}

/// A project that goes to a new owner (`access::handover_child`): what the
/// old owner's child lists, put in its place by the new owner's, twice as if
/// it was once, taken back whole, and beside what was there already.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_project_arrives_with_its_conversations_and_can_be_taken_back() {
    use crate::server::operator::handover::{claude_folder, CLAUDE, EVENTS, PARCEL, PROJECT as FILES};
    const HANDOVER: &str = "33333333-3333-4333-8333-333333333333";
    const TALK: &str = "44444444-4444-4444-8444-444444444444";
    async fn pool(c: &Child) -> sqlx::SqlitePool {
        let db = crate::db::PaDb::new(c.data.join("ikenga.db"));
        db.ensure_pool().await.unwrap()
    }
    async fn count(p: &sqlx::SqlitePool, table: &str) -> i64 {
        let sql = format!("SELECT COUNT(*) FROM {table}");
        sqlx::query_scalar(&sql).fetch_one(p).await.unwrap()
    }

    let old = child().await;
    let p = pool(&old).await;
    let root = old.project.to_string_lossy().into_owned();
    for (id, project, cwd, external) in [
        (TALK, Some(PROJECT), format!("{root}/docs"), Some(SESSION)),
        // Without a project of its own, but in its folder.
        ("talk-two", None, root.clone(), Some("made-up-codex")),
        // Somewhere else, and in a folder that only begins the same.
        ("talk-other", None, format!("{root}-more"), None),
    ] {
        sqlx::query(
            "INSERT INTO chi_cache (run_id, engine_id, external_id, title, cwd, mode, status, \
               output_path, output_truncated, owner, started_at, last_seen_at, session_mode, \
               live_state, project_id) VALUES (?, 'claude-code', ?, 'A talk', ?, \
               'bypassPermissions', 'done', '/old', 0, 'conversation', '2026-10-01', \
               '2026-10-02', 'live', 'parked', ?)",
        )
        .bind(id)
        .bind(external)
        .bind(cwd)
        .bind(project)
        .execute(&p)
        .await
        .unwrap();
    }
    let tobi = PrincipalId::new_v7().to_string();
    let me = PrincipalId::new_v7().to_string();
    for (path, author) in [
        (format!("{root}/docs/brief.md"), None),
        (format!("{root}/docs/brief.md"), Some(me.as_str())),
        ("/elsewhere/a.md".to_string(), None),
    ] {
        sqlx::query(
            "INSERT INTO artifact_comments (artifact_path, selector, text, status, created_at, \
               author_principal_id) VALUES (?, 'body', 'hm', 'open', 1, ?)",
        )
        .bind(path)
        .bind(author)
        .execute(&p)
        .await
        .unwrap();
    }
    sqlx::raw_sql(&format!(
        "INSERT INTO studio_threads (id, folder_path, created_at, last_message_at) \
           VALUES ('th', '{root}/docs', 1, 2); \
         INSERT INTO studio_messages (thread_id, role, content_md, created_at) \
           VALUES ('th', 'user', 'hello', 1)"
    ))
    .execute(&p)
    .await
    .unwrap();

    let list = broker_call(&old, "handover_projects", json!({})).await;
    assert_eq!(list["data"]["projects"][0]["id"], PROJECT, "{list}");
    let rows = broker_call(&old, "handover_export", json!({ "projectId": PROJECT })).await;
    assert_eq!(rows["ok"], true, "{rows}");
    let rows = &rows["data"];
    let talks = rows["conversations"].as_array().unwrap().iter();
    let mut talks: Vec<_> = talks.map(|c| c["run_id"].as_str().unwrap()).collect();
    talks.sort_unstable();
    assert_eq!(talks, [TALK, "talk-two"]);
    assert_eq!(rows["comments"].as_array().unwrap().len(), 2);
    // Nobody but the broker asks for it.
    let args = json!({ "projectId": PROJECT });
    let got = call(&old, None, "handover_export", args).await;
    assert_ne!(got["ok"], true, "{got}");

    let new = child().await;
    let q = pool(&new).await;
    let home = new.home.clone();
    let to = home.join("proj");
    let parcel = home.join(format!("{PARCEL}{HANDOVER}"));
    let slug = claude_folder(&to);
    let talk = home.join(".claude/projects").join(&slug).join(format!("{SESSION}.jsonl"));
    let pack = || {
        write(&parcel.join(FILES).join("docs/brief.md"), "the brief");
        write(&parcel.join("rows.json"), &rows.to_string());
        write(&parcel.join(CLAUDE).join(&slug).join(format!("{SESSION}.jsonl")), "{}\n");
        write(
            &parcel.join(EVENTS).join(format!("{TALK}.events.ndjson")),
            &format!("{{\"session\":\"{TALK}\"}}\n{{\"path\":\"/x/session-files/{TALK}/a\"}}\n"),
        );
    };
    pack();
    let args = json!({ "id": HANDOVER, "root": to, "from": tobi, "me": me });
    for _ in 0..2 {
        let made = broker_call(&new, "handover_import", args.clone()).await;
        assert_eq!(made["ok"], true, "{made}");
        // It had a project of that id.
        assert_eq!(made["data"]["projectId"], format!("{PROJECT}-2"));
        assert_eq!((&made["data"]["goingOn"], &made["data"]["readOnly"]), (&json!(1), &json!(1)));
    }
    assert_eq!(count(&q, "projects WHERE id LIKE 'shared-proj%'").await, 2);
    assert_eq!(count(&q, "chi_cache").await, 2);
    assert!(to.join("docs/brief.md").is_file() && talk.is_file());
    let events = new.data.join(format!("chi-cache/{TALK}.events.ndjson"));
    assert!(events.is_file());
    let docs = to.join("docs").to_string_lossy().into_owned();
    let (cwd, mode, external): (String, String, Option<String>) =
        sqlx::query_as("SELECT cwd, mode, external_id FROM chi_cache WHERE run_id = ?")
            .bind(TALK)
            .fetch_one(&q)
            .await
            .unwrap();
    assert_eq!((cwd, mode.as_str(), external.as_deref()), (docs, "default", Some(SESSION)));
    // Whose comment it is, seen from here.
    let authors: Vec<Option<String>> =
        sqlx::query_scalar("SELECT author_principal_id FROM artifact_comments ORDER BY id")
            .fetch_all(&q)
            .await
            .unwrap();
    assert_eq!(authors, [Some(tobi.clone()), None]);
    let list = call(&new, None, "session_list", json!({})).await;
    assert!(list.to_string().contains(TALK), "{list}");

    let gone = broker_call(&new, "handover_forget", args.clone()).await;
    assert_eq!(gone["ok"], true, "{gone}");
    for table in ["chi_cache", "artifact_comments", "studio_threads", "studio_messages"] {
        assert_eq!(count(&q, table).await, 0, "{table}");
    }
    assert!(!to.exists() && !talk.exists() && !events.exists());
    assert!(parcel.join(FILES).join("docs/brief.md").is_file());

    // The same conversation is here already: it gets an id of its own.
    write(&events, "mine\n");
    std::fs::remove_dir_all(&parcel).unwrap();
    pack();
    let made = broker_call(&new, "handover_import", args.clone()).await;
    assert_eq!(made["ok"], true, "{made}");
    assert_eq!(std::fs::read_to_string(&events).unwrap(), "mine\n");
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT run_id FROM chi_cache WHERE external_id = ?")
            .bind(SESSION)
            .fetch_all(&q)
            .await
            .unwrap();
    assert!(ids.len() == 1 && ids[0] != TALK, "{ids:?}");
    let log = new.data.join(format!("chi-cache/{}.events.ndjson", ids[0]));
    let log = std::fs::read_to_string(log).unwrap();
    assert!(!log.contains(TALK) && log.matches(&ids[0]).count() == 2, "{log}");

    // A folder that is in the way is theirs, and stays.
    broker_call(&new, "handover_forget", args.clone()).await;
    write(&to.join("mine.txt"), "mine");
    let refused = broker_call(&new, "handover_import", args).await;
    assert!(refused["error"].as_str().unwrap().starts_with("conflict"), "{refused}");
    assert!(to.join("mine.txt").is_file());
    assert_eq!(count(&q, "chi_cache").await, 0);
}
