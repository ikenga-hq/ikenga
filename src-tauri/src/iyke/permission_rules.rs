//! `GET /iyke/permissions` — what Settings › Permissions shows about Claude
//! Code: whether requests are answered from Ikenga, and which rules never ask
//! or always refuse, file by file.
//!
//! Query: `?projectId=<id>`; without it, the open project.
//! Response: `{ projectId, answerFromIkenga, files: [{ file, path, exists,
//! problem, allow, deny }] }`. A file with a `problem` lists no rules because
//! they are unknown, not because there are none.
//!
//! Read-only: a rule lets every later session act without asking, so changing
//! one is a person's to do, in Settings (the same stance as
//! `iyke::permissions_audit` and `iyke::notifications`).

use std::sync::Arc;

use axum::{extract::Query, http::StatusCode, Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::commands::db::PaDb;
use crate::server::shared::claude_store::{permission_rules_read_in, Vault};
use crate::server::shared::hook_settings::{answers_from_ikenga, ANSWER_KEY};
use crate::server::shared::projects::get_active_project_id;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsParams {
    pub project_id: Option<String>,
}

fn failed(e: impl ToString) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}

pub async fn get_permissions(
    Extension(db): Extension<Arc<PaDb>>,
    Query(params): Query<PermissionsParams>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let pool = db.ensure_pool().await.map_err(failed)?;
    let project_id = match params.project_id {
        Some(id) => id,
        None => get_active_project_id(&pool).await.map_err(failed)?,
    };
    let setting: Option<(String,)> = sqlx::query_as("SELECT value FROM settings_kv WHERE key = ?")
        .bind(ANSWER_KEY)
        .fetch_optional(&pool)
        .await
        .map_err(failed)?;
    let rules = permission_rules_read_in(&Vault::desktop(), &db, Some(project_id.clone()))
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!({
        "projectId": project_id,
        "answerFromIkenga": answers_from_ikenga(setting.as_ref().map(|s| s.0.as_str())),
        "files": rules.files,
    })))
}
