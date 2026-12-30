//! Spending in the desktop app: the three commands, each a call to the local
//! daemon, which has the store (`access::spending`), and the task that carries
//! what this app's own engines cost to it.
//!
//! **Without the daemon** there is no store and there are no limits, so
//! everything goes ahead and nothing is kept. If a limit was in force when the
//! daemon was last heard from, conversations wait instead until it answers
//! again. A file in the app's folder remembers that across starts.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Notify;

use super::access::proxy;
use crate::commands::db::PaDb;
use crate::pty::daemon_client::DaemonState;
use crate::server::shared::spending::{self, Outcome, Spending, CHANGED_EVENT, LOOK_AGAIN};

type Daemon<'a> = State<'a, Arc<DaemonState>>;

/// A limit or an answer was just given here: don't wait for the next look.
static NOW: Notify = Notify::const_new();

#[tauri::command(rename_all = "snake_case")]
pub async fn spending_overview(
    app: AppHandle,
    daemon: Daemon<'_>,
    month: Option<String>,
) -> Result<Value, String> {
    proxy(
        &app,
        &daemon,
        "spending_overview",
        json!({ "month": month }),
    )
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn spending_set_limit(
    app: AppHandle,
    daemon: Daemon<'_>,
    scope: String,
    subject_id: Option<String>,
    limit: Value,
) -> Result<(), String> {
    let args = json!({ "scope": scope, "subject_id": subject_id, "limit": limit });
    proxy(&app, &daemon, "spending_set_limit", args).await?;
    changed(&app);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn spending_answer(
    app: AppHandle,
    daemon: Daemon<'_>,
    request_id: String,
    decision: Value,
) -> Result<(), String> {
    let args = json!({ "request_id": request_id, "decision": decision });
    proxy(&app, &daemon, "spending_answer", args).await?;
    changed(&app);
    Ok(())
}

fn changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, json!({}));
    NOW.notify_one();
}

fn remembered(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join("spending-limited"))
}

/// Before anything in the app runs an engine.
pub fn install(app: &AppHandle) {
    let spending = Arc::new(Spending::default());
    spending.assume_limited(remembered(app).is_some_and(|f| f.exists()));
    spending::install(spending);
}

/// Once the daemon is known.
pub fn carry(app: &AppHandle) {
    let Some(spending) = spending::here() else {
        return;
    };
    let app = app.clone();
    let daemon = app.state::<Arc<DaemonState>>().inner().clone();
    if spending.limited() == Some(true) {
        NOW.notify_one();
    }
    tauri::async_runtime::spawn(async move {
        loop {
            let (batch, asked) = tokio::select! {
                b = spending.take(LOOK_AGAIN) => (b, false),
                _ = NOW.notified() => (spending.take(Duration::ZERO).await, true),
            };
            // With nothing to say and no limit, the daemon can sleep.
            if batch.messages.is_empty()
                && !asked
                && !spending.holds_shares()
                && spending.limited() != Some(true)
            {
                continue;
            }
            let sent = batch.messages.len();
            let reply = proxy(&app, &daemon, "spending_sync", json!({ "batch": batch })).await;
            let outcome = reply.and_then(|v| {
                serde_json::from_value::<Outcome>(v).map_err(|e| format!("internal: {e}"))
            });
            match outcome {
                Ok(outcome) => {
                    if let Some(limited) = outcome.limited {
                        remember(&app, limited);
                    }
                    let stuck = outcome.done.len() < sent;
                    let moved = outcome.changed;
                    let notices = spending.deliver(outcome);
                    let db = app.try_state::<Arc<PaDb>>().map(|db| db.inner().clone());
                    if let Some(db) = db {
                        spending::show(&db, notices).await;
                    }
                    if moved {
                        let _ = app.emit(CHANGED_EVENT, json!({}));
                    }
                    if stuck {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                }
                Err(e)
                    if e.starts_with("store_unavailable") && spending.limited() != Some(true) =>
                {
                    spending.nothing_kept();
                }
                Err(e) => {
                    tracing::warn!("spending: {e}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    });
}

fn remember(app: &AppHandle, limited: bool) {
    let Some(file) = remembered(app) else { return };
    if file.exists() == limited {
        return;
    }
    let done = if limited {
        std::fs::write(&file, b"")
    } else {
        std::fs::remove_file(&file)
    };
    if let Err(e) = done {
        tracing::warn!("spending: {}: {e}", file.display());
    }
}
