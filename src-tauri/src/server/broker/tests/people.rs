//! Ending somebody's access and giving it back (`access::people`), through
//! the whole broker router with its real access hooks. Ned is the owner of
//! the server, Tobi shares "site" with Nkem, and Tobi leaves. The children
//! are fakes; `server/tests/broker_t1.rs` does the same with real processes.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use super::*;
use crate::access::people::People;
use crate::access::share::OwnerCalls;
use crate::access::t1::{install, T1Access};
use crate::access::{AccessOptions, AccessStore};
use crate::server::operator::leaving::{Owners, Places};
use crate::server::operator::provision::{ReapOutcome, UidReaper};

const NEW_PASSWORD: &str = "a made-up new one";

/// Above any real host's ids.
const RANGE: (u32, u32) = (3_900_000_000, 3_900_000_050);

#[derive(Default)]
pub(super) struct FakeReaper {
    pub(super) fails: AtomicBool,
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

pub(super) struct Town {
    pub(super) _tmp: tempfile::TempDir,
    pub(super) _etc: tempfile::TempDir,
    pub(super) root: OperatorRoot,
    pub(super) pool: SqlitePool,
    pub(super) app: Router,
    pub(super) state: Arc<BrokerState>,
    pub(super) launcher: Arc<FakeLauncher>,
    pub(super) reaper: Arc<FakeReaper>,
    pub(super) prov: Provisioner,
    pub(super) people: Arc<People>,
    pub(super) given_keys: PathBuf,
    pub(super) ned: PrincipalId,
    pub(super) tobi: PrincipalId,
    pub(super) nkem: PrincipalId,
}

impl Town {
    pub(super) async fn new() -> Self {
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
        let given_keys = tmp.path().join("given");
        std::fs::create_dir(&given_keys).unwrap();
        let people = Arc::new(People {
            store,
            provisioner: prov.clone(),
            children: state.children.clone(),
            reaper: reaper.clone(),
            calls,
            pairing: access.pairing.clone(),
            places: Places {
                root: root.clone(),
                given_keys: given_keys.clone(),
                owners: Owners::Any,
            },
            everyone_keys: || vec!["RESEND_API_KEY".into(), "ANTHROPIC_API_KEY".into()],
            turn: Default::default(),
            desk: Default::default(),
        });
        assert!(access.people.set(people.clone()).is_ok());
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
            people,
            given_keys,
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

    pub(super) async fn sql(&self, sql: &str) {
        sqlx::raw_sql(sql).execute(&self.pool).await.unwrap();
    }

    pub(super) async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql).fetch_one(&self.pool).await.unwrap()
    }

    pub(super) async fn call(&self, cookie: &str, cmd: &str, args: Value) -> Value {
        let body = json!({ "cmd": cmd, "args": args });
        rpc(&self.app, Some(cookie), body).await.1
    }

    pub(super) fn who(id: PrincipalId) -> Value {
        json!({ "principalId": id.to_string() })
    }

    pub(super) async fn end(&self, cookie: &str) -> Value {
        self.call(cookie, "access_people_end", Self::who(self.tobi))
            .await
    }

    pub(super) async fn restore(&self, cookie: &str, password: &str) -> Value {
        let args = json!({ "principalId": self.tobi.to_string(), "password": password });
        self.call(cookie, "access_people_restore", args).await
    }

    /// A file in Tobi's home folder.
    pub(super) fn put(&self, path: &str, text: &str) -> PathBuf {
        let path = self.root.principal_home(self.tobi).join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    }

    /// The same, with Tobi's project open.
    pub(super) async fn in_site(
        &self,
        cookie: &str,
        cmd: &str,
        args: Value,
    ) -> (StatusCode, Value) {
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
    pub(super) fn asked_of_tobi(&self) -> Vec<String> {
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

    pub(super) async fn person(&self, cookie: &str, name: &str) -> Value {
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

async fn signed_in(t: &Town, password: &str) -> String {
    let (status, headers) = login(&t.app, "tobi", password).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    session_cookie(&headers).unwrap()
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
    assert_eq!(done["data"]["outsideLinks"], 0);
    assert_eq!(done["data"]["pausedLinks"], 1);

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
            "SELECT COUNT(*) FROM file_links WHERE revoked_at IS NULL AND paused_at IS NOT NULL",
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

    let done = t.end(&ned).await;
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
    for got in [t.end(&ned).await, t.restore(&ned, NEW_PASSWORD).await] {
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

    let done = t.end(&ned).await;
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
        "access_people_leaving",
        "access_people_files",
        "access_people_files_delete",
        "access_people_files_keep",
        "access_people_handover",
        "access_people_handover_cancel",
        "access_people_handover_keep",
        "access_people_handover_look",
        "access_people_handover_start",
        "access_people_leaving_add",
        "access_people_leaving_answer",
        "access_people_leaving_remove",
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
    let done = t.end(&ned).await;
    assert_eq!(done["data"]["state"], "ended", "{done}");
    assert_eq!(done["data"]["workStopped"], false);
    assert_eq!(t.person(&ned, "tobi").await["workStopped"], false);

    t.reaper.fails.store(false, Ordering::SeqCst);
    let again = t.end(&ned).await;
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
    t.end(&ned).await;
    t.in_site(&nkem, "fs_list", json!({})).await;
    assert!(t.state.children.running().await.contains(&t.tobi));

    // Only with a password that is good enough, and nothing changes without.
    for bad in ["", "short"] {
        let got = t.restore(&ned, bad).await;
        let why = got["error"].as_str().unwrap();
        assert!(why.starts_with("invalid_request"), "{got}");
        assert!(why.contains("at least 12 characters"), "{got}");
        assert_eq!(t.person(&ned, "tobi").await["state"], "ended");
    }
    let back = t.restore(&ned, NEW_PASSWORD).await;
    assert_eq!(back["ok"], true, "{back}");
    assert_eq!(back["data"]["state"], "on");
    assert!(
        !t.state.children.running().await.contains(&t.tobi),
        "the reading child made way"
    );
    assert_eq!(me(&t.app, &old).await.0, StatusCode::UNAUTHORIZED);
    // The old password is gone for good; the new one is nowhere to be read.
    let (status, _) = login(&t.app, "tobi", PASSWORD).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let cookie = signed_in(&t, NEW_PASSWORD).await;
    let logged: Vec<String> = sqlx::query_scalar("SELECT detail FROM audit_events")
        .fetch_all(&t.pool)
        .await
        .unwrap();
    assert!(!back.to_string().contains(NEW_PASSWORD));
    assert!(logged.iter().all(|d| !d.contains(NEW_PASSWORD)));
    let own = t.call(&cookie, "fs_write", json!({})).await;
    assert_eq!(own["ok"], true, "{own}");
    let (_, got) = t.in_site(&nkem, "fs_write", json!({})).await;
    assert_eq!(got["ok"], true, "{got}");
    let twice = t.restore(&ned, NEW_PASSWORD).await;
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
    t.end(&ned).await;
    assert!(!child_fits(&mut conn, t.tobi, false).await.unwrap());
    assert!(child_fits(&mut conn, t.tobi, true).await.unwrap());
    t.sql("DELETE FROM ended_access").await;
    assert!(!child_fits(&mut conn, t.tobi, true).await.unwrap());
}

/// Even if the account is turned on again on the server itself.
#[tokio::test]
async fn the_old_password_is_gone_with_the_ending() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.end(&ned).await;
    let kept = "SELECT COUNT(*) FROM accounts WHERE username = 'tobi' AND password_phc IS NOT NULL";
    assert_eq!(t.count(kept).await, 0);
    t.prov.enable(&t.pool, "tobi").await.unwrap();
    let (status, _) = login(&t.app, "tobi", PASSWORD).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn their_keys_and_sign_ins_go_once_everything_has_stopped() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let sign_in = t.put(".claude/.credentials.json", "made-up");
    let talk = t.put(".claude/projects/site/talk.jsonl", "hello");
    let secrets = t.root.principal_data(t.tobi).join("secrets");
    std::fs::create_dir_all(&secrets).unwrap();
    std::fs::write(secrets.join("values.json"), r#"{"entries":{"A":"x"}}"#).unwrap();
    std::fs::write(secrets.join("envelope.json"), "{}").unwrap();
    let given = |name: &str| t.given_keys.join(format!("{name}.env"));
    std::fs::write(given("ik-tobi"), "ONE=made-up\nTWO=made-up\n").unwrap();
    std::fs::write(given("ik-nkem"), "ONE=made-up\n").unwrap();

    // While something of theirs may still run, it could write them again.
    t.reaper.fails.store(true, Ordering::SeqCst);
    let done = t.end(&ned).await;
    assert_eq!(done["data"]["keysRemoved"], false, "{done}");
    assert_eq!(done["data"]["agentsOff"], false, "{done}");
    assert!(sign_in.exists() && given("ik-tobi").exists());

    t.reaper.fails.store(false, Ordering::SeqCst);
    let done = t.end(&ned).await;
    assert_eq!(done["data"]["keysRemoved"], true, "{done}");
    let removed = json!({ "savedKeys": 1, "givenKeys": 2, "signIns": ["Claude"] });
    assert_eq!(done["data"]["removed"], removed);
    assert!(!sign_in.exists() && !given("ik-tobi").exists());
    assert_eq!(std::fs::read_dir(&secrets).unwrap().count(), 0);
    assert!(talk.exists() && given("ik-nkem").exists());
    let said: String =
        sqlx::query_scalar("SELECT detail FROM audit_events WHERE kind = 'person.keys_removed'")
            .fetch_one(&t.pool)
            .await
            .unwrap();
    assert!(
        said.contains("\"givenKeys\":2") && !said.contains("made-up"),
        "{said}"
    );
}

/// Each part is told on its own, and only what is left is still open.
#[tokio::test]
async fn a_part_that_failed_is_named_and_tried_again() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let away = t.root.root().join("away");
    std::fs::create_dir(&away).unwrap();
    std::fs::write(away.join("auth.json"), "not theirs").unwrap();
    let home = t.root.principal_home(t.tobi);
    std::os::unix::fs::symlink(&away, home.join(".codex")).unwrap();
    t.put(".claude/.credentials.json", "made-up");
    let jobs = t.put(".atelier/skill-agent-ops/jobs.json", "not a list");

    let done = t.end(&ned).await;
    let d = &done["data"];
    assert_eq!(d["state"], "ended", "{done}");
    assert_eq!(d["workStopped"], true);
    assert_eq!(d["keysRemoved"], false);
    assert_eq!(d["removed"]["signIns"], json!(["Claude"]));
    assert_eq!(d["agentsOff"], false);
    assert_eq!(
        std::fs::read_to_string(away.join("auth.json")).unwrap(),
        "not theirs"
    );

    // Not back before their agents are sure to stay off.
    let got = t.restore(&ned, NEW_PASSWORD).await;
    assert!(got["error"].as_str().unwrap().contains("scheduled agents"));
    assert_eq!(t.person(&ned, "tobi").await["state"], "ended");

    // The next start tries what is left.
    std::fs::write(&jobs, r#"[{"id":"nightly","command":"go"}]"#).unwrap();
    t.people.finish().await.unwrap();
    let now = t.person(&ned, "tobi").await;
    assert_eq!(
        (&now["agentsOff"], &now["agents"]),
        (&json!(true), &json!(1))
    );
    assert_eq!(now["keysRemoved"], false);
    std::fs::remove_file(home.join(".codex")).unwrap();
    t.put(".codex/auth.json", "made-up");
    let now = t.end(&ned).await;
    assert_eq!(now["data"]["keysRemoved"], true, "{now}");
    assert_eq!(
        now["data"]["removed"]["signIns"],
        json!(["Claude", "Codex"])
    );
    assert_eq!(now["data"]["agents"], 1);

    // Back, and still off.
    assert_eq!(t.restore(&ned, NEW_PASSWORD).await["data"]["state"], "on");
    let jobs: Value = serde_json::from_slice(&std::fs::read(&jobs).unwrap()).unwrap();
    assert_eq!(jobs[0]["enabled"], false);
}

#[tokio::test]
async fn what_was_shared_with_them_and_their_say_over_the_server_do_not_come_back() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.sql(&format!(
        "INSERT INTO project_members (project_key, member_principal_id, role, scope_kind, \
           added_by, added_at) VALUES ('{0}/mail', '{1}', 'operator', 'project', '{0}', 1); \
         UPDATE accounts SET is_admin = 1 WHERE principal_id = '{1}'",
        t.nkem, t.tobi
    ))
    .await;
    let tobi = login_cookie(&t.app, "tobi").await;
    let shares = t.call(&tobi, "access_shares_list", json!({})).await;
    assert_eq!(shares["data"].as_array().unwrap().len(), 1, "{shares}");

    t.end(&ned).await;
    let theirs = format!(
        "SELECT COUNT(*) FROM project_members WHERE member_principal_id = '{}' \
         AND removed_at IS NULL",
        t.tobi
    );
    assert_eq!(t.count(&theirs).await, 0);
    let said = "SELECT COUNT(*) FROM audit_events WHERE kind = 'member.removed'";
    assert_eq!(t.count(said).await, 1);

    let back = t.restore(&ned, NEW_PASSWORD).await;
    assert_eq!(back["data"]["isAdmin"], false, "{back}");
    let tobi = signed_in(&t, NEW_PASSWORD).await;
    let shares = t.call(&tobi, "access_shares_list", json!({})).await;
    assert_eq!(shares["data"], json!([]));
    let got = t.call(&tobi, "access_people_list", json!({})).await;
    assert_ne!(got["ok"], true, "{got}");
}

#[tokio::test]
async fn nothing_can_be_spent_for_them_while_they_are_away() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let limit = json!({ "scope": "person", "subject_id": t.tobi.to_string(),
        "limit": { "kind": "amount", "usd": 25.0 } });
    let set = t.call(&ned, "spending_set_limit", limit).await;
    assert_eq!(set["ok"], true, "{set}");
    t.sql(&format!(
        "INSERT INTO spending_requests (request_id, scope, subject_id, subject_name, \
           principal_id, month, allowed, limit_amount, session_id, asked_at) VALUES \
           ('r1', 'person', '{0}', 'tobi', '{0}', '2026-01', 1, 1, 's', 1); \
         INSERT INTO spending_runs (principal_id, run_id, month, billing, agent_id, engine, \
           provider, session_id, amount, basis, at_ms) VALUES \
           ('{0}', 'r', strftime('%Y-%m', 'now', 'localtime'), 'key', '', 'claude-code', \
            'anthropic', 's', 5000000, 'reported', 1)",
        t.tobi
    ))
    .await;
    let line = |all: Value| {
        let people = all["data"]["people"].as_array().unwrap().clone();
        let mut lines = people.into_iter().filter(|p| p["name"] == "tobi");
        lines.next().unwrap_or_else(|| panic!("{all}"))
    };
    let reserve = || async {
        let batch = json!({ "from": "p", "shown": 0, "messages": [
            { "id": 1, "say": "reserve", "run": "x", "session": "s", "agent": null }] });
        let batch = serde_json::from_value(batch).unwrap();
        let reader = crate::access::spending::Reader::Server;
        let who = t.tobi.to_string();
        let out = crate::access::spending::handle(&t.people.store, &who, reader, &batch).await;
        serde_json::to_value(out.unwrap()).unwrap()
    };

    t.end(&ned).await;
    let all = t.call(&ned, "spending_overview", json!({})).await;
    assert_eq!(all["data"]["requests"], json!([]), "nobody is waiting");
    let tobi = line(all);
    assert_eq!(
        (&tobi["limit_usd"], &tobi["state"]),
        (&json!(0.0), &json!("reached"))
    );
    assert_eq!(tobi["limit_source"], "ended");
    let said = reserve().await.to_string();
    assert!(said.contains("has ended"), "{said}");
    let asked = "SELECT COUNT(*) FROM spending_requests WHERE answered_at IS NULL";
    assert_eq!(t.count(asked).await, 0, "and nobody is asked for more");

    // The limit they had is still theirs.
    t.restore(&ned, NEW_PASSWORD).await;
    let tobi = line(t.call(&ned, "spending_overview", json!({})).await);
    assert_eq!(
        (&tobi["limit_usd"], &tobi["state"]),
        (&json!(25.0), &json!("ok"))
    );
    assert!(!reserve().await.to_string().contains("has ended"));
}

#[tokio::test]
async fn the_shared_ai_keys_are_not_theirs_again_when_they_come_back() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    // One whose id only begins the same is somebody else.
    t.sql(&format!(
        "INSERT INTO ai_key_users (provider, scope, subject_id) VALUES \
           ('anthropic', 'person', '{0}'), ('openai', 'person', '{0}'), \
           ('openrouter', 'agent', '{0}/seat-1'), ('openai', 'person', '{0}x'), \
           ('anthropic', 'agent', '{0}x/seat-1')",
        t.tobi
    ))
    .await;
    t.end(&ned).await;
    t.restore(&ned, NEW_PASSWORD).await;
    let left = "SELECT COUNT(*) FROM ai_key_users";
    assert_eq!(t.count(left).await, 2);
    let theirs = format!("{left} WHERE subject_id IN ('{0}', '{0}/seat-1')", t.tobi);
    assert_eq!(t.count(&theirs).await, 0);
}

// ─── what is left to do ─────────────────────────────────────────────────────

/// `kind`, `name` and `answer` of every line.
fn lines(got: &Value) -> Vec<(String, String, Option<String>)> {
    let text = |v: &Value| v.as_str().map(str::to_string);
    let items = got["data"]["list"]["items"].as_array();
    items
        .unwrap_or_else(|| panic!("{got}"))
        .iter()
        .map(|i| {
            let (kind, name) = (text(&i["kind"]).unwrap(), text(&i["name"]).unwrap());
            (kind, name, text(&i["answer"]))
        })
        .collect()
}

impl Town {
    async fn left(&self, cookie: &str, cmd: &str, more: Value) -> Value {
        let mut args = Self::who(self.tobi);
        args.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        self.call(cookie, &format!("access_people_leaving{cmd}"), args)
            .await
    }
}

#[tokio::test]
async fn the_list_has_the_keys_they_could_see_and_never_a_value() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    let early = t.left(&ned, "", json!({})).await;
    assert!(early["error"].as_str().unwrap().starts_with("conflict"));
    let tobi: String = sqlx::query_scalar("SELECT unix_name FROM accounts WHERE username = 'tobi'")
        .fetch_one(&t.pool)
        .await
        .unwrap();
    let file = t.given_keys.join(format!("{tobi}.env"));
    std::fs::write(
        &file,
        "GITHUB_TOKEN=made-up-value-1\nMAPS_KEY=made-up-value-2\n",
    )
    .unwrap();

    let done = t.end(&ned).await;
    assert_eq!(done["data"]["removed"]["givenKeys"], 2, "{done}");
    assert!(!file.exists());
    let count = json!({ "total": 8, "left": 8 });
    assert_eq!(done["data"]["leaving"], count);
    assert_eq!(t.person(&ned, "tobi").await["leaving"], count);
    assert_eq!(t.person(&ned, "nkem").await["leaving"], Value::Null);

    let got = t.left(&ned, "", json!({})).await;
    assert_eq!(got["data"]["person"]["username"], "tobi");
    assert_eq!(got["data"]["list"]["keysKnown"], true);
    let line = |kind: &str, name: &str| (kind.to_string(), name.to_string(), None);
    assert_eq!(
        lines(&got),
        [
            line("everyone", "ANTHROPIC_API_KEY"),
            line("account", "GITHUB_TOKEN"),
            line("everyone", "RESEND_API_KEY"),
            line("account", "MAPS_KEY"),
            line("service", "github"),
            line("service", "claude"),
            line("service", "openai"),
            line("service", "openrouter"),
        ]
    );
    assert!(!got.to_string().contains("made-up-value"));

    // Trying the ending again changes nothing on it.
    t.end(&ned).await;
    assert_eq!(lines(&t.left(&ned, "", json!({})).await).len(), 8);
}

#[tokio::test]
async fn an_answer_is_kept_with_who_gave_it_and_can_be_taken_back() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.end(&ned).await;
    let key =
        |answer: Value| json!({ "kind": "everyone", "name": "RESEND_API_KEY", "answer": answer });
    let got = t.left(&ned, "_answer", key(json!("done"))).await;
    assert_eq!(got["data"]["person"]["leaving"]["left"], 5, "{got}");
    let items = got["data"]["list"]["items"].as_array().unwrap();
    let item = items
        .iter()
        .find(|i| i["name"] == "RESEND_API_KEY")
        .unwrap();
    assert_eq!(item["answer"], "done");
    assert_eq!(item["answeredBy"], "ned");
    assert!(item["answeredAt"].is_i64());
    // The same again is not another entry in the log.
    t.left(&ned, "_answer", key(json!("done"))).await;
    let got = t.left(&ned, "_answer", key(Value::Null)).await;
    assert_eq!(got["data"]["person"]["leaving"]["left"], 6, "{got}");
    let said: Vec<(String, String)> = sqlx::query_as(
        "SELECT target, json_extract(detail, '$.answer') FROM audit_events \
         WHERE kind = 'person.leaving_answered' ORDER BY seq",
    )
    .fetch_all(&t.pool)
    .await
    .unwrap();
    let line = |answer: &str| ("RESEND_API_KEY".to_string(), answer.to_string());
    assert_eq!(said, [line("done"), line("open")]);

    for bad in [
        json!({ "kind": "everyone", "name": "RESEND_API_KEY", "answer": "maybe" }),
        json!({ "kind": "other", "name": "RESEND_API_KEY", "answer": "done" }),
        json!({ "kind": "everyone", "name": "NOT_THERE", "answer": "done" }),
        json!({ "kind": "everyone", "answer": "done" }),
    ] {
        let got = t.left(&ned, "_answer", bad.clone()).await;
        assert_eq!(got["ok"], false, "{bad}");
    }
    assert_eq!(t.person(&ned, "tobi").await["leaving"]["left"], 6);
}

#[tokio::test]
async fn a_place_of_the_owners_own_is_there_the_next_time() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.end(&ned).await;
    for name in ["  Figma  ", "The office door"] {
        let got = t.left(&ned, "_add", json!({ "name": name })).await;
        assert_eq!(got["ok"], true, "{got}");
    }
    let twice = t.left(&ned, "_add", json!({ "name": "figma" })).await;
    assert!(twice["error"].as_str().unwrap().starts_with("conflict"));
    for bad in ["", "  ", "two\nlines", &"x".repeat(81)] {
        let got = t.left(&ned, "_add", json!({ "name": bad })).await;
        let why = got["error"].as_str().unwrap();
        assert!(why.starts_with("invalid_request"), "{bad:?}: {got}");
    }
    let got = t
        .left(&ned, "_remove", json!({ "name": "The office door" }))
        .await;
    let own = |got: &Value| -> Vec<String> {
        let of = lines(got).into_iter().filter(|l| l.0 == "own");
        of.map(|l| l.1).collect()
    };
    assert_eq!(own(&got), ["Figma"]);
    // Only a place of their own can go.
    let got = t.left(&ned, "_remove", json!({ "name": "github" })).await;
    assert!(got["error"].as_str().unwrap().starts_with("not_found"));

    // The next one who leaves.
    let nkem = Town::who(t.nkem);
    t.call(&ned, "access_people_end", nkem.clone()).await;
    let got = t.call(&ned, "access_people_leaving", nkem).await;
    assert_eq!(own(&got), ["Figma"]);
}

#[tokio::test]
async fn coming_back_takes_the_list_away_and_leaving_again_starts_over() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    t.end(&ned).await;
    let github = json!({ "kind": "service", "name": "github", "answer": "done" });
    t.left(&ned, "_answer", github.clone()).await;
    let back = t.restore(&ned, NEW_PASSWORD).await;
    assert_eq!(back["data"]["leaving"], Value::Null, "{back}");
    let n = "SELECT COUNT(*) FROM leaving_items";
    assert_eq!(t.count(n).await, 0);
    let got = t.left(&ned, "_answer", github).await;
    assert!(got["error"].as_str().unwrap().starts_with("conflict"));

    let again = t.end(&ned).await;
    assert_eq!(again["data"]["leaving"], json!({ "total": 6, "left": 6 }));
}

/// A file of keys that can't be read is said, not passed over.
#[tokio::test]
async fn keys_that_cannot_be_read_are_said_to_be_unknown() {
    let t = Town::new().await;
    let ned = login_cookie(&t.app, "ned").await;
    std::fs::remove_dir(&t.given_keys).unwrap();
    std::os::unix::fs::symlink(t.root.principal_home(t.nkem), &t.given_keys).unwrap();
    t.end(&ned).await;
    let got = t.left(&ned, "", json!({})).await;
    assert_eq!(got["data"]["list"]["keysKnown"], false, "{got}");
}
