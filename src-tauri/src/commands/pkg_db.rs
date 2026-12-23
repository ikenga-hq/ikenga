//! Package-scoped SQLite access for the `host.dbQuery` / `host.dbExec` iframe
//! verbs — the Rust second line.
//!
//! The frontend dispatcher (`pkg-iframe-host.tsx`) already gates these verbs on
//! the package's `capabilities.sqlite` and its declared
//! `permissions["sqlite.tables"]`, but it did so on the way to the general,
//! unscoped `db_query` / `db_exec` commands, so the table scope was enforced in
//! the frontend only. These commands re-enforce it in Rust against the
//! package's own manifest, and run the statement under SQLite's own authorizer
//! (`pkg::db_authorizer`) so what it may touch is decided by the engine, not by
//! a regex — a comma-join, a sub-select or `INSERT … SELECT` cannot reach a
//! table outside the package's declared `sqlite.tables`. The `pkg_id` is the
//! value the host resolved for the calling frame; a page cannot choose it (it
//! has no command surface — its origin is opaque), so these refuse by the
//! identity the host asserts, not one a page supplies.

use std::sync::Arc;

use serde_json::Value;
use tauri::State;

use crate::commands::db::PaDb;
use crate::commands::pkg::KernelState;
use crate::pkg::db_authorizer::{run_scoped_exec, run_scoped_query};
use crate::pkg::manifest::Package;

/// The tables a package declared it may touch (`permissions["sqlite.tables"]`,
/// plus the deprecated api=1 `supabase.tables` alias), and whether it declared
/// `capabilities.sqlite` at all. `None` when the package is not installed or its
/// manifest will not load — fail closed.
fn declared_tables(kernel: &crate::pkg::kernel::Kernel, pkg_id: &str) -> Option<Vec<String>> {
    let install_path = kernel.installed_path(pkg_id)?;
    let pkg = Package::load(&install_path)
        .map_err(|e| tracing::warn!("[pkg_db] pkg `{pkg_id}` manifest reload failed: {e:#}"))
        .ok()?;
    // Gate on the capability, mirroring the frontend's `pkgDeclaresSqlite`.
    pkg.manifest.capabilities.as_ref()?.sqlite.as_ref()?;
    let perms = &pkg.manifest.permissions;
    let mut tables = perms.sqlite_tables.clone();
    tables.extend(perms.supabase_tables.iter().cloned());
    Some(tables)
}

#[tauri::command]
pub async fn pkg_db_query(
    kernel: State<'_, KernelState>,
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    sql: String,
    params: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let allowed = declared_tables(&kernel.0, &pkg_id)
        .ok_or_else(|| format!("pkg `{pkg_id}` lacks the 'sqlite' capability"))?;
    run_scoped_query(&db, &allowed, &sql, &params).await
}

#[tauri::command]
pub async fn pkg_db_exec(
    kernel: State<'_, KernelState>,
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    sql: String,
    params: Vec<Value>,
) -> Result<(), String> {
    let allowed = declared_tables(&kernel.0, &pkg_id)
        .ok_or_else(|| format!("pkg `{pkg_id}` lacks the 'sqlite' capability"))?;
    run_scoped_exec(&db, &allowed, &sql, &params).await.map(|_| ())
}
