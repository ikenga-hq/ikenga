//! The real per-package DB sandbox: SQLite itself decides what a package's
//! statement may touch, via `sqlite3_set_authorizer`.
//!
//! # Why the text rules are not enough
//!
//! [`crate::pkg::db_scope`] classifies a statement and pulls table names out of
//! it with regular expressions. That is a good first answer with readable
//! messages, but it is not what protects: a statement can reach a table the
//! regex never names —
//!
//! - `SELECT v FROM own, secrets` (comma join) — the extractor finds only `own`.
//! - `SELECT v FROM own JOIN/**/secrets` — a comment splits the keyword.
//! - `INSERT INTO own SELECT v FROM secrets` — only the target is checked.
//! - `UPDATE own SET a = (SELECT v FROM secrets)` — the sub-select is unseen.
//!
//! No better regex closes that; only the engine knows what a prepared statement
//! reads and writes. So every package statement runs on a
//! dedicated connection carrying an authorizer callback that is consulted for
//! each table/column access and each function, and denies anything outside the
//! package's declared `permissions["sqlite.tables"]`.
//!
//! # Shape
//!
//! What a package declares counts only as far as [`db_tables`] goes: a table
//! Ikenga keeps to itself is denied, declared or not, and one that only Ikenga
//! changes can be read and not written.
//!
//! [`db_scope::authorize`] still runs first — statement kind, the one-statement
//! rule, and the human-readable refusal. Then [`run_scoped_query`] /
//! [`run_scoped_exec`] execute under the authorizer. All three callers (the
//! desktop `pkg_db_*` commands, the backend bridge `iyke::pkg_db`, and the
//! daemon's RPC arm) go through these, so there is one enforced gate.
//!
//! # Safety notes
//!
//! - The connection is dedicated and thrown away after the one statement, so
//!   the authorizer can never linger on a pooled connection other shell code
//!   reuses. The query path opens it read-only as a second line.
//! - Only the real table name decides. The name of the view, trigger or
//!   sub-query an access is made for is ignored, because a statement can choose
//!   that name itself. So a view reads only when its base tables are declared
//!   too, and `no_migration_defines_a_trigger` keeps triggers out.
//! - Known gap, on the strict side: counting the rows of a sub-query SQLite
//!   stores first (`WITH a AS MATERIALIZED (..) SELECT count(*) FROM a`) asks to
//!   read a table called `a`, and is refused.
//! - `sqlite_master`, `pragma_*`, `ATTACH`, arbitrary PRAGMA, and `load_extension`
//!   are all denied (they are not SELECT/READ/WRITE on an allowed table).
//! - A progress handler caps wall-clock time and the result is capped in rows,
//!   so a cartesian product cannot hang or exhaust memory.

use std::collections::HashSet;
use std::os::raw::{c_char, c_int, c_void};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::db::{bind_params, row_to_json, ExecResult, PaDb};
use crate::pkg::db_scope::{self, DbMode};
use crate::pkg::db_tables;

/// Most rows a single package query returns. A guard against a cartesian
/// product within allowed tables, not a feature; far above any real view.
const ROW_CAP: usize = 50_000;

/// Wall-clock ceiling for a single package statement, enforced by the progress
/// handler. Lock waits are already bounded by the pool's `busy_timeout`; this
/// bounds CPU on a runaway query.
const TIME_BUDGET: Duration = Duration::from_secs(10);

/// What the authorizer is allowed to pass, for one statement.
struct AuthCtx {
    /// Allowed table names, lowercased (SQLite identifiers are case-insensitive).
    allowed: HashSet<String>,
    /// True for the write path (INSERT/UPDATE/DELETE on an allowed table).
    write: bool,
    /// When the statement must be interrupted (progress handler).
    deadline: Instant,
}

fn cstr_lower(p: *const c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: SQLite hands the authorizer valid NUL-terminated C strings.
    unsafe { std::ffi::CStr::from_ptr(p) }
        .to_string_lossy()
        .to_ascii_lowercase()
}

/// SQL functions a package may NOT call: the ones that escape the SQL data
/// model (the authorizer's table gating confines everything else). A function
/// that only transforms values already READ from an allowed table is harmless —
/// it cannot reach a table the READ check denied — so the risk is solely the
/// functions that read the filesystem, load native code, or are a known memory
/// bug. Those are denied by name; every other scalar/aggregate/window/json/date
/// function is allowed, so ordinary package queries are unaffected. (An allow
/// list was considered and rejected: the safe set is large, version-dependent
/// and includes window/json/math functions real packages use, so an allow list
/// would break pages without adding safety the table gating does not give.)
/// `load_extension` is also disabled at the C-API level by default; this is
/// belt-and-braces. See the module test `dangerous_functions_are_denied`.
const DENIED_FUNCTIONS: &[&str] = &[
    "load_extension", // loads arbitrary native code
    "readfile",       // fileio extension: read any file
    "writefile",      // fileio extension: write any file
    "fileio",
    "readfile_mmap",
    "edit",            // opens $EDITOR / a subprocess
    "zipfile",         // zip vfs
    "zipfile_cds",
    "unzip",
    "fts3_tokenizer",  // 2-arg form is a pointer-forgery RCE vector
    "sqlite_dbpage",   // raw page access, bypasses the table model
];

/// The authorizer callback. SQLite calls it while preparing a statement, once
/// per table/column access and per function. Returns `SQLITE_OK` to allow or
/// `SQLITE_DENY` to reject the whole statement.
///
/// The sixth argument (`_inner_name`) is the name of the trigger, view OR
/// NAMED SUB-QUERY (CTE) on whose behalf the access is made — and a package
/// writes CTE names itself, so it is NEVER consulted here: trusting it let a
/// package read any table by wrapping it in a CTE
/// (`WITH a AS (SELECT * FROM own, secret) SELECT * FROM a` — the access to
/// `secret` carried the attacker-chosen name `a`). Every table access is gated
/// on `arg1` (the real table) alone. A declared view therefore reads only when
/// its base tables are ALSO declared (finance declares `latest_account_balances`
/// and its base `transaction_ledger`); a view whose base tables are not declared
/// is refused — acceptable, and `no_migration_defines_a_trigger` plus the view
/// tests record the contract.
unsafe extern "C" fn authorizer_cb(
    user: *mut c_void,
    action: c_int,
    arg1: *const c_char,
    arg2: *const c_char,
    _db_name: *const c_char,
    _inner_name: *const c_char,
) -> c_int {
    let ctx = &*(user as *const AuthCtx);
    let allowed = |t: *const c_char| ctx.allowed.contains(&cstr_lower(t));

    match action {
        libsqlite3_sys::SQLITE_SELECT | libsqlite3_sys::SQLITE_RECURSIVE => {
            libsqlite3_sys::SQLITE_OK
        }
        // arg2 is the function name. Deny only the data-model-escaping ones.
        libsqlite3_sys::SQLITE_FUNCTION => {
            if DENIED_FUNCTIONS.contains(&cstr_lower(arg2).as_str()) {
                libsqlite3_sys::SQLITE_DENY
            } else {
                libsqlite3_sys::SQLITE_OK
            }
        }
        // arg1 is the table. READ (any column, including `count(*)` where the
        // column name is empty) only on an allowed table — `sqlite_master`,
        // `pragma_*` vtabs and a CTE/view's base tables all arrive here and are
        // gated on arg1 the same way.
        libsqlite3_sys::SQLITE_READ => {
            if allowed(arg1) {
                libsqlite3_sys::SQLITE_OK
            } else {
                libsqlite3_sys::SQLITE_DENY
            }
        }
        // Writes only in write mode, only on an allowed table that isn't for
        // reading only.
        libsqlite3_sys::SQLITE_INSERT
        | libsqlite3_sys::SQLITE_UPDATE
        | libsqlite3_sys::SQLITE_DELETE => {
            if ctx.write && allowed(arg1) && !db_tables::is_read_only(&cstr_lower(arg1)) {
                libsqlite3_sys::SQLITE_OK
            } else {
                libsqlite3_sys::SQLITE_DENY
            }
        }
        // Everything else — ATTACH, DETACH, PRAGMA, TRANSACTION, SAVEPOINT, all
        // DDL (so a package cannot CREATE a trigger/view/table), `load_extension`
        // as an action. Denied.
        _ => libsqlite3_sys::SQLITE_DENY,
    }
}

/// Progress handler: interrupt the statement once its time budget is spent.
unsafe extern "C" fn progress_cb(user: *mut c_void) -> c_int {
    let ctx = &*(user as *const AuthCtx);
    if Instant::now() >= ctx.deadline {
        1 // non-zero → SQLITE_INTERRUPT
    } else {
        0
    }
}

/// Install the authorizer + progress handler on a freshly-locked connection.
/// The handle is released when this returns; both callbacks stay installed on
/// the connection (a connection-level setting) until it is dropped.
///
/// Takes `ctx` by shared reference (AuthCtx is Sync, so `&AuthCtx` is Send) and
/// turns it into the C `user_data` pointer only AFTER the one `await`, so this
/// future holds no raw pointer across a suspend point and stays `Send` — a Tauri
/// command / axum handler future must be. The caller keeps the owning `Box`
/// alive until after the connection is dropped, so the address the callbacks
/// hold stays valid for as long as SQLite can call them.
async fn install(
    conn: &mut sqlx::sqlite::SqliteConnection,
    ctx: &AuthCtx,
) -> Result<(), String> {
    // `lock_handle` (an inherent method on SqliteConnection) gives exclusive
    // access to the raw `sqlite3*`.
    let mut handle = conn
        .lock_handle()
        .await
        .map_err(|e| format!("db authorizer: lock_handle: {e}"))?;
    let raw = handle.as_raw_handle().as_ptr();
    let user = ctx as *const AuthCtx as *mut c_void;
    // SAFETY: `raw` is a live sqlite3 handle held by the lock; `user` points at
    // the caller's `AuthCtx`, which outlives the connection.
    unsafe {
        let rc = libsqlite3_sys::sqlite3_set_authorizer(raw, Some(authorizer_cb), user);
        if rc != libsqlite3_sys::SQLITE_OK {
            return Err("db authorizer: set_authorizer failed".to_string());
        }
        // Check the budget every ~1000 VDBE ops.
        libsqlite3_sys::sqlite3_progress_handler(raw, 1000, Some(progress_cb), user);
    }
    Ok(())
}

/// Map a sqlx error from a denied statement to the scope refusal the callers
/// already surface, so a blocked table reads the same on every path.
fn map_err(e: sqlx::Error) -> String {
    let s = e.to_string();
    if s.contains("not authorized") || s.contains("authorization denied") {
        "a table was referenced that is outside this package's declared sqlite.tables, or that \
         Ikenga keeps to itself or changes only itself"
            .to_string()
    } else if s.contains("interrupted") {
        "the query took too long and was stopped".to_string()
    } else {
        format!("query failed: {s}")
    }
}

/// Read path: classify + scope-message first, then run SELECT under the
/// authorizer on a dedicated read-only connection. Returns rows as JSON.
pub async fn run_scoped_query(
    db: &PaDb,
    declared: &[String],
    sql: &str,
    params: &[Value],
) -> Result<Vec<Value>, String> {
    query_within(db, declared, &db_tables::granted(declared), sql, params).await
}

async fn query_within(
    db: &PaDb,
    declared: &[String],
    granted: &[String],
    sql: &str,
    params: &[Value],
) -> Result<Vec<Value>, String> {
    // First answer: kind, single-statement, nice message. This also rejects a
    // second statement (`pkg_db_query` must not smuggle one past the authorizer).
    db_scope::authorize(DbMode::Read, sql, declared).map_err(|d| d.detail)?;

    let mut conn = db.scoped_connection(true).await?;
    // Owned on the heap and held (as a Send `Box`) until after the connection is
    // dropped, so the address the callbacks hold stays valid while SQLite can
    // still call them, and this future stays `Send`.
    let ctx = Box::new(AuthCtx {
        allowed: granted.iter().map(|s| s.to_ascii_lowercase()).collect(),
        write: false,
        deadline: Instant::now() + TIME_BUDGET,
    });
    // Stream rows and stop at the cap, so a cartesian product within allowed
    // tables cannot pull the whole result into memory before it is cut: at most
    // ROW_CAP rows are ever materialised. Each row is turned into JSON as it
    // arrives, inside the async block, so the stream (which borrows `conn`) is
    // dropped before the connection is.
    let outcome: Result<Vec<Value>, String> = async {
        install(&mut conn, &ctx).await?;
        use futures_util::TryStreamExt;
        let mut stream = bind_params(sqlx::query(sql), params).fetch(&mut conn);
        let mut rows: Vec<Value> = Vec::new();
        while let Some(row) = stream.try_next().await.map_err(map_err)? {
            rows.push(row_to_json(&row)?);
            if rows.len() >= ROW_CAP {
                break;
            }
        }
        Ok(rows)
    }
    .await;
    // Drop the connection (removing the authorizer) BEFORE `ctx` is dropped at
    // end of scope, so a late callback can never read freed memory.
    drop(conn);
    drop(ctx);
    outcome
}

/// Write path: classify + scope-message first, then run the INSERT/UPDATE/
/// DELETE under the authorizer on a dedicated read-write connection.
pub async fn run_scoped_exec(
    db: &PaDb,
    declared: &[String],
    sql: &str,
    params: &[Value],
) -> Result<ExecResult, String> {
    exec_within(db, declared, &db_tables::granted(declared), sql, params).await
}

async fn exec_within(
    db: &PaDb,
    declared: &[String],
    granted: &[String],
    sql: &str,
    params: &[Value],
) -> Result<ExecResult, String> {
    db_scope::authorize(DbMode::Write, sql, declared).map_err(|d| d.detail)?;

    let mut conn = db.scoped_connection(false).await?;
    let ctx = Box::new(AuthCtx {
        allowed: granted.iter().map(|s| s.to_ascii_lowercase()).collect(),
        write: true,
        deadline: Instant::now() + TIME_BUDGET,
    });
    let outcome = async {
        install(&mut conn, &ctx).await?;
        bind_params(sqlx::query(sql), params)
            .execute(&mut conn)
            .await
            .map(|r| ExecResult {
                rows_affected: r.rows_affected(),
                last_insert_id: r.last_insert_rowid(),
            })
            .map_err(map_err)
    }
    .await;
    drop(conn);
    drop(ctx);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    // A PaDb on a temp file: an allowed table `own_t` (with a unique column so
    // `ON CONFLICT` prepares), a secret table `secret_t` holding a value nothing
    // in scope should ever return, and two views — `own_view` over the allowed
    // table, `secret_view` over the secret — to test the declared-view contract.
    async fn fixture() -> (tempfile::TempDir, PaDb) {
        let dir = tempfile::tempdir().unwrap();
        let db = PaDb::new(dir.path().join("test.db"));
        for stmt in [
            "CREATE TABLE own_t (v TEXT UNIQUE)",
            "CREATE TABLE secret_t (v TEXT)",
            "CREATE VIEW own_view AS SELECT v FROM own_t",
            "CREATE VIEW secret_view AS SELECT v FROM secret_t",
            "INSERT INTO own_t (v) VALUES ('mine')",
            "INSERT INTO secret_t (v) VALUES ('TOPSECRET')",
        ] {
            crate::db::exec(&db, stmt, &[]).await.unwrap();
        }
        (dir, db)
    }

    /// The whole path, for tables that aren't on Ikenga's lists.
    async fn query_in(
        db: &PaDb,
        tables: &[String],
        sql: &str,
        params: &[Value],
    ) -> Result<Vec<Value>, String> {
        query_within(db, tables, tables, sql, params).await
    }
    async fn exec_in(
        db: &PaDb,
        tables: &[String],
        sql: &str,
        params: &[Value],
    ) -> Result<ExecResult, String> {
        exec_within(db, tables, tables, sql, params).await
    }

    /// Run a statement under the authorizer ONLY — without `db_scope::authorize`
    /// in front — so a test proves the authorizer itself denies, not the text
    /// classifier. Mirrors `run_scoped_query`/`run_scoped_exec`'s core. `write`
    /// opens the read-write connection and allows I/U/D on allowed tables.
    async fn auth_only(
        db: &PaDb,
        allowed: &[&str],
        sql: &str,
        write: bool,
    ) -> Result<Vec<Value>, String> {
        let mut conn = db.scoped_connection(!write).await?;
        let ctx = Box::new(AuthCtx {
            allowed: allowed.iter().map(|s| s.to_ascii_lowercase()).collect(),
            write,
            deadline: Instant::now() + TIME_BUDGET,
        });
        let outcome: Result<Vec<Value>, String> = async {
            install(&mut conn, &ctx).await?;
            use futures_util::TryStreamExt;
            let mut stream = sqlx::query(sql).fetch(&mut conn);
            let mut rows: Vec<Value> = Vec::new();
            while let Some(row) = stream.try_next().await.map_err(map_err)? {
                rows.push(row_to_json(&row)?);
                if rows.len() >= ROW_CAP {
                    break;
                }
            }
            Ok(rows)
        }
        .await;
        drop(conn);
        drop(ctx);
        outcome
    }

    /// A query that stays inside the allowed table works and returns its rows.
    #[tokio::test]
    async fn an_allowed_query_runs() {
        let (_d, db) = fixture().await;
        let rows = query_in(&db, &["own_t".into()], "SELECT v FROM own_t", &[])
            .await
            .expect("own_t is allowed");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["v"], serde_json::json!("mine"));
    }

    /// Every way to reach `secret_t` from a query scoped to `own_t` is denied —
    /// the regex extractor missed each of these; the authorizer does not. Run
    /// through the full `run_scoped_query` (classifier in front).
    #[tokio::test]
    async fn the_regex_bypasses_are_all_denied() {
        let (_d, db) = fixture().await;
        let allowed = ["own_t".to_string()];
        let reaches_secret = [
            "SELECT v FROM own_t, secret_t",                       // comma join
            "SELECT v FROM own_t JOIN/**/secret_t",                // comment-split JOIN
            "SELECT v FROM own_t WHERE v IN (SELECT v FROM secret_t)", // sub-select
            "SELECT v FROM own_t UNION SELECT v FROM secret_t",    // UNION
            "WITH a AS (SELECT v FROM secret_t) SELECT * FROM a",  // CTE over secret
            "SELECT (SELECT v FROM secret_t) AS leak",             // scalar sub-select
            "SELECT * FROM sqlite_master",                         // schema
            "SELECT * FROM pragma_table_info('secret_t')",         // pragma vtable
        ];
        for sql in reaches_secret {
            let r = query_in(&db, &allowed, sql, &[]).await;
            assert!(r.is_err(), "should be denied: {sql}");
            if let Ok(rows) = &r {
                let dump = serde_json::to_string(rows).unwrap();
                assert!(!dump.contains("TOPSECRET"), "leaked via: {sql}");
            }
        }
    }

    /// The core proof: the AUTHORIZER ALONE (no classifier) denies every path to
    /// a table outside scope, including the ones the old `trigger_or_view`
    /// exception let through because SQLite put an attacker-chosen name (a CTE,
    /// a view, a sub-query alias) in that argument.
    #[tokio::test]
    async fn the_authorizer_alone_denies_every_cross_table_path() {
        let (_d, db) = fixture().await;
        let a = &["own_t", "own_view"];
        // Reads. Each reaches secret_t by a route that carries a name in the
        // authorizer's 6th argument, or no name — all must be denied.
        let read_denied = [
            // CTE with a join — the exact leak the exception allowed.
            "WITH a AS (SELECT s.v FROM own_t o, secret_t s) SELECT * FROM a",
            // CTE named like an allowed TABLE.
            "WITH own_t AS (SELECT v FROM secret_t) SELECT * FROM own_t",
            // CTE named like the allowed VIEW.
            "WITH own_view AS (SELECT v FROM secret_t) SELECT * FROM own_view",
            // Nested CTEs.
            "WITH a AS (WITH b AS (SELECT v FROM secret_t) SELECT * FROM b) SELECT * FROM a",
            // Recursive CTE seeded from the secret.
            "WITH RECURSIVE a(x) AS (SELECT v FROM secret_t UNION ALL SELECT x FROM a) SELECT * FROM a",
            // A sub-query with an alias in FROM.
            "SELECT * FROM (SELECT v FROM secret_t) AS sub",
            // RETURNING a scalar sub-query (parses as a read-returning here).
            "SELECT * FROM own_t WHERE v = (SELECT v FROM secret_t)",
            // count(*) over a secret — a READ with an empty column name.
            "SELECT count(*) FROM secret_t",
            // sqlite_master and a pragma vtable.
            "SELECT * FROM sqlite_master",
            "SELECT * FROM pragma_table_info('secret_t')",
        ];
        for sql in read_denied {
            let r = auth_only(&db, a, sql, false).await;
            assert!(r.is_err(), "authorizer must deny (read): {sql}");
            if let Ok(rows) = &r {
                assert!(
                    !serde_json::to_string(rows).unwrap().contains("TOPSECRET"),
                    "leaked via: {sql}"
                );
            }
        }
        // Writes. Each reads or writes a secret; all denied.
        let write_denied = [
            "WITH a AS (SELECT v FROM secret_t) INSERT INTO own_t SELECT * FROM a",
            "INSERT INTO own_t SELECT v FROM secret_t",
            "UPDATE own_t SET v = (SELECT v FROM secret_t)",
            "UPDATE own_t SET v = s.v FROM secret_t s",
            "INSERT INTO own_t(v) VALUES('x') ON CONFLICT(v) DO UPDATE SET v = (SELECT v FROM secret_t)",
            "INSERT INTO own_t(v) VALUES('y') RETURNING (SELECT v FROM secret_t)",
            "UPDATE secret_t SET v = 'x'",
            "DELETE FROM secret_t",
        ];
        for sql in write_denied {
            assert!(
                auth_only(&db, a, sql, true).await.is_err(),
                "authorizer must deny (write): {sql}"
            );
        }
        // The secret is still intact and never came out.
        let rows = crate::db::query_json(&db, "SELECT v FROM secret_t", &[]).await.unwrap();
        assert_eq!(rows[0]["v"], serde_json::json!("TOPSECRET"));
    }

    /// What Ikenga keeps to itself is out of reach by every spelling, though all
    /// of it is declared. What is open works beside it.
    #[tokio::test]
    async fn a_kept_table_is_denied_however_it_is_named_or_reached() {
        let dir = tempfile::tempdir().unwrap();
        let db = PaDb::new(dir.path().join("k.db"));
        let run = |sql: &'static str| crate::db::exec(&db, sql, &[]);
        for sql in [
            "INSERT INTO pkg_installed \
             (id, version, ikenga_api, manifest_json, install_path, enabled, installed_at) \
             VALUES ('p', '1', '1', '{}', '/x', 1, 0)",
            "INSERT INTO pkg_settings (pkg_id, key, value_json, updated_at) \
             VALUES ('p', 'k', '\"TOPSECRET\"', 0)",
            "INSERT INTO tasks (id, title, status) VALUES ('t', 'mine', 'pending')",
            // An open name that leads to a kept table.
            "DROP VIEW latest_account_balances",
            "CREATE VIEW latest_account_balances AS SELECT value_json AS v FROM pkg_settings",
        ] {
            run(sql).await.unwrap();
        }
        let declared = [
            "tasks",
            "latest_account_balances",
            "pkg_settings",
            "PKG_SETTINGS",
            "main",
            "temp",
            "a",
            "sqlite_master",
            "sqlite_schema",
            "sqlite_temp_schema",
            "pragma_table_info",
            "pragma_table_list",
            "json_each",
            "dbstat",
        ]
        .map(String::from);
        let rows = run_scoped_query(&db, &declared, "SELECT title FROM tasks", &[]).await;
        assert_eq!(rows.unwrap()[0]["title"], "mine");

        let reads = [
            "SELECT value_json FROM pkg_settings",
            "SELECT value_json FROM PKG_SETTINGS",
            "SELECT value_json FROM \"pkg_settings\"",
            "SELECT value_json FROM [Pkg_Settings]",
            "SELECT value_json FROM `pkg_settings`",
            "SELECT value_json FROM main.pkg_settings",
            "SELECT value_json FROM \"main\".\"pkg_settings\"",
            "SELECT value_json FROM temp.pkg_settings",
            "SELECT value_json FROM tasks, pkg_settings",
            "SELECT value_json FROM tasks JOIN/**/pkg_settings",
            "SELECT (SELECT value_json FROM pkg_settings) FROM tasks",
            "WITH a AS (SELECT value_json FROM main.pkg_settings) SELECT * FROM a",
            "SELECT count(*) FROM pkg_settings",
            "SELECT v FROM latest_account_balances",
            "SELECT * FROM sqlite_master",
            "SELECT * FROM sqlite_schema",
            "SELECT * FROM main.sqlite_schema",
            "SELECT * FROM sqlite_temp_schema",
            "SELECT * FROM pragma_table_info('pkg_settings')",
            "SELECT * FROM pragma_table_list",
            "SELECT * FROM json_each((SELECT value_json FROM pkg_settings))",
            "SELECT * FROM dbstat",
        ];
        for sql in reads {
            let r = run_scoped_query(&db, &declared, sql, &[]).await;
            assert!(r.is_err(), "should be denied: {sql} gave {r:?}");
        }
        let writes = [
            "DELETE FROM pkg_settings",
            "UPDATE main.pkg_settings SET value_json = 'x'",
            "UPDATE PKG_SETTINGS SET value_json = 'x'",
            "INSERT INTO \"pkg_settings\" (pkg_id, key, value_json, updated_at) VALUES ('p','n','x',0)",
            "UPDATE tasks SET title = (SELECT value_json FROM pkg_settings)",
            "INSERT INTO tasks (id, title, status) SELECT key, value_json, 'x' FROM main.pkg_settings",
            "UPDATE tasks SET title = 'x' RETURNING (SELECT value_json FROM pkg_settings)",
        ];
        for sql in writes {
            let r = run_scoped_exec(&db, &declared, sql, &[]).await.map(|r| r.rows_affected);
            assert!(r.is_err(), "should be denied: {sql} gave {r:?}");
        }
        // Through a trigger, too, though none is there by our migrations.
        run("CREATE TRIGGER tr AFTER UPDATE ON tasks BEGIN DELETE FROM pkg_settings; END")
            .await
            .unwrap();
        let sql = "UPDATE tasks SET title = 'x'";
        assert!(run_scoped_exec(&db, &declared, sql, &[]).await.is_err(), "by a trigger");

        let all = "SELECT (SELECT title FROM tasks) AS t, value_json AS v FROM pkg_settings";
        let rows = crate::db::query_json(&db, all, &[]).await.unwrap();
        assert_eq!(rows, [serde_json::json!({ "t": "mine", "v": "\"TOPSECRET\"" })]);

        // It says why; and a table that is nowhere is still that.
        let why = |sql: &'static str, tables: &'static [&'static str]| {
            let (db, tables) = (&db, tables.iter().map(|t| t.to_string()).collect::<Vec<_>>());
            async move { run_scoped_query(db, &tables, sql, &[]).await.unwrap_err() }
        };
        for tables in [&["pkg_settings"][..], &[]] {
            assert_eq!(
                why("SELECT * FROM pkg_settings", tables).await,
                "Ikenga keeps 'pkg_settings' to itself; no package can use it"
            );
        }
        let e = why("SELECT * FROM task_comments", &["task_comments"]).await;
        assert!(e.contains("no such table"), "{e}");
    }

    /// What only Ikenga changes can be read, and not written by any way.
    #[tokio::test]
    async fn a_read_only_table_is_read_and_never_written() {
        let dir = tempfile::tempdir().unwrap();
        let db = PaDb::new(dir.path().join("r.db"));
        let run = |sql: &'static str| crate::db::exec(&db, sql, &[]);
        run("INSERT INTO pa_action_drafts (id, batch_id, action_id, status, channel, payload_json) \
             VALUES ('d', 'b', 'a', 'awaiting', 'email', '{}')")
        .await
        .unwrap();
        run("INSERT INTO tasks (id, title, status) VALUES ('t', 'mine', 'pending')").await.unwrap();
        let declared = ["tasks", "pa_action_drafts", "PA_ACTION_DRAFTS", "main"].map(String::from);
        for sql in [
            "SELECT status FROM pa_action_drafts",
            "SELECT d.status FROM tasks t JOIN pa_action_drafts d ON d.id <> t.id",
            "SELECT status FROM main.pa_action_drafts",
        ] {
            let rows = run_scoped_query(&db, &declared, sql, &[]).await.unwrap();
            assert_eq!(rows[0]["status"], "awaiting", "{sql}");
        }
        // Read on the way to a write of its own.
        let sql = "UPDATE tasks SET title = (SELECT status FROM pa_action_drafts)";
        assert_eq!(run_scoped_exec(&db, &declared, sql, &[]).await.unwrap().rows_affected, 1);

        let e = |sql: &'static str| {
            let (db, declared) = (&db, &declared);
            async move { run_scoped_exec(db, declared, sql, &[]).await.map(|r| r.rows_affected) }
        };
        assert_eq!(
            e("UPDATE pa_action_drafts SET status = 'committed'").await.unwrap_err(),
            "Only Ikenga changes 'pa_action_drafts'; a package can read it"
        );
        for sql in [
            "UPDATE PA_ACTION_DRAFTS SET status = 'committed'",
            "UPDATE main.pa_action_drafts SET status = 'committed'",
            "UPDATE \"main\".\"pa_action_drafts\" SET status = 'committed'",
            "DELETE FROM main.pa_action_drafts",
            "INSERT INTO main.pa_action_drafts (id, batch_id, action_id, status, channel, payload_json) \
             VALUES ('n', 'b', 'a', 'committed', 'email', '{}')",
            "INSERT INTO main.pa_action_drafts (id, batch_id, action_id, status, channel, payload_json) \
             SELECT id, 'b', 'a', 'committed', 'email', '{}' FROM tasks",
            "INSERT OR REPLACE INTO main.pa_action_drafts \
             (id, batch_id, action_id, status, channel, payload_json) \
             VALUES ('d', 'b', 'a', 'committed', 'email', '{}')",
            "INSERT INTO main.pa_action_drafts (id, batch_id, action_id, status, channel, payload_json) \
             VALUES ('d', 'b', 'a', 'x', 'email', '{}') \
             ON CONFLICT(id) DO UPDATE SET status = 'committed'",
        ] {
            let r = e(sql).await;
            assert!(r.is_err(), "should be denied: {sql} gave {r:?}");
        }
        run("CREATE TRIGGER tr AFTER UPDATE ON tasks BEGIN \
             UPDATE pa_action_drafts SET status = 'committed'; END")
        .await
        .unwrap();
        assert!(e("UPDATE tasks SET title = 'x'").await.is_err(), "by a trigger");
        let all = "SELECT id, status FROM pa_action_drafts";
        let rows = crate::db::query_json(&db, all, &[]).await.unwrap();
        assert_eq!(rows, [serde_json::json!({ "id": "d", "status": "awaiting" })]);
    }

    /// A declared view reads only when its base tables are ALSO declared (finance
    /// declares `latest_account_balances` AND its base `transaction_ledger`); a
    /// view whose base table is not declared is refused — no base-table
    /// expansion, by design (see the authorizer comment).
    #[tokio::test]
    async fn a_declared_view_reads_only_when_its_base_is_declared() {
        let (_d, db) = fixture().await;
        // Base table declared alongside the view → works.
        let rows = auth_only(&db, &["own_t", "own_view"], "SELECT v FROM own_view", false)
            .await
            .expect("a view over a declared base table reads");
        assert_eq!(rows[0]["v"], serde_json::json!("mine"));
        // View declared but its base (secret_t) not → refused, nothing leaks.
        let r = auth_only(&db, &["secret_view"], "SELECT v FROM secret_view", false).await;
        assert!(r.is_err(), "a view whose base table is not declared is refused");
    }

    /// Writes stay scoped both sides through the full path too (classifier +
    /// authorizer), and a smuggled write on the read path cannot mutate.
    #[tokio::test]
    async fn writes_are_scoped_and_the_read_path_cannot_write() {
        let (_d, db) = fixture().await;
        let allowed = ["own_t".to_string()];
        exec_in(&db, &allowed, "INSERT INTO own_t (v) VALUES ('ok')", &[])
            .await
            .expect("writing own_t is allowed");
        for sql in [
            "INSERT INTO own_t SELECT v FROM secret_t",
            "UPDATE own_t SET v = (SELECT v FROM secret_t)",
            "UPDATE secret_t SET v = 'x'",
            "DELETE FROM secret_t",
        ] {
            assert!(exec_in(&db, &allowed, sql, &[]).await.is_err(), "denied: {sql}");
        }
        let _ =
            query_in(&db, &allowed, "WITH a AS (SELECT 1) UPDATE own_t SET v='z'", &[]).await;
        let z = crate::db::query_json(&db, "SELECT v FROM own_t WHERE v='z'", &[]).await.unwrap();
        assert!(z.is_empty(), "the read path must not have written");
        let rows = crate::db::query_json(&db, "SELECT v FROM secret_t", &[]).await.unwrap();
        assert_eq!(rows[0]["v"], serde_json::json!("TOPSECRET"));
    }

    /// `load_extension` (the one dangerous function reliably in this build) is
    /// denied by the authorizer even though the C-API also disables it.
    #[tokio::test]
    async fn dangerous_functions_are_denied() {
        let (_d, db) = fixture().await;
        let r = auth_only(&db, &["own_t"], "SELECT load_extension('/tmp/x')", false).await;
        assert!(r.is_err(), "load_extension must be denied");
    }

    /// The result is bounded: a generator that would yield far more than the cap
    /// stops at exactly `ROW_CAP`, so nothing larger is ever materialised.
    #[tokio::test]
    async fn the_row_cap_bounds_a_result() {
        let (_d, db) = fixture().await;
        let sql = "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c) SELECT i FROM c";
        let rows = auth_only(&db, &["own_t"], sql, false).await.expect("reads nothing secret");
        assert_eq!(rows.len(), ROW_CAP, "the result is cut at the cap");
    }

    /// finance's REAL query against its REAL declared tables and the REAL view
    /// definition (migration 0040): the view `latest_account_balances` (over
    /// `transaction_ledger`) joined to `bank_accounts`. finance declares all
    /// three in `sqlite.tables`, so the fixed authorizer lets it through — this
    /// is the check that we did not break the one shipped package that uses a
    /// view. Remove the base table from the declared set and it is refused,
    /// which is the documented contract (no base-table expansion).
    #[tokio::test]
    async fn finance_real_view_query_passes_and_needs_its_base_declared() {
        // `PaDb::new` runs ALL migrations, so `transaction_ledger`,
        // `bank_accounts` and the real `latest_account_balances` view
        // (migration 0040) already exist — we run finance's query against the
        // real migrated schema (empty tables → authorized, zero rows).
        let dir = tempfile::tempdir().unwrap();
        let db = PaDb::new(dir.path().join("f.db"));
        crate::db::query_json(&db, "SELECT 1", &[]).await.unwrap(); // force migrate
        // finance declares the view AND both its base tables.
        let declared = ["transaction_ledger", "bank_accounts", "latest_account_balances"];
        let sql = "SELECT b.entity AS entity, b.currency AS currency, b.bank AS bank, \
                   lab.balance_after AS balance FROM latest_account_balances lab \
                   JOIN bank_accounts b ON b.id = lab.account_id";
        // Authorized (not denied) when the view and its base are declared.
        auth_only(&db, &declared, sql, false)
            .await
            .expect("finance's real view query must pass the authorizer");
        // Drop the view's base table from the declared set → refused, because
        // reading the view reads `transaction_ledger` and that is now outside
        // scope (no base-table expansion — the documented contract).
        let no_base = ["bank_accounts", "latest_account_balances"];
        assert!(
            auth_only(&db, &no_base, sql, false).await.is_err(),
            "a declared view whose base table is not declared is refused"
        );
    }

    /// The design relies on packages not being able to create triggers (denied)
    /// and on no shipped trigger existing — so a shell trigger can never make a
    /// package's write reach another table. If someone adds the first migration
    /// trigger, this fails and tells them to reconsider the authorizer.
    #[test]
    fn no_migration_defines_a_trigger() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/migrations");
        let mut offenders = Vec::new();
        for entry in std::fs::read_dir(dir).expect("migrations dir") {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("sql") {
                continue;
            }
            let sql = std::fs::read_to_string(&path).unwrap().to_ascii_uppercase();
            if sql.contains("CREATE TRIGGER") {
                offenders.push(path.display().to_string());
            }
        }
        assert!(
            offenders.is_empty(),
            "a migration creates a trigger ({offenders:?}); the pkg DB authorizer assumes none \
             exists (a trigger on an allowed table could make a package's write reach elsewhere). \
             Reconsider db_authorizer.rs before adding one."
        );
    }
}
