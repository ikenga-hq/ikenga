//! The Claude Code `--settings` document that wires a terminal's hooks and
//! statusline to a receiver, shared by the desktop (`iyke::hook_settings`,
//! the iyke bridge) and the daemon (`server::term_hooks`, its own
//! per-terminal endpoint).
//!
//! The two differ only in WHERE the commands POST and HOW they authenticate:
//! the desktop bakes the bridge bearer into each command, the daemon points
//! curl at a 0600 header file so the per-terminal secret never appears in a
//! process argument list another user could read. Everything else (the event
//! list, the matcher shapes, the nested timeouts of a held request, and what
//! the receiver answers one with) is one copy here so the two cannot drift.
//!
//! # Answering from Ikenga
//!
//! Claude Code runs its `PermissionRequest` hook when it is about to ask, and
//! keeps its own prompt usable in the terminal while the hook waits. With
//! [`ANSWER_KEY`] on, the receiver parks that hook's reply for
//! [`GATE_HOLD_SECS`] so Allow and Deny can come from the app. It decides only
//! what someone decided: on a timeout, or when the terminal was answered
//! first, the reply carries **no** decision and the prompt stays as it was.

use std::path::Path;

use serde_json::json;

/// How long the receiver parks a held `PermissionRequest` reply waiting for a
/// human decision (ikenga#154). Must stay strictly below
/// [`GATE_CURL_MAX_TIME_SECS`].
///
/// Five minutes, because the person answering may be reached by Web Push: the
/// phone has to buzz, be picked up and unlocked, and the app opened. It is the
/// same wait a Claude Code ACP ask already gets (`PERMISSION_TIMEOUT_SECS`,
/// `engines::claude_code::server`), so both kinds of ask live equally long. It
/// also fits, unclamped, inside the two things that cap an ask's life at ten
/// minutes: the push TTL (`push::PushKind::ttl_secs`) and the desktop→daemon
/// relay (`RELAY_MAX_TTL_MS`). Nobody answering decides nothing.
///
/// The browser's idea of a live ask, `HOOK_GATE_ANSWERABLE_MS` in
/// `src/shell/notifications/actions.ts`, follows this value (a test there
/// reads it from this file).
pub const GATE_HOLD_SECS: u64 = 5 * 60;

/// `curl --max-time` for the `PermissionRequest` hook. Must outlast the
/// hold so the decision actually reaches Claude Code, and stay below the hook
/// timeout so curl is not killed mid-read.
pub const GATE_CURL_MAX_TIME_SECS: u32 = 310;

/// Explicit Claude Code hook timeout for `PermissionRequest`. Claude Code's own
/// default varies by version (60s in older ones, shorter than the hold); we set
/// it so the whole chain is declared in one place.
pub const GATE_HOOK_TIMEOUT_SECS: u32 = 320;

/// `curl --max-time` for every hook that answers immediately.
pub const FAST_HOOK_MAX_TIME_SECS: u32 = 2;

/// Every hook event the shell's terminal surfaces consume.
///
/// `PreToolUse`/`PostToolUse` drive the tool-call feed and the git ledger;
/// `UserPromptSubmit`/`SessionStart` drive context injection; `PreCompact`
/// drives the compaction guard; `Notification`/`PermissionRequest` drive the
/// permission inbox; `SessionEnd` closes the session out. `Stop` and
/// `PostToolUseFailure` resolve the notification row of an in-terminal
/// `PermissionRequest` (see `notifications::producers::
/// {ends_terminal_permissions, finishes_terminal_tool}` — every event those
/// match must be listed here).
pub const HOOK_EVENTS: &[&str] = &[
    "PreToolUse",
    "PostToolUse",
    "UserPromptSubmit",
    "SessionStart",
    "SessionEnd",
    "PreCompact",
    "Notification",
    "PermissionRequest",
    "Stop",
    "PostToolUseFailure",
];

/// The setting behind "Answer from Ikenga" (Settings › Permissions), one for
/// every terminal. Off unless it says `true`.
pub const ANSWER_KEY: &str = "permissions.answer_from_ikenga";

pub fn answers_from_ikenga(setting: Option<&str>) -> bool {
    matches!(setting, Some("true") | Some("1"))
}

/// Whether Allow or Deny is a whole answer to this request. A question with
/// choices, or a plan to pick a mode for, is answered in its terminal.
pub fn can_answer(tool_name: Option<&str>) -> bool {
    !matches!(tool_name, Some("AskUserQuestion") | Some("ExitPlanMode"))
}

/// What the receiver replies to a `PermissionRequest`: the decision someone
/// made, or nothing decided, which leaves the terminal's prompt to it.
pub fn request_reply(allowed: Option<bool>) -> serde_json::Value {
    let decision = match allowed {
        None => return json!({ "continue": true }),
        Some(true) => json!({ "behavior": "allow" }),
        Some(false) => json!({ "behavior": "deny", "message": "Denied in Ikenga." }),
    };
    json!({
        "continue": true,
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": decision,
        },
    })
}

/// How a hook command proves who it is.
pub enum Auth<'a> {
    /// `-H 'Authorization: Bearer <token>'`, inline (the desktop bridge).
    Bearer(&'a str),
    /// `-H @<file>`: curl reads the header from a private file, so the secret
    /// is never in an argv (the daemon). The file holds
    /// `Authorization: Bearer <token>`.
    HeaderFile(&'a Path),
}

/// Where a terminal's hooks and statusline POST.
pub struct Wiring<'a> {
    /// `http://127.0.0.1:<port>` (no trailing slash).
    pub base_url: &'a str,
    pub hook_path: &'a str,
    pub statusline_path: &'a str,
    pub auth: Auth<'a>,
    /// Baked into every URL as `?terminal=` so an event is attributed to the
    /// Ikenga terminal that spawned the claude session.
    pub terminal_id: Option<&'a str>,
}

/// POSIX single-quote escape: wrap in `'…'`, replace each `'` with `'\''`.
pub(crate) fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `--noproxy '127.0.0.1'`: straight to the receiver, whatever proxy the person's environment or
/// `.curlrc` names. A proxy has another idea of 127.0.0.1, and one that isn't running fails every
/// hook with code 7.
pub(crate) fn straight_to(base_url: &str) -> String {
    let at = base_url.split_once("//").map_or(base_url, |(_, at)| at);
    let host = at.rsplit_once(':').map_or(at, |(host, _)| host);
    format!("--noproxy {}", sh_quote(host.trim_matches(['[', ']'])))
}

/// What a hook command ends with. Claude Code prints a line for each hook that fails, at every tool
/// call, and takes code 2 for a no. When Ikenga can't be reached that is neither its business nor
/// news to it.
pub(crate) const NEVER_FAILS: &str = "|| true";

/// Build the settings document. Split out from the write so it can be
/// asserted on directly — a test that only checked "a file exists" would have
/// passed against the port-0 overlay that ikenga#149 removed.
pub fn build(w: &Wiring<'_>) -> serde_json::Value {
    // `-s` keeps curl quiet on success; `--max-time` matters because a hook
    // that hangs stalls the session.
    //
    // The budget is NOT uniform, and the ordering is load-bearing. A held
    // `PermissionRequest` parks the HTTP response for up to `GATE_HOLD_SECS`
    // while a human decides, so the three timeouts must nest strictly:
    //
    //     receiver hold (300s)  <  curl --max-time (310s)  <  hook timeout (320s)
    //
    // If curl gives up first there is nothing on stdout, and an Allow or Deny
    // given in the app never arrives. If Claude Code's own hook
    // timeout fires first it kills curl, same outcome.
    // Every other hook keeps the tight 2s budget.
    let auth = match &w.auth {
        Auth::Bearer(token) => format!("-H 'Authorization: Bearer {token}'"),
        Auth::HeaderFile(path) => format!("-H {}", sh_quote(&format!("@{}", path.display()))),
    };
    let straight = straight_to(w.base_url);
    let post_with = |path: &str, max_time: u32| {
        let suffix = w
            .terminal_id
            .map(|t| format!("?terminal={t}"))
            .unwrap_or_default();
        let url = format!("{}{path}{suffix}", w.base_url);
        // The Bearer form keeps the desktop's exact historical shape; the
        // header-file form quotes the URL, since a base URL could carry `[`
        // (IPv6) that a shell would glob.
        match &w.auth {
            Auth::Bearer(_) => format!(
                "curl -s {straight} --max-time {max_time} -X POST {auth} \
-H 'Content-Type: application/json' --data-binary @- {url} {NEVER_FAILS}"
            ),
            Auth::HeaderFile(_) => format!(
                "curl -s {straight} --max-time {max_time} -X POST {auth} \
-H 'Content-Type: application/json' --data-binary @- {} {NEVER_FAILS}",
                sh_quote(&url)
            ),
        }
    };
    let post = |path: &str| post_with(path, FAST_HOOK_MAX_TIME_SECS);

    let hook_block = json!([{ "type": "command", "command": post(w.hook_path) }]);

    // `PermissionRequest` is the only event that is ever held, so it is the
    // only one that gets the wide budget plus an explicit `timeout` (an older
    // Claude Code defaults to 60s, which would kill curl long before the hold
    // is answered). `PreToolUse` runs before every tool call and stays fast.
    let gate_block = json!([{
        "type": "command",
        "command": post_with(w.hook_path, GATE_CURL_MAX_TIME_SECS),
        "timeout": GATE_HOOK_TIMEOUT_SECS,
    }]);

    let mut hooks = serde_json::Map::new();
    for event in HOOK_EVENTS {
        // Claude Code's hook schema takes a matcher list for tool-scoped
        // events and a bare hook list for the rest. `PermissionRequest` needs
        // its matcher or the action runner never sees a native prompt open
        // (WP-53 N3: a PTY inject's trailing CR would answer it).
        let value = if matches!(
            *event,
            "PreToolUse"
                | "PostToolUse"
                | "PostToolUseFailure"
                | "PermissionRequest"
                | "PreCompact"
        ) {
            let hooks = if *event == "PermissionRequest" {
                &gate_block
            } else {
                &hook_block
            };
            json!([{ "matcher": "*", "hooks": hooks }])
        } else {
            json!([{ "hooks": hook_block }])
        };
        hooks.insert((*event).to_string(), value);
    }

    json!({
        "statusLine": {
            "type": "command",
            "command": post(w.statusline_path),
            "padding": 0,
            "refreshInterval": 300
        },
        "hooks": hooks
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The gate is only real if the three timeouts nest (see `build`).
    #[test]
    fn the_gate_timeouts_nest() {
        assert!((GATE_HOLD_SECS as u32) < GATE_CURL_MAX_TIME_SECS);
        assert!(GATE_CURL_MAX_TIME_SECS < GATE_HOOK_TIMEOUT_SECS);
    }

    /// Only the request itself waits; every tool call would, on `PreToolUse`.
    #[test]
    fn only_a_permission_request_gets_the_long_budget() {
        let doc = build(&Wiring {
            base_url: "http://127.0.0.1:1",
            hook_path: "/h",
            statusline_path: "/s",
            auth: Auth::Bearer("t"),
            terminal_id: Some("t1"),
        });
        for event in HOOK_EVENTS {
            let hook = &doc["hooks"][*event][0]["hooks"][0];
            let long = *event == "PermissionRequest";
            let max = if long { GATE_CURL_MAX_TIME_SECS } else { FAST_HOOK_MAX_TIME_SECS };
            assert!(
                hook["command"].as_str().unwrap().contains(&format!("--max-time {max} ")),
                "{event}: {hook}"
            );
            assert_eq!(hook["timeout"].is_number(), long, "{event}");
        }
    }

    #[test]
    fn nobody_answering_decides_nothing() {
        assert_eq!(request_reply(None), json!({ "continue": true }));
        let allow = request_reply(Some(true));
        assert_eq!(allow["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
        assert_eq!(allow["hookSpecificOutput"]["decision"], json!({ "behavior": "allow" }));
        let deny = request_reply(Some(false));
        assert_eq!(deny["hookSpecificOutput"]["decision"]["behavior"], "deny");
        // Denying one request never ends the session.
        assert_eq!(deny["continue"], true);
    }

    #[test]
    fn answering_from_ikenga_is_off_until_turned_on() {
        assert!(!answers_from_ikenga(None));
        assert!(!answers_from_ikenga(Some("false")));
        assert!(answers_from_ikenga(Some("true")));
        assert!(can_answer(Some("Bash")) && can_answer(None));
        assert!(!can_answer(Some("AskUserQuestion")) && !can_answer(Some("ExitPlanMode")));
    }

    /// Someone answering a push needs minutes, and the push must live as long
    /// as the ask does: a hold past the push's TTL cap would leave an
    /// answerable ask whose notification was already dropped.
    #[test]
    fn the_hold_is_minutes_and_fits_the_push_ttl() {
        assert!(GATE_HOLD_SECS >= 2 * 60);
        assert!(GATE_HOLD_SECS <= crate::server::push::PushKind::Permission.ttl_secs() as u64);
    }

    #[test]
    fn a_header_file_keeps_the_secret_out_of_every_command() {
        let hdr = Path::new("/data/term-hooks/claude-hooks-t1.hdr");
        let v = build(&Wiring {
            base_url: "http://127.0.0.1:9",
            hook_path: "/term-hooks/event",
            statusline_path: "/term-hooks/statusline",
            auth: Auth::HeaderFile(hdr),
            terminal_id: Some("t1"),
        });
        let s = serde_json::to_string(&v).unwrap();
        assert!(!s.contains("Bearer"), "no inline secret: {s}");
        assert_eq!(
            s.matches("curl ").count(),
            s.matches("-H '@/data/term-hooks/claude-hooks-t1.hdr'")
                .count(),
            "every curl reads the header file"
        );
        assert!(s.contains("'http://127.0.0.1:9/term-hooks/event?terminal=t1'"));
    }

    #[test]
    fn it_goes_past_a_proxy_to_the_receiver() {
        for (url, host) in [
            ("http://127.0.0.1:4711", "127.0.0.1"),
            ("http://[::1]:4711", "::1"),
            ("http://100.64.0.7:4000", "100.64.0.7"),
        ] {
            assert_eq!(straight_to(url), format!("--noproxy '{host}'"));
        }
    }

    /// The commands as a shell runs them: with a proxy that isn't there, and with nobody
    /// listening.
    #[cfg(unix)]
    #[test]
    fn a_hook_arrives_or_is_quiet() {
        use std::io::{Read, Write};
        let curl = std::process::Command::new("curl").arg("-V").output();
        if !curl.is_ok_and(|c| c.status.success()) {
            assert!(std::env::var_os("GITHUB_ACTIONS").is_none(), "no curl");
            return;
        }
        let receiver = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = receiver.local_addr().unwrap().port();
        let nobody = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead = nobody.local_addr().unwrap().port();
        drop(nobody);
        let heard = std::thread::spawn(move || {
            let (mut from, _) = receiver.accept().unwrap();
            from.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            let (mut all, mut some) = (Vec::new(), [0; 4096]);
            while !all.ends_with(b"{\"a\":1}") {
                match from.read(&mut some).unwrap() {
                    0 => break,
                    n => all.extend_from_slice(&some[..n]),
                }
            }
            from.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok").unwrap();
            String::from_utf8(all).unwrap()
        });
        let run = |port: u16| {
            let doc = build(&Wiring {
                base_url: &format!("http://127.0.0.1:{port}"),
                hook_path: "/h",
                statusline_path: "/s",
                auth: Auth::Bearer("tok"),
                terminal_id: Some("t1"),
            });
            let command = doc["hooks"]["PreToolUse"][0]["hooks"][0]["command"].clone();
            let mut child = std::process::Command::new("sh")
                .args(["-c", command.as_str().unwrap()])
                .env("http_proxy", format!("http://127.0.0.1:{dead}"))
                .env("ALL_PROXY", format!("http://127.0.0.1:{dead}"))
                .env_remove("no_proxy")
                .env_remove("NO_PROXY")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            // curl that finds nobody may be gone before it has read this.
            let _ = child.stdin.take().unwrap().write_all(b"{\"a\":1}");
            child.wait_with_output().unwrap()
        };
        let out = run(dead);
        assert!(out.status.success(), "{out:?}");
        assert!(out.stdout.is_empty() && out.stderr.is_empty(), "{out:?}");
        let out = run(port);
        assert_eq!((out.status.success(), &out.stdout[..]), (true, &b"ok"[..]), "{out:?}");
        assert!(heard.join().unwrap().starts_with("POST /h?terminal=t1 "));
    }

    #[test]
    fn sh_quote_survives_an_embedded_quote() {
        assert_eq!(sh_quote("a'b"), "'a'\\''b'");
    }
}
