//! Which of the tables in `ikenga.db` a package may use at all.
//!
//! Every table there is made by Ikenga's own migrations, a package makes none.
//! Those that hold the person's work (tasks, mail, sales, …) are open to a
//! package that declares them; those Ikenga works with itself (settings,
//! packages, approvals, sessions, notifications, …) to none, declared or not.
//!
//! A new table is closed until it is put on [`OPEN`]: the test below fails
//! while one is on neither list, or on both.
//!
//! `pkg::db_authorizer` applies this to every statement, on the desktop, for a
//! package's processes and on the daemon, by the name SQLite itself gives.
//!
//! The limit: a package's own process runs as the person and can open the file
//! itself. This holds what goes through Ikenga, not a process that goes around
//! it (`db_scope`, "Remaining drift").
//!
//! `src/lib/ngwa/kept-tables.ts` has [`KEPT`] too, to say so before an install;
//! its test compares the two.

/// Open to a package that declares them.
pub const OPEN: &[&str] = &[
    "agent_handoffs",
    "agent_reports",
    "agent_runs",
    "architecture_decisions",
    "bank_accounts",
    "calendar_events",
    "cfo_processing_runs",
    "classification_rules",
    "contacts",
    "content_calendar",
    "content_performance_history",
    "content_pieces",
    "content_published",
    "content_stage_transitions",
    "cron_job_runs",
    "delegations",
    "demos_booked",
    "email_actions",
    "email_drafts",
    "email_index",
    "email_messages",
    "email_replies",
    "email_sequences",
    "exchange_rates",
    "feature_score_history",
    "finance_alerts",
    "fundraising_activities",
    "fundraising_deals",
    "fundraising_outreach",
    "ideas_backlog",
    "inter_company_entries",
    "latest_account_balances",
    "learnings",
    "mail_thread_state",
    "meeting_action_items",
    "meeting_speakers",
    "meeting_summaries",
    "meeting_transcripts",
    "meetings",
    "metrics_snapshots",
    "newsletter_sends",
    "notifications",
    "outbound_newsletter_drafts",
    "outbound_sent_log",
    "outbound_sequence_steps",
    "outbound_sequences",
    "pa_action_drafts",
    "partnership_deals",
    "partnership_stage_transitions",
    "paystack_splits",
    "product_features",
    "receivables",
    "research_notes",
    "research_sources",
    "review_items",
    "risk_register",
    "sales_activities",
    "sales_deals",
    "sales_forecasts",
    "sales_lead_scores",
    "sales_stage_transitions",
    "social_queue",
    "strategic_initiatives",
    "strategy_cycles",
    "strategy_key_results",
    "strategy_objectives",
    "task_events",
    "task_signals",
    "tasks",
    "tech_debt_items",
    "transaction_ledger",
];

/// Ikenga's own. A table no longer there stays, so that its name is not free.
pub const KEPT: &[&str] = &[
    "_pa_migrations",
    "activity_bar_pins",
    "activity_bar_sections",
    "adapter_configs",
    "artifact_comments",
    "artifact_comments_new",
    "browser_sessions",
    "change_authors",
    "chat_messages",
    "chat_sessions",
    "chat_threads",
    "chat_user_turns",
    "chi_cache",
    "chrome_profiles",
    "claude_asset_preferences",
    "claude_sessions",
    "email_ingest_cursor",
    "email_triage_cursor",
    "iyke_agent_inbox",
    "iyke_agents",
    "iyke_kv",
    "iyke_locks",
    "iyke_scratchpads",
    "iyke_seats",
    "iyke_timers",
    "iyke_todo_comments",
    "iyke_todos",
    "layout_state",
    "mbox_sync_state",
    "ngwa_transcript_files",
    "ngwa_usage_messages",
    "ngwa_usage_session_starts",
    "ngwa_usage_sessions",
    "ngwa_usage_turns",
    "notification_mutes",
    "outbound_email_approvals",
    "pa_actions_cursor",
    "pkg_capability_snapshots",
    "pkg_installed",
    "pkg_local_storage",
    "pkg_migrations",
    "pkg_permission_violations",
    "pkg_permissions_granted",
    "pkg_settings",
    "project_settings",
    "projects",
    "render_jobs",
    "settings_kv",
    "shell_notifications",
    "storyboard_beats",
    "storyboard_jobs",
    "storyboards",
    "studio_messages",
    "studio_threads",
    "task_approvals",
    "video_projects",
    "viewer_recents",
];

/// Whether `table` is one Ikenga keeps to itself, as it is spelled in SQL.
pub fn is_kept(table: &str) -> bool {
    let t = table.to_ascii_lowercase();
    KEPT.contains(&t.as_str()) || t.starts_with("sqlite_") || t.starts_with("pragma_")
}

/// Those of `declared` that a package gets.
pub fn granted(declared: &[String]) -> Vec<String> {
    let open = |t: &&String| OPEN.contains(&t.to_ascii_lowercase().as_str());
    declared.iter().filter(open).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn every_table_is_on_one_of_the_two_lists() {
        let tmp = tempfile::tempdir().unwrap();
        let db = crate::db::PaDb::new(tmp.path().join("ikenga.db"));
        let pool = db.ensure_pool().await.unwrap();
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT lower(name) FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        for t in &tables {
            let on = (OPEN.contains(&t.as_str()), KEPT.contains(&t.as_str()));
            assert!(
                on.0 != on.1,
                "`{t}` must be on exactly one list of db_tables.rs. OPEN is for the \
                 person's own work, which packages may read AND change; if in doubt, KEPT"
            );
        }
        for t in OPEN {
            assert!(tables.iter().any(|x| x == t), "`{t}` is open and not there");
        }
    }

    #[test]
    fn only_open_tables_are_granted_however_they_are_spelled() {
        let declared = ["Tasks", "PKG_SETTINGS", "sqlite_master", "*", "not_there"];
        assert_eq!(granted(&declared.map(String::from)), ["Tasks"]);
        for t in ["Pkg_Settings", "sqlite_schema", "pragma_table_info"] {
            assert!(is_kept(t), "{t}");
        }
        assert!(!is_kept("tasks") && !is_kept("not_there"));
    }
}
