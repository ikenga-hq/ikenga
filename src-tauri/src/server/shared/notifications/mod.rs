//! Notification aggregation (WP-40, Phase 5b, D-07 `notifications`).
//!
//! **Where this lives.** The AppHandle-free core, compiled into both binaries
//! (WP-19 slice 4): the desktop's `crate::notifications` is a facade that
//! re-exports everything here and adds the webview-only pieces (the
//! `notifications://changed` forwarder, the `settings://changed` mute
//! listener, and the producers, which lean on the desktop-only Claude Code
//! engine). The daemon's `notifications_*` RPC arms call these same functions
//! over its `--data-dir` `ikenga.db`.
//!
//! One SQLite table (`notifications`, migration `0066`) that every
//! user-attention event lands in, so the notification centre (WP-40b), the
//! daily address (WP-39) and the toast bridge read one list instead of each
//! listening to a different transient event.
//!
//! # Shape
//!
//! * [`record`] is the only writer of new rows. Producers call it from the
//!   existing emit sites with a [`NewNotification`] built by one of the pure
//!   builders in `crate::notifications::producers` (desktop), so each producer's copy and dedupe key is
//!   unit-testable without a running app.
//! * Reads ([`list`], [`unread_count`]) and read-state writes ([`mark_read`],
//!   [`mark_all_read`], [`mark_read_by_key`]) back the `notifications_*` Tauri
//!   commands (`commands::notifications`) and `GET /iyke/notifications`.
//! * Resolution ([`resolve_by_key`], [`resolve_installed_updates`]) is a
//!   separate state from read: `resolved_at` says the thing a row asks about
//!   is over (a permission decided / timed out / answered in its terminal, an
//!   update installed). A row can be read but still pending, or resolved
//!   before anyone read it. The centre must not offer Allow / Deny on a
//!   resolved `permission` row, and resolved rows never count as unread.
//! * Every change is published on a process-wide broadcast channel
//!   ([`subscribe`]). On the desktop, `crate::notifications::
//!   spawn_event_forwarder` relays it to the webview as the
//!   `notifications://changed` Tauri event. On the daemon the event bus
//!   (`server::events`) relays it under the same name to `/ws/events`, once
//!   a browser is listening; until then the channel has no receiver.
//!   Producers therefore only need
//!   a `SqlitePool` — `pkg::permissions_check::record_violation` has no
//!   `AppHandle` and does not need one.
//!
//! # Mute
//!
//! Per-kind mute lives in `~/.ikenga/settings.json` at
//! `workspace.notifications.mutedKinds` (see [`mute`]), not in this table and
//! not in `shell-store.ts`. Muted kinds are still **recorded** and filtered at
//! read time: list / unread count hide them, and the forwarded event carries
//! `muted: true` so the toast bridge stays quiet. `permission` and `violation`
//! cannot be muted (D-07: "Permission and violation cannot be muted; every
//! other kind can"). `system` (environment problems such as WSL having no
//! network, honest-failure-states D-19) is mutable on its own.
//!
//! # Kinds without a producer
//!
//! `invite` is a real kind (schema, parse, mute, tests) but has **no producer
//! yet**: it assumes D-05's people surface, which does not exist in the shell.
//! Nothing fakes one.

/// The held hooks-gate `permission` row (WP-40; ungated for the daemon's
/// terminals).
pub mod hook_ask;
pub mod mute;
pub mod ops;
/// Permission routing core (G-ACCESS §5.3–§5.7; WP-74a stub, WP-75 fills).
pub mod routing;
/// The Chi `run_finished` / `run_failed` builder (WP-40; ungated by WP-P10).
pub mod run;
/// Claude's own prompt in a terminal: its row, and when it is over.
pub mod terminal_prompt;
/// The `fix.wsl_network` builder and report (WP-2; ungated by WP-7, D-21).
pub mod wsl;

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::Row;
use tokio::sync::broadcast;

/// Tauri event the forwarder emits on every change.
pub const EVENT_NAME: &str = "notifications://changed";

/// Rows older than this that are already read are pruned on insert.
///
/// Consequence for `Coalesce::Once` keys (updates): once the read row for
/// "Ikenga 0.9.1 is available" is pruned, a later check that still sees
/// 0.9.1 as available announces it again. That is accepted — a month-old,
/// still-uninstalled update is worth one more mention — so no tombstone of
/// announced keys is kept. Installed versions do not re-announce: the
/// updater stops reporting them, and [`resolve_installed_updates`] resolves
/// their rows.
const READ_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Hard cap on table size, pruned on insert (oldest first). Unread,
/// unresolved `permission` rows are exempt (see [`prune`]).
const MAX_ROWS: i64 = 1000;
/// Default and maximum page size for [`list`].
pub const DEFAULT_LIMIT: i64 = 100;
pub const MAX_LIMIT: i64 = 500;

// ─── Kinds ──────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationKind {
    /// A Chi asked to read, write or run something.
    Permission,
    /// A Chi run ended cleanly.
    RunFinished,
    /// A Chi run ended non-zero / with an error.
    RunFailed,
    /// A shell or package release is available.
    Update,
    /// A package was refused something.
    Violation,
    /// Someone was given access, or an invite is about to expire. No producer
    /// yet (D-05 people surface does not exist).
    Invite,
    /// The machine Ikenga runs on has a problem that blocks work and is not
    /// Ikenga's or a pkg's doing — e.g. WSL has no network (honest-failure-
    /// states D-19). Mutable on its own.
    System,
}

impl NotificationKind {
    pub const ALL: [NotificationKind; 7] = [
        NotificationKind::Permission,
        NotificationKind::RunFinished,
        NotificationKind::RunFailed,
        NotificationKind::Update,
        NotificationKind::Violation,
        NotificationKind::Invite,
        NotificationKind::System,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            NotificationKind::Permission => "permission",
            NotificationKind::RunFinished => "run_finished",
            NotificationKind::RunFailed => "run_failed",
            NotificationKind::Update => "update",
            NotificationKind::Violation => "violation",
            NotificationKind::Invite => "invite",
            NotificationKind::System => "system",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        Self::ALL
            .into_iter()
            .find(|k| k.as_str() == raw)
            .ok_or_else(|| format!("unknown notification kind: {raw}"))
    }

    /// D-07: permission and violation cannot be muted; every other kind can.
    pub fn is_mutable(self) -> bool {
        !matches!(self, NotificationKind::Permission | NotificationKind::Violation)
    }
}

// ─── Rows ───────────────────────────────────────────────────────────────────

/// How a repeat of the same `dedupe_key` is folded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Coalesce {
    /// Always insert a new row (the key, if any, is informational).
    Never,
    /// Drop the repeat if ANY row with the key exists, read or not. For
    /// one-shot facts: "0.9.1 is available", "permission request X".
    Once,
    /// Fold into the newest UNREAD, UNRESOLVED row with the key (count + 1,
    /// copy and action replaced, `updated_at` bumped); insert a fresh row
    /// when every earlier one has been read or resolved. For repeating
    /// facts: violations, runs, terminal permission prompts.
    WhileUnread,
    /// One row per *episode*: while a row with the key is unresolved — read
    /// or not — a repeat with the same copy and action is dropped
    /// (`Suppressed`, no event, so no second toast), and a repeat that
    /// changed them updates the row in place (count + 1, read state kept)
    /// and publishes `updated` — never `created` / `coalesced` — so lists
    /// refresh but no second toast pops (D-20).
    /// Once the row is resolved the next repeat inserts a fresh row. For
    /// ongoing conditions that end on their own: WSL network health (D-8).
    WhileUnresolved,
}

/// What a producer hands to [`record`].
#[derive(Clone, Debug, PartialEq)]
pub struct NewNotification {
    pub kind: NotificationKind,
    pub title: String,
    pub body: Option<String>,
    pub action: Option<Value>,
    pub source: String,
    pub dedupe_key: Option<String>,
    pub coalesce: Coalesce,
}

/// A stored row, as the FE / bridge see it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: i64,
    pub kind: NotificationKind,
    pub title: String,
    pub body: Option<String>,
    pub action: Option<Value>,
    pub source: String,
    pub dedupe_key: Option<String>,
    pub count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub read_at: Option<i64>,
    /// Unix ms the thing this row asks about was over (permission decided,
    /// timed out or answered in its terminal; update installed). `None` =
    /// still open. Independent of `read_at`. Serialized as `resolvedAt`.
    #[serde(default)]
    pub resolved_at: Option<i64>,
    /// The project this row belongs to (`projects.id`), when its producer
    /// knew one. Serialized as `projectId`.
    #[serde(default)]
    pub project_id: Option<String>,
}

/// The columns a producer may set beside [`NewNotification`] (migration
/// 0070): which project the row belongs to and, for a `permission` ask, who
/// raised it and how sensitive it is. Written in the same transaction as the
/// row, so the published event and the first list already carry them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RowAttribution {
    pub requested_by: Option<String>,
    pub project_id: Option<String>,
    pub sensitive: i64,
}

/// Result of [`record`].
#[derive(Clone, Debug, PartialEq)]
pub enum RecordOutcome {
    Inserted(Notification),
    Coalesced(Notification),
    /// `Coalesce::WhileUnresolved`: the open episode's row was updated in
    /// place with changed copy. Published as `updated` (no toast, D-20).
    Updated(Notification),
    /// `Coalesce::Once` and a row with the key already exists.
    Suppressed,
}

impl RecordOutcome {
    pub fn notification(&self) -> Option<&Notification> {
        match self {
            RecordOutcome::Inserted(n)
            | RecordOutcome::Coalesced(n)
            | RecordOutcome::Updated(n) => Some(n),
            RecordOutcome::Suppressed => None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadCount {
    pub total: i64,
    /// Unread per kind, muted kinds excluded. Keys are `NotificationKind::as_str`.
    /// Resolved rows never count.
    pub by_kind: BTreeMap<String, i64>,
    /// `permission` rows still awaiting an answer (unresolved), read or not.
    /// What the daily address (WP-39) should show as "pending permissions":
    /// a held ask the user glanced at (read) is still pending.
    #[serde(default)]
    pub pending_permissions: i64,
    /// Rows waiting on a person, muted kinds excluded: exactly the rows
    /// [`list`] returns for [`ListQuery::needs_you`] ([`NEEDS_YOU`]). The one
    /// number every surface shows. Serialized as `needsYou`.
    #[serde(default)]
    pub needs_you: i64,
}

/// Filter for [`list`].
#[derive(Clone, Debug, Default)]
pub struct ListQuery {
    pub unread_only: bool,
    /// Only rows waiting on a person ([`NEEDS_YOU`]).
    pub needs_you: bool,
    /// Only these kinds (None = all).
    pub kinds: Option<Vec<NotificationKind>>,
    /// Never these kinds — the muted set.
    pub exclude: Vec<NotificationKind>,
    /// Page size, clamped to `1..=MAX_LIMIT`.
    pub limit: Option<i64>,
    /// Cursor: only rows with `updated_at` strictly below this.
    pub before: Option<i64>,
}

// ─── Events ─────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeReason {
    Created,
    Coalesced,
    /// A row's copy changed in place without a new occurrence worth
    /// announcing (`Coalesce::WhileUnresolved`, D-20). Lists refresh; the
    /// toast bridge stays quiet.
    Updated,
    Read,
    ReadAll,
    MuteChanged,
}

/// Payload of `notifications://changed`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationEvent {
    pub reason: ChangeReason,
    /// The row, for `created` / `coalesced` / `updated`.
    pub notification: Option<Notification>,
    /// True when the row's kind is muted. Set by the forwarder (which can see
    /// settings); always false on the in-process channel.
    pub muted: bool,
}

static EVENTS: OnceLock<broadcast::Sender<NotificationEvent>> = OnceLock::new();

fn events() -> &'static broadcast::Sender<NotificationEvent> {
    EVENTS.get_or_init(|| broadcast::channel(256).0)
}

/// Subscribe to every change. Lagging receivers skip ahead; the event is an
/// invalidation hint, the table is the truth.
pub fn subscribe() -> broadcast::Receiver<NotificationEvent> {
    events().subscribe()
}

pub(crate) fn publish(reason: ChangeReason, notification: Option<Notification>) {
    // No receivers (tests, early boot) is not an error.
    let _ = events().send(NotificationEvent {
        reason,
        notification,
        muted: false,
    });
}

// ─── Store ──────────────────────────────────────────────────────────────────

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

const SELECT_COLUMNS: &str = "id, kind, title, body, action, source, dedupe_key, count, \
                              created_at, updated_at, read_at, resolved_at, project_id";

/// SQL predicate for the rows that need a person. The **one** definition:
/// [`unread_count`] counts with it and [`list`] filters with it, so a badge
/// and the list behind it cannot disagree.
///
/// - A permission ask or a system problem needs you until it is over
///   (`resolved_at`), whether or not you have looked at it.
/// - A failed run, a blocked package action or an invite needs you until you
///   dismiss it (`read_at`).
/// - A finished run or an update is news, never a need.
///
/// One terminal shows one prompt at a time, but a repeat after the first was
/// read is stored as a second open row with the same key
/// (`Coalesce::WhileUnread`): only the newest open row of a key counts.
const NEEDS_YOU: &str = "resolved_at IS NULL \
    AND (kind IN ('permission', 'system') \
         OR (kind IN ('run_failed', 'violation', 'invite') AND read_at IS NULL)) \
    AND NOT EXISTS (SELECT 1 FROM shell_notifications AS newer \
         WHERE newer.dedupe_key = shell_notifications.dedupe_key \
           AND newer.resolved_at IS NULL AND newer.id > shell_notifications.id)";

fn row_to_notification(row: &sqlx::sqlite::SqliteRow) -> Result<Notification, String> {
    let kind_raw: String = row.try_get("kind").map_err(|e| format!("kind: {e}"))?;
    let action_raw: Option<String> = row.try_get("action").map_err(|e| format!("action: {e}"))?;
    Ok(Notification {
        id: row.try_get("id").map_err(|e| format!("id: {e}"))?,
        kind: NotificationKind::parse(&kind_raw)?,
        title: row.try_get("title").map_err(|e| format!("title: {e}"))?,
        body: row.try_get("body").map_err(|e| format!("body: {e}"))?,
        // A malformed action is dropped, not fatal: the row still shows.
        action: action_raw.and_then(|s| serde_json::from_str(&s).ok()),
        source: row.try_get("source").map_err(|e| format!("source: {e}"))?,
        dedupe_key: row
            .try_get("dedupe_key")
            .map_err(|e| format!("dedupe_key: {e}"))?,
        count: row.try_get("count").map_err(|e| format!("count: {e}"))?,
        created_at: row
            .try_get("created_at")
            .map_err(|e| format!("created_at: {e}"))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|e| format!("updated_at: {e}"))?,
        read_at: row.try_get("read_at").map_err(|e| format!("read_at: {e}"))?,
        resolved_at: row
            .try_get("resolved_at")
            .map_err(|e| format!("resolved_at: {e}"))?,
        project_id: row
            .try_get("project_id")
            .map_err(|e| format!("project_id: {e}"))?,
    })
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// Record one notification. The single writer of new rows.
///
/// Runs in one transaction on the (single-connection) writer pool, so the
/// dedupe lookup and the insert/update cannot interleave with another
/// producer in this process. Publishes `created` / `coalesced` on success.
pub async fn record(
    pool: &sqlx::SqlitePool,
    new: NewNotification,
) -> Result<RecordOutcome, String> {
    record_attributed(pool, new, None).await
}

/// [`record`] with the row's [`RowAttribution`]. A fold into an existing row
/// takes the newest occurrence's attribution, like its title and action.
pub async fn record_attributed(
    pool: &sqlx::SqlitePool,
    new: NewNotification,
    attribution: Option<&RowAttribution>,
) -> Result<RecordOutcome, String> {
    let now = now_ms();
    let action_json = new.action.as_ref().map(Value::to_string);
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| format!("notifications begin: {e}"))?;

    let outcome_id: Option<(i64, Folded)> = match (&new.dedupe_key, new.coalesce) {
        (Some(key), Coalesce::Once) => {
            let exists: Option<i64> =
                sqlx::query_scalar("SELECT id FROM shell_notifications WHERE dedupe_key = ? LIMIT 1")
                    .bind(key)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| format!("notifications dedupe lookup: {e}"))?;
            if exists.is_some() {
                tx.rollback().await.ok();
                return Ok(RecordOutcome::Suppressed);
            }
            None
        }
        (Some(key), Coalesce::WhileUnread) => {
            let unread: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM shell_notifications
                 WHERE dedupe_key = ? AND read_at IS NULL AND resolved_at IS NULL
                 ORDER BY id DESC LIMIT 1",
            )
            .bind(key)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| format!("notifications coalesce lookup: {e}"))?;
            match unread {
                Some(id) => {
                    sqlx::query(
                        "UPDATE shell_notifications
                         SET title = ?, body = ?, action = ?, source = ?,
                             count = count + 1, updated_at = ?
                         WHERE id = ?",
                    )
                    .bind(&new.title)
                    .bind(&new.body)
                    .bind(&action_json)
                    .bind(&new.source)
                    .bind(now)
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| format!("notifications coalesce: {e}"))?;
                    Some((id, Folded::Coalesced))
                }
                None => None,
            }
        }
        (Some(key), Coalesce::WhileUnresolved) => {
            let open = sqlx::query(
                "SELECT id, title, body, action FROM shell_notifications
                 WHERE dedupe_key = ? AND resolved_at IS NULL
                 ORDER BY id DESC LIMIT 1",
            )
            .bind(key)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| format!("notifications episode lookup: {e}"))?;
            match open {
                Some(row) => {
                    let id: i64 = row.get("id");
                    let stored_action: Option<Value> = row
                        .get::<Option<String>, _>("action")
                        .and_then(|a| serde_json::from_str(&a).ok());
                    let same = row.get::<String, _>("title") == new.title
                        && row.get::<Option<String>, _>("body") == new.body
                        && stored_action == new.action;
                    if same {
                        tx.rollback().await.ok();
                        return Ok(RecordOutcome::Suppressed);
                    }
                    sqlx::query(
                        "UPDATE shell_notifications
                         SET title = ?, body = ?, action = ?, source = ?,
                             count = count + 1, updated_at = ?
                         WHERE id = ?",
                    )
                    .bind(&new.title)
                    .bind(&new.body)
                    .bind(&action_json)
                    .bind(&new.source)
                    .bind(now)
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| format!("notifications episode update: {e}"))?;
                    Some((id, Folded::Updated))
                }
                None => None,
            }
        }
        _ => None,
    };

    let (id, folded) = match outcome_id {
        Some(found) => found,
        None => {
            let res = sqlx::query(
                "INSERT INTO shell_notifications
                   (kind, title, body, action, source, dedupe_key, count, created_at, updated_at, read_at)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)",
            )
            .bind(new.kind.as_str())
            .bind(&new.title)
            .bind(&new.body)
            .bind(&action_json)
            .bind(&new.source)
            .bind(&new.dedupe_key)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("notifications insert: {e}"))?;
            (res.last_insert_rowid(), Folded::Inserted)
        }
    };

    if let Some(a) = attribution {
        sqlx::query(
            "UPDATE shell_notifications SET requested_by = ?, project_id = ?, sensitive = ? \
             WHERE id = ?",
        )
        .bind(&a.requested_by)
        .bind(&a.project_id)
        .bind(a.sensitive)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("notifications attribution: {e}"))?;
    }

    prune(&mut tx, now).await?;

    let row = sqlx::query(&format!(
        "SELECT {SELECT_COLUMNS} FROM shell_notifications WHERE id = ?"
    ))
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| format!("notifications read back: {e}"))?;
    let stored = row_to_notification(&row)?;

    tx.commit()
        .await
        .map_err(|e| format!("notifications commit: {e}"))?;

    match folded {
        Folded::Inserted => {
            publish(ChangeReason::Created, Some(stored.clone()));
            Ok(RecordOutcome::Inserted(stored))
        }
        Folded::Coalesced => {
            publish(ChangeReason::Coalesced, Some(stored.clone()));
            Ok(RecordOutcome::Coalesced(stored))
        }
        Folded::Updated => {
            publish(ChangeReason::Updated, Some(stored.clone()));
            Ok(RecordOutcome::Updated(stored))
        }
    }
}

/// How [`record`] landed a row (before it is read back and published).
#[derive(Clone, Copy)]
enum Folded {
    Inserted,
    /// A new occurrence folded into an unread row: announced again.
    Coalesced,
    /// Copy changed within an open episode: refreshed, not announced.
    Updated,
}

/// Best-effort wrapper for emit sites: a failed notification write must never
/// break the thing that produced it (a permission ask, a run, a denial).
pub async fn record_best_effort(pool: &sqlx::SqlitePool, new: NewNotification) {
    let kind = new.kind;
    if let Err(e) = record(pool, new).await {
        log::warn!(
            target: "ikenga::notifications",
            "could not record {} notification: {e}",
            kind.as_str()
        );
    }
}

/// Same as [`record_best_effort`] for call sites that hold a `PaDb`.
pub async fn record_with_db(db: &crate::db::PaDb, new: NewNotification) {
    match db.ensure_pool().await {
        Ok(pool) => record_best_effort(&pool, new).await,
        Err(e) => log::warn!(target: "ikenga::notifications", "no db pool: {e}"),
    }
}

/// [`record_with_db`] for a row that came out of `path` (a run's working
/// directory): the row carries the project that holds it, when one does.
pub async fn record_for_path_with_db(
    db: &crate::db::PaDb,
    new: NewNotification,
    path: Option<&str>,
) {
    let pool = match db.ensure_pool().await {
        Ok(pool) => pool,
        Err(e) => {
            log::warn!(target: "ikenga::notifications", "no db pool: {e}");
            return;
        }
    };
    let project_id = match path {
        Some(path) => routing::project_for_path(&pool, path).await.map(|(id, _)| id),
        None => None,
    };
    let kind = new.kind;
    let attribution = RowAttribution {
        project_id,
        ..Default::default()
    };
    if let Err(e) = record_attributed(&pool, new, Some(&attribution)).await {
        log::warn!(
            target: "ikenga::notifications",
            "could not record {} notification: {e}",
            kind.as_str()
        );
    }
}

/// SQL predicate for rows the cap never evicts: a still-open permission ask.
const PROTECTED_FROM_CAP: &str =
    "kind = 'permission' AND read_at IS NULL AND resolved_at IS NULL";

/// Retention: read rows older than 30 days go, then the table is capped at
/// `MAX_ROWS` newest. Unread rows are only ever dropped by the cap, and the
/// cap never drops an unread, unresolved `permission` row — a flood of
/// violations must not evict a held ask. Protected rows still count toward
/// `MAX_ROWS`, so the table stays bounded; they are bounded themselves
/// (gate / ACP asks resolve within their timeout, terminal asks fold to one
/// unread row per terminal).
async fn prune(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    now: i64,
) -> Result<(), String> {
    sqlx::query("DELETE FROM shell_notifications WHERE read_at IS NOT NULL AND updated_at < ?")
        .bind(now - READ_RETENTION_MS)
        .execute(&mut **tx)
        .await
        .map_err(|e| format!("notifications prune (age): {e}"))?;
    let protected: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM shell_notifications WHERE {PROTECTED_FROM_CAP}"
    ))
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| format!("notifications prune (count): {e}"))?;
    sqlx::query(&format!(
        "DELETE FROM shell_notifications WHERE id IN (
           SELECT id FROM shell_notifications
           WHERE NOT ({PROTECTED_FROM_CAP})
           ORDER BY updated_at DESC, id DESC
           LIMIT -1 OFFSET ?
         )"
    ))
    .bind((MAX_ROWS - protected).max(0))
    .execute(&mut **tx)
    .await
    .map_err(|e| format!("notifications prune (cap): {e}"))?;
    Ok(())
}

/// Newest first (by latest occurrence).
pub async fn list(pool: &sqlx::SqlitePool, q: &ListQuery) -> Result<Vec<Notification>, String> {
    let mut sql = format!("SELECT {SELECT_COLUMNS} FROM shell_notifications WHERE 1 = 1");
    let mut binds: Vec<String> = Vec::new();
    if q.unread_only {
        sql.push_str(" AND read_at IS NULL");
    }
    if q.needs_you {
        sql.push_str(&format!(" AND {NEEDS_YOU}"));
    }
    if let Some(kinds) = &q.kinds {
        if kinds.is_empty() {
            return Ok(Vec::new());
        }
        sql.push_str(&format!(" AND kind IN ({})", placeholders(kinds.len())));
        binds.extend(kinds.iter().map(|k| k.as_str().to_string()));
    }
    if !q.exclude.is_empty() {
        sql.push_str(&format!(" AND kind NOT IN ({})", placeholders(q.exclude.len())));
        binds.extend(q.exclude.iter().map(|k| k.as_str().to_string()));
    }
    if q.before.is_some() {
        sql.push_str(" AND updated_at < ?");
    }
    sql.push_str(" ORDER BY updated_at DESC, id DESC LIMIT ?");

    let mut query = sqlx::query(&sql);
    for b in &binds {
        query = query.bind(b);
    }
    if let Some(before) = q.before {
        query = query.bind(before);
    }
    query = query.bind(q.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT));

    let rows = query
        .fetch_all(pool)
        .await
        .map_err(|e| format!("notifications list: {e}"))?;
    // Same stance as `unread_count`: a row this build cannot read (an unknown
    // kind written by a newer build before a downgrade) is skipped, not fatal
    // to the whole list.
    let mut out = Vec::with_capacity(rows.len());
    let mut skipped = 0usize;
    for row in &rows {
        match row_to_notification(row) {
            Ok(n) => out.push(n),
            Err(e) => {
                if skipped == 0 {
                    log::warn!(
                        target: "ikenga::notifications",
                        "skipping unreadable notification row: {e}"
                    );
                }
                skipped += 1;
            }
        }
    }
    if skipped > 1 {
        log::warn!(target: "ikenga::notifications", "skipped {skipped} unreadable rows");
    }
    Ok(out)
}

/// Unread count, muted kinds excluded.
pub async fn unread_count(
    pool: &sqlx::SqlitePool,
    exclude: &[NotificationKind],
) -> Result<UnreadCount, String> {
    let rows = sqlx::query(
        "SELECT kind, COUNT(*) AS n FROM shell_notifications
         WHERE read_at IS NULL AND resolved_at IS NULL
         GROUP BY kind",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("notifications unread count: {e}"))?;
    let mut out = UnreadCount::default();
    for row in rows {
        let raw: String = row.try_get("kind").map_err(|e| format!("kind: {e}"))?;
        let n: i64 = row.try_get("n").map_err(|e| format!("n: {e}"))?;
        // Unknown kinds (a newer build's rows after a downgrade) are skipped.
        let Ok(kind) = NotificationKind::parse(&raw) else {
            continue;
        };
        if exclude.contains(&kind) {
            continue;
        }
        out.total += n;
        out.by_kind.insert(kind.as_str().to_string(), n);
    }
    // Permission cannot be muted, so `exclude` never applies here.
    out.pending_permissions = sqlx::query_scalar(
        "SELECT COUNT(*) FROM shell_notifications WHERE kind = 'permission' AND resolved_at IS NULL",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| format!("notifications pending permissions: {e}"))?;
    let waiting = sqlx::query(&format!(
        "SELECT kind, COUNT(*) AS n FROM shell_notifications WHERE {NEEDS_YOU} GROUP BY kind"
    ))
    .fetch_all(pool)
    .await
    .map_err(|e| format!("notifications needs-you count: {e}"))?;
    for row in waiting {
        let raw: String = row.try_get("kind").map_err(|e| format!("kind: {e}"))?;
        let n: i64 = row.try_get("n").map_err(|e| format!("n: {e}"))?;
        if NotificationKind::parse(&raw).is_ok_and(|kind| !exclude.contains(&kind)) {
            out.needs_you += n;
        }
    }
    Ok(out)
}

/// Mark the given rows read. Returns rows changed (already-read rows keep
/// their original `read_at`).
pub async fn mark_read(pool: &sqlx::SqlitePool, ids: &[i64]) -> Result<u64, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    let sql = format!(
        "UPDATE shell_notifications SET read_at = ? WHERE read_at IS NULL AND id IN ({})",
        placeholders(ids.len())
    );
    let mut query = sqlx::query(&sql).bind(now_ms());
    for id in ids {
        query = query.bind(id);
    }
    let changed = query
        .execute(pool)
        .await
        .map_err(|e| format!("notifications mark read: {e}"))?
        .rows_affected();
    if changed > 0 {
        publish(ChangeReason::Read, None);
    }
    Ok(changed)
}

/// Mark every unread row read, optionally only one kind.
pub async fn mark_all_read(
    pool: &sqlx::SqlitePool,
    kind: Option<NotificationKind>,
) -> Result<u64, String> {
    let now = now_ms();
    let res = match kind {
        Some(k) => {
            sqlx::query("UPDATE shell_notifications SET read_at = ? WHERE read_at IS NULL AND kind = ?")
                .bind(now)
                .bind(k.as_str())
                .execute(pool)
                .await
        }
        None => {
            sqlx::query("UPDATE shell_notifications SET read_at = ? WHERE read_at IS NULL")
                .bind(now)
                .execute(pool)
                .await
        }
    }
    .map_err(|e| format!("notifications mark all read: {e}"))?;
    let changed = res.rows_affected();
    if changed > 0 {
        publish(ChangeReason::ReadAll, None);
    }
    Ok(changed)
}

/// Mark the rows carrying `dedupe_key` read. Read state only — to say the
/// thing a row asks about is over, use [`resolve_by_key`].
pub async fn mark_read_by_key(pool: &sqlx::SqlitePool, dedupe_key: &str) -> Result<u64, String> {
    let changed = sqlx::query(
        "UPDATE shell_notifications SET read_at = ? WHERE read_at IS NULL AND dedupe_key = ?",
    )
    .bind(now_ms())
    .bind(dedupe_key)
    .execute(pool)
    .await
    .map_err(|e| format!("notifications mark read by key: {e}"))?
    .rows_affected();
    if changed > 0 {
        publish(ChangeReason::Read, None);
    }
    Ok(changed)
}

/// Resolve the open rows carrying `dedupe_key`: the thing they ask about is
/// over (a permission decided in its dialog or the centre, a gate timing out,
/// a terminal prompt answered). Sets `resolved_at` and — as before this state
/// existed — `read_at` if still unread, so a dead ask never lingers on the
/// badge. Already-resolved rows keep their original timestamps. The centre
/// reads `resolvedAt` to hide a dead Allow / Deny. Publishes `read`.
pub async fn resolve_by_key(pool: &sqlx::SqlitePool, dedupe_key: &str) -> Result<u64, String> {
    let now = now_ms();
    let changed = sqlx::query(
        "UPDATE shell_notifications
         SET resolved_at = ?, read_at = COALESCE(read_at, ?)
         WHERE resolved_at IS NULL AND dedupe_key = ?",
    )
    .bind(now)
    .bind(now)
    .bind(dedupe_key)
    .execute(pool)
    .await
    .map_err(|e| format!("notifications resolve by key: {e}"))?
    .rows_affected();
    if changed > 0 {
        publish(ChangeReason::Read, None);
    }
    Ok(changed)
}

/// Dotted numeric version compare (`v`-prefix and `-pre` / `+build` suffixes
/// ignored, missing parts are 0). `None` when a part is not numeric.
fn version_le(a: &str, b: &str) -> Option<bool> {
    fn parts(v: &str) -> Option<Vec<u64>> {
        let core = v
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(['-', '+'])
            .next()
            .unwrap_or("");
        if core.is_empty() {
            return None;
        }
        core.split('.').map(|p| p.parse::<u64>().ok()).collect()
    }
    let (mut a, mut b) = (parts(a)?, parts(b)?);
    let len = a.len().max(b.len());
    a.resize(len, 0);
    b.resize(len, 0);
    Some(a <= b)
}

/// Resolve `update` rows whose announced version is already installed: the
/// shell row `update:shell:<v>` once the running shell is `>= v`, a pkg row
/// `update:pkg:<id>@<v>` once pkg `<id>` is installed at `>= v`. Rows whose
/// version does not parse are left alone. Returns rows resolved.
///
/// Run on boot and on every update check (`notifications_record_update`),
/// so it needs nothing from the updater UI: an app update relaunches into
/// the boot sweep; a pkg update is caught by the next check.
pub async fn resolve_installed_updates(
    pool: &sqlx::SqlitePool,
    shell_version: Option<&str>,
    installed_pkgs: &[(String, String)],
) -> Result<u64, String> {
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT dedupe_key FROM shell_notifications
         WHERE kind = 'update' AND resolved_at IS NULL AND dedupe_key IS NOT NULL",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("notifications update sweep: {e}"))?;
    let mut resolved = 0;
    for key in keys {
        let installed_now = if let Some(v) = key.strip_prefix("update:shell:") {
            shell_version.and_then(|cur| version_le(v, cur))
        } else if let Some(rest) = key.strip_prefix("update:pkg:") {
            rest.rsplit_once('@').and_then(|(id, v)| {
                installed_pkgs
                    .iter()
                    .find(|(pid, _)| pid == id)
                    .and_then(|(_, cur)| version_le(v, cur))
            })
        } else {
            None
        };
        if installed_now == Some(true) {
            resolved += resolve_by_key(pool, &key).await?;
        }
    }
    Ok(resolved)
}

/// The open (unresolved) rows whose dedupe key starts with `prefix`, as
/// `(dedupe_key, action)`. For producers whose resolution spans a family of
/// keys (`wsl:network:*`, where one VM-wide recovery ends every distro's row).
pub async fn open_rows_with_key_prefix(
    pool: &sqlx::SqlitePool,
    prefix: &str,
) -> Result<Vec<(String, Option<Value>)>, String> {
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT dedupe_key, action FROM shell_notifications
         WHERE resolved_at IS NULL AND dedupe_key IS NOT NULL
           AND substr(dedupe_key, 1, ?) = ?",
    )
    .bind(prefix.chars().count() as i64)
    .bind(prefix)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("notifications open rows by prefix: {e}"))?;
    Ok(rows
        .into_iter()
        .map(|(key, action)| (key, action.and_then(|a| serde_json::from_str(&a).ok())))
        .collect())
}

/// Remove the rows whose dedupe key starts with `prefix`: what they were
/// about has been deleted. Publishes `read`, so lists and badges refresh.
pub async fn delete_with_key_prefix(pool: &sqlx::SqlitePool, prefix: &str) -> Result<u64, String> {
    let gone = sqlx::query("DELETE FROM shell_notifications WHERE substr(dedupe_key, 1, ?) = ?")
        .bind(prefix.chars().count() as i64)
        .bind(prefix)
        .execute(pool)
        .await
        .map_err(|e| format!("notifications delete by prefix: {e}"))?
        .rows_affected();
    if gone > 0 {
        publish(ChangeReason::Read, None);
    }
    Ok(gone)
}

/// Best-effort [`resolve_by_key`] for emit sites holding a `PaDb`.
pub async fn resolve_key_with_db(db: &crate::db::PaDb, dedupe_key: &str) {
    let result = match db.ensure_pool().await {
        Ok(pool) => resolve_by_key(&pool, dedupe_key).await,
        Err(e) => Err(e),
    };
    if let Err(e) = result {
        log::warn!(target: "ikenga::notifications", "could not resolve {dedupe_key}: {e}");
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::PaDb;
    use serde_json::json;

    async fn fresh_pool() -> (sqlx::SqlitePool, tempfile::TempDir) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = PaDb::new(tmp.path().join("ikenga.db"));
        let pool = db.ensure_pool().await.expect("pool");
        (pool, tmp)
    }

    fn note(kind: NotificationKind, key: Option<&str>, coalesce: Coalesce) -> NewNotification {
        NewNotification {
            kind,
            title: format!("{} title", kind.as_str()),
            body: Some("body".into()),
            action: Some(json!({ "kind": "open.test" })),
            source: "test".into(),
            dedupe_key: key.map(str::to_string),
            coalesce,
        }
    }

    #[test]
    fn every_kind_round_trips_through_its_wire_name() {
        for kind in NotificationKind::ALL {
            assert_eq!(NotificationKind::parse(kind.as_str()).unwrap(), kind);
            let wire = serde_json::to_value(kind).unwrap();
            assert_eq!(wire, json!(kind.as_str()));
        }
        assert!(NotificationKind::parse("toast").is_err());
    }

    #[test]
    fn permission_and_violation_are_the_only_unmutable_kinds() {
        assert!(NotificationKind::System.is_mutable());
        let unmutable: Vec<_> = NotificationKind::ALL
            .into_iter()
            .filter(|k| !k.is_mutable())
            .collect();
        assert_eq!(
            unmutable,
            vec![NotificationKind::Permission, NotificationKind::Violation]
        );
    }

    #[tokio::test]
    async fn migration_0066_creates_the_notifications_table() {
        let (pool, _tmp) = fresh_pool().await;
        let cols: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_table_info('shell_notifications')")
                .fetch_all(&pool)
                .await
                .unwrap();
        for c in [
            "id", "kind", "title", "body", "action", "source", "dedupe_key", "count",
            "created_at", "updated_at", "read_at", "resolved_at",
        ] {
            assert!(cols.iter().any(|x| x == c), "missing column {c}: {cols:?}");
        }
        let mute_cols: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_table_info('notification_mutes')")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(mute_cols, vec!["kind".to_string(), "muted_at".to_string()]);
    }

    #[tokio::test]
    async fn record_inserts_and_list_returns_newest_first() {
        let (pool, _tmp) = fresh_pool().await;
        let a = record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        let b = record(&pool, note(NotificationKind::RunFailed, None, Coalesce::Never))
            .await
            .unwrap();
        assert!(matches!(a, RecordOutcome::Inserted(_)));
        let rows = list(&pool, &ListQuery::default()).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, b.notification().unwrap().id);
        assert_eq!(rows[0].action, Some(json!({ "kind": "open.test" })));
        assert_eq!(rows[0].count, 1);
        assert!(rows[0].read_at.is_none());
    }

    #[tokio::test]
    async fn unread_count_counts_per_kind_and_drops_read_rows() {
        let (pool, _tmp) = fresh_pool().await;
        let first = record(&pool, note(NotificationKind::Permission, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Permission, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();

        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.total, 3);
        assert_eq!(c.by_kind.get("permission"), Some(&2));
        assert_eq!(c.by_kind.get("update"), Some(&1));

        let changed = mark_read(&pool, &[first.notification().unwrap().id])
            .await
            .unwrap();
        assert_eq!(changed, 1);
        // Re-marking is a no-op.
        assert_eq!(
            mark_read(&pool, &[first.notification().unwrap().id]).await.unwrap(),
            0
        );
        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.total, 2);

        assert_eq!(mark_all_read(&pool, None).await.unwrap(), 2);
        assert_eq!(unread_count(&pool, &[]).await.unwrap().total, 0);
    }

    #[tokio::test]
    async fn mute_is_respected_by_list_and_unread_count() {
        let (pool, _tmp) = fresh_pool().await;
        record(&pool, note(NotificationKind::RunFinished, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Permission, None, Coalesce::Never))
            .await
            .unwrap();

        let muted = vec![NotificationKind::RunFinished, NotificationKind::Update];
        let c = unread_count(&pool, &muted).await.unwrap();
        assert_eq!(c.total, 1);
        assert_eq!(c.by_kind.keys().collect::<Vec<_>>(), vec!["permission"]);

        let rows = list(
            &pool,
            &ListQuery {
                exclude: muted.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, NotificationKind::Permission);

        // Muted rows are still recorded — un-muting shows them again.
        assert_eq!(list(&pool, &ListQuery::default()).await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn list_filters_unread_kind_and_cursor() {
        let (pool, _tmp) = fresh_pool().await;
        let r1 = record(&pool, note(NotificationKind::Violation, None, Coalesce::Never))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        record(&pool, note(NotificationKind::Violation, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        mark_read(&pool, &[r1.notification().unwrap().id]).await.unwrap();

        let unread_violations = list(
            &pool,
            &ListQuery {
                unread_only: true,
                kinds: Some(vec![NotificationKind::Violation]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(unread_violations.len(), 1);

        let older = list(
            &pool,
            &ListQuery {
                before: Some(r1.notification().unwrap().updated_at + 1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(older.iter().all(|n| n.updated_at <= r1.notification().unwrap().updated_at));
        assert!(older.iter().any(|n| n.id == r1.notification().unwrap().id));

        let none = list(
            &pool,
            &ListQuery {
                kinds: Some(vec![]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(none.is_empty());
    }

    #[tokio::test]
    async fn coalesce_once_drops_a_repeat_even_after_it_is_read() {
        let (pool, _tmp) = fresh_pool().await;
        let key = Some("update:shell:0.9.1");
        let first = record(&pool, note(NotificationKind::Update, key, Coalesce::Once))
            .await
            .unwrap();
        assert!(matches!(first, RecordOutcome::Inserted(_)));
        assert_eq!(
            record(&pool, note(NotificationKind::Update, key, Coalesce::Once))
                .await
                .unwrap(),
            RecordOutcome::Suppressed
        );
        mark_all_read(&pool, None).await.unwrap();
        assert_eq!(
            record(&pool, note(NotificationKind::Update, key, Coalesce::Once))
                .await
                .unwrap(),
            RecordOutcome::Suppressed
        );
        assert_eq!(list(&pool, &ListQuery::default()).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn coalesce_while_unread_folds_then_starts_a_new_row_once_read() {
        let (pool, _tmp) = fresh_pool().await;
        let key = Some("violation:p:shell.execute:ffmpeg");
        let a = record(&pool, note(NotificationKind::Violation, key, Coalesce::WhileUnread))
            .await
            .unwrap();
        let b = record(&pool, note(NotificationKind::Violation, key, Coalesce::WhileUnread))
            .await
            .unwrap();
        let b = match b {
            RecordOutcome::Coalesced(n) => n,
            other => panic!("expected coalesced, got {other:?}"),
        };
        assert_eq!(b.id, a.notification().unwrap().id);
        assert_eq!(b.count, 2);
        assert!(b.updated_at >= b.created_at);
        assert_eq!(unread_count(&pool, &[]).await.unwrap().total, 1);

        mark_read(&pool, &[b.id]).await.unwrap();
        let c = record(&pool, note(NotificationKind::Violation, key, Coalesce::WhileUnread))
            .await
            .unwrap();
        assert!(matches!(c, RecordOutcome::Inserted(_)));
        assert_ne!(c.notification().unwrap().id, b.id);
        assert_eq!(c.notification().unwrap().count, 1);
    }

    #[tokio::test]
    async fn coalesce_while_unresolved_is_one_row_per_episode() {
        let (pool, _tmp) = fresh_pool().await;
        let key = Some("wsl:network:ubuntu");
        let a = record(&pool, note(NotificationKind::System, key, Coalesce::WhileUnresolved))
            .await
            .unwrap();
        let id = a.notification().unwrap().id;
        // Same copy again: dropped, even after it is read.
        assert_eq!(
            record(&pool, note(NotificationKind::System, key, Coalesce::WhileUnresolved))
                .await
                .unwrap(),
            RecordOutcome::Suppressed
        );
        mark_read(&pool, &[id]).await.unwrap();
        assert_eq!(
            record(&pool, note(NotificationKind::System, key, Coalesce::WhileUnresolved))
                .await
                .unwrap(),
            RecordOutcome::Suppressed
        );
        // Changed copy: same row, updated in place, still read.
        let mut changed = note(NotificationKind::System, key, Coalesce::WhileUnresolved);
        changed.title = "different".into();
        match record(&pool, changed).await.unwrap() {
            RecordOutcome::Updated(n) => {
                assert_eq!(n.id, id);
                assert_eq!(n.count, 2);
                assert_eq!(n.title, "different");
                assert!(n.read_at.is_some());
            }
            other => panic!("expected updated, got {other:?}"),
        }
        // Resolved: the next one is a new episode.
        resolve_by_key(&pool, key.unwrap()).await.unwrap();
        let next = record(&pool, note(NotificationKind::System, key, Coalesce::WhileUnresolved))
            .await
            .unwrap();
        assert!(matches!(next, RecordOutcome::Inserted(ref n) if n.id != id));
    }

    #[tokio::test]
    async fn open_rows_with_key_prefix_lists_only_open_matching_rows() {
        let (pool, _tmp) = fresh_pool().await;
        for key in ["wsl:network:default", "wsl:network:ubuntu", "wsl:networkx", "other:wsl:network:"] {
            record(&pool, note(NotificationKind::System, Some(key), Coalesce::WhileUnresolved))
                .await
                .unwrap();
        }
        resolve_by_key(&pool, "wsl:network:ubuntu").await.unwrap();
        let open = open_rows_with_key_prefix(&pool, "wsl:network:").await.unwrap();
        let keys: Vec<_> = open.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["wsl:network:default"]);
    }

    /// D-20: within an episode, a changed repeat refreshes lists (`updated`)
    /// but never publishes `created` / `coalesced`, which the toast bridge
    /// turns into a toast. A new episode is `created` again.
    #[tokio::test]
    async fn while_unresolved_update_publishes_updated_not_a_toast_reason() {
        let (pool, _tmp) = fresh_pool().await;
        // Unique key so parallel tests' events are filtered out.
        let key = "wsl:network:d20-event-test";
        let mine = |ev: &NotificationEvent| {
            ev.notification
                .as_ref()
                .is_some_and(|n| n.dedupe_key.as_deref() == Some(key))
        };
        let mut rx = subscribe();
        let drain = |rx: &mut broadcast::Receiver<NotificationEvent>| {
            let mut out = Vec::new();
            while let Ok(ev) = rx.try_recv() {
                if mine(&ev) {
                    out.push(ev.reason);
                }
            }
            out
        };

        record(&pool, note(NotificationKind::System, Some(key), Coalesce::WhileUnresolved))
            .await
            .unwrap();
        assert_eq!(drain(&mut rx), vec![ChangeReason::Created]);

        // Same copy: suppressed, no event at all.
        record(&pool, note(NotificationKind::System, Some(key), Coalesce::WhileUnresolved))
            .await
            .unwrap();
        assert!(drain(&mut rx).is_empty());

        // Changed copy: updated in place, published as `updated` only.
        let mut changed = note(NotificationKind::System, Some(key), Coalesce::WhileUnresolved);
        changed.body = Some("WSL isn't starting".into());
        let out = record(&pool, changed).await.unwrap();
        assert!(matches!(out, RecordOutcome::Updated(_)));
        assert_eq!(drain(&mut rx), vec![ChangeReason::Updated]);

        // Episode over: the next problem is announced again.
        resolve_by_key(&pool, key).await.unwrap();
        drain(&mut rx);
        record(&pool, note(NotificationKind::System, Some(key), Coalesce::WhileUnresolved))
            .await
            .unwrap();
        assert_eq!(drain(&mut rx), vec![ChangeReason::Created]);
    }

    #[test]
    fn updated_reason_has_its_own_wire_name() {
        assert_eq!(serde_json::to_value(ChangeReason::Updated).unwrap(), json!("updated"));
        assert_eq!(serde_json::to_value(ChangeReason::Coalesced).unwrap(), json!("coalesced"));
    }

    #[tokio::test]
    async fn mark_read_by_key_resolves_only_that_key() {
        let (pool, _tmp) = fresh_pool().await;
        record(&pool, note(NotificationKind::Permission, Some("permission:hook:1"), Coalesce::Once))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::Permission, Some("permission:hook:2"), Coalesce::Once))
            .await
            .unwrap();
        assert_eq!(mark_read_by_key(&pool, "permission:hook:1").await.unwrap(), 1);
        let unread = list(
            &pool,
            &ListQuery {
                unread_only: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(unread.len(), 1);
        assert_eq!(unread[0].dedupe_key.as_deref(), Some("permission:hook:2"));
    }

    #[tokio::test]
    async fn mark_all_read_can_target_one_kind() {
        let (pool, _tmp) = fresh_pool().await;
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        record(&pool, note(NotificationKind::RunFinished, None, Coalesce::Never))
            .await
            .unwrap();
        assert_eq!(
            mark_all_read(&pool, Some(NotificationKind::Update)).await.unwrap(),
            1
        );
        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.by_kind.get("run_finished"), Some(&1));
        assert!(c.by_kind.get("update").is_none());
    }

    #[tokio::test]
    async fn prune_drops_old_read_rows_and_keeps_unread() {
        let (pool, _tmp) = fresh_pool().await;
        let old = now_ms() - READ_RETENTION_MS - 1000;
        for read in [true, false] {
            sqlx::query(
                "INSERT INTO shell_notifications (kind, title, source, count, created_at, updated_at, read_at)
                 VALUES ('update', 'old', 'test', 1, ?, ?, ?)",
            )
            .bind(old)
            .bind(old)
            .bind(if read { Some(old) } else { None })
            .execute(&pool)
            .await
            .unwrap();
        }
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        let rows = list(&pool, &ListQuery::default()).await.unwrap();
        assert_eq!(rows.len(), 2, "old read row pruned, old unread row kept");
        assert!(rows.iter().all(|n| n.title != "old" || n.read_at.is_none()));
    }

    #[tokio::test]
    async fn record_publishes_a_created_event() {
        let mut rx = subscribe();
        let (pool, _tmp) = fresh_pool().await;
        let out = record(&pool, note(NotificationKind::RunFinished, Some("evt-test-unique"), Coalesce::Once))
            .await
            .unwrap();
        let id = out.notification().unwrap().id;
        // Other tests publish on the same process-wide channel; find ours.
        loop {
            let ev = match rx.recv().await {
                Ok(ev) => ev,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => panic!("channel closed"),
            };
            if ev.reason == ChangeReason::Created
                && ev.notification.as_ref().and_then(|n| n.dedupe_key.as_deref())
                    == Some("evt-test-unique")
            {
                assert_eq!(ev.notification.unwrap().id, id);
                assert!(!ev.muted);
                break;
            }
        }
    }

    #[tokio::test]
    async fn invite_kind_is_stored_and_mutable_but_has_no_producer() {
        // `invite` has no emit site (D-05 people surface does not exist). The
        // kind still has to store, count and mute like any other so the day a
        // producer lands it needs no schema or command change.
        let (pool, _tmp) = fresh_pool().await;
        record(&pool, note(NotificationKind::Invite, None, Coalesce::Never))
            .await
            .unwrap();
        assert!(NotificationKind::Invite.is_mutable());
        assert_eq!(
            unread_count(&pool, &[]).await.unwrap().by_kind.get("invite"),
            Some(&1)
        );
        assert_eq!(
            unread_count(&pool, &[NotificationKind::Invite])
                .await
                .unwrap()
                .total,
            0
        );
    }
    #[tokio::test]
    async fn resolve_by_key_sets_resolved_and_read_and_drops_it_from_counts() {
        let (pool, _tmp) = fresh_pool().await;
        let key = "permission:hook:perm-9";
        record(&pool, note(NotificationKind::Permission, Some(key), Coalesce::Once))
            .await
            .unwrap();
        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.by_kind.get("permission"), Some(&1));
        assert_eq!(c.pending_permissions, 1);

        // Read but still pending: off the unread badge, still pending.
        mark_all_read(&pool, None).await.unwrap();
        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.total, 0);
        assert_eq!(c.pending_permissions, 1);
        let row = &list(&pool, &ListQuery::default()).await.unwrap()[0];
        assert!(row.read_at.is_some());
        assert!(row.resolved_at.is_none());

        assert_eq!(resolve_by_key(&pool, key).await.unwrap(), 1);
        // Idempotent: the original resolution time is kept.
        assert_eq!(resolve_by_key(&pool, key).await.unwrap(), 0);
        let row = &list(&pool, &ListQuery::default()).await.unwrap()[0];
        assert!(row.resolved_at.is_some());
        assert_eq!(unread_count(&pool, &[]).await.unwrap().pending_permissions, 0);
    }

    #[tokio::test]
    async fn resolving_an_unread_row_also_marks_it_read() {
        let (pool, _tmp) = fresh_pool().await;
        let key = "permission:acp:t:r";
        record(&pool, note(NotificationKind::Permission, Some(key), Coalesce::Once))
            .await
            .unwrap();
        resolve_by_key(&pool, key).await.unwrap();
        let row = &list(&pool, &ListQuery::default()).await.unwrap()[0];
        assert!(row.read_at.is_some() && row.resolved_at.is_some());
        let c = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(c.total, 0);
        assert_eq!(c.pending_permissions, 0);
    }

    #[tokio::test]
    async fn a_resolved_terminal_ask_is_not_folded_into_by_the_next_one() {
        let (pool, _tmp) = fresh_pool().await;
        let key = "permission:terminal:t-1";
        let first = record(&pool, note(NotificationKind::Permission, Some(key), Coalesce::WhileUnread))
            .await
            .unwrap();
        resolve_by_key(&pool, key).await.unwrap();
        let next = record(&pool, note(NotificationKind::Permission, Some(key), Coalesce::WhileUnread))
            .await
            .unwrap();
        assert!(matches!(next, RecordOutcome::Inserted(_)));
        assert_ne!(next.notification().unwrap().id, first.notification().unwrap().id);
        assert!(next.notification().unwrap().resolved_at.is_none());
        assert_eq!(unread_count(&pool, &[]).await.unwrap().pending_permissions, 1);
    }

    /// The badge and the list behind it are one rule: whatever mix of rows is
    /// stored, `needs_you` counts exactly what `list(needs_you)` returns.
    #[tokio::test]
    async fn needs_you_counts_exactly_what_it_lists() {
        use NotificationKind as K;
        let (pool, _tmp) = fresh_pool().await;
        let mut ids = BTreeMap::new();
        for (name, kind, key) in [
            ("ask", K::Permission, Some("permission:hook:a")),
            ("answered", K::Permission, Some("permission:hook:b")),
            ("seen ask", K::Permission, Some("permission:terminal:t")),
            ("failed", K::RunFailed, None),
            ("dismissed failure", K::RunFailed, None),
            ("blocked", K::Violation, None),
            ("invite", K::Invite, None),
            ("seen system", K::System, Some("system:wsl")),
            ("finished", K::RunFinished, None),
            ("update", K::Update, None),
        ] {
            let mut n = note(kind, key, Coalesce::WhileUnread);
            n.title = name.into();
            let id = record(&pool, n).await.unwrap().notification().unwrap().id;
            ids.insert(name, id);
        }
        resolve_by_key(&pool, "permission:hook:b").await.unwrap();
        mark_read(
            &pool,
            &[ids["seen ask"], ids["dismissed failure"], ids["seen system"]],
        )
        .await
        .unwrap();

        let titles = |rows: Vec<Notification>| {
            let mut t: Vec<String> = rows.into_iter().map(|n| n.title).collect();
            t.sort();
            t
        };
        let waiting = ListQuery {
            needs_you: true,
            ..Default::default()
        };
        let rows = titles(list(&pool, &waiting).await.unwrap());
        assert_eq!(
            rows,
            ["ask", "blocked", "failed", "invite", "seen ask", "seen system"]
        );
        let count = unread_count(&pool, &[]).await.unwrap();
        assert_eq!(count.needs_you, rows.len() as i64);

        // A repeat of an ask you have looked at is a second row, but still
        // one prompt in one terminal.
        let again = record(
            &pool,
            note(K::Permission, Some("permission:terminal:t"), Coalesce::WhileUnread),
        )
        .await
        .unwrap();
        assert!(matches!(again, RecordOutcome::Inserted(_)));
        assert_eq!(unread_count(&pool, &[]).await.unwrap().needs_you, 6);
        let rows = list(&pool, &waiting).await.unwrap();
        assert_eq!(rows.len(), 6);
        assert!(rows.iter().all(|n| n.title != "seen ask"));

        // A muted kind leaves both.
        let muted = [K::RunFailed];
        let rows = list(
            &pool,
            &ListQuery {
                exclude: muted.to_vec(),
                ..waiting
            },
        )
        .await
        .unwrap();
        assert_eq!(rows.len(), 5);
        assert_eq!(unread_count(&pool, &muted).await.unwrap().needs_you, 5);
    }

    #[tokio::test]
    async fn a_run_row_carries_the_project_that_holds_its_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let db = PaDb::new(tmp.path().join("ikenga.db"));
        let pool = db.ensure_pool().await.unwrap();
        sqlx::query(
            "INSERT INTO projects (id, display_name, root_path, created_at) \
             VALUES ('ikenga', 'Ikenga', '/work/ikenga', 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let failed = || note(NotificationKind::RunFailed, None, Coalesce::Never);
        // Oldest first: a folder outside every project leaves the row bare.
        record_for_path_with_db(&db, failed(), Some("/elsewhere")).await;
        record_for_path_with_db(&db, failed(), Some("/work/ikenga/src")).await;
        let wire = serde_json::to_value(list(&pool, &ListQuery::default()).await.unwrap()).unwrap();
        assert_eq!(wire[0]["projectId"], "ikenga");
        assert_eq!(wire[1]["projectId"], Value::Null);
    }

    #[tokio::test]
    async fn notification_serializes_resolved_at_as_camel_case() {
        let (pool, _tmp) = fresh_pool().await;
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        let row = list(&pool, &ListQuery::default()).await.unwrap().remove(0);
        let wire = serde_json::to_value(&row).unwrap();
        assert!(wire.get("resolvedAt").is_some_and(Value::is_null));
        let c = serde_json::to_value(unread_count(&pool, &[]).await.unwrap()).unwrap();
        assert_eq!(c["pendingPermissions"], 0);
        assert_eq!(c["needsYou"], 0);
    }

    #[tokio::test]
    async fn cap_never_evicts_an_open_permission_ask() {
        let (pool, _tmp) = fresh_pool().await;
        let old = now_ms() - 60_000;
        // The oldest row in the table: an unread, unresolved permission ask.
        sqlx::query(
            "INSERT INTO shell_notifications (kind, title, source, dedupe_key, count, created_at, updated_at)
             VALUES ('permission', 'held ask', 'test', 'permission:hook:old', 1, ?, ?)",
        )
        .bind(old)
        .bind(old)
        .execute(&pool)
        .await
        .unwrap();
        // Fill past the cap with newer violation rows.
        for i in 0..MAX_ROWS {
            sqlx::query(
                "INSERT INTO shell_notifications (kind, title, source, count, created_at, updated_at)
                 VALUES ('violation', 'v', 'test', 1, ?, ?)",
            )
            .bind(old + 1 + i)
            .bind(old + 1 + i)
            .execute(&pool)
            .await
            .unwrap();
        }
        record(&pool, note(NotificationKind::Violation, None, Coalesce::Never))
            .await
            .unwrap();
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM shell_notifications")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(total, MAX_ROWS, "cap still bounds the table");
        let ask: Option<i64> = sqlx::query_scalar(
            "SELECT id FROM shell_notifications WHERE dedupe_key = 'permission:hook:old'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert!(ask.is_some(), "the open permission ask survived the cap");
    }

    #[tokio::test]
    async fn list_skips_rows_of_an_unknown_kind() {
        let (pool, _tmp) = fresh_pool().await;
        sqlx::query(
            "INSERT INTO shell_notifications (kind, title, source, count, created_at, updated_at)
             VALUES ('from_the_future', 'x', 'test', 1, 1, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        record(&pool, note(NotificationKind::Update, None, Coalesce::Never))
            .await
            .unwrap();
        let rows = list(&pool, &ListQuery::default()).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, NotificationKind::Update);
        assert_eq!(unread_count(&pool, &[]).await.unwrap().total, 1);
    }

    #[test]
    fn version_le_compares_dotted_numbers() {
        assert_eq!(version_le("0.9.1", "0.9.1"), Some(true));
        assert_eq!(version_le("0.9.1", "0.10.0"), Some(true));
        assert_eq!(version_le("v1.2", "1.2.0"), Some(true));
        assert_eq!(version_le("1.2.1", "1.2.0"), Some(false));
        assert_eq!(version_le("1.3.0-beta.1", "1.3.0"), Some(true));
        assert_eq!(version_le("latest", "1.0.0"), None);
    }

    #[tokio::test]
    async fn unmute_marks_read_only_rows_recorded_while_muted() {
        let (pool, _tmp) = fresh_pool().await;
        // Unread before the mute: must survive the unmute.
        let before = record(&pool, note(NotificationKind::RunFinished, None, Coalesce::Never))
            .await
            .unwrap();
        // Back-date it so it is strictly older than the mute time.
        sqlx::query("UPDATE shell_notifications SET updated_at = updated_at - 10000 WHERE id = ?")
            .bind(before.notification().unwrap().id)
            .execute(&pool)
            .await
            .unwrap();
        mute::note_muted(&pool, NotificationKind::RunFinished).await.unwrap();
        record(&pool, note(NotificationKind::RunFinished, None, Coalesce::Never))
            .await
            .unwrap();

        assert_eq!(
            mute::clear_muted_backlog(&pool, NotificationKind::RunFinished)
                .await
                .unwrap(),
            1
        );
        let unread = list(&pool, &ListQuery { unread_only: true, ..Default::default() })
            .await
            .unwrap();
        assert_eq!(unread.len(), 1);
        assert_eq!(unread[0].id, before.notification().unwrap().id);
        // The mute time is forgotten: a second clear marks nothing.
        assert_eq!(
            mute::clear_muted_backlog(&pool, NotificationKind::RunFinished)
                .await
                .unwrap(),
            0
        );
    }
}
