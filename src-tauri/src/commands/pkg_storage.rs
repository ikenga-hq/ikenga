//! Host-backed per-package localStorage (`pkg_local_storage`).
//!
//! Package pages run at an opaque origin, where the browser's own
//! `localStorage` throws. Their key/value state is kept here instead, scoped
//! to the owning package: the content server seeds a page from these rows
//! (synchronously, before the page's own code runs) and writes flow back
//! through these commands. A package only ever sees its own rows — the caller
//! passes the `pkg_id` the host resolved for the frame; a page cannot choose
//! it, because it reaches these commands only via the host dispatcher, never
//! `invoke` (the opaque frame has no command surface).

use std::collections::HashMap;
use std::sync::Arc;

use tauri::State;

use crate::commands::db::PaDb;

/// Largest total a single package may keep: the order of a browser's ~5 MB
/// per-origin localStorage budget, and counted as a browser counts it (keys and
/// values, in UTF-16 units). The page's own store enforces the same limit and
/// tells the page when it is full; this side must never be the stricter one,
/// or a write the page believes it made would be lost.
pub const MAX_TOTAL_UNITS: i64 = 5 * 1024 * 1024;

fn units(s: &str) -> i64 {
    s.encode_utf16().count() as i64
}

/// All of a package's stored keys. Used by `pkg_content_html` to seed the page
/// and available to the frontend for the one-time carry-over.
pub async fn read_all(db: &Arc<PaDb>, pkg_id: &str) -> Result<HashMap<String, String>, String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value FROM pkg_local_storage WHERE pkg_id = ?")
            .bind(pkg_id)
            .fetch_all(&pool)
            .await
            .map_err(|e| format!("pkg_local_storage read: {e}"))?;
    Ok(rows.into_iter().collect())
}

#[tauri::command]
pub async fn pkg_storage_read_all(
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
) -> Result<HashMap<String, String>, String> {
    read_all(&db, &pkg_id).await
}

#[tauri::command]
pub async fn pkg_storage_set(
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    // Enforce the per-package total: sum the other keys and reject a write that
    // would push the package over budget. Cheap at these sizes and keeps one
    // package from filling the shared DB. SQLite's LENGTH counts code points,
    // so the sum is at most what the page counted.
    let others: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(LENGTH(key) + LENGTH(value)), 0) FROM pkg_local_storage WHERE pkg_id = ? AND key <> ?",
    )
    .bind(&pkg_id)
    .bind(&key)
    .fetch_one(&pool)
    .await
    .map_err(|e| format!("pkg_local_storage total: {e}"))?;
    if others + units(&key) + units(&value) > MAX_TOTAL_UNITS {
        return Err(format!(
            "pkg `{pkg_id}` storage would exceed its budget of {MAX_TOTAL_UNITS} characters"
        ));
    }
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT OR REPLACE INTO pkg_local_storage (pkg_id, key, value, updated_at) VALUES (?, ?, ?, ?)",
    )
    .bind(&pkg_id)
    .bind(&key)
    .bind(&value)
    .bind(now)
    .execute(&pool)
    .await
    .map_err(|e| format!("pkg_local_storage set: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn pkg_storage_remove(
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    key: String,
) -> Result<(), String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM pkg_local_storage WHERE pkg_id = ? AND key = ?")
        .bind(&pkg_id)
        .bind(&key)
        .execute(&pool)
        .await
        .map_err(|e| format!("pkg_local_storage remove: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn pkg_storage_clear(db: State<'_, Arc<PaDb>>, pkg_id: String) -> Result<(), String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM pkg_local_storage WHERE pkg_id = ?")
        .bind(&pkg_id)
        .execute(&pool)
        .await
        .map_err(|e| format!("pkg_local_storage clear: {e}"))?;
    Ok(())
}

/// Seed rows the carry-over hands over, written only when the package has no
/// row for that key yet so a re-run never clobbers live state. Used by the
/// one-time migration of pre-opaque localStorage. Returns how many were taken.
#[tauri::command]
pub async fn pkg_storage_seed_missing(
    db: State<'_, Arc<PaDb>>,
    pkg_id: String,
    entries: HashMap<String, String>,
) -> Result<u32, String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    let now = chrono::Utc::now().timestamp_millis();
    let mut taken = 0u32;
    for (key, value) in entries {
        let res = sqlx::query(
            "INSERT OR IGNORE INTO pkg_local_storage (pkg_id, key, value, updated_at) VALUES (?, ?, ?, ?)",
        )
        .bind(&pkg_id)
        .bind(&key)
        .bind(&value)
        .bind(now)
        .execute(&pool)
        .await
        .map_err(|e| format!("pkg_local_storage seed: {e}"))?;
        taken += res.rows_affected() as u32;
    }
    Ok(taken)
}

#[cfg(test)]
mod storage_schema_tests {
    use sqlx::Row;

    const MIGRATION: &str = include_str!("../../migrations/0078_pkg_local_storage.sql");

    // The page counts UTF-16 units. SQLite's LENGTH counts code points, so the
    // stored sum can only be smaller: what the page accepted is never refused.
    #[tokio::test]
    async fn the_budget_is_never_stricter_than_the_page() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        for text in ["plain", "Größe", "ọba", "🙂🙂"] {
            let stored: i64 = sqlx::query_scalar("SELECT LENGTH(?)")
                .bind(text)
                .fetch_one(&pool)
                .await
                .unwrap();
            assert!(stored <= super::units(text), "{text}");
        }
        assert_eq!(super::units("🙂"), 2, "as JavaScript counts it");
    }

    // A package UPDATE runs INSERT OR REPLACE INTO pkg_installed, which deletes
    // the old row and reinserts it. If pkg_local_storage had ON DELETE CASCADE,
    // that would wipe the package's saved state on every update. It must not —
    // the table carries no foreign key, so an update leaves its rows intact.
    #[tokio::test]
    async fn an_update_of_the_owning_package_does_not_wipe_storage() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(&pool)
            .await
            .unwrap();
        // A stand-in for the real pkg_installed, and our table from the migration.
        sqlx::query("CREATE TABLE pkg_installed (id TEXT PRIMARY KEY, version TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(MIGRATION).execute(&pool).await.unwrap();

        sqlx::query("INSERT INTO pkg_installed (id, version) VALUES ('com.x', '1.0.0')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO pkg_local_storage (pkg_id, key, value, updated_at) VALUES ('com.x','studio:draft','my work',1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        // The update: INSERT OR REPLACE replaces the pkg_installed row.
        sqlx::query("INSERT OR REPLACE INTO pkg_installed (id, version) VALUES ('com.x', '1.1.0')")
            .execute(&pool)
            .await
            .unwrap();

        let v: Option<String> =
            sqlx::query("SELECT value FROM pkg_local_storage WHERE pkg_id='com.x' AND key='studio:draft'")
                .fetch_optional(&pool)
                .await
                .unwrap()
                .map(|r| r.get(0));
        assert_eq!(v.as_deref(), Some("my work"), "an update must not drop storage");

        // And the schema itself declares no foreign key / cascade.
        let sql: String = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='pkg_local_storage'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(!sql.to_uppercase().contains("FOREIGN KEY"));
        assert!(!sql.to_uppercase().contains("CASCADE"));
    }
}
