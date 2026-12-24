//! Tauri command surface for the per-pkg child-webview kernel.
//!
//! Thin wrappers around `pkg::webview::WebviewPanesRegistry` methods. Each
//! command takes a `keep_awake::InflightGuard` at the top so the macOS App-Nap
//! and Windows WebView2 visibility mitigations are in effect for the duration
//! of the call (defensive — Linux is a no-op).
//!
//! Parameters use camelCase across the IPC boundary (FE consumes via
//! `pkgWebviewCreate / Destroy / Navigate / SetRect` in `tauri-cmd.ts`).
//! `eval` is intentionally NOT exposed to the frontend — only the kernel
//! and pkg-MCP servers ever drive it; FE-side use would defeat the whole
//! sandboxing model.
//!
//! ## Threading
//!
//! Each command wraps its kernel call in `pkg::webview::run_on_main` so the
//! synchronous `WebviewWindowBuilder::build()` / `Webview::eval()` /
//! `set_position` calls posted to the GTK / NSApplication main loop don't
//! hang. Phase 3c (`plans/shell/2026-05-13-pkg-browser-phase-3c-report.md`)
//! walks through the original diagnosis — async Tauri commands run on tokio
//! workers, same as axum handlers, so both surfaces need the hop.

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::commands::db::PaDb;
use crate::pkg::keep_awake;
use crate::pkg::sign_in::{can_choose, Choice, SignIns, Wait};
use crate::pkg::trust;
use crate::pkg::webview::{emit_if_origin_blocked, run_on_main, PaneRect, WebviewPanesRegistry};

pub struct WebviewPanesState(pub Arc<WebviewPanesRegistry>);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PkgWebviewCreateResult {
    /// Opaque kernel-assigned label for the webview (`pkg-<slug>-<pane>`).
    /// FE doesn't need this for normal operation; surfaced for debugging.
    /// Null when it wasn't created, see `waits`.
    pub webview_label: Option<String>,
    /// What the person has to answer first (`pkg_webview_sign_in_answer`).
    pub waits: Option<Wait>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInChoice {
    pub choice: Choice,
    /// False where signing out by itself isn't offered.
    pub can_choose: bool,
}

/// The one a page uses that names none.
const DEFAULT: &str = "default";

fn data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// Off the main thread: it reads and deletes files, and may wait for them.
async fn with_sign_ins<R: Send + 'static>(
    app: &AppHandle,
    state: &State<'_, WebviewPanesState>,
    f: impl FnOnce(&SignIns, &std::path::Path) -> R + Send + 'static,
) -> Result<R, String> {
    let (panes, base) = (state.0.clone(), data_dir(app)?);
    tauri::async_runtime::spawn_blocking(move || f(&panes.sign_ins, &base))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pkg_webview_sign_in(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
) -> Result<SignInChoice, String> {
    let choice = with_sign_ins(&app, &state, move |s, base| s.choice(base, &pkg_id, DEFAULT));
    Ok(SignInChoice {
        choice: choice.await?.map_err(|e| format!("{e:#}"))?,
        can_choose: can_choose(),
    })
}

#[tauri::command]
pub async fn pkg_webview_sign_in_choose(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    choice: Choice,
) -> Result<(), String> {
    with_sign_ins(&app, &state, move |s, base| {
        s.choose(base, &pkg_id, DEFAULT, choice)
    })
    .await?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn pkg_webview_sign_in_start_over(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
) -> Result<(), String> {
    with_sign_ins(&app, &state, |s, base| s.start_over(base))
        .await?
        .map_err(|e| format!("{e:#}"))
}

/// The answer to a page that `waits`: stay signed in, or start signed out.
#[tauri::command]
pub async fn pkg_webview_sign_in_answer(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    stay: bool,
) -> Result<(), String> {
    with_sign_ins(&app, &state, move |s, base| {
        s.answer(base, &pkg_id, DEFAULT, stay)
    })
    .await?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pkg_webview_create(
    app: AppHandle,
    // The window that invoked this command — the pane parents to it, not the
    // literal "main" (multi-window: WP-04). "main" for the normal shell, a
    // detached label when a Flavor C/B window mounts a pkg pane.
    calling_window: WebviewWindow,
    state: State<'_, WebviewPanesState>,
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    pane_id: String,
    url: String,
    rect: PaneRect,
    partition: Option<String>,
) -> Result<PkgWebviewCreateResult, String> {
    let _guard = keep_awake::acquire("ikenga pkg_webview_create");
    // WP-45: re-seed the user's "Allow host…" grants before the origin check
    // so they survive a restart. Best-effort — a DB miss only means the
    // declared list is enforced on its own, which is the pre-WP-45 behaviour.
    match db.ensure_pool().await {
        Ok(pool) => match trust::webview_origin_grants(&pool, &pkg_id).await {
            Ok(origins) => state.0.seed_granted_origins(&pkg_id, origins),
            Err(e) => log::warn!("[pkg_webview] `{pkg_id}` read origin grants failed: {e:#}"),
        },
        Err(e) => log::warn!("[pkg_webview] `{pkg_id}` origin grants: no db pool: {e}"),
    }
    let jar = (
        pkg_id.clone(),
        partition.clone().unwrap_or_else(|| DEFAULT.to_string()),
    );
    let waits = with_sign_ins(&app, &state, move |s, base| {
        s.before_page(base, &jar.0, &jar.1)
    });
    if let Some(waits) = waits.await? {
        return Ok(PkgWebviewCreateResult {
            webview_label: None,
            waits: Some(waits),
        });
    }
    let panes = state.0.clone();
    let app_for_main = app.clone();
    let parent_label = calling_window.label().to_string();
    // WP-45: kept for the `pkg://navigation-blocked` broadcast below; the
    // originals move into the main-thread closure.
    let (pkg_id_evt, pane_id_evt) = (pkg_id.clone(), pane_id.clone());
    let webview_label = run_on_main(&app, move || {
        panes.create(
            &app_for_main,
            &pkg_id,
            &pane_id,
            &url,
            rect,
            partition.as_deref(),
            &parent_label,
        )
    })
    .await
    .map_err(|e| {
        emit_if_origin_blocked(&app, &pkg_id_evt, &pane_id_evt, &e);
        format!("{e:#}")
    })?;
    Ok(PkgWebviewCreateResult {
        webview_label: Some(webview_label),
        waits: None,
    })
}

#[tauri::command]
pub async fn pkg_webview_destroy(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    pane_id: String,
) -> Result<(), String> {
    // No keep-awake on destroy — teardown should never need to inhibit App Nap.
    let panes = state.0.clone();
    run_on_main(&app, move || panes.destroy(&pkg_id, &pane_id))
        .await
        .map_err(|e| format!("{e:#}"))
}

/// WP-45 D-08 `pkg-blocked` → "Allow host…": grant `pkg_id`'s child
/// webviews one extra origin beyond its declared
/// `capabilities.webview.allowed_origins`. `origin` may be a full URL; it is
/// normalized to its `http(s)` origin, persisted as a
/// `trust::WEBVIEW_ORIGIN_SCOPE_KIND` row and applied to the live registry,
/// so the next create/navigate to that origin passes. Returns the normalized
/// origin. Additive only — nothing is revoked and the manifest is untouched.
#[tauri::command]
pub async fn pkg_webview_allow_origin(
    state: State<'_, WebviewPanesState>,
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    origin: String,
) -> Result<String, String> {
    // Validate against the live registry first so a bad origin or a pkg
    // without child webviews never writes a row.
    let normalized = state
        .0
        .grant_origin(&pkg_id, &origin)
        .map_err(|e| format!("{e:#}"))?;
    let pool = db.ensure_pool().await?;
    trust::record_webview_origin_grant(&pool, &pkg_id, &normalized)
        .await
        .map_err(|e| format!("persist origin grant: {e:#}"))?;
    log::info!("[pkg_webview] `{pkg_id}` user-allowed origin {normalized}");
    Ok(normalized)
}

#[tauri::command]
pub async fn pkg_webview_navigate(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    pane_id: String,
    url: String,
) -> Result<(), String> {
    let _guard = keep_awake::acquire("ikenga pkg_webview_navigate");
    let panes = state.0.clone();
    let (pkg_id_evt, pane_id_evt) = (pkg_id.clone(), pane_id.clone());
    run_on_main(&app, move || panes.navigate(&pkg_id, &pane_id, &url))
        .await
        .map_err(|e| {
            emit_if_origin_blocked(&app, &pkg_id_evt, &pane_id_evt, &e);
            format!("{e:#}")
        })
}

#[tauri::command]
pub async fn pkg_webview_set_rect(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    pane_id: String,
    rect: PaneRect,
) -> Result<(), String> {
    // No keep-awake on rect changes — typically fired during resize, which
    // by definition means the window is in focus.
    let panes = state.0.clone();
    run_on_main(&app, move || panes.set_rect(&pkg_id, &pane_id, rect))
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn pkg_webview_clear_session(
    app: AppHandle,
    state: State<'_, WebviewPanesState>,
    pkg_id: String,
    pane_id: String,
) -> Result<(), String> {
    let panes = state.0.clone();
    let base = data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if panes.sign_ins.sign_out_unopened(&base, &pkg_id, DEFAULT)? {
            return Ok(());
        }
        panes.clear_session(&pkg_id, &pane_id)
    })
        .await
        .map_err(|e| format!("{e}"))?
        .map_err(|e| format!("{e:#}"))
}
