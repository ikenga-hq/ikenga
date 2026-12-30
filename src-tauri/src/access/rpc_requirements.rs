//! Route → capability mapping for every `rpc.rs` arm (G-ACCESS §1.6).
//!
//! **Append-only for arm-adding WPs** (§1.5, §9.3): a WP that adds an
//! `rpc.rs` arm appends its row here *and* regenerates
//! `src/lib/access/rpc-requirements.gen.ts` (`IKENGA_UPDATE_GENERATED=1 cargo
//! test --lib access::caps_ts`) in the same change. Changing an existing
//! row's requirement is a G-ACCESS erratum.
//!
//! A-1 (`tests::every_rpc_arm_is_mapped`) lexes `rpc.rs` with the parity
//! gate's own arm parser (`server::parity::served_verbs`) and fails when an
//! arm has no row, or a row names no arm. At runtime an unmapped command is
//! `{caps: all 7, class: owner}` (§1.6 rule 2, [`requirement`]).

use super::caps::Cap::{Approve, Dispatch, Files, Install, Secrets, Sessions, Settings};
use super::caps::{CapSet, Requirement};

const ALL: &[super::caps::Cap] = &[
    Files, Sessions, Dispatch, Approve, Install, Settings, Secrets,
];

macro_rules! req {
    (shared[$($c:ident),*]) => { Requirement::shared(&[$($c),*]) };
    (owner[$($c:ident),*]) => { Requirement::owner(&[$($c),*]) };
    (owner_all) => { Requirement::owner(ALL) };
    (operator) => { Requirement::operator() };
    (access) => { Requirement::access() };
    (internal) => { Requirement::internal() };
}

/// Every served verb → its requirement (§1.6 "RPC arms on `main`" + "New
/// (§9)"). Grouped by family; order is not significant (the generated TS is
/// sorted).
pub const RPC_REQUIREMENTS: &[(&str, Requirement)] = &[
    // ── PTY ──
    ("pty_list", req!(owner[Sessions])),
    ("pty_terminal_list", req!(owner[Sessions])),
    ("pty_foreground", req!(owner[Sessions])),
    ("pty_foreground_snapshot", req!(owner[Sessions])),
    // What `/ws/pty` shows.
    ("pty_screen", req!(owner[Sessions])),
    ("pty_spawn", req!(owner[Dispatch])),
    ("pty_write", req!(owner[Dispatch])),
    ("terminal_say", req!(owner[Dispatch])),
    ("pty_resize", req!(owner[Dispatch])),
    ("pty_kill", req!(owner[Dispatch])),
    // Claude terminal hooks (gap audit rank 11). Owner class: these are about
    // the caller's own terminals, never a share's. The decision needs
    // `approve`, so the routing preference (§5.1) withholds it as it does
    // `permission_decide`.
    ("term_hooks_info", req!(owner[Sessions])),
    ("term_hooks_places", req!(owner[Sessions])),
    ("term_hooks_statusline_snapshot", req!(owner[Sessions])),
    ("term_hooks_decide", req!(owner[Approve])),
    // ── fs read ──
    ("fs_exists", req!(shared[Files])),
    ("fs_read", req!(shared[Files])),
    ("fs_list", req!(shared[Files])),
    ("fs_kind", req!(shared[Files])),
    ("fs_ignored", req!(shared[Files])),
    ("fs_stat", req!(shared[Files])),
    ("fs_mime", req!(shared[Files])),
    ("fs_search", req!(shared[Files])),
    ("fs_search_text", req!(shared[Files])),
    ("fs_roots_list", req!(owner[Files])),
    // Gap audit 2026-10-06 rank 1 (user decision 2026-10-07): each principal
    // edits its own allowlist, in its own child; the broker routes an
    // admin's edit of another principal's (`broker::fs_roots_admin`). This
    // supersedes §1.6's pending `operator` default, which no T1 principal
    // could ever reach. `settings` limits it to the owner's password
    // session, the T0 host bearer, or a `full` device (P-26 strength).
    ("fs_roots_add", req!(owner[Files, Settings])),
    ("fs_roots_remove", req!(owner[Files, Settings])),
    ("fs_roots_reset", req!(owner[Files, Settings])),
    ("fs_home", req!(owner[Files])),
    // Viewer mount management (gap audit rank 8).
    ("viewer_serve", req!(shared[Files])),
    ("viewer_stop", req!(shared[Files])),
    // Text that isn't saved yet: for who may save it.
    ("viewer_draft", req!(shared[Files, Dispatch])),
    // ── fs write (P-2: files + dispatch) ──
    ("fs_write", req!(shared[Files, Dispatch])),
    ("fs_trash", req!(shared[Files, Dispatch])),
    ("fs_mkdir", req!(shared[Files, Dispatch])),
    ("fs_rename", req!(shared[Files, Dispatch])),
    // ── raw DB (P-3: owner-class) ──
    ("db_query", req!(owner[Files, Sessions, Settings])),
    ("db_exec", req!(owner_all)),
    // ── pkg UI ──
    ("pkg_content_html", req!(shared[Files])),
    ("pkg_content_revoke", req!(shared[Files])),
    // A package reads/writes its OWN scoped SQLite (host.dbQuery/dbExec) in a
    // browser session. Given EXACTLY the rights of the operator `db_query` /
    // `db_exec` so a package can do no more than the account already can and no
    // less: owner-class, so a shared-project member or a reduced device is
    // refused (same as the raw DB verbs). What it may TOUCH within that is
    // confined to the package's declared `sqlite.tables` by the SQLite
    // authorizer (`pkg::db_authorizer`); this is who-may-ask.
    ("pkg_db_query", req!(owner[Files, Sessions, Settings])),
    ("pkg_db_exec", req!(owner_all)),
    ("pkg_kernel_status", req!(shared[Files])),
    ("list_skill_actions", req!(shared[Files])),
    ("list_all_skill_actions", req!(shared[Files])),
    ("pkg_settings_get", req!(shared[Files])),
    ("pkg_activity_bar_set_badge", req!(shared[Files])),
    ("pkg_trust_list_pending", req!(shared[Files])),
    ("pkg_is_trusted_for_elevated", req!(shared[Files])),
    ("pkg_trust_list", req!(shared[Files])),
    ("pkg_health_scan", req!(shared[Files])),
    // ── secrets ──
    ("secrets_get", req!(owner[Secrets])),
    ("secrets_get_scoped", req!(owner[Secrets])),
    ("secrets_list_keys", req!(owner[Settings])),
    ("secrets_list_keys_scoped", req!(owner[Settings])),
    ("secrets_index_names", req!(owner[Settings])),
    ("secrets_default_names", req!(owner[Settings])),
    ("secrets_vault_status", req!(owner[Settings])),
    ("secrets_set", req!(owner[Settings, Secrets])),
    ("secrets_delete", req!(owner[Settings, Secrets])),
    ("secrets_set_scoped", req!(owner[Settings, Secrets])),
    ("secrets_delete_scoped", req!(owner[Settings, Secrets])),
    // WP-20-tagged lock family, served by WP-21 (§1.6 row "WP-20-tagged,
    // served by WP-21 in W3"; X-1). Names confirmed against WP-21's arm.
    ("secrets_lock_state", req!(owner[])),
    ("secrets_lock", req!(owner[Settings])),
    ("secrets_unlock", req!(owner[Settings, Secrets])),
    ("secrets_set_passphrase", req!(owner[Settings, Secrets])),
    // ── supabase ──
    ("supabase_config_get", req!(owner[Secrets])),
    ("supabase_config_set", req!(owner[Settings, Secrets])),
    ("supabase_config_clear", req!(owner[Settings, Secrets])),
    // ── settings (a share writes project scope only, §4.5.4) ──
    ("settings_get", req!(shared[Files])),
    ("settings_read_file", req!(shared[Files])),
    ("settings_get_all", req!(owner[Files])),
    ("settings_set", req!(shared[Settings])),
    ("settings_write_field", req!(shared[Settings])),
    ("settings_clear_all", req!(owner[Settings])),
    // ── data / backup ──
    ("data_health_scan", req!(owner[Settings])),
    ("data_health_db_size", req!(owner[Settings])),
    ("backup_list", req!(owner[Settings])),
    ("backup_delete", req!(owner[Settings])),
    ("backup_export", req!(owner[Settings])),
    ("backup_import", req!(owner[Settings])),
    ("db_export_ndjson", req!(owner[Settings])),
    ("db_import_ndjson", req!(owner[Settings])),
    // ── chi / agent-ops / identity ──
    ("chi_status", req!(shared[Sessions])),
    ("chi_list", req!(shared[Sessions])),
    // WP-P10. Owner-class: a run executes as the serving principal's uid with
    // that principal's engine logins, and neither a run's cwd nor a run id is
    // share-root-confined, so a share member may not dispatch, resume or
    // cancel one in the Owner's child (reads stay `shared[Sessions]`).
    ("chi_run", req!(owner[Dispatch])),
    ("chi_resume", req!(owner[Dispatch])),
    ("chi_cancel", req!(owner[Dispatch])),
    // ── conversations (docs/chat/spec.md §9): a share reads the ones inside
    // its project; it never starts or changes one. ──
    ("session_get", req!(shared[Sessions])),
    ("session_list", req!(shared[Sessions])),
    ("session_events", req!(shared[Sessions])),
    ("session_search", req!(shared[Sessions])),
    ("session_create", req!(owner[Dispatch])),
    ("session_models", req!(owner[Dispatch])),
    ("session_rename", req!(owner[Dispatch])),
    ("session_archive", req!(owner[Dispatch])),
    ("session_delete", req!(owner[Dispatch])),
    // The terminal's own rules apply there, but whoever may dispatch can
    // open a terminal with the engine in it anyway (`pty_spawn`).
    ("session_open_terminal", req!(owner[Dispatch])),
    ("session_take_back", req!(owner[Dispatch])),
    ("session_continue", req!(owner[Dispatch])),
    // ── Chi seats (owner-class: a share never reaches the seat store) ──
    ("seats_list", req!(owner[Sessions])),
    ("seats_get", req!(owner[Sessions])),
    ("seats_engines", req!(owner[Sessions])),
    ("seats_resolve", req!(owner[Dispatch])),
    ("seats_create", req!(owner[Dispatch])),
    ("seats_move", req!(owner[Dispatch])),
    ("seats_resume", req!(owner[Dispatch])),
    ("seats_fill", req!(owner[Dispatch])),
    ("seats_queue", req!(owner[Dispatch])),
    ("seats_clear", req!(owner[Dispatch])),
    ("seats_rename", req!(owner[Dispatch])),
    ("seats_remove", req!(owner[Dispatch])),
    ("seats_release", req!(owner[Dispatch])),
    ("agent_ops_list_jobs", req!(owner[Sessions])),
    ("agent_ops_tail_run", req!(owner[Sessions])),
    ("agent_ops_upsert_job", req!(owner[Settings, Dispatch])),
    ("agent_ops_delete_job", req!(owner[Settings, Dispatch])),
    ("agent_ops_set_enabled", req!(owner[Settings, Dispatch])),
    ("os_username", req!(owner[])),
    // ── notifications (a share sees only the project's permission rows) ──
    ("notifications_list", req!(shared[Sessions])),
    ("notifications_unread_count", req!(shared[Sessions])),
    ("notifications_mark_read", req!(owner[])),
    ("notifications_mark_all_read", req!(owner[])),
    ("notifications_mute_state", req!(owner[])),
    ("notifications_mute_kind", req!(owner[])),
    ("notifications_unmute_kind", req!(owner[])),
    // ── projects ──
    ("project_list", req!(shared[Files])),
    ("project_get_active", req!(shared[Files])),
    ("project_inventory", req!(shared[Files])),
    ("project_skills_list", req!(shared[Files])),
    ("project_artifacts_walk", req!(shared[Files])),
    ("project_artifacts_scan", req!(shared[Files])),
    ("project_create", req!(owner[Settings])),
    ("project_update", req!(owner[Settings])),
    ("project_archive", req!(owner[Settings])),
    ("project_set_active", req!(owner[Settings])),
    ("project_scaffold_claude", req!(owner[Settings])),
    // ── activity bar (the viewer's own chrome) ──
    ("activity_sections_list", req!(owner[])),
    ("activity_sections_create", req!(owner[])),
    ("activity_sections_update", req!(owner[])),
    ("activity_sections_remove", req!(owner[])),
    ("activity_pins_list", req!(owner[])),
    ("activity_pins_add", req!(owner[])),
    ("activity_pins_resolve_artifact", req!(owner[])),
    ("activity_pins_touch_open", req!(owner[])),
    ("activity_pins_remove", req!(owner[])),
    ("activity_pins_reorder", req!(owner[])),
    // ── comments (non-Owner edits only their own rows, §4.5.4) ──
    ("comment_get", req!(shared[Files])),
    ("comment_list", req!(shared[Files])),
    ("comment_create", req!(shared[Files])),
    ("comment_set_status", req!(shared[Files])),
    ("comment_delete", req!(shared[Files])),
    ("comment_record_routing", req!(shared[Dispatch])),
    // ── studio threads ──
    ("studio_thread_get", req!(shared[Sessions])),
    ("studio_thread_list_recent", req!(shared[Sessions])),
    ("studio_message_list", req!(shared[Sessions])),
    ("studio_thread_get_or_create", req!(shared[Dispatch])),
    ("studio_message_append", req!(shared[Dispatch])),
    ("studio_thread_delete", req!(owner[Dispatch])),
    // ── claude config / detect ──
    ("claude_config_load", req!(owner[Files])),
    ("claude_config_read_file", req!(owner[Files])),
    ("claude_config_resolve_cascade", req!(owner[Files])),
    ("detect_agent", req!(owner[])),
    ("detect_agents", req!(owner[])),
    ("detect_agent_config", req!(owner[Files])),
    ("list_claude_projects", req!(owner[Files])),
    ("list_agent_projects", req!(owner[Files])),
    ("claude_asset_list_pins", req!(owner[Files])),
    ("engine_layout", req!(owner[])),
    ("terminal_detect_shells", req!(owner[])),
    ("claude_asset_pin", req!(owner[Settings])),
    ("claude_asset_unpin", req!(owner[Settings])),
    // ── transcripts (a share is confined to the project's cwd) ──
    ("claude_read_jsonl", req!(shared[Sessions])),
    // Everything a session did, with what its commands printed: never in a share.
    ("conversation_replay_page", req!(owner[Sessions])),
    ("conversation_replay_after", req!(owner[Sessions])),
    ("conversation_replay_step", req!(owner[Sessions])),
    ("conversation_replay_search", req!(owner[Sessions])),
    ("session_replay_page", req!(owner[Sessions])),
    ("past_sessions_look_in_wsl", req!(owner[Sessions])),
    ("past_sessions_page", req!(owner[Sessions])),
    ("past_sessions_wsl", req!(owner[Sessions])),
    ("past_session_touched", req!(owner[Sessions])),
    ("session_replay_after", req!(owner[Sessions])),
    ("session_replay_cost", req!(owner[Sessions])),
    ("session_replay_step", req!(owner[Sessions])),
    ("session_replay_search", req!(owner[Sessions])),
    // ── Ngwa vault ──
    ("claude_store_list", req!(shared[Files])),
    ("oba_dependents", req!(shared[Files])),
    ("oba_missing_requires", req!(shared[Files])),
    ("claude_primitive_enable_for", req!(shared[Install])),
    ("claude_primitive_disable_for", req!(shared[Install])),
    ("claude_primitive_remove_for", req!(shared[Install])),
    ("claude_store_import", req!(owner[Install])),
    // Settings › Permissions: a rule lets every later session act without
    // asking, so changing one takes both.
    ("claude_permission_always_offer", req!(owner[Settings])),
    ("claude_permission_rules_read", req!(owner[Settings])),
    ("claude_permission_rule_edit", req!(owner[Settings, Approve])),
    ("claude_primitive_enable", req!(owner[Install])),
    ("claude_primitive_disable", req!(owner[Install])),
    ("claude_primitive_remove", req!(owner[Install])),
    ("claude_primitive_copy", req!(owner[Install])),
    ("claude_primitive_move", req!(owner[Install])),
    ("claude_primitive_copy_batch", req!(owner[Install])),
    ("oba_backfill_registry", req!(owner[Install])),
    ("oba_forget", req!(owner[Install])),
    ("oba_safe_delete", req!(owner[Install])),
    ("oba_set_auto_update", req!(owner[Install])),
    ("oba_relink_dependents", req!(owner[Install])),
    ("oba_unlink_one", req!(owner[Install])),
    // WP-18b part c: the git / npx installers and updaters. Install into the
    // signed-in account's own store (`store_root()` under the account's HOME
    // in its child) by spawning git / npx as that account, so they are
    // owner-class like `claude_store_import`: a share member reaches the
    // Owner's child but must never add or replace anything in the Owner's
    // Ngwa vault, nor make the Owner's host fetch from the network. The dry-run
    // resolve and the update check write nothing, but they spawn and fetch, so
    // they sit in the same class rather than `shared[Files]`.
    ("oba_install_git", req!(owner[Install])),
    ("oba_install_npx", req!(owner[Install])),
    ("oba_install_bundle", req!(owner[Install])),
    ("oba_install_with_deps", req!(owner[Install])),
    ("oba_update", req!(owner[Install])),
    ("oba_auto_update_all", req!(owner[Install])),
    ("oba_resolve_source", req!(owner[Install])),
    ("oba_check_update", req!(owner[Install])),
    // ── Ngwa snapshot: reads the Owner's personal `~/.claude` scan (as
    // `claude_config_load` does), so owner-class like it. It also carries the
    // principal's transcript USAGE (per-item session counts and tokens from
    // `~/.claude/projects`, `shared::transcript_usage`): aggregates, no
    // transcript text, but still the Owner's activity, so a share member must
    // not read it. Owner class keeps it off every share route; `claude_*`
    // transcript reads stay `shared[Sessions]` (confined to the share's cwd),
    // this one is not confinable to a project and so is never shared. ──
    ("ngwa_snapshot", req!(owner[Files])),
    // ── actions / trust ──
    ("actions_read_files", req!(shared[Files])),
    ("actions_trust_status", req!(shared[Files])),
    ("actions_write", req!(shared[Settings])),
    ("keybindings_write", req!(shared[Settings])),
    ("actions_trust_grant", req!(owner[Settings])),
    ("actions_trust_revoke", req!(owner[Settings])),
    // ── outbound approve gate ──
    // Box plan WP-5 (`04-ruby-review-and-send.md`): list / update / commit /
    // reject reach the Owner's child through a share, so a share Operator can
    // review the Owner's drafts (on the box: Ruby's, in "Ruby jobs"). The caps
    // are unchanged, so a non-share caller sees exactly what it did before.
    // The share rules live in the broker (`server::broker::approvals::gate`),
    // not here: every one of the four needs the share ROLE to be Operator (a
    // Reviewer, even one whose project row grants `approve`/`sessions`, gets
    // nothing), and a commit is a ledger approval written by the broker as the
    // authenticated viewer before the Owner's child is told to commit. The
    // child must never be the thing that says a human approved. `pa_action_drafts`
    // has no project column: an Operator of ANY share of the Owner sees ALL of
    // the Owner's drafts. `pause` and `retry` stay Owner-only: a share never
    // produces drafts, and a retry re-queues a send whose approval is spent.
    ("pa_actions_list", req!(shared[Sessions])),
    ("pa_actions_pause", req!(owner[Approve])),
    ("pa_actions_update", req!(shared[Approve])),
    ("pa_actions_commit", req!(shared[Approve])),
    ("pa_actions_retry", req!(owner[Approve])),
    ("pa_actions_reject", req!(shared[Approve])),
    // ── pkg diagnostics ──
    ("pkg_permission_violations_list", req!(owner[Settings])),
    ("pkg_permission_violations_clear", req!(owner[Settings])),
    ("pkg_db_diag", req!(owner[Settings])),
    // ── atelier / git ──
    ("atelier_file_read", req!(shared[Files])),
    ("action_git_branch", req!(shared[Files])),
    ("git_status", req!(shared[Files])),
    ("atelier_file_write", req!(shared[Files, Dispatch])),
    // Changes tab. Staging and reverting are writes (P-2, as `fs_write`).
    // The owner's commit runs the project's hooks as the serving principal, and
    // a member who can write files can write a hook. So a member's commit runs
    // nothing at all (`changes::member_commit`), and they stop and undo only
    // their own.
    ("changes_view", req!(shared[Files])),
    ("changes_file", req!(shared[Files])),
    ("changes_commits_since", req!(shared[Files])),
    ("changes_show_commit", req!(shared[Files])),
    ("changes_history", req!(shared[Files])),
    ("changes_version", req!(shared[Files])),
    ("changes_copies", req!(shared[Files])),
    ("changes_stage", req!(shared[Files, Dispatch])),
    ("changes_revert", req!(shared[Files, Dispatch])),
    ("changes_restore", req!(shared[Files, Dispatch])),
    ("changes_leave_interrupted", req!(shared[Files, Dispatch])),
    ("changes_restore_version", req!(shared[Files, Dispatch])),
    ("changes_copy_version", req!(shared[Files, Dispatch])),
    ("changes_start_tracking", req!(shared[Files, Dispatch])),
    ("changes_commit", req!(shared[Files, Dispatch])),
    ("changes_commit_progress", req!(shared[Files])),
    ("changes_commit_stop", req!(shared[Files, Dispatch])),
    ("changes_undo_commit", req!(shared[Files, Dispatch])),
    ("changes_last_by", req!(shared[Files])),
    ("page_copy_keep", req!(shared[Files, Dispatch])),
    ("page_copy_put_back", req!(shared[Files, Dispatch])),
    // The copies are what a member's revert can be undone from.
    ("changes_delete_copies", req!(owner[Files, Dispatch])),
    ("changes_copies_everywhere", req!(owner[Files])),
    ("changes_delete_left_copies", req!(owner[Files, Dispatch])),
    // ── slice 8 ──
    ("pin_screenshot_write", req!(shared[Files])),
    ("scaffold_agent_config", req!(owner[Settings])),
    // Shared-readable: the pkg host reads a pkg's manifest to check the
    // capabilities it declares before it serves a `host.*` verb, and an
    // Operator in a share hit `forbidden: class=owner` there, so every
    // pkg view (the Outbox's `host.paActions.list`, which IS share-routed)
    // failed. The arm answers an indexed pkg by exact path (operator-installed,
    // non-secret) and anything else only inside the share's narrowed guard.
    ("pkg_preview_manifest", req!(shared[Files])),
    ("pkg_discover_workspace", req!(owner[Files])),
    ("pkg_scaffold", req!(owner[Install])),
    // ── executor-routed + pkg settings (gap audit 2026-10-06 ranks 21/23/20).
    // Owner-class: each spawns (or writes the pkg config) as the serving
    // principal, and neither a sidecar's inputs, an action's run, a pin's
    // PTY / chi run nor an agent-ops job is share-root-confined. ──
    ("pkg_sidecar_call", req!(owner[Dispatch])),
    ("pkg_mcp_call", req!(owner[Dispatch])),
    ("pkg_invoke", req!(owner[Dispatch])),
    ("pkg_sidecar_rpc_send", req!(owner[Dispatch])),
    ("pkg_sidecar_rpc_shutdown", req!(owner[Dispatch])),
    ("action_exec", req!(owner[Dispatch])),
    ("comment_route", req!(owner[Dispatch])),
    ("agent_ops_run_now", req!(owner[Dispatch])),
    ("pkg_settings_set", req!(owner[Settings])),
    // ── New (§9): G-ACCESS's own arms (WP-74a registers; W3–W5 fill) ──
    ("access_status", req!(access)),
    ("access_devices_list", req!(access)),
    ("access_device_set_tier", req!(access)),
    ("access_device_revoke", req!(access)),
    ("access_pair_begin", req!(access)),
    ("access_pair_cancel", req!(access)),
    ("access_pair_pending", req!(access)),
    ("access_pair_decide", req!(access)),
    ("access_routing_get", req!(access)),
    ("access_routing_set", req!(access)),
    ("access_members_list", req!(access)),
    ("access_member_set_role", req!(access)),
    ("access_member_remove", req!(access)),
    ("access_member_restore", req!(access)),
    ("access_policy_get", req!(access)),
    ("access_policy_set_cell", req!(access)),
    ("access_policy_set_owner_approval", req!(access)),
    ("access_invite_issue", req!(access)),
    ("access_invite_revoke", req!(access)),
    ("access_people_list", req!(access)),
    ("access_people_end", req!(access)),
    ("access_people_leaving", req!(access)),
    ("access_people_leaving_add", req!(access)),
    ("access_people_leaving_answer", req!(access)),
    ("access_people_leaving_remove", req!(access)),
    ("access_people_files", req!(access)),
    ("access_people_files_delete", req!(access)),
    ("access_people_files_keep", req!(access)),
    ("access_people_handover", req!(access)),
    ("access_people_handover_cancel", req!(access)),
    ("access_people_handover_keep", req!(access)),
    ("access_people_handover_look", req!(access)),
    ("access_people_handover_start", req!(access)),
    ("access_people_offer_answer", req!(access)),
    ("access_people_offers", req!(access)),
    ("access_people_restore", req!(access)),
    // ── outside file links (box-files WP-15) ──
    ("access_file_link_create", req!(access)),
    ("access_file_links_list", req!(access)),
    ("access_file_link_revoke", req!(access)),
    ("access_file_links_admin_list", req!(access)),
    ("access_file_link_admin_revoke", req!(access)),
    ("access_shares_list", req!(access)),
    ("access_audit_list", req!(access)),
    ("access_audit_verify", req!(access)),
    ("access_audit_export", req!(access)),
    ("access_audit_record_local", req!(access)),
    ("access_audit_reseal", req!(access)),
    ("access_key_log", req!(access)),
    ("access_overview", req!(access)),
    ("access_agents", req!(access)),
    ("access_agent_stop", req!(access)),
    ("access_agent_allow", req!(access)),
    // ── push (plans/pwa S2 §7) ──
    ("access_push_config", req!(access)),
    ("access_push_subscribe", req!(access)),
    ("access_push_update", req!(access)),
    ("access_push_unsubscribe", req!(access)),
    ("access_push_list", req!(access)),
    ("access_push_test", req!(access)),
    ("permission_decide", req!(shared[Approve])),
    ("notifications_record_access", req!(internal)),
    ("share_project_info", req!(internal)),
    ("handover_export", req!(internal)),
    ("handover_forget", req!(internal)),
    ("handover_import", req!(internal)),
    ("handover_projects", req!(internal)),
    // Admin Server card. `access` class: the T1 broker serves it itself
    // (`access::is_broker_arm`) and `server::host_health::authorize` is the
    // admin rule (T1 admin / T0 owner, admin strength, never a share).
    ("server_health", req!(access)),
    ("outbox_approvals_status", req!(access)),
    ("spending_overview", req!(access)),
    ("spending_set_limit", req!(access)),
    ("spending_answer", req!(access)),
    ("spending_sync", req!(operator)),
    ("ai_accounts", req!(access)),
    ("ai_key_test", req!(access)),
    ("ai_key_share", req!(access)),
    ("ai_key_change", req!(access)),
    ("ai_key_stop", req!(access)),
    ("ai_account_default", req!(access)),
    ("services", req!(access)),
    ("service_key_test", req!(access)),
    ("service_connect", req!(access)),
    ("service_disconnect", req!(access)),
    ("service_repos", req!(access)),
    ("service_give", req!(access)),
    ("service_end", req!(access)),
    ("service_ask", req!(access)),
    ("service_request", req!(access)),
    ("service_answer", req!(access)),
    // WP-P9: the broker's cross-principal open-terminal count.
    ("server_open_terminals", req!(internal)),
    // box-files WP-15: the broker asks the creator's own child to resolve a
    // path for an outside link (06-file-links §4.1).
    ("file_link_resolve", req!(internal)),
    ("permission_relay_put", req!(operator)),
    ("permission_relay_take", req!(operator)),
    ("permission_relay_resolve", req!(operator)),
    // ── App lock (WP-C) ──
    ("app_lock_status", req!(owner[])),
    ("app_lock_clear_secret", req!(owner[Settings])),
    ("app_lock_configure", req!(owner[Settings])),
    ("app_lock_lock", req!(owner[Sessions])),
    ("app_lock_set_secret", req!(owner[Settings])),
    ("app_lock_touch", req!(owner[Sessions])),
    ("app_lock_unlock", req!(owner[Sessions])),
];

/// The §1.6 defaults for the `WP-20`-tagged verbs WP-21 did **not** serve.
/// Not arms yet, so they are NOT in [`RPC_REQUIREMENTS`] (A-1 refuses a row
/// that names no arm). WP-21 served the four `secrets_*` lock verbs, which
/// moved into the table above (X-1); `app_lock_*` served by WP-C.
/// `app_lock_unlock_biometric` stays desktop-only.
pub const PENDING_WP21: &[(&str, Requirement)] =
    &[("app_lock_unlock_biometric", req!(owner[Settings]))];

/// The requirement for `cmd`; §1.6 rule 2 for an unmapped one.
pub fn requirement(cmd: &str) -> Requirement {
    RPC_REQUIREMENTS
        .iter()
        .find(|(name, _)| *name == cmd)
        .map(|(_, r)| *r)
        .unwrap_or(Requirement::UNMAPPED)
}

/// Whether `cmd` has a row (unmapped arms are refused for non-operators at
/// the class check anyway; this is for diagnostics).
pub fn is_mapped(cmd: &str) -> bool {
    RPC_REQUIREMENTS.iter().any(|(name, _)| *name == cmd)
}

/// The caps `cmd` needs, for the `forbidden: missing=` message.
pub fn caps_for(cmd: &str) -> CapSet {
    requirement(cmd).caps
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::caps::ArmClass;
    use std::collections::BTreeSet;

    const RPC_RS: &str = include_str!("../server/rpc.rs");

    /// A-1: every `rpc.rs` arm literal has exactly one row, and no row names
    /// a non-arm. Uses the parity gate's lexer (handles `cmd @ ("a" | "b")`).
    #[test]
    fn every_rpc_arm_is_mapped() {
        let arms = crate::server::parity::served_verbs(RPC_RS);
        let mut seen = BTreeSet::new();
        let mut dupes = Vec::new();
        for (name, _) in RPC_REQUIREMENTS {
            if !seen.insert(name.to_string()) {
                dupes.push(*name);
            }
        }
        assert!(
            dupes.is_empty(),
            "duplicate RPC_REQUIREMENTS rows: {dupes:?}"
        );
        let unmapped: Vec<_> = arms.difference(&seen).collect();
        assert!(
            unmapped.is_empty(),
            "rpc.rs arms with no RPC_REQUIREMENTS row (append one in \
             src-tauri/src/access/rpc_requirements.rs, G-ACCESS §1.6 rule 1): {unmapped:?}"
        );
        let stale: Vec<_> = seen.difference(&arms).collect();
        assert!(
            stale.is_empty(),
            "RPC_REQUIREMENTS rows that name no rpc.rs arm: {stale:?}"
        );
    }

    #[test]
    fn pending_wp21_rows_are_not_double_listed() {
        for (name, _) in PENDING_WP21 {
            assert!(
                !is_mapped(name),
                "{name} is served now — drop it from PENDING_WP21"
            );
        }
    }

    #[test]
    fn unmapped_is_owner_all_seven() {
        let r = requirement("no_such_cmd");
        assert_eq!(r.class, ArmClass::Owner);
        assert_eq!(r.caps, CapSet::ALL);
    }

    /// P-3 spot checks: raw DB, PTY, secrets and the approve gate's producer
    /// and retry arms are never reachable through a share.
    #[test]
    fn p3_owner_class_families() {
        for cmd in [
            "db_exec",
            "db_query",
            "pty_spawn",
            "pty_write",
            "secrets_get",
            "supabase_config_get",
            "pa_actions_pause",
            "pa_actions_retry",
            "settings_get_all",
        ] {
            assert_eq!(requirement(cmd).class, ArmClass::Owner, "{cmd}");
        }
        assert!(
            requirement("fs_write").caps.contains(super::Dispatch),
            "P-2"
        );
    }

    /// WP-5: the review arms are share-reachable with their unchanged caps;
    /// the broker's Operator-role gate and ledger approval sit in front of them
    /// (`server::broker::approvals`, Linux-only, so not named here). A change
    /// here without that gate would hand a Reviewer the Owner's drafts.
    #[test]
    fn the_review_arms_are_shared_with_unchanged_caps() {
        assert_eq!(requirement("pa_actions_list"), Requirement::shared(&[Sessions]));
        for cmd in ["pa_actions_update", "pa_actions_commit", "pa_actions_reject"] {
            assert_eq!(requirement(cmd), Requirement::shared(&[Approve]), "{cmd}");
        }
        assert_eq!(requirement("pa_actions_pause").class, ArmClass::Owner);
        assert_eq!(requirement("pa_actions_retry").class, ArmClass::Owner);
    }

    /// WP-5, at the child: with a share's caps an Operator row reaches the four
    /// review arms and is refused the producer / retry arms by CLASS; a
    /// Reviewer's row (files, sessions) reaches only `list` at the cap level, so
    /// the broker's role gate is what keeps a Reviewer out of it.
    #[test]
    fn a_share_member_reaches_the_review_arms_by_caps_and_never_the_owner_only_ones() {
        use crate::access::caps::{Role, Tier};
        use crate::access::ctx::{AccessCtx, RequestMeta, ShareCtx, Via};
        let ctx = |role: Role| AccessCtx {
            principal_id: crate::executor::PrincipalId::new_v7(),
            via: Via::Relayed,
            device_id: None,
            tier: Tier::Full,
            share: Some(ShareCtx {
                project_key: "o/p".into(),
                project_id: "p".into(),
                member_principal_id: None,
                member_device_id: None,
                role: Some(role),
                artifact_path: None,
                owner_approval: false,
            }),
            share_headers: true,
            caps: role.default_caps(),
            admin_strength: false,
            is_admin: false,
            meta: RequestMeta::default(),
        };
        let op = ctx(Role::Operator);
        for cmd in ["pa_actions_list", "pa_actions_update", "pa_actions_commit", "pa_actions_reject"] {
            assert!(crate::access::authorize(&op, cmd).is_ok(), "{cmd}");
        }
        for cmd in ["pa_actions_pause", "pa_actions_retry"] {
            assert_eq!(crate::access::authorize(&op, cmd).unwrap_err().message, "class=owner", "{cmd}");
        }
        let rev = ctx(Role::Reviewer);
        assert!(crate::access::authorize(&rev, "pa_actions_list").is_ok());
        for cmd in ["pa_actions_update", "pa_actions_commit", "pa_actions_reject"] {
            assert_eq!(crate::access::authorize(&rev, cmd).unwrap_err().message, "missing=approve", "{cmd}");
        }
        assert!(crate::access::authorize(&ctx(Role::Guest), "pa_actions_list").is_err());
    }

    /// The Ngwa snapshot carries the principal's transcript usage, so it is
    /// owner-class (never shared) and needs `files` — mapped deliberately, not
    /// left to the unmapped default of all seven caps.
    #[test]
    fn ngwa_snapshot_is_owner_class_over_files() {
        let r = requirement("ngwa_snapshot");
        assert_eq!(r.class, ArmClass::Owner);
        assert_eq!(r.caps, CapSet::of(&[Files]));
    }

    #[test]
    fn every_access_arm_is_access_class() {
        for (name, r) in RPC_REQUIREMENTS {
            if name.starts_with("access_") {
                assert_eq!(r.class, ArmClass::Access, "{name}");
            }
        }
    }
}
