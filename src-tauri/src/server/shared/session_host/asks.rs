//! A session's approvals and questions as notification rows (docs/chat/
//! spec.md §7). The card in the conversation, the bell and the push are one
//! row: whoever answers first closes all three.
//!
//! * An approval is `permission:session:<session>:<request>`. It is decided
//!   only by `permission_decide`, which checks who may answer, audits, and
//!   comes back here through `AskKey::Session`.
//! * A question is `question:session:<session>:<request>`: it needs choices
//!   or text, which `permission_decide` can't carry, so its row only points
//!   at the conversation.

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{json, Value};

use super::store::SessionRow;
use super::{Actor, HostError, SessionHost};
use crate::access::{AccessError, Code};
use crate::db::PaDb;
use crate::server::shared::notifications::hook_ask::{ask_json, short_summary_of_input};
use crate::server::shared::notifications::routing::{
    self, AskKey, AskResolvers, Attribution, DecidedBy, Decision, Sensitivity,
};
use crate::server::shared::notifications::run::{basename, join_parts, truncate, TITLE_MAX};
use crate::server::shared::notifications::{
    self, Coalesce, NewNotification, Notification, NotificationKind,
};

pub const SOURCE: &str = "conversation";

pub fn ask_key(session: &str, request: &str) -> String {
    format!("permission:session:{session}:{request}")
}

pub fn question_key(session: &str, request: &str) -> String {
    format!("question:session:{session}:{request}")
}

/// Told when an approval opens and is over, so it can be answered somewhere
/// else too. The desktop puts it on its paired phones this way; the server
/// needs none, being what they talk to.
pub trait AskMirror: Send + Sync {
    fn opened(&self, row: &Notification, attribution: &Attribution, expires_at_ms: i64);
    /// `outcome`: `decided_on_host`, `timed_out` or `cancelled`.
    fn closed(&self, key: &str, outcome: &'static str);
}

/// The `AskKey::Session` resolver: tells the conversation that asked
/// (docs/chat/spec.md §7).
pub(crate) struct SessionResolvers<'h> {
    pub host: Option<&'h Arc<SessionHost>>,
    /// The decider's device, by name.
    pub device: Option<String>,
    /// [`Actor::owner`]
    pub owner: Option<bool>,
}

impl AskResolvers for SessionResolvers<'_> {
    fn resolve<'a>(
        &'a self,
        key: &'a AskKey,
        decision: Decision,
        by: &'a DecidedBy,
    ) -> Option<BoxFuture<'a, Result<(), AccessError>>> {
        let AskKey::Session {
            session_id,
            request_id,
        } = key
        else {
            return None;
        };
        let host = self.host?;
        let (name, owner) = (self.device.clone(), self.owner);
        Some(Box::pin(async move {
            let over = |e: HostError| AccessError::new(Code::Conflict, e.message);
            let session = host.get(session_id).await.map_err(over)?;
            let by = Actor {
                via: by.via.to_string(),
                device_id: by.device_id.clone(),
                name: name.clone(),
                owner,
            };
            session
                .answer_ask(request_id.clone(), decision.allows(), by)
                .await
                .map_err(over)
        }))
    }
}

/// The project holding `cwd`: its id and root.
pub async fn project_of(db: &PaDb, cwd: &str) -> Option<(String, String)> {
    let pool = db.ensure_pool().await.ok()?;
    routing::project_for_path(&pool, cwd).await
}

fn body(session: &SessionRow, summary: String) -> Option<String> {
    join_parts(&[
        Some(summary),
        session.title.clone(),
        Some(basename(&session.cwd).to_string()),
    ])
}

fn row(title: String, body: Option<String>, action: Value, key: String) -> NewNotification {
    NewNotification {
        kind: NotificationKind::Permission,
        title: truncate(&title, TITLE_MAX),
        body,
        action: Some(action),
        source: SOURCE.into(),
        dedupe_key: Some(key),
        coalesce: Coalesce::Once,
    }
}

/// Record an approval. Its id is what `permission_decide` takes; without one
/// nobody could answer, so a failure here must refuse the tool call. `who`
/// is the engine, by name.
pub async fn record_ask(
    db: &PaDb,
    session: &SessionRow,
    who: &str,
    request: &str,
    tool: &str,
    input: &Value,
    expires_at_ms: i64,
) -> Result<(Notification, Attribution), String> {
    let pool = db.ensure_pool().await?;
    let project = routing::project_for_path(&pool, &session.cwd).await;
    let root = project.as_ref().map(|(_, root)| root.as_str());
    let attribution = Attribution {
        // Shares can't prompt, so the work is always the owner's own.
        requested_by: None,
        project_id: session
            .project_id
            .clone()
            .or_else(|| project.as_ref().map(|(id, _)| id.clone())),
        sensitivity: routing::classify(tool, input, root.or(Some(&session.cwd))),
    };
    let new = row(
        format!("{who} wants to use {tool}"),
        body(session, short_summary_of_input(Some(input))),
        json!({
            "kind": "permission.decide",
            "asker": who,
            "via": "session",
            "requestId": request,
            "sessionId": session.id,
            "expiresAtMs": expires_at_ms,
            // Whole: every surface that offers Allow has to be able to show it.
            "ask": ask_json(Some(tool), Some(input), Some(&session.cwd)),
        }),
        ask_key(&session.id, request),
    );
    routing::record_ask(&pool, new, &attribution)
        .await?
        .map(|n| (n, attribution))
        .ok_or_else(|| "the approval was already recorded".to_string())
}

/// Record a question. Best effort: the conversation itself can answer it.
pub async fn record_question(
    db: &PaDb,
    session: &SessionRow,
    who: &str,
    request: &str,
    questions: &Value,
    expires_at_ms: i64,
) -> Result<Option<i64>, String> {
    let pool = db.ensure_pool().await?;
    let new = row(
        format!("{who} has a question"),
        body(
            session,
            short_summary_of_input(Some(&json!({ "questions": questions }))),
        ),
        json!({
            "kind": "open.session",
            "asker": who,
            "requestId": request,
            "sessionId": session.id,
            "expiresAtMs": expires_at_ms,
        }),
        question_key(&session.id, request),
    );
    let attribution = Attribution {
        requested_by: None,
        project_id: session.project_id.clone(),
        sensitivity: Sensitivity::NONE,
    };
    Ok(routing::record_ask(&pool, new, &attribution)
        .await?
        .map(|n| n.id))
}

pub async fn resolve(db: &PaDb, key: &str) {
    notifications::resolve_key_with_db(db, key).await;
}

/// Remove every notification of a session: its approvals, its questions and
/// how its turns ended.
pub async fn forget(db: &PaDb, session: &str) -> Result<(), String> {
    let pool = db.ensure_pool().await?;
    for prefix in [
        ask_key(session, ""),
        question_key(session, ""),
        format!("run:{session}:"),
    ] {
        notifications::delete_with_key_prefix(&pool, &prefix).await?;
    }
    Ok(())
}
