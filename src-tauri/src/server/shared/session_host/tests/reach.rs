//! `/remote-control` and `/chrome` (docs/chat/spec.md §5.8).

use super::*;

const READY: &str = r#"{"allowed":true,"wsl":false,"subscriber":true,"installed":true,"connected":true,"urls":{}}"#;
const API_KEY: &str = r#"{"allowed":true,"wsl":false,"subscriber":false,"installed":true,"connected":false,"urls":{}}"#;

fn notices(s: &SessionHandle, code: &str) -> Vec<Value> {
    let all = events(s).into_iter();
    all.filter(|e| e["type"] == "notice" && e["code"] == code)
        .collect()
}

async fn says(s: &SessionHandle, code: &str) -> Value {
    let ok = wait_for(|| async { !notices(s, code).is_empty() }).await;
    assert!(ok, "never said {code}: {:?}", events(s));
    notices(s, code).pop().unwrap()
}

fn remote(s: &SessionHandle) -> Option<RemoteStatus> {
    s.status.borrow().reach.remote_control.clone()
}

#[tokio::test]
async fn remote_control_goes_on_and_off_without_a_turn() {
    let b = Bench::new();
    let host = b.host(Limits {
        park_after: Duration::from_millis(50),
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    let sent = prompt(&s, "r1", "/remote-control My phone").await;
    assert_eq!(sent, Ok(PromptOutcome::Done));
    let said = says(&s, "remote_control").await;
    let url = format!("https://claude.ai/code/s{}", b.pid());
    assert_eq!(said["url"], url.as_str());
    let on = RemoteStatus {
        state: "on",
        url: Some(url),
    };
    assert_eq!(remote(&s), Some(on));
    let input = b.lines("input").join("\n");
    assert!(input.contains(r#""name":"My phone""#), "{input}");
    assert!(!input.contains(r#""type":"user""#), "not sent as a message");
    assert_eq!(
        prompt(&s, "r1", "/remote-control").await,
        Ok(PromptOutcome::Duplicate)
    );

    // It stays for whoever writes from elsewhere.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(b.running("starts"), 1);
    assert_eq!(state(&s), LiveState::Idle);

    prompt(&s, "r2", "/rc").await.unwrap();
    assert_eq!(remote(&s), None);
    reaches(&s, LiveState::Parked).await;
    assert!(of_type(&events(&s), "turn_started").is_empty());
}

#[tokio::test]
async fn a_message_from_elsewhere_is_a_turn_of_its_own() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    // Not while it is off: then nobody can have sent it.
    prompt(&s, "a", "phone").await.unwrap();
    let ran = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 2 }).await;
    assert!(ran);
    assert_eq!(of_type(&events(&s), "user_message").len(), 1);

    prompt(&s, "b", "/remote-control").await.unwrap();
    says(&s, "remote_control").await;
    prompt(&s, "c", "phone").await.unwrap();
    let ran = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 4 }).await;
    assert!(ran);
    let e = events(&s);
    let sent = of_type(&e, "user_message");
    assert_eq!(sent.len(), 3, "{sent:?}");
    assert_eq!(sent[2]["content"][0]["text"], "from my phone");
    assert_eq!(sent[2]["from"]["via"], "remote_control");
}

#[tokio::test]
async fn what_claude_says_against_remote_control_is_shown_once() {
    let b = Bench::new();
    std::fs::write(b.work.join("signed-out"), "").unwrap();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "r", "/remote-control").await.unwrap();
    let said = says(&s, "remote_control_failed").await;
    assert!(said["message"].as_str().unwrap().contains("Sign in first."));
    assert_eq!(remote(&s), None);
    // The next message goes to the same Claude, after anything it still said.
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(notices(&s, "remote_control_failed").len(), 1);
    assert_eq!(b.lines("starts").len(), 1);
}

#[tokio::test]
async fn remote_control_comes_back_with_a_claude_that_died() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "r", "/remote-control").await.unwrap();
    says(&s, "remote_control").await;
    prompt(&s, "a", "die").await.unwrap();
    reaches(&s, LiveState::Interrupted).await;
    assert_eq!(remote(&s).unwrap().state, "waiting");
    prompt(&s, "b", "hi").await.unwrap();
    let back = wait_for(|| async { notices(&s, "remote_control").len() == 2 }).await;
    assert!(back);
    assert_eq!(remote(&s).unwrap().state, "on");
}

#[tokio::test]
async fn chrome_starts_claude_again_with_it_and_is_remembered() {
    let b = Bench::new();
    std::fs::write(b.work.join("browser"), READY).unwrap();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert!(!b.lines("starts")[0].contains("--chrome"));

    assert_eq!(prompt(&s, "c", "/chrome").await, Ok(PromptOutcome::Done));
    says(&s, "chrome_found").await;
    let starts = b.lines("starts");
    assert_eq!(starts.len(), 2);
    assert!(starts[1].contains("--chrome") && starts[1].contains("--resume"));
    assert_eq!(b.running("starts"), 1, "never two on one conversation");
    host.shutdown().await;
    drop((s, host));

    let host = b.host(quick());
    let s = host.get(&id).await.unwrap();
    assert!(s.status.borrow().reach.chrome);
    prompt(&s, "d", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert!(b.lines("starts")[2].contains("--chrome"));
    prompt(&s, "e", "/chrome off").await.unwrap();
    prompt(&s, "f", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert!(!b.lines("starts")[3].contains("--chrome"));
}

#[tokio::test]
async fn chrome_that_cant_be_had_is_said_and_stays_off() {
    let b = Bench::new();
    std::fs::write(b.work.join("browser"), API_KEY).unwrap();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "c", "/chrome").await.unwrap();
    let off = wait_for(|| async { notices(&s, "chrome").len() == 2 }).await;
    assert!(off);
    let said = notices(&s, "chrome").pop().unwrap();
    assert!(said["message"].as_str().unwrap().contains("claude.ai plan"));
    assert!(!s.status.borrow().reach.chrome);
}

#[tokio::test]
async fn chrome_turned_on_during_a_turn_waits_for_the_next() {
    let b = Bench::new();
    std::fs::write(b.work.join("browser"), READY).unwrap();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hold").await.unwrap();
    // The message is taken before the new process has got to writing this.
    assert!(wait_for(|| async { b.lines("starts").len() == 1 }).await);
    prompt(&s, "c", "/chrome").await.unwrap();
    assert_eq!(b.lines("starts").len(), 1);
    std::fs::write(b.work.join("gate"), "").unwrap();
    reaches(&s, LiveState::Idle).await;
    prompt(&s, "b", "hi").await.unwrap();
    says(&s, "chrome_found").await;
    let starts = b.lines("starts");
    assert_eq!(starts.len(), 2, "not started again before that");
    assert!(starts[1].contains("--chrome"));
}

#[tokio::test]
async fn claudes_own_setting_for_chrome_counts() {
    let b = Bench::new();
    let set = r#"{"claudeInChromeDefaultEnabled":true}"#;
    std::fs::write(b.work.join(".claude.json"), set).unwrap();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert!(b.lines("starts")[0].contains("--chrome"));
}

#[tokio::test]
async fn what_can_be_typed_after_a_slash_is_known_before_the_first_message() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    s.prepare();
    let known = wait_for(|| async { !s.status.borrow().commands.is_empty() }).await;
    assert!(known);
    let all = json!(*s.status.borrow().commands);
    assert_eq!(
        all[0],
        json!({ "name": "compact", "description": "Free up context", "hint": "<instructions>" })
    );
    assert_eq!(
        all[1],
        json!({ "name": "dataviz", "description": "Charts", "aliases": ["charts"] })
    );
    let names: Vec<_> = all.as_array().unwrap().iter().map(|c| &c["name"]).collect();
    assert_eq!(names, ["compact", "dataviz", "remote-control", "chrome"]);
    assert!(events(&s).is_empty(), "nothing to read about it");
}
