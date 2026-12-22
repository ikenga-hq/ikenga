//! `/api/sessions/:id/attachments[/:attachment]`: a conversation's
//! attachments over HTTP (docs/chat/spec.md §6.6). Thin: what an attachment
//! is and what may happen to it is `shared::session_host::files`.
//!
//! Who may is decided as for the `session_*` arms, by the same pre-hook: see
//! [`acts_as`]. The multi-user broker asks the same question before it
//! forwards (`broker::proxy::session_files_proxy`). The app lock refuses all
//! of it (`app_lock_gates_path`).

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;

use super::rpc_files::{file_response, refusal_status, served_type};
use super::rpc_sessions::{open_for, require_enabled};
use super::shared::session_host::{files, HostError};
use super::AppState;
use crate::access::{rpc_prehook, AccessCtx, PreHook};

/// A sender that goes quiet for this long is hung up on.
const QUIET: Duration = Duration::from_secs(60);

/// The arm whose access rule a method follows: reading is `sessions`, for a
/// share too; adding and taking back is `dispatch`, and never for a share.
pub(super) fn acts_as(method: &Method) -> &'static str {
    match *method {
        Method::GET | Method::HEAD => "session_get",
        _ => "session_rename",
    }
}

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/sessions/:id/attachments", post(add))
        .route(
            "/api/sessions/:id/attachments/:attachment",
            get(read).delete(take_back),
        )
}

type Ctx = Option<Extension<AccessCtx>>;

fn refuse(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({ "ok": false, "error": message, "code": code })),
    )
        .into_response()
}

fn refusal(e: HostError) -> Response {
    let status = match e.code {
        "too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "not_found" => StatusCode::NOT_FOUND,
        "disabled" => StatusCode::FORBIDDEN,
        "attachment_sent" | "archived" => StatusCode::CONFLICT,
        "empty_file" | "invalid_request" => StatusCode::BAD_REQUEST,
        "unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    refuse(status, e.code, &e.message)
}

async fn authorize(
    state: &Arc<AppState>,
    ctx: &Ctx,
    method: &Method,
    session: &str,
) -> Result<(), Response> {
    let ctx = ctx.as_ref().map(|Extension(c)| c);
    let args = json!({ "sessionId": session });
    match rpc_prehook(state, ctx, acts_as(method), &args).await {
        PreHook::Answered(res) => {
            let error = res.error.unwrap_or_else(|| "forbidden: refused".into());
            let (code, message) = error.split_once(": ").unwrap_or(("forbidden", &error));
            Err(refuse(refusal_status(&error), code, message))
        }
        _ => Ok(()),
    }
}

#[derive(Deserialize)]
struct AddQuery {
    #[serde(default)]
    name: String,
    mime: Option<String>,
}

async fn add(
    State(state): State<Arc<AppState>>,
    ctx: Ctx,
    Path(id): Path<String>,
    Query(q): Query<AddQuery>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(res) = authorize(&state, &ctx, &Method::POST, &id).await {
        return res;
    }
    let received = async {
        require_enabled(&state).await?;
        let session = open_for(&state, ctx.as_ref().map(|Extension(c)| c), &id).await?;
        let size = headers
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()?.parse().ok());
        let mut upload = session.upload(&q.name, q.mime.as_deref(), size).await?;
        let cut_off = || HostError::new("invalid_request", "The upload was cut off.");
        let mut body = body.into_data_stream();
        while let Some(piece) = tokio::time::timeout(QUIET, body.next())
            .await
            .map_err(|_| cut_off())?
        {
            upload.write(&piece.map_err(|_| cut_off())?).await?;
        }
        upload.finish(&session).await
    };
    match received.await {
        Ok(a) => Json(a.to_session_file()).into_response(),
        Err(e) => refusal(e),
    }
}

async fn take_back(
    State(state): State<Arc<AppState>>,
    ctx: Ctx,
    Path((id, attachment)): Path<(String, String)>,
) -> Response {
    if let Err(res) = authorize(&state, &ctx, &Method::DELETE, &id).await {
        return res;
    }
    let ctx = ctx.as_ref().map(|Extension(c)| c);
    let removed = async {
        let session = open_for(&state, ctx, &id).await?;
        session.remove_attachment(&attachment).await
    };
    match removed.await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => refusal(e),
    }
}

#[derive(Deserialize)]
struct ReadQuery {
    /// `1`: show it rather than save it, for types that are safe to.
    inline: Option<String>,
}

async fn read(
    State(state): State<Arc<AppState>>,
    ctx: Ctx,
    Path((id, attachment)): Path<(String, String)>,
    Query(q): Query<ReadQuery>,
) -> Response {
    if let Err(res) = authorize(&state, &ctx, &Method::GET, &id).await {
        return res;
    }
    let ctx = ctx.as_ref().map(|Extension(c)| c);
    let found = async {
        let session = open_for(&state, ctx, &id).await?;
        session.attachment(&attachment, ctx.is_some_and(|c| c.share.is_some()))
    };
    let a: files::Attachment = match found.await {
        Ok(a) => a,
        Err(e) => return refusal(e),
    };
    let gone = || refusal(HostError::new("not_found", "That file is no longer here."));
    let Ok(file) = tokio::fs::File::open(&a.path).await else {
        return gone();
    };
    let Ok(meta) = file.metadata().await else {
        return gone();
    };
    let kind = served_type(&a.mime, q.inline.as_deref() == Some("1"));
    file_response(file, meta.len(), &a.name, kind)
}
