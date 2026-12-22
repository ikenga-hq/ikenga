//! `GET /iyke/changes[?project=<id>]`: what changed in a project's work tree,
//! what is ticked for the next commit, and who changed it where known.
//!
//! Reading only. Agents reach this bridge, and staging, committing and
//! reverting are the person's: no route for them belongs here
//! (`shared::changes::tests` checks that none appears).

use std::sync::Arc;

use axum::{extract::Query, http::StatusCode, Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::commands::db::PaDb;
use crate::server::shared::changes;
use crate::server::shared::projects::{get_active_project_id, get_project};

#[derive(Debug, Deserialize)]
pub struct ChangesQuery {
    /// A project id; the active project without it.
    pub project: Option<String>,
}

pub async fn get_changes(
    Extension(app): Extension<AppHandle>,
    Extension(db): Extension<Arc<PaDb>>,
    Query(q): Query<ChangesQuery>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let failed = |e: String| (StatusCode::INTERNAL_SERVER_ERROR, e);
    let pool = db.ensure_pool().await.map_err(failed)?;
    let id = match q.project {
        Some(id) => id,
        None => get_active_project_id(&pool).await.map_err(failed)?,
    };
    let root = get_project(&pool, &id)
        .await
        .map_err(failed)?
        .and_then(|p| p.root_path)
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("no folder for project `{id}`"),
            )
        })?;
    let place = crate::commands::changes::place(&app, &db, &root)
        .await
        .map_err(failed)?;
    let view = changes::view(&place).await.map_err(failed)?;
    Ok(Json(
        json!({ "project": id, "root": root, "changes": view }),
    ))
}
