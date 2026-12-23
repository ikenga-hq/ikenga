//! A T1 principal child's audit channel (daemon asks, gap 2).
//!
//! A principal child never opens the access store (G-ACCESS R-11, §1.7): the
//! T1 broker is the chain's one writer. The daemon's held-hook asks decide and
//! end **inside a child**, so the child cannot append `permission.decided` /
//! `permission.refused` itself. It does what the push outbox does
//! (`server::push::outbox`): it queues a [`Note`] — a closed, typed record,
//! never free text — and the broker, which long-polls
//! `GET /internal/audit/events` ([`spawn`]), validates each note and appends
//! the chain row ([`accept`]). Same channel shape, same trust rule: the broker
//! attributes a note to **that child's** principal, whatever it says.
//!
//! What a child may say, and what the broker believes:
//!
//! * `kind` is one of the two `permission.*` kinds or the four `changes.*`
//!   ones (a share member staging or reverting in the Owner's project); `decision`, `outcome` and
//!   `reason` are closed vocabularies (anything else drops the note);
//!   `target` and `requested_by` are length-bounded. No tool input, command,
//!   path or token has a field to ride in (§6.2). A `changes.*` note's target
//!   is file names without their folders, as `link.created` records.
//! * The **actor** is the deciding credential as the child saw it (the broker
//!   put it in `X-Ikenga-*`). A child can only ever have been handed its own
//!   principal's credential, or a share member's. The broker takes a reported
//!   member as the actor only if `project_members` has that member active on a
//!   project of **this child's owner**; otherwise the row is attributed to the
//!   child's own principal. A child cannot write a row as a principal it has
//!   no relation to.
//! * `project_key` is kept only if it is one of this owner's.
//!
//! Delivery is best effort and says so: the queue is bounded (a full queue
//! drops the oldest and counts it, logged by the pump) and a note queued when
//! the child dies before the next poll is lost. The row is **not** written
//! when [`Outbox::push`] returns; nothing that answers a caller claims it was.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use super::{AuditVia, Event};
use crate::access::AccessStore;
use crate::executor::PrincipalId;

/// The route the broker long-polls (`internal` class: the per-child token plus
/// the broker's internal-call header; the broker never proxies `/internal/*`).
pub const EVENTS_PATH: &str = "/internal/audit/events";
pub const ACK_PATH: &str = "/internal/audit/events/ack";
pub const CAPACITY: usize = 256;
/// The longest a poll may hold.
pub const MAX_WAIT: Duration = Duration::from_secs(25);

const TARGET_MAX: usize = 120;
const ID_MAX: usize = 64;

/// The audit kinds a child may report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NoteKind {
    #[serde(rename = "permission.decided")]
    Decided,
    #[serde(rename = "permission.refused")]
    Refused,
    #[serde(rename = "changes.staged")]
    Staged,
    #[serde(rename = "changes.unstaged")]
    Unstaged,
    #[serde(rename = "changes.reverted")]
    Reverted,
    #[serde(rename = "changes.put_back")]
    PutBack,
    #[serde(rename = "changes.committed")]
    Committed,
    #[serde(rename = "changes.commit_undone")]
    CommitUndone,
}

impl NoteKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            NoteKind::Decided => "permission.decided",
            NoteKind::Refused => "permission.refused",
            NoteKind::Staged => "changes.staged",
            NoteKind::Unstaged => "changes.unstaged",
            NoteKind::Reverted => "changes.reverted",
            NoteKind::PutBack => "changes.put_back",
            NoteKind::Committed => "changes.committed",
            NoteKind::CommitUndone => "changes.commit_undone",
        }
    }

    /// What a member did to files, rather than an answer to an ask.
    const fn is_change(self) -> bool {
        !matches!(self, NoteKind::Decided | NoteKind::Refused)
    }
}

/// The deciding credential, as the child read it from the broker's headers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteBy {
    /// The decider: the principal itself, or a share member.
    pub principal_id: Option<String>,
    /// `session` | `device`; anything else is read as `system`.
    pub via: String,
    pub device_id: Option<String>,
}

/// One audit record a child asks the broker to append.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Note {
    pub kind: Option<NoteKind>,
    /// The ask's title (`Claude wants to use Bash`) — never its input.
    pub target: Option<String>,
    /// `allow_once` | `deny`, or an older child's `allow_always_project`.
    pub decision: Option<String>,
    /// How the ask ended when nobody decided it: see [`OUTCOMES`].
    pub outcome: Option<String>,
    /// A refusal's reason: see [`REASONS`].
    pub reason: Option<String>,
    /// `shell_notifications.sensitive` (0 / 1 / 2).
    pub sensitive: i64,
    pub requested_by: Option<String>,
    pub project_key: Option<String>,
    pub by: Option<NoteBy>,
    /// The swept `shell_notifications` row this note audits. The broker hands
    /// it back in the ack once the row is on the chain, so the child closes
    /// that row and no other. Never part of the chain row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_id: Option<i64>,
}

/// What a share member did to files of the project shared with them, as a note
/// for the Owner's chain. `None` outside a share: the Owner's own work, like
/// every other file they write, is not audited.
pub fn changes_note<'a>(
    ctx: &crate::access::AccessCtx,
    kind: NoteKind,
    paths: impl Iterator<Item = &'a str>,
) -> Option<Note> {
    const NAMED: usize = 3;
    let share = ctx.share.as_ref()?;
    let names: Vec<&str> = paths
        .map(|p| p.trim_end_matches('/').rsplit('/').next().unwrap_or(p))
        .collect();
    let mut target = names[..names.len().min(NAMED)].join(", ");
    // Cut first, so the count is never what gets lost.
    let more = names.len().saturating_sub(NAMED);
    let tail = if more > 0 {
        format!(" and {more} more")
    } else {
        String::new()
    };
    if target.chars().count() + tail.len() > TARGET_MAX {
        target = target.chars().take(TARGET_MAX - tail.len() - 1).collect();
        target.push('…');
    }
    target.push_str(&tail);
    let by = crate::server::shared::notifications::routing::Decider::from_ctx(ctx).by;
    Some(Note {
        kind: Some(kind),
        target: Some(target),
        project_key: Some(share.project_key.clone()),
        by: Some(NoteBy {
            principal_id: by.principal_id,
            via: by.via.to_string(),
            device_id: by.device_id,
        }),
        ..Note::default()
    })
}

const DECISIONS: &[&str] = &["allow_once", "allow_always_project", "deny"];
/// How a hook ask ended. `answered` is a human's decision; the rest decided
/// nothing (§5.6: an unanswered ask is never allowed). `held_table_full` is
/// only on rows from before an ask was left to its terminal.
pub const OUTCOMES: &[&str] = &[
    "answered",
    "timed_out",
    "terminal_ended",
    "hook_disconnected",
    "held_table_full",
    "expired:restart",
];
/// `permission.refused` reasons: the §6.5 ones the decide core records, plus
/// the daemon hold's own ("the ask ended and nothing was delivered").
pub const REASONS: &[&str] = &[
    "routing_refused",
    "owner_approval_required",
    "forbidden",
    "not_applied",
    "hook_disconnected",
    "expired:restart",
];

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Batch {
    pub notes: Vec<Note>,
    /// Notes dropped since the last poll (the queue was full).
    pub dropped: u64,
}

/// The child's bounded queue.
#[derive(Default)]
pub struct Outbox {
    inner: Mutex<(VecDeque<Note>, u64)>,
    notify: Notify,
}

impl Outbox {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&self, note: Note) {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.0.len() >= CAPACITY {
                inner.0.pop_front();
                inner.1 += 1;
            }
            inner.0.push_back(note);
        }
        self.notify.notify_one();
    }

    fn drain(&self) -> Batch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Batch {
            notes: inner.0.drain(..).collect(),
            dropped: std::mem::take(&mut inner.1),
        }
    }

    /// Everything queued, waiting up to `wait` for the first note.
    pub async fn take(&self, wait: Duration) -> Batch {
        let deadline = tokio::time::Instant::now() + wait.min(MAX_WAIT);
        loop {
            let batch = self.drain();
            if !batch.notes.is_empty() || batch.dropped > 0 {
                return batch;
            }
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return batch;
            }
            let _ = tokio::time::timeout(left, self.notify.notified()).await;
        }
    }
}

static OUTBOX: OnceLock<Arc<Outbox>> = OnceLock::new();

/// Install the outbox (a T1 principal child). Once per process.
pub fn install_outbox(outbox: Arc<Outbox>) {
    let _ = OUTBOX.set(outbox);
}

/// The installed outbox, if this process is a T1 principal child.
pub fn outbox() -> Option<Arc<Outbox>> {
    OUTBOX.get().cloned()
}

#[derive(Debug, Deserialize)]
pub struct WaitQuery {
    #[serde(rename = "waitMs")]
    pub wait_ms: Option<u64>,
}

/// `GET /internal/audit/events` (principal child only; the route's `internal`
/// requirement was checked by `auth_middleware`).
pub async fn events_handler(Query(q): Query<WaitQuery>) -> Response {
    let Some(outbox) = outbox() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let wait = Duration::from_millis(q.wait_ms.unwrap_or(0)).min(MAX_WAIT);
    Json(outbox.take(wait).await).into_response()
}

/// What the broker acknowledges: the [`Note::ack_id`]s it appended to the
/// chain (and only those).
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Ack {
    pub ids: Vec<i64>,
}

/// `POST /internal/audit/events/ack` (principal child only). Closes exactly
/// the named swept asks; a failure is an error status, so the broker knows the
/// rows stay open and will be audited again.
pub async fn ack_handler(
    axum::extract::State(state): axum::extract::State<Arc<crate::server::AppState>>,
    Json(ack): Json<Ack>,
) -> StatusCode {
    let Some(pa_db) = &state.pa_db else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let Ok(pool) = pa_db.ensure_pool().await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    for id in ack.ids {
        if let Err(e) =
            crate::server::shared::notifications::routing::mark_swept_audited(&pool, id).await
        {
            tracing::warn!("audit ack: could not close swept ask {id}: {e}");
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
    }
    StatusCode::OK
}

// ─── the broker's side ──────────────────────────────────────────────────────

fn closed(value: &Option<String>, set: &[&'static str]) -> Result<Option<&'static str>, ()> {
    match value.as_deref() {
        None => Ok(None),
        Some(v) => set.iter().find(|s| **s == v).map(|s| Some(*s)).ok_or(()),
    }
}

fn bounded(value: &Option<String>, max: usize) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| v.chars().take(max).collect())
}

fn id_like(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= ID_MAX
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Whether `member` is an active member of a project of `owner`'s.
async fn is_member_of(store: &AccessStore, owner: PrincipalId, member: &str) -> bool {
    let like = format!("{owner}/%");
    sqlx::query_scalar::<_, i64>(
        "SELECT 1 FROM project_members \
         WHERE member_principal_id = ? AND project_key LIKE ? AND removed_at IS NULL LIMIT 1",
    )
    .bind(member)
    .bind(like)
    .fetch_optional(store.pool())
    .await
    .ok()
    .flatten()
    .is_some()
}

/// A child's [`Note`] as the chain row the broker may append, or `None` if it
/// says anything outside the closed vocabularies. `child` is the principal
/// whose child sent it: the row is theirs, whoever the note names.
pub async fn accept(store: &AccessStore, child: PrincipalId, note: &Note) -> Option<Event> {
    let reported = note.by.as_ref();
    let mut actor = None;
    let mut rejected = false;
    if let Some(claimed) = reported.and_then(|b| b.principal_id.as_deref()) {
        if claimed != child.to_string() {
            if is_member_of(store, child, claimed).await {
                actor = Some(claimed.to_string());
            } else {
                rejected = true;
            }
        }
    }
    build_event(child, note, actor, rejected)
}

/// A note with no deciding credential — the gate's own outcome (a timeout, a
/// dead terminal) — as the row the **owner's** chain gets. The one shape both
/// the broker ([`accept`]) and a T0 daemon (which holds the store itself)
/// write, so a timeout reads the same on either tier.
pub fn system_event(owner: PrincipalId, note: &Note) -> Option<Event> {
    build_event(owner, note, None, false)
}

/// Validate `note` against the closed vocabularies and build the row.
/// `actor`: the verified member, or `None` for the owner itself.
fn build_event(
    owner: PrincipalId,
    note: &Note,
    actor: Option<String>,
    actor_rejected: bool,
) -> Option<Event> {
    let kind = note.kind?;
    let decision = closed(&note.decision, DECISIONS).ok()?;
    let outcome = closed(&note.outcome, OUTCOMES).ok()?;
    let reason = closed(&note.reason, REASONS).ok()?;
    if !(0..=2).contains(&note.sensitive) {
        return None;
    }
    // A decided row says what was decided; a refused one says why not.
    match kind {
        NoteKind::Decided if decision.is_none() => return None,
        NoteKind::Refused if reason.is_none() => return None,
        k if k.is_change() && note.target.is_none() => return None,
        _ => {}
    }

    let owner_id = owner.to_string();
    let reported = note.by.as_ref();
    let via = match reported.map(|b| b.via.as_str()) {
        Some("session") => AuditVia::Session,
        Some("device") => AuditVia::Device,
        _ => AuditVia::System,
    };
    let mut ev = Event::new(kind.as_str(), via);
    ev.principal_id = Some(actor.unwrap_or_else(|| owner_id.clone()));
    // Only the device of a credential we took at its word.
    if !actor_rejected {
        ev.device_id = reported
            .and_then(|b| b.device_id.clone())
            .filter(|d| id_like(d));
    }
    ev.project_key = note
        .project_key
        .as_deref()
        .filter(|k| k.strip_prefix(&format!("{owner_id}/")).is_some_and(id_like))
        .map(str::to_string);
    ev.target = bounded(&note.target, TARGET_MAX);
    let mut detail = serde_json::Map::new();
    match kind {
        NoteKind::Decided => {
            detail.insert("decision".into(), decision.into());
            detail.insert("sensitive".into(), note.sensitive.into());
            detail.insert(
                "requested_by".into(),
                bounded(&note.requested_by, ID_MAX).into(),
            );
        }
        NoteKind::Refused => {
            detail.insert("reason".into(), reason.into());
        }
        _ => {}
    }
    if let Some(o) = outcome {
        detail.insert("outcome".into(), o.into());
    }
    if actor_rejected {
        detail.insert("reported_actor_rejected".into(), true.into());
    }
    Some(ev.detail(serde_json::Value::Object(detail)))
}

/// The broker's handling of one polled batch: append each note, and
/// acknowledge to the child (`send_ack`) exactly the swept asks whose note is
/// now on the chain. A note that was refused or whose write failed is not
/// acknowledged, so the child audits it again on its next boot instead of
/// losing it. Nothing is sent when no note was appended.
pub async fn handle_batch<F, Fut>(
    store: &AccessStore,
    principal: PrincipalId,
    batch: &Batch,
    send_ack: F,
) where
    F: FnOnce(Vec<i64>) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let mut appended = Vec::new();
    for note in &batch.notes {
        match accept(store, principal, note).await {
            Some(ev) => {
                match crate::server::shared::notifications::routing::try_append_audit(store, &ev)
                    .await
                {
                    Ok(()) => appended.extend(note.ack_id),
                    Err(e) => tracing::warn!(
                        "audit pump: child {principal}: could not append {}: {e:#}",
                        ev.kind
                    ),
                }
            }
            None => tracing::warn!(
                "audit pump: child {principal} sent a note outside the closed \
                 vocabulary; dropped"
            ),
        }
    }
    if !appended.is_empty() && !send_ack(appended).await {
        tracing::warn!("audit pump: child {principal} did not take the ack; it will re-audit");
    }
}

/// Start the broker's reconcile loop (once, after the access store exists):
/// one long-poll task per running principal child. Linux-only, like the
/// broker it serves (`server::broker` is `#[cfg(target_os = "linux")]`).
#[cfg(target_os = "linux")]
pub fn spawn(children: Arc<crate::server::broker::children::Children>, store: AccessStore) {
    use crate::server::broker::children::ChildEndpoint;
    const RECONCILE_EVERY: Duration = Duration::from_secs(5);
    const WAIT_MS: u64 = 25_000;

    tokio::spawn(async move {
        let client = match reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_millis(WAIT_MS) + Duration::from_secs(10))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!("audit pump: no HTTP client: {e}");
                return;
            }
        };
        let mut tasks: HashMap<PrincipalId, (ChildEndpoint, tokio::task::JoinHandle<()>)> =
            HashMap::new();
        let mut tick = tokio::time::interval(RECONCILE_EVERY);
        loop {
            tick.tick().await;
            tasks.retain(|_, (_, h)| !h.is_finished());
            for id in children.running().await {
                let Some(endpoint) = children.running_endpoint(id).await else {
                    continue;
                };
                if tasks.get(&id).is_some_and(|(e, _)| e == &endpoint) {
                    continue;
                }
                if let Some((_, old)) = tasks.remove(&id) {
                    old.abort();
                }
                let handle = tokio::spawn(poll_child(
                    client.clone(),
                    store.clone(),
                    id,
                    endpoint.clone(),
                ));
                tasks.insert(id, (endpoint, handle));
            }
        }
    });

    async fn poll_child(
        client: reqwest::Client,
        store: AccessStore,
        principal: PrincipalId,
        endpoint: ChildEndpoint,
    ) {
        let url = format!("http://{}{EVENTS_PATH}?waitMs={WAIT_MS}", endpoint.addr);
        let mut failures = 0u32;
        loop {
            let res = client
                .get(&url)
                .bearer_auth(&*endpoint.token)
                .header(
                    crate::server::broker::proxy::PRINCIPAL_HEADER,
                    principal.to_string(),
                )
                .header(crate::access::INTERNAL_CALL_HEADER, "1")
                .send()
                .await;
            let batch = match res {
                Ok(r) if r.status().is_success() => match r.bytes().await {
                    Ok(b) => serde_json::from_slice::<Batch>(&b).ok(),
                    Err(_) => None,
                },
                Ok(r) => {
                    tracing::debug!("audit pump: child {principal} answered {}", r.status());
                    None
                }
                // The child is gone (reaped, restarted on another port).
                Err(e) if e.is_connect() => return,
                Err(_) => None,
            };
            match batch {
                Some(b) => {
                    failures = 0;
                    if b.dropped > 0 {
                        tracing::warn!(
                            "audit pump: child {principal} dropped {} audit notes",
                            b.dropped
                        );
                    }
                    handle_batch(&store, principal, &b, |ids| async {
                        let Ok(body) = serde_json::to_vec(&Ack { ids }) else {
                            return false;
                        };
                        let ack_url = format!("http://{}{ACK_PATH}", endpoint.addr);
                        matches!(
                            client
                                .post(&ack_url)
                                .bearer_auth(&*endpoint.token)
                                .header(
                                    crate::server::broker::proxy::PRINCIPAL_HEADER,
                                    principal.to_string(),
                                )
                                .header(crate::access::INTERNAL_CALL_HEADER, "1")
                                .header("content-type", "application/json")
                                .body(body)
                                .send()
                                .await,
                            Ok(r) if r.status().is_success()
                        )
                    })
                    .await;
                }
                None => {
                    failures += 1;
                    if failures >= 5 {
                        return;
                    }
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn decided(by: Option<NoteBy>) -> Note {
        Note {
            kind: Some(NoteKind::Decided),
            target: Some("Claude wants to use Bash".into()),
            decision: Some("allow_once".into()),
            sensitive: 1,
            by,
            ..Note::default()
        }
    }

    async fn rows(store: &AccessStore) -> Vec<(String, Option<String>, String, String)> {
        sqlx::query_as("SELECT kind, principal_id, via, detail FROM audit_events ORDER BY seq")
            .fetch_all(store.pool())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_note_becomes_the_childs_own_row() {
        let store = AccessStore::memory_t0().await;
        let me = PrincipalId::new_v7();
        let ev = accept(
            &store,
            me,
            &decided(Some(NoteBy {
                principal_id: Some(me.to_string()),
                via: "device".into(),
                device_id: Some("dev-1".into()),
            })),
        )
        .await
        .unwrap();
        assert_eq!(ev.kind, "permission.decided");
        assert_eq!(ev.principal_id.as_deref(), Some(me.to_string().as_str()));
        assert_eq!(ev.via, AuditVia::Device);
        assert_eq!(ev.device_id.as_deref(), Some("dev-1"));
        assert_eq!(ev.target.as_deref(), Some("Claude wants to use Bash"));
        assert_eq!(ev.detail["decision"], "allow_once");
        assert_eq!(ev.detail["sensitive"], 1);
    }

    /// A child cannot write a row as a principal it has no relation to, and
    /// keeps nothing outside the closed vocabularies.
    #[tokio::test]
    async fn a_child_cannot_name_another_principal_or_a_foreign_project() {
        let store = AccessStore::memory_t0().await;
        let (me, other) = (PrincipalId::new_v7(), PrincipalId::new_v7());
        let mut n = decided(Some(NoteBy {
            principal_id: Some(other.to_string()),
            via: "session".into(),
            device_id: Some("their-device".into()),
        }));
        n.project_key = Some(format!("{other}/their-project"));
        let ev = accept(&store, me, &n).await.unwrap();
        assert_eq!(ev.principal_id.as_deref(), Some(me.to_string().as_str()));
        assert_eq!(ev.device_id, None, "a rejected actor's device is not kept");
        assert_eq!(ev.project_key, None, "another owner's project is not kept");
        assert_eq!(ev.detail["reported_actor_rejected"], true);

        for bad in [
            Note {
                decision: Some("allow_forever".into()),
                ..decided(None)
            },
            Note {
                outcome: Some("made-up".into()),
                ..decided(None)
            },
            Note {
                sensitive: 9,
                ..decided(None)
            },
            Note {
                kind: None,
                ..decided(None)
            },
            // A refusal must say why; a decision must say what.
            Note {
                kind: Some(NoteKind::Refused),
                ..decided(None)
            },
            Note {
                decision: None,
                ..decided(None)
            },
        ] {
            assert!(accept(&store, me, &bad).await.is_none(), "{bad:?}");
        }
    }

    /// A member's work on shared files names the files, never their folders,
    /// and is refused without a name.
    #[tokio::test]
    async fn a_members_change_says_what_and_in_which_project() {
        let store = AccessStore::memory_t0().await;
        let me = PrincipalId::new_v7();
        let n = Note {
            kind: Some(NoteKind::Reverted),
            target: Some("round.ts, STATUS.md and 4 more".into()),
            project_key: Some(format!("{me}/site")),
            ..Note::default()
        };
        let ev = accept(&store, me, &n).await.unwrap();
        assert_eq!(ev.kind, "changes.reverted");
        assert_eq!(ev.target.as_deref(), Some("round.ts, STATUS.md and 4 more"));
        assert_eq!(ev.project_key, Some(format!("{me}/site")));
        assert_eq!(crate::access::audit::category_of(ev.kind), Some(crate::access::audit::Category::Access));
        let nameless = Note { target: None, ..n };
        assert!(accept(&store, me, &nameless).await.is_none());
    }

    #[tokio::test]
    async fn an_active_share_member_of_this_owner_is_the_actor() {
        let store = AccessStore::memory_t0().await;
        let (me, member, stranger) = (
            PrincipalId::new_v7(),
            PrincipalId::new_v7(),
            PrincipalId::new_v7(),
        );
        let key = format!("{me}/site");
        sqlx::query(
            "INSERT INTO project_members (project_key, member_principal_id, role, scope_kind, \
             added_by, added_at) VALUES (?, ?, 'operator', 'project', ?, 1)",
        )
        .bind(&key)
        .bind(member.to_string())
        .bind(me.to_string())
        .execute(store.pool())
        .await
        .unwrap();
        let by = |p: PrincipalId| {
            Some(NoteBy {
                principal_id: Some(p.to_string()),
                via: "session".into(),
                device_id: None,
            })
        };
        let mut n = decided(by(member));
        n.project_key = Some(key.clone());
        let ev = accept(&store, me, &n).await.unwrap();
        assert_eq!(
            ev.principal_id.as_deref(),
            Some(member.to_string().as_str())
        );
        assert_eq!(ev.project_key.as_deref(), Some(key.as_str()));
        // Not a member of this owner's projects: the owner's row.
        let ev = accept(&store, me, &decided(by(stranger))).await.unwrap();
        assert_eq!(ev.principal_id.as_deref(), Some(me.to_string().as_str()));
    }

    #[tokio::test]
    async fn outcomes_without_a_decider_are_system_rows_and_reach_the_chain() {
        let store = AccessStore::memory_t0().await;
        let me = PrincipalId::new_v7();
        let timed_out = Note {
            outcome: Some("timed_out".into()),
            decision: Some("deny".into()),
            by: None,
            ..decided(None)
        };
        let ev = accept(&store, me, &timed_out).await.unwrap();
        assert_eq!(ev.via, AuditVia::System);
        assert_eq!(ev.detail["outcome"], "timed_out");
        crate::server::shared::notifications::routing::append_audit(&store, &ev).await;
        let rows = rows(&store).await;
        let row = rows.last().unwrap();
        assert_eq!(row.0, "permission.decided");
        assert_eq!(row.2, "system");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&row.3).unwrap()["outcome"],
            json!("timed_out")
        );
    }

    #[tokio::test]
    async fn expired_restart_reaches_the_chain() {
        let store = AccessStore::memory_t0().await;
        let me = PrincipalId::new_v7();
        let expired = Note {
            kind: Some(NoteKind::Refused),
            target: Some("Claude wants to use Bash".into()),
            decision: None,
            outcome: Some("expired:restart".into()),
            reason: Some("expired:restart".into()),
            sensitive: 1,
            requested_by: None,
            project_key: None,
            by: None,
            ack_id: None,
        };
        let ev = accept(&store, me, &expired).await.unwrap();
        assert_eq!(ev.kind, "permission.refused");
        assert_eq!(ev.via, AuditVia::System);
        assert_eq!(ev.detail["reason"], "expired:restart");
        assert_eq!(ev.detail["outcome"], "expired:restart");
        crate::server::shared::notifications::routing::append_audit(&store, &ev).await;
        let rows = rows(&store).await;
        let row = rows.last().unwrap();
        assert_eq!(row.0, "permission.refused");
        assert_eq!(row.2, "system");
        let detail: serde_json::Value = serde_json::from_str(&row.3).unwrap();
        assert_eq!(detail["reason"], "expired:restart");
        assert_eq!(detail["outcome"], "expired:restart");
    }

    fn expired(ack_id: Option<i64>) -> Note {
        Note {
            kind: Some(NoteKind::Refused),
            target: Some("Claude wants to use Bash".into()),
            outcome: Some("expired:restart".into()),
            reason: Some("expired:restart".into()),
            sensitive: 1,
            ack_id,
            ..Note::default()
        }
    }

    /// Run [`handle_batch`] and return the ids it acknowledged (`None` if it
    /// never asked the child to).
    async fn acked_ids(store: &AccessStore, notes: Vec<Note>) -> Option<Vec<i64>> {
        let seen = Arc::new(Mutex::new(None));
        let batch = Batch { notes, dropped: 0 };
        let sink = seen.clone();
        handle_batch(store, PrincipalId::new_v7(), &batch, |ids| async move {
            *sink.lock().unwrap() = Some(ids);
            true
        })
        .await;
        let got = seen.lock().unwrap().take();
        got
    }

    /// The broker acknowledges what it appended, by id: a note it refused, or
    /// one that carries no id, closes nothing.
    #[tokio::test]
    async fn the_broker_acks_exactly_the_ids_it_appended() {
        let store = AccessStore::memory_t0().await;
        let before = rows(&store).await.len();
        let mut refused = expired(Some(8));
        refused.outcome = Some("made-up".into());
        let got = acked_ids(&store, vec![expired(Some(7)), refused, expired(None)]).await;
        assert_eq!(got, Some(vec![7]), "only the appended note's id");
        assert_eq!(
            rows(&store).await.len() - before,
            2,
            "both valid notes are chained"
        );
        // Nothing appended, nothing acknowledged.
        assert_eq!(acked_ids(&store, vec![expired(None)]).await, None);
    }

    /// An audit write that failed is not acknowledged: the child keeps the
    /// ask open and audits it again at its next boot.
    #[tokio::test]
    async fn a_failed_audit_write_is_not_acknowledged() {
        let store = AccessStore::memory_t0().await;
        store.pool().close().await;
        let got = acked_ids(&store, vec![expired(Some(7))]).await;
        assert_eq!(got, None, "the write failed, so there is nothing to ack");
    }

    #[tokio::test]
    async fn the_outbox_is_bounded_and_wakes_a_waiter() {
        let o = Arc::new(Outbox::new());
        for _ in 0..(CAPACITY + 3) {
            o.push(decided(None));
        }
        let b = o.take(Duration::ZERO).await;
        assert_eq!(b.notes.len(), CAPACITY);
        assert_eq!(b.dropped, 3);

        let waiter = {
            let o = o.clone();
            tokio::spawn(async move { o.take(Duration::from_secs(5)).await })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        o.push(decided(None));
        assert_eq!(waiter.await.unwrap().notes.len(), 1);
        assert!(o.take(Duration::from_millis(30)).await.notes.is_empty());
    }
}
