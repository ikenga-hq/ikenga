//! Permissions registry: what each package declares about files, kept to be shown and
//! checked for sense. **It grants nothing.** A package's page has no way to the file
//! system, and its programs run as the person does and can open what they can. So
//! `fs.read` and `fs.write` say what a package means to use, as `net` does.
//!
//! It used to add a Tauri capability for each path. Those counted for Ikenga's own
//! window, never for the package, and Tauri keeps the paths of all added capabilities
//! under the same few numbers: one package's paths became part of another's grant. Add
//! none here.
//!
//! What is enforced, and where: `shell.execute` at the kernel's spawn sites
//! (`pkg::permissions_check`), vault keys by the prefix check, SQLite tables by
//! `pkg::db_authorizer`.
//!
//! Placeholders in a path, resolved at register time:
//!   - `$pkg_install/...` → the package's install dir
//!   - `$pkg_data/...`    → `<app_data_dir>/pkgs/<id>/data`
//!   - `$home/...`        → the home folder
//!
//! A path with `..` or an unknown placeholder refuses the package: nobody could tell
//! what it asks for.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::commands::db::PaDb;
use crate::pkg::manifest::Package;
use crate::pkg::registry::Registry;

/// One declared scope, mirrors `pkg_permissions_granted` schema for the
/// in-memory snapshot.
#[derive(Debug, Clone, Serialize)]
pub struct GrantedScope {
    pub pkg_id: String,
    pub scope_kind: String,  // "fs.read" | "fs.write"
    pub scope_value: String, // resolved path
}

pub struct PermissionsRegistry {
    app: AppHandle,
    db: Arc<PaDb>,
    /// Granted scopes per package. Used for snapshot + uninstall (in-memory
    /// only — persistent state lives in `pkg_permissions_granted`).
    granted: RwLock<HashMap<String, Vec<GrantedScope>>>,
}

impl PermissionsRegistry {
    pub fn new(app: AppHandle, db: Arc<PaDb>) -> Self {
        Self {
            app,
            db,
            granted: RwLock::new(HashMap::new()),
        }
    }

    /// Resolve placeholder-bearing paths to absolute paths for this package.
    /// Returns Err on unrecognised placeholders, so a typo is seen.
    fn resolve_path(&self, pkg: &Package, raw: &str) -> Result<PathBuf> {
        let home = crate::platform::home_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        let app_data = self
            .app
            .path()
            .app_data_dir()
            .map_err(|e| anyhow!("app_data_dir: {e}"))?;
        let pkg_data = app_data.join("pkgs").join(&pkg.manifest.id).join("data");
        let install = pkg.install_path.display().to_string();

        // Refuse any `..` segment before expansion. A grant like
        // `$pkg_data/../..` would otherwise resolve to a path above the
        // package's folder and be shown as one inside it.
        if crate::pkg::trust_state::has_parent_traversal(raw) {
            return Err(anyhow!(
                "fs scope `{raw}` contains a `..` segment, which is not allowed"
            ));
        }

        let expanded = raw
            .replace("$pkg_install", &install)
            .replace("$pkg_data", &pkg_data.display().to_string())
            .replace("$home", &home);

        if expanded.contains('$') {
            return Err(anyhow!(
                "unresolved placeholder in `{raw}` (got `{expanded}`)"
            ));
        }
        Ok(PathBuf::from(expanded))
    }

    /// Persist a row. Errors are logged but not fatal: it is a record.
    fn persist(&self, scope: &GrantedScope) {
        let db = self.db.clone();
        let s = scope.clone();
        let now = chrono::Utc::now().timestamp_millis();
        let res: Result<(), anyhow::Error> = tauri::async_runtime::block_on(async move {
            let pool = db.ensure_pool().await.map_err(|e| anyhow!(e))?;
            sqlx::query(
                "INSERT OR REPLACE INTO pkg_permissions_granted
                 (pkg_id, scope_kind, scope_value, granted_at)
                 VALUES (?, ?, ?, ?)",
            )
            .bind(&s.pkg_id)
            .bind(&s.scope_kind)
            .bind(&s.scope_value)
            .bind(now)
            .execute(&pool)
            .await
            .map_err(|e| anyhow!("insert pkg_permissions_granted: {e}"))?;
            Ok(())
        });
        if let Err(e) = res {
            log::warn!(
                "[pkg.permissions] persist `{}/{}/{}` failed: {e:#}",
                scope.pkg_id,
                scope.scope_kind,
                scope.scope_value
            );
        }
    }

    fn delete_grants(&self, pkg_id: &str) {
        let db = self.db.clone();
        let id = pkg_id.to_string();
        let res: Result<(), anyhow::Error> = tauri::async_runtime::block_on(async move {
            let pool = db.ensure_pool().await.map_err(|e| anyhow!(e))?;
            sqlx::query("DELETE FROM pkg_permissions_granted WHERE pkg_id = ?")
                .bind(&id)
                .execute(&pool)
                .await
                .map_err(|e| anyhow!("delete grants: {e}"))?;
            Ok(())
        });
        if let Err(e) = res {
            log::warn!("[pkg.permissions] delete grants for `{pkg_id}` failed: {e:#}");
        }
    }

    fn declared(&self, pkg: &Package, kind: &str, paths: &[String]) -> Result<Vec<GrantedScope>> {
        paths
            .iter()
            .enumerate()
            .map(|(i, raw)| {
                let path = self
                    .resolve_path(pkg, raw)
                    .with_context(|| format!("pkg `{}` {kind}[{i}] = `{raw}`", pkg.manifest.id))?;
                Ok(GrantedScope {
                    pkg_id: pkg.manifest.id.clone(),
                    scope_kind: kind.into(),
                    scope_value: path.display().to_string(),
                })
            })
            .collect()
    }
}

impl Registry for PermissionsRegistry {
    fn name(&self) -> &'static str {
        "permissions"
    }

    fn register(&self, pkg: &Package) -> Result<()> {
        let perms = &pkg.manifest.permissions;
        if perms.fs_read.is_empty() && perms.fs_write.is_empty() && perms.shell_execute.is_empty() {
            return Ok(());
        }

        let mut grants = self.declared(pkg, "fs.read", &perms.fs_read)?;
        grants.extend(self.declared(pkg, "fs.write", &perms.fs_write)?);

        // Persist + record in-memory.
        for g in &grants {
            self.persist(g);
        }
        let mut map = self
            .granted
            .write()
            .map_err(|_| anyhow!("permissions lock poisoned"))?;
        map.insert(pkg.manifest.id.clone(), grants);
        Ok(())
    }

    fn unregister(&self, pkg_id: &str) -> Result<()> {
        self.delete_grants(pkg_id);
        if let Ok(mut map) = self.granted.write() {
            map.remove(pkg_id);
        }
        Ok(())
    }

    fn snapshot(&self) -> Value {
        let map = match self.granted.read() {
            Ok(g) => g,
            Err(_) => return json!({ "error": "lock poisoned" }),
        };
        let entries: Vec<Value> = map
            .values()
            .flat_map(|v| {
                v.iter()
                    .map(|g| serde_json::to_value(g).unwrap_or(json!(null)))
            })
            .collect();
        json!({
            "count": entries.len(),
            "entries": entries,
            "note": "declared by the packages; grants nothing",
        })
    }
}
