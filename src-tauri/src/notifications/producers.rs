//! Pure builders for every notification producer (WP-40).
//!
//! Each emit site calls one of these and hands the result to
//! [`super::record`]. Keeping the copy, action and dedupe key here — away
//! from `AppHandle`, sockets and child processes — is what makes every kind's
//! producer unit-testable without running the app (DEC-50).
//!
//! | kind | builder | wired at |
//! |---|---|---|
//! | `permission` | [`permission_from_hook_gate`] (in `server::shared::notifications::hook_ask`) | `iyke::hooks::post_hook_event` (held `PreToolUse`), and the daemon's `server::term_hooks` for a daemon terminal |
//! | `permission` | [`permission_from_hook_request`] (in `server::shared::notifications::terminal_prompt`) | `iyke::hooks::post_hook_event` (`PermissionRequest` hook), and the daemon's `server::term_hooks` |
//! | `permission` | [`permission_from_engine`] | `engines::claude_code::server::spawn_permission_round_trip` |
//! | `run_finished` / `run_failed` | [`run_terminal_with_artifacts`] (in `server::shared::notifications::run`) | `server::shared::chi_exec::cache_update_done` |
//! | `update` | [`update`] | `commands::notifications::notifications_record_update` (FE updater + pkg registry check) |
//! | `violation` | [`violation`] | `pkg::permissions_check::record_violation` |
//! | `system` | [`wsl_network`] (in `server::shared::notifications::wsl`) | `commands::wsl_health` and the Chi pre-run probe (`server::shared::chi_exec`), through `wsl::report_with_db` (a fresh probe with a WSL-caused failure; resolved by the next `ok` probe) |
//! | `invite` | — | **no producer**: D-05's people surface does not exist yet |
//!
//! Action JSON is `{ "kind": "<action kind>", ...params }`; the UI (WP-40b)
//! maps each action kind to its buttons. Action kinds used here:
//!
//! * `permission.decide` — Allow once / Deny inline. **Hooks gate only**
//!   (`via: "hooks"`: a held `PreToolUse`, answered by
//!   `POST /iyke/hooks/decision` with `requestId`). Hide the buttons once the
//!   row has `resolvedAt`.
//! * `open.thread` — a chat-engine (ACP) permission ask. The in-thread
//!   dialog answers it; since WP-75 the row is also answerable inline through
//!   `permission_decide` (G-ACCESS §5.5: `ClaudeCodeEngine::answer_permission`
//!   is the decide core's ACP resolver). Resolves when the round-trip
//!   completes.
//! * `open.terminal` — Claude Code's own prompt inside a terminal. **Open
//!   only**: the answer happens in the terminal, so the row cannot carry
//!   Allow / Deny. It resolves on that terminal's `PostToolUse` for the same
//!   tool call (see [`TerminalPrompts`]), or its `Stop` /
//!   `SessionEnd`.
//! * `open.chi_run`, `open.release_notes`, `open.pkg_updates`,
//!   `open.violations`.
//! * `fix.wsl_network` — `{ kind, distro, state }`: WSL in `distro` (`null`
//!   = the default distro) has no working network; the UI offers the fixes
//!   for `state` (`wsl_health_fix`). Resolves when a probe returns `ok`.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{Coalesce, NewNotification, NotificationKind};
use crate::engines::claude_code::notify::short_summary_of_input;

// The held-hooks-gate builder and the ask attribution moved to the ungated
// `server::shared::notifications::hook_ask`: the headless daemon's terminals
// record the same row for a held `PreToolUse` the desktop does.
use crate::server::shared::notifications::hook_ask::ask_json;
pub use crate::server::shared::notifications::hook_ask::{
    ask_facts, attribution, hook_gate_key, permission_from_hook_gate, AskFacts, SOURCE_HOOKS,
};
pub const SOURCE_ENGINE_CLAUDE: &str = "engine.claude-code";
pub const SOURCE_PKG_PERMISSIONS: &str = "pkg.permissions_check";
pub use crate::server::shared::notifications::run::{
    run_terminal, run_terminal_with_artifacts, SOURCE_CHI,
};
pub const SOURCE_UPDATER: &str = "updater";
// The `fix.wsl_network` builder moved to the ungated
// `server::shared::notifications::wsl` (WP-7, D-21: the Chi pre-run probe
// raises it from the shared run path too).
pub use crate::server::shared::notifications::wsl::{
    wsl_network, wsl_network_key, wsl_network_keys_to_resolve, SOURCE_WSL_HEALTH,
    WSL_NETWORK_KEY_PREFIX,
};

// The text helpers are shared with the run producer, which moved to the
// ungated `server::shared::notifications::run` (WP-P10).
use crate::server::shared::notifications::run::{
    join_parts, short_id, truncate, BODY_MAX, TITLE_MAX,
};

// ─── permission ─────────────────────────────────────────────────────────────

/// Dedupe key of an ACP-engine permission round-trip. Resolved when the
/// round-trip completes (answered, cancelled or timed out). Scoped by thread:
/// claude's control `request_id` is only unique within one session, and the
/// key is `Coalesce::Once`, so an unscoped id reused by another session (or
/// after a restart) would silently drop a real ask.
pub fn engine_permission_key(thread_id: &str, request_id: &str) -> String {
    format!("permission:acp:{thread_id}:{request_id}")
}

// Claude's own prompt in a terminal: the daemon's terminals raise it too.
pub use crate::server::shared::notifications::terminal_prompt::{
    permission_from_hook_request, terminal_permission_key, terminal_permission_keys,
    TerminalPrompts,
};

// Which hook events end a request is shared with the held one's own release
// (`hook_ask::answered_in_terminal`). Every event they name must be registered
// in `iyke::hook_settings::HOOK_EVENTS`, or Claude Code never sends it.
pub use crate::server::shared::notifications::hook_ask::{
    ends_terminal_permissions, finishes_terminal_tool,
};

/// A chat-engine (ACP) permission round-trip. The in-thread dialog answers
/// it; the row opens the thread and resolves when the round-trip completes.
///
/// Deliberately **not** `permission.decide`: nothing in production can answer
/// an ACP request from outside the thread yet
/// (`ClaudeCodeEngine::resolve_permission` has no caller), and WP-40b reads
/// every `permission.decide` as a hooks-gate decision. Inline Allow / Deny
/// for ACP rows is a follow-up that needs a real resolve path first.
pub fn permission_from_engine(
    thread_id: &str,
    request_id: &str,
    tool_name: &str,
    tool_input: Option<&Value>,
) -> NewNotification {
    let tool = if tool_name.is_empty() { "a tool" } else { tool_name };
    NewNotification {
        kind: NotificationKind::Permission,
        title: truncate(&format!("Claude wants to use {tool}"), TITLE_MAX),
        body: join_parts(&[
            Some(short_summary_of_input(tool_input)),
            Some(format!("session {}", short_id(thread_id))),
        ]),
        action: Some(json!({
            "kind": "open.thread",
            "threadId": thread_id,
            "requestId": request_id,
            "ask": ask_json(Some(tool_name), tool_input, None),
        })),
        source: SOURCE_ENGINE_CLAUDE.into(),
        dedupe_key: Some(engine_permission_key(thread_id, request_id)),
        coalesce: Coalesce::Once,
    }
}

// ─── permission attribution (G-ACCESS §5.3, §5.7; WP-75) ────────────────────

// ─── violation ──────────────────────────────────────────────────────────────

fn violation_verb(scope_kind: &str) -> &'static str {
    match scope_kind {
        "shell.execute" => "spawning",
        "http.fetch" => "fetching",
        "capabilities.secrets" => "reading secret",
        "capabilities.invoke" => "invoking",
        _ => "using",
    }
}

/// Scheme + host (+ port) + path of a URL — no userinfo, query or fragment.
/// A bare `/` path is dropped. `None` when `raw` is not an absolute URL.
fn url_without_query(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let path = match url.path() {
        "/" => "",
        p => p,
    };
    Some(format!("{}://{host}{port}{path}", url.scheme()))
}

/// What a violation is "about", with request payload stripped. For
/// `http.fetch` the attempted string is `METHOD <url>` or
/// `METHOD <url> -> <redirect location>`: the refused target is the last URL,
/// kept as `METHOD scheme://host/path` (query strings vary per call and can
/// carry tokens). Anything else is the attempted string as-is.
pub fn violation_target(scope_kind: &str, attempted: &str) -> String {
    if scope_kind == "http.fetch" {
        let tokens: Vec<&str> = attempted.split_whitespace().collect();
        if let Some(url) = tokens.iter().rev().find_map(|t| url_without_query(t)) {
            let method = tokens
                .first()
                .filter(|m| !m.is_empty() && m.chars().all(|c| c.is_ascii_uppercase()));
            return match method {
                Some(m) => format!("{m} {url}"),
                None => url,
            };
        }
    }
    attempted.trim().to_string()
}

/// `violation:<pkg>:<scope>:<16 hex of sha256(target)>` — bounded and carrying
/// no payload (the key is returned to the webview and on the iyke bridge).
pub fn violation_key(pkg_id: &str, scope_kind: &str, attempted: &str) -> String {
    let digest = Sha256::digest(violation_target(scope_kind, attempted).as_bytes());
    let hash = hex::encode(&digest[..8]);
    format!("violation:{pkg_id}:{scope_kind}:{hash}")
}

/// A denied pkg action (`pkg_permission_violations` row). Repeats of the same
/// (pkg, scope, normalized target) fold into one unread row whose `count` is
/// the number of denials ("3 denials" in D-07) — for `http.fetch`, calls that
/// differ only in query string fold together.
pub fn violation(pkg_id: &str, scope_kind: &str, attempted: &str) -> NewNotification {
    let short = pkg_id.rsplit('.').next().unwrap_or(pkg_id);
    NewNotification {
        kind: NotificationKind::Violation,
        title: truncate(
            &format!(
                "{short} was blocked from {} {}",
                violation_verb(scope_kind),
                truncate(&violation_target(scope_kind, attempted), 80)
            ),
            TITLE_MAX,
        ),
        body: join_parts(&[Some(pkg_id.to_string()), Some(scope_kind.to_string())]),
        action: Some(json!({ "kind": "open.violations", "pkgId": pkg_id })),
        source: SOURCE_PKG_PERMISSIONS.into(),
        dedupe_key: Some(violation_key(pkg_id, scope_kind, attempted)),
        coalesce: Coalesce::WhileUnread,
    }
}

// ─── run finished / failed ──────────────────────────────────────────────────
//
// `run_terminal` / `run_terminal_with_artifacts` live in the ungated
// `server::shared::notifications::run` (WP-P10: the daemon's Chi runs produce
// them too) and are re-exported at the top of this file.

// ─── update ─────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateSource {
    Shell,
    Pkg,
}

impl UpdateSource {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "shell" => Ok(UpdateSource::Shell),
            "pkg" => Ok(UpdateSource::Pkg),
            other => Err(format!("unknown update source: {other}")),
        }
    }
}

/// A shell or pkg release is available. One row per (target, version) while
/// the row exists: the updater re-checks every 6 h and must not re-announce a
/// version the user has already seen. Once the read row is pruned (30 days,
/// `READ_RETENTION_MS`) a still-uninstalled version is announced once more —
/// accepted, no tombstone is kept. The row is resolved once that version is
/// installed (`notifications::resolve_installed_updates`).
pub fn update(
    source: UpdateSource,
    version: &str,
    pkg_id: Option<&str>,
    pkg_name: Option<&str>,
) -> Result<NewNotification, String> {
    let version = version.trim();
    if version.is_empty() || version.chars().count() > 64 {
        return Err("update version must be 1..=64 characters".into());
    }
    match source {
        UpdateSource::Shell => Ok(NewNotification {
            kind: NotificationKind::Update,
            title: format!("Ikenga {version} is available"),
            body: Some("Shell update".into()),
            action: Some(json!({
                "kind": "open.release_notes",
                "source": "shell",
                "version": version,
            })),
            source: SOURCE_UPDATER.into(),
            dedupe_key: Some(format!("update:shell:{version}")),
            coalesce: Coalesce::Once,
        }),
        UpdateSource::Pkg => {
            let pkg_id = pkg_id
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .ok_or_else(|| "a pkg update needs a pkgId".to_string())?;
            let name = pkg_name
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .unwrap_or(pkg_id);
            Ok(NewNotification {
                kind: NotificationKind::Update,
                title: truncate(&format!("{name} {version} is available"), TITLE_MAX),
                body: Some(truncate(&format!("Package update · {pkg_id}"), BODY_MAX)),
                action: Some(json!({
                    "kind": "open.pkg_updates",
                    "pkgId": pkg_id,
                    "version": version,
                })),
                source: SOURCE_UPDATER.into(),
                dedupe_key: Some(format!("update:pkg:{pkg_id}@{version}")),
                coalesce: Coalesce::Once,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::shared::notifications::run::basename;

    /// G-ACCESS §5.7 (WP-75): desktop asks are the Owner's own work, sorted
    /// into the project their cwd sits in and classified against its root.
    #[test]
    fn attribution_classifies_against_the_project_root() {
        use crate::server::shared::notifications::routing::Sensitivity;
        let project = ("royalti-co".to_string(), "/work/royalti-co".to_string());
        let inside = ask_facts(
            Some("Edit"),
            Some(&json!({"file_path": "/work/royalti-co/src/a.rs"})),
            Some("/work/royalti-co/src"),
            false,
        );
        let a = attribution(&inside, Some(&project));
        assert_eq!(a.requested_by, None);
        assert_eq!(a.project_id.as_deref(), Some("royalti-co"));
        assert_eq!(a.sensitivity, Sensitivity::NONE);
        let outside = ask_facts(
            Some("Edit"),
            Some(&json!({"file_path": "/etc/hosts"})),
            Some("/x"),
            false,
        );
        assert_eq!(
            attribution(&outside, None).sensitivity,
            Sensitivity::SENSITIVE
        );
        let secret = ask_facts(
            Some("Read"),
            Some(&json!({"file_path": ".env"})),
            Some("/x"),
            false,
        );
        assert_eq!(attribution(&secret, None).sensitivity, Sensitivity::SECRET);
        let term = ask_facts(
            Some("Read"),
            Some(&json!({"file_path": "a"})),
            Some("/x"),
            true,
        );
        assert_eq!(attribution(&term, None).sensitivity, Sensitivity::SENSITIVE);
        assert_eq!(ask_facts(None, None, Some(""), false).cwd, None);
    }

    #[test]
    fn permission_hook_gate_carries_allow_deny_and_a_per_request_key() {
        let n = permission_from_hook_gate(
            Some("Read"),
            Some(&json!({ "file_path": "royalti-server-v2.6/.env" })),
            Some("term-1234567890"),
            Some("/home/me/royalti-co"),
            "perm-1-2",
        );
        assert_eq!(n.kind, NotificationKind::Permission);
        assert_eq!(n.title, "Claude wants to use Read");
        assert_eq!(
            n.body.as_deref(),
            Some("royalti-server-v2.6/.env · terminal term-123 · royalti-co")
        );
        assert_eq!(n.action.as_ref().unwrap()["kind"], "permission.decide");
        assert_eq!(n.action.as_ref().unwrap()["requestId"], "perm-1-2");
        assert_eq!(n.dedupe_key.as_deref(), Some("permission:hook:perm-1-2"));
        assert_eq!(n.coalesce, Coalesce::Once);
        assert_eq!(n.source, SOURCE_HOOKS);
    }

    #[test]
    fn permission_hook_request_folds_per_terminal_and_opens_it() {
        let n = permission_from_hook_request(
            Some("Bash"),
            Some(&json!({ "command": "rm -rf target" })),
            Some("t-9"),
            Some("sess"),
            Some("C:\\Users\\me\\proj\\"),
        );
        assert_eq!(n.kind, NotificationKind::Permission);
        assert_eq!(n.body.as_deref(), Some("rm -rf target · terminal t-9 · proj"));
        assert_eq!(n.action.as_ref().unwrap()["kind"], "open.terminal");
        assert_eq!(n.dedupe_key.as_deref(), Some("permission:terminal:t-9"));
        assert_eq!(
            n.dedupe_key.as_deref(),
            Some(terminal_permission_key(Some("t-9"), Some("sess")).as_str())
        );
        assert_eq!(n.coalesce, Coalesce::WhileUnread);
        // No terminal id: fall back to the Claude session id.
        let n = permission_from_hook_request(None, None, None, Some("sess"), None);
        assert_eq!(n.title, "Claude is asking to use a tool");
        assert_eq!(n.dedupe_key.as_deref(), Some("permission:terminal:sess"));
    }

    #[test]
    fn permission_from_engine_opens_the_thread_scoped_by_thread() {
        let n = permission_from_engine(
            "0123456789abcdef",
            "req-7",
            "Bash",
            Some(&json!({ "command": "ls -la" })),
        );
        assert_eq!(n.kind, NotificationKind::Permission);
        assert_eq!(n.body.as_deref(), Some("ls -la · session 01234567"));
        let action = n.action.as_ref().unwrap();
        // Open-only: no resolve path can answer an ACP ask from outside the
        // thread yet, and WP-40b reads every `permission.decide` as hooks.
        assert_eq!(action["kind"], "open.thread");
        assert!(action.get("via").is_none());
        assert_eq!(action["threadId"], "0123456789abcdef");
        assert_eq!(action["requestId"], "req-7");
        assert_eq!(
            n.dedupe_key.as_deref(),
            Some("permission:acp:0123456789abcdef:req-7")
        );
        // Same request id in another session is a different ask.
        assert_ne!(
            engine_permission_key("thread-a", "req-7"),
            engine_permission_key("thread-b", "req-7")
        );
        assert_eq!(n.source, SOURCE_ENGINE_CLAUDE);
    }

    #[test]
    fn terminal_permission_key_prefers_terminal_then_session() {
        assert_eq!(terminal_permission_key(Some("t"), Some("s")), "permission:terminal:t");
        assert_eq!(terminal_permission_key(None, Some("s")), "permission:terminal:s");
        assert_eq!(terminal_permission_key(Some(""), Some("s")), "permission:terminal:s");
        assert_eq!(terminal_permission_key(None, None), "permission:terminal:unknown");
        for ev in ["Stop", "SessionEnd"] {
            assert!(ends_terminal_permissions(ev));
        }
        for ev in ["PostToolUse", "PreToolUse", "PermissionRequest", "Notification"] {
            assert!(!ends_terminal_permissions(ev));
        }
        assert_eq!(
            terminal_permission_keys(Some("t"), Some("s")),
            vec!["permission:terminal:t".to_string(), "permission:terminal:s".to_string()]
        );
        assert_eq!(
            terminal_permission_keys(None, Some("s")),
            vec!["permission:terminal:s".to_string()]
        );
    }

    #[test]
    fn parallel_tool_finishing_does_not_resolve_a_waiting_prompt() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), Some("s1"));
        let key = &keys[0];
        prompts.requested(
            key,
            Some("toolu_bash"),
            Some("Bash"),
            Some(&json!({ "command": "rm -rf build" })),
        );
        // A parallel Read in the same terminal finishes first: not the ask.
        let resolved = prompts.tool_finished(
            &keys,
            Some("toolu_read"),
            Some("Read"),
            Some(&json!({ "file_path": "a.rs" })),
        );
        assert!(resolved.is_empty());
        // The asked-about call finishes: now the row is over.
        let resolved = prompts.tool_finished(
            &keys,
            Some("toolu_bash"),
            Some("Bash"),
            Some(&json!({ "command": "rm -rf build" })),
        );
        assert_eq!(resolved, vec![key.clone()]);
        // Nothing left: a later PostToolUse resolves nothing.
        assert!(prompts
            .tool_finished(&keys, Some("toolu_bash"), Some("Bash"), None)
            .is_empty());
    }

    #[test]
    fn prompt_matches_on_name_and_input_when_a_payload_has_no_tool_use_id() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), None);
        let bash = json!({ "command": "cargo publish" });
        prompts.requested(&keys[0], None, Some("Bash"), Some(&bash));
        // Same tool, different input: a parallel call, not the ask.
        let other = json!({ "command": "ls" });
        assert!(prompts
            .tool_finished(&keys, Some("toolu_x"), Some("Bash"), Some(&other))
            .is_empty());
        assert_eq!(
            prompts.tool_finished(&keys, Some("toolu_y"), Some("Bash"), Some(&bash)),
            vec![keys[0].clone()]
        );
    }

    #[test]
    fn folded_prompts_resolve_only_when_the_last_one_finishes() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), None);
        prompts.requested(&keys[0], Some("a"), Some("Bash"), None);
        prompts.requested(&keys[0], Some("b"), Some("Edit"), None);
        assert!(prompts.tool_finished(&keys, Some("a"), Some("Bash"), None).is_empty());
        assert_eq!(
            prompts.tool_finished(&keys, Some("b"), Some("Edit"), None),
            vec![keys[0].clone()]
        );
    }

    #[test]
    fn stop_ends_every_prompt_even_ones_not_remembered() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), Some("s1"));
        prompts.requested(&keys[0], Some("a"), Some("Bash"), None);
        assert_eq!(prompts.ended(&keys), keys);
        assert!(prompts.tool_finished(&keys, Some("a"), Some("Bash"), None).is_empty());
        // After a restart nothing is remembered; Stop still resolves the row.
        assert_eq!(TerminalPrompts::default().ended(&keys), keys);
    }

    #[test]
    fn end_events_cover_a_prompt_denied_in_the_terminal() {
        // A denied prompt never gets `PostToolUse`; each of these must end it.
        for event in ["Stop", "SessionEnd", "UserPromptSubmit"] {
            assert!(ends_terminal_permissions(event), "{event} must end prompts");
        }
        for event in ["PostToolUse", "PostToolUseFailure", "PreToolUse", "Notification"] {
            assert!(!ends_terminal_permissions(event), "{event} must not end every prompt");
        }
        assert!(finishes_terminal_tool("PostToolUse"));
        assert!(finishes_terminal_tool("PostToolUseFailure"));
        assert!(!finishes_terminal_tool("Stop"));
    }

    #[test]
    fn denied_prompt_resolves_on_the_next_user_prompt() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), Some("s1"));
        // PermissionRequest carries no tool_use_id.
        prompts.requested(
            &keys[0],
            None,
            Some("Bash"),
            Some(&json!({ "command": "rm -rf build" })),
        );
        // Denied: no PostToolUse ever arrives. The next UserPromptSubmit ends it.
        assert!(ends_terminal_permissions("UserPromptSubmit"));
        assert_eq!(prompts.ended(&keys), keys);
        assert!(prompts
            .tool_finished(
                &keys,
                Some("toolu_late"),
                Some("Bash"),
                Some(&json!({ "command": "rm -rf build" })),
            )
            .is_empty());
    }

    #[test]
    fn approved_but_failed_tool_resolves_via_post_tool_use_failure_fingerprint() {
        let mut prompts = TerminalPrompts::default();
        let keys = terminal_permission_keys(Some("t1"), None);
        let input = json!({ "command": "cargo publish" });
        prompts.requested(&keys[0], None, Some("Bash"), Some(&input));
        // PostToolUseFailure carries a tool_use_id, the request did not:
        // the tool_name + input fingerprint is what matches.
        assert!(finishes_terminal_tool("PostToolUseFailure"));
        assert_eq!(
            prompts.tool_finished(&keys, Some("toolu_fail"), Some("Bash"), Some(&input)),
            vec![keys[0].clone()]
        );
    }

    #[test]
    fn violation_names_the_pkg_and_folds_per_target() {
        let n = violation("com.ikenga.pkg-browser", "shell.execute", "ffmpeg");
        assert_eq!(n.kind, NotificationKind::Violation);
        assert_eq!(n.title, "pkg-browser was blocked from spawning ffmpeg");
        assert_eq!(n.body.as_deref(), Some("com.ikenga.pkg-browser · shell.execute"));
        assert_eq!(n.action.as_ref().unwrap()["kind"], "open.violations");
        assert_eq!(
            n.dedupe_key,
            Some(violation_key("com.ikenga.pkg-browser", "shell.execute", "ffmpeg"))
        );
        assert_eq!(n.coalesce, Coalesce::WhileUnread);
        let fetch = violation("p", "http.fetch", "https://example.com");
        assert_eq!(fetch.title, "p was blocked from fetching https://example.com");
    }

    #[test]
    fn violation_key_is_bounded_and_carries_no_payload() {
        let secret = "GET https://api.example.com/v1/items?token=s3cr3t&page=2#frag";
        let key = violation_key("com.x.p", "http.fetch", secret);
        assert!(key.starts_with("violation:com.x.p:http.fetch:"));
        assert_eq!(key.rsplit(':').next().unwrap().len(), 16);
        assert!(!key.contains("s3cr3t") && !key.contains("api.example.com"));
        // Differing query strings / fragments fold into one key.
        assert_eq!(
            key,
            violation_key("com.x.p", "http.fetch", "GET https://api.example.com/v1/items?page=3")
        );
        // A different path, method or host does not.
        assert_ne!(
            key,
            violation_key("com.x.p", "http.fetch", "GET https://api.example.com/v1/other")
        );
        assert_ne!(
            key,
            violation_key("com.x.p", "http.fetch", "POST https://api.example.com/v1/items")
        );
        // A huge attempted string still yields a bounded key.
        let long = format!("ffmpeg {}", "x".repeat(10_000));
        assert!(violation_key("com.x.p", "shell.execute", &long).len() < 80);
    }

    #[test]
    fn violation_target_normalizes_http_fetch_and_keeps_other_scopes() {
        assert_eq!(
            violation_target("http.fetch", "GET https://a.test:8443/x/y?q=1#f"),
            "GET https://a.test:8443/x/y"
        );
        // Redirect refusal: the refused target is the redirect location.
        assert_eq!(
            violation_target("http.fetch", "GET https://a.test/start -> https://evil.test/p?t=1"),
            "GET https://evil.test/p"
        );
        assert_eq!(
            violation_target("http.fetch", "https://user:pw@a.test/?q"),
            "https://a.test"
        );
        // Not a URL: left as-is.
        assert_eq!(violation_target("http.fetch", "GET not a url"), "GET not a url");
        assert_eq!(violation_target("shell.execute", " ffmpeg "), "ffmpeg");
        // The title shows the normalized target too — no query string.
        let n = violation("p", "http.fetch", "GET https://a.test/x?token=abc");
        assert_eq!(n.title, "p was blocked from fetching GET https://a.test/x");
    }

    #[test]
    fn run_terminal_with_artifacts_carries_count_and_first_path() {
        let artifacts = json!([
            { "path": "/tmp/out/snap-1.png", "mime": "image/png", "producedBy": "Write" },
            { "path": "/tmp/out/snap-2.png", "mime": "image/png", "producedBy": "Write" },
        ]);
        let done = run_terminal_with_artifacts(
            "r1",
            "done",
            "claude-code",
            Some("pulse-refresh"),
            Some("/home/me/royalti-co"),
            None,
            Some(&artifacts),
        )
        .unwrap();
        let action = done.action.as_ref().unwrap();
        assert_eq!(action["kind"], "open.chi_run");
        assert_eq!(action["artifactCount"], 2);
        assert_eq!(action["firstArtifactPath"], "/tmp/out/snap-1.png");
        assert_eq!(
            done.body.as_deref(),
            Some("2 artifacts · claude-code · royalti-co")
        );

        let failed = run_terminal_with_artifacts(
            "r1",
            "failed",
            "codex",
            None,
            None,
            Some("exit 1"),
            Some(&json!([{ "path": "/tmp/partial.md" }])),
        )
        .unwrap();
        assert_eq!(failed.body.as_deref(), Some("exit 1 · 1 artifact · codex"));
        assert_eq!(failed.action.as_ref().unwrap()["artifactCount"], 1);

        // No artifacts: count 0, null path, body unchanged.
        let plain = run_terminal("r2", "done", "claude-code", None, None, None).unwrap();
        assert_eq!(plain.action.as_ref().unwrap()["artifactCount"], 0);
        assert!(plain.action.as_ref().unwrap()["firstArtifactPath"].is_null());
        assert_eq!(plain.body.as_deref(), Some("claude-code"));
    }

    #[test]
    fn run_terminal_maps_done_to_finished_and_failed_to_failed() {
        let done = run_terminal(
            "run-abcdefgh-1",
            "done",
            "claude-code",
            Some("pulse-refresh\nsecond line"),
            Some("/home/me/royalti-co"),
            None,
        )
        .unwrap();
        assert_eq!(done.kind, NotificationKind::RunFinished);
        assert_eq!(done.title, "pulse-refresh finished");
        assert_eq!(done.body.as_deref(), Some("claude-code · royalti-co"));
        assert_eq!(done.action.as_ref().unwrap()["kind"], "open.chi_run");
        assert_eq!(done.dedupe_key.as_deref(), Some("run:run-abcdefgh-1:done"));

        let failed = run_terminal(
            "run-abcdefgh-1",
            "failed",
            "codex",
            None,
            None,
            Some("exit 1\nstack…"),
        )
        .unwrap();
        assert_eq!(failed.kind, NotificationKind::RunFailed);
        assert_eq!(failed.title, "Chi run run-abcd failed");
        assert_eq!(failed.body.as_deref(), Some("exit 1 · codex"));
        assert_ne!(failed.dedupe_key, done.dedupe_key);
    }

    #[test]
    fn run_terminal_ignores_cancelled_and_non_terminal_statuses() {
        for status in ["cancelled", "running", "queued", "awaiting_auth"] {
            assert!(run_terminal("r", status, "claude-code", None, None, None).is_none());
        }
    }

    #[test]
    fn update_is_once_per_target_and_version() {
        let shell = update(UpdateSource::Shell, " 0.9.1 ", None, None).unwrap();
        assert_eq!(shell.kind, NotificationKind::Update);
        assert_eq!(shell.title, "Ikenga 0.9.1 is available");
        assert_eq!(shell.action.as_ref().unwrap()["kind"], "open.release_notes");
        assert_eq!(shell.dedupe_key.as_deref(), Some("update:shell:0.9.1"));
        assert_eq!(shell.coalesce, Coalesce::Once);

        let pkg = update(
            UpdateSource::Pkg,
            "1.2.0",
            Some("com.ikenga.tasks"),
            Some("Tasks"),
        )
        .unwrap();
        assert_eq!(pkg.title, "Tasks 1.2.0 is available");
        assert_eq!(pkg.action.as_ref().unwrap()["pkgId"], "com.ikenga.tasks");
        assert_eq!(pkg.dedupe_key.as_deref(), Some("update:pkg:com.ikenga.tasks@1.2.0"));

        assert!(update(UpdateSource::Pkg, "1.2.0", None, None).is_err());
        assert!(update(UpdateSource::Shell, "   ", None, None).is_err());
        assert!(UpdateSource::parse("shell").is_ok());
        assert!(UpdateSource::parse("os").is_err());
    }

    #[test]
    fn basename_handles_both_separators_and_trailing_slashes() {
        assert_eq!(basename("/a/b/c"), "c");
        assert_eq!(basename("/a/b/c/"), "c");
        assert_eq!(basename("C:\\x\\y"), "y");
        assert_eq!(basename("solo"), "solo");
    }
}
