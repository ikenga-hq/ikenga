//! Ending somebody's access and giving it back (`access::people`), through
//! the whole broker router with its real access hooks. Ned is the owner of
//! the server, Tobi shares "site" with Nkem, and Tobi leaves. The children
//! are fakes; `server/tests/broker_t1.rs` does the same with real processes.

use std::sync::atomic::AtomicBool;

use super::*;
use crate::access::people::People;
use crate::access::share::OwnerCalls;
use crate::access::t1::{install, T1Access};
use crate::access::{AccessOptions, AccessStore};
use crate::server::operator::provision::{ReapOutcome, UidReaper};

/// Above any real host's ids.
const RANGE: (u32, u32) = (3_900_000_000, 3_900_000_050);

#[derive(Default)]
struct FakeReaper {
    fails: AtomicBool,
    killed: Mutex<Vec<PrincipalId>>,
}

impl UidReaper for FakeReaper {
    fn kill_all(&self, p: &Principal) -> anyhow::Result<ReapOutcome> {
        if self.fails.load(Ordering::SeqCst) {
            return Ok(ReapOutcome::Failed("it would not stop".into()));
        }
        self.killed.lock().unwrap().push(p.id);
        Ok(ReapOutcome::Killed)
    }
}

struct Town {
    _tmp: tempfile::TempDir,
    _etc: tempfile::TempDir,
    root: OperatorRoot,
    pool: SqlitePool,
    app: Router,
    state: Arc<BrokerState>,
    launcher: Arc<FakeLauncher>,
    reaper: Arc<FakeReaper>,
    prov: Provisioner,
    ned: PrincipalId,
    tobi: PrincipalId,
    nkem: PrincipalId,
}

impl Town {
    async fn new() -> Self {
        let (tmp, root) = test_support::temp_root();
        let (etc, _) = test_support::fake_etc(true);
        let pool = open_accounts(&root, Opener::Broker).await.unwrap();
        let store = AccessStore::attach_t1(pool.clone()).await.unwrap();
        let access = T1Access::new(store.clone(), pool.clone(), AccessOptions::default());
        let prov = Provisioner::for_tests(
            root.clone(),
            UidRange::new(RANGE.0, RANGE.1).unwrap(),
            etc.path(),
        );
        let mut ids = Vec::new();
        for (name, admin) in [("ned", true), ("tobi", false), ("nkem", false)] {
            let a = prov.create(&pool, name, PASSWORD, admin, None).await;
            ids.push(a.unwrap().principal_id);
        }
        let launcher = Arc::new(FakeLauncher::default());
        let verifier = tokio::task::spawn_blocking(LoginVerifier::new)
            .await
            .unwrap();
        let mut state =
            BrokerState::new(pool.clone(), Arc::new(verifier), launcher.clone()).unwrap();
        state.hooks = BrokerHooks::access(&install(&access, state.ws.clone()));
        let reaper = Arc::new(FakeReaper::default());
        let calls: Arc<dyn OwnerCalls> = Arc::new(proxy::ShareChildCalls::new(&state));
        let people = People {
            store,
            provisioner: prov.clone(),
            children: state.children.clone(),
            reaper: reaper.clone(),
            calls,
            pairing: access.pairing.clone(),
            turn: Default::default(),
        };
        assert!(access.people.set(Arc::new(people)).is_ok());
        let sessions = backend::open_session_store(&root).await.unwrap();
        let state = Arc::new(state);
        let app = router(
            state.clone(),
            sessions,
            &tmp.path().join("no-spa"),
            vec![],
            false,
            BrokerExtensions::default(),
        );
        let t = Self {
            _tmp: tmp,
            _etc: etc,
            root,
            pool,
            app,
            state,
            launcher,
            reaper,
            prov,
            ned: ids[0],
            tobi: ids[1],
            nkem: ids[2],
        };
        t.sql(&format!(
            "INSERT INTO shared_projects (project_key, owner_principal_id, project_id, \
               display_name, created_at, updated_at) VALUES \
               ('{0}/site', '{0}', 'site', 'Client website', 1, 1); \
             INSERT INTO project_members (project_key, member_principal_id, role, scope_kind, \
               added_by, added_at) VALUES ('{0}/site', '{1}', 'operator', 'project', '{0}', 1)",
            t.tobi, t.nkem
        ))
        .await;
        t
    }

    async fn sql(&self, sql: &str) {
        sqlx::raw_sql(sql).execute(&self.pool).await.unwrap();
    }

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql).fetch_one(&self.pool).await.unwrap()
    }

    async fn call(&self, cookie: &str, cmd: &str, args: Value) -> Value {
        let body = json!({ "cmd": cmd, "args": args });
        rpc(&self.app, Some(cookie), body).await.1
    }

    fn who(id: PrincipalId) -> Value {
        json!({ "principalId": id.to_string() })
    }

    /// The same, with Tobi's project open.
    async fn in_site(&self, cookie: &str, cmd: &str, args: Value) -> (StatusCode, Value) {
        let req = request("POST", "/api/rpc")
            .header("content-type", "application/json")
            .header("cookie", cookie)
            .header("x-ikenga-share", format!("{}/site", self.tobi))
            .body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
            .unwrap();
        let (status, _, body) = send(&self.app, req).await;
        (status, body)
    }

    /// The commands that reached a child of Tobi's.
    fn asked_of_tobi(&self) -> Vec<String> {
        let seen = self.launcher.seen.lock().unwrap();
        seen.iter()
            .filter(|s| s.principal == self.tobi)
            .flat_map(|s| s.requests.lock().unwrap().clone())
            .filter_map(|(_, _, body)| {
                serde_json::from_str::<Value>(&body).ok()?["cmd"]
                    .as_str()
                    .map(str::to_string)
            })
            .collect()
    }

    async fn person(&self, cookie: &str, name: &str) -> Value {
        let all = self.call(cookie, "access_people_list", json!({})).await;
        assert_eq!(all["ok"], true, "{all}");
        all["data"]["people"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["username"] == name)
            .cloned()
            .unwrap()
    }
}

#[tokio::test]
async fn ending_access_closes_everything_of_theirs_and_deletes_nothing() {
    let t = Town::new().await;
    let far = crate::access::share::now_ms() + 86_400_000;
    let (tobi, nkem) = (t.tobi, t.nkem);
    t.sql(&format!(
        "INSERT INTO devices (device_id, principal_id, kind, name, tier, paired_at, secret_sha256) \
           VALUES ('{0}', '{tobi}', 'paired', 'Pixel', 'full', 1, randomblob(32)); \
         INSERT INTO invites (invite_id, project_key, role, scope_kind, mode, invitee_label, \
           allow_new_account, token_sha256, issued_by, issued_at, expires_at) VALUES \
           ('{1}', '{tobi}/site', 'reviewer', 'project', 'email', 'a@example.com', 0, \
            randomblob(32), '{tobi}', 1, {far}), \
           ('{2}', '{nkem}/other', 'reviewer', 'project', 'email', 'b@example.com', 0, \
            randomblob(32), '{nkem}', 1, {far}); \
         INSERT INTO file_links (link_id, token_sha256, owner_principal_id, path, name, \
           preview_kind, mime, size_at_create, created_at, created_via) VALUES \
           ('{3}', randomblob(32), '{tobi}', '/h/r.pdf', 'r.pdf', 'pdf', 'application/pdf', 1, 1, \
            'session')",
        PrincipalId::new_v7(),
        PrincipalId::new_v7(),
        PrincipalId::new_v7(),
        PrincipalId::new_v7(),
    ))
    .await;
    let ned = login_cookie(&t.app, "ned").await;
    let phone = login_cookie(&t.app, "tobi").await;
    let laptop = login_cookie(&t.app, "tobi").await;
    t.call(&laptop, "session_list", json!({})).await;
    assert_eq!(t.state.children.running().await, [t.tobi]);

    // What the page says will happen.
    let before = t.person(&ned, "tobi").await;
    assert_eq!(before["state"], "on");
    assert_eq!(before["devices"], 1);
    assert_eq!(before["pendingInvites"], 1);
    assert_eq!(before["outsideLinks"], 1);
    let shared = json!([{ "projectId": "site", "name": "Client website", "people": ["nkem"] }]);
    assert_eq!(before["sharedProjects"], shared);

    let done = t.call(&ned, "access_people_end", Town::who(tobi)).await;
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["data"]["state"], "ended");
    assert_eq!(done["data"]["workStopped"], true);
    assert_eq!(done["data"]["endedBy"], "ned");
    assert_eq!(done["data"]["devices"], 0);
    assert_eq!(done["data"]["pendingInvites"], 0);

    // Out of both, and no way back in.
    for cookie in [&phone, &laptop] {
        assert_eq!(me(&t.app, cookie).await.0, StatusCode::UNAUTHORIZED);
    }
    let (status, _) = login(&t.app, "tobi", PASSWORD).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // Nothing of theirs runs.
    assert!(!t.state.children.running().await.contains(&tobi));
    assert_eq!(*t.reaper.killed.lock().unwrap(), [t.tobi]);
    // Somebody else's invite is still good.
    let open = "SELECT COUNT(*) FROM invites WHERE revoked_at IS NULL";
    assert_eq!(t.count(open).await, 1);
    // Nothing deleted: the account, the project, its people, the link.
    for (sql, n) in [
        ("SELECT COUNT(*) FROM accounts", 3),
        (
            "SELECT COUNT(*) FROM project_members WHERE removed_at IS NULL",
            1,
        ),
        ("SELECT COUNT(*) FROM shared_projects", 1),
        (
            "SELECT COUNT(*) FROM file_links WHERE revoked_at IS NULL",
            1,
        ),
        ("SELECT COUNT(*) FROM invites", 2),
    ] {
        assert_eq!(t.count(sql).await, n, "{sql}");
    }
    assert!(t.root.principal_home(t.tobi).is_dir());
    let said: (String, String, String) = sqlx::query_as(
        "SELECT principal_id, subject_principal_id, target FROM audit_events \
         WHERE kind = 'person.access_ended'",
    )
    .fetch_one(&t.pool)
    .await
    .unwrap();
    assert_eq!(said, (t.ned.to_string(), tobi.to_string(), "tobi".into()));
}

#[tokio::test]
async fn teammates_go_on_reading_and_nothing_else() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let nkem = login_cookie(&t.app, "nkem").await;
    let (_, before) = t.in_site(&nkem, "fs_write", json!({})).await;
    assert_eq!(before["ok"], true, "an Operator writes: {before}");
    let shares = t.call(&nkem, "access_shares_list", json!({})).await;
    assert_eq!(shares["data"][0]["readOnly"], false, "{shares}");

    let done = t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    assert_eq!(done["ok"], true, "{done}");
    let shares = t.call(&nkem, "access_shares_list", json!({})).await;
    assert_eq!(shares["data"][0]["readOnly"], true, "{shares}");
    t.launcher.seen.lock().unwrap().clear();

    let reads = [
        "fs_list",
        "fs_read",
        "session_list",
        "session_events",
        "comment_list",
        "changes_view",
    ];
    for cmd in reads {
        let (status, got) = t.in_site(&nkem, cmd, json!({})).await;
        assert_eq!(
            (status, &got["ok"]),
            (StatusCode::OK, &json!(true)),
            "{cmd}"
        );
    }
    // The child is told the same.
    let seen = t.launcher.seen_for(t.tobi);
    for (_, headers, _) in seen.requests.lock().unwrap().iter() {
        assert_eq!(headers["x-ikenga-caps"], "files,sessions");
    }
    for cmd in [
        "fs_write",
        "comment_create",
        "comment_delete",
        "session_create",
        "session_prompt",
        "chi_run",
        "actions_write",
        "settings_write_field",
        "changes_commit",
        "pa_actions_list",
        "pa_actions_commit",
        "permission_decide",
        "pty_spawn",
        "secrets_get",
        "access_invite_issue",
        "a_command_nobody_has_looked_at",
    ] {
        let (_, got) = t
            .in_site(&nkem, cmd, json!({ "projectId": "site", "id": 1 }))
            .await;
        assert_ne!(got["ok"], true, "{cmd}: {got}");
    }
    assert_eq!(t.asked_of_tobi(), reads, "nothing else reached it");

    // An account turned off any other way stays closed to everybody.
    t.sql(&format!(
        "UPDATE accounts SET disabled_at = disabled_at - 5 WHERE principal_id = '{}'",
        t.tobi
    ))
    .await;
    let (_, got) = t.in_site(&nkem, "fs_list", json!({})).await;
    assert_ne!(got["ok"], true, "{got}");
    assert_eq!(t.person(&ned, "tobi").await["state"], "off");
    for cmd in ["access_people_end", "access_people_restore"] {
        let got = t.call(&ned, cmd, Town::who(t.tobi)).await;
        assert!(got["error"].as_str().unwrap().starts_with("conflict"));
    }
}

#[tokio::test]
async fn open_sockets_close_and_a_teammate_comes_back_to_read() {
    let t = Town::new().await;
    let addr = serve(t.app.clone()).await;
    let ned = login_cookie(&t.app, "ned").await;
    let tobi = login_cookie(&t.app, "tobi").await;
    let nkem = login_cookie(&t.app, "nkem").await;
    let site = format!("/ws/chat/c1?share={}/site", t.tobi);
    let mut terminal = ws_connect(addr, "/ws/pty/p1", &tobi).await.unwrap();
    let mut reading = ws_connect(addr, &site, &nkem).await.unwrap();

    let done = t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    assert_eq!(done["ok"], true, "{done}");
    let soon = Duration::from_secs(5);
    assert!(close_code(&mut terminal, soon).await.is_some());
    assert!(close_code(&mut reading, soon).await.is_some());
    assert!(ws_connect(addr, "/ws/pty/p1", &tobi).await.is_err());

    let mut again = ws_connect(addr, &site, &nkem).await.unwrap();
    // Sending into the conversation is answered by the refusal, not the child.
    let prompt = json!({ "type": "prompt", "text": "go on" }).to_string();
    again
        .send(tungstenite::Message::Text(prompt.into()))
        .await
        .unwrap();
    let answer = tokio::time::timeout(soon, again.next()).await.unwrap();
    let answer = answer.unwrap().unwrap().into_text().unwrap();
    let answer: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(answer["missing"], json!(["dispatch"]), "{answer}");
}

#[tokio::test]
async fn only_the_owner_and_never_for_themselves() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let nkem = login_cookie(&t.app, "nkem").await;
    for cmd in [
        "access_people_list",
        "access_people_end",
        "access_people_restore",
    ] {
        let got = t.call(&nkem, cmd, Town::who(t.tobi)).await;
        assert!(
            got["error"].as_str().unwrap().starts_with("forbidden"),
            "{cmd}: {got}"
        );
        // Nor through a project somebody shares.
        t.sql(&format!(
            "INSERT OR IGNORE INTO project_members (project_key, member_principal_id, role, \
               scope_kind, added_by, added_at) VALUES ('{0}/site', '{1}', 'operator', 'project', \
               '{0}', 1)",
            t.tobi, t.ned
        ))
        .await;
        let (_, got) = t.in_site(&ned, cmd, Town::who(t.tobi)).await;
        assert_ne!(got["ok"], true, "{cmd}: {got}");
        // Nor without signing in.
        let body = json!({ "cmd": cmd, "args": Town::who(t.tobi) });
        assert_eq!(rpc(&t.app, None, body).await.0, StatusCode::UNAUTHORIZED);
    }
    let own = t.call(&ned, "access_people_end", Town::who(t.ned)).await;
    assert_eq!(own["ok"], false, "{own}");
    assert!(own["error"].as_str().unwrap().contains("your own access"));
    let nobody = Town::who(PrincipalId::new_v7());
    let got = t.call(&ned, "access_people_end", nobody).await;
    assert!(got["error"].as_str().unwrap().starts_with("not_found"));
    let off = "SELECT COUNT(*) FROM accounts WHERE disabled_at IS NOT NULL";
    assert_eq!(t.count(off).await, 0);
}

/// Two owners press at the same moment: one of them is left.
#[tokio::test]
async fn two_owners_cannot_end_each_other() {
    let t = Town::new().await;
    t.sql(&format!(
        "UPDATE accounts SET is_admin = 1 WHERE principal_id = '{}'",
        t.nkem
    ))
    .await;
    let ned = login_cookie(&t.app, "ned").await;
    let nkem = login_cookie(&t.app, "nkem").await;
    tokio::join!(
        t.call(&ned, "access_people_end", Town::who(t.nkem)),
        t.call(&nkem, "access_people_end", Town::who(t.ned)),
    );
    let left = "SELECT COUNT(*) FROM accounts WHERE is_admin = 1 AND disabled_at IS NULL";
    assert_eq!(t.count(left).await, 1);
}

#[tokio::test]
async fn what_would_not_stop_is_said_and_tried_again() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.reaper.fails.store(true, Ordering::SeqCst);
    let done = t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    assert_eq!(done["data"]["state"], "ended", "{done}");
    assert_eq!(done["data"]["workStopped"], false);
    assert_eq!(t.person(&ned, "tobi").await["workStopped"], false);

    t.reaper.fails.store(false, Ordering::SeqCst);
    let again = t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    assert_eq!(again["data"]["workStopped"], true, "{again}");
    let ended = "SELECT COUNT(*) FROM audit_events WHERE kind = 'person.access_ended'";
    assert_eq!(t.count(ended).await, 1, "one ending");
}

#[tokio::test]
async fn coming_back_opens_the_account_again() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let nkem = login_cookie(&t.app, "nkem").await;
    let old = login_cookie(&t.app, "tobi").await;
    t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    t.in_site(&nkem, "fs_list", json!({})).await;
    assert!(t.state.children.running().await.contains(&t.tobi));

    let back = t
        .call(&ned, "access_people_restore", Town::who(t.tobi))
        .await;
    assert_eq!(back["ok"], true, "{back}");
    assert_eq!(back["data"]["state"], "on");
    assert!(
        !t.state.children.running().await.contains(&t.tobi),
        "the reading child made way"
    );
    assert_eq!(me(&t.app, &old).await.0, StatusCode::UNAUTHORIZED);
    let cookie = login_cookie(&t.app, "tobi").await;
    let own = t.call(&cookie, "fs_write", json!({})).await;
    assert_eq!(own["ok"], true, "{own}");
    let (_, got) = t.in_site(&nkem, "fs_write", json!({})).await;
    assert_eq!(got["ok"], true, "{got}");
    let twice = t
        .call(&ned, "access_people_restore", Town::who(t.tobi))
        .await;
    assert!(twice["error"].as_str().unwrap().starts_with("conflict"));

    // Turned off on the server later: that is not an ending from here.
    let reaper = FakeReaper::default();
    t.prov.disable(&t.pool, "tobi", &reaper).await.unwrap();
    assert_eq!(t.person(&ned, "tobi").await["state"], "off");
}

#[tokio::test]
async fn a_child_is_kept_only_while_it_fits_its_account() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let mut conn = t.pool.acquire().await.unwrap();
    assert!(child_fits(&mut conn, t.tobi, false).await.unwrap());
    assert!(!child_fits(&mut conn, t.tobi, true).await.unwrap());
    t.call(&ned, "access_people_end", Town::who(t.tobi)).await;
    assert!(!child_fits(&mut conn, t.tobi, false).await.unwrap());
    assert!(child_fits(&mut conn, t.tobi, true).await.unwrap());
    t.sql("DELETE FROM ended_access").await;
    assert!(!child_fits(&mut conn, t.tobi, true).await.unwrap());
}
