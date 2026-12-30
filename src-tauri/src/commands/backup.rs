//! Backup / restore.
//!
//! Phase 1 — SQLite snapshot (`pa.db` via `VACUUM INTO`) + `manifest.json`.
//! Phase 2 — adds:
//!   - `secrets.age`         age-passphrase-encrypted JSON of vault kv pairs
//!   - `installed-pkgs.json` informational list of installed pkgs (the actual
//!                            row data already rides along inside pa.db)
//!   - `settings.json`       the person's settings (`server::shared::backup_settings`)
//!   - `actions.json`, `keybindings.json`
//!                            the person's own actions and shortcuts, if they have any
//!                            (`server::shared::backup_actions`)
//!
//! Every backup names the home folder it was made in. A restore into another one can move
//! what lies in it (`server::shared::backup_paths` has the columns and how); what is outside
//! stays and is listed in `path_warnings`. With `path_mode` `tokenized` some of it is marked,
//! so that an older Ikenga moves it as well.
//!
//! Pkg restore stays list-only (the user re-installs from registry by hand).
//!
//! ## Restore is stage-and-swap-on-boot, not live
//!
//! Everything that can fail is done while staging, so an error leaves things as they are. A
//! backup of what is here now comes first, among the others.
//!
//! `backup_import` validates the bundle and writes:
//!
//! ```text
//! <app_data_dir>/staged-restore/pa.db.new
//! <app_data_dir>/staged-restore/secrets-pending.json   (only if has_secrets and passphrase ok)
//! <app_data_dir>/staged-restore/files-pending.json     (settings, shortcuts, actions: what the person wants)
//! <app_data_dir>/staged-restore/RESTORE_PENDING        (last write — atomic-ish marker)
//! ```
//!
//! `lib.rs::setup()` calls `apply_staged_restore_if_present` BEFORE any pool
//! opens. SQLite is swapped in-place; secrets-pending.json is left for the
//! Stronghold-backed apply that runs once setup wires `SecretsLock` (the
//! lazy-open inside `bulk_set` handles initialization). On restart-after-
//! restart the file is gone, so the apply is single-shot.
//!
//! ## Why decrypt at import-time, write plaintext to staged-restore
//!
//! Two options for moving secrets across the boot boundary:
//!   (a) carry the encrypted blob through, decrypt on next boot — but we'd
//!       need to persist the passphrase, and persisting passphrases is
//!       exactly what we were trying to avoid by using age in the first
//!       place.
//!   (b) decrypt during `backup_import`, drop a chmod-0600 plaintext JSON
//!       in the user's app-data dir, apply on next boot. Window of exposure
//!       is one app launch; file is on the user's own machine.
//!
//! We pick (b). The marker is the last write so a crash mid-import never
//! leaves a half-applied state.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};

use crate::server::shared::backup_swap::{self, Failed};
use crate::commands::db::PaDb;
use crate::commands::secrets::{self, SecretsLock};
// List/delete and the bundle-manifest types are shared with the daemon's RPC
// arms; re-exported so every existing `commands::backup::…` path still works.
use crate::server::shared::backup_actions::Ticked;
use crate::server::shared::backup_files::CalledOff;
use crate::server::shared::{backup_files, backup_paths, backup_settings};
use crate::server::shared::backups as shared;
use crate::server::shared::backups::{read_zip_bytes, ImportChoice};
pub use crate::server::shared::backups::{
    BackupManifest, BackupSummary, Brings, ExportResult, ImportPreview, ImportResult, NdjsonExportResult,
    NdjsonLoadResult, NdjsonTableSummary, PathMode, PathWarning, PkgEntry, SchemaAction,
};

const MARKER_NAME: &str = "RESTORE_PENDING";
const STAGED_DIR: &str = "staged-restore";
const STAGED_DB_NAME: &str = "ikenga.db.new";
const STAGED_SECRETS_NAME: &str = "secrets-pending.json";
const STAGED_PATH_REWRITE_NAME: &str = "path-rewrite.json";
const DB_NAME: &str = "ikenga.db";

// Manifest and result types are shared with the daemon and re-exported above.

// ─── public commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn backup_export<R: tauri::Runtime>(
    app: AppHandle<R>,
    lock: State<'_, SecretsLock>,
    dest_path: String,
    include_secrets: bool,
    passphrase: Option<String>,
    path_mode: Option<PathMode>,
) -> Result<ExportResult, String> {
    let path_mode = path_mode.unwrap_or_default();
    if path_mode == PathMode::Bundled {
        return Err(
            "bundled path mode is not yet implemented (phase 4). Use raw or tokenized.".into(),
        );
    }
    if include_secrets && passphrase.as_deref().unwrap_or("").is_empty() {
        return Err("a passphrase is required to include secrets".into());
    }

    // Optional secrets: enumerate, JSON-encode, age-encrypt with passphrase.
    let mut sealed = None;
    if include_secrets {
        let kvs = secrets::dump_all_kvs(&app, &lock)?;
        let plaintext = serde_json::to_vec(&serde_json::json!({ "kvs": kvs }))
            .map_err(|e| format!("serialize secrets: {e}"))?;
        let passphrase = passphrase.unwrap_or_default();
        sealed = Some((age_encrypt(&plaintext, &passphrase)?, kvs.len() as u32));
    }
    let home = crate::platform::home_dir();
    let dest = PathBuf::from(&dest_path);
    let max = shared::MAX_DESKTOP_BACKUP_BYTES;
    shared::write_backup(&app_data_dir(&app)?, home.as_deref(), &dest, path_mode, sealed, max).await
}

#[tauri::command]
pub async fn backup_import<R: tauri::Runtime>(
    app: AppHandle<R>,
    src_path: String,
    dry_run: bool,
    passphrase: Option<String>,
    move_home: Option<bool>,
    restore_settings: Option<bool>,
    restore_shortcuts: Option<bool>,
    restore_commands: Option<bool>,
    seen: Option<String>,
) -> Result<serde_json::Value, String> {
    let src = PathBuf::from(&src_path);
    if !src.exists() {
        return Err(format!("no such file: {}", src.display()));
    }
    let size = fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
    let max = shared::MAX_DESKTOP_BACKUP_BYTES;
    let (manifest, schema_action, pkgs) = shared::validate_backup_zip(&src, max)?;
    let choice = ImportChoice {
        move_home,
        settings: restore_settings.unwrap_or(false),
        ticked: Ticked {
            shortcuts: restore_shortcuts.unwrap_or(false),
            commands: restore_commands.unwrap_or(false),
        },
        seen: shared::seen(seen.as_deref()),
    };
    let data_dir = app_data_dir(&app)?;
    let home = crate::platform::home_dir();
    let newer = matches!(schema_action, SchemaAction::NewerThanApp { .. });

    if dry_run {
        let brings = if newer {
            Brings::default()
        } else {
            let live = data_dir.join(DB_NAME);
            shared::look_into(&src, &manifest, choice, &data_dir, &live, home.as_deref(), max)
                .await?
        };
        let preview = ImportPreview {
            manifest,
            size_bytes: size,
            schema_action,
            pkgs,
            brings,
        };
        return Ok(serde_json::to_value(preview).unwrap());
    }

    if let SchemaAction::NewerThanApp { backup, app } = &schema_action {
        return Err(format!(
            "backup schema {} is newer than running app schema {} — upgrade the app first",
            backup, app
        ));
    }

    // Nothing of an earlier try that was never finished may go in with this one.
    let staged_dir = data_dir.join(STAGED_DIR);
    if staged_dir.exists() {
        fs::remove_dir_all(&staged_dir).map_err(|e| format!("clear an earlier restore: {e}"))?;
    }
    fs::create_dir_all(&staged_dir).map_err(|e| format!("mkdir staged: {e}"))?;
    let staged_db = staged_dir.join(STAGED_DB_NAME);
    shared::extract_app_db(&src, &staged_db, max)?;
    let to_home = home.as_ref().map(|h| h.to_string_lossy().into_owned());
    shared::settle_db(&staged_db, &manifest, choice, to_home.as_deref()).await?;

    let put =
        shared::FilesToPut::plan(&src, &staged_db, &manifest, choice, home.as_deref()).await?;
    if !put.files.is_empty() {
        let staged = backup_files::stage(&put.files)?;
        write_chmod_600(&staged_dir.join(backup_files::STAGED), &staged)?;
    }
    let (settings_aside, actions_aside) = put.asides();

    // Stage secrets if present + passphrase ok.
    let mut secrets_staged = false;
    if manifest.has_secrets {
        let pp = passphrase.unwrap_or_default();
        if pp.is_empty() {
            // Don't fail the whole restore — let the user re-run with a
            // passphrase if they want secrets back.
            log::warn!("backup has secrets but no passphrase provided — skipping");
        } else {
            let cipher = read_zip_bytes(&src, "secrets.age")
                .map_err(|e| format!("read secrets.age: {e}"))?;
            let plaintext = age_decrypt(&cipher, &pp)
                .map_err(|e| format!("decrypt secrets (wrong passphrase?): {e}"))?;
            // Validate JSON shape before writing to disk.
            let _: serde_json::Value = serde_json::from_slice(&plaintext)
                .map_err(|e| format!("parse decrypted secrets: {e}"))?;
            let staged_secrets = staged_dir.join(STAGED_SECRETS_NAME);
            write_chmod_600(&staged_secrets, &plaintext)?;
            secrets_staged = true;
        }
    }

    let safety_copy = match data_dir.join(DB_NAME).exists() {
        true => {
            let dir = local_backups_dir(&app)?;
            Some(shared::write_safety_copy(&data_dir, home.as_deref(), &dir, max).await?)
        }
        false => None,
    };

    // Marker is the last write — boot keys off its presence.
    let marker = staged_dir.join(MARKER_NAME);
    fs::write(&marker, marker_payload(&manifest, &src)?)
        .map_err(|e| format!("write marker: {e}"))?;

    Ok(serde_json::to_value(ImportResult {
        staged_at: staged_db.to_string_lossy().into_owned(),
        requires_restart: true,
        secrets_staged,
        settings_restored: put.settings,
        settings_aside,
        shortcuts_restored: put.ticked.shortcuts,
        commands_restored: put.ticked.commands,
        actions_aside,
        safety_copy,
    })
    .unwrap())
}

#[tauri::command]
pub async fn backup_list<R: tauri::Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<BackupSummary>, String> {
    shared::list(&local_backups_dir(&app)?)
}

#[tauri::command]
pub async fn backup_delete<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<(), String> {
    shared::delete(&local_backups_dir(&app)?, &path)
}

// ─── one-time db-file rename (pa.db → ikenga.db) ─────────────────────────────

/// Legacy local-store filenames, retired in favor of `ikenga.db` /
/// `ikenga-terminal.sqlite`. Renamed once on boot if the new name is absent
/// but the legacy file exists. See [`migrate_legacy_db_names`].
const LEGACY_DB_NAME: &str = "pa.db";
const LEGACY_TERMINAL_DB_NAME: &str = "pa.sqlite";
const TERMINAL_DB_NAME: &str = "ikenga-terminal.sqlite";

/// WAL-safe, idempotent, atomic-on-failure rename of a single SQLite store
/// from `legacy_name` to `new_name` inside `data_dir`.
///
/// A naïve `fs::rename` of just the main file would drop any frames still
/// sitting in the `-wal` sidecar, so we first open the legacy file and run
/// `PRAGMA wal_checkpoint(TRUNCATE)` to fold the WAL back into the main db and
/// empty the sidecar, then drop the handle before touching the filesystem.
///
/// Safety contract:
/// * **Idempotent** — no-op if `new_name` already exists or `legacy_name` is
///   absent (so it runs harmlessly on every boot after the first).
/// * **Atomic-on-failure** — if the checkpoint or the main-file rename fails,
///   the legacy file is left exactly where it was and a warning is logged; the
///   caller then opens the store under its old name as a fallback so a botched
///   migration can never brick the store. (We only rename the `-wal`/`-shm`
///   siblings *after* the main rename has already succeeded, so a partial
///   sidecar rename never orphans a live db.)
/// Returns the filename the store should actually be opened under after the
/// attempt: `new_name` if the migration succeeded (or had already happened),
/// or `legacy_name` if the legacy file is still present because the migration
/// was skipped or failed. The caller threads this into the pool path so a
/// botched migration opens the (intact) legacy file rather than creating a
/// fresh empty db under the new name.
async fn migrate_one_db_name<'a>(
    data_dir: &Path,
    legacy_name: &'a str,
    new_name: &'a str,
) -> &'a str {
    let new_path = data_dir.join(new_name);
    let legacy_path = data_dir.join(legacy_name);

    // Idempotent: nothing to do if already migrated or there's no legacy file.
    // If the new file is present, open the new name. Otherwise (no legacy file
    // either) this is a fresh install — also open the new name.
    if new_path.exists() {
        return new_name;
    }
    if !legacy_path.exists() {
        return new_name;
    }

    // Step 1 — fold the WAL into the main file, then close the handle. We open
    // with create_if_missing(false) so we never resurrect a deleted db, and in
    // WAL mode so the checkpoint applies. Any failure here leaves the legacy
    // file untouched (we abort before renaming).
    {
        let opts = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&legacy_path)
            .create_if_missing(false)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal);
        let pool = match sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
        {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!(
                    "[migrate] open legacy {legacy_name} for checkpoint failed ({e}); \
                     leaving in place, will open under old name"
                );
                return legacy_name;
            }
        };
        if let Err(e) = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&pool)
            .await
        {
            tracing::warn!(
                "[migrate] wal_checkpoint on {legacy_name} failed ({e}); \
                 leaving in place, will open under old name"
            );
            pool.close().await;
            return legacy_name;
        }
        // Drop the handle so the OS releases the file lock before we rename.
        pool.close().await;
    }

    // Step 2 — rename the main file. If this fails, the legacy file is still
    // intact and the caller falls back to the old name.
    if let Err(e) = fs::rename(&legacy_path, &new_path) {
        tracing::warn!(
            "[migrate] rename {legacy_name} → {new_name} failed ({e}); \
             leaving in place, will open under old name"
        );
        return legacy_name;
    }

    // Step 3 — rename any now-(near-)empty -wal/-shm siblings so they don't
    // orphan next to the renamed main file. Best-effort: the sidecars are
    // empty after TRUNCATE and SQLite re-derives them on next open, so a
    // failure here is cosmetic and never data-bearing.
    for ext in ["-wal", "-shm", "-journal"] {
        let from = data_dir.join(format!("{legacy_name}{ext}"));
        if from.exists() {
            let to = data_dir.join(format!("{new_name}{ext}"));
            if let Err(e) = fs::rename(&from, &to) {
                tracing::warn!("[migrate] rename sidecar {legacy_name}{ext} failed ({e})");
            }
        }
    }

    tracing::info!("[migrate] renamed local store {legacy_name} → {new_name}");
    new_name
}

/// Boot-time, pre-pool migration of the two local SQLite stores from their
/// legacy `royalti-pa`-era names (`pa.db`, `pa.sqlite`) to the Ikenga names
/// (`ikenga.db`, `ikenga-terminal.sqlite`). Must run BEFORE
/// `apply_staged_restore_if_present` (which swaps `ikenga.db`) and before any
/// pool opens. Idempotent + atomic-on-failure per [`migrate_one_db_name`].
///
/// Returns the filename the **main** store (`ikenga.db`) should be opened
/// under — normally `ikenga.db`, but `pa.db` if that migration was skipped or
/// failed and the legacy file is still the source of truth. The caller threads
/// this into the `PaDb` path so a botched migration opens the intact legacy
/// file rather than creating a fresh empty db. The terminal store has no
/// Rust-side reader to redirect (the FE plugin opens it by connection string),
/// so its return is not surfaced — a failed terminal migration just means the
/// FE re-derives an empty terminal-sessions store, which is acceptable.
pub async fn migrate_legacy_db_names(data_dir: &Path) -> &'static str {
    let main = migrate_one_db_name(data_dir, LEGACY_DB_NAME, DB_NAME).await;
    let _terminal =
        migrate_one_db_name(data_dir, LEGACY_TERMINAL_DB_NAME, TERMINAL_DB_NAME).await;
    main
}

// ─── boot-time apply (called from lib.rs setup) ───────────────────────────────

/// Before the database is opened: put in a restore that waits. `Ok`: what to tell the person,
/// if anything. Secrets follow later, in [`apply_staged_secrets`].
///
/// One that fails is called off. If it stayed, it could go through at some later start, over
/// whatever was done until then.
///
/// `called_off`: what [`backup_files::go_on`] said of one that the last start didn't finish.
pub fn apply_staged_restore_if_present(
    data_dir: &Path,
    called_off: Option<CalledOff>,
) -> Result<Option<Notice>, Failed> {
    if let Some(off) = called_off {
        return Ok(Some(not_restored(data_dir, &off)));
    }
    apply_staged_restore(data_dir, crate::platform::home_dir().as_deref())
}

/// Nothing of it may go in at a later start.
fn not_restored(data_dir: &Path, off: &CalledOff) -> Notice {
    log::error!("[backup] not restored: {off:?}");
    let staged_dir = data_dir.join(STAGED_DIR);
    if let Err(e) = fs::remove_dir_all(&staged_dir) {
        // The marker first: without it nothing in there is used.
        let _ = fs::remove_file(staged_dir.join(MARKER_NAME));
        log::error!("[backup] clear the restore: {e}");
    }
    let why = &off.why;
    let mut stays = off.stay.clone();
    if off.database_stays {
        stays.push(format!("the database (before: {})", backup_swap::BEFORE));
    }
    if !stays.is_empty() {
        return Notice {
            title: "Only part of the backup was restored",
            body: format!(
                "It was to be taken back, and this couldn’t be: {}. ({why})",
                stays.join(", ")
            ),
        };
    }
    Notice {
        title: "The backup wasn’t restored",
        body: format!(
            "Everything is as it was before. You can try it again in Settings, \
             Storage and backup. ({why})"
        ),
    }
}

fn undone(why: String) -> CalledOff {
    CalledOff {
        why,
        database_stays: false,
        stay: Vec::new(),
    }
}

/// For the person, once there is a window.
#[derive(Debug, PartialEq)]
pub struct Notice {
    pub title: &'static str,
    pub body: String,
}

pub async fn tell(db: &PaDb, notice: Notice) {
    use crate::server::shared::notifications::{
        record_with_db, Coalesce, NewNotification, NotificationKind,
    };
    let new = NewNotification {
        kind: NotificationKind::System,
        title: notice.title.into(),
        body: Some(notice.body),
        action: None,
        source: "backup".into(),
        dedupe_key: None,
        coalesce: Coalesce::Never,
    };
    record_with_db(db, new).await;
}

/// There is no database at its place, only aside. Say so and end: Ikenga would make an empty
/// one, and look as if everything were gone.
///
/// For the setup, which returns right after: under GTK a box needs the main loop, and that
/// begins when the setup is over. There is no window yet, and there won't be one.
pub fn end_without_database(data_dir: &Path, why: &Failed) {
    log::error!("[backup] ending without a database: {why:?}");
    let text = format!(
        "Something else is holding Ikenga’s database, so a restore could be neither finished nor \
         undone.\n\nNothing is lost: everything is in\n{}\n\nClose any other Ikenga, or restart \
         the computer, then start Ikenga again.",
        data_dir.display()
    );
    let told = rfd::AsyncMessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("Ikenga can’t start right now")
        .set_description(text)
        .show();
    tauri::async_runtime::spawn(async move {
        told.await;
        std::process::exit(1)
    });
}

fn apply_staged_restore(data_dir: &Path, home: Option<&Path>) -> Result<Option<Notice>, Failed> {
    let staged_dir = data_dir.join(STAGED_DIR);
    let marker = staged_dir.join(MARKER_NAME);
    if !marker.exists() {
        return Ok(None);
    }
    let staged_db = staged_dir.join(STAGED_DB_NAME);
    let files = match staged_files(&staged_dir) {
        Ok(files) => files,
        Err(why) if staged_db.exists() => return Ok(Some(not_restored(data_dir, &undone(why)))),
        Err(why) => {
            log::error!("[backup] the rest of a restore can't be read: {why}");
            Vec::new()
        }
    };
    let mut notice = None;
    // Before anything reads the settings, the shortcuts or the actions.
    if staged_db.exists() {
        match put_in(data_dir, &staged_db, home, files) {
            Ok(None) => log::info!("[backup] the restored database and files are in place"),
            Ok(Some(off)) => return Ok(Some(not_restored(data_dir, &off))),
            Err(Failed::Undone(why)) => {
                return Ok(Some(not_restored(data_dir, &undone(why))));
            }
            Err(stuck) => return Err(stuck),
        }
    } else if let Some(home) = home.filter(|_| !files.is_empty()) {
        // An Ikenga before this one was cut short after the database. (This one has been through
        // `go_on`, and what it finds here is in place: done again, it changes nothing.)
        let done = backup_files::Plan::new(home, files)
            .and_then(|plan| plan.apply().map_err(backup_files::NotPut::words));
        if let Err(e) = done {
            log::error!("[backup] settings not restored: {e}");
            notice = Some(Notice {
                title: "The backup was restored without its settings",
                body: format!("Yours are as they were. ({e})"),
            });
        }
    }
    for name in [backup_files::STAGED, backup_settings::STAGED] {
        let _ = fs::remove_file(staged_dir.join(name));
    }
    // Marker stays until ALL deferred apply steps complete (secrets +
    // path rewrites). Each post-step removes its own staging file and
    // checks if the marker should be cleared. With nothing else staged,
    // clear it now.
    let secrets_pending = staged_dir.join(STAGED_SECRETS_NAME).exists();
    let rewrite_pending = staged_dir.join(STAGED_PATH_REWRITE_NAME).exists();
    if !secrets_pending && !rewrite_pending {
        let _ = fs::remove_file(&marker);
    }
    Ok(notice)
}

/// The files of the person that wait in there.
fn staged_files(staged_dir: &Path) -> Result<Vec<backup_files::File>, String> {
    if let Ok(staged) = fs::read(staged_dir.join(backup_files::STAGED)) {
        return backup_files::staged(&staged);
    }
    match fs::read(staged_dir.join(backup_settings::STAGED)) {
        Ok(staged) => Ok(vec![backup_settings::staged_before(&staged)?]),
        Err(_) => Ok(Vec::new()),
    }
}

/// The database and the files, or neither. `Some`: it was called off again.
fn put_in(
    data_dir: &Path,
    staged_db: &Path,
    home: Option<&Path>,
    files: Vec<backup_files::File>,
) -> Result<Option<CalledOff>, Failed> {
    if files.is_empty() {
        return backup_swap::put_in(data_dir, staged_db).map(|()| None);
    }
    let home = home.ok_or_else(|| Failed::Undone("your home folder isn’t known".into()))?;
    backup_swap::ready(data_dir)?;
    let plan = backup_files::Plan::new(home, files).map_err(Failed::Undone)?;
    let begun = plan.write(data_dir).map_err(Failed::Undone);
    if let Err(e) = begun.and_then(|()| backup_swap::exchange(data_dir, staged_db)) {
        backup_files::forget(data_dir);
        return Err(e);
    }
    if let Err(why) = plan.apply() {
        return backup_files::call_off(data_dir, staged_db, why).map(Some);
    }
    backup_files::forget(data_dir);
    backup_swap::finish(data_dir);
    Ok(None)
}

/// Post-Stronghold stage: if a `secrets-pending.json` is staged, replay it
/// into the vault then delete both it and the marker. Idempotent — safe to
/// call on every boot. Errors are surfaced to the log; we never fail boot
/// over a botched secrets restore.
pub fn apply_staged_secrets<R: tauri::Runtime>(app: &AppHandle<R>) {
    let data_dir = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(e) => {
            log::error!("[backup] app_data_dir for staged secrets: {e}");
            return;
        }
    };
    let staged_dir = data_dir.join(STAGED_DIR);
    let secrets_file = staged_dir.join(STAGED_SECRETS_NAME);
    if !secrets_file.exists() {
        return;
    }
    let lock: State<'_, SecretsLock> = match app.try_state::<SecretsLock>() {
        Some(s) => s,
        None => {
            log::error!("[backup] SecretsLock missing during staged-secrets apply");
            return;
        }
    };
    match load_pending_kvs(&secrets_file) {
        Ok(kvs) => match secrets::bulk_set(app, &lock, &kvs) {
            Ok(n) => {
                log::info!("[backup] restored {n} secrets from staged file");
                let _ = fs::remove_file(&secrets_file);
                let _ = fs::remove_file(staged_dir.join(MARKER_NAME));
            }
            Err(e) => log::error!("[backup] bulk_set failed: {e}"),
        },
        Err(e) => log::error!("[backup] load staged secrets: {e}"),
    }
}

// ─── path tokenize / detokenize ──────────────────────────────────────────────

/// Apply a staged path-rewrite plan against the live `pa.db`. Called from
/// setup AFTER `apply_staged_restore_if_present`, AFTER the PaDb pool is
/// available. Spins up a small async runtime via tauri's runtime helper.
/// Idempotent — once the file is consumed it's deleted, and the rewrite
/// itself is a no-op on already-rewritten values.
pub fn apply_staged_path_rewrites<R: tauri::Runtime>(app: &AppHandle<R>) {
    let data_dir = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(e) => {
            log::error!("[backup] app_data_dir for path rewrite: {e}");
            return;
        }
    };
    let staged_dir = data_dir.join(STAGED_DIR);
    let plan_path = staged_dir.join(STAGED_PATH_REWRITE_NAME);
    if !plan_path.exists() {
        return;
    }
    let plan: serde_json::Value = match fs::read(&plan_path).map(|b| serde_json::from_slice(&b)) {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => {
            log::error!("[backup] parse path-rewrite plan: {e}");
            let _ = fs::remove_file(&plan_path);
            return;
        }
        Err(e) => {
            log::error!("[backup] read path-rewrite plan: {e}");
            return;
        }
    };
    // Not in a plan that a version before this one left.
    let from_home = plan.get("from_home").and_then(|v| v.as_str());
    let to_home = match plan.get("to_home").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => {
            log::error!("[backup] path-rewrite plan missing to_home");
            return;
        }
    };

    let live_db = data_dir.join(DB_NAME);
    let result =
        tauri::async_runtime::block_on(backup_paths::move_home(&live_db, from_home, to_home));
    match result {
        Ok(n) => {
            log::info!("[backup] moved {n} paths into this home folder");
            let _ = fs::remove_file(&plan_path);
            let _ = fs::remove_file(staged_dir.join(MARKER_NAME));
        }
        Err(e) => log::error!("[backup] path rewrite failed: {e}"),
    }
}

// ─── NDJSON text-export + loader (WP-06, G-03 / decision 7) ─────────────────
//
// Deterministic per-table NDJSON export: one JSON object per row, keys in
// column-definition order, rows in PRIMARY KEY (or rowid) order. Output lives
// in a caller-supplied directory as `<table>.ndjson`.
//
// Properties that make this git-versionable:
//   • Tables emitted in alphabetical order — same as `tables.json`.
//   • Rows ordered by PK → a single-row edit produces a single-line diff.
//   • Keys in PRAGMA table_info (cid) order → stable across re-exports.
//   • Pretty-deterministic JSON serialization (no float round-trip drift for
//     TEXT/INTEGER/NULL columns; REAL columns mirror sqlx's f64 serialization).
//
// `VACUUM INTO` stays as the fast binary backup (backup_export). This export
// is the diffable / committable artifact.

// Ndjson result structs are shared with the daemon and re-exported above.

/// Per-column metadata from `PRAGMA table_info`.
struct ColMeta {
    name: String,
    /// 0 = not part of PK; ≥1 = 1-indexed ordinal position in the PK.
    pk: i64,
}

/// Convert the value at column index `i` in a SQLite row to a serde_json Value.
/// Mirrors the type-mapping in `db_query` (db.rs) so export → import → export
/// round-trips identically.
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

/// Bind a slice of `serde_json::Value` onto a sqlx query (mirrors `bind_params`
/// in db.rs but lives here so WP-06 has no cross-module dep on that helper).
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

/// Inner logic of [`db_export_ndjson`] — takes a bare pool so tests can call
/// it directly without constructing a Tauri `State`.
async fn export_ndjson_to_dir(
    pool: &sqlx::SqlitePool,
    dest: &Path,
) -> Result<NdjsonExportResult, String> {
    use sqlx::Row;

    fs::create_dir_all(dest).map_err(|e| format!("mkdir dest_dir: {e}"))?;

    // All user tables, name-sorted for stable output order.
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
        // PRAGMA table_info: cid, name, type, notnull, dflt_value, pk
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

        // PK columns sorted by pk ordinal (1-indexed); fall back to rowid.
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

        // Explicit column list preserves schema-definition order in the output.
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

/// Export every user table in `pa.db` as a separate `<table>.ndjson` file in
/// `dest_dir`. Tables are emitted in alphabetical order; rows in PK / rowid
/// order. One JSON object per line; keys in column-definition order.
///
/// `VACUUM INTO` (backup_export) stays as the fast binary snapshot — this
/// command is the git-versionable, single-row-diffable text artifact.
#[tauri::command]
pub async fn db_export_ndjson(
    db: State<'_, Arc<PaDb>>,
    dest_dir: String,
) -> Result<NdjsonExportResult, String> {
    let pool = db.ensure_reader_pool().await?;
    export_ndjson_to_dir(&pool, Path::new(&dest_dir)).await
}

/// Inner logic of [`db_import_ndjson`] — takes a bare pool so tests can call
/// it directly without constructing a Tauri `State`.
async fn import_ndjson_from_dir(
    pool: &sqlx::SqlitePool,
    src: &Path,
) -> Result<NdjsonLoadResult, String> {
    let mut entries: Vec<PathBuf> = fs::read_dir(src)
        .map_err(|e| format!("read_dir {}: {e}", src.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("ndjson"))
        .collect();
    entries.sort(); // alphabetical = same as export order

    let mut total_rows: u64 = 0;
    let table_count = entries.len();

    for path in &entries {
        let table = path
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("bad ndjson filename: {}", path.display()))?
            .to_string();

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

/// Load NDJSON files produced by `db_export_ndjson` into the current pa.db.
/// Each `<table>.ndjson` file is read in alphabetical order; each line is
/// parsed as a JSON object and upserted via `INSERT OR REPLACE`.
///
/// Idempotent: re-running replaces rows with identical primary keys.
/// Intended for the round-trip test: export → fresh db → import → re-export.
#[tauri::command]
pub async fn db_import_ndjson(
    db: State<'_, Arc<PaDb>>,
    src_dir: String,
) -> Result<NdjsonLoadResult, String> {
    let src = PathBuf::from(&src_dir);
    let pool = db.ensure_pool().await?;
    import_ndjson_from_dir(&pool, &src).await
}

// ─── helpers ──────────────────────────────────────────────────────────────────

fn marker_payload(m: &BackupManifest, src: &Path) -> Result<Vec<u8>, String> {
    let out = serde_json::json!({
        "source": src.to_string_lossy(),
        "manifest": m,
        "staged_at": now_iso(),
    });
    Ok(serde_json::to_vec_pretty(&out).unwrap())
}

fn app_data_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))
}

fn local_backups_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("app_local_data_dir: {e}"))?
        .join(shared::BACKUPS_DIR);
    Ok(dir)
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn load_pending_kvs(path: &Path) -> Result<BTreeMap<String, String>, String> {
    let raw = fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let v: serde_json::Value =
        serde_json::from_slice(&raw).map_err(|e| format!("parse staged secrets: {e}"))?;
    let kvs = v
        .get("kvs")
        .and_then(|x| x.as_object())
        .ok_or("staged secrets json missing `kvs` object")?;
    let mut out = BTreeMap::new();
    for (k, v) in kvs.iter() {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), s.to_string());
        }
    }
    Ok(out)
}

fn write_chmod_600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir staged parent: {e}"))?;
    }
    fs::write(path, bytes).map_err(|e| format!("write staged secrets: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod staged secrets: {e}"))?;
    }
    Ok(())
}

// ─── age passphrase encryption ────────────────────────────────────────────────

fn age_encrypt(plaintext: &[u8], passphrase: &str) -> Result<Vec<u8>, String> {
    use age::secrecy::SecretString;
    use std::io::Write as _;

    let encryptor =
        age::Encryptor::with_user_passphrase(SecretString::from(passphrase.to_string()));
    let mut out = Vec::new();
    let mut writer = encryptor
        .wrap_output(&mut out)
        .map_err(|e| format!("age wrap: {e}"))?;
    writer
        .write_all(plaintext)
        .map_err(|e| format!("age write: {e}"))?;
    writer.finish().map_err(|e| format!("age finish: {e}"))?;
    Ok(out)
}

fn age_decrypt(ciphertext: &[u8], passphrase: &str) -> Result<Vec<u8>, String> {
    use age::secrecy::SecretString;
    use std::io::Read as _;

    let decryptor = match age::Decryptor::new(ciphertext).map_err(|e| format!("age open: {e}"))? {
        age::Decryptor::Passphrase(d) => d,
        age::Decryptor::Recipients(_) => {
            return Err("backup is not passphrase-encrypted".into());
        }
    };
    let mut reader = decryptor
        .decrypt(&SecretString::from(passphrase.to_string()), None)
        .map_err(|e| format!("age decrypt: {e}"))?;
    let mut out = Vec::new();
    reader
        .read_to_end(&mut out)
        .map_err(|e| format!("age read: {e}"))?;
    Ok(out)
}

// ─── tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::db::PaDb;
    use crate::server::shared::backup_files::{File, Kind};
    use std::collections::BTreeMap;

    struct Waiting {
        _tmp: tempfile::TempDir,
        data: PathBuf,
        home: PathBuf,
        settings: PathBuf,
        aside: PathBuf,
        actions: PathBuf,
    }

    /// Today's things, and a restore that waits.
    fn waiting() -> Waiting {
        let tmp = tempfile::tempdir().unwrap();
        let (data, home) = (tmp.path().join("data"), tmp.path().join("home"));
        let staged = data.join(STAGED_DIR);
        let settings = home.join(".ikenga/settings.json");
        fs::create_dir_all(&staged).unwrap();
        fs::create_dir_all(settings.parent().unwrap()).unwrap();
        fs::write(&settings, r#"{"appearance":{"mode":"dark"}}"#).unwrap();
        fs::write(data.join(DB_NAME), "today").unwrap();
        fs::write(data.join("ikenga.db-wal"), "today's log").unwrap();
        assert_eq!(apply_staged_restore(&data, Some(&home)), Ok(None));

        let file = |kind, text: &str| File::new(kind, text.into(), &home);
        let files = [
            file(Kind::Settings, r#"{"appearance":{"mode":"light"}}"#),
            file(Kind::Actions, r#"{"version":1,"actions":[]}"#),
        ];
        let aside = files[0].aside.clone().unwrap();
        fs::write(staged.join(STAGED_DB_NAME), "restored").unwrap();
        fs::write(
            staged.join(backup_files::STAGED),
            backup_files::stage(&files).unwrap(),
        )
        .unwrap();
        fs::write(staged.join(MARKER_NAME), "{}").unwrap();
        Waiting {
            _tmp: tmp,
            data,
            actions: home.join(".ikenga/actions.json"),
            home,
            settings,
            aside,
        }
    }

    fn read(p: &Path) -> String {
        fs::read_to_string(p).unwrap()
    }

    /// What the next start does with a restore that waits: both in, and both of today's kept.
    #[test]
    fn a_waiting_restore_goes_in_and_keeps_what_was_there() {
        let w = waiting();
        assert_eq!(apply_staged_restore(&w.data, Some(&w.home)), Ok(None));
        assert_eq!(read(&w.data.join(DB_NAME)), "restored");
        assert!(!w.data.join("ikenga.db-wal").exists(), "the old log isn't the new one's");
        assert_eq!(read(&w.data.join(backup_swap::BEFORE)), "today");
        assert_eq!(read(&w.data.join("ikenga.db.before-restore-wal")), "today's log");
        assert!(read(&w.settings).contains("light"));
        assert!(read(&w.aside).contains("dark"));
        assert!(w.actions.exists());
        // Once.
        assert_eq!(fs::read_dir(w.data.join(STAGED_DIR)).unwrap().count(), 0);
        assert_eq!(apply_staged_restore(&w.data, Some(&w.home)), Ok(None));
        assert_eq!(read(&w.data.join(backup_swap::BEFORE)), "today");
    }

    /// An Ikenga before this one was cut short between the database and the settings.
    #[test]
    fn what_is_left_of_a_restore_is_done_at_the_next_start() {
        let w = waiting();
        let staged = w.data.join(STAGED_DIR);
        fs::remove_file(staged.join(backup_files::STAGED)).unwrap();
        let before = serde_json::json!({
            "settings": { "appearance": { "mode": "light" } },
            "aside": &w.aside,
        });
        fs::write(staged.join(backup_settings::STAGED), before.to_string()).unwrap();
        backup_swap::put_in(&w.data, &staged.join(STAGED_DB_NAME)).unwrap();
        assert_eq!(apply_staged_restore(&w.data, Some(&w.home)), Ok(None));
        assert!(read(&w.settings).contains("light"));
        assert!(read(&w.aside).contains("dark"));
        assert_eq!(read(&w.data.join(DB_NAME)), "restored");
        assert_eq!(read(&w.data.join(backup_swap::BEFORE)), "today");
        assert_eq!(fs::read_dir(staged).unwrap().count(), 0);
    }

    /// One of the files can't be put in: then nothing is, the database neither.
    #[test]
    fn a_restore_whose_files_do_not_go_in_is_called_off_whole() {
        for name in ["actions.json", "settings.json"] {
            let w = waiting();
            let path = w.home.join(".ikenga").join(name);
            // A folder with something in it can't be replaced by a file.
            let _ = fs::remove_file(&path);
            fs::create_dir_all(path.join("x")).unwrap();
            let there = fs::read(&w.settings).ok();
            let told = apply_staged_restore(&w.data, Some(&w.home)).unwrap().unwrap();
            assert_eq!(told.title, "The backup wasn’t restored", "{name}");
            assert_eq!(read(&w.data.join(DB_NAME)), "today", "{name}");
            assert_eq!(read(&w.data.join("ikenga.db-wal")), "today's log");
            assert_eq!(fs::read(&w.settings).ok(), there, "{name}");
            assert!(!w.data.join(STAGED_DIR).exists());
            assert_eq!(apply_staged_restore(&w.data, Some(&w.home)), Ok(None));
        }
    }

    /// The last start was cut short in the middle of the files, and this one can't finish it.
    #[test]
    fn one_that_the_last_start_left_and_this_one_takes_back_is_said() {
        let w = waiting();
        let staged = w.data.join(STAGED_DIR);
        let files = staged_files(&staged).unwrap();
        let plan = backup_files::Plan::new(&w.home, files).unwrap();
        plan.write(&w.data).unwrap();
        backup_swap::exchange(&w.data, &staged.join(STAGED_DB_NAME)).unwrap();
        fs::create_dir_all(w.actions.join("x")).unwrap();
        let off = backup_files::go_on(&w.data);
        assert!(off.is_some());
        let told = apply_staged_restore_if_present(&w.data, off).unwrap().unwrap();
        assert_eq!(told.title, "The backup wasn’t restored");
        assert_eq!(read(&w.data.join(DB_NAME)), "today");
        assert!(read(&w.settings).contains("dark"));
        assert!(!staged.exists());
    }

    /// It must not go through days later, over what was done until then.
    #[test]
    fn a_restore_that_fails_is_called_off_and_said() {
        let w = waiting();
        // A folder with something in it can't be made way for.
        let in_the_way = w.data.join("ikenga.db.before-restore");
        fs::create_dir_all(in_the_way.join("x")).unwrap();
        fs::write(w.data.join("ikenga.db.replacing"), "an earlier one").unwrap();
        let told = apply_staged_restore(&w.data, Some(&w.home)).unwrap().unwrap();
        assert_eq!(told.title, "The backup wasn’t restored");
        assert_eq!(read(&w.data.join(DB_NAME)), "today");
        assert_eq!(read(&w.data.join("ikenga.db-wal")), "today's log");
        assert!(read(&w.settings).contains("dark"));
        assert!(!w.data.join(STAGED_DIR).exists());
        assert_eq!(apply_staged_restore(&w.data, Some(&w.home)), Ok(None));
        assert_eq!(read(&w.data.join(DB_NAME)), "today");
    }

    async fn fresh_db() -> (PaDb, tempfile::TempDir) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = PaDb::new(tmp.path().join("pa.db"));
        (db, tmp)
    }

    fn read_export_dir(dir: &Path) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for entry in fs::read_dir(dir).expect("read export dir") {
            let p = entry.unwrap().path();
            if p.extension().and_then(|e| e.to_str()) == Some("ndjson") {
                let name = p.file_name().unwrap().to_str().unwrap().to_string();
                let content = fs::read_to_string(&p).expect("read ndjson");
                out.insert(name, content);
            }
        }
        out
    }

    /// WP-06 DoD: export → import into fresh db → re-export is BYTE-IDENTICAL;
    /// a single-row edit in the original db yields exactly one changed line in
    /// the affected table's .ndjson (i.e. a git diff is a single hunk).
    #[tokio::test]
    async fn wp06_ndjson_round_trip_byte_identical() {
        // ── db1: apply schema + insert two known tasks ────────────────────────
        let (db1, _tmp1) = fresh_db().await;
        let pool1 = db1.ensure_pool().await.expect("db1 ensure_pool");

        sqlx::query("INSERT INTO tasks (id, title, status, priority) VALUES (?, ?, ?, ?)")
            .bind("tsk_rt_001")
            .bind("Round-trip task alpha")
            .bind("pending")
            .bind("medium")
            .execute(&pool1)
            .await
            .expect("insert task 1");

        sqlx::query("INSERT INTO tasks (id, title, status, priority) VALUES (?, ?, ?, ?)")
            .bind("tsk_rt_002")
            .bind("Round-trip task beta")
            .bind("done")
            .bind("high")
            .execute(&pool1)
            .await
            .expect("insert task 2");

        // ── export1 from db1 ──────────────────────────────────────────────────
        let exp1 = tempfile::tempdir().expect("exp1 dir");
        export_ndjson_to_dir(&pool1, exp1.path())
            .await
            .expect("export1");

        // ── db2: fresh schema + import from export1 ───────────────────────────
        let (db2, _tmp2) = fresh_db().await;
        let pool2 = db2.ensure_pool().await.expect("db2 ensure_pool");
        import_ndjson_from_dir(&pool2, exp1.path())
            .await
            .expect("import into db2");

        // ── export2 from db2 ──────────────────────────────────────────────────
        let exp2 = tempfile::tempdir().expect("exp2 dir");
        export_ndjson_to_dir(&pool2, exp2.path())
            .await
            .expect("export2");

        // ── assert BYTE-IDENTICAL ─────────────────────────────────────────────
        let snap1 = read_export_dir(exp1.path());
        let snap2 = read_export_dir(exp2.path());
        assert_eq!(
            snap1.len(),
            snap2.len(),
            "both exports must have the same number of .ndjson files"
        );
        for (name, c1) in &snap1 {
            let c2 = snap2
                .get(name)
                .unwrap_or_else(|| panic!("{name} missing from re-export"));
            assert_eq!(
                c1, c2,
                "re-export of {name} must be byte-identical to first export"
            );
        }

        // ── single-row edit → exactly one line differs ────────────────────────
        sqlx::query("UPDATE tasks SET status = 'in_progress' WHERE id = 'tsk_rt_001'")
            .execute(&pool1)
            .await
            .expect("update task");

        let exp3 = tempfile::tempdir().expect("exp3 dir");
        export_ndjson_to_dir(&pool1, exp3.path())
            .await
            .expect("export3");

        let snap3 = read_export_dir(exp3.path());
        let tasks1 = snap1.get("tasks.ndjson").expect("tasks.ndjson in snap1");
        let tasks3 = snap3.get("tasks.ndjson").expect("tasks.ndjson in snap3");

        let lines1: Vec<&str> = tasks1.lines().collect();
        let lines3: Vec<&str> = tasks3.lines().collect();
        assert_eq!(
            lines1.len(),
            lines3.len(),
            "a row-update must not change the line count"
        );
        let diff_count = lines1
            .iter()
            .zip(lines3.iter())
            .filter(|(a, b)| a != b)
            .count();
        assert_eq!(
            diff_count, 1,
            "exactly one line must differ after a single-row edit (got {diff_count})"
        );
    }
}
