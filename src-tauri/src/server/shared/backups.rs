//! Local `.ikbak` backup listing, deletion, export, import, and NDJSON
//! migration tools shared between desktop and daemon (WP-19 / WP-B).

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::backup_paths::{self, Move};
use super::backup_actions::{self, Ticked};
use super::backup_files::{self, File, Kind};
use super::backup_settings::{self, SettingsPreview};
use super::backup_swap::{self, Failed, Off};

/// Subdirectory of the local data dir that holds `.ikbak` bundles.
pub const BACKUPS_DIR: &str = "backups";
pub const EXPORTS_DIR: &str = "exports";
pub const BACKUP_FORMAT_VERSION: u32 = 3;
pub const BACKUP_SCHEMA_VERSION: i64 = 7;
/// What a server takes: an upload is held in memory.
pub const MAX_BACKUP_SIZE_BYTES: u64 = 100 * 1024 * 1024; // 100 MB
/// What the desktop writes and reads, from file to file. The same for both, so a backup
/// that could be made can be restored.
pub const MAX_DESKTOP_BACKUP_BYTES: u64 = 4 * 1024 * 1024 * 1024 - 1;
pub const STAGED_DIR: &str = "staged-restore";
pub const STAGED_DB_NAME: &str = "ikenga.db.new";
pub const LIVE_DB_NAME: &str = "ikenga.db";

/// Test-only fault trigger: when this file exists in a data dir, the restore
/// into that data dir fails right after the swap. Per data dir, so a test that
/// plants it cannot affect another test running in the same process.
#[cfg(test)]
pub const TEST_POST_SWAP_FAULT_MARKER: &str = ".test-inject-post-swap-fault";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PathMode {
    Raw,
    Tokenized,
    Bundled,
}

impl Default for PathMode {
    fn default() -> Self {
        PathMode::Raw
    }
}

/// Recorded for any path that couldn't be tokenized (lives outside `$HOME`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathWarning {
    pub table: String,
    pub column: String,
    pub value: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PkgEntry {
    pub id: String,
    pub version: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format_version: u32,
    pub schema_version: i64,
    pub created_at: String,
    pub hostname: String,
    pub username: String,
    pub path_mode: PathMode,
    pub home_dir: Option<String>,
    pub has_secrets: bool,
    pub pkg_count: u32,
    #[serde(default)]
    pub path_warnings: Vec<PathWarning>,
}

impl BackupManifest {
    pub fn new(
        path_mode: PathMode,
        home_dir: Option<String>,
        has_secrets: bool,
        pkg_count: u32,
        path_warnings: Vec<PathWarning>,
    ) -> Self {
        Self {
            format_version: BACKUP_FORMAT_VERSION,
            schema_version: BACKUP_SCHEMA_VERSION,
            created_at: chrono::Utc::now().to_rfc3339(),
            hostname: std::env::var("HOSTNAME")
                .or_else(|_| std::env::var("HOST"))
                .unwrap_or_else(|_| "unknown".into()),
            username: std::env::var("USER").unwrap_or_else(|_| "unknown".into()),
            path_mode,
            home_dir,
            has_secrets,
            pkg_count,
            path_warnings,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupSummary {
    pub path: String,
    pub created_at: String,
    pub size_bytes: u64,
    pub schema_version: i64,
    pub has_secrets: bool,
    pub pkg_count: u32,
    pub path_mode: PathMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportResult {
    pub path: String,
    pub size_bytes: u64,
    pub secrets_count: u32,
    pub pkg_count: u32,
    pub path_warnings_count: u32,
    #[serde(alias = "bytesBase64", skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,
    /// What isn't in it although the person has it, each in a sentence.
    pub left_out: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum SchemaAction {
    Match,
    Forward { from: i64, to: i64 },
    NewerThanApp { backup: i64, app: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreview {
    pub manifest: BackupManifest,
    pub size_bytes: u64,
    pub schema_action: SchemaAction,
    pub pkgs: Vec<PkgEntry>,
    #[serde(flatten)]
    pub brings: Brings,
}

/// What a restore would do here, beside replacing the database.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Brings {
    /// The home folder here.
    pub to_home: Option<String>,
    /// The backup names a home folder, and it is another one.
    pub other_home: bool,
    /// `None`: the backup holds none.
    pub settings: Option<SettingsPreview>,
    /// The person's own shortcuts and actions. `None`: the backup holds none.
    pub actions: Option<backup_actions::Preview>,
    pub allows: Vec<Allowed>,
}

/// Something that is allowed in the backup and isn't here. It is in the database, so it comes
/// back with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Allowed {
    /// Requests are answered from Ikenga.
    Answers,
    /// A package keeps what it was allowed to do.
    Package { id: String },
}

/// What a person chose to bring back.
#[derive(Debug, Clone, Copy, Default)]
pub struct ImportChoice {
    /// Move what is in the backup's home folder to the one here. `None`: if it was made to be
    /// moved.
    pub move_home: Option<bool>,
    pub settings: bool,
    /// The parts of [`backup_actions`]. Nothing of them comes without [`Self::seen`].
    pub ticked: Ticked,
    /// [`backup_actions::Preview::seen`] of what the person was shown.
    pub seen: Option<[u8; 32]>,
}

/// `seen`, as the window has it. One that can't be read is one that doesn't fit.
pub fn seen(text: Option<&str>) -> Option<[u8; 32]> {
    text.map(|t| {
        let bytes = hex::decode(t).unwrap_or_default();
        bytes.try_into().unwrap_or([0; 32])
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportResult {
    pub staged_at: String,
    pub requires_restart: bool,
    pub secrets_staged: bool,
    #[serde(default)]
    pub settings_restored: bool,
    /// Where the settings of before are, or will be after the restart.
    #[serde(default)]
    pub settings_aside: Option<String>,
    /// The parts of the shortcuts and actions that come back.
    pub shortcuts_restored: bool,
    pub commands_restored: bool,
    /// Where today's shortcuts and actions are, or will be.
    pub actions_aside: Vec<String>,
    /// A backup of what was here before, made first.
    #[serde(default)]
    pub safety_copy: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NdjsonTableSummary {
    pub table: String,
    pub rows: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NdjsonExportResult {
    pub dir: String,
    pub table_count: usize,
    pub row_count: u64,
    pub tables: Vec<NdjsonTableSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NdjsonLoadResult {
    pub table_count: usize,
    pub row_count: u64,
}

pub fn read_manifest(zip_path: &Path) -> Result<BackupManifest, String> {
    let bytes = read_zip_bytes_limited(zip_path, "manifest.json", 1024 * 1024)?;
    serde_json::from_slice(&bytes).map_err(|e| format!("parse manifest: {e}"))
}

pub fn read_zip_bytes(zip_path: &Path, name: &str) -> Result<Vec<u8>, String> {
    read_zip_bytes_limited(zip_path, name, MAX_BACKUP_SIZE_BYTES)
}

pub fn read_zip_bytes_limited(zip_path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;
    let mut entry = archive.by_name(name).map_err(|e| format!("{name}: {e}"))?;
    let mut buf = Vec::new();
    let mut limited = (&mut entry).take(limit + 1);
    let n = limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("read {name}: {e}"))?;
    if n as u64 > limit {
        return Err(format!(
            "zip entry `{name}` decompressed size exceeds maximum allowed ({limit} bytes)"
        ));
    }
    Ok(buf)
}

pub fn list(dir: &Path) -> Result<Vec<BackupSummary>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("read backups dir: {e}"))? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("ikbak") {
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        match read_manifest(&path) {
            Ok(m) => out.push(BackupSummary {
                path: path.to_string_lossy().into_owned(),
                created_at: m.created_at,
                size_bytes: size,
                schema_version: m.schema_version,
                has_secrets: m.has_secrets,
                pkg_count: m.pkg_count,
                path_mode: m.path_mode,
            }),
            Err(_) => out.push(BackupSummary {
                path: path.to_string_lossy().into_owned(),
                created_at: String::new(),
                size_bytes: size,
                schema_version: 0,
                has_secrets: false,
                pkg_count: 0,
                path_mode: PathMode::Raw,
            }),
        }
    }
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(out)
}

pub fn delete(dir: &Path, path: &str) -> Result<(), String> {
    let target = Path::new(path);
    let canon_target = fs::canonicalize(target).map_err(|e| format!("canon target: {e}"))?;
    let canon_allowed = fs::canonicalize(dir).map_err(|e| format!("canon allowed: {e}"))?;
    if !canon_target.starts_with(&canon_allowed) {
        return Err(format!(
            "refusing to delete file outside backups dir: {}",
            target.display()
        ));
    }
    fs::remove_file(&canon_target).map_err(|e| format!("delete: {e}"))
}

// ─── SQLite helpers ──────────────────────────────────────────────────────────

/// The database at `path`. Not as an address: a `?`, `#` or `%` in a folder's name would
/// be read as a part of one.
pub(crate) fn db_at(path: &Path, read_only: bool) -> sqlx::sqlite::SqliteConnectOptions {
    let options = sqlx::sqlite::SqliteConnectOptions::new().filename(path);
    if read_only {
        options.read_only(true)
    } else {
        options.create_if_missing(true)
    }
}

/// Of this computer alone, and found or heard again where they are gone.
const NOT_IN_BACKUPS: [&str; 2] = ["session_costs", "past_sessions"];

/// Take them out of the copy of the database that goes into a backup.
async fn leave_out(snapshot: &Path) -> Result<(), String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(snapshot, false))
        .await
        .map_err(|e| format!("open snapshot: {e}"))?;
    let done = async {
        let mut db = pool.acquire().await?;
        sqlx::query("PRAGMA secure_delete = ON").execute(&mut *db).await?;
        for table in NOT_IN_BACKUPS {
            let there: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE name = ?")
                .bind(table)
                .fetch_one(&mut *db)
                .await?;
            if there > 0 {
                sqlx::query(&format!("DELETE FROM {table}")).execute(&mut *db).await?;
            }
        }
        Ok::<_, sqlx::Error>(())
    }
    .await;
    pool.close().await;
    done.map_err(|e| format!("leave out what isn't for a backup: {e}"))
}

pub async fn vacuum_into(src: &Path, dest: &Path) -> Result<(), String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(src, true))
        .await
        .map_err(|e| format!("open source db: {e}"))?;
    let stmt = format!(
        "VACUUM INTO '{}'",
        dest.display().to_string().replace('\'', "''")
    );
    sqlx::query(&stmt)
        .execute(&pool)
        .await
        .map_err(|e| format!("VACUUM INTO failed: {e}"))?;
    pool.close().await;
    Ok(())
}

pub async fn read_installed_pkgs(db_path: &Path) -> Result<Vec<PkgEntry>, String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(db_path, true))
        .await
        .map_err(|e| format!("open snapshot: {e}"))?;
    let rows: Result<Vec<(String, String, i64)>, _> =
        sqlx::query_as("SELECT id, version, enabled FROM pkg_installed ORDER BY id")
            .fetch_all(&pool)
            .await;
    pool.close().await;
    match rows {
        Ok(rows) => Ok(rows
            .into_iter()
            .map(|(id, version, enabled)| PkgEntry {
                id,
                version,
                enabled: enabled != 0,
            })
            .collect()),
        Err(e) => {
            tracing::warn!("pkg_installed query failed: {e}");
            Ok(Vec::new())
        }
    }
}

pub fn read_pkgs_from_zip(zip_path: &Path) -> Result<Vec<PkgEntry>, String> {
    match read_zip_bytes_limited(zip_path, "installed-pkgs.json", 10 * 1024 * 1024) {
        Ok(bytes) => {
            serde_json::from_slice::<Vec<PkgEntry>>(&bytes).map_err(|e| format!("parse pkgs: {e}"))
        }
        Err(_) => Ok(Vec::new()),
    }
}

pub fn current_home_dir() -> Option<String> {
    crate::platform::home_dir().map(|p| p.to_string_lossy().into_owned())
}

// ─── Export & Import Archive ─────────────────────────────────────────────────

/// Secrets already encrypted, and how many.
pub type Sealed = (Vec<u8>, u32);

/// Write a backup to `dest`: the database, the list of packages, the settings of the person
/// at `home` and, if given, their secrets. Whatever was at `dest` stays until it is complete.
pub async fn write_backup(
    data_dir: &Path,
    home: Option<&Path>,
    dest: &Path,
    path_mode: PathMode,
    secrets: Option<Sealed>,
    max: u64,
) -> Result<ExportResult, String> {
    if path_mode == PathMode::Bundled {
        return Err("bundled path mode is not implemented".into());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir dest parent: {e}"))?;
    }
    let active_db = [LIVE_DB_NAME, "pa.db"]
        .iter()
        .map(|name| data_dir.join(name))
        .find(|p| p.exists())
        .ok_or_else(|| {
            format!(
                "no database found at {}",
                data_dir.join(LIVE_DB_NAME).display()
            )
        })?;
    let size = fs::metadata(&active_db).map(|m| m.len()).unwrap_or(0);
    if size > max {
        return Err(format!(
            "database size ({size} bytes) exceeds maximum backup limit ({max} bytes)"
        ));
    }
    let settings = match home {
        Some(home) => backup_settings::read_for_backup(home)?,
        None => None,
    };
    let (own, left_out) = home
        .map(backup_actions::read_for_backup)
        .unwrap_or_default();

    let id = uuid::Uuid::new_v4().simple();
    let snapshot = data_dir.join(format!("{LIVE_DB_NAME}.export-{id}.tmp"));
    let snapshot_guard = TmpFileGuard(snapshot.clone());
    vacuum_into(&active_db, &snapshot).await?;
    leave_out(&snapshot).await?;

    // Read before the paths in it are marked.
    let pkgs = read_installed_pkgs(&snapshot).await.unwrap_or_default();
    let home = home
        .map(|h| h.to_string_lossy().into_owned())
        .or_else(current_home_dir);
    let warnings = match (path_mode, &home) {
        (PathMode::Tokenized, Some(home)) => backup_paths::mark_home(&snapshot, home).await?,
        (PathMode::Tokenized, None) => return Err("tokenized mode requires HOME".into()),
        _ => Vec::new(),
    };
    let warnings_count = warnings.len() as u32;
    let secrets_count = secrets.as_ref().map_or(0, |(_, n)| *n);
    let manifest = BackupManifest::new(
        path_mode,
        home,
        secrets.is_some(),
        pkgs.len() as u32,
        warnings,
    );
    let manifest_json =
        serde_json::to_vec_pretty(&manifest).map_err(|e| format!("serialize manifest: {e}"))?;
    let pkgs_json = serde_json::to_vec_pretty(&pkgs).map_err(|e| format!("serialize pkgs: {e}"))?;

    let part = dest.with_extension(format!("{id}.part"));
    let part_guard = TmpFileGuard(part.clone());
    let write = || -> Result<(), String> {
        let packed = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let mut zip = zip::ZipWriter::new(create_private(&part)?);
        let mut entry = |name: &str, options, from: &mut dyn Read| -> Result<(), String> {
            zip.start_file::<_, ()>(name, options)
                .map_err(|e| format!("write {name}: {e}"))?;
            std::io::copy(from, &mut zip).map_err(|e| format!("write {name}: {e}"))?;
            Ok(())
        };
        entry("manifest.json", packed, &mut manifest_json.as_slice())?;
        let mut db = fs::File::open(&snapshot).map_err(|e| format!("read snapshot: {e}"))?;
        entry("app.db", stored, &mut db)?;
        entry("installed-pkgs.json", packed, &mut pkgs_json.as_slice())?;
        if let Some(settings) = &settings {
            entry(backup_settings::ENTRY, packed, &mut settings.as_slice())?;
        }
        for (name, bytes) in [
            (backup_actions::ACTIONS_ENTRY, &own.actions),
            (backup_actions::KEYS_ENTRY, &own.keys),
        ] {
            if let Some(bytes) = bytes {
                entry(name, packed, &mut bytes.as_slice())?;
            }
        }
        if let Some((sealed, _)) = &secrets {
            entry("secrets.age", stored, &mut sealed.as_slice())?;
        }
        let file = zip.finish().map_err(|e| format!("finish zip: {e}"))?;
        file.sync_all().map_err(|e| format!("finish zip: {e}"))
    };
    write()?;
    fs::rename(&part, dest).map_err(|e| format!("write {}: {e}", dest.display()))?;
    drop(part_guard);
    snapshot_guard.delete().await;

    Ok(ExportResult {
        path: dest.to_string_lossy().into_owned(),
        size_bytes: fs::metadata(dest).map(|m| m.len()).unwrap_or(0),
        secrets_count,
        pkg_count: pkgs.len() as u32,
        path_warnings_count: warnings_count,
        bytes_base64: None,
        left_out,
    })
}

/// Deletes a working copy, also when its owner is dropped half-way.
struct TmpFileGuard(PathBuf);

impl TmpFileGuard {
    /// Delete it now. A database that was just closed is let go of a moment later, by a task
    /// that needs its turn, and until then Windows won't delete the file.
    async fn delete(self) {
        for _ in 0..100 {
            match fs::remove_file(&self.0) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                _ => return,
            }
        }
        tracing::warn!("[backup] {} couldn't be deleted", self.0.display());
    }
}

impl Drop for TmpFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Settings and conversations are in it: for its owner's eyes.
fn create_private(path: &Path) -> Result<fs::File, String> {
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)
        .map_err(|e| format!("create {}: {e}", path.display()))
}

/// Before a restore replaces anything: a backup of what is here now, among the others.
pub async fn write_safety_copy(
    data_dir: &Path,
    home: Option<&Path>,
    backups_dir: &Path,
    max: u64,
) -> Result<String, String> {
    let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
    let dest = backups_dir.join(format!("{SAFETY_COPY}-{stamp}.ikbak"));
    write_backup(data_dir, home, &dest, PathMode::Tokenized, None, max)
        .await
        .map(|made| made.path)
        .map_err(|e| {
            format!("a backup of what is here now couldn't be made, so nothing was changed: {e}")
        })
}

/// What the name of such a copy begins with.
pub const SAFETY_COPY: &str = "before-restore";

/// [`write_backup`] for a server, with the file's contents if asked for.
pub async fn export_backup_zip(
    data_dir: &Path,
    home: Option<&Path>,
    dest: &Path,
    path_mode: PathMode,
    return_bytes: bool,
) -> Result<ExportResult, String> {
    let mut made =
        write_backup(data_dir, home, dest, path_mode, None, MAX_BACKUP_SIZE_BYTES).await?;
    if return_bytes {
        let bytes = fs::read(dest).map_err(|e| format!("read created zip: {e}"))?;
        use base64::Engine as _;
        made.bytes_base64 = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
    }
    Ok(made)
}

pub fn validate_backup_zip(
    zip_path: &Path,
    max: u64,
) -> Result<(BackupManifest, SchemaAction, Vec<PkgEntry>), String> {
    let metadata = fs::metadata(zip_path).map_err(|e| format!("metadata: {e}"))?;
    if metadata.len() > max {
        return Err(format!(
            "backup file size ({} bytes) exceeds maximum allowed ({} bytes)",
            metadata.len(),
            max
        ));
    }

    let file = fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;

    let mut total_uncompressed: u64 = 0;
    let allowed_entries = [
        "manifest.json",
        "app.db",
        "pa.db",
        "ikenga.db",
        "installed-pkgs.json",
        "secrets.age",
        backup_settings::ENTRY,
        backup_actions::ACTIONS_ENTRY,
        backup_actions::KEYS_ENTRY,
    ];
    let mut seen_entries = std::collections::HashSet::new();

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("zip entry {i}: {e}"))?;
        let name = entry
            .name()
            .map_err(|e| format!("zip entry {i}: {e}"))?
            .into_owned();

        // 1. Duplicate entry check
        if !seen_entries.insert(name.clone()) {
            return Err(format!("refusing duplicate zip entry `{name}`"));
        }

        // 2. Zip Slip check
        if name.contains("..") || name.starts_with('/') || name.starts_with('\\') {
            return Err(format!("refusing malicious zip entry path `{name}`"));
        }

        // 3. Allowlist of valid backup entry names
        if !allowed_entries.contains(&name.as_str()) {
            return Err(format!(
                "refusing unknown or unauthorized zip entry `{name}`"
            ));
        }

        // 4. Zip bomb check - declared size
        let declared_size = entry.size();
        if declared_size > max {
            return Err(format!(
                "zip entry `{name}` uncompressed size ({declared_size}) exceeds maximum"
            ));
        }

        // 5. Zip bomb check - stream with take(MAX+1) to verify actual decompressed bytes
        let mut limited = (&mut entry).take(max + 1);
        let actual_size = std::io::copy(&mut limited, &mut std::io::sink())
            .map_err(|e| format!("verify entry `{name}`: {e}"))?;
        if actual_size > max {
            return Err(format!(
                "zip entry `{name}` decompressed size exceeds maximum ({max} bytes)"
            ));
        }

        total_uncompressed += actual_size;
        if total_uncompressed > 2 * max {
            return Err("total uncompressed backup size exceeds maximum allowed".to_string());
        }
    }

    let manifest = read_manifest(zip_path)?;
    if manifest.format_version > BACKUP_FORMAT_VERSION {
        return Err(format!(
            "unsupported backup format_version {} (supported up to {})",
            manifest.format_version, BACKUP_FORMAT_VERSION
        ));
    }

    let schema_action = match manifest.schema_version.cmp(&BACKUP_SCHEMA_VERSION) {
        std::cmp::Ordering::Equal => SchemaAction::Match,
        std::cmp::Ordering::Less => SchemaAction::Forward {
            from: manifest.schema_version,
            to: BACKUP_SCHEMA_VERSION,
        },
        std::cmp::Ordering::Greater => SchemaAction::NewerThanApp {
            backup: manifest.schema_version,
            app: BACKUP_SCHEMA_VERSION,
        },
    };

    let pkgs = read_pkgs_from_zip(zip_path).unwrap_or_default();
    Ok((manifest, schema_action, pkgs))
}

pub fn extract_app_db(zip_path: &Path, dest: &Path, max: u64) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;

    let db_name = if archive.by_name("app.db").is_ok() {
        "app.db"
    } else if archive.by_name("pa.db").is_ok() {
        "pa.db"
    } else if archive.by_name("ikenga.db").is_ok() {
        "ikenga.db"
    } else {
        return Err("archive missing db member (app.db / pa.db / ikenga.db)".to_string());
    };

    let mut entry = archive
        .by_name(db_name)
        .map_err(|e| format!("{db_name}: {e}"))?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    let mut out = fs::File::create(dest).map_err(|e| format!("create staged db: {e}"))?;
    let mut limited = (&mut entry).take(max + 1);
    let copied =
        std::io::copy(&mut limited, &mut out).map_err(|e| format!("write staged db: {e}"))?;
    if copied > max {
        let _ = fs::remove_file(dest);
        return Err(format!(
            "zip entry `{db_name}` decompressed size exceeds maximum allowed ({max} bytes)"
        ));
    }
    Ok(())
}

/// An entry of the archive, if it has that.
fn archived(zip_path: &Path, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let archive = zip::ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;
    let there = archive.index_for_name(name).is_some();
    drop(archive);
    there
        .then(|| read_zip_bytes_limited(zip_path, name, limit))
        .transpose()
}

/// Whether the paths in this backup move, given what the person chose.
fn moves(manifest: &BackupManifest, choice: ImportChoice) -> bool {
    choice
        .move_home
        .unwrap_or(manifest.path_mode == PathMode::Tokenized)
}

/// Make the backup's database one for this computer: sound, and with its paths where they
/// belong. `db` is a copy that nothing uses yet.
pub async fn settle_db(
    db: &Path,
    manifest: &BackupManifest,
    choice: ImportChoice,
    to_home: Option<&str>,
) -> Result<(), String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(db, true))
        .await
        .map_err(|e| format!("open the backup's database: {e}"))?;
    let check: Result<String, _> = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_one(&pool)
        .await;
    pool.close().await;
    match check {
        Ok(ok) if ok == "ok" => {}
        Ok(what) => return Err(format!("the backup's database is damaged: {what}")),
        Err(e) => return Err(format!("the backup's database is damaged: {e}")),
    }
    let from = manifest.home_dir.as_deref();
    if moves(manifest, choice) {
        let to =
            to_home.ok_or("your home folder isn't known, so its paths can't be moved there")?;
        backup_paths::move_home(db, from, to).await?;
    } else if let (PathMode::Tokenized, Some(from)) = (manifest.path_mode, from) {
        // Only the marks, back to what they stood for.
        backup_paths::move_home(db, None, from).await?;
    }
    Ok(())
}

/// The settings a restore would leave. `db` as [`settle_db`] left it.
pub async fn plan_settings(
    zip_path: &Path,
    db: &Path,
    manifest: &BackupManifest,
    choice: ImportChoice,
    home: &Path,
) -> Result<Option<backup_settings::Planned>, String> {
    let archived = archived(zip_path, backup_settings::ENTRY, backup_settings::MAX_BYTES)?;
    let here = tokio::task::spawn_blocking(backup_settings::Here::look)
        .await
        .map_err(|e| format!("look for shells: {e}"))?;
    let to = home.to_string_lossy();
    let moved =
        moves(manifest, choice).then(|| Move::new(manifest.home_dir.as_deref(), to.as_ref()));
    backup_settings::plan(archived.as_deref(), db, moved, home, &here).await
}

/// The shortcuts and actions a restore would leave.
pub fn plan_actions(
    zip_path: &Path,
    manifest: &BackupManifest,
    choice: ImportChoice,
    home: &Path,
) -> Result<Option<backup_actions::Planned>, String> {
    let read = |name| archived(zip_path, name, backup_actions::MAX_BYTES);
    let archived = backup_actions::Archived {
        actions: read(backup_actions::ACTIONS_ENTRY)?,
        keys: read(backup_actions::KEYS_ENTRY)?,
    };
    let (from, to) = (manifest.home_dir.as_deref(), home.to_string_lossy());
    let moved = moves(manifest, choice).then(|| Move::new(from, to.as_ref()));
    backup_actions::plan(&archived, from, moved, home)
}

/// What of the person's files the restore puts in place, as they chose. `db` as [`settle_db`]
/// left it.
pub struct FilesToPut {
    pub files: Vec<File>,
    pub settings: bool,
    pub ticked: Ticked,
}

impl FilesToPut {
    pub async fn plan(
        zip_path: &Path,
        db: &Path,
        manifest: &BackupManifest,
        choice: ImportChoice,
        home: Option<&Path>,
    ) -> Result<Self, String> {
        let mut all = FilesToPut {
            files: Vec::new(),
            settings: false,
            ticked: Ticked::default(),
        };
        let Some(home) = home else { return Ok(all) };
        if choice.settings {
            let planned = plan_settings(zip_path, db, manifest, choice, home).await?;
            if let Some(planned) = planned.filter(|p| p.preview.problem.is_none()) {
                let bytes = planned.document.to_bytes()?;
                all.files.push(File::new(Kind::Settings, bytes, home));
                all.settings = true;
            }
        }
        if choice.ticked != Ticked::default() {
            if let Some(planned) = plan_actions(zip_path, manifest, choice, home)? {
                if choice.seen.map(hex::encode).as_ref() != Some(&planned.preview.seen) {
                    return Err(NOT_AS_SHOWN.into());
                }
                let made = planned.outcome(choice.ticked);
                let files = [(Kind::Actions, made.actions), (Kind::Keybindings, made.keys)];
                for (kind, bytes) in files {
                    all.files.extend(bytes.map(|b| File::new(kind, b, home)));
                }
                all.ticked = choice.ticked;
            }
        }
        backup_files::can_replace(home, all.files.iter().map(|f| f.kind))?;
        Ok(all)
    }

    /// Where today's go: the settings, and the others.
    pub fn asides(&self) -> (Option<String>, Vec<String>) {
        let of = |settings: bool| {
            let all = self.files.iter();
            all.filter(move |f| (f.kind == Kind::Settings) == settings)
                .filter_map(|f| f.aside.as_ref())
                .map(|p| p.to_string_lossy().into_owned())
        };
        (of(true).next(), of(false).collect())
    }
}

const NOT_AS_SHOWN: &str = "The shortcuts and actions are no longer as they were shown, in the \
     backup or here. Nothing was changed. Look at them again.";

const PREVIEW: &str = "restore-preview-";

/// What the backup would bring. Works on a copy of its database in `scratch`, which is gone
/// afterwards.
pub async fn look_into(
    zip_path: &Path,
    manifest: &BackupManifest,
    choice: ImportChoice,
    scratch: &Path,
    live_db: &Path,
    home: Option<&Path>,
    max: u64,
) -> Result<Brings, String> {
    // One that a crash left behind holds everything the backup does.
    for old in fs::read_dir(scratch).into_iter().flatten().flatten() {
        if old.file_name().to_string_lossy().starts_with(PREVIEW) {
            let _ = fs::remove_file(old.path());
        }
    }
    let copy = scratch.join(format!("{PREVIEW}{}.tmp", uuid::Uuid::new_v4().simple()));
    let guard = TmpFileGuard(copy.clone());
    let brings = look_at_copy(zip_path, manifest, choice, &copy, live_db, home, max).await;
    guard.delete().await;
    brings
}

async fn look_at_copy(
    zip_path: &Path,
    manifest: &BackupManifest,
    choice: ImportChoice,
    copy: &Path,
    live_db: &Path,
    home: Option<&Path>,
    max: u64,
) -> Result<Brings, String> {
    extract_app_db(zip_path, copy, max)?;
    let to_home = home.map(|h| h.to_string_lossy().into_owned());
    settle_db(copy, manifest, choice, to_home.as_deref()).await?;
    let settings = match home {
        Some(home) => plan_settings(zip_path, copy, manifest, choice, home)
            .await?
            .map(|planned| planned.preview),
        None => None,
    };
    let actions = match home {
        Some(home) => plan_actions(zip_path, manifest, choice, home)?.map(|p| p.preview),
        None => None,
    };
    let other_home = match (&manifest.home_dir, &to_home) {
        (Some(from), Some(to)) => backup_paths::is_other_home(from, to),
        _ => false,
    };
    let now = allowed(live_db).await;
    let allows = allowed(copy)
        .await
        .into_iter()
        .filter(|a| !now.contains(a))
        .collect();
    Ok(Brings {
        to_home,
        other_home,
        settings,
        actions,
        allows,
    })
}

/// What is allowed in `db`. One without the tables allows nothing.
async fn allowed(db: &Path) -> Vec<Allowed> {
    let Ok(pool) = sqlx::SqlitePool::connect_with(db_at(db, true)).await else {
        return Vec::new();
    };
    let mut all = Vec::new();
    let answers: Result<Option<String>, _> =
        sqlx::query_scalar("SELECT value FROM settings_kv WHERE key = ?")
            .bind(super::hook_settings::ANSWER_KEY)
            .fetch_optional(&pool)
            .await;
    if answers.ok().flatten().is_some_and(|v| v.trim() == "true") {
        all.push(Allowed::Answers);
    }
    let packages: Result<Vec<String>, _> = sqlx::query_scalar(
        "SELECT DISTINCT pkg_id FROM pkg_permissions_granted \
         WHERE trust_state = 'granted' ORDER BY pkg_id",
    )
    .fetch_all(&pool)
    .await;
    all.extend(
        packages
            .unwrap_or_default()
            .into_iter()
            .map(|id| Allowed::Package { id }),
    );
    pool.close().await;
    all
}

async fn validate_staged_schema(
    pool: &sqlx::SqlitePool,
    _schema_version: i64,
) -> Result<(), String> {
    // 1. Check _pa_migrations table exists
    let migrations_table_exists: Option<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='_pa_migrations'",
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("query sqlite_master: {e}"))?;

    if migrations_table_exists.is_none() {
        return Err("staged database is missing required `_pa_migrations` table".to_string());
    }

    // Check column 'id' in _pa_migrations
    let col_rows: Vec<sqlx::sqlite::SqliteRow> = sqlx::query("PRAGMA table_info(_pa_migrations)")
        .fetch_all(pool)
        .await
        .map_err(|e| format!("PRAGMA table_info(_pa_migrations): {e}"))?;
    let has_id_col = col_rows.iter().any(|r| {
        use sqlx::Row;
        r.get::<String, _>("name") == "id"
    });
    if !has_id_col {
        return Err("staged database `_pa_migrations` table is missing `id` column".to_string());
    }

    // 2. Check required core table layout_state (persistent across all schema versions)
    let layout_table_exists: Option<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='layout_state'",
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("query sqlite_master: {e}"))?;

    if layout_table_exists.is_none() {
        return Err("staged database is missing required core table `layout_state`".to_string());
    }

    Ok(())
}

/// Restore into a running server: the database at once and, only if asked for, the settings of
/// the person at `home`. Nobody else's are touched: every account has a home and a data
/// folder of its own.
pub async fn import_backup_zip(
    data_dir: &Path,
    home: Option<&Path>,
    db: &crate::db::PaDb,
    zip_path: &Path,
    dry_run: bool,
    choice: ImportChoice,
) -> Result<serde_json::Value, String> {
    static RESTORE_MUTEX: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = RESTORE_MUTEX.lock().await;

    let (manifest, schema_action, pkgs) = validate_backup_zip(zip_path, MAX_BACKUP_SIZE_BYTES)?;
    let size_bytes = fs::metadata(zip_path).map(|m| m.len()).unwrap_or(0);

    if dry_run {
        let brings = match schema_action {
            SchemaAction::NewerThanApp { .. } => Brings::default(),
            _ => {
                let live = data_dir.join(LIVE_DB_NAME);
                let max = MAX_BACKUP_SIZE_BYTES;
                look_into(zip_path, &manifest, choice, data_dir, &live, home, max).await?
            }
        };
        let preview = ImportPreview {
            manifest,
            size_bytes,
            schema_action,
            pkgs,
            brings,
        };
        return Ok(serde_json::to_value(preview).map_err(|e| e.to_string())?);
    }

    if let SchemaAction::NewerThanApp { backup, app } = schema_action {
        return Err(format!(
            "backup schema {backup} is newer than running app schema {app} — upgrade the app first"
        ));
    }

    let run_id = uuid::Uuid::new_v4().simple();
    let staged_dir = data_dir.join(format!("{STAGED_DIR}-{run_id}"));
    fs::create_dir_all(&staged_dir).map_err(|e| format!("mkdir staged: {e}"))?;
    let staged_db = staged_dir.join(STAGED_DB_NAME);

    struct StagedDirGuard(PathBuf);
    impl Drop for StagedDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _staged_guard = StagedDirGuard(staged_dir.clone());

    extract_app_db(zip_path, &staged_db, MAX_BACKUP_SIZE_BYTES)?;

    // 1. Verify SQLite integrity & schema of staged db
    {
        let test_pool = sqlx::SqlitePool::connect_with(db_at(&staged_db, true))
            .await
            .map_err(|e| format!("open staged db: {e}"))?;
        let check: Result<String, _> = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_one(&test_pool)
            .await;
        match check {
            Ok(ref s) if s == "ok" => {}
            Ok(other) => {
                test_pool.close().await;
                return Err(format!("staged db integrity check failed: {other}"));
            }
            Err(e) => {
                test_pool.close().await;
                return Err(format!("staged db probe failed: {e}"));
            }
        }

        // Schema validation (Blocker 3)
        if let Err(e) = validate_staged_schema(&test_pool, manifest.schema_version).await {
            test_pool.close().await;
            return Err(e);
        }
        test_pool.close().await;
    }

    // 2. Run migrations on staged db copy first (Blocker 2)
    {
        let staged_pa_db = crate::db::PaDb::new(staged_db.clone());
        let staged_writer = staged_pa_db
            .ensure_pool()
            .await
            .map_err(|e| format!("run migrations on staged db failed: {e}"))?;

        // Validate that staged db has all expected tables matching a freshly migrated reference (Blocker 3)
        let ref_schema = crate::db::reference_schema().await?;
        let staged_tables: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .fetch_all(&staged_writer)
        .await
        .map_err(|e| format!("query staged tables: {e}"))?;
        let staged_set: std::collections::HashSet<String> = staged_tables.into_iter().collect();

        // Sorted so the refusal names the same table every run.
        let mut expected_tables: Vec<&String> = ref_schema.keys().collect();
        expected_tables.sort();
        for expected in expected_tables {
            if !staged_set.contains(expected) {
                staged_pa_db.close().await;
                return Err(format!(
                    "staged database schema is incomplete: missing required table `{expected}`"
                ));
            }
            // A table with the right name but other columns would pass the
            // check above and then fail on first use, with the old database
            // already pruned. Extra columns are tolerated.
            let quoted = expected.replace('"', "\"\"");
            let rows = sqlx::query(&format!("PRAGMA table_info(\"{quoted}\")"))
                .fetch_all(&staged_writer)
                .await
                .map_err(|e| format!("table_info({expected}): {e}"))?;
            let have: std::collections::HashSet<String> = rows
                .iter()
                .map(|r| sqlx::Row::get::<String, _>(r, "name"))
                .collect();
            let mut want: Vec<&String> = ref_schema[expected].iter().collect();
            want.sort();
            for col in want {
                if !have.contains(col) {
                    staged_pa_db.close().await;
                    return Err(format!(
                        "staged database schema is incomplete: table `{expected}` is missing required column `{col}`"
                    ));
                }
            }
        }

        staged_pa_db.close().await;
    }

    let to_home = home
        .map(|h| h.to_string_lossy().into_owned())
        .or_else(current_home_dir);
    settle_db(&staged_db, &manifest, choice, to_home.as_deref()).await?;
    let put = FilesToPut::plan(zip_path, &staged_db, &manifest, choice, home).await?;
    let (settings_aside, actions_aside) = put.asides();
    let (settings_restored, ticked) = (put.settings, put.ticked);

    let live_db = data_dir.join(LIVE_DB_NAME);
    let safety_copy = match live_db.exists() {
        true => {
            let dir = data_dir.join(BACKUPS_DIR);
            Some(write_safety_copy(data_dir, home, &dir, MAX_BACKUP_SIZE_BYTES).await?)
        }
        false => None,
    };

    // 3. The swap. Until it is over nobody else can open the database: they would make an empty
    // one, or write into the one that is on its way out. The files move without an `await`: this
    // ends at any of them when the one who asked goes away, and `shut` with it.
    let mut shut = db.shut().await;
    let begin = || -> Result<Option<backup_files::Plan>, Failed> {
        backup_swap::ready(data_dir)?;
        let plan = match home.filter(|_| !put.files.is_empty()) {
            Some(home) => {
                let plan = backup_files::Plan::new(home, put.files).map_err(Failed::Undone)?;
                plan.write(data_dir).map_err(Failed::Undone)?;
                Some(plan)
            }
            None => None,
        };
        backup_swap::exchange(data_dir, &staged_db)?;
        Ok(plan)
    };
    let plan = begin().map_err(|e| {
            backup_files::forget(data_dir);
            log::error!("[backup] restore: {e:?}");
            match e {
                Failed::Undone(e) => format!("Nothing was restored, all is as it was: {e}"),
                Failed::Stuck(e) => format!(
                    "Nothing was restored. The database is whole, but at {} until it can be put back: {e}",
                    backup_swap::ASIDE
                ),
            }
        })?;

    let opened = async {
        #[cfg(test)]
        if data_dir.join(TEST_POST_SWAP_FAULT_MARKER).exists() {
            return Err("injected post-swap fault".to_string());
        }
        shut.open().await?;
        // Last: nothing after it can fail and leave the files of one backup with the database
        // of another.
        if let Some(plan) = &plan {
            plan.apply().map_err(backup_files::NotPut::words)?;
        }
        Ok::<(), String>(())
    }
    .await;

    if let Err(e) = opened {
        shut.close().await;
        let off = backup_swap::call_off(data_dir, &staged_db);
        backup_files::forget(data_dir);
        log::error!("[backup] restore called off: {e}; {off:?}");
        return Err(match off {
            Off::AsBefore => {
                format!("The backup couldn’t be used, so all is as it was before: {e}")
            }
            Off::NewStays(why) => format!(
                "The backup is in place, but something went wrong: {e}. It couldn’t be taken out again ({why}). What was there before is kept as {}.",
                backup_swap::BEFORE
            ),
            Off::Stuck(why) => format!(
                "The backup couldn’t be used: {e}. The database from before is whole, but at {} until it can be put back: {why}",
                backup_swap::ASIDE
            ),
        });
    }
    backup_files::forget(data_dir);
    backup_swap::finish(data_dir);
    drop(shut);

    let res = ImportResult {
        staged_at: live_db.to_string_lossy().into_owned(),
        requires_restart: false,
        secrets_staged: false,
        settings_restored,
        settings_aside,
        shortcuts_restored: ticked.shortcuts,
        commands_restored: ticked.commands,
        actions_aside,
        safety_copy,
    };
    Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
}

// ─── NDJSON export and import ────────────────────────────────────────────────

fn sqlite_col_to_json(row: &sqlx::sqlite::SqliteRow, i: usize) -> Result<Value, String> {
    use sqlx::{Row, TypeInfo, ValueRef};
    let raw = row
        .try_get_raw(i)
        .map_err(|e| format!("get_raw col {i}: {e}"))?;
    if raw.is_null() {
        return Ok(Value::Null);
    }
    Ok(match raw.type_info().name() {
        "INTEGER" | "INT" | "BIGINT" => row
            .try_get::<i64, _>(i)
            .ok()
            .map(Value::from)
            .unwrap_or(Value::Null),
        "REAL" | "FLOAT" | "DOUBLE" => row
            .try_get::<f64, _>(i)
            .ok()
            .and_then(|v| serde_json::Number::from_f64(v).map(Value::Number))
            .unwrap_or(Value::Null),
        "BOOLEAN" => row
            .try_get::<bool, _>(i)
            .ok()
            .map(Value::Bool)
            .unwrap_or(Value::Null),
        "BLOB" => row
            .try_get::<Vec<u8>, _>(i)
            .ok()
            .map(|b| Value::Array(b.into_iter().map(Value::from).collect()))
            .unwrap_or(Value::Null),
        _ => row
            .try_get::<String, _>(i)
            .ok()
            .map(Value::String)
            .unwrap_or(Value::Null),
    })
}

fn bind_ndjson_params<'q>(
    mut q: sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>>,
    params: &'q [Value],
) -> sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>> {
    for p in params {
        q = match p {
            Value::Null => q.bind(Option::<String>::None),
            Value::Bool(b) => q.bind(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    q.bind(i)
                } else if let Some(f) = n.as_f64() {
                    q.bind(f)
                } else {
                    q.bind(n.to_string())
                }
            }
            Value::String(s) => q.bind(s.clone()),
            Value::Array(arr) => {
                let bytes: Vec<u8> = arr
                    .iter()
                    .filter_map(|v| v.as_u64().map(|n| n as u8))
                    .collect();
                q.bind(bytes)
            }
            other => q.bind(other.to_string()),
        };
    }
    q
}

struct ColMeta {
    name: String,
    pk: i64,
}

pub async fn export_ndjson_to_dir(
    pool: &sqlx::SqlitePool,
    dest: &Path,
) -> Result<NdjsonExportResult, String> {
    use sqlx::Row;

    fs::create_dir_all(dest).map_err(|e| format!("mkdir dest_dir: {e}"))?;

    let table_names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master \
         WHERE type = 'table' \
           AND name NOT LIKE 'sqlite_%' \
           AND name <> '_pa_migrations' \
         ORDER BY name ASC",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("list tables: {e}"))?;

    let mut tables_out = Vec::new();
    let mut total_rows: u64 = 0;

    for table in &table_names {
        let col_rows: Vec<sqlx::sqlite::SqliteRow> =
            sqlx::query(&format!("PRAGMA table_info(\"{table}\")"))
                .fetch_all(pool)
                .await
                .map_err(|e| format!("PRAGMA table_info({table}): {e}"))?;

        let cols: Vec<ColMeta> = col_rows
            .iter()
            .map(|r| ColMeta {
                name: r.get("name"),
                pk: r.get::<i64, _>("pk"),
            })
            .collect();

        let mut pk_cols: Vec<&ColMeta> = cols.iter().filter(|c| c.pk > 0).collect();
        pk_cols.sort_by_key(|c| c.pk);
        let order_by = if pk_cols.is_empty() {
            "rowid".to_string()
        } else {
            pk_cols
                .iter()
                .map(|c| format!("\"{}\"", c.name))
                .collect::<Vec<_>>()
                .join(", ")
        };

        let col_select = cols
            .iter()
            .map(|c| format!("\"{}\"", c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("SELECT {col_select} FROM \"{table}\" ORDER BY {order_by}");

        let rows: Vec<sqlx::sqlite::SqliteRow> = sqlx::query(&sql)
            .fetch_all(pool)
            .await
            .map_err(|e| format!("query {table}: {e}"))?;

        let row_count = rows.len() as u64;
        let mut ndjson = String::new();

        for row in &rows {
            let mut obj = Map::new();
            for (i, col) in cols.iter().enumerate() {
                let val = sqlite_col_to_json(row, i)?;
                obj.insert(col.name.clone(), val);
            }
            let line = serde_json::to_string(&Value::Object(obj))
                .map_err(|e| format!("serialize row in {table}: {e}"))?;
            ndjson.push_str(&line);
            ndjson.push('\n');
        }

        let out_path = dest.join(format!("{table}.ndjson"));
        fs::write(&out_path, ndjson.as_bytes())
            .map_err(|e| format!("write {}: {e}", out_path.display()))?;

        tracing::info!(
            "[db_export_ndjson] {}: {} rows → {}",
            table,
            row_count,
            out_path.display()
        );
        total_rows += row_count;
        tables_out.push(NdjsonTableSummary {
            table: table.clone(),
            rows: row_count,
        });
    }

    Ok(NdjsonExportResult {
        dir: dest.to_string_lossy().into_owned(),
        table_count: table_names.len(),
        row_count: total_rows,
        tables: tables_out,
    })
}

pub async fn import_ndjson_from_dir(
    pool: &sqlx::SqlitePool,
    src: &Path,
) -> Result<NdjsonLoadResult, String> {
    let mut entries: Vec<PathBuf> = fs::read_dir(src)
        .map_err(|e| format!("read_dir {}: {e}", src.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("ndjson"))
        .collect();
    entries.sort();

    // Query valid user tables from sqlite_master
    let valid_tables: std::collections::HashSet<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master \
         WHERE type = 'table' \
           AND name NOT LIKE 'sqlite_%' \
           AND name <> '_pa_migrations' \
         ORDER BY name ASC",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("list tables: {e}"))?
    .into_iter()
    .collect();

    let mut total_rows: u64 = 0;
    let table_count = entries.len();

    for path in &entries {
        let table = path
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("bad ndjson filename: {}", path.display()))?
            .to_string();

        // 1. Validate table name: must be ASCII alphanumeric/underscore and exist in valid_tables
        if !table.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || !valid_tables.contains(&table)
        {
            return Err(format!(
                "refusing to import into unrecognized or unauthorized table `{table}` from file {}",
                path.display()
            ));
        }

        // 2. Validate columns for this table from pragma_table_info
        let col_rows: Vec<sqlx::sqlite::SqliteRow> =
            sqlx::query(&format!("PRAGMA table_info(\"{table}\")"))
                .fetch_all(pool)
                .await
                .map_err(|e| format!("PRAGMA table_info({table}): {e}"))?;
        let valid_cols: std::collections::HashSet<String> = col_rows
            .into_iter()
            .map(|r| sqlx::Row::get::<String, _>(&r, "name"))
            .collect();

        let content =
            fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;

        let mut rows_loaded: u64 = 0;
        for line in content.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let obj: serde_json::Map<String, Value> =
                serde_json::from_str(line).map_err(|e| format!("parse line in {table}: {e}"))?;
            if obj.is_empty() {
                continue;
            }

            let cols: Vec<&String> = obj.keys().collect();
            for c in &cols {
                if !valid_cols.contains(*c) {
                    return Err(format!(
                        "refusing insert: column `{c}` does not exist in table `{table}`"
                    ));
                }
            }

            let col_list = cols
                .iter()
                .map(|c| format!("\"{c}\""))
                .collect::<Vec<_>>()
                .join(", ");
            let placeholders = cols.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            let sql =
                format!("INSERT OR REPLACE INTO \"{table}\" ({col_list}) VALUES ({placeholders})");

            let params: Vec<Value> = obj.values().cloned().collect();
            let q = bind_ndjson_params(sqlx::query(&sql), &params);
            q.execute(pool)
                .await
                .map_err(|e| format!("insert into {table}: {e}"))?;
            rows_loaded += 1;
        }

        total_rows += rows_loaded;
        tracing::info!("[db_import_ndjson] {table}: {rows_loaded} rows loaded");
    }

    Ok(NdjsonLoadResult {
        table_count,
        row_count: total_rows,
    })
}
