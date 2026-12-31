//! The host against a stub `claude` that speaks the recorded wire format
//! (`testdata/engine-wire/claude.ndjson`). docs/chat/spec.md §11.1.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::terminal::{Opened, TerminalSpec};
use super::*;
use crate::db::PaDb;
use crate::pty::PtyManager;
use crate::server::shared::chi::OutputFiles;
use crate::server::shared::chi_exec::tests::{wait_for, StubResolver};
use crate::server::shared::chi_exec::{self, ChiRuntime, CwdExpansion};
use crate::server::shared::notifications::routing::{self, Attribution};
use crate::server::shared::notifications::Notification;

/// A `claude` driven by words in the prompt. It works in the session's
/// folder and leaves there `starts` (one line per process: pid and args),
/// `account` (one per process: whose Claude it was told to use), `pass` (the
/// same where it stands in for another engine) and `input` (every line it was
/// sent, but for the question what it can do that every start begins with).
///
/// * `hold` — starts answering, then waits for the file `gate`.
/// * `slow` — starts answering, then waits to be interrupted.
/// * `stubborn` — the same, but ignores the interrupt, with a child process.
/// * `ask` / `question` — asks permission / a question.
/// * `draw` — runs a command that makes `out.png`, and writes `notes.rs`.
/// * `die` — exits in the middle of the answer.
/// * anything else — answers `Hello there.`
///
/// Without `--print` it is Claude's own screen in a terminal: it writes a
/// line like `starts` to `terminals`, and leaves when somebody types `exit`
/// or the terminal closes. The files `no-terminal`, `stays` and `lingers`
/// make it fail, ignore being told to leave, or leave a process behind that
/// goes when the file does.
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
printf '%s %s %s\n' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "$CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST" >> account
printf '%s\n' "$IKENGA_AI_PASS" >> pass
printf '%s %s\n' "$IKENGA_GITHUB_URL" "$IKENGA_GITHUB_PASS" >> github
case " $* " in *" --print "*) ;; *)
  if [ -e no-terminal ]; then echo "No conversation found"; exit 1; fi
  if [ -e stays ]; then trap '' HUP TERM; fi
  if [ -e lingers ]; then (trap '' HUP; exec sh -c 'echo $$ > lingering; while [ -e lingers ]; do sleep 0.05; done' claude "$@") & fi
  printf '%s %s\n' "$$" "$*" >> terminals
  while IFS= read -r line; do case "$line" in exit*) exit 0 ;; esac; done
  while [ -e stays ]; do sleep 0.05; done
  exit 0 ;;
esac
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
  case "$line" in *'"subtype":"initialize"'*) ;; *) printf '%s\n' "$line" >> input ;; esac
  case "$line" in
    *'"subtype":"interrupt"'*) [ $stubborn = 1 ] || aborted ;;
    *'"model":"refused"'*)
      rid=${line#*ikenga-model-}; rid=${rid%%\"*}
      out '{"type":"control_response","response":{"subtype":"error","request_id":"ikenga-model-'"$rid"'","error":"no such model"}}' ;;
    *'"subtype":"remote_control","enabled"'*|*'"enabled":true'*'"subtype":"remote_control"'*)
      rid=${line#*ikenga-}; rid=${rid%%\"*}
      if [ -e signed-out ]; then
        out '{"type":"system","subtype":"bridge_state","state":"failed","detail":"Sign in first.","failure_kind":"terminal"}'
        out '{"type":"control_response","response":{"subtype":"error","request_id":"ikenga-'"$rid"'","error":"Sign in first."}}'
      else
        out '{"type":"control_response","response":{"subtype":"success","request_id":"ikenga-'"$rid"'","response":{"session_url":"https://claude.ai/code/s'"$$"'"}}}'
      fi ;;
    *'"subtype":"initialize"'*)
      rid=${line#*ikenga-}; rid=${rid%%\"*}
      out '{"type":"control_response","response":{"subtype":"success","request_id":"ikenga-'"$rid"'","response":{"commands":[{"name":"compact","description":"Free up context","argumentHint":"<instructions>"},{"name":"dataviz","description":"Long.\nLonger.","menuDescription":"Charts","argumentHint":"","aliases":["charts"]},{"name":"not a name"},{"name":"__inner","description":"x"},{"name":"old","description":"(removed) Gone"}]}}}' ;;
    *'"get_chrome_dialog"'*)
      rid=${line#*ikenga-}; rid=${rid%%\"*}
      out '{"type":"control_response","response":{"subtype":"success","request_id":"ikenga-'"$rid"'","response":'"$(cat browser)"'}}' ;;
    *'"type":"control_request"'*) ;;
    *'"behavior":"allow"'*) out "$line"; result false; whole "Did it."; finish ;;
    *'"behavior":"deny"'*) out "$line"; result true; whole "Did not."; finish ;;
    *'"type":"user"'*)
      out '{"type":"user","isReplay":true,"message":{"role":"user","content":"echo of the prompt"}}'
      begin
      case "$line" in
        *phone*) whole "Hello there."; finish
          out '{"type":"user","isReplay":true,"uuid":"u-elsewhere","message":{"role":"user","content":"from my phone"}}'
          begin; whole "Hello phone."; finish ;;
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
        *unpriced*) whole "Done."; out '{"type":"result","subtype":"success","is_error":false,"result":"x","usage":{"output_tokens":5}}' ;;
        *) delta "Hello "; delta "there."; whole "Hello there."; finish ;;
      esac ;;
  esac
done
"#;

mod ahead;
mod reach;

struct TestTerminals(Arc<PtyManager>);

impl Terminals for TestTerminals {
    fn claude_settings<'a>(
        &'a self,
        id: &'a str,
    ) -> futures_util::future::BoxFuture<'a, Option<PathBuf>> {
        Box::pin(async move { Some(PathBuf::from(format!("/hooks/{id}.json"))) })
    }

    fn open(
        &self,
        spec: TerminalSpec,
    ) -> futures_util::future::BoxFuture<'_, Result<Opened, String>> {
        Box::pin(async move {
            let opened = self.0.spawn_headless(terminal::opts(spec)).await;
            let pty_id = opened.map_err(|e| e.to_string())?;
            let pid = self.0.child_pid(&pty_id);
            Ok(Opened { pty_id, pid })
        })
    }

    fn exited(&self, pty_id: String) -> futures_util::future::BoxFuture<'static, Option<i32>> {
        terminal::exited(&self.0, pty_id)
    }
}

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

    /// One that can also open terminals, and those terminals.
    fn host_with_terminals(&self) -> (SessionHost, Arc<PtyManager>) {
        let pty = Arc::new(PtyManager::new());
        let host = self.host(quick());
        (host.opening(Arc::new(TestTerminals(pty.clone()))), pty)
    }

    fn pids(&self, file: &str) -> Vec<i32> {
        let lines = self.lines(file);
        let pids = lines
            .iter()
            .filter_map(|l| l.split(' ').next()?.parse().ok());
        pids.collect()
    }

    fn running(&self, file: &str) -> usize {
        self.pids(file).into_iter().filter(|p| alive(*p)).count()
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
        effort: None,
        mode: None,
        account: None,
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
    assert_eq!(e[0]["mode"], "default");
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
    assert_eq!(s.set_mode("yolo").await.unwrap_err().code, "invalid_mode");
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

/// Its own effort goes before the usual one, at a start and while it runs,
/// and each engine has its own.
#[tokio::test]
async fn a_conversations_effort_reaches_the_engine_and_stays_with_it() {
    let b = Bench::new();
    let file = crate::server::shared::settings::scope::personal_path(&b.work);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let usual = json!({ "engines": { "claudeEffort": "low" } });
    std::fs::write(file, usual.to_string()).unwrap();
    let host = with_second(b.host(quick()));
    let mut new = new_session();
    new.effort = Some("--dangerous".into());
    assert_eq!(host.create(new).await.err().unwrap().code, "invalid_effort");
    let mut new = new_session();
    new.effort = Some("high".into());
    let s = host.create(new).await.unwrap();
    let now = || s.status.borrow().session.effort.clone();
    assert_eq!(code(s.set_effort(Some("--yolo")).await), "invalid_effort");
    says(&s, "a", "hello").await;
    let start = b.lines("starts")[0].clone();
    assert!(start.contains("--effort high"), "{start}");
    assert!(!start.contains("--effort low"), "{start}");

    let told = |level: &str| {
        let wanted = format!(r#""effortLevel":"{level}""#);
        b.lines("input").iter().any(|l| l.contains(&wanted))
    };
    s.set_effort(Some("max")).await.unwrap();
    assert!(wait_for(|| async { told("max") }).await);
    // Back to the usual one, which is the person's and not the model's.
    s.set_effort(None).await.unwrap();
    assert!(wait_for(|| async { told("low") }).await);
    assert_eq!(now(), None);

    s.set_effort(Some("medium")).await.unwrap();
    switch(&s, "codex").await;
    assert_eq!(now(), None, "another engine starts with its own");
    switch(&s, "claude-code").await;
    assert_eq!(now().as_deref(), Some("medium"));
    let stored = store::get(&b.db, &s.id).await.unwrap().unwrap();
    assert_eq!(stored.effort.as_deref(), Some("medium"));
}

fn asked(s: &SessionHandle) -> usize {
    let all = events(s);
    all.iter().filter(|e| e["type"] == "ask_opened").count()
}

#[tokio::test]
async fn skipping_everything_asks_nothing_until_it_is_turned_off() {
    let b = Bench::new();
    let host = b.host(quick());
    let mut new = new_session();
    new.mode = Some("bypassPermissions".into());
    assert!(new.skips_everything() && new.loosens_approvals());
    let s = host.create(new).await.unwrap();
    let mode = || s.status.borrow().session.mode.clone();
    assert_eq!(mode(), "bypassPermissions");
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(asked(&s), 0);
    assert!(said(&events(&s)).contains("Did it."));
    // Claude refuses its own way as root, so it is never told of it.
    let start = &b.lines("starts")[0];
    assert!(start.contains("--permission-mode default"), "{start}");
    assert!(!start.contains("bypass") && !start.contains("dangerous"));

    // In the same process, at once.
    s.set_mode("default").await.unwrap();
    prompt(&s, "b", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    assert_eq!(asked(&s), 1);
    s.cancel().await.unwrap();
    assert!(wait_for(|| async { !s.status.borrow().session.state.is_busy() }).await);
    assert_eq!(b.lines("starts").len(), 1);
}

#[tokio::test]
async fn skipping_everything_ends_with_the_server() {
    let b = Bench::new();
    let host = b.host(quick());
    let s = host.create(new_session()).await.unwrap();
    s.set_mode("bypassPermissions").await.unwrap();
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    host.shutdown().await;

    // Also what a row says that something else wrote.
    let host = b.host(quick());
    let s = host.get(&s.id).await.unwrap();
    assert_eq!(s.status.borrow().session.mode, "default");
    let told = |s: &SessionHandle| {
        let all = events(s);
        all.iter().filter(|e| e["code"] == "asks_again").count()
    };
    assert_eq!(told(&s), 1);
    prompt(&s, "b", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    host.shutdown().await;
    let host = b.host(quick());
    assert_eq!(told(&*host.get(&s.id).await.unwrap()), 1, "said once");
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
    let refused = create(|n| n.mode = Some("yolo".into())).await;
    assert_eq!(refused.err().unwrap().code, "invalid_mode");
    // Claude's own.
    let refused = create(|n| {
        n.engine_id = "codex".into();
        n.mode = Some("autoReview".into());
    });
    assert_eq!(refused.await.err().unwrap().code, "invalid_mode");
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
        owner: Some(true),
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
        &json!({ "via": "device", "device_id": "phone", "name": "Ned's phone", "owner": true })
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

// ─── the terminal (docs/chat/spec.md §8) ────────────────────────────────────

fn who(name: &str) -> Actor {
    Actor {
        via: "device".into(),
        device_id: None,
        name: Some(name.into()),
        owner: None,
    }
}

/// A conversation with one finished turn.
async fn spoken(host: &SessionHost) -> Arc<SessionHandle> {
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "first", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    s
}

async fn open(s: &SessionHandle) -> TerminalInfo {
    let t = s.open_terminal(who("desk"), 24, 80).await.unwrap();
    assert_eq!(state(s), LiveState::InTerminal);
    assert_eq!(s.status.borrow().controller(), "terminal");
    t
}

fn code<T: std::fmt::Debug>(r: Result<T, HostError>) -> &'static str {
    r.unwrap_err().code
}

/// The terminal's engine has written its line: it is really running.
async fn in_screen(b: &Bench, n: usize) {
    assert!(wait_for(|| async { b.lines("terminals").len() == n }).await);
}

/// The model is settled when it is made, the effort at each start, here and in a terminal.
#[tokio::test]
async fn claude_starts_as_the_person_set() {
    let b = Bench::new();
    let set = |engines: Value| {
        let file = crate::server::shared::settings::scope::personal_path(&b.work);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, json!({ "engines": engines }).to_string()).unwrap();
    };
    set(json!({ "claudeModel": "opus", "claudeEffort": "high",
                "claudeConversationMode": "bypassPermissions" }));
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let opus = crate::server::shared::model_catalog::find_model("opus").unwrap();
    let start = b.lines("starts")[0].clone();
    assert!(start.contains(&format!("--model {}", opus.id)), "{start}");
    assert!(start.contains("--effort high"), "{start}");
    // The mode is for the screen to offer: whoever names none asks first.
    assert_eq!(s.status.borrow().session.mode, "default");

    // A model that was chosen stays chosen, whatever is usual.
    let mut chosen = new_session();
    chosen.model = Some("haiku".into());
    let other = host.create(chosen).await.unwrap();
    assert_eq!(
        other.status.borrow().session.model.as_deref(),
        Some("haiku")
    );

    set(json!({ "claudeModel": "haiku", "claudeEffort": "low" }));
    open(&s).await;
    in_screen(&b, 1).await;
    let there = b.lines("terminals")[0].clone();
    assert!(there.contains(&format!("--model {}", opus.id)), "{there}");
    assert!(there.contains("--effort low"), "{there}");
}

#[tokio::test]
async fn a_conversation_goes_to_a_terminal_and_comes_back() {
    let b = Bench::new();
    let (host, pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    assert!(s.status.borrow().capabilities.open_in_terminal);
    s.set_mode("plan").await.unwrap();
    let ours = b.pid();

    let t = open(&s).await;
    assert!(!alive(ours), "the host's own engine went first");
    in_screen(&b, 1).await;
    let args = b.lines("terminals")[0].clone();
    let id = s.status.borrow().session.external_id.clone().unwrap();
    assert!(args.contains(&format!("--resume {id} --permission-mode plan")));
    assert!(args.contains(&format!("--settings /hooks/{}.json", t.terminal_id)));
    assert_eq!(b.status(&s.id).await, "done");

    // Read only, from every device, and nothing changes underneath.
    assert_eq!(code(prompt(&s, "x", "hi").await), "in_terminal");
    assert_eq!(code(s.set_mode("default").await), "in_terminal");
    assert_eq!(code(s.set_model("opus").await), "in_terminal");
    assert_eq!(code(s.set_effort(Some("high")).await), "in_terminal");
    assert_eq!(code(s.archive(true).await), "in_terminal");
    assert_eq!(code(host.delete(&s.id).await), "in_terminal");
    assert_eq!(
        code(s.take_back(false, who("phone")).await),
        "terminal_running"
    );
    assert_eq!(s.cancel().await, Ok(false));
    s.rename("Still mine to name").await.unwrap();
    assert_eq!(b.running("terminals"), 1, "and it was left alone");

    // The person leaves Claude there: nobody has to press anything.
    pty.write(t.pty_id.as_ref().unwrap(), b"exit\n").unwrap();
    reaches(&s, LiveState::Parked).await;
    assert_eq!(s.status.borrow().controller(), "conversation");
    assert_eq!(
        s.take_back(false, who("phone")).await,
        Ok(()),
        "already back"
    );
    // The refused message was not taken, so the same one can go now.
    assert_eq!(prompt(&s, "x", "hi").await, Ok(PromptOutcome::Running));
    reaches(&s, LiveState::Idle).await;
    let args = b.lines("starts").last().unwrap().clone();
    assert!(args.contains(&format!("--resume {id}")));

    let e = events(&s);
    let opened = of_type(&e, "terminal_opened");
    let closed = of_type(&e, "terminal_closed");
    assert_eq!((opened.len(), closed.len()), (1, 1));
    assert_eq!(opened[0]["by"]["name"], "desk");
    assert_eq!(closed[0]["reason"], "exited");
    assert!(closed[0]["message"]
        .as_str()
        .unwrap()
        .contains("isn't shown here"));
}

#[tokio::test]
async fn ending_it_from_here_is_asked_for_and_recorded() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    open(&s).await;
    in_screen(&b, 1).await;
    s.take_back(true, who("phone")).await.unwrap();
    assert_eq!(state(&s), LiveState::Parked);
    assert_eq!(b.running("terminals"), 0);
    let e = events(&s);
    let closed = of_type(&e, "terminal_closed")[0];
    assert_eq!(
        (&closed["reason"], &closed["by"]["name"]),
        (&json!("ended"), &json!("phone"))
    );

    // One that won't go when asked is made to. Until it has gone, the
    // conversation stays there.
    std::fs::write(b.work.join("stays"), "").unwrap();
    open(&s).await;
    in_screen(&b, 2).await;
    s.take_back(true, who("phone")).await.unwrap();
    assert_eq!(b.running("terminals"), 0);
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn a_closed_terminal_gives_it_back_only_once_the_engine_has_gone() {
    let b = Bench::new();
    let (host, pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    // A closed terminal tab.
    let t = open(&s).await;
    in_screen(&b, 1).await;
    pty.kill(t.pty_id.as_ref().unwrap()).unwrap();
    reaches(&s, LiveState::Parked).await;

    // The installed command can be a script: it is gone, and the engine
    // isn't yet.
    std::fs::write(b.work.join("lingers"), "").unwrap();
    let t = open(&s).await;
    in_screen(&b, 2).await;
    // From here on it outlives its terminal. Before, closing that ends it.
    assert!(wait_for(|| async { !b.lines("lingering").is_empty() }).await);
    let left: i32 = b.lines("lingering")[0].parse().unwrap();
    let pty_id = t.pty_id.unwrap();
    pty.write(&pty_id, b"exit\n").unwrap();
    pty.wait_for_exit(&pty_id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(code(prompt(&s, "a", "hi").await), "in_terminal");
    assert_eq!(
        code(s.take_back(false, who("desk")).await),
        "terminal_running"
    );
    assert!(alive(left));
    std::fs::remove_file(b.work.join("lingers")).unwrap();
    reaches(&s, LiveState::Parked).await;
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn a_terminal_is_refused_when_it_would_not_help() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = host.create(new_session()).await.unwrap();
    let open = || s.open_terminal(who("desk"), 24, 80);
    assert_eq!(code(open().await), "nothing_to_resume");
    prompt(&s, "a", "hold").await.unwrap();
    assert_eq!(code(open().await), "busy");
    std::fs::write(b.work.join("gate"), "").unwrap();
    reaches(&s, LiveState::Idle).await;
    s.archive(true).await.unwrap();
    assert_eq!(code(open().await), "archived");
    s.archive(false).await.unwrap();

    // One that ends at once says why, and gives the conversation back.
    std::fs::write(b.work.join("no-terminal"), "").unwrap();
    open().await.unwrap();
    reaches(&s, LiveState::Parked).await;
    let e = events(&s);
    let why = of_type(&e, "terminal_closed")[0]["message"]
        .as_str()
        .unwrap();
    assert!(why.contains("couldn't continue"), "{why}");

    // A host that has no terminals doesn't offer any.
    let host = Bench::new();
    let s = spoken(&host.host(quick())).await;
    assert!(!s.status.borrow().capabilities.open_in_terminal);
    assert_eq!(
        code(s.open_terminal(who("desk"), 24, 80).await),
        "unsupported"
    );
}

#[tokio::test]
async fn held_messages_stay_held_through_a_terminal() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = host.create(new_session()).await.unwrap();
    prompt(&s, "a", "slow").await.unwrap();
    prompt(&s, "b", "later").await.unwrap();
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let waiting = (vec!["b".to_string()], Some("cancelled"));
    assert_eq!(held(&s), waiting);
    open(&s).await;
    assert_eq!(code(s.release_queue().await), "in_terminal");
    assert_eq!(held(&s), waiting);
    s.take_back(true, who("desk")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!((state(&s), held(&s)), (LiveState::Parked, waiting));
    s.release_queue().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    assert_eq!(held(&s), (vec![], None));
}

/// Watches the processes themselves: `true` once an engine of the host and
/// one in a terminal were running at the same time.
fn both_at_once(b: &Bench) -> (Arc<AtomicBool>, tokio::task::JoinHandle<()>) {
    let seen = Arc::new(AtomicBool::new(false));
    let (flag, work) = (seen.clone(), b.work.clone());
    let watch = tokio::spawn(async move {
        let running = |file: &str| {
            let lines = std::fs::read_to_string(work.join(file)).unwrap_or_default();
            let mut pids = lines
                .lines()
                .filter_map(|l| l.split(' ').next()?.parse().ok());
            pids.any(alive)
        };
        loop {
            // The second look rules out one that ended in between.
            if running("starts") && running("terminals") && running("starts") {
                flag.store(true, Ordering::SeqCst);
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    (seen, watch)
}

/// Two devices, and everything that moves a conversation between the two
/// sides, all at once and in every order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_race_makes_both_sides_controllers() {
    let b = Bench::new();
    let (host, pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let (seen, watch) = both_at_once(&b);
    // Pressed twice, on two devices, as a message goes out.
    for round in 0..4 {
        let message = format!("r{round}");
        let (x, p, y) = tokio::join!(
            s.open_terminal(who("desk"), 24, 80),
            prompt(&s, &message, "hi"),
            s.open_terminal(who("phone"), 24, 80),
        );
        match (&x, &y) {
            (Ok(x), Ok(y)) => assert_eq!(x.terminal_id, y.terminal_id),
            _ => {
                for r in [&x, &y] {
                    assert!(r.is_ok() || r.as_ref().unwrap_err().code == "busy", "{r:?}");
                }
            }
        }
        if let Err(e) = p {
            assert_eq!(e.code, "in_terminal");
        }
        let settled = wait_for(|| async { !state(&s).is_busy() }).await;
        assert!(settled);
        // Really running there, however busy this machine is: only then can
        // the watch see an overlap.
        in_screen(&b, round + 1).await;
        s.take_back(true, who("phone")).await.unwrap();
    }
    let devices = (0..4u64).map(|device| {
        let (s, pty) = (s.clone(), pty.clone());
        tokio::spawn(async move {
            for i in 0..12u64 {
                match (device * 7 + i * 5) % 6 {
                    0 | 1 => drop(s.open_terminal(who("d"), 24, 80).await),
                    2 => drop(prompt(&s, &format!("p{device}-{i}"), "hi").await),
                    3 => drop(s.take_back(true, who("d")).await),
                    4 => drop(s.take_back(false, who("d")).await),
                    _ => {
                        let t = s.status.borrow().terminal.clone();
                        if let Some(id) = t.and_then(|t| t.pty_id) {
                            let _ = pty.kill(&id);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(3 * device)).await;
            }
        })
    });
    for device in devices.collect::<Vec<_>>() {
        device.await.unwrap();
    }
    s.take_back(true, who("desk")).await.unwrap();
    let settled = wait_for(|| async { !state(&s).is_busy() && held(&s).0.is_empty() }).await;
    assert!(settled, "{:?}", s.status.borrow());
    prompt(&s, "last", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    watch.abort();
    assert!(!seen.load(Ordering::SeqCst), "both sides had it at once");
    let e = events(&s);
    let (opened, closed) = (
        of_type(&e, "terminal_opened"),
        of_type(&e, "terminal_closed"),
    );
    assert_eq!(opened.len(), closed.len());
}

#[tokio::test]
async fn a_terminal_that_outlives_the_server_keeps_the_conversation() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let id = s.id.clone();
    open(&s).await;
    in_screen(&b, 1).await;
    // The server is gone without a word. `_pty` stands for an engine that
    // survived its terminal.
    drop((s, host));

    let (host, _) = b.host_with_terminals();
    host.recover().await;
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::InTerminal);
    let t = s.status.borrow().terminal.clone().unwrap();
    assert_eq!((t.pty_id, t.by.name.as_deref()), (None, Some("desk")));
    assert_eq!(b.running("terminals"), 1, "a person's: not ended for them");
    assert_eq!(code(prompt(&s, "a", "hi").await), "in_terminal");
    assert_eq!(
        code(s.take_back(false, who("desk")).await),
        "terminal_running"
    );
    s.take_back(true, who("desk")).await.unwrap();
    assert_eq!(b.running("terminals"), 0);
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn a_restart_finds_the_terminal_gone_or_goes_on_waiting_for_it() {
    let b = Bench::new();
    let (host, pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let id = s.id.clone();
    let t = open(&s).await;
    in_screen(&b, 1).await;
    drop((s, host));
    let (host, _) = b.host_with_terminals();
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::InTerminal);
    // It leaves now. No terminal of this server's tells it so.
    pty.kill(t.pty_id.as_ref().unwrap()).unwrap();
    reaches(&s, LiveState::Parked).await;

    let t = open(&s).await;
    in_screen(&b, 2).await;
    drop((s, host));
    pty.kill(t.pty_id.as_ref().unwrap()).ok();
    let last = b.pids("terminals")[1];
    unsafe { libc::kill(last, libc::SIGKILL) };
    assert!(wait_for(|| async { !alive(last) }).await);
    let (host, _) = b.host_with_terminals();
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::Parked);
    let e = events(&s);
    assert_eq!(
        of_type(&e, "terminal_closed").last().unwrap()["reason"],
        "lost"
    );
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn a_server_that_died_while_handing_over_looks_before_it_acts() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let id = s.id.clone();
    host.shutdown().await;
    let mut row = store::get(&b.db, &id).await.unwrap().unwrap();
    drop((s, host));
    // Written down, and then nothing: no pid, nothing in the log.
    row.state = LiveState::InTerminal;
    store::update(&b.db, &row).await.unwrap();

    let external = row.external_id.clone().unwrap();
    let mut screen = tokio::process::Command::new(stub_claude())
        .args(["--resume", &external])
        .current_dir(&b.work)
        .stdin(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    in_screen(&b, 1).await;
    let (host, _) = b.host_with_terminals();
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::InTerminal, "somebody has it");
    drop(screen.stdin.take());
    screen.wait().await.unwrap();
    reaches(&s, LiveState::Parked).await;
    drop((s, host));

    store::update(&b.db, &row).await.unwrap();
    let (host, _) = b.host_with_terminals();
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::Parked, "nobody has it");
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
}

#[tokio::test]
async fn stopping_the_server_ends_the_terminal_and_says_so() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let id = s.id.clone();
    open(&s).await;
    in_screen(&b, 1).await;
    host.shutdown().await;
    assert_eq!(b.running("terminals"), 0);
    drop((s, host));
    let (host, _) = b.host_with_terminals();
    let s = host.get(&id).await.unwrap();
    assert_eq!(state(&s), LiveState::Parked);
    let e = events(&s);
    let closed = of_type(&e, "terminal_closed");
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0]["reason"], "lost");
}

#[tokio::test]
async fn a_conversation_resumed_by_hand_is_left_to_whoever_did() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let s = spoken(&host).await;
    let external = s.status.borrow().session.external_id.clone().unwrap();
    let ours = b.pid();
    let mut by_hand = tokio::process::Command::new(stub_claude())
        .args(["--resume", &external])
        .current_dir(&b.work)
        .stdin(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    in_screen(&b, 1).await;
    assert_eq!(code(prompt(&s, "a", "hi").await), "open_elsewhere");
    assert!(!alive(ours), "ours has missed what was said there");
    assert_eq!(state(&s), LiveState::Parked);
    let opened = s.open_terminal(who("desk"), 24, 80).await;
    assert_eq!(code(opened), "open_elsewhere");
    assert_eq!(b.lines("starts").len(), 1);
    assert!(by_hand.try_wait().unwrap().is_none(), "not ours to end");
    drop(by_hand.stdin.take());
    by_hand.wait().await.unwrap();
    assert_eq!(prompt(&s, "a", "hi").await, Ok(PromptOutcome::Running));
    reaches(&s, LiveState::Idle).await;

    // An Ikenga terminal asks first.
    let cmd = |id: &str| {
        vec![
            "bash".to_string(),
            "-c".into(),
            format!("claude --resume '{id}'"),
        ]
    };
    let ours = b.pid();
    host.let_go_for(&cmd("another")).await.unwrap();
    assert!(alive(ours));
    host.let_go_for(&cmd(&external)).await.unwrap();
    assert!(!alive(ours), "the engine that was idle here made way");
    prompt(&s, "b", "slow").await.unwrap();
    assert_eq!(
        code(host.let_go_for(&cmd(&external)).await),
        "open_in_conversation"
    );
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    open(&s).await;
    assert_eq!(
        code(host.let_go_for(&cmd(&external)).await),
        "open_in_conversation"
    );
}

#[tokio::test]
async fn what_began_in_a_terminal_continues_here_once_it_is_free() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let external = uuid::Uuid::new_v4().to_string();
    let adopt = || host.adopt("claude-code", &external, |_| Ok(()));
    let code = |r: Result<Arc<SessionHandle>, HostError>| r.err().unwrap().code;
    assert_eq!(code(adopt().await), "not_found");
    assert_eq!(
        code(host.adopt("opencode", "ses_x", |_| Ok(())).await),
        "unsupported"
    );
    assert_eq!(
        code(host.adopt("claude-code", "../x", |_| Ok(())).await),
        "unsupported"
    );

    // The folder comes from Claude's own transcript, not from the caller.
    let there = b.root.join("there");
    let dir = b.work.join(".claude/projects/-there");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(&there).unwrap();
    let said = json!({
        "type": "user", "sessionId": external, "cwd": there, "timestamp": "2026-12-22T10:00:00Z",
        "message": { "role": "user", "content": "Fix the login page" },
    });
    std::fs::write(dir.join(format!("{external}.jsonl")), format!("{said}\n")).unwrap();
    let refuse = |_: &str| Err(HostError::new("invalid_cwd", "no"));
    assert_eq!(
        code(host.adopt("claude-code", &external, refuse).await),
        "invalid_cwd"
    );

    let mut screen = tokio::process::Command::new(stub_claude())
        .args(["--resume", &external])
        .current_dir(&b.work)
        .stdin(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    in_screen(&b, 1).await;
    assert_eq!(code(adopt().await), "terminal_running");
    drop(screen.stdin.take());
    screen.wait().await.unwrap();

    // Two devices press it: one conversation.
    let (x, y) = tokio::join!(adopt(), adopt());
    let (s, y) = (x.unwrap(), y.unwrap());
    assert_eq!(s.id, y.id);
    let row = s.status.borrow().session.clone();
    assert_eq!(row.cwd, there.to_string_lossy());
    assert_eq!(row.title.as_deref(), Some("Fix the login page"));
    assert_eq!(row.state, LiveState::Parked);
    assert_eq!(events(&s)[0]["code"], "from_terminal");
    prompt(&s, "a", "hi").await.unwrap();
    reaches(&s, LiveState::Idle).await;
    let args = std::fs::read_to_string(there.join("starts")).unwrap();
    assert!(args.contains(&format!("--resume {external}")));
}

/// docs/chat/spec.md §6.7: its own name for it is gone with the
/// conversation, until the person goes on with it in a terminal.
#[tokio::test]
async fn what_began_in_a_terminal_is_out_of_the_lists_once_deleted_until_used_again() {
    use std::io::Write;
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let external = uuid::Uuid::new_v4().to_string();
    let projects = b.work.join(".claude/projects");
    std::fs::create_dir_all(projects.join("-work")).unwrap();
    let transcript = projects.join(format!("-work/{external}.jsonl"));
    let say = |at: i64, text: &str| {
        let at = chrono::DateTime::from_timestamp_millis(at).unwrap();
        let line = json!({
            "type": "user", "sessionId": external, "cwd": b.work, "timestamp": at.to_rfc3339(),
            "message": { "role": "user", "content": text },
        });
        let mut opts = std::fs::OpenOptions::new();
        let mut file = opts.create(true).append(true).open(&transcript).unwrap();
        writeln!(file, "{line}").unwrap();
    };
    let cache = b.root.join("chi-cache");
    // (listed, as Claude's own session rather than as a conversation)
    let listed = || async {
        let reach = crate::server::shared::projects::FsReach::Follow;
        let rows = crate::server::shared::chi::list_merged(
            &b.db,
            None,
            None,
            Some(&projects),
            reach,
            Some(&cache),
        );
        let rows = rows.await.unwrap();
        let mine = rows
            .iter()
            .filter(|r| r.external_id.as_deref() == Some(&external));
        mine.map(|r| r.run_id == external).collect::<Vec<_>>()
    };
    let found = || async {
        let v = host.search(None, "login page", None).await.unwrap();
        v["titles"].as_array().unwrap().len()
    };

    say(log::now_ms() - 60_000, "Fix the login page");
    assert_eq!((listed().await, found().await), (vec![true], 0));
    let adopt = || host.adopt("claude-code", &external, |_| Ok(()));
    let s = adopt().await.unwrap();
    assert_eq!((listed().await, found().await), (vec![false], 1));

    host.delete(&s.id).await.unwrap();
    assert!(transcript.exists(), "Claude's own is Claude's");
    assert_eq!((listed().await, found().await), (vec![], 0));

    // Used again: theirs once more, and the conversation still gone.
    say(log::now_ms() + 10_000, "And the logout page");
    assert_eq!((listed().await, found().await), (vec![true], 0));
    // It can be continued here again, as a new one.
    let again = adopt().await.unwrap();
    assert_ne!(again.id, s.id);
    assert_eq!((listed().await, found().await), (vec![false], 1));
}

// ─── what is spent ──────────────────────────────────────────────────────────

mod spent {
    use super::*;
    use crate::access::spending::tests::{connected, owner, person_limit};
    use crate::access::store::AccessStore;
    use crate::server::shared::spending::{Billing, Spending};

    async fn kept(b: &Bench, paid_by: Billing) -> (AccessStore, Arc<Spending>, SessionHost) {
        let (store, spending) = connected(Some(b.db.clone())).await;
        spending.now_paid_by("claude-code", paid_by);
        let host = b.host(quick()).spending(Some(spending.clone()));
        (store, spending, host)
    }

    fn held(s: &SessionHandle) -> Option<&'static str> {
        s.status.borrow().held
    }

    fn limit_notices(s: &SessionHandle) -> usize {
        let e = events(s);
        let notices = of_type(&e, "notice");
        notices
            .iter()
            .filter(|n| n["code"] == "spending_limit")
            .count()
    }

    async fn spent(store: &AccessStore) -> Value {
        owner(store, "spending_overview", json!({})).await
    }

    async fn spent_is(store: &AccessStore, usd: f64) {
        let ok = wait_for(|| async { spent(store).await["total_usd"] == usd }).await;
        assert!(ok, "{}", spent(store).await);
    }

    /// Two conversations can't spend the same money, and what waits goes on
    /// by itself once the owner allows more.
    #[tokio::test]
    async fn at_the_limit_a_prompt_waits_until_more_is_allowed() {
        let b = Bench::new();
        let (store, _spending, host) = kept(&b, Billing::Key).await;
        person_limit(&store, 0.15).await;
        let one = host.create(new_session()).await.unwrap();
        let two = host.create(new_session()).await.unwrap();

        let sent = prompt(&one, "a1", "hold").await;
        assert_eq!(sent, Ok(PromptOutcome::Running));
        // All that is left is set aside for the first one.
        let sent = prompt(&two, "b1", "hi").await;
        assert_eq!(sent, Ok(PromptOutcome::Queued));
        assert_eq!(held(&two), Some("spending_limit"));
        assert_eq!(limit_notices(&two), 1);
        // The engine writes this down once it is up, which can take a while.
        let ok = wait_for(|| async { !b.lines("starts").is_empty() }).await;
        assert!(ok, "the first one started");
        assert_eq!(b.lines("starts").len(), 1);
        assert!(
            b.lines("starts")[0].contains("--max-budget-usd 0.1350"),
            "{:?}",
            b.lines("starts")
        );

        // The first leaves 5 cents, so the second starts, and uses them up.
        std::fs::write(b.work.join("gate"), "").unwrap();
        spent_is(&store, 0.2).await;
        reaches(&two, LiveState::Idle).await;
        assert_eq!(held(&two), None);

        let sent = prompt(&one, "a2", "more").await;
        assert_eq!(sent, Ok(PromptOutcome::Queued));
        let sent = prompt(&two, "b2", "more").await;
        assert_eq!(sent, Ok(PromptOutcome::Queued));
        assert_eq!(b.lines("starts").len(), 2, "nothing new was started");
        let asked = spent(&store).await["requests"].clone();
        assert_eq!(asked.as_array().unwrap().len(), 1, "{asked}");
        let ok = wait_for(|| async { b.open_rows("spending").await.len() == 1 }).await;
        assert!(ok, "the owner is asked once");

        owner(
            &store,
            "spending_answer",
            json!({
                "request_id": asked[0]["id"],
                "decision": { "kind": "allow", "extra_usd": 5.0 },
            }),
        )
        .await;
        for s in [&one, &two] {
            let ok = wait_for(|| async {
                of_type(&events(s), "turn_ended").len() == 2 && held(s).is_none()
            })
            .await;
            assert!(ok, "{:?}", s.status.borrow());
        }
        let ok = wait_for(|| async { b.open_rows("spending").await.is_empty() }).await;
        assert!(ok, "the request is answered");
        host.shutdown().await;
    }

    #[tokio::test]
    async fn a_persons_own_sign_in_is_in_no_limit() {
        let b = Bench::new();
        let (store, _spending, host) = kept(&b, Billing::OwnSignIn).await;
        person_limit(&store, 0.05).await;
        let s = host.create(new_session()).await.unwrap();
        for id in ["c1", "c2", "c3"] {
            assert_eq!(prompt(&s, id, "hi").await, Ok(PromptOutcome::Running));
            reaches(&s, LiveState::Idle).await;
        }
        assert!(!b.lines("starts")[0].contains("--max-budget-usd"));
        let ok = wait_for(|| async { spent(&store).await["own_sign_in_usd"] == 0.3 }).await;
        assert!(ok, "{}", spent(&store).await);
        assert_eq!(spent(&store).await["total_usd"], 0.0);
        host.shutdown().await;
    }

    /// Held over a restart, and counted once: the engine's total goes on from
    /// where it was.
    #[tokio::test]
    async fn what_waits_at_the_limit_still_waits_after_a_restart() {
        let b = Bench::new();
        let (store, spending, host) = kept(&b, Billing::Key).await;
        person_limit(&store, 0.1).await;
        let s = host.create(new_session()).await.unwrap();
        assert_eq!(prompt(&s, "c1", "hi").await, Ok(PromptOutcome::Running));
        spent_is(&store, 0.1).await;
        reaches(&s, LiveState::Idle).await;
        assert_eq!(prompt(&s, "c2", "more").await, Ok(PromptOutcome::Queued));
        let id = s.id.clone();
        host.shutdown().await;
        drop((s, host));

        let host = b.host(quick()).spending(Some(spending));
        let s = host.get(&id).await.unwrap();
        assert_eq!(held(&s), Some("spending_limit"));
        assert_eq!(s.status.borrow().queue.len(), 1);
        assert_eq!(b.lines("starts").len(), 1);
        person_limit(&store, 5.0).await;
        let ok = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 2 }).await;
        assert!(ok, "{:?}", s.status.borrow());
        assert_eq!(limit_notices(&s), 1, "said once");
        host.shutdown().await;
    }

    /// Every engine of a conversation spends the same person's money, and
    /// each one's count is its own. What was spent before a switch still
    /// counts, for the agent whose conversation it is.
    #[tokio::test]
    async fn the_limit_holds_over_a_change_of_engine() {
        let b = Bench::new();
        let (store, spending, host) = kept(&b, Billing::Key).await;
        let host = with_second(host);
        person_limit(&store, 0.45).await;
        let s = host.create(new_session()).await.unwrap();
        says(&s, "a", "one").await;
        // The agent is known by what Claude calls the conversation.
        let claude = s.status.borrow().session.external_id.clone().unwrap();
        let pool = b.db.ensure_pool().await.unwrap();
        sqlx::query(
            "INSERT INTO iyke_seats \
             (id, project_id, name, engine_id, external_id, created_at, last_active_at) \
             VALUES ('seat', 'p', 'wren', 'claude-code', ?, 0, 0)",
        )
        .bind(&claude)
        .execute(&pool)
        .await
        .unwrap();
        says(&s, "b", "two").await;
        switch(&s, "codex").await;
        says(&s, "c", "three").await;
        says(&s, "d", "four").await;
        spent_is(&store, 0.4).await;

        // Claude has what is left, and not what it had before.
        switch(&s, "claude-code").await;
        says(&s, "e", "five").await;
        let start = b.lines("starts").pop().unwrap();
        assert!(start.contains(&format!("--resume {claude}")), "{start}");
        assert!(start.contains("--max-budget-usd 0.0450"), "{start}");
        spent_is(&store, 0.5).await;
        let of_agent = || async {
            let agents = spent(&store).await["agents"].clone();
            let agents = agents.as_array().unwrap().clone();
            agents.into_iter().find(|a| a["name"] == "wren").unwrap()
        };
        assert_eq!(of_agent().await["spent_usd"], 0.4, "all but the first");

        assert_eq!(prompt(&s, "f", "six").await, Ok(PromptOutcome::Queued));
        assert_eq!(held(&s), Some("spending_limit"));
        let id = s.id.clone();
        host.shutdown().await;
        drop((s, host));
        let host = with_second(b.host(quick()).spending(Some(spending)));
        let s = host.get(&id).await.unwrap();
        assert_eq!(held(&s), Some("spending_limit"));
        assert_eq!(b.lines("starts").len(), 3);

        // The other engine has no amount it can be told, and waits as well.
        switch(&s, "codex").await;
        assert_eq!(prompt(&s, "f2", "and").await, Ok(PromptOutcome::Queued));
        assert_eq!(held(&s), Some("spending_limit"));
        assert_eq!(b.lines("starts").len(), 3, "a switch is no way around it");
        s.unqueue("f2".into()).await.unwrap();
        // With more allowed, what waits goes to it, and counts.
        person_limit(&store, 0.55).await;
        spent_is(&store, 0.6).await;
        reaches(&s, LiveState::Idle).await;
        assert_eq!(held(&s), None);
        let e = events(&s);
        let total = of_type(&e, "turn_ended").pop().unwrap()["cost_total_usd"].clone();
        assert!((total.as_f64().unwrap() - 0.6).abs() < 1e-9, "{total}");
        assert_eq!(of_agent().await["spent_usd"], 0.5);

        // Back with Claude, nothing starts until more is allowed.
        switch(&s, "claude-code").await;
        assert_eq!(prompt(&s, "g", "seven").await, Ok(PromptOutcome::Queued));
        assert_eq!(held(&s), Some("spending_limit"));
        assert_eq!(b.lines("starts").len(), 4);
        person_limit(&store, 5.0).await;
        let ok = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 7 }).await;
        assert!(ok, "{:?}", s.status.borrow());
        host.shutdown().await;
    }

    /// Codex and OpenCode can't be told what they may spend. They start as
    /// always while something is left, and wait for the owner after that.
    #[tokio::test]
    async fn an_engine_without_a_budget_waits_at_the_limit_too() {
        let b = Bench::new();
        let (store, spending, host) = kept(&b, Billing::Key).await;
        let host = with_second(host);
        let on_codex = || NewSession {
            engine_id: "codex".into(),
            ..new_session()
        };
        // Without a limit nothing is in its way.
        let s = host.create(on_codex()).await.unwrap();
        says(&s, "a", "one").await;
        says(&s, "b", "two").await;
        spent_is(&store, 0.2).await;
        person_limit(&store, 0.25).await;
        says(&s, "c", "three").await;
        spent_is(&store, 0.3).await;
        assert_eq!(b.lines("starts").len(), 1, "one process for all of them");
        assert!(!b.lines("starts")[0].contains("--max-budget-usd"));

        assert_eq!(prompt(&s, "d", "four").await, Ok(PromptOutcome::Queued));
        assert_eq!(held(&s), Some("spending_limit"));
        assert_eq!(limit_notices(&s), 1);
        let asked = spent(&store).await["requests"].clone();
        assert_eq!(asked.as_array().unwrap().len(), 1, "{asked}");
        owner(
            &store,
            "spending_answer",
            json!({
                "request_id": asked[0]["id"],
                "decision": { "kind": "allow", "extra_usd": 5.0 },
            }),
        )
        .await;
        let ok = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 4 }).await;
        assert!(ok, "{:?}", s.status.borrow());

        // One's own plan is in no limit, whichever engine it is for.
        person_limit(&store, 0.05).await;
        spending.now_paid_by("codex", Billing::OwnSignIn);
        let own = host.create(on_codex()).await.unwrap();
        says(&own, "e", "five").await;
        says(&own, "f", "six").await;
        host.shutdown().await;
    }

    /// What no engine says can't be counted, so the person is told, once.
    #[tokio::test]
    async fn a_cost_nobody_knows_is_said_once_where_a_limit_is_set() {
        let b = Bench::new();
        let (store, spending, host) = kept(&b, Billing::Key).await;
        let host = with_second(host);
        let told = |s: &SessionHandle| {
            let e = events(s);
            let notices = of_type(&e, "notice").into_iter();
            let of = notices.filter(|n| n["code"] == "cost_not_counted");
            of.map(|n| n["message"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        let s = host.create(new_session()).await.unwrap();
        switch(&s, "codex").await;
        says(&s, "a", "unpriced").await;
        assert!(told(&s).is_empty(), "there is no limit to count for");
        person_limit(&store, 5.0).await;
        says(&s, "b", "unpriced").await;
        says(&s, "c", "unpriced").await;
        assert_eq!(told(&s).len(), 1);
        assert!(told(&s)[0].starts_with("Codex doesn't say what this costs"));
        let id = s.id.clone();
        host.shutdown().await;
        drop((s, host));

        let host = with_second(b.host(quick()).spending(Some(spending.clone())));
        let s = host.get(&id).await.unwrap();
        says(&s, "d", "unpriced").await;
        assert_eq!(told(&s).len(), 1, "not again after a restart");

        spending.now_paid_by("codex", Billing::OwnSignIn);
        let own = host.create(new_session()).await.unwrap();
        switch(&own, "codex").await;
        says(&own, "e", "unpriced").await;
        assert!(told(&own).is_empty(), "it is in no limit");
        host.shutdown().await;
    }

    /// One person pays with a key for one engine, and with a sign-in of
    /// their own for another.
    #[tokio::test]
    async fn who_pays_is_asked_again_after_a_change_of_engine() {
        let b = Bench::new();
        let (store, spending, host) = kept(&b, Billing::OwnSignIn).await;
        let host = with_second(host);
        person_limit(&store, 5.0).await;
        let s = host.create(new_session()).await.unwrap();
        says(&s, "a", "one").await;
        switch(&s, "codex").await;
        says(&s, "b", "two").await;
        spent_is(&store, 0.1).await;
        assert_eq!(spent(&store).await["own_sign_in_usd"], 0.1);
        spending.now_paid_by("claude-code", Billing::Key);
        switch(&s, "claude-code").await;
        says(&s, "c", "three").await;
        let start = b.lines("starts").pop().unwrap();
        assert!(start.contains("--max-budget-usd"), "{start}");
        host.shutdown().await;
    }

    /// The model a person set for every start changes nothing about what may
    /// be spent.
    #[tokio::test]
    async fn the_usual_model_starts_within_the_limit() {
        let b = Bench::new();
        let file = crate::server::shared::settings::scope::personal_path(&b.work);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let usual = json!({ "engines": { "claudeModel": "opus", "claudeEffort": "high" } });
        std::fs::write(file, usual.to_string()).unwrap();
        let (store, _spending, host) = kept(&b, Billing::Key).await;
        person_limit(&store, 0.1).await;
        let s = host.create(new_session()).await.unwrap();
        says(&s, "a", "one").await;
        let start = b.lines("starts").pop().unwrap();
        for part in [
            "--model claude-opus",
            "--effort high",
            "--max-budget-usd 0.0900",
        ] {
            assert!(start.contains(part), "{part}: {start}");
        }
        spent_is(&store, 0.1).await;
        assert_eq!(prompt(&s, "b", "two").await, Ok(PromptOutcome::Queued));
        assert_eq!(held(&s), Some("spending_limit"));
        host.shutdown().await;
    }
}

// ─── going on with another engine ───────────────────────────────────────────

/// A second engine that works like the first, so that what is tried is the
/// switch and not another wire format.
struct Second;

impl Driver for Second {
    fn name(&self) -> &'static str {
        "Codex"
    }

    fn capabilities(&self) -> DriverCaps {
        claude::ClaudeDriver.capabilities()
    }

    fn provider(&self, _model: Option<&str>) -> String {
        "openai".into()
    }

    fn start<'a>(
        &'a self,
        env: &'a ChiEnv,
        spec: driver::StartSpec,
        out: driver::EventSink,
    ) -> futures_util::future::BoxFuture<'a, Result<Box<dyn driver::LiveEngine>, String>> {
        claude::ClaudeDriver.start(env, spec, out)
    }

    fn end_leftover(&self, pid: u32) -> futures_util::future::BoxFuture<'_, ()> {
        let ended = async move { claude::ClaudeDriver.end_leftover(pid).await };
        Box::pin(ended)
    }

    fn holders(
        &self,
        _procs: &terminal::Procs,
        _env: &ChiEnv,
        _external_id: &str,
    ) -> std::collections::HashSet<u32> {
        Default::default()
    }
}

fn with_second(mut host: SessionHost) -> SessionHost {
    let shared = Arc::get_mut(&mut host.shared).expect("not in use yet");
    shared.drivers.insert("codex", Arc::new(Second));
    host
}

impl Bench {
    /// The text of every message an engine was sent.
    fn told(&self) -> Vec<String> {
        let lines = self.lines("input");
        let sent = lines.iter().filter_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            (v["type"] == "user").then(|| v["message"]["content"].to_string())
        });
        sent.collect()
    }
}

async fn switch(s: &SessionHandle, engine: &str) {
    s.switch_engine(engine, None, who("desk")).await.unwrap();
    assert_eq!(s.status.borrow().session.engine_id, engine);
}

async fn says(s: &SessionHandle, id: &str, text: &str) {
    prompt(s, id, text).await.unwrap();
    let done = || async {
        let e = events(s);
        let mine = e.iter().position(|e| e["client_id"] == id);
        mine.is_some_and(|at| e[at..].iter().any(|e| e["type"] == "turn_ended"))
    };
    assert!(wait_for(done).await);
    reaches(s, LiveState::Idle).await;
}

#[tokio::test]
async fn another_engine_is_told_what_was_said_once_and_the_first_only_what_it_missed() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    says(&s, "a", "Look at the walrus").await;
    let claude = s.status.borrow().session.external_id.clone().unwrap();
    let pid = b.pid();

    switch(&s, "codex").await;
    assert!(!alive(pid), "never two engines on one conversation");
    assert_eq!(b.lines("starts").len(), 1, "a switch starts nothing");
    assert_eq!(s.status.borrow().session.external_id, None);

    says(&s, "b", "And the heron").await;
    let told = b.told();
    assert!(told[1].contains("<earlier_conversation>"), "{}", told[1]);
    assert!(told[1].contains("Look at the walrus"));
    assert!(told[1].contains("Claude:") && told[1].contains("Hello there."));
    assert!(!b.lines("starts")[1].contains("--resume"), "one of its own");
    says(&s, "c", "And the otter").await;
    assert!(!b.told()[2].contains("earlier_conversation"), "only once");
    let codex = s.status.borrow().session.external_id.clone().unwrap();

    switch(&s, "claude-code").await;
    says(&s, "d", "Now the badger").await;
    assert!(b.lines("starts")[2].contains(&format!("--resume {claude}")));
    let told = b.told();
    assert!(told[3].contains("And the heron") && told[3].contains("And the otter"));
    assert!(told[3].contains("Codex:"));
    assert!(!told[3].contains("walrus"), "it knows that: {}", told[3]);
    switch(&s, "codex").await;
    says(&s, "e", "Last, the newt").await;
    assert!(b.lines("starts")[3].contains(&format!("--resume {codex}")));
    assert!(b.told()[4].contains("badger") && !b.told()[4].contains("otter"));

    // The log keeps what the person wrote, and who answered.
    let e = events(&s);
    let sent = of_type(&e, "user_message");
    assert_eq!(sent[1]["content"][0]["text"], "And the heron");
    let told: Vec<bool> = sent.iter().map(|m| m["told"] == true).collect();
    assert_eq!(told, [false, true, false, true, true]);
    let by: Vec<_> = of_type(&e, "turn_started")
        .iter()
        .map(|t| t["engine"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        by,
        ["claude-code", "codex", "codex", "claude-code", "codex"]
    );
    let change = of_type(&e, "engine_changed")[0];
    assert_eq!(change["name"], "Codex");
    assert_eq!(change["previous"]["engine"], "claude-code");
    assert_eq!(change["carried"], json!({ "messages": 2, "left_out": 0 }));
    assert_eq!(change["by"]["name"], "desk");
}

#[tokio::test]
async fn each_engine_counts_its_own_cost_and_the_conversation_all_of_it() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    // The stub counts 0.1, 0.2 … for as long as one process lives.
    says(&s, "a", "one").await;
    says(&s, "b", "two").await;
    switch(&s, "codex").await;
    says(&s, "c", "three").await;
    says(&s, "d", "four").await;
    let e = events(&s);
    let ends = of_type(&e, "turn_ended");
    let near = |v: &Value, want: f64| (v.as_f64().unwrap() - want).abs() < 1e-9;
    assert!(ends.iter().all(|t| near(&t["cost_usd"], 0.1)), "{ends:?}");
    assert!(ends[1]["cost_engine_usd"].is_null());
    assert!(near(&ends[2]["cost_total_usd"], 0.3) && near(&ends[2]["cost_engine_usd"], 0.1));
    assert!(near(&ends[3]["cost_total_usd"], 0.4) && near(&ends[3]["cost_engine_usd"], 0.2));

    // And the same after a restart.
    let id = s.id.clone();
    host.shutdown().await;
    drop((s, host));
    let host = with_second(b.host(quick()));
    let s = host.get(&id).await.unwrap();
    says(&s, "e", "five").await;
    let e = events(&s);
    // A new process of the stub starts counting again, which is the total.
    let end = of_type(&e, "turn_ended").pop().unwrap();
    assert!(near(&end["cost_usd"], 0.1) && near(&end["cost_total_usd"], 0.5));
}

#[tokio::test]
async fn a_switch_waits_for_nobody_and_never_loosens_the_mode() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    let to = |engine: &'static str| s.switch_engine(engine, None, who("desk"));
    assert_eq!(code(to("nonsense").await), "unsupported_engine");
    prompt(&s, "a", "ask").await.unwrap();
    reaches(&s, LiveState::NeedsYou).await;
    assert_eq!(code(to("codex").await), "busy");
    assert_eq!(s.status.borrow().session.engine_id, "claude-code");
    s.cancel().await.unwrap();
    reaches(&s, LiveState::Idle).await;
    s.archive(true).await.unwrap();
    assert_eq!(code(to("codex").await), "archived");
    s.archive(false).await.unwrap();

    let mode = || s.status.borrow().session.mode.clone();
    for (before, after) in [
        ("bypassPermissions", "default"),
        ("autoReview", "default"),
        ("plan", "plan"),
        ("auto", "auto"),
    ] {
        let other = match s.status.borrow().session.engine_id.as_str() {
            "codex" => "claude-code",
            _ => "codex",
        };
        s.set_mode(before).await.unwrap();
        to(other).await.unwrap();
        assert_eq!(mode(), after, "from {before}");
    }
    let e = events(&s);
    let said: Vec<bool> = of_type(&e, "engine_changed")
        .iter()
        .map(|c| c["message"].as_str().unwrap().contains("asks first"))
        .collect();
    assert_eq!(said, [true, true, false, false]);
}

#[tokio::test]
async fn a_restart_between_the_switch_and_the_message_loses_nothing() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    let id = s.id.clone();
    says(&s, "a", "Look at the walrus").await;
    let claude = s.status.borrow().session.external_id.clone().unwrap();
    switch(&s, "codex").await;
    host.shutdown().await;
    drop((s, host));

    // The switch was logged, and the row never heard of it.
    let pool = b.db.ensure_pool().await.unwrap();
    sqlx::query("UPDATE chi_cache SET engine_id = 'claude-code', external_id = ? WHERE run_id = ?")
        .bind(&claude)
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
    let host = with_second(b.host(quick()));
    let s = host.get(&id).await.unwrap();
    assert_eq!(s.status.borrow().session.engine_id, "codex");
    assert_eq!(s.status.borrow().session.external_id, None);
    says(&s, "b", "And the heron").await;
    assert!(b.told()[1].contains("walrus"));
    host.shutdown().await;
    drop((s, host));

    let host = with_second(b.host(quick()));
    let s = host.get(&id).await.unwrap();
    says(&s, "c", "And the otter").await;
    assert!(!b.told()[2].contains("walrus"), "it has been told");
    switch(&s, "claude-code").await;
    says(&s, "d", "Now the badger").await;
    let start = b.lines("starts").pop().unwrap();
    assert!(start.contains(&format!("--resume {claude}")), "{start}");
    assert!(b.told()[3].contains("heron") && !b.told()[3].contains("walrus"));
}

/// The usual model is for where none is chosen. A conversation that goes to
/// another engine and back, or is opened again, goes on with its own.
#[tokio::test]
async fn a_switched_conversation_keeps_its_model_whatever_is_usual() {
    let b = Bench::new();
    let usual = |model: &str| {
        let file = crate::server::shared::settings::scope::personal_path(&b.work);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(
            file,
            json!({ "engines": { "claudeModel": model } }).to_string(),
        )
        .unwrap();
    };
    let full = |alias: &str| {
        let known = crate::server::shared::model_catalog::find_model(alias);
        known.unwrap().id.clone()
    };
    let (opus, sonnet) = (full("opus"), full("sonnet"));
    let started = |model: &str| {
        let start = b.lines("starts").pop().unwrap();
        assert!(start.contains(&format!("--model {model}")), "{start}");
    };
    usual("opus");
    let host = with_second(b.host(quick()));
    let mut new = new_session();
    new.engine_id = "codex".into();
    let s = host.create(new).await.unwrap();
    let id = s.id.clone();
    let model = |s: &SessionHandle| s.status.borrow().session.model.clone();
    assert_eq!(model(&s), None, "that is for Claude alone");
    says(&s, "a", "Look at the walrus").await;
    // The first time that Claude has it, and nobody named a model.
    switch(&s, "claude-code").await;
    assert_eq!(model(&s), Some(opus));
    says(&s, "b", "And the heron").await;

    let to = Some(sonnet.as_str());
    s.set_model(&sonnet).await.unwrap();
    says(&s, "c", "And the otter").await;
    usual("haiku");
    switch(&s, "codex").await;
    assert_eq!(model(&s), None);
    says(&s, "d", "And the newt").await;
    host.shutdown().await;
    drop((s, host));

    let host = with_second(b.host(quick()));
    let s = host.get(&id).await.unwrap();
    switch(&s, "claude-code").await;
    assert_eq!(model(&s).as_deref(), to);
    says(&s, "e", "And the badger").await;
    started(&sonnet);
    host.shutdown().await;
    drop((s, host));

    let host = with_second(b.host(quick()));
    let s = host.get(&id).await.unwrap();
    assert_eq!(model(&s).as_deref(), to);
    says(&s, "f", "And the mole").await;
    started(&sonnet);
}

/// What Claude keeps from before the switch is this conversation's, so it is no
/// session of its own in the lists, unless somebody goes on with it elsewhere.
#[tokio::test]
async fn claudes_record_is_not_listed_besides_once_another_engine_goes_on() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    says(&s, "a", "Look at the walrus").await;
    let claude = s.status.borrow().session.external_id.clone().unwrap();
    let hidden = |id: &str, later: i64| {
        let at = chrono::Utc::now() + chrono::Duration::seconds(later);
        let left = store::DeletedClaude::read(&b.root.join("chi-cache"));
        left.hides(id, Some(&at.to_rfc3339()))
    };
    assert!(!hidden(&claude, 0), "Claude has it");
    switch(&s, "codex").await;
    assert!(hidden(&claude, 0));
    assert!(!hidden(&claude, 60), "somebody went on with it");
    says(&s, "b", "And the heron").await;
    let codex = s.status.borrow().session.external_id.clone().unwrap();

    // Claude has it again, and the row says so. Only Claude's are noted.
    switch(&s, "claude-code").await;
    assert_eq!(s.status.borrow().session.external_id, Some(claude));
    assert!(!hidden(&codex, 0));
}

/// It died before it said a word: the next message tells it again.
#[tokio::test]
async fn an_engine_that_never_answered_is_told_again() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = host.create(new_session()).await.unwrap();
    says(&s, "a", "Look at the walrus").await;
    switch(&s, "codex").await;
    prompt(&s, "b", "/compact").await.unwrap();
    let n = || async { of_type(&events(&s), "turn_ended").len() == 2 };
    assert!(wait_for(n).await);
    assert!(!b.told()[1].contains("walrus"), "a command stands first");
    reaches(&s, LiveState::Idle).await;
    says(&s, "c", "And the heron").await;
    assert!(b.told()[2].contains("walrus"));
}

#[tokio::test]
async fn a_terminal_waits_until_the_engine_knows_what_happened() {
    let b = Bench::new();
    let (host, _pty) = b.host_with_terminals();
    let host = with_second(host);
    let s = spoken(&host).await;
    switch(&s, "codex").await;
    says(&s, "b", "And the heron").await;
    switch(&s, "claude-code").await;
    let opened = s.open_terminal(who("desk"), 24, 80).await;
    let why = opened.unwrap_err();
    assert_eq!(why.code, "nothing_to_resume");
    assert!(why.message.contains("what happened since"), "{why:?}");
    says(&s, "c", "And the otter").await;
    open(&s).await;
    assert_eq!(
        code(s.switch_engine("codex", None, who("desk")).await),
        "in_terminal"
    );
}

/// The ids another process could resume from stay here, and Claude's isn't
/// listed again after the conversation was deleted from Codex's hands.
#[tokio::test]
async fn what_is_kept_of_an_engine_is_shown_to_nobody_and_forgotten_with_it() {
    let b = Bench::new();
    let host = with_second(b.host(quick()));
    let s = spoken(&host).await;
    let claude = s.status.borrow().session.external_id.clone().unwrap();
    switch(&s, "codex").await;
    let logged = s.log.read_after(0, 1000).unwrap();
    let change = logged
        .into_iter()
        .find(|l| l.event["type"] == "engine_changed")
        .unwrap();
    assert_eq!(change.event["kept"]["external_id"], claude);
    let shown = socket::event_message(None, change).to_string();
    assert!(
        !shown.contains(&claude) && !shown.contains("kept"),
        "{shown}"
    );

    host.delete(&s.id).await.unwrap();
    let note = b.root.join("chi-cache").join(store::DELETED);
    assert!(std::fs::read_to_string(note).unwrap().starts_with(&claude));
}

// ─── on the shared key ──────────────────────────────────────────────────────

mod shared_key {
    use super::*;
    use crate::access::ai_key::tests::Server;
    use crate::server::shared::agents::WslLookup;
    use crate::server::shared::ai_account::Account;
    use crate::server::shared::ai_provider::Provider;
    use crate::server::shared::spending::Spending;
    use futures_util::future::BoxFuture;

    async fn with_a_key(b: &Bench) -> (Server, Arc<Spending>, SessionHost) {
        let server = Server::new().await;
        server.share_with_everyone().await;
        let part = server.bos_part();
        let host = b.host(quick()).spending(Some(part.clone()));
        (server, part, host)
    }

    fn account(s: &SessionHandle) -> Option<Account> {
        s.status.borrow().session.account
    }

    /// What the last Claude that started was told: the address and the pass.
    fn told(b: &Bench) -> Option<(String, String)> {
        let line = b.lines("account").pop().unwrap();
        let mut words = line.split(' ');
        let (url, pass, managed) = (words.next()?, words.next()?, words.next()?);
        if !pass.starts_with("ikr_") {
            return None;
        }
        assert_eq!(managed, "1");
        Some((url.to_string(), pass.to_string()))
    }

    /// What the last one that started was told as another engine: only the pass.
    fn pass(b: &Bench) -> String {
        b.lines("pass").pop().unwrap()
    }

    /// Ask as that Claude would.
    async fn ask((url, pass): &(String, String)) -> u16 {
        let body = json!({ "model": "claude-opus-5-6", "max_tokens": 9, "messages": [] });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client
            .post(format!("{url}/v1/messages"))
            .bearer_auth(pass)
            .body(body.to_string());
        let answer = sent.send().await.unwrap();
        let status = answer.status().as_u16();
        answer.text().await.unwrap();
        status
    }

    async fn over(told: &(String, String)) {
        let ok = wait_for(|| async { ask(told).await == 403 }).await;
        assert!(ok, "the pass outlived its run");
    }

    #[tokio::test]
    async fn a_conversation_runs_through_the_server_and_is_counted_once() {
        let b = Bench::new();
        let (server, _part, host) = with_a_key(&b).await;
        let s = host.create(new_session()).await.unwrap();
        assert_eq!(account(&s), Some(Account::Shared), "the default");
        assert_eq!(json!(s.status.borrow().session)["account"], "shared");
        for id in ["c1", "c2"] {
            assert_eq!(prompt(&s, id, "hi").await, Ok(PromptOutcome::Running));
            reaches(&s, LiveState::Idle).await;
        }
        let starts = b.lines("starts");
        assert_eq!(starts.len(), 1, "the pass is good for the next turn");
        assert!(!starts[0].contains("--max-budget-usd"), "{starts:?}");
        let told = told(&b).unwrap();
        assert!(
            !starts[0].contains(&told.1),
            "others can see a command line"
        );
        // Claude said it cost 20 cents by now. The server saw nothing.
        assert_eq!(ask(&told).await, 200);
        let ok = wait_for(|| async { server.spent().await > 0.0 }).await;
        assert!(ok);
        assert_eq!(server.spent().await, 0.044);

        let logged = json!(events(&s)).to_string();
        assert!(!logged.contains(&told.1), "the pass isn't written down");
        host.shutdown().await;
        over(&told).await;
    }

    #[tokio::test]
    async fn a_conversation_keeps_the_account_it_began_with() {
        let b = Bench::new();
        let (server, part, host) = with_a_key(&b).await;
        let one = host.create(new_session()).await.unwrap();
        let own = NewSession {
            account: Some(Account::Own),
            ..new_session()
        };
        let two = host.create(own).await.unwrap();
        assert_eq!(account(&two), Some(Account::Own));
        assert_eq!(prompt(&two, "c", "hi").await, Ok(PromptOutcome::Running));
        reaches(&two, LiveState::Idle).await;
        assert_eq!(told(&b), None, "nothing of the server's");
        let (one_id, two_id) = (one.id.clone(), two.id.clone());
        host.shutdown().await;
        drop((one, two, host));

        // Whatever the default is by now.
        server.default_of_bo("own").await;
        let host = b.host(quick()).spending(Some(part));
        let one = host.get(&one_id).await.unwrap();
        assert_eq!(prompt(&one, "c", "hi").await, Ok(PromptOutcome::Running));
        reaches(&one, LiveState::Idle).await;
        assert!(told(&b).is_some());
        assert_eq!(
            account(&host.get(&two_id).await.unwrap()),
            Some(Account::Own)
        );
        let new = host.create(new_session()).await.unwrap();
        assert_eq!(account(&new), Some(Account::Own));
        host.shutdown().await;
    }

    #[tokio::test]
    async fn when_the_key_changes_it_starts_again_and_when_it_is_gone_it_says_so() {
        let b = Bench::new();
        let (server, _part, host) = with_a_key(&b).await;
        let s = host.create(new_session()).await.unwrap();
        assert_eq!(prompt(&s, "c1", "hi").await, Ok(PromptOutcome::Running));
        reaches(&s, LiveState::Idle).await;
        let first = told(&b).unwrap();

        server.share_with_everyone().await;
        assert_eq!(ask(&first).await, 403);
        assert_eq!(prompt(&s, "c2", "hi").await, Ok(PromptOutcome::Running));
        reaches(&s, LiveState::Idle).await;
        assert_eq!(b.lines("starts").len(), 2);
        assert!(b.lines("starts")[1].contains("--resume"));
        assert_eq!(ask(&told(&b).unwrap()).await, 200);

        server.owner("ai_key_stop", json!({})).await;
        let e = prompt(&s, "c3", "hi").await.unwrap_err();
        assert_eq!(e.code, "shared_key");
        assert!(
            e.message.contains("No Claude key is shared"),
            "{}",
            e.message
        );
        assert_eq!(b.lines("starts").len(), 2, "not with another account");
        let wanted = NewSession {
            account: Some(Account::Shared),
            ..new_session()
        };
        let e = host.create(wanted).await.err().unwrap();
        assert_eq!(e.code, "shared_key");
        host.shutdown().await;
    }

    /// The key is for the engine it was chosen for. That engine keeps its account
    /// for when it goes on here.
    #[tokio::test]
    async fn another_engine_that_goes_on_gets_nothing_of_the_key() {
        let b = Bench::new();
        let (_server, _part, host) = with_a_key(&b).await;
        let host = with_second(host);
        let s = host.create(new_session()).await.unwrap();
        says(&s, "c1", "hi").await;
        let first = told(&b).unwrap();

        switch(&s, "codex").await;
        says(&s, "c2", "And the heron").await;
        assert_eq!(b.lines("starts").len(), 2);
        assert_eq!(told(&b), None, "no pass for another engine");
        assert_eq!(account(&s), Some(Account::Own));
        assert_eq!(s.status.borrow().session.shares, ["claude-code"]);
        over(&first).await;

        switch(&s, "claude-code").await;
        assert_eq!(account(&s), Some(Account::Shared));
        assert!(s.status.borrow().session.shares.is_empty());
        says(&s, "c3", "And the otter").await;
        assert_eq!(ask(&told(&b).unwrap()).await, 200);
        host.shutdown().await;
    }

    /// Also where the other engine could have a shared key, and after a restart.
    #[tokio::test]
    async fn no_engine_that_goes_on_takes_a_shared_key_nobody_chose_for_it() {
        let b = Bench::new();
        let (server, part, host) = with_a_key(&b).await;
        server.share_too(Provider::OpenAi).await;
        let host = with_second(host);
        let codex = NewSession {
            engine_id: "codex".into(),
            ..new_session()
        };
        let s = host.create(codex).await.unwrap();
        assert_eq!(account(&s), Some(Account::Shared));
        says(&s, "c1", "hi").await;
        assert!(pass(&b).starts_with("ikr_"));

        switch(&s, "claude-code").await;
        assert_eq!(account(&s), Some(Account::Own));
        says(&s, "c2", "And the heron").await;
        assert_eq!((told(&b), pass(&b)), (None, String::new()));
        let id = s.id.clone();
        host.shutdown().await;
        drop((s, host));

        let host = with_second(b.host(quick()).spending(Some(part)));
        let s = host.get(&id).await.unwrap();
        assert_eq!(account(&s), Some(Account::Own));
        assert_eq!(s.status.borrow().session.shares, ["codex"]);
        switch(&s, "codex").await;
        assert_eq!(account(&s), Some(Account::Shared));
        says(&s, "c3", "And the otter").await;
        assert!(pass(&b).starts_with("ikr_"));
        host.shutdown().await;
    }

    #[tokio::test]
    async fn at_the_limit_a_message_waits_for_the_owner() {
        let b = Bench::new();
        let (server, _part, host) = with_a_key(&b).await;
        server.limit("person", 0.04).await;
        let s = host.create(new_session()).await.unwrap();
        assert_eq!(prompt(&s, "c1", "hi").await, Ok(PromptOutcome::Running));
        reaches(&s, LiveState::Idle).await;
        let told = told(&b).unwrap();
        assert_eq!(ask(&told).await, 200);
        assert_eq!(ask(&told).await, 402);
        assert_eq!(prompt(&s, "c2", "hi").await, Ok(PromptOutcome::Queued));
        assert_eq!(s.status.borrow().held, Some("spending_limit"));
        server.limit("person", 5.0).await;
        let ok = wait_for(|| async { of_type(&events(&s), "turn_ended").len() == 2 }).await;
        assert!(ok, "{:?}", s.status.borrow());
        host.shutdown().await;
    }

    #[tokio::test]
    async fn in_a_terminal_it_has_a_pass_of_its_own() {
        let b = Bench::new();
        let (_server, part, _) = with_a_key(&b).await;
        let (host, _pty) = b.host_with_terminals();
        let host = host.spending(Some(part));
        let s = host.create(new_session()).await.unwrap();
        assert_eq!(prompt(&s, "c1", "hi").await, Ok(PromptOutcome::Running));
        reaches(&s, LiveState::Idle).await;
        let here = told(&b).unwrap();
        s.open_terminal(Actor::default(), 24, 80).await.unwrap();
        let ok = wait_for(|| async { b.lines("terminals").len() == 1 }).await;
        assert!(ok);
        let there = told(&b).unwrap();
        assert_ne!(here, there);
        assert_eq!(ask(&there).await, 200);
        over(&here).await;
        s.take_back(true, Actor::default()).await.unwrap();
        over(&there).await;
        host.shutdown().await;
    }

    /// Codex and OpenCode have their own; Claude's does nothing for them.
    #[tokio::test]
    async fn each_engine_has_the_key_of_its_own_service() {
        let b = Bench::new();
        let (server, _part, host) = with_a_key(&b).await;
        let new = |engine: &str, model: Option<&str>, account| NewSession {
            engine_id: engine.into(),
            model: model.map(Into::into),
            account,
            ..new_session()
        };
        for engine in ["codex", "opencode"] {
            let wanted = new(engine, None, Some(Account::Shared));
            let e = host.create(wanted).await.err().unwrap();
            assert_eq!(e.code, "shared_key");
            assert!(e.message.contains("key is shared on this server"));
            let usual = host.create(new(engine, None, None)).await.unwrap();
            assert_eq!(account(&usual), Some(Account::Own));
        }
        for of in [Provider::OpenAi, Provider::OpenRouter] {
            server.share_too(of).await;
        }
        for engine in ["codex", "opencode"] {
            let usual = host.create(new(engine, None, None)).await.unwrap();
            assert_eq!(account(&usual), Some(Account::Shared), "{engine}");
        }

        // OpenCode has other services' models as well.
        let other = Some("anthropic/claude");
        let usual = host.create(new("opencode", other, None)).await.unwrap();
        assert_eq!(account(&usual), None);
        let wanted = new("opencode", other, Some(Account::Shared));
        let e = host.create(wanted).await.err().unwrap();
        assert!(e.message.contains("openrouter/"), "{}", e.message);
        let mine = new("opencode", Some("openrouter/a/b"), None);
        let mine = host.create(mine).await.unwrap();
        let e = mine.set_model("anthropic/claude").await.unwrap_err();
        assert_eq!(e.code, "shared_key");
        host.shutdown().await;

        // Where nobody else signs in there is nothing to choose.
        let alone = b.host(quick());
        for engine in ["claude-code", "codex", "opencode"] {
            let usual = alone.create(new(engine, None, None)).await.unwrap();
            assert_eq!(account(&usual), None);
            let wanted = new(engine, None, Some(Account::Shared));
            assert_eq!(alone.create(wanted).await.err().unwrap().code, "shared_key");
        }
    }

    /// The real programs, with made-up keys and a stand-in for the services:
    /// `IKENGA_REAL_CODEX` and `IKENGA_REAL_OPENCODE` say where they are, and
    /// `HOME` should be an empty folder.
    #[tokio::test]
    #[ignore = "needs codex and opencode"]
    async fn real_programs() {
        for (of, var, costs) in [
            (Provider::OpenAi, "IKENGA_REAL_CODEX", 0.022),
            (Provider::OpenRouter, "IKENGA_REAL_OPENCODE", 0.0123),
        ] {
            let program = PathBuf::from(std::env::var(var).expect(var));
            let b = Bench::new();
            let (server, part, _) = with_a_key(&b).await;
            server.share_too(of).await;
            let host = || {
                let mut env = b.env(stub_claude());
                env.resolver = Arc::new(Real(program.clone()));
                SessionHost::new(env, quick()).spending(Some(part.clone()))
            };
            let first = host();
            let models = first.models(of.engine(), None, Some(Account::Shared));
            println!("{of:?}: {:?}", models.await.map(|m| m.len()));
            let model = match of {
                Provider::OpenAi => "gpt-6.2-sol",
                _ => "openrouter/openrouter/auto",
            };
            let new = NewSession {
                engine_id: of.engine().into(),
                model: Some(model.into()),
                ..new_session()
            };
            let s = first.create(new).await.unwrap();
            assert_eq!(account(&s), Some(Account::Shared));
            let id = s.id.clone();
            let turn = |s: Arc<SessionHandle>, n: usize| async move {
                let c = format!("c{n}");
                assert_eq!(prompt(&s, &c, "hi").await, Ok(PromptOutcome::Running));
                let over = || async { of_type(&events(&s), "turn_ended").len() == n };
                let ok = wait_for_long(over).await;
                let all = json!(events(&s)).to_string();
                assert!(ok && all.contains("Hello"), "{all}");
            };
            turn(s, 1).await;
            assert!(server.spent().await >= costs);
            first.shutdown().await;
            // Later, it goes on where it was.
            let again = host();
            turn(again.get(&id).await.unwrap(), 2).await;
            let before = server.spent().await;
            server.limit("person", 0.01).await;
            let s = again.get(&id).await.unwrap();
            assert_eq!(prompt(&s, "c3", "hi").await, Ok(PromptOutcome::Queued));
            assert_eq!(server.spent().await, before);
            again.shutdown().await;
        }
    }

    struct Real(PathBuf);

    impl chi_exec::EngineResolver for Real {
        fn native(&self, binary: &str) -> Option<PathBuf> {
            self.0.ends_with(binary).then(|| self.0.clone())
        }
        fn in_wsl<'a>(
            &'a self,
            _binary: &'a str,
            _distro: Option<&'a str>,
        ) -> BoxFuture<'a, WslLookup> {
            Box::pin(std::future::ready(WslLookup::NotFound))
        }
    }

    async fn wait_for_long<F: std::future::Future<Output = bool>>(f: impl Fn() -> F) -> bool {
        for _ in 0..600 {
            if f().await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }
}

// ─── to GitHub ──────────────────────────────────────────────────────────────

mod github {
    use super::*;
    use crate::access::services::tests::{status, Server};

    /// What the last Claude that started was told: the address and the pass.
    fn told(b: &Bench) -> Option<(String, String)> {
        let line = b.lines("github").pop().unwrap();
        let (url, pass) = line.split_once(' ').unwrap();
        (!pass.is_empty()).then(|| (url.to_string(), pass.to_string()))
    }

    async fn over((url, pass): &(String, String)) {
        let ok = wait_for(|| async { status(url, pass, "/").await == 401 }).await;
        assert!(ok, "the pass outlived its run");
    }

    async fn says(s: &SessionHandle, id: &str) {
        assert_eq!(prompt(s, id, "hi").await, Ok(PromptOutcome::Running));
        reaches(s, LiveState::Idle).await;
    }

    #[tokio::test]
    async fn a_conversation_can_go_there_as_soon_as_it_is_connected() {
        let b = Bench::new();
        let server = Server::empty().await;
        let host = b.host(quick()).spending(Some(server.bos_part()));
        let s = host.create(new_session()).await.unwrap();
        says(&s, "c1").await;
        assert_eq!(told(&b), None);
        assert!(!b.lines("starts")[0].contains("--append-system-prompt"));

        server.connect().await;
        says(&s, "c2").await;
        let starts = b.lines("starts");
        assert_eq!(starts.len(), 2);
        assert!(starts[1].contains("--resume"), "{starts:?}");
        assert!(starts[1].contains("--append-system-prompt"), "{starts:?}");
        let (url, pass) = told(&b).unwrap();
        assert_eq!(status(&url, &pass, "/").await, 200);
        assert!(!starts[1].contains(&pass), "others can see a command line");
        says(&s, "c3").await;
        assert_eq!(b.lines("starts").len(), 2, "the pass is good for the next turn");
        assert!(!json!(events(&s)).to_string().contains(&pass));
        host.shutdown().await;
        over(&(url, pass)).await;
    }

    #[tokio::test]
    async fn a_terminal_it_moves_to_has_a_pass_of_its_own() {
        let b = Bench::new();
        let server = Server::new().await;
        let (host, _pty) = b.host_with_terminals();
        let host = host.spending(Some(server.bos_part()));
        let s = host.create(new_session()).await.unwrap();
        says(&s, "c1").await;
        let here = told(&b).unwrap();
        s.open_terminal(Actor::default(), 24, 80).await.unwrap();
        assert!(wait_for(|| async { b.lines("terminals").len() == 1 }).await);
        let there = told(&b).unwrap();
        assert_ne!(here, there);
        assert_eq!(status(&there.0, &there.1, "/").await, 200);
        over(&here).await;
        s.take_back(true, Actor::default()).await.unwrap();
        over(&there).await;
        host.shutdown().await;
    }
}
