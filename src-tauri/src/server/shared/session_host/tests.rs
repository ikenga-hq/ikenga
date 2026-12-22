//! The host against a stub `claude` that speaks the recorded wire format
//! (`testdata/engine-wire/claude.ndjson`). docs/chat/spec.md §11.1.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::*;
use crate::db::PaDb;
use crate::server::shared::chi::OutputFiles;
use crate::server::shared::chi_exec::tests::{wait_for, StubResolver};
use crate::server::shared::chi_exec::{self, ChiRuntime, CwdExpansion};
use crate::server::shared::notifications::routing::{self, Attribution};
use crate::server::shared::notifications::Notification;

/// A `claude` driven by words in the prompt. It works in the session's
/// folder and leaves there `starts` (one line per process: pid and args) and
/// `input` (every line it was sent).
///
/// * `hold` — starts answering, then waits for the file `gate`.
/// * `slow` — starts answering, then waits to be interrupted.
/// * `stubborn` — the same, but ignores the interrupt, with a child process.
/// * `ask` / `question` — asks permission / a question.
/// * `draw` — runs a command that makes `out.png`, and writes `notes.rs`.
/// * `die` — exits in the middle of the answer.
/// * anything else — answers `Hello there.`
pub(crate) fn stub_claude() -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    static STUB: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    STUB.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("ikenga-host-stub-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("claude");
        std::fs::write(&path, STUB_CLAUDE).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    })
    .clone()
}

const STUB_CLAUDE: &str = r#"#!/bin/sh
sid="stub-$$"; prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
printf '%s %s\n' "$$" "$*" >> starts
n=0; stubborn=0
out() { printf '%s\n' "$1"; }
delta() { out '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"'"$1"'"}}}'; }
begin() {
  n=$((n+1)); id="msg_$$_$n"
  out '{"type":"system","subtype":"init","session_id":"'"$sid"'"}'
  out '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"'"$id"'"}}}'
}
whole() { out '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"'"$id"'","content":[{"type":"text","text":"'"$1"'"}]}}'; }
finish() { out '{"type":"result","subtype":"success","is_error":false,"result":"x","total_cost_usd":0.'"$n"',"usage":{"output_tokens":5}}'; }
aborted() { out '{"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"aborted_streaming"}'; }
tool() { out '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"'"$id"'","content":[{"type":"tool_use","id":"toolu_'"$$_$n"'","name":"'"$1"'","input":'"$2"'}]}}'; 
  out '{"type":"control_request","request_id":"req-'"$$-$n"'","request":{"subtype":"can_use_tool","tool_name":"'"$1"'","tool_use_id":"toolu_'"$$_$n"'","input":'"$2"'}}'; }
result() { out '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"toolu_'"$$_$n"'","is_error":'"$1"',"content":"done"}]}}'; }
while IFS= read -r line; do
  printf '%s\n' "$line" >> input
  case "$line" in
    *'"subtype":"interrupt"'*) [ $stubborn = 1 ] || aborted ;;
    *'"model":"refused"'*)
      rid=${line#*ikenga-model-}; rid=${rid%%\"*}
      out '{"type":"control_response","response":{"subtype":"error","request_id":"ikenga-model-'"$rid"'","error":"no such model"}}' ;;
    *'"type":"control_request"'*) ;;
    *'"behavior":"allow"'*) out "$line"; result false; whole "Did it."; finish ;;
    *'"behavior":"deny"'*) out "$line"; result true; whole "Did not."; finish ;;
    *'"type":"user"'*)
      out '{"type":"user","isReplay":true,"message":{"role":"user","content":"echo of the prompt"}}'
      begin
      case "$line" in
        *hold*) delta "Hello "; while [ ! -e gate ]; do sleep 0.02; done; delta "there."; whole "Hello there."; finish ;;
        *stubborn*) stubborn=1; sleep 300 & echo $! > child; delta "Hello " ;;
        *slow*) delta "Hello " ;;
        *question*) tool AskUserQuestion '{"questions":[{"question":"Which one?","options":[{"label":"Red"},{"label":"Blue"}],"multiSelect":true}]}' ;;
        *ask*) tool Bash '{"command":"touch made"}' ;;
        *draw*)
          call() { out '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"'"$id"'","content":[{"type":"tool_use","id":"'"$1"'","name":"'"$2"'","input":'"$3"'}]}}'; }
          done_() { out '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"'"$1"'","is_error":false,"content":"'"$2"'"}]}}'; }
          call t1 Bash '{"command":"plot --to out.png"}'; echo png > out.png; done_ t1 "Saved out.png"
          call t2 Bash '{"command":"ls"}'; done_ t2 "out.png"
          call t3 Write '{"file_path":"'"$PWD"'/notes.rs","content":"x"}'; echo x > notes.rs; done_ t3 "ok"
          whole "Drew it."; finish ;;
        *die*) delta "Hello "; exit 3 ;;
        *) delta "Hello "; delta "there."; whole "Hello there."; finish ;;
      esac ;;
  esac
done
"#;

struct Bench {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    work: PathBuf,
    db: Arc<PaDb>,
}

fn quick() -> Limits {
    Limits {
        coalesce: Duration::from_millis(10),
        cancel_grace: Duration::from_millis(300),
        ..Limits::default()
    }
}

impl Bench {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let work = root.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let db = Arc::new(PaDb::new(root.join("ikenga.db")));
        Self {
            _tmp: tmp,
            root,
            work,
            db,
        }
    }

    fn env(&self, engine: PathBuf) -> ChiEnv {
        ChiEnv {
            db: self.db.clone(),
            cache_dir: self.root.join("chi-cache"),
            runtime: Arc::new(ChiRuntime::new()),
            default_cwd: Some(self.work.clone()),
            files: OutputFiles::InCacheDir,
            resolver: Arc::new(StubResolver(engine)),
            cwd_expansion: CwdExpansion::TildeOnly,
        }
    }

    fn host(&self, limits: Limits) -> SessionHost {
        SessionHost::new(self.env(stub_claude()), limits)
    }

    fn lines(&self, file: &str) -> Vec<String> {
        std::fs::read_to_string(self.work.join(file))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn pid(&self) -> i32 {
        let starts = self.lines("starts");
        let first = starts.last().unwrap().split(' ').next().unwrap();
        first.parse().unwrap()
    }

    /// Unresolved `shell_notifications` keys starting with `prefix`.
    async fn open_rows(&self, prefix: &str) -> Vec<(i64, String)> {
        let pool = self.db.ensure_pool().await.unwrap();
        sqlx::query_as(
            "SELECT id, dedupe_key FROM shell_notifications \
             WHERE resolved_at IS NULL AND dedupe_key LIKE ? || '%'",
        )
        .bind(prefix)
        .fetch_all(&pool)
        .await
        .unwrap()
    }

    async fn status(&self, id: &str) -> String {
        let pool = self.db.ensure_pool().await.unwrap();
        sqlx::query_scalar("SELECT status FROM chi_cache WHERE run_id = ?")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
    }
}

fn new_session() -> NewSession {
    NewSession {
        engine_id: "claude-code".into(),
        cwd: None,
        project_id: None,
        title: None,
        model: None,
        mode: None,
    }
}

async fn prompt(s: &SessionHandle, id: &str, text: &str) -> Result<PromptOutcome, HostError> {
    s.prompt(id.into(), text.to_string(), Actor::default())
        .await
}

fn state(s: &SessionHandle) -> LiveState {
    s.status.borrow().session.state
}

async fn reaches(s: &SessionHandle, want: LiveState) {
    let ok = wait_for(|| async { state(s) == want }).await;
    assert!(ok, "never {want:?}; it is {:?}", s.status.borrow());
}

fn events(s: &SessionHandle) -> Vec<Value> {
    let logged = s.log.read_after(0, 10_000).unwrap();
    for (i, l) in logged.iter().enumerate() {
        assert_eq!(l.seq, i as u64 + 1, "no gaps");
    }
    logged.into_iter().map(|l| l.event).collect()
}

fn of_type<'a>(events: &'a [Value], t: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["type"] == t).collect()
}

pub(crate) fn said<'a>(events: impl IntoIterator<Item = &'a Value>) -> String {
    events
        .into_iter()
        .filter(|e| e["sessionUpdate"] == "agent_message_chunk")
        .filter_map(|e| e["content"]["text"].as_str())
        .collect()
}

/// Whether process `pid` is still running (a zombie is not).
fn alive(pid: i32) -> bool {
    if cfg!(target_os = "linux") {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .is_ok_and(|s| !s.rsplit(") ").next().unwrap_or("").starts_with('Z'))
    } else {
        unsafe { libc::kill(pid, 0) == 0 }
    }
}

/// "A turn started on one device finishes with no device attached, and
/// another device replays all of it."
#[tokio::test]
async fn a_turn_finishes_with_nobody_attached_and_replays_whole() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    assert_eq!(state(&s), LiveState::Idle);
    assert!(b.lines("starts").is_empty(), "no engine before a prompt");

    let device = s.attached();
    let sent = prompt(&s, "c1", "Fix the login page\nplease, hold").await;
    assert_eq!(sent, Ok(PromptOutcome::Running));
    drop(device);
    std::fs::write(b.work.join("gate"), "").unwrap();
    reaches(&s, LiveState::Idle).await;

    let e = events(&s);
    assert_eq!(e[0]["type"], "turn_started");
    assert_eq!(e[1]["type"], "user_message");
    assert_eq!(e[1]["client_id"], "c1");
    assert_eq!(said(&e), "Hello there.", "streamed and whole text, once");
    let end = e.last().unwrap();
    assert_eq!(end["type"], "turn_ended");
    assert_eq!(end["reason"], "end_turn");
    assert_eq!(end["cost_usd"], 0.1);
    let row = s.status.borrow().session.clone();
    assert_eq!(row.title.as_deref(), Some("Fix the login page"));
    assert_eq!(b.status(&s.id).await, "done");

    // The lists and `chi_status` of older clients see it as a run.
    let output = std::fs::read_to_string(b.root.join(format!("chi-cache/{}.json", s.id))).unwrap();
    assert!(output.contains("Hello there."));
    let told = wait_for(|| async { !b.open_rows(&format!("run:{}", s.id)).await.is_empty() }).await;
    assert!(
        told,
        "nobody was watching, so a notification says it finished"
    );

    // The next turn's cost is its own, not the running total.
    prompt(&s, "c2", "again").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let e = events(&s);
    let ends = of_type(&e, "turn_ended");
    assert_eq!(ends.len(), 2);
    assert!((ends[1]["cost_usd"].as_f64().unwrap() - 0.1).abs() < 1e-9);
    assert_eq!(b.lines("starts").len(), 1, "one process for both turns");
}

#[tokio::test]
async fn the_same_client_id_is_one_turn_even_after_a_restart() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    // Together, as two sockets of one flaky phone would.
    let (x, y) = tokio::join!(prompt(&s, "c1", "hi"), prompt(&s, "c1", "hi"));
    let mut got = [x.unwrap(), y.unwrap()];
    got.sort_by_key(|o| *o == PromptOutcome::Duplicate);
    assert_eq!(got, [PromptOutcome::Running, PromptOutcome::Duplicate]);
    reaches(&s, LiveState::Idle).await;
    host.shutdown().await;
    drop((s, host));

    let host = b.host(quick());
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::Parked);
    assert_eq!(prompt(&s, "c1", "hi").await, Ok(PromptOutcome::Duplicate));
    assert_eq!(of_type(&events(&s), "turn_started").len(), 1);
}

fn held(s: &SessionHandle) -> (Vec<String>, Option<&'static str>) {
    let status = s.status.borrow();
    let ids = status.queue.iter().map(|p| p.client_id.clone());
    (ids.collect(), status.held)
}

#[tokio::test]
async fn prompts_wait_their_turn_and_are_held_when_it_is_stopped() {
    let b = Bench::new();
    let host = b.host(Limits {
        queue: 2,
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hold").await.unwrap();
    assert_eq!(prompt(&s, "b", "two").await, Ok(PromptOutcome::Queued));
    assert_eq!(prompt(&s, "c", "three").await, Ok(PromptOutcome::Queued));
    assert_eq!(
        prompt(&s, "d", "four").await.unwrap_err().code,
        "queue_full"
    );
    s.unqueue("c".into()).await.unwrap();
    assert_eq!(s.unqueue("c".into()).await.unwrap_err().code, "not_queued");
    std::fs::write(b.work.join("gate"), "").unwrap();
    let ran = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 2 }).await;
    assert!(ran, "the waiting one ran by itself");
    let e = events(&s);
    let ran: Vec<_> = of_type(&e, "user_message")
        .iter()
        .map(|m| m["client_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ran, ["a", "b"]);

    prompt(&s, "e", "slow").await.unwrap();
    prompt(&s, "f", "later").await.unwrap();
    assert_eq!(s.cancel().await, Ok(true));
    reaches(&s, LiveState::Idle).await;
    let e = events(&s);
    assert_eq!(
        of_type(&e, "turn_ended").last().unwrap()["reason"],
        "cancelled"
    );
    assert_eq!(held(&s), (vec!["f".to_string()], Some("cancelled")));
    assert_eq!(s.cancel().await, Ok(false), "nothing left to stop");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(state(&s), LiveState::Idle, "it waits for a person");

    // Send now.
    s.release_queue().await.unwrap();
    assert_eq!(held(&s), (vec![], None));
    reaches(&s, LiveState::Idle).await;
    assert_eq!(s.release_queue().await.unwrap_err().code, "not_queued");

    // Sending something else releases it too, and it follows after.
    prompt(&s, "g", "slow").await.unwrap();
    prompt(&s, "h", "later").await.unwrap();
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    prompt(&s, "i", "go on").await.unwrap();
    let both = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 7 }).await;
    assert!(both);
    let ran: Vec<_> = of_type(&events(&s), "user_message")[3..]
        .iter()
        .map(|m| m["client_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ran, ["f", "g", "i", "h"]);
    // Taking back the last one leaves nothing to hold.
    prompt(&s, "j", "slow").await.unwrap();
    prompt(&s, "k", "later").await.unwrap();
    s.cancel().await.unwrap();
    s.unqueue("k".into()).await.unwrap();
    assert_eq!(held(&s), (vec![], None));
    assert_eq!(b.lines("starts").len(), 1, "a stop keeps the process");
}

#[tokio::test]
async fn an_approval_waits_and_the_first_answer_wins() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    assert_eq!(b.status(&s.id).await, "awaiting_auth");
    let rows = b.open_rows("permission:session:").await;
    assert_eq!(rows.len(), 1);
    let e = events(&s);
    let ask = of_type(&e, "ask_opened")[0].clone();
    assert_eq!(ask["notification_id"], rows[0].0);
    let request = ask["request_id"].as_str().unwrap().to_string();
    assert_eq!(rows[0].1, asks::ask_key(&s.id, &request));
    // The row carries the whole call, for surfaces that offer Allow.
    let pool = b.db.ensure_pool().await.unwrap();
    let action: String = sqlx::query_scalar("SELECT action FROM shell_notifications WHERE id = ?")
        .bind(rows[0].0)
        .fetch_one(&pool)
        .await
        .unwrap();
    let action: serde_json::Value = serde_json::from_str(&action).unwrap();
    assert_eq!(action["ask"]["tool"], ask["tool"]);
    assert!(!action["ask"]["text"].as_str().unwrap().is_empty());
    assert_eq!(action["ask"]["clipped"], false);

    let answer = |allow| s.answer_ask(request.clone(), allow, Actor::default());
    let (x, y) = tokio::join!(answer(true), answer(false));
    assert_eq!(x, Ok(()));
    assert_eq!(y.unwrap_err().code, "already_resolved");
    reaches(&s, LiveState::Idle).await;
    assert_eq!(said(&events(&s)), "Did it.");
    let input = b.lines("input");
    let sent: Vec<_> = input.iter().filter(|l| l.contains("behavior")).collect();
    assert_eq!(sent.len(), 1, "the engine heard one answer");
    let sent: Value = serde_json::from_str(sent[0]).unwrap();
    // Claude needs its own input back with a yes.
    assert_eq!(
        sent["response"]["response"],
        json!({ "behavior": "allow", "updatedInput": { "command": "touch made" } })
    );
}

#[tokio::test]
async fn stopping_a_turn_closes_its_approval() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let e = events(&s);
    assert_eq!(of_type(&e, "ask_resolved")[0]["outcome"], "cancelled");
    assert!(b.open_rows("permission:session:").await.is_empty());
}

#[tokio::test]
async fn a_question_is_answered_once_and_only_as_asked() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "question").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    assert_eq!(b.open_rows("question:session:").await.len(), 1);
    let e = events(&s);
    let q = of_type(&e, "question_opened")[0];
    assert_eq!(q["questions"][0]["question"], "Which one?");
    let request = q["request_id"].as_str().unwrap().to_string();
    let answer = |v: Value| {
        let answers: Map<String, Value> = v.as_object().unwrap().clone();
        s.answer_question(request.clone(), answers, Actor::default())
    };
    for wrong in [
        json!({}),
        json!({"Other?": "Red"}),
        json!({"Which one?": 3}),
    ] {
        assert_eq!(answer(wrong).await.unwrap_err().code, "invalid_answer");
    }
    assert_eq!(answer(json!({"Which one?": ["Red", "Blue"]})).await, Ok(()));
    let again = answer(json!({"Which one?": "Red"})).await;
    assert_eq!(again.unwrap_err().code, "already_resolved");
    reaches(&s, LiveState::Idle).await;
    assert!(b.open_rows("question:session:").await.is_empty());
    let sent = b.lines("input");
    let sent: Value =
        serde_json::from_str(sent.iter().find(|l| l.contains("behavior")).unwrap()).unwrap();
    assert_eq!(
        sent["response"]["response"]["updatedInput"]["answers"],
        json!({"Which one?": "Red, Blue"})
    );
    let e = events(&s);
    assert!(
        e.iter().all(|e| e["sessionUpdate"] != "tool_call"),
        "a question is not also shown as a tool"
    );
}

#[tokio::test]
async fn nobody_answering_refuses_and_pauses() {
    let b = Bench::new();
    let host = b.host(Limits {
        ask_expires: Duration::from_millis(300),
        // Would fire first if an open ask didn't hold it off.
        park_after: Duration::from_millis(50),
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    reaches(&s, LiveState::Parked).await;
    let e = events(&s);
    assert_eq!(of_type(&e, "ask_resolved")[0]["outcome"], "expired");
    assert_eq!(of_type(&e, "turn_ended")[0]["reason"], "expired");
    let why = s.status.borrow().session.error.clone().unwrap();
    assert!(why.contains("Nobody answered"), "{why}");
    assert!(b.open_rows("permission:session:").await.is_empty());
    assert!(!b.work.join("made").exists());
    assert!(!alive(b.pid()));
}

#[tokio::test]
async fn an_engine_that_dies_mid_turn_is_interrupted_and_resumes() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let external = s.status.borrow().session.external_id.clone().unwrap();
    prompt(&s, "b", "die").await.unwrap();
    reaches(&s, LiveState::Interrupted).await;
    assert_eq!(b.status(&s.id).await, "failed");
    let e = events(&s);
    let end = of_type(&e, "turn_ended").last().unwrap().to_owned().clone();
    assert_eq!(end["reason"], "interrupted");
    assert!(end["error"]
        .as_str()
        .unwrap()
        .contains("stopped unexpectedly"));

    // Killed while it waits for an answer: the ask closes too.
    prompt(&s, "c", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    let starts = b.lines("starts");
    assert_eq!(starts.len(), 2);
    assert!(
        starts[1].contains(&format!("--resume {external}")),
        "{}",
        starts[1]
    );
    unsafe { libc::kill(b.pid(), libc::SIGKILL) };
    reaches(&s, LiveState::Interrupted).await;
    let e = events(&s);
    assert_eq!(of_type(&e, "ask_resolved")[0]["outcome"], "interrupted");
    assert!(b.open_rows("permission:session:").await.is_empty());
    prompt(&s, "d", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn a_server_restart_mid_turn_reads_as_interrupted_and_resumes() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    prompt(&s, "a", "ask").await.unwrap();
    prompt(&s, "b", "later").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    let before = s.log.last_seq();
    let external = s.status.borrow().session.external_id.clone().unwrap();
    let pid = b.pid();
    // As a crash: nothing more is written.
    drop((s, host));
    assert!(
        wait_for(|| async { !alive(pid) }).await,
        "it dies with its host"
    );

    let host = b.host(quick());
    host.recover().await;
    assert_eq!(b.status(&id).await, "failed");
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::Interrupted);
    let e = events(&s);
    let added: Vec<_> = e[before as usize..]
        .iter()
        .map(|e| (e["type"].as_str().unwrap(), e["reason"].as_str()))
        .collect();
    assert_eq!(
        added,
        [("ask_resolved", None), ("turn_ended", Some("interrupted"))]
    );
    // Opening it again adds nothing.
    drop((s, host));
    let host = b.host(quick());
    let s = host.get(&id).await.unwrap();
    assert_eq!(events(&s).len(), e.len());

    // What was waiting still is, and a resend of it is still known.
    assert_eq!(held(&s), (vec!["b".to_string()], Some("interrupted")));
    assert_eq!(prompt(&s, "b", "later").await, Ok(PromptOutcome::Duplicate));

    prompt(&s, "c", "hello").await.unwrap();
    let both = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 3 }).await;
    assert!(both);
    reaches(&s, LiveState::Idle).await;
    let e = events(&s);
    let last = of_type(&e, "user_message").pop().unwrap();
    assert_eq!(last["content"][0]["text"], "later");
    assert!(b.lines("starts")[1].contains(&format!("--resume {external}")));
    assert_eq!(of_type(&events(&s), "notice")[0]["code"], "resumed");
}

/// A crash (SIGKILL, out of memory) can leave the engine running. The next
/// server ends it, and only it: the pid may be another program's by then.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_engine_left_by_a_crashed_server_is_ended() {
    use std::os::unix::process::CommandExt;
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(
        store::engine_pid(&b.db, &id).await.unwrap(),
        Some(b.pid() as u32)
    );
    drop((s, host));

    for (args, ends) in [
        (vec!["--replay-user-messages"], true),
        (vec!["other"], false),
    ] {
        let mut left = std::process::Command::new(stub_claude())
            .args(args)
            .current_dir(&b.work)
            .stdin(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        store::set_engine_pid(&b.db, &id, Some(left.id()))
            .await
            .unwrap();
        let pool = b.db.ensure_pool().await.unwrap();
        sqlx::query("UPDATE chi_cache SET live_state = 'idle'")
            .execute(&pool)
            .await
            .unwrap();
        b.host(quick()).recover().await;
        assert_eq!(alive(left.id() as i32), !ends);
        assert_eq!(store::engine_pid(&b.db, &id).await.unwrap(), None);
        let _ = left.kill();
        let _ = left.wait();
    }
}

#[tokio::test]
async fn an_engine_that_will_not_stop_is_stopped_with_its_children() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "stubborn").await.unwrap();
    assert!(wait_for(|| async { !b.lines("child").is_empty() }).await);
    let child: i32 = b.lines("child")[0].parse().unwrap();
    let pid = b.pid();
    assert!(alive(child));
    s.cancel().await.unwrap();
    assert_eq!(state(&s), LiveState::Running, "it gets a moment first");
    reaches(&s, LiveState::Parked).await;
    let e = events(&s);
    assert_eq!(of_type(&e, "turn_ended")[0]["reason"], "cancelled");
    assert!(!alive(pid));
    assert!(wait_for(|| async { !alive(child) }).await, "its child too");
}

#[tokio::test]
async fn idle_sessions_park_but_never_during_a_turn() {
    let b = Bench::new();
    let host = b.host(Limits {
        park_after: Duration::from_millis(150),
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hold").await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(state(&s), LiveState::Running);
    std::fs::write(b.work.join("gate"), "").unwrap();
    reaches(&s, LiveState::Parked).await;
    assert!(!alive(b.pid()));
    assert_eq!(said(&events(&s)), "Hello there.");
    prompt(&s, "b", "hello").await.unwrap();
    reaches(&s, LiveState::Parked).await;
    assert!(b.lines("starts")[1].contains("--resume"));
}

#[tokio::test]
async fn the_process_limit_parks_the_idle_and_refuses_when_all_work() {
    let b = Bench::new();
    let host = b.host(Limits {
        processes: 1,
        ..quick()
    });
    let one = host.create(new_session()).await.unwrap();
    let two = host.create(new_session()).await.unwrap();
    prompt(&one, "a", "hello").await.unwrap();
    reaches(&one, LiveState::Idle).await;
    prompt(&two, "a", "slow").await.unwrap();
    reaches(&one, LiveState::Parked).await;

    let refused = prompt(&one, "b", "hello").await.unwrap_err();
    assert_eq!(refused.code, "too_many_running");
    assert_eq!(state(&one), LiveState::Parked);
    two.cancel().await.unwrap();
    reaches(&two, LiveState::Idle).await;
    // The refused message was not used up.
    assert_eq!(prompt(&one, "b", "hello").await, Ok(PromptOutcome::Running));
    reaches(&one, LiveState::Idle).await;
}

#[tokio::test]
async fn a_missing_engine_fails_with_a_reason_and_can_be_retried() {
    let b = Bench::new();
    let host = SessionHost::new(b.env(b.root.join("not-there/claude")), quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Failed).await;
    assert!(s.status.borrow().session.error.is_some());
    assert_eq!(of_type(&events(&s), "turn_ended")[0]["reason"], "error");
    drop((host, s.clone()));
}

#[tokio::test]
async fn stopping_the_server_records_the_turn_and_ends_the_engine() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "slow").await.unwrap();
    assert!(wait_for(|| async { said(&events(&s)) == "Hello " }).await);
    host.shutdown().await;
    assert!(!alive(b.pid()));
    assert_eq!(b.status(&s.id).await, "failed");
    let e = events(&s);
    assert_eq!(e.last().unwrap()["reason"], "interrupted");
}

#[tokio::test]
async fn model_and_mode_changes_reach_the_engine_and_undo_when_refused() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    assert_eq!(
        s.set_mode("bypassPermissions").await.unwrap_err().code,
        "invalid_mode"
    );
    assert_eq!(
        s.set_model("--dangerous").await.unwrap_err().code,
        "invalid_model"
    );
    s.set_mode("plan").await.unwrap();
    s.set_model("opus").await.unwrap();
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let start = &b.lines("starts")[0];
    assert!(start.contains("--permission-mode plan"), "{start}");
    assert!(start.contains("--model opus"), "{start}");
    assert!(
        !start.contains("hello"),
        "never the prompt on a command line"
    );

    s.set_mode("auto").await.unwrap();
    s.set_model("refused").await.unwrap();
    let undone =
        wait_for(|| async { s.status.borrow().session.model.as_deref() == Some("opus") }).await;
    assert!(undone, "{:?}", s.status.borrow());
    assert_eq!(s.status.borrow().session.mode, "auto");
    let input = b.lines("input");
    assert!(input.iter().any(|l| l.contains(r#""mode":"acceptEdits""#)));
}

#[tokio::test]
async fn a_hosted_conversation_cannot_be_resumed_or_cancelled_as_a_run() {
    let b = Bench::new();
    let env = b.env(stub_claude());
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let external = s.status.borrow().session.external_id.clone().unwrap();
    let engines = chi_exec::NoInProcessEngines;
    let resumed = chi_exec::resume_run(&env, &engines, s.id.clone(), "x".into()).await;
    let cancelled = chi_exec::cancel_run(&env.db, &env.runtime, &env.cache_dir, &s.id).await;
    let run = |resume_session_id| chi_exec::ChiRunOpts {
        engine_id: "claude-code".into(),
        prompt: "x".into(),
        cwd: None,
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id,
        persistent: false,
        tool_policy: None,
    };
    let started = chi_exec::spawn_run(&env, &engines, run(Some(external)), "cli").await;
    for r in [resumed, cancelled, started] {
        let e = r.err().expect("refused");
        assert!(e.contains("conversation"), "{e}");
    }
    assert!(chi_exec::spawn_run(&env, &engines, run(None), "cli")
        .await
        .is_ok());
}

#[tokio::test]
async fn archive_rename_and_bad_input() {
    let b = Bench::new();
    let host = b.host(Limits {
        prompt_bytes: 10,
        ..quick()
    });
    let s = host.create(new_session()).await.unwrap();
    let code = |r: Result<PromptOutcome, HostError>| r.unwrap_err().code;
    assert_eq!(code(prompt(&s, "a", "  \n").await), "invalid_request");
    assert_eq!(code(prompt(&s, "", "hi").await), "invalid_request");
    assert_eq!(code(prompt(&s, "a", "12345678901").await), "too_large");
    s.rename("  My   chat ").await.unwrap();
    assert_eq!(s.rename(" ").await.unwrap_err().code, "invalid_title");
    s.archive(true).await.unwrap();
    assert_eq!(code(prompt(&s, "a", "hi").await), "archived");
    assert!(host.list(false, 10).await.unwrap().is_empty());
    let archived = host.list(true, 10).await.unwrap();
    assert_eq!(archived[0].title.as_deref(), Some("My chat"));
    s.archive(false).await.unwrap();
    assert_eq!(host.list(false, 10).await.unwrap().len(), 1);

    let missing = host.get("nope").await.err().unwrap();
    assert_eq!(missing, HostError::not_found());
    assert_eq!(
        host.get("../x").await.err().unwrap(),
        HostError::not_found()
    );
    let create = |f: fn(&mut NewSession)| {
        let mut n = new_session();
        f(&mut n);
        host.create(n)
    };
    let refused = create(|n| n.cwd = Some("/no/such/folder".into())).await;
    assert_eq!(refused.err().unwrap().code, "invalid_cwd");
    let refused = create(|n| n.mode = Some("bypassPermissions".into())).await;
    assert_eq!(refused.err().unwrap().code, "invalid_mode");
    let refused = create(|n| n.engine_id = "pi".into()).await;
    assert_eq!(refused.err().unwrap().code, "unsupported_engine");
}

/// Everything a crash can leave behind is only ever readable by its owner.
#[tokio::test]
async fn the_log_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let dir = b.root.join("chi-cache");
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&log::path_in(&dir, &s.id)), 0o600);
}

async fn attach(s: &SessionHandle, name: &str, mime: &str, bytes: &[u8]) -> Attachment {
    let mut up = s.upload(name, Some(mime), None).await.unwrap();
    for piece in bytes.chunks(7) {
        up.write(piece).await.unwrap();
    }
    up.finish(s).await.unwrap()
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nnot really";

async fn send(
    s: &SessionHandle,
    id: &str,
    text: &str,
    files: &[&Attachment],
) -> Result<PromptOutcome, HostError> {
    let content = PromptContent {
        text: text.into(),
        attachments: files.iter().map(|a| a.id.clone()).collect(),
    };
    s.prompt(id.into(), content, Actor::default()).await
}

#[tokio::test]
async fn attachments_reach_the_engine_as_pictures_or_paths() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    // What it says it is doesn't matter; what it is does.
    let photo = attach(&s, "a photo.txt", "text/plain", PNG).await;
    assert_eq!(photo.mime, "image/png");
    assert_eq!(photo.size, PNG.len() as u64);
    let fake = attach(&s, "fake.png", "image/png", b"hello").await;
    assert_eq!(fake.mime, "application/octet-stream");
    assert_eq!(std::fs::read(&photo.path).unwrap(), PNG);
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&photo.path), 0o600);
        for dir in photo.path.ancestors().skip(1).take(3) {
            assert_eq!(mode(dir), 0o700, "{}", dir.display());
        }
    }

    // Files alone are a message.
    send(&s, "a", "", &[&photo, &fake]).await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let title = s.status.borrow().session.title.clone();
    assert_eq!(title.as_deref(), Some("a photo.txt"));
    let e = events(&s);
    let said = of_type(&e, "user_message")[0];
    assert_eq!(
        said["content"][0],
        json!({
            "type": "attachment", "id": photo.id, "path": photo.path,
            "name": "a photo.txt", "mime": "image/png", "size": photo.size,
        })
    );
    assert_eq!(said["content"].as_array().unwrap().len(), 2);

    let sent: Value = serde_json::from_str(&b.lines("input")[0]).unwrap();
    let content = &sent["message"]["content"];
    assert_eq!(content[0]["type"], "image");
    assert_eq!(content[0]["source"]["media_type"], "image/png");
    assert_eq!(content.as_array().unwrap().len(), 2);
    let text = content[1]["text"].as_str().unwrap();
    assert!(text.contains(fake.path.to_str().unwrap()), "{text}");
    // Only this conversation's folder may be read without asking.
    let folder = photo.path.parent().unwrap().parent().unwrap();
    assert!(folder.ends_with(&s.id));
    let rule = format!("--allowed-tools Read(/{}/**)", folder.display());
    assert!(
        b.lines("starts")[0].contains(&rule),
        "{:?}",
        b.lines("starts")
    );
}

#[tokio::test]
async fn an_attachment_is_sent_kept_or_taken_back() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    let code = |r: Result<PromptOutcome, HostError>| r.unwrap_err().code;
    let (one, two) = (
        attach(&s, "one.txt", "text/plain", b"1").await,
        attach(&s, "two.txt", "text/plain", b"2").await,
    );
    assert!(s.attachment(&one.id, false).is_ok());
    assert!(s.attachment(&one.id, true).is_err(), "nobody sent it yet");
    let lost = Attachment {
        id: uuid::Uuid::new_v4().to_string(),
        ..one.clone()
    };
    assert_eq!(
        code(send(&s, "x", "hi", &[&lost]).await),
        "unknown_attachment"
    );
    assert!(events(&s).is_empty(), "the message was not taken");

    send(&s, "a", "hold", &[&one]).await.unwrap();
    // Waiting, twice; one of them has the running message's file too.
    send(&s, "b", "later", &[&one, &two]).await.unwrap();
    send(&s, "c", "later still", &[&two]).await.unwrap();
    let queue = json!(s.status.borrow().queue);
    assert_eq!(queue[0]["attachments"][1]["name"], "two.txt");
    assert_eq!(queue[0]["attachments"][1].get("path"), None);
    assert_eq!(
        s.remove_attachment(&two.id).await.unwrap_err().code,
        "attachment_sent"
    );
    s.unqueue("b".into()).await.unwrap();
    assert!(s.remove_attachment(&two.id).await.is_err(), "`c` has it");
    host.shutdown().await;
    drop((s, host));

    // The queue comes back with its files.
    let host = b.host(quick());
    let s = host.get(&id).await.unwrap();
    assert_eq!(held(&s), (vec!["c".to_string()], Some("interrupted")));
    assert_eq!(s.status.borrow().queue[0].attachments, [two.clone()]);
    s.unqueue("c".into()).await.unwrap();
    s.remove_attachment(&two.id).await.unwrap();
    assert!(!two.path.exists());
    assert_eq!(
        s.remove_attachment(&one.id).await.unwrap_err().code,
        "attachment_sent"
    );
    assert!(s.attachment(&one.id, true).is_ok());

    // Too large is refused before it arrives, and while it does.
    let max = files::MAX_BYTES;
    assert_eq!(
        s.upload("a", None, Some(max + 1)).await.err().unwrap().code,
        "too_large"
    );
    let mut up = s.upload("a", None, None).await.unwrap();
    let mb = vec![0u8; 1024 * 1024];
    for _ in 0..25 {
        up.write(&mb).await.unwrap();
    }
    assert_eq!(up.write(b"!").await.unwrap_err().code, "too_large");
    drop(up);
    let up = s.upload("a", None, None).await.unwrap();
    assert_eq!(up.finish(&s).await.unwrap_err().code, "empty_file");

    // A day later only what a message carries is left.
    let three = attach(&s, "three.txt", "text/plain", b"3").await;
    host.tidy(log::now_ms()).await;
    assert!(three.path.exists());
    host.tidy(log::now_ms() + 25 * 60 * 60 * 1000).await;
    assert!(!three.path.exists() && one.path.exists());
    let folder = one.path.parent().unwrap().parent().unwrap();
    assert_eq!(
        std::fs::read_dir(folder).unwrap().count(),
        2,
        "no leftovers"
    );
}

#[tokio::test]
async fn files_the_engine_makes_are_shown_once() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "draw").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let e = events(&s);
    let made = of_type(&e, "file");
    let out = b.work.join("out.png");
    assert_eq!(
        *made[0],
        json!({
            "type": "file", "path": out, "name": "out.png", "mime": "image/png",
            "size": 4, "tool_call_id": "t1",
        })
    );
    let names: Vec<_> = made
        .iter()
        .map(|m| (&m["name"], &m["tool_call_id"]))
        .collect();
    assert_eq!(names[1], (&json!("notes.rs"), &json!("t3")));
    assert_eq!(names.len(), 2, "`ls` only mentioned it");
    let at = |p: &dyn Fn(&Value) -> bool| e.iter().position(p).unwrap();
    let result = at(&|e| e["toolCallId"] == "t1" && e["status"] == "completed");
    assert_eq!(at(&|e| e["type"] == "file"), result + 1);
}

#[tokio::test]
async fn deleting_a_conversation_leaves_nothing_of_it() {
    let b = Bench::new();
    let host = b.host(quick());
    let (s, other) = (
        host.create(new_session()).await.unwrap(),
        host.create(new_session()).await.unwrap(),
    );
    let kept = attach(&other, "kept.txt", "text/plain", b"k").await;
    let file = attach(&s, "a.txt", "text/plain", b"a").await;
    send(&s, "a", "ask", &[&file]).await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    assert_eq!(host.delete(&s.id).await.unwrap_err().code, "busy");
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    prompt(&s, "b", "hello").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let told = wait_for(|| async { !b.open_rows(&format!("run:{}", s.id)).await.is_empty() }).await;
    assert!(told);
    let pid = b.pid();
    let external_id = s.status.borrow().session.external_id.clone();

    host.delete(&s.id).await.unwrap();
    assert!(!alive(pid));
    assert_eq!(host.get(&s.id).await.err().unwrap().code, "not_found");
    assert_eq!(host.delete(&s.id).await.unwrap_err().code, "not_found");
    let pool = b.db.ensure_pool().await.unwrap();
    let rows: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM shell_notifications WHERE dedupe_key LIKE '%' || ?1 || '%') \
         + (SELECT count(*) FROM chi_cache WHERE run_id = ?1)",
    )
    .bind(&s.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(rows, 0);
    for dir in ["chi-cache", "session-files"] {
        for entry in std::fs::read_dir(b.root.join(dir)).unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            if name == store::DELETED {
                continue;
            }
            assert!(name.starts_with(&other.id), "left: {dir}/{name}");
        }
    }
    // But for Claude's own id for it, and nothing else, so that Claude's
    // record of it isn't listed either.
    let note = b.root.join("chi-cache").join(store::DELETED);
    let text = std::fs::read_to_string(&note).unwrap();
    let (id, at) = text.trim_end().split_once(' ').unwrap();
    assert_eq!(id, external_id.unwrap());
    assert!(
        (log::now_ms() - at.parse::<i64>().unwrap()).abs() < 60_000,
        "{at}"
    );
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&note).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert!(kept.path.exists());
    assert!(prompt(&s, "c", "hi").await.is_err());
    assert_eq!(host.list(false, 10).await.unwrap().len(), 1);
}

/// What the desktop's mirror was told: `(key, outcome)`, `None` for opened.
#[derive(Default)]
struct Mirror(std::sync::Mutex<Vec<(String, Option<&'static str>)>>);

impl asks::AskMirror for Mirror {
    fn opened(&self, row: &Notification, _: &Attribution, expires_at_ms: i64) {
        assert!(expires_at_ms > chrono::Utc::now().timestamp_millis());
        let key = row.dedupe_key.clone().unwrap();
        self.0.lock().unwrap().push((key, None));
    }

    fn closed(&self, key: &str, outcome: &'static str) {
        self.0.lock().unwrap().push((key.into(), Some(outcome)));
    }
}

impl Mirror {
    fn take(&self) -> Vec<(String, Option<&'static str>)> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

/// docs/chat/spec.md §7 on the desktop: a paired phone answers through the
/// relay, and an approval that ends any other way leaves the phone too.
#[tokio::test]
async fn an_approval_is_mirrored_and_a_relayed_answer_reaches_the_engine() {
    let b = Bench::new();
    let mirror = Arc::new(Mirror::default());
    let told = mirror.clone();
    let host = SessionHost::with_mirror(b.env(stub_claude()), quick(), Some(told));
    let host = Arc::new(host);
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    let key = b.open_rows("permission:session:").await[0].1.clone();
    assert_eq!(mirror.take(), [(key.clone(), None)]);

    let pool = b.db.ensure_pool().await.unwrap();
    let relay = routing::Relay::new();
    let hours = |h: i64| chrono::Utc::now().timestamp_millis() + h * 3_600_000;
    let put = json!({ "key": key, "title": "t", "sensitive": 0, "expiresAtMs": hours(12) });
    let id = relay.put(&pool, &put).await.unwrap()["id"].clone();
    let action: String = sqlx::query_scalar("SELECT action FROM shell_notifications WHERE id = ?")
        .bind(id.as_i64())
        .fetch_one(&pool)
        .await
        .unwrap();
    let action: Value = serde_json::from_str(&action).unwrap();
    assert!(
        action["expiresAtMs"].as_i64().unwrap() > hours(11),
        "it stays open as long as the conversation waits"
    );

    let phone = json!({
        "key": key, "decision": "allow_once",
        "decidedVia": "device", "decidedDevice": "phone",
    });
    let resolvers = asks::SessionResolvers {
        host: Some(&host),
        device: Some("Ned's phone".into()),
    };
    let apply = || routing::apply_relayed(&pool, &resolvers, None, &phone);
    assert!(apply().await.unwrap());
    assert!(!apply().await.unwrap(), "single use");
    reaches(&s, LiveState::Idle).await;
    assert_eq!(said(&events(&s)), "Did it.");
    let e = events(&s);
    let by = &of_type(&e, "ask_resolved")[0]["by"];
    assert_eq!(
        by,
        &json!({ "via": "device", "device_id": "phone", "name": "Ned's phone" })
    );
    mirror.take();

    prompt(&s, "b", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let key = mirror.take()[0].0.clone();
    prompt(&s, "c", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    let next = b.open_rows("permission:session:").await[0].1.clone();
    assert_ne!(key, next, "the stopped one is closed");
    assert_eq!(mirror.take(), [(next.clone(), None)]);
    host.shutdown().await;
    assert_eq!(mirror.take(), [(next, Some("cancelled"))]);
}
