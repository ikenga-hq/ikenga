//! Per-package settings values: the `pkg_settings` table read/upsert and the
//! schema-default merge behind `pkg_settings_get` / `pkg_settings_set`.
//!
//! Headless (WP-19): the desktop commands pass the schema from the in-memory
//! `SettingsRegistry`; the daemon passes the schema from the manifest in its
//! read-only `--pkgs-dir` index. Both registries take the schema from the
//! manifest through [`declared_schema`], so for the same manifest they hold
//! the same fields — and an unknown pkg is `None` on both, which is the
//! desktop's answer too (`schema: null` and no values — not an error).

use serde_json::{Map, Value};

use crate::db::PaDb;
use crate::pkg::manifest::{Package, SettingsField};

#[derive(serde::Serialize)]
pub struct PkgSettingsSnapshot {
    pub pkg_id: String,
    pub schema: Value,
    pub values: Value,
}

/// The schema a registry holds for `pkg`: `settings.schema` when it declares
/// at least one field, else `None` (a pkg with an empty or absent block has no
/// schema to report — the `SettingsRegistry` never records one).
pub fn declared_schema(pkg: &Package) -> Option<Vec<SettingsField>> {
    match &pkg.manifest.settings {
        Some(block) if !block.schema.is_empty() => Some(block.schema.clone()),
        _ => None,
    }
}

/// A key: kept with the saved keys, never here.
fn is_secret(field: &SettingsField) -> bool {
    field.field_type == "secret"
}

/// Whether the stored value of `key` may be given out: a field the package
/// declares, and no secret.
pub fn is_given(schema: &[SettingsField], key: &str) -> bool {
    schema.iter().any(|f| f.key == key && !is_secret(f))
}

/// What `schema` alone says: its fields, each with its default. No stored row
/// is read. A secret field is in the schema and never among the values.
pub fn declared(pkg_id: String, schema: Option<Vec<SettingsField>>) -> PkgSettingsSnapshot {
    let values: Map<String, Value> = schema
        .iter()
        .flatten()
        .filter(|f| !is_secret(f))
        .map(|f| (f.key.clone(), f.default.clone()))
        .collect();
    PkgSettingsSnapshot {
        pkg_id,
        schema: serde_json::to_value(schema).unwrap_or(Value::Null),
        values: Value::Object(values),
    }
}

/// Stored rows for `pkg_id` over [`declared`].
///
/// Lets `pkg_settings_get` return a complete shape from first-launch even
/// before the user has set anything (the registry doesn't pre-seed because the
/// pkg_settings.pkg_id FK isn't satisfied until kernel persists install). A
/// row the schema doesn't declare, or declares as a secret, stays where it is
/// and is not given out.
pub async fn get(
    db: &PaDb,
    pkg_id: String,
    schema: Option<Vec<SettingsField>>,
) -> Result<PkgSettingsSnapshot, String> {
    let pool = db.ensure_pool().await?;
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value_json FROM pkg_settings WHERE pkg_id = ?")
            .bind(&pkg_id)
            .fetch_all(&pool)
            .await
            .map_err(|e| format!("read pkg_settings: {e}"))?;
    let mut snapshot = declared(pkg_id, schema);
    if let Value::Object(values) = &mut snapshot.values {
        for (k, vj) in rows {
            if let Some(slot) = values.get_mut(&k) {
                *slot = serde_json::from_str(&vj).unwrap_or(Value::String(vj));
            }
        }
    }
    Ok(snapshot)
}

/// Whether `key` may be written: a field the package declares, and no secret.
pub fn check_writable(
    pkg_id: &str,
    schema: Option<&[SettingsField]>,
    key: &str,
) -> Result<(), String> {
    match schema.unwrap_or_default().iter().find(|f| f.key == key) {
        None => Err(format!("pkg `{pkg_id}` declares no setting `{key}`")),
        Some(f) if is_secret(f) => Err(format!(
            "`{key}` is a key. Save it under Settings, Secrets: a package reads it only from there"
        )),
        Some(_) => Ok(()),
    }
}

/// Upsert one `(pkg_id, key)` row. Storage is schemaless JSON (`value_json`),
/// so any value round-trips. The caller asks [`check_writable`] first.
pub async fn set(db: &PaDb, pkg_id: &str, key: &str, value: &Value) -> Result<(), String> {
    let value_json = serde_json::to_string(value).map_err(|e| format!("serialize value: {e}"))?;
    let now = chrono::Utc::now().timestamp_millis();
    let pool = db.ensure_pool().await?;
    sqlx::query(
        "INSERT INTO pkg_settings (pkg_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pkg_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at",
    )
    .bind(pkg_id)
    .bind(key)
    .bind(&value_json)
    .bind(now)
    .execute(&pool)
    .await
    .map_err(|e| format!("upsert pkg_settings: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema() -> Vec<SettingsField> {
        serde_json::from_value(json!([
            { "key": "columns", "type": "number", "label": "Columns", "default": 3 },
            { "key": "api_key", "type": "secret", "label": "Key", "default": "" },
        ]))
        .unwrap()
    }

    #[tokio::test]
    async fn only_a_declared_field_that_is_no_secret_has_its_stored_value_given() {
        let tmp = tempfile::tempdir().unwrap();
        let db = PaDb::new(tmp.path().join("ikenga.db"));
        crate::db::exec(
            &db,
            "INSERT INTO pkg_installed \
             (id, version, ikenga_api, manifest_json, install_path, enabled, installed_at) \
             VALUES ('p', '1', '1', '{}', '/x', 1, 0)",
            &[],
        )
        .await
        .unwrap();
        // As an earlier version may have left them.
        for key in ["columns", "api_key", "gone"] {
            set(&db, "p", key, &json!("STORED")).await.unwrap();
        }
        let got = get(&db, "p".into(), Some(schema())).await.unwrap();
        assert_eq!(got.values, json!({ "columns": "STORED" }));
        assert_eq!(got.schema[1]["key"], "api_key", "the field is still named");
        let got = get(&db, "p".into(), None).await.unwrap();
        assert_eq!((got.schema, got.values), (Value::Null, json!({})));
        assert_eq!(declared("p".into(), Some(schema())).values, json!({ "columns": 3 }));
        // And nothing was cleared away.
        let pool = db.ensure_pool().await.unwrap();
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pkg_settings")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, 3);
    }

    #[test]
    fn a_secret_or_an_undeclared_field_is_not_written() {
        let schema = schema();
        assert_eq!(check_writable("p", Some(&schema), "columns"), Ok(()));
        let e = check_writable("p", Some(&schema), "api_key").unwrap_err();
        assert!(e.contains("Settings, Secrets"), "{e}");
        for (schema, key) in [(Some(&schema[..]), "gone"), (None, "columns")] {
            let e = check_writable("p", schema, key).unwrap_err();
            assert_eq!(e, format!("pkg `p` declares no setting `{key}`"));
        }
    }
}
