//! HTTP handlers for the Iyke server.
//!
//! Read side: `GET /iyke/state` returns the shell snapshot the FE has
//! pushed via `iyke_set_shell`.
//!
//! Write side (Phase 11 Day 2/3): `POST /iyke/{go,mode,open,split,focus,close}`
//! validate their bodies and emit a typed Tauri event. A FE listener
//! mounted in `<Workspace />` translates events into `usePaneStore` /
//! `useShellStore` mutations. Handlers return 200 immediately — think
//! "command accepted" rather than "command executed". Empirical latency
//! is sub-frame, so callers don't notice.

use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Json as JsonBody, Query},
    http::StatusCode,
    Extension, Json,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, LogicalSize, Manager};

use super::rpc;
use super::state::{IykeState, LogEntry, NetworkEntry};
use super::IykeRpc;
use crate::commands::chi::{
    chi_cancel, chi_list, chi_resume, chi_run, chi_status, ChiCache, ChiRunOpts, ChiRuntime,
};
use crate::commands::db::PaDb;
use crate::pty::PtyManager;

const DOM_TIMEOUT: Duration = Duration::from_secs(5);
const QUERY_CACHE_TIMEOUT: Duration = Duration::from_secs(5);
const WAIT_TIMEOUT_DEFAULT_MS: u64 = 10_000;
const WAIT_TIMEOUT_MAX_MS: u64 = 60_000;
const CLICK_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

// --- types shared with the IykeRpc bundle ---------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomResult {
    /// Plaintext snapshot in Playwright-style accessibility tree format.
    pub text: String,
    /// Same tree as structured JSON (array of { role, name, ref, value, children }).
    pub json: Value,
    /// Snapshot generation. FE bumps it each time so callers can detect
    /// stale refs. Echoed in click/type/key responses.
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalReadResult {
    pub text: String,
    pub bytes_available: usize,
    pub bytes_returned: usize,
    pub session_id: Option<String>,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub pty_id: Option<String>,
    #[serde(default)]
    pub start_offset: u64,
    #[serde(default)]
    pub end_offset: u64,
    #[serde(default)]
    pub available_start_offset: u64,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub exited: bool,
    #[serde(default)]
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryCacheResult {
    /// Array of { queryKey, status, dataUpdatedAt, errorUpdatedAt, fetchStatus,
    ///            isStale, error?, dataPreview? }.
    pub entries: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitResult {
    pub satisfied: bool,
    pub elapsed_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// What closing a pane did, for whoever asked.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloseResult {
    /// The pane is closed. Not so for the last one, or one that isn't there.
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Out of sight and still running, ready to be opened again.
    pub still_running: Vec<ClosedTerminal>,
    /// Shells that were at their prompt.
    pub ended: Vec<ClosedTerminal>,
    /// Files whose unsaved edits are kept for when they are opened again.
    pub unsaved: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClosedTerminal {
    pub terminal_id: String,
    pub name: String,
}

/// FE → host result for a click/type/key round-trip: did the FE resolve the
/// target (ref / selector / text) to a live element and action it? Carried on
/// the shared `IykeRpc::action` channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionResult {
    pub matched: bool,
    /// Why it wasn't done although it was found.
    #[serde(default)]
    pub error: Option<String>,
}

/// HTTP response for the click/type/key endpoints. Mirrors the iframe bridge's
/// `doClick` contract: `ok:true` when an element was matched and actioned,
/// otherwise `ok:false` with a human error. HTTP stays 200 either way — a
/// missed target is a well-formed request that found nothing, not a fault.
#[derive(Serialize)]
pub struct ActionResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct StateResponse {
    pub schema_version: u32,
    pub app: AppInfo,
    pub shell: ShellInfo,
    pub terminals: Vec<crate::pty::TerminalDescriptor>,
    pub windows: Vec<super::terminal::IykeWindowInfo>,
}

#[derive(Serialize)]
pub struct AppInfo {
    pub pid: u32,
    pub started_at_unix_ms: u128,
    pub identifier: &'static str,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ShellInfo {
    pub mode: Option<String>,
    pub route: Option<String>,
    /// Phase 12: opaque pane-tree blob pushed by the FE. `null` when the
    /// FE hasn't pushed anything yet. See
    /// `ikenga-desktop/src/lib/iyke/use-iyke-shell-sync.ts` for the
    /// schema (`{ leaves: [...], tree }`).
    pub panes: Option<Value>,
    /// Sidebar collapsed state, mirrored from `shell-store`. `null` until the
    /// FE has pushed once. Present so `/iyke/sidebar` is observable and not
    /// just actuate-only.
    pub sidebar_collapsed: Option<bool>,
    /// WP-21: the shell store's derived `activeProject` (G-STATE §2), pushed
    /// by `use-iyke-shell-sync.ts` through `iyke_set_frame`. `null` until the
    /// FE has pushed once. Additive — `schema_version` stays 1.
    #[serde(default)]
    pub active_project: Option<ActiveProjectInfo>,
    /// WP-21: bridge API level of this shell ([`BRIDGE_API`]). Set by Rust,
    /// never pushed by the FE, so a CLI can tell a too-old shell from a
    /// too-new CLI. Absent (deserializes as `0`) on shells that predate it.
    #[serde(default)]
    pub bridge_api: u32,
}

/// Bridge API level served in `ShellInfo.bridge_api`. Bump when a route or
/// field a CLI depends on is added, so `iyke` can say "this shell needs a
/// newer iyke" / "this iyke needs a newer shell" instead of failing on an
/// unknown route.
///
/// - `1` (implicit — the field was absent): everything before WP-21.
/// - `2`: `shell.active_project`, `shell.bridge_api`, `GET /iyke/keys`.
/// - `3`: `GET /iyke/ngwa/snapshot`, `GET /iyke/explorer/sections` (WP-28
///   follow-up — the WP-21b client surface).
/// - `4`: `GET /iyke/keys` gains `?search=`; `GET /iyke/actions`,
///   `GET /iyke/menus/:id`, `POST /iyke/actions/set`,
///   `POST /iyke/actions/import`, `POST /iyke/keys/set`,
///   `GET /iyke/keys/resolve` (WP-62 — `actions_routes.rs`).
/// - `5`: Chi seats — `GET /iyke/seats/list`, `GET /iyke/seats/get`,
///   `POST /iyke/seats/{create,resume,fill,clear,send,release}` (WP-70,
///   G-SEATS §7.2 — `seat_routes.rs`).
/// - `6`: `GET /iyke/fs-roots`, `POST /iyke/fs-roots/add` (the fs allowlist;
///   an add the list doesn't cover asks the user — `fs_roots_routes.rs`).
pub const BRIDGE_API: u32 = 6;

/// WP-21: mirror of the FE `ActiveProject` (`src/lib/shell/shell-store.ts`).
/// Field names are the FE's own snake_case, so the push needs no mapping.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActiveProjectInfo {
    pub id: String,
    /// `null` for the path-less `default` project row.
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub extra_roots: Vec<String>,
}

/// WP-21: one keymap registry row as served by `GET /iyke/keys` — the
/// registry's `{command, key, when, source}` plus its human `label` and the
/// FE-resolved `key_label` (`⌘K` on macOS, `Ctrl+K` elsewhere).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeymapEntryInfo {
    pub command: String,
    pub key: String,
    pub when: String,
    pub source: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub key_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_only: Option<String>,
    /// WP-62 (DEC-65): `"held"` for a project rule an untrusted project's
    /// `keybindings.json` asked for — it fires nothing until trusted. Absent
    /// on working rows. Without these two fields serde would drop them and
    /// `iyke keys list` would show a held rule as a working binding.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The trust state holding a `held` row (`untrusted`, `changed`, `unknown`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust: Option<String>,
}

/// WP-28: one `GET /iyke/explorer/sections` row — mirrors the FE store's
/// `ExplorerSectionState` (`src/lib/shell/shell-store.ts`):
/// `{ id, source, order, collapsed }`. `id` is a builtin section id or the
/// pkg-qualified `${pkg_id}:${section_id}` (G-STATE §1); `source` is
/// `"shell"` or the contributing pkg id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExplorerSectionInfo {
    pub id: String,
    pub source: String,
    /// Integer, ascending; built-ins occupy 0..n by default.
    pub order: i64,
    pub collapsed: bool,
}

/// WP-21: FE-pushed frame state that `IykeState`'s `ShellSnapshot` doesn't
/// carry — the active project, the keymap registry, and (WP-28) the
/// Explorer section layout. Held here rather than on `IykeState` so the
/// push is one new command, not a widening of `iyke_set_shell`.
/// Partial-update semantics like `set_shell`: a `None` field leaves the
/// stored value untouched.
#[derive(Debug, Default)]
pub struct FrameMirror {
    active_project: tokio::sync::RwLock<Option<ActiveProjectInfo>>,
    keymap: tokio::sync::RwLock<Option<Vec<KeymapEntryInfo>>>,
    explorer_sections: tokio::sync::RwLock<Option<Vec<ExplorerSectionInfo>>>,
}

impl FrameMirror {
    pub async fn set(
        &self,
        active_project: Option<ActiveProjectInfo>,
        keymap: Option<Vec<KeymapEntryInfo>>,
        explorer_sections: Option<Vec<ExplorerSectionInfo>>,
    ) {
        if active_project.is_some() {
            *self.active_project.write().await = active_project;
        }
        if keymap.is_some() {
            *self.keymap.write().await = keymap;
        }
        if explorer_sections.is_some() {
            *self.explorer_sections.write().await = explorer_sections;
        }
    }

    pub async fn active_project(&self) -> Option<ActiveProjectInfo> {
        self.active_project.read().await.clone()
    }

    pub async fn keymap(&self) -> Option<Vec<KeymapEntryInfo>> {
        self.keymap.read().await.clone()
    }

    pub async fn explorer_sections(&self) -> Option<Vec<ExplorerSectionInfo>> {
        self.explorer_sections.read().await.clone()
    }
}

/// Process-wide mirror shared by the `iyke_set_frame` command and the HTTP
/// handlers (one shell process, one bridge).
pub fn frame_mirror() -> &'static FrameMirror {
    static MIRROR: std::sync::OnceLock<FrameMirror> = std::sync::OnceLock::new();
    MIRROR.get_or_init(FrameMirror::default)
}

/// WP-21: FE → Rust push of the frame state `iyke_set_shell` doesn't carry.
/// `use-iyke-shell-sync.ts` sends `activeProject` whenever the store's
/// derived `activeProject` changes, `keymap` once at boot, and (WP-28)
/// `explorerSections` whenever the Explorer layout changes.
#[tauri::command]
pub async fn iyke_set_frame(
    active_project: Option<ActiveProjectInfo>,
    keymap: Option<Vec<KeymapEntryInfo>>,
    explorer_sections: Option<Vec<ExplorerSectionInfo>>,
) -> Result<(), String> {
    frame_mirror()
        .set(active_project, keymap, explorer_sections)
        .await;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct KeysResponse {
    pub schema_version: u32,
    pub count: usize,
    pub entries: Vec<KeymapEntryInfo>,
}

/// `GET /iyke/keys?search=` query params. WP-62's `iyke keys list --search`.
#[derive(Debug, Deserialize)]
pub struct KeysQuery {
    #[serde(default)]
    pub search: Option<String>,
}

/// `GET /iyke/keys` body, split out so tests can drive a fresh mirror.
/// `search`, when present, is a case-insensitive substring filter across
/// `command`, `key`, `when` and `label` — the same fields D-06's Keys tab
/// search box matches (`actions.html`'s `renderKeys` row filter).
async fn keys_response(
    mirror: &FrameMirror,
    search: Option<&str>,
) -> Result<Json<KeysResponse>, (StatusCode, String)> {
    match mirror.keymap().await {
        Some(entries) => {
            let filtered = match search {
                Some(q) if !q.is_empty() => {
                    let q = q.to_ascii_lowercase();
                    entries
                        .into_iter()
                        .filter(|e| {
                            e.command.to_ascii_lowercase().contains(&q)
                                || e.key.to_ascii_lowercase().contains(&q)
                                || e.when.to_ascii_lowercase().contains(&q)
                                || e.label.to_ascii_lowercase().contains(&q)
                        })
                        .collect()
                }
                _ => entries,
            };
            Ok(Json(KeysResponse {
                schema_version: 1,
                count: filtered.len(),
                entries: filtered,
            }))
        }
        None => Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "keymap not pushed yet: the shell frontend publishes its keymap registry at boot \
             (use-iyke-shell-sync); retry once the workspace has mounted"
                .to_string(),
        )),
    }
}

/// `GET /iyke/keys` — the last keymap registry the FE pushed, optionally
/// filtered by `?search=`. 503 until the first push.
pub async fn get_keys(Query(q): Query<KeysQuery>) -> Result<Json<KeysResponse>, (StatusCode, String)> {
    keys_response(frame_mirror(), q.search.as_deref()).await
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExplorerSectionsResponse {
    pub schema_version: u32,
    pub count: usize,
    /// The FE store's `explorerSections[]` verbatim —
    /// `{ id, source, order, collapsed }` (G-STATE §1).
    pub sections: Vec<ExplorerSectionInfo>,
}

/// `GET /iyke/explorer/sections` body, split out so tests can drive a fresh
/// mirror (the process-wide `frame_mirror()` can't be un-set between tests).
async fn explorer_sections_response(
    mirror: &FrameMirror,
) -> Result<Json<ExplorerSectionsResponse>, (StatusCode, String)> {
    match mirror.explorer_sections().await {
        Some(sections) => Ok(Json(ExplorerSectionsResponse {
            schema_version: 1,
            count: sections.len(),
            sections,
        })),
        None => Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "explorer sections not pushed yet: the shell frontend publishes its \
             explorerSections at workspace mount (use-iyke-shell-sync); retry \
             once the workspace has mounted"
                .to_string(),
        )),
    }
}

/// `GET /iyke/explorer/sections` — the current Explorer section layout the FE
/// store holds, pushed through `iyke_set_frame`. 503 until the first push.
/// (WP-28 — the WP-21b client reads this to reason about section state.)
pub async fn get_explorer_sections(
) -> Result<Json<ExplorerSectionsResponse>, (StatusCode, String)> {
    explorer_sections_response(frame_mirror()).await
}

/// `GET /iyke/ngwa/snapshot` — the identical `NgwaSnapshot` the
/// `ngwa_snapshot` Tauri command returns: both call
/// `commands::ngwa::ngwa_snapshot_inner`, so the route can never drift from
/// the command. A cold first call blocks on the `~/.claude/projects`
/// transcript scan — WP-21b clients budget 130s for it.
pub async fn get_ngwa_snapshot(
    Extension(app): Extension<AppHandle>,
    Extension(db): Extension<Arc<PaDb>>,
) -> Result<Json<crate::commands::ngwa::NgwaSnapshot>, (StatusCode, String)> {
    let kernel = app.state::<crate::commands::pkg::KernelState>();
    let app_data_dir = app.path().app_data_dir().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("resolve app_data_dir: {e}"),
        )
    })?;
    let status = crate::commands::ngwa::kernel_status_off_runtime(kernel.0.clone())
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    crate::commands::ngwa::ngwa_snapshot_inner(
        status,
        &db,
        &app_data_dir,
        crate::transcript::usage::claude_projects_dir(),
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

pub async fn get_state(
    Extension(state): Extension<Arc<IykeState>>,
    Extension(app): Extension<AppHandle>,
    Extension(pty_manager): Extension<Arc<PtyManager>>,
) -> Json<StateResponse> {
    let shell = state.snapshot().await;
    let active_project = frame_mirror().active_project().await;
    let registry = app.state::<crate::window::registry::WindowRegistry>();
    let mut windows = vec![super::terminal::IykeWindowInfo::from_descriptor(
        crate::window::descriptor::WindowDescriptor {
            label: "main".to_string(),
            kind: crate::window::descriptor::WindowKind::Primary,
            surface_set: Vec::new(),
            project_id: None,
            layout_key: "main".to_string(),
        },
        shell.panes.clone(),
    )];
    let detached_windows = registry.list_live(&app);
    windows.extend(
        detached_windows
            .iter()
            .cloned()
            .map(|descriptor| super::terminal::IykeWindowInfo::from_descriptor(descriptor, None)),
    );
    let mut terminals = pty_manager.list_terminals();
    super::terminal::enrich_terminals(&mut terminals, shell.panes.as_ref(), &detached_windows);
    Json(StateResponse {
        schema_version: 1,
        app: AppInfo {
            pid: state.pid(),
            started_at_unix_ms: state.started_at_unix_ms(),
            identifier: "app.ikenga",
        },
        shell: ShellInfo {
            mode: shell.mode,
            route: shell.route,
            panes: shell.panes,
            sidebar_collapsed: shell.sidebar_collapsed,
            active_project,
            bridge_api: BRIDGE_API,
        },
        terminals,
        windows,
    })
}

#[derive(Serialize)]
pub struct OkResponse {
    pub ok: bool,
}

fn ok() -> Json<OkResponse> {
    Json(OkResponse { ok: true })
}

// --- write-side bodies ----------------------------------------------------

#[derive(Deserialize)]
pub struct GoBody {
    pub path: String,
}

#[derive(Deserialize)]
pub struct ModeBody {
    pub mode: String,
}

#[derive(Deserialize)]
pub struct SplitBody {
    pub direction: String,
    #[serde(default)]
    pub pane_id: Option<String>,
}

#[derive(Deserialize)]
pub struct FocusBody {
    #[serde(default)]
    pub pane_id: Option<String>,
    #[serde(default)]
    pub index: Option<u32>,
}

#[derive(Deserialize)]
pub struct CloseBody {
    #[serde(default)]
    pub pane_id: Option<String>,
}

/// Window resize. Either supply `width` + `height` (logical pixels) for an
/// explicit size, or `preset` for a window-manager state change.
#[derive(Deserialize)]
pub struct ResizeBody {
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    /// One of: maximize, unmaximize, fullscreen, unfullscreen, minimize.
    #[serde(default)]
    pub preset: Option<String>,
}

// --- handlers -------------------------------------------------------------

pub async fn post_go(
    Extension(app): Extension<AppHandle>,
    Extension(state): Extension<Arc<IykeState>>,
    JsonBody(body): JsonBody<GoBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if !body.path.starts_with('/') {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("path must start with '/', got {:?}", body.path),
        ));
    }
    // Update the Rust mirror eagerly so a follow-up GET /iyke/state sees
    // the new route even if the FE listener hasn't run yet.
    state
        .set_shell(None, Some(body.path.clone()), None, None)
        .await;
    emit(&app, "iyke:go", serde_json::json!({ "path": body.path }))?;
    Ok(ok())
}

pub async fn post_mode(
    Extension(app): Extension<AppHandle>,
    Extension(state): Extension<Arc<IykeState>>,
    JsonBody(body): JsonBody<ModeBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if !is_valid_mode(&body.mode) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("invalid mode: {:?}", body.mode),
        ));
    }
    state
        .set_shell(Some(body.mode.clone()), None, None, None)
        .await;
    emit(&app, "iyke:mode", serde_json::json!({ "mode": body.mode }))?;
    Ok(ok())
}

#[derive(Deserialize)]
pub struct SidebarBody {
    /// `"toggle"` (default) | `"open"` | `"close"`.
    #[serde(default)]
    pub action: Option<String>,
}

/// `/iyke/sidebar` — collapse/expand the sidebar, the same state the ⌘B
/// shortcut and an activity-bar re-click drive.
///
/// Unlike `/iyke/mode`, the Rust mirror is NOT updated eagerly here: for
/// `toggle` the resulting value depends on the FE's current state, which
/// Rust doesn't own. Writing a guess would make `/iyke/state` briefly
/// disagree with the UI, and a caller polling right after a toggle would
/// read the wrong value. The FE pushes the true value back through
/// `iyke_set_shell` as soon as the store updates.
pub async fn post_sidebar(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<SidebarBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    let action = body.action.as_deref().unwrap_or("toggle");
    if !matches!(action, "toggle" | "open" | "close") {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("invalid action: {action:?} (expected toggle | open | close)"),
        ));
    }
    emit(
        &app,
        "iyke:sidebar",
        serde_json::json!({ "action": action }),
    )?;
    Ok(ok())
}

/// `/iyke/open` accepts a free-form body to keep the wire surface small.
/// The FE listener does the actual validation against its `PaneView`
/// union — that way new view kinds can land FE-only without touching
/// the Rust side. We only sanity-check that `kind` is one we recognize.
pub async fn post_open(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<Value>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "missing field: kind".into()))?;
    // `artifact-grid` is accepted as a wire-protocol alias for the unified
    // `artifact-studio` at grid density. New iyke skills emit
    // `artifact-studio` with an explicit `density` field; the FE listener
    // collapses both to the unified shape.
    if !matches!(
        kind,
        "route"
            | "terminal"
            | "chat"
            | "artifact"
            | "artifact-grid"
            | "artifact-studio"
            | "conversation"
            | "mini-app"
    ) {
        return Err((StatusCode::BAD_REQUEST, format!("invalid kind: {kind:?}")));
    }
    emit(&app, "iyke:open", body)?;
    Ok(ok())
}

pub async fn post_split(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<SplitBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if !matches!(body.direction.as_str(), "horizontal" | "vertical") {
        return Err((
            StatusCode::BAD_REQUEST,
            format!(
                "direction must be 'horizontal' or 'vertical', got {:?}",
                body.direction
            ),
        ));
    }
    emit(
        &app,
        "iyke:split",
        serde_json::json!({
            "direction": body.direction,
            "pane_id": body.pane_id,
        }),
    )?;
    Ok(ok())
}

pub async fn post_focus(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<FocusBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if body.pane_id.is_none() && body.index.is_none() {
        return Err((
            StatusCode::BAD_REQUEST,
            "must provide one of: pane_id, index".into(),
        ));
    }
    emit(
        &app,
        "iyke:focus",
        serde_json::json!({
            "pane_id": body.pane_id,
            "index": body.index,
        }),
    )?;
    Ok(ok())
}

/// Close a pane, and say what became of what was in it. Closing ends no agent
/// or command that is running, and discards no unsaved edits.
pub async fn post_close(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    JsonBody(body): JsonBody<CloseBody>,
) -> Result<Json<CloseResult>, (StatusCode, String)> {
    let result = rpc::request_to(
        &app,
        &rpc.close,
        "main",
        "iyke:close",
        CLOSE_TIMEOUT,
        |request_id| serde_json::json!({ "request_id": request_id, "pane_id": body.pane_id }),
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
pub struct RefreshBody {
    #[serde(default)]
    pub pane_id: Option<String>,
}

pub async fn post_refresh(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<RefreshBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    emit(
        &app,
        "iyke:refresh",
        serde_json::json!({ "pane_id": body.pane_id }),
    )?;
    Ok(ok())
}

/// Resize / maximize / fullscreen the main window. Unlike the pane verbs
/// this doesn't round-trip through the FE — Tauri exposes the webview
/// window directly so we drive it from the Rust side.
pub async fn post_resize(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<ResizeBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    // iyke bridge is app-level (single identity) — drives the PRIMARY window
    // today. TODO(multi-window): route to a target window once the bridge is
    // window-aware (research 03).
    let window = app.get_webview_window("main").ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "main window not found".into(),
    ))?;

    if let Some(preset) = body.preset.as_deref() {
        let map = |e: tauri::Error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("window op failed: {e}"),
            )
        };
        match preset {
            "maximize" => window.maximize().map_err(map)?,
            "unmaximize" => window.unmaximize().map_err(map)?,
            "fullscreen" => window.set_fullscreen(true).map_err(map)?,
            "unfullscreen" => window.set_fullscreen(false).map_err(map)?,
            "minimize" => window.minimize().map_err(map)?,
            other => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("unknown preset: {other:?}"),
                ));
            }
        }
        return Ok(ok());
    }

    let (w, h) = match (body.width, body.height) {
        (Some(w), Some(h)) => (w, h),
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                "must provide preset or width+height".into(),
            ));
        }
    };
    if !(200..=10_000).contains(&w) || !(200..=10_000).contains(&h) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("width/height out of range: {w}x{h} (allowed 200..=10000)"),
        ));
    }
    window
        .set_size(LogicalSize::new(w as f64, h as f64))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("set_size failed: {e}"),
            )
        })?;
    Ok(ok())
}

// --- screenshot ------------------------------------------------------------

#[derive(Deserialize)]
pub struct ScreenshotBody {
    #[serde(default)]
    pub out_path: Option<String>,
    /// Required when hitting `/iyke/screenshot/pane`; ignored on the window
    /// route.
    #[serde(default)]
    pub pane_id: Option<String>,
}

/// RPC-shaped: unlike the pane-verb handlers above, screenshot routes await
/// the full FE round-trip and return the saved file path. Callers (CLI, MCP)
/// need the path back, fire-and-forget doesn't help them.
pub async fn post_screenshot_window(
    Extension(app): Extension<AppHandle>,
    Extension(pending): Extension<crate::commands::ScreenshotPending>,
    JsonBody(body): JsonBody<ScreenshotBody>,
) -> Result<Json<crate::commands::ScreenshotResult>, (StatusCode, String)> {
    let result = crate::commands::screenshot::capture(
        &app,
        &pending,
        crate::commands::screenshot::ScreenshotKind::Window,
        None,
        body.out_path,
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

pub async fn post_screenshot_pane(
    Extension(app): Extension<AppHandle>,
    Extension(pending): Extension<crate::commands::ScreenshotPending>,
    JsonBody(body): JsonBody<ScreenshotBody>,
) -> Result<Json<crate::commands::ScreenshotResult>, (StatusCode, String)> {
    let pane_id = body
        .pane_id
        .as_deref()
        .ok_or((StatusCode::BAD_REQUEST, "missing field: pane_id".into()))?;
    let result = crate::commands::screenshot::capture(
        &app,
        &pending,
        crate::commands::screenshot::ScreenshotKind::Pane,
        Some(pane_id),
        body.out_path,
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

// --- DOM / accessibility-tree snapshot ------------------------------------

#[derive(Deserialize)]
pub struct DomQuery {
    /// Substring filter against the role/name/value of each entry.
    /// Case-insensitive. None returns the full tree.
    #[serde(default)]
    pub query: Option<String>,
    /// `false` (default) drops aria-hidden + display:none + visibility:hidden
    /// + 0-size nodes. `true` keeps them.
    #[serde(default)]
    pub all: bool,
    /// Pane id. Phase A only honors "shell" / unset (the main webview);
    /// Phase B routes other ids to iframe sidecar bridges.
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn get_dom(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    Query(q): Query<DomQuery>,
) -> Result<Json<DomResult>, (StatusCode, String)> {
    let pane = q.pane.clone();
    let query = q.query.clone();
    let all = q.all;
    let result = rpc::request(
        &app,
        &rpc.dom,
        "iyke://dom-request",
        DOM_TIMEOUT,
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "pane": pane,
                "query": query,
                "all": all,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

// --- query-cache dump -----------------------------------------------------

#[derive(Deserialize)]
pub struct QueryCacheQuery {
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn get_query_cache(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    Query(q): Query<QueryCacheQuery>,
) -> Result<Json<QueryCacheResult>, (StatusCode, String)> {
    let pane = q.pane.clone();
    let result = rpc::request(
        &app,
        &rpc.query_cache,
        "iyke://query-cache-request",
        QUERY_CACHE_TIMEOUT,
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "pane": pane,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

// --- terminal-read --------------------------------------------------------

const TERMINAL_READ_TIMEOUT: Duration = Duration::from_secs(5);

fn terminal_target_from_panes(panes: Option<&Value>, pane: Option<&str>) -> Option<String> {
    let leaves = panes?.get("leaves")?.as_array()?;
    let leaf = match pane {
        Some(id) if id != "shell" => leaves
            .iter()
            .find(|leaf| leaf.get("id").and_then(Value::as_str) == Some(id))?,
        _ => leaves
            .iter()
            .find(|leaf| leaf.get("focused").and_then(Value::as_bool) == Some(true))?,
    };
    let active = leaf.get("activeTabIdx")?.as_u64()? as usize;
    let tab = leaf.get("tabs")?.as_array()?.get(active)?;
    if tab.get("kind")?.as_str()? != "terminal" {
        return None;
    }
    tab.get("ptyId")
        .and_then(Value::as_str)
        .or_else(|| tab.get("terminalId").and_then(Value::as_str))
        .map(str::to_string)
}

#[derive(Deserialize)]
pub struct TerminalReadQuery {
    /// Pane id. Defaults to the focused pane on the FE side.
    #[serde(default)]
    pub pane: Option<String>,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub after: Option<u64>,
    #[serde(default)]
    pub mode: Option<String>,
    /// Tail size in bytes. None → return the whole buffer (cap is per-session,
    /// 256 KiB by default). 0 is treated as "all".
    #[serde(default)]
    pub bytes: Option<usize>,
    /// `false` (default) strips ANSI/VT escapes. `true` returns raw bytes
    /// as a UTF-8 string.
    #[serde(default)]
    pub raw: bool,
}

pub async fn get_terminal_read(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    Extension(state): Extension<Arc<IykeState>>,
    Extension(pty_manager): Extension<Arc<PtyManager>>,
    Query(q): Query<TerminalReadQuery>,
) -> Result<Json<TerminalReadResult>, (StatusCode, String)> {
    let direct_targets = [
        q.terminal.as_deref(),
        q.label.as_deref(),
        q.session.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    if direct_targets.len() > 1 || (!direct_targets.is_empty() && q.pane.is_some()) {
        return Err((
            StatusCode::BAD_REQUEST,
            "set only one of: pane, terminal, label, session".into(),
        ));
    }
    let pane_target = if direct_targets.is_empty() {
        terminal_target_from_panes(state.snapshot().await.panes.as_ref(), q.pane.as_deref())
    } else {
        None
    };
    if let Some(target) = direct_targets.first().copied().or(pane_target.as_deref()) {
        let pty_id = pty_manager
            .resolve_id(target)
            .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
        let descriptor = pty_manager
            .list_terminals()
            .into_iter()
            .find(|terminal| terminal.pty_id == pty_id)
            .ok_or((StatusCode::NOT_FOUND, "terminal not found".to_string()))?;
        if q.mode.as_deref() == Some("screen") {
            let text = pty_manager
                .screen_text(&pty_id)
                .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
            return Ok(Json(TerminalReadResult {
                bytes_available: text.len(),
                bytes_returned: text.len(),
                text,
                session_id: Some(descriptor.terminal_id.clone()),
                terminal_id: Some(descriptor.terminal_id),
                pty_id: Some(pty_id),
                start_offset: descriptor.output_start_offset,
                end_offset: descriptor.output_end_offset,
                available_start_offset: descriptor.output_start_offset,
                truncated: false,
                exited: descriptor.status == "exited",
                exit_code: descriptor.exit_code,
                error: None,
            }));
        }
        let (snapshot, exited, exit_code) = pty_manager
            .read_output(&pty_id, q.after, q.bytes)
            .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
        let bytes_returned = snapshot.data.len();
        let decoded = if q.raw {
            String::from_utf8_lossy(&snapshot.data).into_owned()
        } else {
            String::from_utf8_lossy(&strip_ansi_escapes::strip(&snapshot.data)).into_owned()
        };
        return Ok(Json(TerminalReadResult {
            text: decoded,
            bytes_available: descriptor
                .output_end_offset
                .saturating_sub(descriptor.output_start_offset)
                as usize,
            bytes_returned,
            session_id: Some(descriptor.terminal_id.clone()),
            terminal_id: Some(descriptor.terminal_id),
            pty_id: Some(pty_id),
            start_offset: snapshot.start_offset,
            end_offset: snapshot.end_offset,
            available_start_offset: snapshot.available_start_offset,
            truncated: snapshot.truncated,
            exited,
            exit_code,
            error: None,
        }));
    }
    let pane = q.pane.clone();
    let bytes = q.bytes;
    let raw = q.raw;
    let result = rpc::request(
        &app,
        &rpc.terminal_read,
        "iyke://terminal-read-request",
        TERMINAL_READ_TIMEOUT,
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "pane": pane,
                "bytes": bytes,
                "raw": raw,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

// --- wait -----------------------------------------------------------------

#[derive(Deserialize)]
pub struct WaitBody {
    /// One of: "text", "selector", "ref", "gone-text", "gone-selector".
    pub kind: String,
    pub value: String,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn post_wait(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    JsonBody(body): JsonBody<WaitBody>,
) -> Result<Json<WaitResult>, (StatusCode, String)> {
    if !matches!(
        body.kind.as_str(),
        "text" | "selector" | "ref" | "gone-text" | "gone-selector"
    ) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("unknown wait kind: {:?}", body.kind),
        ));
    }
    let timeout_ms = body
        .timeout_ms
        .unwrap_or(WAIT_TIMEOUT_DEFAULT_MS)
        .min(WAIT_TIMEOUT_MAX_MS);
    let kind = body.kind.clone();
    let value = body.value.clone();
    let pane = body.pane.clone();

    // Bridge polls until satisfied / timed out, then resolves. Use the
    // wall timeout + 1s slack so the rpc::request timeout doesn't
    // pre-empt a legitimate timeout response.
    let rpc_timeout = Duration::from_millis(timeout_ms + 1000);
    let result = rpc::request(
        &app,
        &rpc.wait,
        "iyke://wait-request",
        rpc_timeout,
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "kind": kind,
                "value": value,
                "timeout_ms": timeout_ms,
                "pane": pane,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(result))
}

// --- click / type / key (fire-and-forget) ---------------------------------

#[derive(Deserialize)]
pub struct ClickBody {
    /// One of: ref, selector, text. Exactly one of (ref|selector|text)
    /// must be set.
    #[serde(default)]
    pub r#ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn post_click(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    JsonBody(body): JsonBody<ClickBody>,
) -> Result<Json<ActionResponse>, (StatusCode, String)> {
    require_one_target(&body.r#ref, &body.selector, &body.text)?;
    let r#ref = body.r#ref.clone();
    let selector = body.selector.clone();
    let text = body.text.clone();
    let pane = body.pane.clone();
    // Round-trip so the response reflects whether the FE actually found the
    // target — previously this was fire-and-forget and returned `ok:true`
    // even when nothing matched (a silent no-op). Same mechanism as `get_dom`.
    let result = rpc::request(
        &app,
        &rpc.action,
        "iyke://click",
        CLICK_TIMEOUT,
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "ref": r#ref,
                "selector": selector,
                "text": text,
                "pane": pane,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(if result.matched {
        ActionResponse {
            ok: true,
            error: None,
        }
    } else {
        ActionResponse {
            ok: false,
            error: Some(result.error.unwrap_or_else(|| "target not found".into())),
        }
    }))
}

#[derive(Deserialize)]
pub struct TypeBody {
    #[serde(default)]
    pub r#ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    pub text: String,
    /// If true, replace the current value. Default appends.
    #[serde(default)]
    pub replace: bool,
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn post_type(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<TypeBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    require_one_target(&body.r#ref, &body.selector, &None)?;
    emit(
        &app,
        "iyke://type",
        serde_json::json!({
            "ref": body.r#ref,
            "selector": body.selector,
            "text": body.text,
            "replace": body.replace,
            "pane": body.pane,
        }),
    )?;
    Ok(ok())
}

#[derive(Deserialize)]
pub struct KeyBody {
    /// Comma- or plus-separated combo, e.g. "Enter", "Ctrl+S", "Meta+K".
    pub combo: String,
    #[serde(default)]
    pub r#ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub pane: Option<String>,
}

pub async fn post_key(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<KeyBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if body.combo.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "combo must not be empty".into()));
    }
    emit(
        &app,
        "iyke://key",
        serde_json::json!({
            "combo": body.combo,
            "ref": body.r#ref,
            "selector": body.selector,
            "pane": body.pane,
        }),
    )?;
    Ok(ok())
}

#[derive(Deserialize)]
pub struct TerminalSendBody {
    /// Optional leaf id. Defaults to the currently focused pane on the FE
    /// side. The active tab on the resolved pane must be `kind: 'terminal'`.
    #[serde(default)]
    pub pane: Option<String>,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub expected_pty_id: Option<String>,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub lease_token: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
    /// Raw text to write to the PTY. Written before any keys.
    #[serde(default)]
    pub data: Option<String>,
    /// Key combos to write after `data`. Each combo is translated to its
    /// terminal escape sequence (Enter → `\r`, Ctrl+C → `\x03`, ArrowUp →
    /// `\x1b[A`, etc.). Multiple may be specified for chord sequences.
    #[serde(default)]
    pub keys: Vec<String>,
}

pub async fn post_terminal_send(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    Extension(state): Extension<Arc<IykeState>>,
    Extension(pty_manager): Extension<Arc<PtyManager>>,
    JsonBody(body): JsonBody<TerminalSendBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    if body.data.is_none() && body.keys.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "must set at least one of: data, keys".into(),
        ));
    }
    let direct_targets = [
        body.terminal.as_deref(),
        body.label.as_deref(),
        body.session.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    if direct_targets.len() > 1 || (!direct_targets.is_empty() && body.pane.is_some()) {
        return Err((
            StatusCode::BAD_REQUEST,
            "set only one of: pane, terminal, label, session".into(),
        ));
    }
    let mut data = body.data.as_deref().unwrap_or_default().as_bytes().to_vec();
    let mut unknown_keys = Vec::new();
    for key in &body.keys {
        if let Some(bytes) = terminal_key_bytes(key) {
            data.extend(bytes);
        } else {
            unknown_keys.push(key.clone());
        }
    }
    if !unknown_keys.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("unknown terminal key combo(s): {}", unknown_keys.join(", ")),
        ));
    }
    if data.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "terminal send produced no bytes".into(),
        ));
    }
    let pane_target = if direct_targets.is_empty() {
        terminal_target_from_panes(state.snapshot().await.panes.as_ref(), body.pane.as_deref())
    } else {
        None
    };
    if let Some(target) = direct_targets.first().copied().or(pane_target.as_deref()) {
        let descriptor = pty_manager
            .controlled_write(
                target,
                &data,
                body.expected_pty_id.as_deref(),
                body.actor.as_deref(),
                body.lease_token.as_deref(),
                body.dry_run,
            )
            .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
        return Ok(Json(
            serde_json::to_value(descriptor).unwrap_or(Value::Null),
        ));
    }
    if body.dry_run {
        return Ok(Json(
            serde_json::json!({ "ok": true, "dry_run": true, "bytes": data.len() }),
        ));
    }
    let pane = body.pane.clone();
    let result = rpc::request(
        &app,
        &rpc.action,
        "iyke://terminal-send",
        Duration::from_secs(5),
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "pane": pane,
                "data": String::from_utf8_lossy(&data),
                "keys": [],
            })
        },
    )
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}")))?;
    // A write that reached no PTY must be a hard error — returning ok:true here
    // was the root cause of the silent-success bug in issue #78, where agents
    // sent bytes into a pane with no active terminal tab and got "ok" back.
    if !result.matched {
        return Err((
            StatusCode::NOT_FOUND,
            "pane has no active terminal tab".into(),
        ));
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

fn terminal_key_bytes(combo: &str) -> Option<Vec<u8>> {
    let mut key = String::new();
    let mut ctrl = false;
    let mut alt = false;
    let mut meta = false;
    for part in combo
        .split(['+', ','])
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => ctrl = true,
            "alt" | "option" => alt = true,
            "shift" => {}
            "meta" | "cmd" | "command" | "super" => meta = true,
            "enter" => key = "Enter".to_string(),
            "esc" | "escape" => key = "Escape".to_string(),
            "tab" => key = "Tab".to_string(),
            "space" => key = " ".to_string(),
            "up" => key = "ArrowUp".to_string(),
            "down" => key = "ArrowDown".to_string(),
            "left" => key = "ArrowLeft".to_string(),
            "right" => key = "ArrowRight".to_string(),
            "backspace" => key = "Backspace".to_string(),
            "delete" => key = "Delete".to_string(),
            "home" => key = "Home".to_string(),
            "end" => key = "End".to_string(),
            _ => key = part.to_string(),
        }
    }
    if ctrl && !alt && !meta && key.len() == 1 {
        let code = key.as_bytes()[0].to_ascii_uppercase();
        if (64..=95).contains(&code) {
            return Some(vec![code - 64]);
        }
    }
    let alt_prefix = if alt {
        b"\x1b".as_slice()
    } else {
        b"".as_slice()
    };
    let sequence: &[u8] = match key.as_str() {
        "Enter" => b"\r",
        "Tab" => b"\t",
        "Escape" => b"\x1b",
        "Backspace" => b"\x7f",
        " " => b" ",
        "ArrowUp" => b"\x1b[A",
        "ArrowDown" => b"\x1b[B",
        "ArrowRight" => b"\x1b[C",
        "ArrowLeft" => b"\x1b[D",
        "Home" => b"\x1b[H",
        "End" => b"\x1b[F",
        "Delete" => b"\x1b[3~",
        "PageUp" => b"\x1b[5~",
        "PageDown" => b"\x1b[6~",
        _ => {
            if let Some(number) = key.strip_prefix('F').or_else(|| key.strip_prefix('f')) {
                match number.parse::<u8>().ok()? {
                    1 => b"\x1bOP",
                    2 => b"\x1bOQ",
                    3 => b"\x1bOR",
                    4 => b"\x1bOS",
                    5 => b"\x1b[15~",
                    6 => b"\x1b[17~",
                    7 => b"\x1b[18~",
                    8 => b"\x1b[19~",
                    9 => b"\x1b[20~",
                    10 => b"\x1b[21~",
                    11 => b"\x1b[23~",
                    12 => b"\x1b[24~",
                    _ => return None,
                }
            } else if key.chars().count() == 1 && !ctrl && !meta {
                let mut bytes = alt_prefix.to_vec();
                bytes.extend(key.as_bytes());
                return Some(bytes);
            } else {
                return None;
            }
        }
    };
    let mut bytes = if alt && !sequence.starts_with(b"\x1b") {
        alt_prefix.to_vec()
    } else {
        Vec::new()
    };
    bytes.extend(sequence);
    Some(bytes)
}

fn require_one_target(
    r#ref: &Option<String>,
    selector: &Option<String>,
    text: &Option<String>,
) -> Result<(), (StatusCode, String)> {
    let count = r#ref.is_some() as u8 + selector.is_some() as u8 + text.is_some() as u8;
    if count != 1 {
        return Err((
            StatusCode::BAD_REQUEST,
            "must set exactly one of: ref, selector, text".into(),
        ));
    }
    Ok(())
}

// --- logs / network reads -------------------------------------------------

#[derive(Deserialize)]
pub struct LogsQuery {
    #[serde(default)]
    pub level: Option<String>,
    // u64, not u128: axum's Query uses serde_urlencoded which does NOT support
    // u128 (every `?since=…` was rejected with "u128 is not supported").
    // unix-ms fits u64; `recent_logs` casts to u128 at the comparison site.
    #[serde(default)]
    pub since: Option<u64>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Serialize)]
pub struct LogsResponse {
    pub entries: Vec<LogEntry>,
}

pub async fn get_logs(
    Extension(state): Extension<Arc<IykeState>>,
    Query(q): Query<LogsQuery>,
) -> Json<LogsResponse> {
    let entries = state
        .recent_logs(q.level.as_deref(), q.since, q.source.as_deref())
        .await;
    Json(LogsResponse { entries })
}

#[derive(Deserialize)]
pub struct NetworkQuery {
    #[serde(default)]
    pub since: Option<u128>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Serialize)]
pub struct NetworkResponse {
    pub entries: Vec<NetworkEntry>,
}

pub async fn get_network(
    Extension(state): Extension<Arc<IykeState>>,
    Query(q): Query<NetworkQuery>,
) -> Json<NetworkResponse> {
    let entries = state.recent_network(q.since, q.source.as_deref()).await;
    Json(NetworkResponse { entries })
}

// --- iframe state + message (Phase C) -------------------------------------

#[derive(Deserialize)]
pub struct IframeStateQuery {
    pub pane: String,
}

/// Read the latest published state object for an iframe pane. The FE
/// piggy-backs the answer on the same Pending<DomResult> channel: the
/// state object goes in `json`, generation tracks the registry version.
pub async fn get_iframe_state(
    Extension(app): Extension<AppHandle>,
    Extension(rpc): Extension<IykeRpc>,
    Query(q): Query<IframeStateQuery>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let pane = q.pane.clone();
    let result = rpc::request(
        &app,
        &rpc.dom,
        "iyke://iframe-state-request",
        Duration::from_secs(2),
        |request_id| {
            serde_json::json!({
                "request_id": request_id,
                "pane": pane,
            })
        },
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    Ok(Json(serde_json::json!({
        "pane": q.pane,
        "state": result.json,
        "generation": result.generation,
    })))
}

#[derive(Deserialize)]
pub struct IframeMessageBody {
    pub pane: String,
    pub kind: String,
    #[serde(default)]
    pub payload: Option<Value>,
}

pub async fn post_iframe_message(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<IframeMessageBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    if body.kind.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "kind must not be empty".into()));
    }
    emit(
        &app,
        "iyke://iframe-message",
        serde_json::json!({
            "pane": body.pane,
            "kind": body.kind,
            "payload": body.payload,
        }),
    )?;
    Ok(ok())
}

// --- devtools -------------------------------------------------------------

#[derive(Deserialize)]
pub struct PkgInstallBody {
    pub install_path: String,
    /// Phase 2 (projects-first-class): scope picker.
    /// `"workspace"` / `"project:<id>"` / null (defaults to active project;
    /// personal when that is the Default project, DEC-71).
    #[serde(default)]
    pub scope: Option<String>,
}

#[derive(Deserialize)]
pub struct PkgUninstallBody {
    pub pkg_id: String,
}

pub async fn post_pkg_uninstall(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgUninstallBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let pkg_id = body.pkg_id;
    tokio::task::spawn_blocking(move || kernel_arc.uninstall(&pkg_id))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("join error: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    Ok(ok())
}

#[derive(serde::Deserialize)]
pub struct PkgListQuery {
    /// When true, return pkgs scoped to other projects too. Default false.
    #[serde(default)]
    pub include_other_projects: bool,
    /// "workspace" → only workspace-scoped, "project" → only project-scoped.
    pub kind: Option<String>,
}

/// Phase 2 (projects-first-class) bridge endpoint: list installed pkgs
/// with scope-aware filtering. Default returns workspace + active-project
/// pkgs; pass `include_other_projects=true` to include the rest.
pub async fn get_pkg_list(
    Extension(app): Extension<AppHandle>,
    Extension(db): Extension<Arc<crate::commands::db::PaDb>>,
    axum::extract::Query(q): axum::extract::Query<PkgListQuery>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let active = {
        let pool = db
            .ensure_pool()
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
        crate::commands::projects::get_active_project_id(&pool)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
    };
    let mut entries: Vec<Value> = Vec::new();
    for s in kernel.0.list_installed() {
        let kind_match = match q.kind.as_deref() {
            Some("workspace") => s.project_id.is_none(),
            Some("project") => s.project_id.is_some(),
            _ => true,
        };
        if !kind_match {
            continue;
        }
        let visible = match &s.project_id {
            None => true,
            Some(p) => p == &active,
        };
        if !visible && !q.include_other_projects {
            continue;
        }
        let scope_wire = match &s.project_id {
            None => "workspace".to_string(),
            Some(p) => format!("project:{p}"),
        };
        entries.push(serde_json::json!({
            "id": s.id,
            "version": s.version,
            "ikenga_api": s.ikenga_api,
            "install_path": s.install_path,
            "enabled": s.enabled,
            "installed_at": s.installed_at,
            "compatible": s.compatible,
            "source": s.source,
            "scope": scope_wire,
            "active_now": visible,
        }));
    }
    Ok(Json(serde_json::json!({
        "active_project_id": active,
        "pkgs": entries,
    })))
}

#[derive(Deserialize)]
pub struct PkgScopeSetBody {
    pub pkg_id: String,
    /// "workspace" | "project:<id>" | null (defaults to active project;
    /// personal when that is the Default project, DEC-71).
    pub scope: Option<String>,
}

pub async fn post_pkg_scope_set(
    Extension(app): Extension<AppHandle>,
    Extension(db): Extension<Arc<crate::commands::db::PaDb>>,
    JsonBody(body): JsonBody<PkgScopeSetBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let project_id = crate::commands::pkg::resolve_install_scope_for_iyke(db.clone(), body.scope)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let pool = db
        .ensure_pool()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let active = crate::commands::projects::get_active_project_id(&pool)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let kernel_arc = kernel.0.clone();
    let pkg_id = body.pkg_id.clone();
    let active_for_task = active.clone();
    let project_for_task = project_id.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        kernel_arc
            .set_scope(&pkg_id, project_for_task)
            .map_err(|e| format!("{e:#}"))?;
        kernel_arc
            .reconcile_for_project(&active_for_task)
            .map_err(|e| format!("{e:#}"))?;
        Ok(())
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("join error: {e}"),
        )
    })?
    .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(ok())
}

#[derive(Deserialize)]
pub struct PkgBadgeSetBody {
    pub pkg_id: String,
    /// `None` (or the field omitted) clears the badge.
    #[serde(default)]
    pub badge: Option<crate::pkg::registries::ActivityBarBadge>,
}

/// WP-11 — set/clear a pkg's activity-bar status badge from outside the
/// shell (external `iyke` driving, or smoke-testing without a real iframe).
/// Mirrors the in-shell `host.pkg.setBadge` AppBridge verb; both call
/// `pkg_activity_bar_set_badge`.
pub async fn post_pkg_badge_set(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgBadgeSetBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    use tauri::Manager;
    let activity_bar = app
        .try_state::<crate::commands::ActivityBarState>()
        .ok_or((
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity-bar state not registered".into(),
        ))?;
    crate::commands::pkg_activity_bar_set_badge(app.clone(), activity_bar, body.pkg_id, body.badge)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(ok())
}

#[derive(Deserialize)]
pub struct ObaInstallLocalBody {
    pub kind: String,
    pub name: String,
    pub path: String,
}

/// Install a primitive into the Ọba store from a LOCAL path. Drive surface for
/// the `oba_install_local` Tauri command (WP-25) — the install itself is
/// copy-only staging with provenance `local` and `auto_update` off; this
/// handler only relays the call so iyke-driven sessions can populate the store
/// without an FE affordance.
pub async fn post_oba_install_local(
    JsonBody(body): JsonBody<ObaInstallLocalBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let entry = crate::commands::claude_store::oba_install_local(body.kind, body.name, body.path)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    serde_json::to_value(&entry)
        .map(|v| Json(serde_json::json!({ "installed": v })))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("serialize store entry: {e}"),
            )
        })
}

pub async fn post_pkg_install(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgInstallBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    // The kernel's registries call `tauri::async_runtime::block_on` internally
    // (DB writes, content-server registration). Calling that from a Tokio
    // worker panics with "Cannot start a runtime from within a runtime", so
    // run the install on a blocking thread.
    let kernel_arc = kernel.0.clone();
    let path = std::path::PathBuf::from(&body.install_path);
    // iyke-driven installs are local sideloads — same provenance class as
    // the FE workspace install path.
    let source = crate::pkg::InstallSource::Local {
        path: body.install_path.clone(),
    };
    // Resolve scope. The bridge has the PaDb in Extension; reuse the same
    // helper as the FE Tauri command so the wire format stays single-sourced.
    let pa_db = app
        .try_state::<std::sync::Arc<crate::commands::db::PaDb>>()
        .ok_or((
            StatusCode::INTERNAL_SERVER_ERROR,
            "pa_db state not registered".into(),
        ))?
        .inner()
        .clone();
    let project_id = crate::commands::pkg::resolve_install_scope_for_iyke(pa_db, body.scope)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let installed = tokio::task::spawn_blocking(move || {
        crate::pkg::materialize_npm_deps(&path)?;
        kernel_arc.install_from_path(&path, source, project_id)
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("join error: {e}"),
        )
    })?
    .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    serde_json::to_value(&installed)
        .map(|v| Json(serde_json::json!({ "installed": v })))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("serialize installed summary: {e}"),
            )
        })
}

// --- pkg dev-mode bridge ---------------------------------------------------

#[derive(Deserialize)]
pub struct PkgDevRegisterBody {
    pub install_path: String,
}

#[derive(Deserialize)]
pub struct PkgDevPkgIdBody {
    pub pkg_id: String,
}

#[derive(Deserialize)]
pub struct PkgHealthRemoveBody {
    pub pkg_id: String,
}

/// Symlink (or, today: register a path-rooted install) under the dev
/// trust gate. Mirrors `pkg_dev_register` Tauri command for the
/// `ikenga dev <path>` CLI surface.
pub async fn post_pkg_dev_register(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgDevRegisterBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let path = std::path::PathBuf::from(&body.install_path);
    let install_path_str = body.install_path;

    let kernel_for_install = std::sync::Arc::clone(&kernel_arc);
    let source = crate::pkg::InstallSource::Dev {
        path: install_path_str,
    };
    let summary = tokio::task::spawn_blocking(move || {
        crate::pkg::materialize_npm_deps(&path)?;
        kernel_for_install.install_from_path(&path, source, None)
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("install join: {e}"),
        )
    })?
    .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;

    let path_for_watcher = std::path::PathBuf::from(&summary.install_path);
    let extra_globs =
        crate::commands::pkg_dev::collect_restart_globs(&path_for_watcher).unwrap_or_default();
    kernel_arc
        .spawn_dev_watcher(&summary.id, &path_for_watcher, extra_globs)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("watcher: {e:#}")))?;

    serde_json::to_value(&summary)
        .map(|v| Json(serde_json::json!({ "installed": v })))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("serialize summary: {e}"),
            )
        })
}

pub async fn post_pkg_dev_unregister(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgDevPkgIdBody>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let pkg_id = body.pkg_id;

    let is_dev = kernel_arc
        .installed_summary(&pkg_id)
        .map(|s| s.source.is_dev())
        .unwrap_or(false);
    if !is_dev {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("pkg `{pkg_id}` is not a dev install"),
        ));
    }
    kernel_arc.drop_dev_watcher(&pkg_id);
    let kernel_for_uninstall = std::sync::Arc::clone(&kernel_arc);
    let id_for_uninstall = pkg_id.clone();
    tokio::task::spawn_blocking(move || kernel_for_uninstall.uninstall(&id_for_uninstall))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("uninstall join: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    Ok(ok())
}

pub async fn post_pkg_dev_reload(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgDevPkgIdBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let pkg_id = body.pkg_id;
    let summary = tokio::task::spawn_blocking(move || kernel_arc.reload_pkg(&pkg_id))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("reload join: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    serde_json::to_value(&summary)
        .map(|v| Json(serde_json::json!({ "installed": v })))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("serialize summary: {e}"),
            )
        })
}

/// Scan for broken / orphaned install records (read-only). Mirrors the
/// `pkg_health_scan` Tauri command for the `ikenga doctor` CLI surface.
pub async fn post_pkg_health_scan(
    Extension(app): Extension<AppHandle>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let issues = tokio::task::spawn_blocking(move || kernel_arc.health_scan())
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("scan join: {e}")))?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    serde_json::to_value(&issues)
        .map(|v| Json(serde_json::json!({ "issues": v })))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("serialize issues: {e}"),
            )
        })
}

/// Remove one health issue (record, or a pkgs-dir folder retired to a
/// backup). Mirrors `pkg_health_remove`; returns `{ ok: true, removed_rows,
/// retired }`.
pub async fn post_pkg_health_remove(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<PkgHealthRemoveBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let pkg_id = body.pkg_id;
    let outcome = tokio::task::spawn_blocking(move || kernel_arc.purge_install_record(&pkg_id))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("remove join: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "removed_rows": outcome.removed_rows,
        "retired": outcome.retired,
    })))
}

/// Remove everything the health scan lists, then rescan. Mirrors
/// `pkg_health_remove_all`; returns the full report (`removed_records`,
/// `removed_orphans`, `retired_folders`, `failed`, `remaining`, `rescan_error`).
pub async fn post_pkg_health_remove_all(
    Extension(app): Extension<AppHandle>,
) -> Result<Json<Value>, (StatusCode, String)> {
    use tauri::Manager;
    let kernel = app.try_state::<crate::commands::KernelState>().ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "pkg kernel state not registered".into(),
    ))?;
    let kernel_arc = kernel.0.clone();
    let report = tokio::task::spawn_blocking(move || kernel_arc.purge_all_broken())
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("remove-all join: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    serde_json::to_value(&report).map(Json).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("serialize report: {e}"),
        )
    })
}

pub async fn post_devtools(
    Extension(app): Extension<AppHandle>,
) -> Result<Json<OkResponse>, (StatusCode, String)> {
    // DevTools on the PRIMARY window (debug builds). TODO(multi-window): accept
    // a target label once the iyke bridge is window-aware.
    let window = app.get_webview_window("main").ok_or((
        StatusCode::INTERNAL_SERVER_ERROR,
        "main window not found".into(),
    ))?;
    #[cfg(debug_assertions)]
    {
        window.open_devtools();
        Ok(ok())
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = window;
        Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "devtools only available in debug builds".into(),
        ))
    }
}

// --- chi ------------------------------------------------------------------

#[derive(serde::Deserialize)]
pub struct ChiResumeBody {
    #[serde(rename = "runId")]
    run_id: String,
    prompt: String,
}

#[derive(serde::Deserialize)]
pub struct ChiCancelBody {
    #[serde(rename = "runId")]
    run_id: String,
}

#[derive(serde::Deserialize)]
pub struct ChiListQuery {
    #[serde(rename = "engineId")]
    engine_id: Option<String>,
    limit: Option<i64>,
}

#[derive(serde::Deserialize)]
pub struct ChiStatusQuery {
    #[serde(rename = "runId")]
    run_id: String,
}

pub async fn post_chi_run(
    Extension(app): Extension<AppHandle>,
    JsonBody(opts): JsonBody<ChiRunOpts>,
) -> Result<Json<crate::commands::chi::ChiRunResult>, (StatusCode, String)> {
    let app_for_call = app.clone();
    let db = app.state::<std::sync::Arc<PaDb>>();
    let cache = app.state::<ChiCache>();
    let runtime = app.state::<std::sync::Arc<ChiRuntime>>();
    chi_run(app_for_call, db, cache, runtime, opts)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub async fn post_chi_resume(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<ChiResumeBody>,
) -> Result<Json<crate::commands::chi::ChiRunResult>, (StatusCode, String)> {
    let app_for_call = app.clone();
    let db = app.state::<std::sync::Arc<PaDb>>();
    let cache = app.state::<ChiCache>();
    let runtime = app.state::<std::sync::Arc<ChiRuntime>>();
    chi_resume(app_for_call, db, cache, runtime, body.run_id, body.prompt)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub async fn get_chi_status(
    Extension(app): Extension<AppHandle>,
    Query(q): Query<ChiStatusQuery>,
) -> Result<Json<crate::commands::chi::ChiRunResult>, (StatusCode, String)> {
    let db = app.state::<std::sync::Arc<PaDb>>();
    let cache = app.state::<ChiCache>();
    chi_status(db, cache, q.run_id)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub async fn get_chi_list(
    Extension(app): Extension<AppHandle>,
    Query(q): Query<ChiListQuery>,
) -> Result<Json<Vec<crate::commands::chi::ChiCacheRow>>, (StatusCode, String)> {
    let db = app.state::<std::sync::Arc<PaDb>>();
    let cache = app.state::<ChiCache>();
    chi_list(db, cache, q.engine_id, q.limit)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub async fn post_chi_cancel(
    Extension(app): Extension<AppHandle>,
    JsonBody(body): JsonBody<ChiCancelBody>,
) -> Result<Json<crate::commands::chi::ChiRunResult>, (StatusCode, String)> {
    let db = app.state::<std::sync::Arc<PaDb>>();
    let cache = app.state::<ChiCache>();
    let runtime = app.state::<std::sync::Arc<ChiRuntime>>();
    chi_cancel(db, cache, runtime, body.run_id)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

// --- helpers --------------------------------------------------------------

fn emit(app: &AppHandle, event: &str, payload: Value) -> Result<(), (StatusCode, String)> {
    app.emit(event, payload).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to emit {event}: {e}"),
        )
    })
}

/// Modes recognized by the in-app `useShellStore`. Kept in sync with
/// `ACTIVITY_MODES` in `src/lib/shell/shell-store.ts` (G-STATE v16:
/// `project | chi | ngwa | settings`). Server-side check is a sanity gate;
/// the FE listener (`resolveIykeMode` in `control-listener.ts`) is the
/// source of truth.
///
/// For one release the pre-v16 names (`app`, `files`, `sessions`,
/// `artifact-grid`, `pkgs`, `pkg:<id>`) are still accepted here — the FE maps
/// them onto a v16 mode via `normalizeMode` (with a warning), so old CLIs and
/// skills keep working. Drop them once that release window closes.
fn is_valid_mode(m: &str) -> bool {
    matches!(
        m,
        // v16 modes (ACTIVITY_MODES)
        "project" | "chi" | "ngwa" | "settings"
        // legacy, normalized FE-side by normalizeMode
        | "app" | "files" | "sessions" | "artifact-grid" | "pkgs"
    ) || m.starts_with("pkg:")
}

#[cfg(test)]
mod tests {
    use super::{is_valid_mode, terminal_key_bytes};

    #[test]
    fn is_valid_mode_accepts_v16_and_legacy_names_rejects_garbage() {
        for m in ["project", "chi", "ngwa", "settings"] {
            assert!(is_valid_mode(m), "v16 mode {m:?} should be accepted");
        }
        for m in ["app", "files", "sessions", "artifact-grid", "pkgs", "pkg:x"] {
            assert!(is_valid_mode(m), "legacy mode {m:?} should be accepted");
        }
        for m in ["", "PROJECT", "mail"] {
            assert!(!is_valid_mode(m), "garbage mode {m:?} should be rejected");
        }
    }

    fn sample_project() -> super::ActiveProjectInfo {
        super::ActiveProjectInfo {
            id: "p1".into(),
            root_path: Some("/work/p1".into()),
            extra_roots: vec!["/work/shared".into()],
        }
    }

    fn sample_keys() -> Vec<super::KeymapEntryInfo> {
        vec![
            super::KeymapEntryInfo {
                command: "palette.open".into(),
                key: "mod+k".into(),
                when: "global".into(),
                source: "default".into(),
                label: "Command palette".into(),
                key_label: "Ctrl+K".into(),
                platform_only: None,
                status: None,
                trust: None,
            },
            super::KeymapEntryInfo {
                command: "terminal.clear".into(),
                key: "mod+k".into(),
                when: "terminal-focus".into(),
                source: "default".into(),
                label: "Clear terminal".into(),
                key_label: "⌘K".into(),
                platform_only: Some("mac".into()),
                status: None,
                trust: None,
            },
        ]
    }

    /// WP-62 review: a held project rule keeps `status` / `trust` through
    /// the FE → Rust frame and back out of `GET /iyke/keys`.
    #[test]
    fn held_keymap_row_round_trips_status_and_trust() {
        let raw = serde_json::json!({
            "command": "pane.close",
            "key": "mod+shift+g",
            "when": "",
            "source": "project",
            "label": "pane.close",
            "key_label": "Ctrl+Shift+G",
            "status": "held",
            "trust": "untrusted",
        });
        let row: super::KeymapEntryInfo = serde_json::from_value(raw).expect("held row parses");
        assert_eq!(row.status.as_deref(), Some("held"));
        assert_eq!(row.trust.as_deref(), Some("untrusted"));
        let out = serde_json::to_value(&row).expect("serializes");
        assert_eq!(out["status"], "held");
        assert_eq!(out["trust"], "untrusted");
        // A working row carries neither field on the wire.
        let working = serde_json::to_value(&sample_keys()[0]).expect("serializes");
        assert!(working.get("status").is_none() && working.get("trust").is_none());
    }

    #[test]
    fn shell_info_serializes_active_project_and_bridge_api() {
        let info = super::ShellInfo {
            mode: Some("project".into()),
            route: Some("/".into()),
            panes: None,
            sidebar_collapsed: Some(false),
            active_project: Some(sample_project()),
            bridge_api: super::BRIDGE_API,
        };
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(v["bridge_api"], serde_json::json!(super::BRIDGE_API));
        assert_eq!(super::BRIDGE_API, 6, "bump the FE `BRIDGE_API` mirror when this changes");
        assert_eq!(
            v["active_project"],
            serde_json::json!({
                "id": "p1",
                "root_path": "/work/p1",
                "extra_roots": ["/work/shared"],
            })
        );
        // Pre-existing fields keep their names and shapes.
        assert_eq!(v["mode"], serde_json::json!("project"));
        assert_eq!(v["sidebar_collapsed"], serde_json::json!(false));
        assert!(v.get("panes").is_some() && v["panes"].is_null());

        // Before the first push, active_project is present-and-null.
        let empty = super::ShellInfo {
            mode: None,
            route: None,
            panes: None,
            sidebar_collapsed: None,
            active_project: None,
            bridge_api: super::BRIDGE_API,
        };
        let v = serde_json::to_value(&empty).unwrap();
        assert!(v.get("active_project").is_some() && v["active_project"].is_null());
        assert_eq!(v["bridge_api"], serde_json::json!(super::BRIDGE_API));
    }

    #[test]
    fn shell_info_old_shape_still_deserializes() {
        // Exactly what a pre-WP-21 shell served under `shell`.
        let old = serde_json::json!({
            "mode": "files",
            "route": "/files",
            "panes": { "leaves": [], "tree": null },
            "sidebar_collapsed": true,
        });
        let info: super::ShellInfo = serde_json::from_value(old).unwrap();
        assert_eq!(info.mode.as_deref(), Some("files"));
        assert_eq!(info.sidebar_collapsed, Some(true));
        assert_eq!(info.active_project, None);
        assert_eq!(
            info.bridge_api, 0,
            "absent bridge_api reads as 0 (pre-versioning shell)"
        );

        // A path-less default project (root_path null, no extra_roots key).
        let partial = serde_json::json!({
            "mode": null, "route": null, "panes": null, "sidebar_collapsed": null,
            "active_project": { "id": "default", "root_path": null },
            "bridge_api": 2,
        });
        let info: super::ShellInfo = serde_json::from_value(partial).unwrap();
        let p = info.active_project.unwrap();
        assert_eq!(p.id, "default");
        assert_eq!(p.root_path, None);
        assert!(p.extra_roots.is_empty());
    }

    fn sample_explorer_sections() -> Vec<super::ExplorerSectionInfo> {
        vec![
            super::ExplorerSectionInfo {
                id: "files".into(),
                source: "shell".into(),
                order: 0,
                collapsed: false,
            },
            super::ExplorerSectionInfo {
                id: "com.ikenga.demo:queue".into(),
                source: "com.ikenga.demo".into(),
                order: 9,
                collapsed: true,
            },
        ]
    }

    #[tokio::test]
    async fn frame_mirror_partial_updates_keep_untouched_fields() {
        let m = super::FrameMirror::default();
        assert_eq!(m.active_project().await, None);
        m.set(Some(sample_project()), None, None).await;
        m.set(None, Some(sample_keys()), None).await;
        assert_eq!(m.active_project().await, Some(sample_project()));
        assert_eq!(m.keymap().await.unwrap().len(), 2);
        // A None push leaves both in place.
        m.set(None, None, None).await;
        assert_eq!(m.active_project().await, Some(sample_project()));
        assert_eq!(m.keymap().await.unwrap().len(), 2);
        // Same partial-update semantics for explorer_sections.
        assert_eq!(m.explorer_sections().await, None);
        m.set(None, None, Some(sample_explorer_sections())).await;
        assert_eq!(
            m.explorer_sections().await.unwrap().len(),
            2,
            "explorer_sections stores the pushed layout"
        );
        m.set(Some(sample_project()), None, None).await;
        assert_eq!(
            m.explorer_sections().await.unwrap().len(),
            2,
            "a None explorer_sections push leaves the stored layout untouched"
        );
    }

    #[tokio::test]
    async fn keys_handler_is_503_before_push_and_serves_the_pushed_list_after() {
        let m = super::FrameMirror::default();
        let err = super::keys_response(&m, None).await.unwrap_err();
        assert_eq!(err.0, axum::http::StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            err.1.contains("keymap not pushed yet"),
            "clear message: {}",
            err.1
        );

        m.set(None, Some(sample_keys()), None).await;
        let axum::Json(body) = super::keys_response(&m, None).await.unwrap();
        assert_eq!(body.schema_version, 1);
        assert_eq!(body.count, 2);
        assert_eq!(body.entries, sample_keys());

        let v = serde_json::to_value(&body).unwrap();
        assert_eq!(v["entries"][0]["key_label"], serde_json::json!("Ctrl+K"));
        assert!(v["entries"][0].get("platform_only").is_none());
        assert_eq!(v["entries"][1]["platform_only"], serde_json::json!("mac"));
    }

    /// WP-62: `iyke keys list --search` — case-insensitive substring match
    /// across command/key/when/label.
    #[tokio::test]
    async fn keys_handler_search_filters_case_insensitively() {
        let m = super::FrameMirror::default();
        m.set(None, Some(sample_keys()), None).await;
        let axum::Json(body) = super::keys_response(&m, Some("PALETTE")).await.unwrap();
        assert_eq!(body.count, 1);
        assert_eq!(body.entries[0].command, "palette.open");

        let axum::Json(none) = super::keys_response(&m, Some("no-such-command")).await.unwrap();
        assert_eq!(none.count, 0);

        let axum::Json(all) = super::keys_response(&m, Some("")).await.unwrap();
        assert_eq!(all.count, 2, "an empty search string is treated as no filter");
    }

    /// WP-28: `GET /iyke/explorer/sections` serves the FE store's
    /// `explorerSections[]` verbatim (`{id, source, order, collapsed}` —
    /// G-STATE §1), 503 before the first `iyke_set_frame` push.
    #[tokio::test]
    async fn explorer_sections_503_before_push_and_store_shape_after() {
        let m = super::FrameMirror::default();
        let err = super::explorer_sections_response(&m).await.unwrap_err();
        assert_eq!(err.0, axum::http::StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            err.1.contains("explorer sections not pushed yet"),
            "clear message: {}",
            err.1
        );

        m.set(None, None, Some(sample_explorer_sections())).await;
        let axum::Json(body) = super::explorer_sections_response(&m).await.unwrap();
        assert_eq!(body.schema_version, 1);
        assert_eq!(body.count, 2);
        assert_eq!(body.sections, sample_explorer_sections());

        // Wire shape = the FE store's field names, verbatim (shell-store.ts
        // `ExplorerSectionState`).
        let v = serde_json::to_value(&body).unwrap();
        assert_eq!(
            v["sections"][0],
            serde_json::json!({
                "id": "files",
                "source": "shell",
                "order": 0,
                "collapsed": false,
            })
        );
        assert_eq!(
            v["sections"][1],
            serde_json::json!({
                "id": "com.ikenga.demo:queue",
                "source": "com.ikenga.demo",
                "order": 9,
                "collapsed": true,
            })
        );

        // The route's axum shape: the handler is extension-free (reads the
        // process mirror), so a bare Router round-trip exercises it end to
        // end — same function `serve()` mounts.
        let app = axum::Router::new().route(
            "/iyke/explorer/sections",
            axum::routing::get(super::get_explorer_sections),
        );
        use tower::ServiceExt;
        let res = app
            .oneshot(
                axum::http::Request::get("/iyke/explorer/sections")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        // The process-wide mirror may or may not have been pushed by another
        // test; the contract is "200 + payload once pushed, 503 before" — so
        // only the status enum is asserted here.
        assert!(
            res.status() == axum::http::StatusCode::OK
                || res.status() == axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "route registered + returns the mirror's verdict, got {}",
            res.status()
        );
    }

    #[test]
    fn terminal_key_translation_matches_frontend_sequences() {
        assert_eq!(terminal_key_bytes("Enter").unwrap(), b"\r");
        assert_eq!(terminal_key_bytes("Ctrl+C").unwrap(), b"\x03");
        assert_eq!(terminal_key_bytes("Up").unwrap(), b"\x1b[A");
        assert_eq!(terminal_key_bytes("F12").unwrap(), b"\x1b[24~");
        assert_eq!(terminal_key_bytes("Alt+x").unwrap(), b"\x1bx");
        assert_eq!(terminal_key_bytes("Meta+Enter").unwrap(), b"\r");
    }
}
