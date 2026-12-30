//! The settings file Ikenga hands to `claude` via `--settings`.
//!
//! # Why this exists, and why it is NOT a `CLAUDE_CONFIG_DIR` overlay
//!
//! The shell has a live view of what a `claude` session is doing — the cost
//! HUD, the tool-call feed, the permission inbox, the git ledger (all mounted
//! in `shell/panes/views/terminal-view.tsx`). Every one of them is fed by
//! Claude Code hooks and by the `statusLine` command POSTing to this app's
//! iyke bridge.
//!
//! That wiring used to be delivered by pointing `CLAUDE_CONFIG_DIR` at an
//! Ikenga-owned overlay directory and seeding a `settings.json` inside it. It
//! was removed in ikenga#149 for two independent reasons: it shadowed the
//! user's real `~/.claude` (they got a login prompt and a 0-project config),
//! and it hardcoded `port: 0`, so every hook fired
//! `curl … http://127.0.0.1:0/iyke/hooks/event` — a failing curl on every tool
//! call, on seven hook events.
//!
//! `--settings` is the right seam and the CLI documents it as such: "Path to a
//! settings JSON file or a JSON string to load **additional** settings from."
//! Additional, i.e. layered on top of user/project/local rather than replacing
//! them — `--setting-sources` is the separate flag that controls those. So:
//!
//! * the user's `~/.claude.json`, `~/.claude/settings.json`, credentials,
//!   skills, agents, commands and MCP servers are all discovered natively and
//!   are never written to;
//! * the port and token are baked in at bridge-start, so they are always the
//!   live ones — the class of bug that made the overlay useless cannot recur
//!   silently, because a wrong port here means the file was written before the
//!   server bound, which is impossible by construction;
//! * only terminals Ikenga itself launches get the wiring. A `claude` the user
//!   starts by hand in a plain shell is untouched, which is the correct
//!   default — the shell has no business injecting hooks into sessions it
//!   does not own.
//!
//! The file lives beside `control.json` (same directory, same 0600 mode) and
//! carries a bearer token, so it is written with the same care.

use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

// The event list, the gate's nested timeouts and the document builder are
// shared with the daemon's per-terminal endpoint (`server::term_hooks`): one
// copy in `server::shared::hook_settings`, so the two cannot drift.
pub use crate::server::shared::hook_settings::GATE_HOLD_SECS;
use crate::server::shared::hook_settings::{self as shared, Auth, Wiring};
#[cfg(test)]
use crate::server::shared::hook_settings::{
    FAST_HOOK_MAX_TIME_SECS, GATE_CURL_MAX_TIME_SECS, GATE_HOOK_TIMEOUT_SECS, HOOK_EVENTS,
};

/// `--settings` file name, written next to `control.json`.
pub const FILE_NAME: &str = "claude-hooks-settings.json";

/// Build the settings document. Split out from the write so it can be asserted
/// on directly — the whole point of this module is that the port and token are
/// real, and a test that only checked "a file exists" would have passed against
/// the port-0 overlay too.
///
/// `terminal_id` is baked into the hook and statusline URLs so every event can
/// be attributed to the Ikenga terminal that spawned the claude session, even
/// when several terminals share the same cwd.
pub fn build_for_terminal(port: u16, token: &str, terminal_id: Option<&str>) -> serde_json::Value {
    shared::build(&Wiring {
        base_url: &format!("http://127.0.0.1:{port}"),
        hook_path: "/iyke/hooks/event",
        statusline_path: "/iyke/statusline/event",
        auth: Auth::Bearer(token),
        terminal_id,
    })
}

/// Per-terminal settings file name, written next to `control.json`.
/// The frontend and Rust both compute the same path from the terminal id.
pub fn terminal_file_name(terminal_id: &str) -> String {
    format!("claude-hooks-{terminal_id}.json")
}

/// The same for a claude that runs in WSL, on Windows only. The frontend names it in the argv of
/// such a launch.
pub fn wsl_file_name(terminal_id: &str) -> String {
    format!("claude-hooks-{terminal_id}.wsl.json")
}

/// The token as a header, in a file: `curl.exe` started from WSL has its arguments in Windows'
/// list of processes.
fn header_file_name(terminal_id: &str) -> String {
    format!("claude-hooks-{terminal_id}.hdr")
}

/// The header with the distribution's name.
pub const WSL_HEADER: &str = "x-ikenga-wsl";

/// For how long Claude Code waits for each of the two, and curl for an answer. Claude's first
/// message waits for the one and leaving it for the other, so a `curl.exe` that hangs must not
/// hold them up for long. Without a timeout of its own the end would have 1.5 seconds for all.
const WSL_HOOKS: [(&str, u32, u32); 2] = [("SessionStart", 6, 5), ("SessionEnd", 3, 2)];

/// How a session in WSL says that it began or ended, and where its record is.
///
/// Our port is on Windows' own 127.0.0.1. In WSL's usual network that isn't the distribution's, so
/// this asks Windows' `curl.exe`, by its full path wherever the drive is mounted. It says so with
/// `from=wsl`, and the receiver takes nothing else from it ([`super::hooks::SessionPlace`]): that
/// one got through doesn't mean that a permission request does.
fn wsl_command(url: &str, curl_exe: &str, header: &str, max_time: u32) -> String {
    let q = shared::sh_quote;
    format!(
        "c=$(wslpath -u {}) && \"$c\" -s {} --max-time {max_time} -X POST -H {} \
-H \"{WSL_HEADER}: $WSL_DISTRO_NAME\" -H 'Content-Type: application/json' --data-binary @- {} {}",
        q(curl_exe),
        shared::straight_to("http://127.0.0.1:0"),
        q(&format!("@{header}")),
        q(url),
        shared::NEVER_FAILS,
    )
}

/// [`build_for_terminal`] for a claude in WSL. `curl_exe` and `header` are Windows paths. Only
/// these two events go that way as well: each start of a Windows program takes a moment, and the
/// others come at every tool call.
fn build_for_wsl(
    port: u16,
    token: &str,
    terminal_id: &str,
    curl_exe: &str,
    header: &str,
) -> serde_json::Value {
    let mut doc = build_for_terminal(port, token, Some(terminal_id));
    let url = format!("http://127.0.0.1:{port}/iyke/hooks/event?terminal={terminal_id}&from=wsl");
    for (event, timeout, max_time) in WSL_HOOKS {
        let hook = serde_json::json!({
            "type": "command",
            "command": wsl_command(&url, curl_exe, header, max_time),
            "timeout": timeout,
        });
        if let Some(all) = doc["hooks"][event][0]["hooks"].as_array_mut() {
            all.push(hook);
        }
    }
    doc
}

fn write_for_wsl(dir: &Path, port: u16, token: &str, terminal_id: &str) -> Result<()> {
    let header = dir.join(header_file_name(terminal_id));
    write_whole(
        &header,
        format!("Authorization: Bearer {token}\n").as_bytes(),
    )?;
    let windows = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let doc = build_for_wsl(
        port,
        token,
        terminal_id,
        &format!(r"{windows}\System32\curl.exe"),
        &header.to_string_lossy(),
    );
    let data = serde_json::to_vec_pretty(&doc).context("serialize claude hook settings")?;
    write_whole(&dir.join(wsl_file_name(terminal_id)), &data)
}

/// Write a per-terminal settings file next to `control.json`, 0600, atomically.
///
/// `terminal_id` is baked into the hook + statusline URLs as a query parameter.
/// Returns the absolute path to hand to `claude --settings`.
pub fn write_for_terminal(
    dir: &Path,
    port: u16,
    token: &str,
    terminal_id: Option<&str>,
) -> Result<PathBuf> {
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let file_name = terminal_id
        .map(terminal_file_name)
        .unwrap_or_else(|| FILE_NAME.to_string());
    let path = dir.join(file_name);
    let data = serde_json::to_vec_pretty(&build_for_terminal(port, token, terminal_id))
        .context("serialize claude hook settings")?;

    write_whole(&path, &data)?;
    if let (true, Some(id)) = (cfg!(windows), terminal_id) {
        write_for_wsl(dir, port, token, id)?;
    }
    Ok(path)
}

fn write_whole(path: &Path, data: &[u8]) -> Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    write_private(&tmp, data)?;
    std::fs::rename(&tmp, path).with_context(|| format!("rename {}", path.display()))
}

/// 0600 on unix — it carries the bridge bearer token, same as `control.json`.
fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .with_context(|| format!("open {} with mode 0600", path.display()))?;
    f.write_all(data)
        .with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The regression that motivated this module: the overlay wrote `port: 0`
    /// and no token, so every hook curl failed. Assert the real values land in
    /// every command string — "a settings file was produced" is not the claim.
    /// The gate is only real if the three timeouts nest. Devin's first cut of
    /// ikenga#154 held the response for 60s while the hook curl still carried
    /// `--max-time 2`, so curl aborted 28 seconds before the human could
    /// possibly answer and Claude Code saw an empty stdout: the answer was lost. Every test in the suite still passed. Assert the ordering.
    #[test]
    fn the_gate_timeouts_nest_so_the_decision_can_actually_arrive() {
        assert!(
            (GATE_HOLD_SECS as u32) < GATE_CURL_MAX_TIME_SECS,
            "curl must outlast the server hold, else an answer never reaches Claude Code"
        );
        assert!(
            GATE_CURL_MAX_TIME_SECS < GATE_HOOK_TIMEOUT_SECS,
            "Claude Code must not kill curl before it can read the decision"
        );
    }

    /// `PermissionRequest` is the event that may be held and must carry the
    /// wide budget plus an explicit timeout; every other hook keeps the fast one.
    #[test]
    fn only_a_permission_request_gets_the_gate_budget() {
        let v = build_for_terminal(44945, "tok-abc123", Some("term-1"));

        let ask = &v["hooks"]["PermissionRequest"][0]["hooks"][0];
        assert_eq!(ask["timeout"], GATE_HOOK_TIMEOUT_SECS);
        assert!(
            ask["command"]
                .as_str()
                .unwrap()
                .contains(&format!("--max-time {GATE_CURL_MAX_TIME_SECS}")),
            "PermissionRequest must outlast the hold: {}",
            ask["command"]
        );

        let post = &v["hooks"]["PostToolUse"][0]["hooks"][0];
        assert!(
            post["timeout"].is_null(),
            "only PermissionRequest declares a timeout"
        );
        assert!(
            post["command"]
                .as_str()
                .unwrap()
                .contains(&format!("--max-time {FAST_HOOK_MAX_TIME_SECS}")),
            "non-gateable hooks keep the fast budget: {}",
            post["command"]
        );

        let session_start = &v["hooks"]["SessionStart"][0]["hooks"][0];
        assert!(session_start["command"]
            .as_str()
            .unwrap()
            .contains(&format!("--max-time {FAST_HOOK_MAX_TIME_SECS}")));
    }

    #[test]
    fn every_command_carries_the_live_port_and_token() {
        let v = build_for_terminal(44945, "tok-abc123", None);
        let s = serde_json::to_string(&v).unwrap();

        assert!(!s.contains("127.0.0.1:0/"), "port 0 leaked back in: {s}");
        assert!(s.contains("127.0.0.1:44945/iyke/hooks/event"));
        assert!(s.contains("127.0.0.1:44945/iyke/statusline/event"));

        let commands: Vec<&str> = s.match_indices("curl ").map(|(i, _)| &s[i..]).collect();
        assert!(!commands.is_empty());
        // Every curl in the document must be authenticated.
        assert_eq!(
            s.matches("curl ").count(),
            s.matches("Authorization: Bearer tok-abc123").count(),
            "an unauthenticated curl slipped into the settings document"
        );
    }

    #[test]
    fn covers_every_event_the_shell_listens_for() {
        let v = build_for_terminal(1, "t", None);
        let hooks = v["hooks"].as_object().expect("hooks object");
        for event in HOOK_EVENTS {
            assert!(hooks.contains_key(*event), "missing hook event {event}");
        }
        // Tool-scoped events must carry a matcher, or Claude Code ignores them.
        for event in [
            "PreToolUse",
            "PostToolUse",
            "PostToolUseFailure",
            "PermissionRequest",
            "PreCompact",
        ] {
            assert!(
                hooks[event][0].get("matcher").is_some(),
                "{event} needs a matcher"
            );
        }
        for event in ["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop"] {
            assert!(
                hooks[event][0].get("matcher").is_none(),
                "{event} must not carry a matcher"
            );
        }
    }

    /// WP-40 round 3: the hooks bus resolves in-terminal permission rows on
    /// these events. Unregistered, Claude Code never sends them and a prompt
    /// denied in the terminal stayed pending until `SessionEnd`.
    #[test]
    fn registers_every_event_that_resolves_a_terminal_permission() {
        use crate::notifications::producers::{ends_terminal_permissions, finishes_terminal_tool};
        let v = build_for_terminal(1, "t", Some("term-1"));
        let hooks = v["hooks"].as_object().expect("hooks object");
        for event in [
            "Stop",
            "SessionEnd",
            "UserPromptSubmit",
            "PostToolUse",
            "PostToolUseFailure",
        ] {
            assert!(
                ends_terminal_permissions(event) || finishes_terminal_tool(event),
                "{event} should resolve terminal prompts"
            );
            assert!(hooks.contains_key(event), "{event} is not registered");
            let cmd = serde_json::to_string(&hooks[event]).unwrap();
            assert!(
                cmd.contains(&format!("--max-time {FAST_HOOK_MAX_TIME_SECS}")),
                "{event} must answer fast: {cmd}"
            );
        }
    }

    #[test]
    fn writes_a_private_file_and_returns_its_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_for_terminal(dir.path(), 4242, "tok", None).expect("write");
        assert_eq!(path.file_name().unwrap(), FILE_NAME);
        let body = std::fs::read_to_string(&path).unwrap();
        assert!(body.contains("127.0.0.1:4242"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "settings file carries a bearer token");
        }
        // No `.tmp` left behind.
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn per_terminal_build_bakes_terminal_id_into_urls() {
        let v = build_for_terminal(44945, "tok-abc123", Some("term-xyz"));
        let s = serde_json::to_string(&v).unwrap();

        assert!(s.contains("127.0.0.1:44945/iyke/hooks/event?terminal=term-xyz"));
        assert!(s.contains("127.0.0.1:44945/iyke/statusline/event?terminal=term-xyz"));
        // No un-attributed (bare) hook URLs.
        assert!(!s.contains("/iyke/hooks/event\""));
        assert!(!s.contains("/iyke/statusline/event\""));
    }

    #[cfg(unix)]
    #[test]
    fn a_session_in_wsl_tells_us_through_windows() {
        use std::os::unix::fs::PermissionsExt;
        let (exe, header) = (r"C:\System32\curl.exe", r"C:\Ann Lee\t1.hdr");
        let doc = build_for_wsl(4711, "tok", "t1", exe, header);
        let plain = build_for_terminal(4711, "tok", Some("t1"));
        // All that there was is there, unchanged; two have one more.
        for e in HOOK_EVENTS {
            let (new, old) = (
                &doc["hooks"][*e][0]["hooks"],
                &plain["hooks"][*e][0]["hooks"],
            );
            assert_eq!(new[0], old[0], "{e}");
            let more = matches!(*e, "SessionStart" | "SessionEnd");
            assert_eq!(new.as_array().unwrap().len(), 1 + more as usize, "{e}");
        }
        assert_eq!(doc["statusLine"], plain["statusLine"]);
        let hook = &doc["hooks"]["SessionStart"][0]["hooks"][1];
        for (event, timeout, max_time) in WSL_HOOKS {
            let hook = &doc["hooks"][event][0]["hooks"][1];
            assert_eq!(hook["timeout"], timeout);
            assert!(max_time < timeout);
            let command = hook["command"].as_str().unwrap();
            assert!(
                command.contains(&format!("--max-time {max_time} ")),
                "{command}"
            );
        }
        let command = hook["command"].as_str().unwrap();
        assert!(!command.contains("tok"), "{command}");

        // In the place of WSL: a `wslpath` that knows one drive, and a `curl.exe` that notes
        // what it was given.
        let wsl = tempfile::tempdir().unwrap();
        let at = wsl.path();
        std::fs::create_dir_all(at.join("drive c/System32")).unwrap();
        let program = |name: &str, body: &str| {
            let body = format!("#!/bin/sh\n{}", body.replace("AT", &at.to_string_lossy()));
            std::fs::write(at.join(name), body).unwrap();
            let mode = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(at.join(name), mode).unwrap();
        };
        let path = r#"[ "$1" = -u ] && printf 'AT/drive c/'; printf '%s\n' "${2#C:?}" | tr '\\' /"#;
        program("wslpath", path);
        program(
            "drive c/System32/curl.exe",
            r#"printf '%s\n' "$@" "$(cat)" > 'AT/log'"#,
        );
        let input = r#"{"session_id":"s","cwd":"/it's \\n %s $HOME"}"#;
        std::fs::write(at.join("in"), input).unwrap();
        let ran = std::process::Command::new("sh")
            .args(["-c", command])
            .env("PATH", format!("{}:/usr/bin:/bin", at.display()))
            .env("WSL_DISTRO_NAME", "Ubuntu-24.04")
            .stdin(std::fs::File::open(at.join("in")).unwrap())
            .status()
            .unwrap();
        assert!(ran.success());
        let log = std::fs::read_to_string(at.join("log")).unwrap();
        for line in [
            r"@C:\Ann Lee\t1.hdr",
            "--noproxy",
            "x-ikenga-wsl: Ubuntu-24.04",
            "http://127.0.0.1:4711/iyke/hooks/event?terminal=t1&from=wsl",
            input,
        ] {
            assert!(log.lines().any(|l| l == line), "{line} not in {log}");
        }
    }

    #[test]
    fn on_windows_there_is_one_for_wsl_as_well() {
        let dir = tempfile::tempdir().unwrap();
        write_for_terminal(dir.path(), 1, "tok", Some("t1")).unwrap();
        for name in [wsl_file_name("t1"), header_file_name("t1")] {
            assert_eq!(dir.path().join(name).exists(), cfg!(windows));
        }
        write_for_wsl(dir.path(), 1, "tok", "t1").unwrap();
        let header = std::fs::read_to_string(dir.path().join(header_file_name("t1"))).unwrap();
        assert_eq!(header, "Authorization: Bearer tok\n");
        // Nothing half-written stays behind.
        let names = std::fs::read_dir(dir.path()).unwrap().flatten();
        assert_eq!(
            names
                .filter(|e| e.path().extension() == Some("tmp".as_ref()))
                .count(),
            0
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(header_file_name("t1"))).unwrap();
            assert_eq!(mode.permissions().mode() & 0o777, 0o600);
        }
    }
}
