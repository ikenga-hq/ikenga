//! Tauri commands for the package kernel. The frontend uses these to install,
//! list, uninstall, and inspect packages; the same surface is exposed to
//! external tools via the iyke bridge once the iyke routes registry lands.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{anyhow, Context, Result as AnyResult};
use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha512};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;

use crate::commands::claude_store::{resolve_pkg_requires, CatalogEntryRef, PkgRequiresResult};
use crate::pkg::manifest::Package;
use crate::pkg::install_progress::{
    cancelled_error, request_cancel, run_install, AppEmitSink, CancelOutcome, InstallReporter,
    InstallStage, InstallSteps,
};
use crate::pkg::registries::{ActivityBarBadge, ActivityBarRegistry, SettingsRegistry};
use crate::pkg::{
    DiscoveredPkg, InstallSource, InstalledSummary, Kernel, KernelStatus, PkgHealthIssue,
    PurgeAllReport, PurgeOutcome,
};

/// State wrapper so the kernel can be stored in Tauri state behind an Arc.
/// Derives Clone so the same wrapper can be layered as an axum Extension
/// in the iyke bridge (Phase 5 of projects-first-class — `iyke_mcp_list`).
#[derive(Clone)]
pub struct KernelState(pub Arc<Kernel>);

/// Standalone handle on the settings registry so `pkg_settings_*` commands
/// can read declared schemas without going through the kernel snapshot.
pub struct PkgSettingsState(pub Arc<SettingsRegistry>);

/// Standalone handle on the activity-bar registry (WP-11) so
/// `pkg_activity_bar_set_badge` — and the mirrored `/iyke/pkg/badge-set`
/// route — can mutate a pkg's rail badge without going through the kernel
/// snapshot. Same shape as `PkgSettingsState`.
#[derive(Clone)]
pub struct ActivityBarState(pub Arc<ActivityBarRegistry>);

#[derive(Serialize)]
pub struct PkgInstallResult {
    pub installed: InstalledSummary,
    /// WP-16: the outcome of resolving the pkg manifest's `requires` via the Ọba
    /// resolver (closure installed into the store + placed into the pkg's scope).
    /// `None` when the pkg declares no `requires` (or resolution was skipped).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires: Option<PkgRequiresResult>,
}

/// Install a pkg from a local directory. `scope` (Phase 2 of
/// projects-first-class) is the wire-format scope picker:
/// `"workspace"` for always-loaded, `"project:<id>"` for project-bound,
/// or null to default to the active project. `catalog` (WP-16) is the FE's
/// primitive-catalog snapshot used to resolve each `requires` dependency's
/// `(source,url)`; omit it (or pass `[]`) and only already-present deps satisfy.
#[tauri::command]
pub async fn pkg_install_from_path(
    kernel: State<'_, KernelState>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
    install_path: String,
    scope: Option<String>,
    catalog: Option<Vec<CatalogEntryRef>>,
) -> Result<PkgInstallResult, String> {
    let path = PathBuf::from(&install_path);
    // FE / iyke / dev-mode workspace installs are all `Local` provenance.
    // Registry installs go through a separate command once the registry
    // client lands; builtins go through `install_builtins()` at boot.
    let source = InstallSource::Local { path: install_path };
    let project_id = resolve_install_scope(db.inner().clone(), scope).await?;
    // The scope string `resolve_pkg_requires` places required primitives into.
    let pkg_scope = match &project_id {
        Some(id) => format!("project:{id}"),
        None => "workspace".to_string(),
    };
    let kernel_arc = kernel.0.clone();
    let path_for_kernel = path.clone();
    let installed = tokio::task::spawn_blocking(move || {
        crate::pkg::materialize_npm_deps(&path_for_kernel)?;
        kernel_arc.install_from_path(&path_for_kernel, source, project_id)
    })
    .await
    .map_err(|e| format!("install join: {e}"))?
    .map_err(|e| format!("{e:#}"))?;

    // WP-16 seam: satisfy the pkg manifest's `requires` via the Ọba resolver.
    // Reads the compiled `requires` off the installed manifest (Ọba never parses
    // SKILL.md), installs the missing closure into the store, and places it into
    // the pkg's scope through the unified `place_primitive` layer.
    let requires = Package::load(&path)
        .map(|p| p.manifest.requires)
        .unwrap_or_default();
    let requires = if requires.is_empty() {
        None
    } else {
        let cat = catalog.unwrap_or_default();
        match resolve_pkg_requires(db.inner(), &requires, &cat, &pkg_scope).await {
            Ok(r) => Some(r),
            Err(e) => {
                tracing::warn!(
                    "[pkg/wp-16] requires resolution for `{}` failed (pkg installed, deps unresolved): {e}",
                    installed.id
                );
                None
            }
        }
    };

    Ok(PkgInstallResult { installed, requires })
}

/// Async + `spawn_blocking`: uninstall now waits (bounded) for the pkg's
/// supervised children to exit before retiring its folder, which must not
/// block the main thread a sync command would run on.
#[tauri::command]
pub async fn pkg_uninstall(kernel: State<'_, KernelState>, pkg_id: String) -> Result<(), String> {
    let kernel = kernel.0.clone();
    tokio::task::spawn_blocking(move || kernel.uninstall(&pkg_id))
        .await
        .map_err(|e| format!("uninstall join: {e}"))?
        .map_err(|e| format!("{e:#}"))
}

/// Update an installed pkg's scope. `scope` is the same wire format as
/// `pkg_install_from_path`: `"workspace"`, `"project:<id>"`, or null
/// (defaults to active project).
#[tauri::command]
pub fn pkg_set_scope(
    kernel: State<'_, KernelState>,
    pkg_id: String,
    scope: Option<String>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
) -> Result<(), String> {
    let db_arc = db.inner().clone();
    let project_id = tauri::async_runtime::block_on(resolve_install_scope(db_arc, scope))?;
    kernel
        .0
        .set_scope(&pkg_id, project_id)
        .map_err(|e| format!("{e:#}"))
}

/// Re-export of `resolve_install_scope` for the iyke bridge handler.
/// Same parser; named differently so the call site reads as "this is
/// the bridge path, not the Tauri-command path."
pub async fn resolve_install_scope_for_iyke(
    db: Arc<crate::commands::db::PaDb>,
    scope: Option<String>,
) -> Result<Option<String>, String> {
    resolve_install_scope(db, scope).await
}

/// Parse a wire scope ("workspace" | "project:<id>" | null) into the
/// Option<String> the kernel persists. Null defaults to the active
/// project. Returns Err if the slug is malformed.
///
/// DEC-71: the Default project is personal scope, so a null scope while
/// Default is active, or an explicit `"project:default"`, resolves to `None`.
async fn resolve_install_scope(
    db: Arc<crate::commands::db::PaDb>,
    scope: Option<String>,
) -> Result<Option<String>, String> {
    match scope.as_deref() {
        Some(s) => parse_explicit_scope(s),
        None => {
            let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
            let id = crate::commands::projects::get_active_project_id(&pool).await?;
            Ok(active_project_scope(id))
        }
    }
}

/// The explicit-scope half of [`resolve_install_scope`]. Pure.
fn parse_explicit_scope(s: &str) -> Result<Option<String>, String> {
    match s {
        "workspace" => Ok(None),
        s if s.starts_with("project:") => {
            let slug = &s["project:".len()..];
            if slug.is_empty() {
                return Err("empty project slug".into());
            }
            Ok(crate::pkg::normalize_scope(Some(slug.to_string())))
        }
        other => Err(format!("invalid scope: {other}")),
    }
}

/// The null-scope half of [`resolve_install_scope`]: the active project, or
/// personal (`None`) when that is the Default project. Pure.
fn active_project_scope(active_project_id: String) -> Option<String> {
    crate::pkg::normalize_scope(Some(active_project_id))
}

#[tauri::command]
pub fn pkg_set_enabled(
    kernel: State<'_, KernelState>,
    pkg_id: String,
    enabled: bool,
) -> Result<(), String> {
    kernel
        .0
        .set_enabled(&pkg_id, enabled)
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn pkg_kernel_status(kernel: State<'_, KernelState>) -> KernelStatus {
    kernel.0.status()
}

/// Dev-mode helper: scan a workspace directory (e.g.
/// `~/royalti-co/ikenga/pkgs`) for sibling pkgs and return manifest metadata
/// without installing anything. The FE surfaces this in the Pkg Manager so
/// the user can install workspace pkgs with one click during local dev.
///
/// If `workspace_dir` is `None`, falls back to the `IKENGA_WORKSPACE_DIR`
/// env var. Returns an empty list when neither is set or the path is missing
/// — never fails.
#[tauri::command]
pub fn pkg_discover_workspace(
    kernel: State<'_, KernelState>,
    workspace_dir: Option<String>,
) -> Vec<DiscoveredPkg> {
    let path = workspace_dir
        .or_else(|| std::env::var("IKENGA_WORKSPACE_DIR").ok())
        .map(PathBuf::from);
    match path {
        Some(p) => kernel.0.discover_workspace(&p),
        None => Vec::new(),
    }
}

/// Read a manifest at the given install path WITHOUT registering it. Used
/// by the Install panel to preview what a package declares before the user
/// commits to running the install prompt with Claude. Returns the parsed
/// manifest as JSON so the FE can render permissions, settings schema, and
/// any other declared blocks generically.
#[tauri::command]
pub fn pkg_preview_manifest(install_path: String) -> Result<serde_json::Value, String> {
    // Body shared with the daemon arm (WP-19 slice 8).
    crate::server::shared::pkg_workspace::preview_manifest(&PathBuf::from(install_path))
}

/// Read a pkg-declared screenshot and return it as a base64 data URL the
/// webview can stuff into `<img src>`. The path must match one declared in
/// `manifest.screenshots[].path`; we resolve it against `install_path` and
/// canonicalize to defend against `../` escapes.
///
/// We go through a Tauri command (rather than enabling the asset protocol)
/// because screenshots are bounded (a handful per pkg, ~50KB each), the
/// browser caches the data URL after first render, and routing through the
/// kernel lets us enforce "must be declared in manifest" instead of
/// blanket-trusting any path under the pkgs dir.
#[tauri::command]
pub fn pkg_screenshot(
    kernel: State<'_, KernelState>,
    pkg_id: String,
    path: String,
) -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD as B64;

    let installed = kernel.0.status().installed;
    let summary = installed
        .iter()
        .find(|p| p.id == pkg_id)
        .ok_or_else(|| format!("pkg {pkg_id} not installed"))?;

    let install_path = PathBuf::from(&summary.install_path);
    let pkg = crate::pkg::manifest::Package::load(&install_path)
        .map_err(|e| format!("load manifest: {e:#}"))?;

    let declared = pkg.manifest.screenshots.iter().any(|s| s.path == path);
    if !declared {
        return Err(format!("screenshot {path:?} not declared in manifest"));
    }

    let full = install_path.join(&path);
    let canon_full = full
        .canonicalize()
        .map_err(|e| format!("canonicalize screenshot: {e}"))?;
    let canon_root = install_path
        .canonicalize()
        .map_err(|e| format!("canonicalize install_path: {e}"))?;
    if !canon_full.starts_with(&canon_root) {
        return Err("screenshot path escapes install_path".into());
    }

    let bytes = std::fs::read(&canon_full).map_err(|e| format!("read screenshot: {e}"))?;
    let mime = match path.rsplit_once('.').map(|(_, ext)| ext.to_lowercase()) {
        Some(ref e) if e == "png" => "image/png",
        Some(ref e) if e == "jpg" || e == "jpeg" => "image/jpeg",
        Some(ref e) if e == "webp" => "image/webp",
        Some(ref e) if e == "gif" => "image/gif",
        _ => "application/octet-stream",
    };
    Ok(format!("data:{mime};base64,{}", B64.encode(&bytes)))
}

/// Diagnostic: `(db_path, pkg_installed_count, ids)` straight from the
/// kernel's PaDb handle. Used to confirm the kernel is reading the same
/// SQLite file as external tooling expects. The queries live in
/// `server::shared::pkg_db` (WP-19 slice 6), which the daemon serves too.
pub use crate::server::shared::pkg_db::PkgDbDiag;

#[tauri::command]
pub fn pkg_db_diag(
    db: tauri::State<'_, std::sync::Arc<crate::commands::db::PaDb>>,
) -> Result<PkgDbDiag, String> {
    let db_clone = db.inner().clone();
    tauri::async_runtime::block_on(async move {
        crate::server::shared::pkg_db::db_diag(&db_clone).await
    })
}

// ─── pkg health (install-integrity check + cleanup) ──────────────────────────
//
// Surfaces broken/orphaned `pkg_installed` records the kernel skips at boot
// (missing/unreadable/unparseable manifest, api-incompatible) plus orphaned
// child `pkg_*` rows, and offers one-click removal. The kernel is the only
// writer of `pkg_installed`, so these route straight through it.

/// Scan for broken / orphaned install records. Read-only.
#[tauri::command]
pub fn pkg_health_scan(kernel: State<'_, KernelState>) -> Result<Vec<PkgHealthIssue>, String> {
    kernel.0.health_scan().map_err(|e| format!("{e:#}"))
}

/// Remove one health issue: a broken install record (its `pkg_installed` row +
/// child rows), or, for a pkgs-dir folder that failed to load, the folder,
/// retired to a recoverable `.uninstalled-<id>-<millis>` backup (never hard
/// deleted). Errors when nothing matched.
#[tauri::command]
pub fn pkg_health_remove(
    kernel: State<'_, KernelState>,
    pkg_id: String,
) -> Result<PurgeOutcome, String> {
    kernel
        .0
        .purge_install_record(&pkg_id)
        .map_err(|e| format!("{e:#}"))
}

/// Remove everything the health scan lists (records, pkgs-dir folders retired
/// to a backup, orphan rows), then rescan. The report says what was removed,
/// what failed and what is still there.
#[tauri::command]
pub fn pkg_health_remove_all(kernel: State<'_, KernelState>) -> Result<PurgeAllReport, String> {
    kernel.0.purge_all_broken().map_err(|e| format!("{e:#}"))
}

// ─── pkg_settings ────────────────────────────────────────────────────────────
//
// Per-package key/value settings backed by the `pkg_settings` table. Schema
// (used for default-fallback and the future Settings UI) is declared in the
// manifest under `settings.schema`. Get falls back to the schema default if
// no row exists yet — handy for first-launch reads before defaults have
// been seeded by `register()` (rare, but cheap insurance).

// The table read + merge is `crate::pkg::settings_values`, shared with the
// daemon (which takes the schema from its `--pkgs-dir` manifest index).
pub use crate::pkg::settings_values::PkgSettingsSnapshot;

#[tauri::command]
pub fn pkg_settings_get(
    settings: State<'_, PkgSettingsState>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
    pkg_id: String,
) -> Result<PkgSettingsSnapshot, String> {
    let schema = settings.0.schema_for(&pkg_id);
    let db_clone = db.inner().clone();
    tauri::async_runtime::block_on(async move {
        crate::pkg::settings_values::get(&db_clone, pkg_id, schema).await
    })
}

// ─── pkg_install_from_registry ───────────────────────────────────────────────
//
// Single-pkg installer. The TS registry-client owns signature verification of
// the registry index + dep resolution; by the time we land here the caller has
// already vetted that this `tarball` URL is the one named in the signed
// index, that `integrity` is the SRI digest npm shipped, and that `pkg_id`
// matches the manifest declared at this version.
//
// We still re-verify the tarball SHA-512 against `integrity` after download —
// that's the second leg of the trust chain (signed index → integrity → bytes).

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PkgInstallFromRegistryArgs {
    /// Direct tarball URL from `PkgVersion.tarball` (npm).
    pub tarball: String,
    /// `sha512-<base64>` SRI integrity from `PkgVersion.integrity` (npm).
    pub integrity: String,
    /// Manifest id, used as the install dir name and cross-checked against
    /// the manifest.json inside the tarball.
    pub pkg_id: String,
    /// Recorded as `InstallSource::Registry.url`. Typically equals `tarball`;
    /// passed separately so the FE can choose a more meaningful "origin" URL
    /// later (e.g. the index URL).
    pub source_url: String,
    /// The publisher's minisign public key, as named by the signed registry
    /// index for this pkg. Threaded straight into
    /// `InstallSource::Registry.publisher_key` and persisted on
    /// `pkg_installed.source_json`. The trust gate (`pkg::signature` +
    /// `pkg::trust`) verifies the manifest's `signature` against this key at
    /// install and on every boot replay; absent ⇒ the pkg installs and runs
    /// but is never trusted for elevated capabilities. The signed index does
    /// not carry per-pkg publisher keys yet (WP-06), so this is `None` today —
    /// the field is wired now so no shape change is needed when keys land.
    #[serde(default)]
    pub publisher_key: Option<String>,    /// Tags this install's progress events and is the handle
    /// `pkg_install_cancel` takes. The Store passes one id for every step of
    /// a dependency plan so they all land on the same row. Defaults to
    /// `pkg_id`.
    #[serde(default)]
    pub install_id: Option<String>,
}

/// Install a pkg from a registry. `scope` follows the same wire format as
/// `pkg_install_from_path`. Progress goes out as `pkg-install://progress`
/// events tagged with `args.install_id` (or the pkg id); see
/// `pkg::install_progress`.
#[tauri::command]
pub async fn pkg_install_from_registry(
    app: AppHandle,
    kernel: State<'_, KernelState>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
    args: PkgInstallFromRegistryArgs,
    scope: Option<String>,
) -> Result<PkgInstallResult, String> {
    let project_id = resolve_install_scope(db.inner().clone(), scope).await?;
    let install_id = args.install_id.clone().unwrap_or_else(|| args.pkg_id.clone());
    let reporter = InstallReporter::new(install_id, args.pkg_id.clone(), Arc::new(AppEmitSink(app)));
    install_from_registry_inner(kernel.0.clone(), args, project_id, &reporter)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Ask a running registry install to stop. Honoured up to the point it starts
/// registering; after that the answer is `too_late` and it finishes.
#[tauri::command]
pub fn pkg_install_cancel(install_id: String) -> CancelOutcome {
    request_cancel(&install_id)
}

async fn install_from_registry_inner(
    kernel: Arc<Kernel>,
    args: PkgInstallFromRegistryArgs,
    project_id: Option<String>,
    reporter: &InstallReporter,
) -> AnyResult<PkgInstallResult> {
    let pkgs_dir = kernel.pkgs_dir()?;
    // Stage path is a sibling of the final install dir. Both live under
    // pkgs_dir, so a successful untar + atomic rename never crosses
    // filesystems. Every scratch name carries the full pkg id (see
    // `install_scratch_paths`); leftovers from a crash mid-install are reaped
    // at boot by `uninstall_dir::sweep_install_scratch`.
    let final_dir = pkgs_dir.join(&args.pkg_id);
    let (staging_dir, tarball_path, backup_dir) =
        crate::pkg::uninstall_dir::install_scratch_paths(&pkgs_dir, &args.pkg_id);
    let mut steps = RegistryInstall {
        kernel,
        args,
        project_id,
        pkgs_dir,
        final_dir,
        staging_dir,
        tarball_path,
        backup_dir,
        expected: [0u8; 64],
        digest: None,
        manifest: serde_json::Value::Null,
        was_installed: false,
        swap_started: false,
        promoted: false,
    };
    let installed = run_install(reporter, &mut steps).await?;
    // WP-16 requires-resolution for the registry path is a follow-up
    // (the registry install flow has no catalog snapshot threaded yet).
    Ok(PkgInstallResult { installed, requires: None })
}

/// The real steps of a registry install, driven by
/// `install_progress::run_install` (which owns stage order, cancel and the
/// cleanup-on-failure call).
struct RegistryInstall {
    kernel: Arc<Kernel>,
    args: PkgInstallFromRegistryArgs,
    project_id: Option<String>,
    pkgs_dir: PathBuf,
    final_dir: PathBuf,
    staging_dir: PathBuf,
    tarball_path: PathBuf,
    backup_dir: PathBuf,
    /// The SRI digest the registry published.
    expected: [u8; 64],
    /// The digest of the bytes actually downloaded.
    digest: Option<[u8; 64]>,
    manifest: serde_json::Value,
    /// A previous version was registered when the swap began.
    was_installed: bool,
    /// We started stopping / moving the previous install aside.
    swap_started: bool,
    /// The new files are in `final_dir`.
    promoted: bool,
}

impl InstallSteps for RegistryInstall {
    type Output = InstalledSummary;

    async fn prepare(&mut self) -> AnyResult<()> {
        self.expected = parse_sri_sha512(&self.args.integrity)?;
        tokio::fs::create_dir_all(&self.pkgs_dir)
            .await
            .with_context(|| format!("create pkgs dir {}", self.pkgs_dir.display()))?;
        // Never resume a partial install: start fresh every time.
        if self.staging_dir.exists() {
            let _ = tokio::fs::remove_dir_all(&self.staging_dir).await;
        }
        if self.backup_dir.exists() {
            let _ = tokio::fs::remove_dir_all(&self.backup_dir).await;
        }
        if let Some(parent) = self.tarball_path.parent() {
            tokio::fs::create_dir_all(parent).await.ok();
        }
        Ok(())
    }

    async fn download(&mut self, rep: &InstallReporter) -> AnyResult<()> {
        let url = self.args.tarball.clone();
        let digest = download_tarball(&url, &self.tarball_path, rep)
            .await
            .with_context(|| format!("download {url}"))?;
        self.digest = Some(digest);
        Ok(())
    }

    async fn verify(&mut self) -> AnyResult<()> {
        let ok = self
            .digest
            .is_some_and(|d| constant_time_eq(&d, &self.expected));
        if !ok {
            return Err(anyhow!("tarball SHA-512 integrity mismatch — refusing to install"));
        }
        Ok(())
    }

    async fn extract(&mut self) -> AnyResult<()> {
        // Untar into staging, stripping npm's leading `package/` and
        // rejecting any entry that escapes the staging root.
        let (tarball, staging) = (self.tarball_path.clone(), self.staging_dir.clone());
        tokio::task::spawn_blocking(move || extract_tarball(&tarball, &staging))
            .await
            .map_err(|e| anyhow!("untar task join: {e}"))??;

        // Cross-check the unpacked manifest's id against the requested one.
        let manifest_path = self.staging_dir.join("manifest.json");
        let bytes = tokio::fs::read(&manifest_path)
            .await
            .with_context(|| format!("read manifest.json from {}", manifest_path.display()))?;
        self.manifest = serde_json::from_slice(&bytes)
            .with_context(|| format!("parse {}", manifest_path.display()))?;
        let manifest_id = self
            .manifest
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("manifest.json missing `id` field"))?;
        if manifest_id != self.args.pkg_id {
            return Err(anyhow!(
                "manifest id mismatch: tarball declares `{manifest_id}`, registry said `{}`",
                self.args.pkg_id
            ));
        }

        // Atomic-ish swap: backup existing, move staging, final.
        //
        // An existing install may still be running (long-lived MCP /
        // supervised sidecar with its cwd inside `final_dir`). On Windows
        // that holds the folder and the backup rename fails with os error
        // 32, so stop the pkg's children (and wait for them to exit) first.
        // The kernel re-registers it from the new files; if anything fails,
        // `cleanup` restores the old files and restarts it.
        let pkg_name = self
            .manifest
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&self.args.pkg_id)
            .to_string();
        self.was_installed = self.kernel.installed_summary(&self.args.pkg_id).is_some();
        self.swap_started = true;
        let stop_kernel = self.kernel.clone();
        let stop_id = self.args.pkg_id.clone();
        backup_existing_install(&self.final_dir, &self.backup_dir, &pkg_name, move || {
            stop_kernel.stop_pkg_processes(&stop_id)
        })
        .await?;
        if let Err(e) = tokio::fs::rename(&self.staging_dir, &self.final_dir).await {
            return Err(anyhow!(
                "promote staging dir to install: {} → {}: {e}",
                self.staging_dir.display(),
                self.final_dir.display()
            ));
        }
        self.promoted = true;
        Ok(())
    }

    async fn install_deps(&mut self, rep: &InstallReporter) -> AnyResult<()> {
        let dir = self.final_dir.clone();
        let rep = rep.clone();
        tokio::task::spawn_blocking(move || {
            crate::pkg::npm_install::materialize_npm_deps_with(&dir, Some(&rep))
        })
        .await
        .map_err(|e| anyhow!("dependency install join: {e}"))?
    }

    async fn register(&mut self) -> AnyResult<InstalledSummary> {
        let kernel = self.kernel.clone();
        let dir = self.final_dir.clone();
        let source = InstallSource::Registry {
            url: self.args.source_url.clone(),
            publisher_key: self.args.publisher_key.clone(),
        };
        let project_id = self.project_id.clone();
        tokio::task::spawn_blocking(move || kernel.install_from_path(&dir, source, project_id))
            .await
            .map_err(|e| anyhow!("kernel install task join: {e}"))?
    }

    fn has_services(&self) -> bool {
        let sidecars = self
            .manifest
            .get("sidecars")
            .and_then(|v| v.as_array())
            .is_some_and(|a| !a.is_empty());
        let long_lived_mcp = self
            .manifest
            .get("mcp")
            .and_then(|v| v.as_array())
            .is_some_and(|a| {
                a.iter()
                    .any(|m| m.get("lifecycle").and_then(|l| l.as_str()) == Some("long-lived"))
            });
        sidecars || long_lived_mcp
    }

    async fn finish(&mut self) {
        let _ = tokio::fs::remove_dir_all(&self.backup_dir).await;
        let _ = tokio::fs::remove_file(&self.tarball_path).await;
    }

    async fn cleanup(&mut self) {
        // Remove whatever this attempt put on disk, so a failed install
        // leaves no partial pkg directory and Retry starts clean.
        let partial = if self.promoted { &self.final_dir } else { &self.staging_dir };
        if partial.exists() {
            if let Err(e) = tokio::fs::remove_dir_all(partial).await {
                log::warn!("[pkg_install] remove partial install {}: {e}", partial.display());
            }
        }
        // Put the previous version back if it was moved aside.
        if self.backup_dir.exists() && !self.final_dir.exists() {
            if let Err(e) = tokio::fs::rename(&self.backup_dir, &self.final_dir).await {
                log::warn!(
                    "[pkg_install] restore previous install of `{}`: {e}",
                    self.args.pkg_id
                );
            }
        }
        let _ = tokio::fs::remove_file(&self.tarball_path).await;
        if self.swap_started && self.was_installed {
            restart_prior(self.kernel.clone(), &self.args.pkg_id).await;
        }
    }
}

/// Move an existing install dir aside to `backup_dir` so the staged one can
/// take its place. `stop` runs first — it must stop, and wait for, every
/// process of the pkg that could hold the dir open (see
/// `Kernel::stop_pkg_processes`). The rename then retries briefly
/// (`uninstall_dir::rename_with_retry`) for a handle that is just being
/// released. A no-op when `final_dir` doesn't exist (fresh install; `stop`
/// is not called). Errors name what still holds the dir when known.
async fn backup_existing_install<F>(
    final_dir: &Path,
    backup_dir: &Path,
    pkg_name: &str,
    stop: F,
) -> AnyResult<()>
where
    F: FnOnce() -> AnyResult<()> + Send + 'static,
{
    if !final_dir.exists() {
        return Ok(());
    }
    tokio::task::spawn_blocking(stop)
        .await
        .map_err(|e| anyhow!("stop running pkg join: {e}"))?
        .map_err(|e| {
            anyhow!(
                "can't replace the existing install of {pkg_name} at {}: {e:#}. Close it (or restart Ikenga) and try again",
                final_dir.display()
            )
        })?;
    let (from, to) = (final_dir.to_path_buf(), backup_dir.to_path_buf());
    tokio::task::spawn_blocking(move || crate::pkg::uninstall_dir::rename_with_retry(&from, &to))
        .await
        .map_err(|e| anyhow!("backup rename join: {e}"))?
        .map_err(|e| {
            anyhow!(
                "backup existing install: {} → {}: {e}. {pkg_name}'s processes were stopped, so something else (an editor, terminal or antivirus scan) still has files open in that folder — close it and try again",
                final_dir.display(),
                backup_dir.display()
            )
        })
}

/// Best-effort: re-register (and so restart) a pkg that
/// `stop_pkg_processes` stopped, after the registry swap failed and the old
/// files are back in place.
async fn restart_prior(kernel: Arc<Kernel>, pkg_id: &str) {
    let id = pkg_id.to_string();
    let res = tokio::task::spawn_blocking(move || kernel.reload_pkg(&id)).await;
    match res {
        Ok(Ok(_)) => log::info!("[pkg_install] restarted prior install of `{pkg_id}`"),
        Ok(Err(e)) => log::warn!("[pkg_install] restart prior `{pkg_id}` failed: {e:#}"),
        Err(e) => log::warn!("[pkg_install] restart prior `{pkg_id}` join: {e}"),
    }
}

/// Stream the tarball to disk while hashing it, reporting bytes received on
/// `rep` (with a percent when the server sends a length) and stopping when a
/// cancel arrives. Returns the SHA-512 of what was written; the caller
/// compares it against the published integrity. Removes the partial file on
/// any failure.
async fn download_tarball(url: &str, dest: &Path, rep: &InstallReporter) -> AnyResult<[u8; 64]> {
    let res = reqwest::get(url)
        .await
        .with_context(|| format!("GET {url}"))?
        .error_for_status()
        .with_context(|| format!("HTTP error from {url}"))?;
    let total = res.content_length().filter(|n| *n > 0);

    let mut file = tokio::fs::File::create(dest)
        .await
        .with_context(|| format!("create {}", dest.display()))?;
    let mut hasher = Sha512::new();
    let mut stream = res.bytes_stream();
    let mut received: u64 = 0;
    // Throttle: one event per whole percent, or per 256 KiB without a length.
    let mut last_reported: Option<u64> = None;
    rep.progress(InstallStage::Downloading, total.map(|_| 0.0), Some(0), total, None);
    while let Some(chunk) = stream.next().await {
        if rep.is_cancelled() {
            drop(file);
            let _ = tokio::fs::remove_file(dest).await;
            return Err(cancelled_error());
        }
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                let _ = tokio::fs::remove_file(dest).await;
                return Err(anyhow!("tarball stream read: {e}"));
            }
        };
        hasher.update(&bytes);
        if let Err(e) = file.write_all(&bytes).await {
            let _ = tokio::fs::remove_file(dest).await;
            return Err(anyhow!("write tarball chunk: {e}"));
        }
        received += bytes.len() as u64;
        let bucket = match total {
            Some(t) => received.saturating_mul(100) / t,
            None => received / (256 * 1024),
        };
        if last_reported != Some(bucket) {
            last_reported = Some(bucket);
            let percent = total.map(|t| (received as f64 / t as f64) * 100.0);
            rep.progress(InstallStage::Downloading, percent, Some(received), total, None);
        }
    }
    if let Err(e) = file.flush().await {
        let _ = tokio::fs::remove_file(dest).await;
        return Err(anyhow!("write tarball: {e}"));
    }
    drop(file);
    Ok(hasher.finalize().into())
}

/// Parse a `sha512-<base64>` SRI integrity string into a 64-byte digest.
fn parse_sri_sha512(s: &str) -> AnyResult<[u8; 64]> {
    let rest = s
        .strip_prefix("sha512-")
        .ok_or_else(|| anyhow!("integrity must start with `sha512-`: got {s}"))?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(rest)
        .with_context(|| format!("base64-decode integrity digest: {rest}"))?;
    if decoded.len() != 64 {
        return Err(anyhow!(
            "integrity digest must be 64 bytes, got {}",
            decoded.len()
        ));
    }
    let mut out = [0u8; 64];
    out.copy_from_slice(&decoded);
    Ok(out)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Untar a gzipped npm tarball into `dest_dir`. Strips the leading `package/`
/// component (npm convention). Rejects entries whose normalized path escapes
/// `dest_dir` (defends against `..` traversal and absolute paths).
fn extract_tarball(src: &Path, dest_dir: &Path) -> AnyResult<()> {
    std::fs::create_dir_all(dest_dir).with_context(|| format!("mkdir {}", dest_dir.display()))?;
    let file =
        std::fs::File::open(src).with_context(|| format!("open tarball {}", src.display()))?;
    let gz = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    archive.set_preserve_mtime(false);
    archive.set_overwrite(true);

    for entry in archive
        .entries()
        .with_context(|| format!("read entries in {}", src.display()))?
    {
        let mut entry = entry.with_context(|| "read tar entry")?;
        let entry_path = entry
            .path()
            .with_context(|| "decode tar entry path")?
            .into_owned();

        // Strip the `package/` prefix that npm pack always adds. Skip entries
        // outside that prefix (npm puts `package.json` etc. inside it; any
        // sibling top-level entry would be malformed).
        let stripped = match entry_path.strip_prefix("package") {
            Ok(p) => p,
            Err(_) => continue,
        };
        if stripped.as_os_str().is_empty() {
            continue;
        }

        // Reject `..` components and absolute paths. `Path::components()`
        // surfaces `ParentDir` explicitly; we walk and refuse if any appears.
        for comp in stripped.components() {
            use std::path::Component;
            match comp {
                Component::Normal(_) | Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(anyhow!(
                        "tarball entry escapes install root: {}",
                        entry_path.display()
                    ));
                }
            }
        }

        let target = dest_dir.join(stripped);
        // npm tarballs don't reliably include directory entries before the
        // files inside them, and `Entry::unpack` doesn't always mkdir parents
        // on Linux. Create them explicitly before unpacking.
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("mkdir -p parent of {}", target.display()))?;
        }
        entry
            .unpack(&target)
            .with_context(|| format!("unpack entry to {}", target.display()))?;
    }
    Ok(())
}

#[tauri::command]
pub fn pkg_settings_set(
    settings: State<'_, PkgSettingsState>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
    pkg_id: String,
    key: String,
    value: serde_json::Value,
) -> Result<(), String> {
    let schema = settings.0.schema_for(&pkg_id);
    crate::pkg::settings_values::check_writable(&pkg_id, schema.as_deref(), &key)?;
    let db_clone = db.inner().clone();
    tauri::async_runtime::block_on(async move {
        crate::pkg::settings_values::set(&db_clone, &pkg_id, &key, &value).await
    })
}

// ─── activity-bar badge (WP-11) ───────────────────────────────────────────────
//
// A pkg's own status dot/count on its activity-bar rail icon — e.g. the git
// pkg pushing dirty/ahead-behind. Set via the `host.pkg.setBadge` AppBridge
// verb (in-shell iframe path) or the `/iyke/pkg/badge-set` route (external /
// smoke-test path); both funnel into this one command. `None` clears the
// badge. Emits `pkg-badge-changed` so `usePkgActivityBarEntries` (which
// otherwise only refetches on install/uninstall/reload) picks it up without
// a poll.
#[tauri::command]
pub fn pkg_activity_bar_set_badge(
    app: AppHandle,
    activity_bar: State<'_, ActivityBarState>,
    pkg_id: String,
    badge: Option<ActivityBarBadge>,
) -> Result<(), String> {
    let found = activity_bar
        .0
        .set_badge(&pkg_id, badge.clone())
        .map_err(|e| format!("{e:#}"))?;
    if !found {
        return Err(format!("no activity-bar entry for pkg `{pkg_id}`"));
    }
    let _ = app.emit(
        "pkg-badge-changed",
        serde_json::json!({ "pkg_id": pkg_id, "badge": badge }),
    );
    Ok(())
}

// ─── skill actions (WP-13: dispatch-only lighthouse) ─────────────────────────
//
// A `kind: skill` pkg contributes actions under
// `<install_path>/<skills_dir>/<skill>/actions/*.md`. We resolve the install
// path from the kernel snapshot, load the manifest to read its `skills` dir,
// and parse each action file's YAML frontmatter. See `pkg::skill_actions`.

/// Resolve an installed pkg's on-disk root + skills dir from the kernel
/// snapshot, then discover its skill actions. Returns `[]` for unknown ids,
/// non-skill pkgs, or pkgs without a `skills` dir (never errors — a missing
/// skills dir is a normal "this pkg has no actions" case).
#[tauri::command]
pub fn list_skill_actions(
    kernel: State<'_, KernelState>,
    pkg_id: String,
) -> Vec<crate::pkg::skill_actions::SkillAction> {
    let installed = kernel.0.status().installed;
    let Some(summary) = installed.iter().find(|p| p.id == pkg_id) else {
        tracing::warn!(%pkg_id, "list_skill_actions: pkg not installed");
        return Vec::new();
    };
    let install_path = PathBuf::from(&summary.install_path);
    // WP-17: pkgs no longer bundle skills — actions are discovered by following
    // the manifest's `requires` to the standalone skill primitives in the Ọba
    // store. Load the manifest to read `requires` (cheap — one small JSON).
    let pkg = match crate::pkg::manifest::Package::load(&install_path) {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(%pkg_id, error = %format!("{e:#}"), "list_skill_actions: manifest load failed");
            return Vec::new();
        }
    };
    let Some(store) = crate::commands::claude_config::store_root() else {
        return Vec::new();
    };
    crate::pkg::skill_actions::list_actions_for_pkg(&pkg_id, &pkg.manifest.requires, &store)
}

/// List skill actions across every installed pkg. Pkgs that fail to load or
/// require no skills simply contribute nothing.
#[tauri::command]
pub fn list_all_skill_actions(
    kernel: State<'_, KernelState>,
) -> Vec<crate::pkg::skill_actions::SkillAction> {
    let installed = kernel.0.status().installed;
    let Some(store) = crate::commands::claude_config::store_root() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for summary in &installed {
        let install_path = PathBuf::from(&summary.install_path);
        let Ok(pkg) = crate::pkg::manifest::Package::load(&install_path) else {
            continue;
        };
        out.extend(crate::pkg::skill_actions::list_actions_for_pkg(
            &summary.id,
            &pkg.manifest.requires,
            &store,
        ));
    }
    out
}

/// The single FE-facing gate for **elevated** host capabilities (ADR-017 /
/// trusted-pkg tier). Resolves the pkg's trust state the same way the
/// secret-injection path does (`Package::load` off disk → `trust::evaluate`
/// → `TrustState::is_trusted_for_elevated()`) and returns the boolean.
///
/// Wave-2 elevated verbs (`host.fetch` / `host.invoke`, WP-04/05) call this
/// FE-side in `dispatchHostCall` as `pkgDeclaresCapability(pkgId, '<cap>') &&
/// pkgIsTrustedForElevated(pkgId)`, then the matching Rust command **re-checks**
/// the same gate server-side (the FE check is fail-fast UX only — a hostile
/// iframe could skip it). Named-secret injection (WP-03) gates entirely inside
/// `pkg_content_html` and doesn't need this command, but it shares the exact
/// `trust::resolve_elevated_trust` helper so all three verbs agree.
///
/// Fail-closed: un-installed / un-loadable / un-evaluable → `false`.
#[tauri::command]
pub async fn pkg_is_trusted_for_elevated(
    app: tauri::AppHandle,
    kernel: State<'_, KernelState>,
    db: State<'_, Arc<crate::commands::db::PaDb>>,
    pkg_id: String,
) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    Ok(crate::pkg::trust::resolve_elevated_trust(&pool, &kernel.0, &app_data, &pkg_id).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Reinstall over an existing install: the pkg's processes are stopped
    /// (and waited for) BEFORE the existing dir is renamed to `.bak-<id>`.
    #[tokio::test]
    async fn install_over_existing_stops_children_before_backup() {
        let pkgs = tempfile::tempdir().unwrap();
        let final_dir = pkgs.path().join("com.ikenga.meetings");
        let backup_dir = pkgs.path().join(".bak-com.ikenga.meetings");
        std::fs::create_dir_all(final_dir.join("mcp")).unwrap();
        std::fs::write(final_dir.join("manifest.json"), "{}").unwrap();

        let stopped = Arc::new(AtomicBool::new(false));
        let (flag, dir_at_stop) = (stopped.clone(), final_dir.clone());
        backup_existing_install(&final_dir, &backup_dir, "Meetings", move || {
            // The dir must still be in place: nothing was moved yet.
            assert!(dir_at_stop.join("manifest.json").exists());
            flag.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await
        .expect("backup");
        assert!(stopped.load(Ordering::SeqCst), "children were not stopped");
        assert!(!final_dir.exists());
        assert!(backup_dir.join("manifest.json").exists());
    }

    /// If a child can't be stopped, nothing is renamed and the error names
    /// the holder.
    #[tokio::test]
    async fn install_over_existing_reports_process_that_would_not_stop() {
        let pkgs = tempfile::tempdir().unwrap();
        let final_dir = pkgs.path().join("com.ikenga.meetings");
        let backup_dir = pkgs.path().join(".bak-com.ikenga.meetings");
        std::fs::create_dir_all(&final_dir).unwrap();
        let err = backup_existing_install(&final_dir, &backup_dir, "Meetings", || {
            Err(anyhow!("a Meetings process is still running (pid 43456)"))
        })
        .await
        .expect_err("stop failure must abort the swap");
        let msg = format!("{err:#}");
        assert!(msg.contains("a Meetings process is still running (pid 43456)"), "{msg}");
        assert!(final_dir.exists(), "existing install must be left in place");
        assert!(!backup_dir.exists());
    }

    /// Fresh install: no existing dir, so nothing to stop.
    #[tokio::test]
    async fn fresh_install_does_not_stop_anything() {
        let pkgs = tempfile::tempdir().unwrap();
        let final_dir = pkgs.path().join("com.new");
        let backup_dir = pkgs.path().join(".bak-com.new");
        backup_existing_install(&final_dir, &backup_dir, "New", || {
            panic!("stop must not run for a fresh install")
        })
        .await
        .unwrap();
        assert!(!backup_dir.exists());
    }

    // ── DEC-71: the Default project is personal scope ─────────────────────

    #[test]
    fn explicit_project_default_resolves_to_personal() {
        assert_eq!(parse_explicit_scope("project:default"), Ok(None));
        assert_eq!(parse_explicit_scope("workspace"), Ok(None));
        assert_eq!(
            parse_explicit_scope("project:kinnect"),
            Ok(Some("kinnect".to_string()))
        );
        assert!(parse_explicit_scope("project:").is_err());
        assert!(parse_explicit_scope("default").is_err());
    }

    #[test]
    fn null_scope_under_default_project_resolves_to_personal() {
        assert_eq!(active_project_scope("default".to_string()), None);
        assert_eq!(
            active_project_scope("kinnect".to_string()),
            Some("kinnect".to_string())
        );
    }
}
