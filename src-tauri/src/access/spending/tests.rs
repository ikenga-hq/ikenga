use super::*;
use crate::access::devices::tests::operator_ctx;
use crate::access::rpc::PrincipalInfo;
use crate::access::sockets::Registry;
use crate::server::shared::spending::{Agent, Message};

struct Bench {
    store: AccessStore,
    sockets: std::sync::Arc<Registry>,
    who: String,
    next: std::cell::Cell<u64>,
}

impl Bench {
    async fn new() -> Self {
        let store = AccessStore::memory_t0().await;
        let who = store.meta().owner_principal_id.unwrap().to_string();
        Self {
            store,
            sockets: Registry::new(),
            who,
            next: std::cell::Cell::new(1),
        }
    }

    fn env(&self) -> Env<'_> {
        env(&self.store, &self.sockets, "ned", false)
    }

    async fn call(&self, cmd: &str, args: Value) -> Result<Value, AccessError> {
        dispatch(&self.env(), &operator_ctx(&self.store), cmd, &args).await
    }

    async fn overview(&self) -> Value {
        self.call("spending_overview", json!({})).await.unwrap()
    }

    async fn limit(&self, scope: &str, subject: Option<&str>, limit: Value) {
        self.call(
            "spending_set_limit",
            json!({ "scope": scope, "subject_id": subject, "limit": limit }),
        )
        .await
        .unwrap();
    }

    async fn say(&self, from: &str, say: Say) -> Outcome {
        let id = self.next.get();
        self.next.set(id + 1);
        let batch = Batch {
            from: from.into(),
            messages: vec![Message { id, say }],
            shown: 0,
        };
        let out = handle(&self.store, &self.who, Reader::Server, &batch)
            .await
            .unwrap();
        assert_eq!(out.done.len(), 1);
        out
    }

    async fn cost(&self, c: Cost) -> Outcome {
        self.say("p", Say::Cost(c)).await
    }

    async fn reserve(&self, run: &str, agent: Option<Agent>) -> Answer {
        self.reserve_as(run, agent, false).await
    }

    async fn reserve_as(&self, run: &str, agent: Option<Agent>, look_only: bool) -> Answer {
        let out = self
            .say(
                "p",
                Say::Reserve {
                    run: run.into(),
                    session: format!("s-{run}"),
                    agent,
                    look_only,
                },
            )
            .await;
        out.done.into_iter().next().unwrap().1.unwrap()
    }

    async fn release(&self, run: &str) {
        self.say("p", Say::Release { run: run.into() }).await;
    }
}

fn env<'a>(store: &'a AccessStore, sockets: &'a Registry, name: &str, is_admin: bool) -> Env<'a> {
    Env {
        tier: store.meta().tier,
        store: Some(store),
        pairing: None,
        sockets,
        principal: PrincipalInfo {
            username: name.into(),
            is_admin,
        },
        public_url: None,
        insecure_cookie: false,
    }
}

/// The owner calls one of the commands.
pub(crate) async fn owner(store: &AccessStore, cmd: &str, args: Value) -> Value {
    let sockets = Registry::new();
    let env = env(store, &sockets, "ned", false);
    let done = dispatch(&env, &operator_ctx(store), cmd, &args).await;
    done.unwrap_or_else(|e| panic!("{cmd}: {e:?}"))
}

/// A store, and what an engine's side asks, connected.
pub(crate) async fn connected(db: Option<Arc<PaDb>>) -> (AccessStore, Arc<Spending>) {
    let store = AccessStore::memory_t0().await;
    let spending = Arc::new(Spending::default());
    serve_here(store.clone(), spending.clone(), db, || {});
    (store, spending)
}

/// The owner gives every person this much a month.
pub(crate) async fn person_limit(store: &AccessStore, usd: f64) {
    let limit = json!({ "kind": "amount", "usd": usd });
    let args = json!({ "scope": "person", "subject_id": null, "limit": limit });
    owner(store, "spending_set_limit", args).await;
}

fn seq() -> i64 {
    static N: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(1);
    N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

/// The conversation `meter` now stands at `total`.
fn at(meter: &str, run: &str, total: f64) -> Cost {
    Cost {
        run: run.into(),
        session: format!("s-{meter}"),
        agent: None,
        engine: "claude-code".into(),
        provider: "anthropic".into(),
        billing: Billing::Key,
        at: now_ms(),
        seq: seq(),
        amount: Amount::Total {
            meter: format!("claude-code:{meter}"),
            usd: total,
            before: Some(0.0),
        },
    }
}

fn mia() -> Agent {
    Agent {
        id: "seat-1".into(),
        name: "Mia".into(),
    }
}

fn wait(a: &Answer) -> &str {
    match a {
        Answer::Wait { message } => message,
        other => panic!("expected to wait: {other:?}"),
    }
}

fn budget(a: &Answer) -> Option<f64> {
    match a {
        Answer::Go { budget_usd } => *budget_usd,
        other => panic!("expected to go: {other:?}"),
    }
}

#[test]
fn a_month_starts_where_the_last_one_ended() {
    let (from, to) = bounds("2026-12").unwrap();
    assert_eq!(bounds("2027-01").unwrap().0, to);
    assert_eq!(month_of(from), "2026-12");
    assert_eq!(month_of(from - 1), "2026-11");
    assert_eq!(month_of(to - 1), "2026-12");
    for bad in ["", "2026", "2026-13", "2026-1", "x-01"] {
        assert!(bounds(bad).is_none(), "{bad}");
    }
}

#[tokio::test]
async fn running_totals_are_never_added_twice() {
    let b = Bench::new().await;
    b.cost(at("c", "t1", 0.10)).await;
    let second = at("c", "t2", 0.25);
    b.cost(second.clone()).await;
    // Sent again, and an older one that arrives late.
    assert!(!b.cost(second.clone()).await.changed);
    b.cost(Cost {
        seq: second.seq - 1,
        ..at("c", "t1", 0.2)
    })
    .await;
    assert_eq!(b.overview().await["total_usd"], 0.25);
    // The same conversation carried on in a terminal, then somewhere else.
    b.cost(at("c", "term:1:c", 0.30)).await;
    b.cost(at("c", "t3", 0.45)).await;
    assert_eq!(b.overview().await["total_usd"], 0.45);
    // Another conversation counts from nothing.
    b.cost(at("d", "t4", 0.05)).await;
    assert_eq!(b.overview().await["total_usd"], 0.5);
    // A new session in the same terminal that goes on from the old total.
    let mut cleared = at("e", "term:1:e", 0.07);
    cleared.session = "s-d".into();
    b.cost(cleared).await;
    assert_eq!(b.overview().await["total_usd"], 0.52);
}

/// What it had cost before Ikenga saw it is not known, and not guessed.
#[tokio::test]
async fn a_conversation_that_had_already_started_has_a_first_run_of_unknown_cost() {
    let b = Bench::new().await;
    let mut c = at("old", "t1", 7.0);
    if let Amount::Total { before, .. } = &mut c.amount {
        *before = None;
    }
    b.cost(c).await;
    let o = b.overview().await;
    assert_eq!(o["total_usd"], 0.0);
    assert_eq!(o["people"][0]["unpriced_runs"], 1);
    b.cost(at("old", "t2", 7.5)).await;
    assert_eq!(b.overview().await["total_usd"], 0.5);
}

#[tokio::test]
async fn what_a_terminal_cost_is_still_there_after_a_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let host = crate::access::HostIdentity {
        username: "ned".into(),
        hostname: "box".into(),
    };
    let total = |s: AccessStore| async move {
        let who = s.meta().owner_principal_id.unwrap().to_string();
        let mut conn = s.pool().acquire().await.unwrap();
        stand(&s, &mut conn, PERSON, &who, &month_of(now_ms()))
            .await
            .unwrap()
            .spent
    };
    let line = |usd: f64| {
        shared::terminal_cost(
            "7",
            &json!({
                "session_id": "abc", "cost": { "total_cost_usd": usd },
                "context_window": { "current_usage": { "output_tokens": 1 } },
            }),
            now_ms(),
        )
        .map(|c| Cost { seq: seq(), ..c })
        .unwrap()
    };
    let send = |s: AccessStore, c: Cost| async move {
        let who = s.meta().owner_principal_id.unwrap().to_string();
        let batch = Batch {
            from: "p".into(),
            messages: vec![Message {
                id: 1,
                say: Say::Cost(c),
            }],
            shown: 0,
        };
        handle(&s, &who, Reader::Server, &batch).await.unwrap();
    };
    let a = AccessStore::open_t0(tmp.path(), &host).await.unwrap();
    send(a.clone(), line(0.4)).await;
    send(a.clone(), line(1.5)).await;
    a.pool().close().await;

    let b = AccessStore::open_t0(tmp.path(), &host).await.unwrap();
    assert_eq!(total(b.clone()).await, 1_500_000);
    // The terminal outlived the restart: only what it added counts.
    send(b.clone(), line(1.75)).await;
    assert_eq!(total(b).await, 1_750_000);
}

#[tokio::test]
async fn an_agent_at_its_limit_starts_nothing_even_in_two_conversations_at_once() {
    let b = Bench::new().await;
    let mut c = at("c", "t1", 2.0);
    c.agent = Some(mia());
    b.cost(c).await;
    b.limit("agent", None, json!({ "kind": "amount", "usd": 2.0 }))
        .await;
    let (one, two) = (
        b.reserve("a", Some(mia())).await,
        b.reserve("b", Some(mia())).await,
    );
    assert!(wait(&one).starts_with("Mia has reached its spending limit"));
    assert_eq!(wait(&two), wait(&one));
    // One request, not two.
    let o = b.overview().await;
    assert_eq!(o["requests"].as_array().unwrap().len(), 1);
    assert_eq!(o["requests"][0]["scope"], "agent");
    assert_eq!(o["requests"][0]["subject_name"], "Mia");
    assert_eq!(o["requests"][0]["session_id"], "s-a");
    assert_eq!(o["agents"][0]["state"], "reached");
    // The person has no limit of their own, so without the agent it goes on.
    assert_eq!(budget(&b.reserve("c", None).await), None);
}

#[tokio::test]
async fn runs_at_once_share_what_is_left() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 4.0 }))
        .await;
    assert_eq!(budget(&b.reserve("a", None).await), Some(1.8));
    assert_eq!(budget(&b.reserve("b", None).await), Some(0.9));
    // The last dollar goes to one run whole, and then there is nothing.
    assert_eq!(budget(&b.reserve("c", None).await), Some(0.9));
    let held = b.reserve("d", None).await;
    assert!(wait(&held).contains("still running"));
    assert_eq!(b.overview().await["requests"], json!([]));
    // One ends without spending.
    b.release("a").await;
    assert_eq!(budget(&b.reserve("d", None).await), Some(0.9));
}

#[tokio::test]
async fn shares_end_with_the_process_that_had_them() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    b.reserve("a", None).await;
    wait(&b.reserve("b", None).await);
    b.store.spending().gone(&b.who, "somebody else");
    wait(&b.reserve("b", None).await);
    b.store.spending().gone(&b.who, "p");
    assert_eq!(budget(&b.reserve("b", None).await), Some(0.9));
}

/// An engine that can't be told how much only hears whether the limit is
/// reached, and takes nothing from the others.
#[tokio::test]
async fn a_look_sets_nothing_aside() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    assert_eq!(budget(&b.reserve_as("look", None, true).await), None);
    assert_eq!(budget(&b.reserve("a", None).await), Some(0.9));
    b.release("a").await;
    b.cost(at("c", "t1", 1.0)).await;
    let held = b.reserve_as("look", None, true).await;
    assert!(wait(&held).contains("The owner has been asked"));
}

#[tokio::test]
async fn ones_own_sign_in_is_in_no_total_and_no_limit() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    let mut c = at("c", "t1", 50.0);
    c.billing = Billing::OwnSignIn;
    c.agent = Some(mia());
    let out = b.cost(c).await;
    assert_eq!(out.notices, vec![]);
    let o = b.overview().await;
    assert_eq!(o["own_sign_in_usd"], 50.0);
    assert_eq!(o["total_usd"], 0.0);
    assert_eq!(o["providers"], json!([]));
    assert_eq!(o["people"][0]["spent_usd"], 0.0);
    assert_eq!(o["agents"][0]["spent_usd"], 0.0);
    assert!(budget(&b.reserve("a", None).await).is_some());
}

/// A terminal only says who pays after a while.
#[tokio::test]
async fn unknown_counts_until_it_turns_out_to_be_ones_own_sign_in() {
    let b = Bench::new().await;
    let mut c = at("c", "term:1:c", 0.5);
    c.billing = Billing::Unknown;
    b.cost(c).await;
    assert_eq!(b.overview().await["total_usd"], 0.5);
    let mut c = at("c", "term:1:c", 0.75);
    c.billing = Billing::OwnSignIn;
    b.cost(c).await;
    let o = b.overview().await;
    assert_eq!(o["total_usd"], 0.0);
    assert_eq!(o["own_sign_in_usd"], 0.75);
}

#[tokio::test]
async fn the_warning_at_80_percent_comes_once_and_then_the_request() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    assert_eq!(b.cost(at("c", "t1", 0.79)).await.notices, vec![]);
    let near = b.cost(at("c", "t2", 0.80)).await.notices;
    assert_eq!(near.len(), 1);
    assert!(
        matches!(&near[0].1, Notice::Show { title, needs_you: false, .. }
        if title == "You've used 80% of your spending limit")
    );
    assert_eq!(b.overview().await["people"][0]["state"], "near");
    // Kept until it is said to have been shown.
    let batch = |shown| Batch {
        from: "p".into(),
        messages: vec![],
        shown,
    };
    let again = handle(&b.store, &b.who, Reader::Server, &batch(0))
        .await
        .unwrap();
    assert_eq!(again.notices, near);
    let last = near[0].0;
    let after = handle(&b.store, &b.who, Reader::Server, &batch(last))
        .await
        .unwrap();
    assert_eq!(after.notices, vec![]);

    b.cost(at("c", "t3", 1.2)).await;
    wait(&b.reserve("a", None).await);
    let asked = handle(&b.store, &b.who, Reader::Server, &batch(last))
        .await
        .unwrap()
        .notices;
    assert_eq!(asked.len(), 1);
    assert!(
        matches!(&asked[0].1, Notice::Show { needs_you: true, action, .. }
        if action["kind"] == "spending.decide" && action["limitUsd"] == 1.0)
    );
    // The desktop app has its own copies.
    let desktop = handle(&b.store, &b.who, Reader::Desktop, &batch(0))
        .await
        .unwrap();
    assert_eq!(desktop.notices.len(), 2);
}

#[tokio::test]
async fn a_request_stays_open_until_it_is_answered() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    b.cost(at("c", "t1", 1.5)).await;
    wait(&b.reserve("a", None).await);
    let id = b.overview().await["requests"][0]["id"].clone();
    // However old it is.
    sqlx::query("UPDATE spending_requests SET asked_at = asked_at - 90 * 86400000")
        .execute(b.store.pool())
        .await
        .unwrap();
    wait(&b.reserve("a", None).await);
    assert_eq!(b.overview().await["requests"][0]["id"], id);

    let allow =
        |usd: f64| json!({ "request_id": id, "decision": { "kind": "allow", "extra_usd": usd } });
    assert_eq!(
        b.call("spending_answer", allow(0.0))
            .await
            .unwrap_err()
            .code,
        Code::InvalidRequest
    );
    b.call("spending_answer", allow(1.0)).await.unwrap();
    let o = b.overview().await;
    assert_eq!(o["requests"], json!([]));
    assert_eq!(o["people"][0]["extra_usd"], 1.0);
    assert_eq!(o["people"][0]["state"], "ok");
    assert_eq!(budget(&b.reserve("a", None).await), Some(0.45));
    assert_eq!(
        b.call("spending_answer", allow(1.0))
            .await
            .unwrap_err()
            .code,
        Code::Conflict
    );
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT kind FROM audit_events WHERE kind LIKE 'spending.%' ORDER BY seq",
    )
    .fetch_all(b.store.pool())
    .await
    .unwrap();
    assert_eq!(kinds, ["spending.limit_changed", "spending.answered"]);
}

#[tokio::test]
async fn a_limit_that_stays_is_not_asked_about_again_until_it_changes() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    b.cost(at("c", "t1", 3.0)).await;
    wait(&b.reserve("a", None).await);
    let id = b.overview().await["requests"][0]["id"].clone();
    b.call(
        "spending_answer",
        json!({ "request_id": id, "decision": { "kind": "stay" } }),
    )
    .await
    .unwrap();
    assert!(wait(&b.reserve("a", None).await).contains("keeping the limit"));
    assert_eq!(b.overview().await["requests"], json!([]));
    b.limit("person", None, json!({ "kind": "amount", "usd": 2.0 }))
        .await;
    wait(&b.reserve("a", None).await);
    assert_eq!(b.overview().await["requests"].as_array().unwrap().len(), 1);
    // Out of the way: nobody has to answer any more.
    b.limit("person", Some(&b.who), json!({ "kind": "none" }))
        .await;
    let o = b.overview().await;
    assert_eq!(o["requests"], json!([]));
    assert_eq!(o["people"][0]["limit_source"], "own");
    assert_eq!(o["people"][0]["limit_usd"], Value::Null);
    assert_eq!(budget(&b.reserve("a", None).await), None);
}

#[tokio::test]
async fn a_new_month_starts_from_nothing() {
    let b = Bench::new().await;
    b.limit("person", None, json!({ "kind": "amount", "usd": 1.0 }))
        .await;
    let month = month_of(now_ms());
    let before = bounds(&month).unwrap().0 - 60_000;
    let mut c = at("c", "t1", 5.0);
    c.at = before;
    // Late news about last month warns nobody.
    assert_eq!(b.cost(c).await.notices, vec![]);
    assert_eq!(b.overview().await["total_usd"], 0.0);
    assert_eq!(budget(&b.reserve("a", None).await), Some(0.9));
    let last = b
        .call("spending_overview", json!({ "month": month_of(before) }))
        .await
        .unwrap();
    assert_eq!(last["total_usd"], 5.0);
    assert_eq!(last["month_ends_at"], before + 60_000);
    // The same run goes on into this month: each month has its part.
    b.cost(at("c", "t1", 5.25)).await;
    assert_eq!(b.overview().await["total_usd"], 0.25);
}

#[tokio::test]
async fn a_cost_nobody_knows_is_counted_as_a_run_and_not_as_money() {
    let b = Bench::new().await;
    b.cost(Cost {
        engine: "codex".into(),
        provider: "openai".into(),
        amount: Amount::NotKnown {
            usage: Some(json!({ "input_tokens": 5 })),
        },
        ..at("x", "t1", 0.0)
    })
    .await;
    let o = b.overview().await;
    assert_eq!(o["people"][0]["unpriced_runs"], 1);
    assert_eq!(o["total_usd"], 0.0);
    assert_eq!(o["providers"], json!([]));
}

#[tokio::test]
async fn limits_are_checked_before_they_are_saved() {
    let b = Bench::new().await;
    for (scope, subject, limit) in [
        ("team", Value::Null, json!({ "kind": "none" })),
        (
            "person",
            Value::Null,
            json!({ "kind": "amount", "usd": -1 }),
        ),
        (
            "person",
            Value::Null,
            json!({ "kind": "amount", "usd": 1e9 }),
        ),
        ("person", Value::Null, json!({ "kind": "amount" })),
        ("person", json!(""), json!({ "kind": "none" })),
        ("person", json!("nobody"), json!({ "kind": "none" })),
        ("agent", json!("nobody/x"), json!({ "kind": "none" })),
    ] {
        let args = json!({ "scope": scope, "subject_id": subject, "limit": limit });
        assert!(
            b.call("spending_set_limit", args.clone()).await.is_err(),
            "{args}"
        );
    }
}

/// On a server with accounts: only an administrator changes anything or sees
/// other people, and a batch only ever speaks for the person it came from.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn only_the_owner_can_set_a_limit_or_answer() {
    use crate::access::caps::CapSet;
    use crate::access::ctx::{RequestMeta, Via};
    use crate::executor::PrincipalId;
    use crate::server::operator::{open_accounts, test_support::temp_root, Opener};
    let (_tmp, root) = temp_root();
    let pool = open_accounts(&root, Opener::Broker).await.unwrap();
    let store = AccessStore::attach_t1(pool.clone()).await.unwrap();
    let (ada, bo) = (PrincipalId::new_v7(), PrincipalId::new_v7());
    for (id, name, uid, is_admin) in [(ada, "ada", 20001, 1), (bo, "bo", 20002, 0)] {
        sqlx::query(
            "INSERT INTO accounts (principal_id, username, unix_name, unix_uid, unix_gid, home, \
             shell, is_admin, session_epoch, adopted, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, '/h', '/bin/sh', ?, 0, 0, 0, 0)",
        )
        .bind(id.to_string())
        .bind(name)
        .bind(format!("ik-{name}"))
        .bind(uid)
        .bind(uid)
        .bind(is_admin)
        .execute(&pool)
        .await
        .unwrap();
    }
    let sockets = Registry::new();
    let ctx = |id: PrincipalId, admin: bool, via: Via| AccessCtx {
        principal_id: id,
        via,
        device_id: None,
        tier: crate::access::Tier::Full,
        share: None,
        share_headers: false,
        caps: CapSet::ALL,
        admin_strength: true,
        is_admin: admin,
        meta: RequestMeta::default(),
    };
    let session = || Via::Session {
        session_id: "s".into(),
    };
    let as_ada = (
        env(&store, &sockets, "ada", true),
        ctx(ada, true, session()),
    );
    let as_bo = (
        env(&store, &sockets, "bo", false),
        ctx(bo, false, session()),
    );

    let set =
        json!({ "scope": "person", "subject_id": null, "limit": { "kind": "amount", "usd": 1.0 } });
    let refused = dispatch(&as_bo.0, &as_bo.1, "spending_set_limit", &set)
        .await
        .unwrap_err();
    assert_eq!(refused.code, Code::Forbidden);
    // Not even with an administrator's name on it, from inside their part.
    for via in [Via::ChildToken, Via::Relayed] {
        let e = dispatch(&as_ada.0, &ctx(ada, true, via), "spending_set_limit", &set)
            .await
            .unwrap_err();
        assert_eq!(e.code, Code::Forbidden);
    }
    let mut weak = ctx(ada, true, session());
    weak.admin_strength = false;
    assert!(dispatch(&as_ada.0, &weak, "spending_set_limit", &set)
        .await
        .is_err());
    dispatch(&as_ada.0, &as_ada.1, "spending_set_limit", &set)
        .await
        .unwrap();

    let messages = |say: Vec<Say>| Batch {
        from: "child".into(),
        messages: say
            .into_iter()
            .enumerate()
            .map(|(i, say)| Message { id: i as u64, say })
            .collect(),
        shown: 0,
    };
    let bo_id = bo.to_string();
    let out = handle(
        &store,
        &bo_id,
        Reader::Server,
        &messages(vec![
            Say::Cost(at("c", "t1", 2.0)),
            Say::Reserve {
                run: "t2".into(),
                session: "s".into(),
                agent: None,
                look_only: false,
            },
        ]),
    )
    .await
    .unwrap();
    assert!(wait(out.done[1].1.as_ref().unwrap()).contains("The owner has been asked"));
    assert_eq!(out.notices.len(), 1);

    let theirs = dispatch(&as_bo.0, &as_bo.1, "spending_overview", &json!({}))
        .await
        .unwrap();
    assert_eq!(theirs["can_manage"], false);
    assert_eq!(theirs["people"].as_array().unwrap().len(), 1);
    assert_eq!(theirs["people"][0]["name"], "bo");
    let all = dispatch(&as_ada.0, &as_ada.1, "spending_overview", &json!({}))
        .await
        .unwrap();
    assert_eq!(all["people"].as_array().unwrap().len(), 2);
    assert_eq!(all["requests"][0]["subject_name"], "bo");

    // The owner hears about both, by name.
    let titles: Vec<String> = handle(&store, &ada.to_string(), Reader::Server, &messages(vec![]))
        .await
        .unwrap()
        .notices
        .into_iter()
        .filter_map(|(_, n)| match n {
            Notice::Show { title, .. } => Some(title),
            _ => None,
        })
        .collect();
    assert_eq!(
        titles,
        [
            "bo has reached the spending limit",
            "bo reached the spending limit"
        ]
    );

    let answer = json!({
        "request_id": all["requests"][0]["id"],
        "decision": { "kind": "allow", "extra_usd": 5.0 },
    });
    let refused = dispatch(&as_bo.0, &as_bo.1, "spending_answer", &answer)
        .await
        .unwrap_err();
    assert_eq!(refused.code, Code::Forbidden);
    dispatch(&as_ada.0, &as_ada.1, "spending_answer", &answer)
        .await
        .unwrap();
    let out = handle(
        &store,
        &bo_id,
        Reader::Server,
        &messages(vec![Say::Reserve {
            run: "t2".into(),
            session: "s".into(),
            agent: None,
            look_only: false,
        }]),
    )
    .await
    .unwrap();
    assert!(budget(out.done[0].1.as_ref().unwrap()).is_some());
}
