//! Starting the engine before there is a message (docs/chat/spec.md §4.5).

use super::*;
use crate::access::spending::tests::{connected, person_limit};
use crate::server::shared::spending::Billing;

async fn ready(b: &Bench, n: usize) {
    let ok = wait_for(|| async { b.lines("starts").len() == n }).await;
    assert!(ok, "{:?}", b.lines("starts"));
}

/// Everything that was asked of it so far is done.
async fn done(s: &SessionHandle) {
    s.rename("Login page").await.unwrap();
}

async fn listed(host: &SessionHost) -> usize {
    host.list(false, 50).await.unwrap().len()
}

fn log_of(b: &Bench, s: &SessionHandle) -> bool {
    log::path_in(&b.root.join("chi-cache"), &s.id).exists()
}

#[tokio::test]
async fn an_open_conversation_has_its_engine_before_the_message() {
    let b = Bench::new();
    let host = b.host(Limits {
        park_after: Duration::from_millis(1000),
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    s.prepare();
    s.prepare();
    ready(&b, 1).await;
    assert!(events(&s).is_empty(), "nothing was said");
    assert!(b.lines("input").is_empty());

    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(said(&events(&s)), "Hello there.");
    assert_eq!(b.lines("starts").len(), 1, "the same process answered");

    reaches(&s, LiveState::Parked).await;
    let seen = s.status.borrow().session.last_seen_at.clone();
    s.prepare();
    ready(&b, 2).await;
    reaches(&s, LiveState::Idle).await;
    assert_eq!(
        s.status.borrow().session.last_seen_at,
        seen,
        "it isn't news"
    );
    assert!(b.lines("starts")[1].contains("--resume"));
    prompt(&s, "b", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(b.lines("starts").len(), 2);
    assert_eq!(of_type(&events(&s), "turn_ended").len(), 2);

    // Nobody writes: it stops again.
    reaches(&s, LiveState::Parked).await;
    s.prepare();
    reaches(&s, LiveState::Idle).await;
    reaches(&s, LiveState::Parked).await;
    assert_eq!(b.running("starts"), 0);
}

#[tokio::test]
async fn a_message_that_comes_while_it_starts_is_the_next_thing_it_hears() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    s.prepare();
    let sent = prompt(&s, "a", "hello").await;
    assert_eq!(sent, Ok(PromptOutcome::Running));
    reaches(&s, LiveState::Idle).await;
    assert_eq!(said(&events(&s)), "Hello there.");
    assert_eq!(b.lines("starts").len(), 1);

    // So are the model and the mode, wherever it is with starting.
    let s = host.create(new_session()).await.unwrap();
    s.prepare();
    s.set_model("opus").await.unwrap();
    s.set_mode("plan").await.unwrap();
    let told = |what: &'static str| b.lines("input").iter().any(|l| l.contains(what));
    let ok = wait_for(|| async { told(r#""model":"opus""#) && told(r#""mode":"plan""#) }).await;
    assert!(ok, "{:?}", b.lines("input"));
}

#[tokio::test]
async fn it_takes_nobodys_place_and_goes_with_its_conversation() {
    let b = Bench::new();
    let host = b.host(Limits {
        processes: 1,
        ..quick()
    });
    let one = spoken(&host).await;
    let two = host.create(new_session()).await.unwrap();
    two.prepare();
    done(&two).await;
    assert_eq!(b.lines("starts").len(), 1);
    assert_eq!(state(&one), LiveState::Idle);

    // One that only waits gives its place to somebody who writes.
    one.archive(true).await.unwrap();
    one.prepare();
    done(&one).await;
    assert_eq!(b.lines("starts").len(), 1, "not in an archived one");
    two.prepare();
    ready(&b, 2).await;
    one.archive(false).await.unwrap();
    prompt(&one, "z", "hello").await.unwrap();
    reaches(&one, LiveState::Idle).await;
    assert!(wait_for(|| async { b.running("starts") == 1 }).await);

    one.archive(true).await.unwrap();
    two.prepare();
    host.delete(&two.id).await.unwrap();
    assert_eq!(b.running("starts"), 0);
    host.shutdown().await;
}

#[tokio::test]
async fn it_leaves_a_conversation_alone_that_is_in_a_terminal() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    s.archive(true).await.unwrap();
    s.archive(false).await.unwrap();
    s.prepare();
    open(&s).await;
    in_screen(&b, 1).await;
    assert_eq!(b.running("starts"), 0, "never both");
    let before = b.lines("starts").len();
    s.prepare();
    done(&s).await;
    assert_eq!(b.lines("starts").len(), before);
    host.shutdown().await;
}

/// Without room or an engine, the message says so, not this.
#[tokio::test]
async fn one_that_cannot_start_says_nothing_until_the_message() {
    let b = Bench::new();
    let host = SessionHost::new(b.env(b.root.join("nothing-here")), quick());
    let s = host.create(new_session()).await.unwrap();
    s.prepare();
    done(&s).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(state(&s), LiveState::Idle);
    assert!(events(&s).is_empty());
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Failed).await;
}

#[tokio::test]
async fn a_new_one_is_in_no_list_until_it_is_one() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create_ahead(new_session()).await.unwrap();
    ready(&b, 1).await;
    assert_eq!(listed(&host).await, 0);
    assert_eq!(prompt(&s, "a", "hello").await, Ok(PromptOutcome::Running));
    assert_eq!(listed(&host).await, 1);
    reaches(&s, LiveState::Idle).await;
    assert_eq!(b.lines("starts").len(), 1);
    let row = &host.list(false, 5).await.unwrap()[0];
    assert_eq!(row.title.as_deref(), Some("hello"));
    assert_eq!(b.status(&s.id).await, "done");

    // One that a device has open is one too.
    let opened = host.create_ahead(new_session()).await.unwrap();
    let _device = opened.attached();
    done(&opened).await;
    assert_eq!(listed(&host).await, 2);

    // Nothing came: nothing stays.
    let soon = b.host(Limits {
        park_after: Duration::from_millis(200),
        ..quick()
    });
    let none = soon.create_ahead(new_session()).await.unwrap();
    let gone = || async {
        let found = soon.get(&none.id).await;
        found.is_err_and(|e| e.code == "not_found")
    };
    assert!(wait_for(gone).await);
    assert!(!log_of(&b, &none));
    let left = host.create_ahead(new_session()).await.unwrap();
    assert!(log_of(&b, &left));
    host.delete(&left.id).await.unwrap();
    let stopped = host.create_ahead(new_session()).await.unwrap();
    host.shutdown().await;
    assert!(!log_of(&b, &left) && !log_of(&b, &stopped));
    assert_eq!(listed(&host).await, 2);
    assert_eq!(b.running("starts"), 0);
}

/// What it may spend is only known with the message.
#[tokio::test]
async fn within_a_limit_only_a_persons_own_sign_in_starts_ahead() {
    for (paid_by, starts) in [(Billing::Key, 0), (Billing::OwnSignIn, 1)] {
        let b = Bench::new();
        let (store, spending) = connected(Some(b.db.clone())).await;
        spending.now_paid_by("claude-code", paid_by);
        person_limit(&store, 5.0).await;
        let host = b.host(quick()).spending(Some(spending));
        let s = host.create(new_session()).await.unwrap();
        s.prepare();
        done(&s).await;
        ready(&b, starts).await;
        prompt(&s, "a", "hello").await.unwrap();
        reaches(&s, LiveState::Idle).await;
        assert_eq!(b.lines("starts").len(), 1);
        let told = b.lines("starts")[0].contains("--max-budget-usd");
        assert_eq!(told, paid_by == Billing::Key);
        host.shutdown().await;
    }
}
