use super::super::caps::Tier;
use super::super::policy::tests::{session, t1_store};
use super::super::rpc::PrincipalInfo;
use super::super::sockets::Registry;
use super::super::store::StoreTier;
use super::*;
use crate::executor::PrincipalId;

const NOW: i64 = 1_800_000_000_000;

/// Made-up facts, and what was asked of them.
#[derive(Default)]
struct Fake {
    everyone: Vec<String>,
    accounts: Vec<AccountKeys>,
    parts: HashMap<String, Part>,
    asked: Mutex<Vec<(Vec<String>, Option<String>)>>,
    listed: Mutex<Vec<Option<String>>>,
}

impl Facts for Fake {
    fn everyone(&self) -> Vec<String> {
        self.everyone.clone()
    }
    fn accounts(&self, only: Option<String>) -> BoxFuture<'_, Vec<AccountKeys>> {
        self.listed.lock().unwrap().push(only.clone());
        let found = self.accounts.iter().cloned();
        let found = found
            .filter(|a| only.as_ref().is_none_or(|o| *o == a.person_id))
            .collect();
        Box::pin(async move { found })
    }
    fn parts(&self, who: Vec<String>, own: Option<String>) -> BoxFuture<'_, Vec<(String, Part)>> {
        let found = who.iter().filter_map(|id| {
            let mut part = self.parts.get(id)?.clone();
            if own.as_ref() != Some(id) {
                part.own = None;
            }
            Some((id.clone(), part))
        });
        let found = found.collect();
        self.asked.lock().unwrap().push((who, own));
        Box::pin(async move { found })
    }
}

fn agent(name: &str, projects: usize) -> AgentAccess {
    AgentAccess {
        name: name.into(),
        projects,
    }
}

fn strings(of: &[&str]) -> Vec<String> {
    of.iter().map(|s| s.to_string()).collect()
}

struct Server {
    store: AccessStore,
    sockets: std::sync::Arc<Registry>,
    ned: PrincipalId,
    maya: PrincipalId,
    tunde: PrincipalId,
    facts: Fake,
}

/// Ned is the administrator. Ned's and Maya's parts run; Tunde's doesn't.
async fn server() -> Server {
    let store = t1_store().await;
    sqlx::query("ALTER TABLE accounts ADD COLUMN disabled_at INTEGER")
        .execute(store.pool())
        .await
        .unwrap();
    let mut ids = Vec::new();
    for name in ["ned", "maya", "tunde"] {
        let id = PrincipalId::new_v7();
        sqlx::query("INSERT INTO accounts (principal_id, username) VALUES (?, ?)")
            .bind(id.to_string())
            .bind(name)
            .execute(store.pool())
            .await
            .unwrap();
        ids.push(id);
    }
    let keys = |id: PrincipalId, names: &[&str], restart| AccountKeys {
        person_id: id.to_string(),
        names: Some(strings(names)),
        restart_needed: restart,
    };
    let package = |id: &str, wants: &[&str], programs| OwnPackage {
        id: format!("com.example.{id}"),
        name: id.to_string(),
        wants: strings(wants),
        mentions: Vec::new(),
        programs,
    };
    let part = |agents: Vec<AgentAccess>, own: &str| Part {
        agents: Some(agents),
        own: Some(Own {
            keys: Some(strings(&[own])),
            packages: vec![
                package("Mail", &["RESEND_API_KEY", "MAIL_KEY"], true),
                package("Board", &["VITE_BOARD_URL"], false),
            ],
        }),
    };
    let facts = Fake {
        everyone: strings(&["OPENAI_API_KEY"]),
        accounts: vec![
            keys(ids[0], &[], Some(false)),
            keys(ids[1], &["RESEND_API_KEY"], Some(true)),
            keys(ids[2], &["FAL_KEY"], Some(false)),
        ],
        parts: HashMap::from([
            (
                ids[0].to_string(),
                part(vec![agent("Coordinator", 2)], "workspace::NEDS_OWN_KEY"),
            ),
            (
                ids[1].to_string(),
                part(vec![agent("Writer", 1)], "workspace::MAYAS_OWN_KEY"),
            ),
        ]),
        ..Fake::default()
    };
    Server {
        store,
        sockets: Registry::new(),
        ned: ids[0],
        maya: ids[1],
        tunde: ids[2],
        facts,
    }
}

impl Server {
    fn env(&self, who: PrincipalId) -> Env<'_> {
        Env {
            tier: StoreTier::T1,
            store: Some(&self.store),
            pairing: None,
            sockets: &*self.sockets,
            principal: PrincipalInfo {
                username: "someone".into(),
                is_admin: who == self.ned,
            },
            public_url: None,
            insecure_cookie: false,
        }
    }

    async fn open_as(&self, ctx: &AccessCtx, now: i64) -> Value {
        answer(&self.env(ctx.principal_id), ctx, &self.facts, now)
            .await
            .unwrap()
    }

    async fn open(&self, who: PrincipalId) -> Value {
        self.open_as(&person(self, who), NOW).await
    }

    async fn log(&self, who: PrincipalId) -> Vec<(String, String, Value, Value)> {
        let out = super::super::audit::list::key_log(
            &self.env(who),
            &person(self, who),
            &json!({ "limit": 100 }),
        )
        .await
        .unwrap();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        out["rows"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .map(|r| {
                (
                    text(&r["kind"]),
                    text(&r["target"]),
                    r["detail"]["how"].clone(),
                    r["subjectPrincipalId"].clone(),
                )
            })
            .collect()
    }
}

fn person(s: &Server, who: PrincipalId) -> AccessCtx {
    AccessCtx {
        is_admin: who == s.ned,
        ..session(who)
    }
}

fn names(v: &Value) -> Vec<String> {
    let all = v.as_array().unwrap().iter();
    all.map(|x| x["name"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn the_owner_sees_the_keys_that_were_set_and_everyones_agents() {
    let s = server().await;
    let v = s.open(s.ned).await;
    assert_eq!((&v["server"], &v["view"]), (&json!(true), &json!("all")));
    assert_eq!(
        v["keys"],
        json!([
            { "name": "OPENAI_API_KEY", "reach": "everyone", "personId": null },
            { "name": "RESEND_API_KEY", "reach": "account", "personId": s.maya.to_string() },
            { "name": "FAL_KEY", "reach": "account", "personId": s.tunde.to_string() },
        ])
    );
    assert_eq!(names(&v["people"]), ["ned", "maya", "tunde"]);
    let maya = &v["people"][1];
    assert_eq!(maya["agents"], json!([{ "name": "Writer", "projects": 1 }]));
    assert_eq!(maya["agentsSeenAt"], json!(NOW));
    assert_eq!(maya["restartNeeded"], json!(true));
    // Never opened it, or not since this was built.
    let tunde = &v["people"][2];
    assert_eq!(tunde["agents"], json!([]));
    assert_eq!(tunde["agentsSeenAt"], Value::Null);
}

#[tokio::test]
async fn nobody_is_told_of_someone_elses_own_keys_or_packages() {
    let s = server().await;
    let owner = s.open(s.ned).await;
    let maya = s.open(s.maya).await;
    assert_eq!(names(&owner["ownKeys"]), ["NEDS_OWN_KEY"]);
    assert_eq!(names(&maya["ownKeys"]), ["MAYAS_OWN_KEY"]);
    let said = owner.to_string();
    assert!(!said.contains("MAYAS_OWN_KEY"));
    for other in &owner["people"].as_array().unwrap()[1..] {
        assert_eq!(other["packages"], Value::Null);
        let fields: Vec<_> = other.as_object().unwrap().keys().collect();
        assert!(!fields.iter().any(|f| f.to_lowercase().contains("own")));
    }
    // Their part isn't asked for it either.
    let asked = s.facts.asked.lock().unwrap();
    assert_eq!(asked[0].1, Some(s.ned.to_string()));
    assert_eq!(asked[1].1, Some(s.maya.to_string()));
}

#[tokio::test]
async fn anyone_else_sees_their_own_part_and_so_does_the_owner_on_a_weaker_device() {
    let s = server().await;
    let v = s.open(s.maya).await;
    assert_eq!(v["view"], "own");
    assert_eq!(names(&v["people"]), ["maya"]);
    assert_eq!(names(&v["keys"]), ["OPENAI_API_KEY", "RESEND_API_KEY"]);
    assert!(!v.to_string().contains("FAL_KEY"));
    assert_eq!(
        *s.facts.listed.lock().unwrap(),
        [Some(s.maya.to_string())],
        "nobody else's file is read"
    );

    let device = AccessCtx {
        via: Via::Device {
            device_id: "d".into(),
        },
        device_id: Some("d".into()),
        tier: Tier::View,
        caps: Tier::View.caps(),
        admin_strength: false,
        ..person(&s, s.ned)
    };
    let v = s.open_as(&device, NOW).await;
    assert_eq!(v["view"], "own");
    assert_eq!(names(&v["people"]), ["ned"]);
    assert_eq!(names(&v["keys"]), ["OPENAI_API_KEY"]);
    if !device.has(Cap::Settings) {
        assert_eq!(v["ownKeys"], Value::Null);
    }
}

#[tokio::test]
async fn a_call_that_isnt_the_persons_own_gets_nothing() {
    let s = server().await;
    for via in [Via::ChildToken, Via::Relayed] {
        let ctx = AccessCtx {
            via,
            ..person(&s, s.ned)
        };
        assert!(!sees_all(&s.env(s.ned), &ctx));
        let got = answer(&s.env(s.ned), &ctx, &s.facts, NOW).await;
        assert_eq!(got.unwrap_err().code, Code::Forbidden);
    }
    assert!(s.facts.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn someone_away_keeps_the_list_and_its_time_and_a_fresh_one_isnt_asked_again() {
    let mut s = server().await;
    s.open(s.ned).await;
    // Maya's stops. A minute later the list is from the last time.
    s.facts.parts.remove(&s.maya.to_string());
    let later = NOW + 60_000;
    let ned = person(&s, s.ned);
    let v = s.open_as(&ned, later).await;
    assert_eq!(names(&v["people"][1]["agents"]), ["Writer"]);
    assert_eq!(v["people"][1]["agentsSeenAt"], json!(NOW));

    saw_agents(
        &s.store,
        &s.maya.to_string(),
        vec![agent("Editor", 1)],
        later,
    )
    .await
    .unwrap();
    s.facts.asked.lock().unwrap().clear();
    let v = s.open_as(&ned, later + 1000).await;
    assert_eq!(names(&v["people"][1]["agents"]), ["Editor"]);
    let asked = s.facts.asked.lock().unwrap()[0].0.clone();
    assert_eq!(asked, [s.ned.to_string(), s.tunde.to_string()]);
}

#[tokio::test]
async fn a_disabled_account_has_no_agents_and_isnt_asked() {
    let s = server().await;
    s.open(s.ned).await;
    sqlx::query("UPDATE accounts SET disabled_at = 1 WHERE principal_id = ?")
        .bind(s.maya.to_string())
        .execute(s.store.pool())
        .await
        .unwrap();
    s.facts.asked.lock().unwrap().clear();
    let v = s.open(s.ned).await;
    let maya = &v["people"][1];
    assert_eq!(maya["disabled"], json!(true));
    assert_eq!(maya["agents"], json!([]));
    assert_eq!(maya["agentsSeenAt"], Value::Null);
    assert!(!s.facts.asked.lock().unwrap()[0]
        .0
        .contains(&s.maya.to_string()));

    forget_disabled(&s.store).await.unwrap();
    let left = agent_lists(&s.store).await.unwrap();
    assert_eq!(left.keys().collect::<Vec<_>>(), [&s.ned.to_string()]);
}

#[tokio::test]
async fn what_a_part_says_is_kept_short_and_harmless() {
    let s = server().await;
    let mut said = vec![
        agent("Write\u{202e}r\n", 1),
        agent("Writer", 9),
        agent("\u{200b} ", 1),
        agent(&"x".repeat(5000), 1),
    ];
    said.extend((0..2000).map(|i| agent(&format!("a{i}"), 1)));
    let kept = saw_agents(&s.store, &s.maya.to_string(), said, NOW)
        .await
        .unwrap();
    assert_eq!(kept[0], agent("Writer", 1));
    assert_eq!(kept[1].name.len(), MAX_NAME);
    assert_eq!(kept.len(), MAX_AGENTS);
}

#[tokio::test]
async fn a_file_that_isnt_used_is_said_to_be_unknown() {
    let mut s = server().await;
    s.facts.accounts[1].names = None;
    s.facts.accounts[1].restart_needed = None;
    let v = s.open(s.ned).await;
    assert_eq!(
        v["unreadable"],
        json!([{ "reach": "account", "personId": s.maya.to_string() }])
    );
    assert_eq!(v["people"][1]["restartNeeded"], Value::Null);
}

#[tokio::test]
async fn a_package_gets_keys_on_a_server_only_through_a_program_of_its_own() {
    let s = server().await;
    let v = s.open(s.maya).await;
    let packages = v["people"][0]["packages"].as_array().unwrap();
    assert_eq!(names(&v["people"][0]["packages"]), ["Board", "Mail"]);
    let asks = |p: &Value| -> Vec<(String, String)> {
        let all = p["asks"].as_array().unwrap().iter();
        all.map(|a| {
            let text = |k: &str| a[k].as_str().unwrap().to_string();
            assert_eq!(a["way"], "start");
            (text("key"), text("state"))
        })
        .collect()
    };
    let is = |k: &str, s: &str| (k.to_string(), s.to_string());
    assert_eq!(asks(&packages[0]), [is("VITE_BOARD_URL", "notHere")]);
    assert_eq!(
        asks(&packages[1]),
        [is("RESEND_API_KEY", "can"), is("MAIL_KEY", "missing")]
    );
    assert_eq!(packages[1]["asks"][0]["from"]["scope"], "account");
}

#[tokio::test]
async fn the_log_has_each_key_once_a_day_and_what_changed_between_two_starts() {
    let s = server().await;
    let maya = s.maya.to_string();
    let start = |names: &'static [&str]| {
        let (store, who) = (s.store.clone(), maya.clone());
        async move { started(&store, &who, &strings(names)).await.unwrap() }
    };
    start(&["RESEND_API_KEY"]).await;
    start(&["RESEND_API_KEY"]).await;
    start(&["FAL_KEY"]).await;
    // The same key for somebody else is an entry of its own.
    started(&s.store, &s.tunde.to_string(), &strings(&["FAL_KEY"]))
        .await
        .unwrap();
    everyone(&s.store, &strings(&["OPENAI_API_KEY"]))
        .await
        .unwrap();
    everyone(&s.store, &strings(&["OPENAI_API_KEY", "GROQ_API_KEY"]))
        .await
        .unwrap();

    let row = |kind: &str, key: &str, how: &str, who: Option<PrincipalId>| {
        (
            kind.to_string(),
            key.to_string(),
            json!(how),
            json!(who.map(|w| w.to_string())),
        )
    };
    let used = |key: &str, who| row(keys::USED, key, "start", Some(who));
    let changed = |key: &str, how: &str, who| row(keys::LIST_CHANGED, key, how, who);
    let hers = [
        used("RESEND_API_KEY", s.maya),
        changed("FAL_KEY", "added", Some(s.maya)),
        changed("RESEND_API_KEY", "removed", Some(s.maya)),
        used("FAL_KEY", s.maya),
    ];
    let mut all = hers.to_vec();
    all.push(used("FAL_KEY", s.tunde));
    all.push(changed("GROQ_API_KEY", "added", None));
    assert_eq!(s.log(s.ned).await, all);
    assert_eq!(s.log(s.maya).await, hers);

    // When each was last given out says to whom.
    let last = super::super::audit::list::key_log(
        &s.env(s.ned),
        &person(&s, s.ned),
        &json!({ "limit": 1 }),
    )
    .await
    .unwrap();
    let mut to: Vec<(Value, Value)> = last["last"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| (l["key"].clone(), l["personId"].clone()))
        .collect();
    to.sort_by_key(|(key, who)| (key.to_string(), *who != json!(s.maya.to_string())));
    assert_eq!(
        to,
        [
            (json!("FAL_KEY"), json!(s.maya.to_string())),
            (json!("FAL_KEY"), json!(s.tunde.to_string())),
            (json!("RESEND_API_KEY"), json!(s.maya.to_string())),
        ]
    );
}

#[tokio::test]
async fn the_owners_log_leaves_out_what_others_saved_themselves() {
    let s = server().await;
    let own = keys::changed(keys::SAVED, "workspace::MAYAS_OWN_KEY", keys::By::App);
    let ev = Event::by(own.kind, &person(&s, s.maya))
        .target(own.target)
        .detail(own.detail);
    super::super::audit::record(&s.store, &ev).await.unwrap();
    assert!(s.log(s.ned).await.is_empty());
    assert_eq!(s.log(s.maya).await.len(), 1);
}

#[tokio::test]
async fn a_computer_of_ones_own_says_where_to_look() {
    let store = AccessStore::memory_t0().await;
    let sockets = Registry::new();
    let env = super::super::audit::list::tests::env(&store, &sockets);
    let ctx = super::super::devices::tests::operator_ctx(&store);
    let err = overview(&env, &ctx).await.unwrap_err();
    assert_eq!(err.code, Code::RequiresT1);
}

#[tokio::test]
async fn agents_that_cant_be_read_leave_the_list_as_it_was() {
    let mut s = server().await;
    s.open(s.ned).await;
    s.facts.parts.get_mut(&s.maya.to_string()).unwrap().agents = None;
    let v = s.open_as(&person(&s, s.ned), NOW + 2 * FRESH_MS).await;
    assert_eq!(names(&v["people"][1]["agents"]), ["Writer"]);
    assert_eq!(v["people"][1]["agentsSeenAt"], json!(NOW));
}
