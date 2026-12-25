//! `dispatch.sent` for a command (§6.5): someone gave an agent, a terminal or
//! an action something to do over `/api/rpc`, not over a socket
//! ([`super::on_client_frame`]).
//!
//! * Written by the store's one writer, once the command has **answered**: the
//!   T0 daemon's `rpc_handler`, or the T1 broker's `rpc_proxy`. The principal
//!   child behind the broker has no store, so nothing is written twice.
//! * Only for what was accepted ([`sent_to`]). `ok` is not enough: an action can
//!   be refused, or a comment left on the clipboard, in an `ok` answer.
//! * Who, which device, when and where to. Never the text, nor its length.
//! * One row per (person and device, target, 10 min), shared with the sockets.
//! * Never the T0 operator (the desktop, or a browser with its token), as for a
//!   socket.
//! * Best effort: the message has gone. A failure is logged, and the next
//!   message tries again.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

use super::{chain, record, Event, DISPATCH_WINDOW_MS};
use crate::access::ctx::{AccessCtx, Via};
use crate::access::AccessStore;

/// The commands that give something to do.
const RECORDED: &[&str] = &[
    "pty_write",
    "terminal_say",
    // It can carry an agent's first instruction in its command line.
    "pty_spawn",
    "chi_run",
    "chi_resume",
    "seats_fill",
    "seats_resume",
    "seats_queue",
    "comment_route",
    "action_exec",
    "agent_ops_run_now",
];

/// Every other command that needs `dispatch`, and why it writes no row. A new
/// one belongs in one of the two lists (`every_dispatch_command_is_decided`).
#[cfg(test)]
const NOT_RECORDED: &[(&str, &[&str])] = &[
    (
        "changes a terminal, run, conversation or seat; tells an agent nothing",
        &[
            "pty_resize",
            "pty_kill",
            "chi_cancel",
            "session_create",
            "session_models",
            "session_rename",
            "session_archive",
            "session_delete",
            "session_open_terminal",
            "session_take_back",
            "session_continue",
            "seats_resolve",
            "seats_create",
            "seats_move",
            "seats_clear",
            "seats_rename",
            "seats_remove",
            "seats_release",
        ],
    ),
    (
        "changes files; a share member's `changes_*` have kinds of their own",
        &[
            "fs_write",
            "fs_trash",
            "fs_mkdir",
            "fs_rename",
            "atelier_file_write",
            "changes_stage",
            "changes_revert",
            "changes_restore",
            "changes_leave_interrupted",
            "changes_restore_version",
            "changes_copy_version",
            "changes_start_tracking",
            "changes_commit",
            "changes_commit_stop",
            "changes_undo_commit",
            "changes_delete_copies",
            "changes_delete_left_copies",
            "page_copy_keep",
            "page_copy_put_back",
        ],
    ),
    (
        "saves what a job does later; nothing is sent now",
        &[
            "agent_ops_upsert_job",
            "agent_ops_delete_job",
            "agent_ops_set_enabled",
        ],
    ),
    (
        "shows unsaved text to who typed it, and to nobody else",
        &["viewer_draft"],
    ),
    (
        "keeps a note of something; sends it to no agent",
        &[
            "comment_record_routing",
            "studio_thread_get_or_create",
            "studio_message_append",
            "studio_thread_delete",
        ],
    ),
    (
        "calls a package's own tool or process, not an agent",
        &[
            "pkg_sidecar_call",
            "pkg_mcp_call",
            "pkg_invoke",
            "pkg_sidecar_rpc_send",
            "pkg_sidecar_rpc_shutdown",
        ],
    ),
    (
        "writes a package's own scoped data, not an agent",
        &["pkg_db_exec"],
    ),
    (
        "writes to the app's own database; needs every permission",
        &["db_exec"],
    ),
];

pub fn is_recorded(cmd: &str) -> bool {
    RECORDED.contains(&cmd)
}

/// An id from a request or an answer, as a row may hold it: short, and of
/// characters no sentence is made of.
fn id<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| v.get(k).and_then(Value::as_str))
        .filter(|s| {
            (1..=96).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:/@-".contains(&b))
        })
}

/// A shell opened to type in, and nothing for it to do yet.
fn is_bare_shell(args: &Value) -> bool {
    let Some(cmd) = args.get("cmd").and_then(Value::as_array) else {
        return true;
    };
    let mut words = cmd.iter().filter_map(Value::as_str);
    let Some(program) = words.next() else {
        return true;
    };
    let name = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    let shell = matches!(
        name.trim_end_matches(".exe"),
        "sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" | "nu" | "powershell" | "pwsh" | "cmd"
    );
    // `-l`, `-i`, `-NoLogo`: how it starts. `-c`, `-lc`, `-Command`, `/c`: what
    // it runs, and so does anything that isn't an option.
    shell
        && words.all(|w| {
            let w = w.to_ascii_lowercase();
            w.starts_with('-')
                && !w.starts_with("-command")
                && !w.starts_with("-enc")
                && !w.starts_with("-file")
                && (w.starts_with("--") || w.len() > 4 || !w.contains('c'))
        })
}

/// Where an accepted command sent something: a route and an id. `None` when its
/// answer says that nothing was sent.
fn sent_to(cmd: &str, args: &Value, data: &Value) -> Option<(&'static str, Option<String>)> {
    let own = |route, v: Option<&str>| Some((route, v.map(str::to_string)));
    match cmd {
        "pty_write" | "terminal_say" => own("pty", id(args, &["id"])),
        "pty_spawn" if is_bare_shell(args) => None,
        "pty_spawn" => own("pty", id(data, &["pty_id"])),
        "chi_run" | "seats_fill" | "seats_resume" => own("run", id(data, &["run_id"])),
        "chi_resume" => own("run", id(args, &["runId", "run_id"])),
        "seats_queue" => own("seat", id(args, &["seatId", "seat_id"])),
        "comment_route" => match data.get("sink").and_then(Value::as_str) {
            Some("clipboard") | None => None,
            _ => match id(data, &["pty_id"]) {
                Some(pty) => own("pty", Some(pty)),
                None => own("run", id(data, &["run_id"])),
            },
        },
        "action_exec" => {
            if data.get("refusal").is_some_and(|r| !r.is_null()) {
                return None;
            }
            let request = args.get("request")?;
            own("action", id(request, &["actionId", "action_id"]))
        }
        "agent_ops_run_now" => (data.get("ok") == Some(&Value::Bool(true)))
            .then(|| ("job", id(args, &["jobId", "job_id"]).map(str::to_string))),
        _ => None,
    }
}

/// When each (person and device, target) last got a row: from a command, and
/// from a socket. A socket has its own limit too ([`super::on_client_frame`]).
#[derive(Default)]
struct Said {
    by_command: HashMap<String, i64>,
    by_socket: HashMap<String, i64>,
}

fn said() -> std::sync::MutexGuard<'static, Said> {
    static SAID: OnceLock<Mutex<Said>> = OnceLock::new();
    SAID.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn fresh(map: &HashMap<String, i64>, key: &str, now: i64) -> bool {
    map.get(key).is_some_and(|at| now - at < DISPATCH_WINDOW_MS)
}

fn put(map: &mut HashMap<String, i64>, key: String, now: i64) {
    if map.len() >= 1024 {
        map.retain(|_, at| now - *at < DISPATCH_WINDOW_MS);
    }
    map.insert(key, now);
}

fn key(ctx: &AccessCtx, target: &str) -> String {
    let device = ctx.device_id.as_deref().unwrap_or("-");
    format!("{}\u{0}{device}\u{0}{target}", ctx.principal_id)
}

/// Whether a command's row already covers what this socket is about to send.
/// If not, the socket's own row will cover the commands that follow.
pub(super) fn covered_by_command(ctx: &AccessCtx, target: &str, now: i64) -> bool {
    let key = key(ctx, target);
    let mut said = said();
    if fresh(&said.by_command, &key, now) {
        return true;
    }
    put(&mut said.by_socket, key, now);
    false
}

/// A `dispatch` command has answered `ok` with `data`: record it if it sent
/// something. Never waits and never fails the command.
pub fn on_command(
    store: Option<&AccessStore>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
    data: &Value,
) {
    let Some(store) = store else { return };
    if !is_recorded(cmd) || !matches!(ctx.via, Via::Session { .. } | Via::Device { .. }) {
        return;
    }
    let Some((route, id)) = sent_to(cmd, args, data) else {
        return;
    };
    let target = match id {
        Some(id) => format!("{route} · {id}"),
        None => route.to_string(),
    };
    // Starting a program and typing in it later are two things to have done.
    let key = match cmd {
        "pty_spawn" => key(ctx, &format!("start {target}")),
        _ => key(ctx, &target),
    };
    {
        let now = chain::now_ms();
        let mut said = said();
        if fresh(&said.by_command, &key, now) || fresh(&said.by_socket, &key, now) {
            return;
        }
        put(&mut said.by_command, key.clone(), now);
    }
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let mut ev = Event::by("dispatch.sent", ctx)
        .target(target.as_str())
        .detail(json!({ "route": route, "target": target, "cmd": cmd }));
    ev.project_key = ctx.share.as_ref().map(|s| s.project_key.clone());
    let store = store.clone();
    rt.spawn(async move {
        if let Err(e) = record(&store, &ev).await {
            tracing::warn!("audit dispatch.sent not recorded: {e}");
            said().by_command.remove(&key);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::audit::list::tests::device_ctx;
    use crate::access::audit::{next_socket_id, on_client_frame};
    use crate::access::caps::{Cap, Tier};
    use crate::access::devices::tests::{operator_ctx, pair};
    use crate::access::rpc_requirements::RPC_REQUIREMENTS;
    use crate::access::ws::{Frame, Route};

    /// A new command with the `dispatch` permission is recorded, or listed with
    /// a reason: never forgotten.
    #[test]
    fn every_dispatch_command_is_decided() {
        let listed: Vec<&str> = NOT_RECORDED
            .iter()
            .flat_map(|(_, c)| c.iter().copied())
            .collect();
        for (cmd, need) in RPC_REQUIREMENTS {
            let dispatch = need.caps.contains(Cap::Dispatch);
            let times = usize::from(is_recorded(cmd)) + listed.iter().filter(|l| *l == cmd).count();
            assert_eq!(
                times,
                usize::from(dispatch),
                "`{cmd}`: list it once in RECORDED or NOT_RECORDED if it needs `dispatch`"
            );
        }
        for cmd in RECORDED.iter().chain(&listed) {
            assert!(
                RPC_REQUIREMENTS.iter().any(|(c, _)| c == cmd),
                "no command `{cmd}`"
            );
        }
    }

    #[test]
    fn an_ok_answer_is_read_for_whether_anything_was_sent() {
        let none = Value::Null;
        let at = |cmd: &str, args: Value, data: Value| {
            sent_to(cmd, &args, &data).map(|(r, i)| format!("{r} {}", i.unwrap_or_default()))
        };
        let is = |s: &str| Some(s.to_string());
        assert_eq!(
            at(
                "pty_write",
                json!({"id": "p1", "data": "secret"}),
                json!(true)
            ),
            is("pty p1")
        );
        assert_eq!(
            at("terminal_say", json!({"id": "p1"}), json!({"queued": true})),
            is("pty p1")
        );
        assert_eq!(
            at("chi_run", json!({"opts": {}}), json!({"run_id": "r1"})),
            is("run r1")
        );
        assert_eq!(
            at("chi_resume", json!({"runId": "r1"}), json!({})),
            is("run r1")
        );
        assert_eq!(
            at(
                "seats_fill",
                json!({"seatId": "s"}),
                json!({"run_id": "r2"})
            ),
            is("run r2")
        );
        assert_eq!(
            at("seats_queue", json!({"seatId": "s1"}), json!({})),
            is("seat s1")
        );
        let comment = |d| at("comment_route", json!({"id": 4}), d);
        assert_eq!(
            comment(json!({"sink": "terminal", "pty_id": "p2", "run_id": null})),
            is("pty p2")
        );
        assert_eq!(
            comment(json!({"sink": "chi", "pty_id": null, "run_id": "r3"})),
            is("run r3")
        );
        assert_eq!(
            comment(json!({"sink": "clipboard", "clipboard_text": "x"})),
            None
        );
        let action = |d| at("action_exec", json!({"request": {"actionId": "deploy"}}), d);
        assert_eq!(
            action(json!({"ok": false, "exitCode": 1, "refusal": null})),
            is("action deploy")
        );
        assert_eq!(action(json!({"ok": false, "refusal": "untrusted"})), None);
        let job = |d| at("agent_ops_run_now", json!({"jobId": "j1"}), d);
        assert_eq!(job(json!({"ok": true})), is("job j1"));
        assert_eq!(job(json!({"ok": false, "code": "daemon_down"})), None);
        // Words where an id belongs are dropped, never stored.
        assert_eq!(
            at(
                "terminal_say",
                json!({"id": "run this please"}),
                none.clone()
            ),
            is("pty ")
        );
        assert_eq!(at("fs_write", json!({"id": "p1"}), none), None);
    }

    #[test]
    fn opening_a_shell_says_nothing_but_starting_something_in_it_does() {
        let bare = |cmd: &[&str]| is_bare_shell(&json!({ "cmd": cmd }));
        for cmd in [
            &["/bin/bash"][..],
            &["/usr/bin/zsh", "-l"],
            &["bash", "-i", "--login"],
            &["C:\\Windows\\powershell.exe", "-NoLogo"],
            &[],
        ] {
            assert!(bare(cmd), "{cmd:?}");
        }
        assert!(is_bare_shell(&json!({})));
        for cmd in [
            &["claude", "fix the tests"][..],
            &["claude"],
            &["bash", "-c", "claude hi"],
            &["zsh", "-lc", "claude hi"],
            &["powershell.exe", "-Command", "claude"],
            &["cmd.exe", "/c", "claude"],
            &["bash", "script.sh"],
        ] {
            assert!(!bare(cmd), "{cmd:?}");
        }
    }

    async fn rows(store: &AccessStore) -> Vec<(Option<String>, String, String, String)> {
        // The append is off the command's path.
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        sqlx::query_as(
            "SELECT device_id, via, target, detail FROM audit_events \
             WHERE kind = 'dispatch.sent' ORDER BY seq",
        )
        .fetch_all(store.pool())
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn one_row_for_each_device_and_target_and_never_the_words() {
        let store = AccessStore::memory_t0().await;
        let (a, _) = pair(&store, Tier::Dispatch).await;
        let (b, _) = pair(&store, Tier::Dispatch).await;
        let phone = device_ctx(&store, &a.device_id, Tier::Dispatch);
        let tablet = device_ctx(&store, &b.device_id, Tier::Dispatch);
        let say = |ctx: &AccessCtx, pty: &str| {
            let args = json!({ "id": pty, "message": { "text": "the launch codes" } });
            on_command(
                Some(&store),
                ctx,
                "terminal_say",
                &args,
                &json!({ "queued": false }),
            );
        };
        say(&phone, "sent-1");
        say(&phone, "sent-1");
        say(&phone, "sent-2");
        say(&tablet, "sent-1");
        say(&operator_ctx(&store), "sent-3");
        let got = rows(&store).await;
        assert_eq!(got.len(), 3, "{got:?}");
        assert_eq!(got[0].0.as_deref(), Some(a.device_id.as_str()));
        assert_eq!(
            (got[0].1.as_str(), got[0].2.as_str()),
            ("device", "pty · sent-1")
        );
        let detail: Value = serde_json::from_str(&got[0].3).unwrap();
        assert_eq!(
            detail,
            json!({ "route": "pty", "target": "pty · sent-1", "cmd": "terminal_say" })
        );
    }

    /// Typing in a terminal and sending it a message are the same thing done
    /// in the same place, whichever comes first.
    #[tokio::test]
    async fn a_socket_and_a_command_share_the_ten_minutes() {
        let store = AccessStore::memory_t0().await;
        let (row, _) = pair(&store, Tier::Dispatch).await;
        let phone = device_ctx(&store, &row.device_id, Tier::Dispatch);
        let typed = |pty: &str, socket| {
            let target = format!("pty · {pty}");
            on_client_frame(
                Some(&store),
                &phone,
                socket,
                &target,
                Route::Pty,
                Frame::Binary(b"x"),
            );
        };
        let sent = |pty: &str| {
            let args = json!({ "id": pty, "data": "x" });
            on_command(Some(&store), &phone, "pty_write", &args, &json!(true));
        };
        let socket = next_socket_id();
        sent("both-1");
        typed("both-1", socket);
        typed("both-1", socket);
        typed("both-2", next_socket_id());
        sent("both-2");
        assert_eq!(rows(&store).await.len(), 2);
        // Two connections are still two, as before.
        typed("both-2", next_socket_id());
        assert_eq!(rows(&store).await.len(), 3);
        // Starting an agent and then typing to it: both.
        let args = json!({ "cmd": ["claude", "hello"] });
        on_command(
            Some(&store),
            &phone,
            "pty_spawn",
            &args,
            &json!({ "pty_id": "both-3" }),
        );
        sent("both-3");
        assert_eq!(rows(&store).await.len(), 5);
    }

    /// The message has gone, so a failed row can't take it back; the next one
    /// tries again instead of waiting ten minutes.
    #[tokio::test]
    async fn a_failed_row_does_not_silence_the_next_message() {
        let store = AccessStore::memory_t0().await;
        let (row, _) = pair(&store, Tier::Dispatch).await;
        let phone = device_ctx(&store, &row.device_id, Tier::Dispatch);
        let say = || {
            let args = json!({ "id": "retry-1" });
            on_command(Some(&store), &phone, "terminal_say", &args, &Value::Null);
        };
        sqlx::query(
            "CREATE TRIGGER full BEFORE INSERT ON audit_events \
             BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        )
        .execute(store.pool())
        .await
        .unwrap();
        say();
        assert!(rows(&store).await.is_empty());
        sqlx::query("DROP TRIGGER full")
            .execute(store.pool())
            .await
            .unwrap();
        say();
        assert_eq!(rows(&store).await.len(), 1);
    }
}
