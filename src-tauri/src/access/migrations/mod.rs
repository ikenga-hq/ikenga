//! The `access` migration set (G-ACCESS §8.1).
//!
//! **Not** `src-tauri/migrations/` (that is `ikenga.db`'s set). It runs on
//! `<data-dir>/access.db` under T0 and on `operator/accounts.db` under T1,
//! where it shares WP-20's `_operator_migrations` bookkeeping table (R-1:
//! `(set, version)`; WP-20's rows are `set = 'accounts'`, these are
//! `set = 'access'`). Under T1 only the broker migrates; the root CLI
//! refuses a version it doesn't know.
//!
//! The whole pending batch runs in **one `BEGIN IMMEDIATE`** (G-PRINCIPAL
//! P-6), including the Rust post-step after `0001_core`: `store_meta`
//! (`store_id`, `tier`, `created_at`, and on T0 `owner_principal_id`), the T0
//! `host` device, and the genesis `store.created` audit row (§8.1).
//!
//! The runner is platform-neutral on purpose: `server::operator` (and its
//! runner) is Linux-only, while the T0 store exists on every OS. The
//! bookkeeping DDL is byte-identical to `operator::migrations`'s.

use std::time::{SystemTime, UNIX_EPOCH};

use sqlx::{Connection, Row, SqliteConnection};

use super::audit::{chain, AuditVia, Event};
use super::store::StoreTier;
use crate::executor::PrincipalId;

/// This set's name in `_operator_migrations`.
pub const SET: &str = "access";

#[path = "0002_absorb_auth_events.rs"]
mod absorb_auth_events;

/// What a step runs.
#[derive(Debug, Clone, Copy)]
pub enum Body {
    Sql(&'static str),
    /// `0002_absorb_auth_events` (WP-77): needs the chain's hash and the
    /// tier, so it is Rust (§8.1, §8.3).
    AbsorbAuthEvents,
}

/// One step: SQL, or a Rust step.
#[derive(Debug, Clone, Copy)]
pub struct Step {
    pub version: i64,
    pub name: &'static str,
    pub body: Body,
}

/// §8.1's table.
pub const STEPS: &[Step] = &[
    Step {
        version: 1,
        name: "0001_core",
        body: Body::Sql(include_str!("0001_core.sql")),
    },
    Step {
        version: 2,
        name: "0002_absorb_auth_events",
        body: Body::AbsorbAuthEvents,
    },
    // plans/pwa S2: Web Push subscriptions (`server::push`).
    Step {
        version: 3,
        name: "0003_push",
        body: Body::Sql(include_str!("0003_push.sql")),
    },
    // box-files WP-15 (06-file-links-security §3): outside file links.
    Step {
        version: 4,
        name: "0004_file_links",
        body: Body::Sql(include_str!("0004_file_links.sql")),
    },
    // Spending: costs, limits and requests to go past one.
    Step {
        version: 5,
        name: "0005_spending",
        body: Body::Sql(include_str!("0005_spending.sql")),
    },
    // People whose access the owner ended (`access::people`).
    Step {
        version: 6,
        name: "0006_ended_access",
        body: Body::Sql(include_str!("0006_ended_access.sql")),
    },
    // One Claude key for everyone.
    Step {
        version: 7,
        name: "0007_shared_ai_key",
        body: Body::Sql(include_str!("0007_shared_ai_key.sql")),
    },
    // The Access page on a server: agents and names of keys, as last seen.
    Step {
        version: 8,
        name: "0008_agent_lists",
        body: Body::Sql(include_str!("0008_agent_lists.sql")),
    },
    // What is left to do once somebody's access has ended (`access::leaving`).
    Step {
        version: 9,
        name: "0009_leaving",
        body: Body::Sql(include_str!("0009_leaving.sql")),
    },
    // Their projects, and who has them now (`access::handover`).
    Step {
        version: 10,
        name: "0010_handovers",
        body: Body::Sql(include_str!("0010_handovers.sql")),
    },
    // GitHub's key, who may use it and what waits (`access::services`).
    Step {
        version: 11,
        name: "0011_services",
        body: Body::Sql(include_str!("0011_services.sql")),
    },
    // One key for each AI service, where there was one for Claude.
    Step {
        version: 12,
        name: "0012_more_shared_keys",
        body: Body::Sql(include_str!("0012_more_shared_keys.sql")),
    },
    // Agents whose access was stopped (`access::agents`).
    Step {
        version: 13,
        name: "0013_stopped_agents",
        body: Body::Sql(include_str!("0013_stopped_agents.sql")),
    },
    // The files of somebody whose access ended (`access::kept_files`).
    Step {
        version: 14,
        name: "0014_kept_files",
        body: Body::Sql(include_str!("0014_kept_files.sql")),
    },
];

/// Every store has these in order. The ones after may arrive in any order:
/// they were made side by side, and each stands on its own, but for 12, which
/// changes what 7 made.
const IN_ORDER: i64 = 5;

pub fn latest() -> i64 {
    STEPS.last().map(|s| s.version).unwrap_or(0)
}

/// Same DDL as `server::operator::migrations::CREATE_BOOKKEEPING` (R-1).
pub const CREATE_BOOKKEEPING: &str = "CREATE TABLE IF NOT EXISTS _operator_migrations (
  \"set\"     TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  name        TEXT    NOT NULL,
  applied_at  INTEGER NOT NULL,
  PRIMARY KEY (\"set\", version)
)";

/// Where a store stands for the access set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetState {
    Fresh,
    Current,
    /// Everything up to this one is there, and at least one step isn't.
    Behind(i64),
    /// A newer binary migrated it: nothing here may write it.
    Ahead(i64),
    Inconsistent(String),
}

/// What the post-step needs to seed a new T0 store.
#[derive(Debug, Clone)]
pub struct Seed {
    pub tier: StoreTier,
    /// T0 only: the host device's display name (§2.1).
    pub host_device_name: Option<String>,
    pub host_platform: Option<String>,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Read the access set's state. Read-only.
pub async fn state(conn: &mut SqliteConnection) -> Result<SetState, sqlx::Error> {
    let has_table: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_operator_migrations'",
    )
    .fetch_one(&mut *conn)
    .await?;
    if has_table == 0 {
        return Ok(SetState::Fresh);
    }
    let rows = sqlx::query(
        "SELECT version, name FROM _operator_migrations WHERE \"set\" = ? ORDER BY version",
    )
    .bind(SET)
    .fetch_all(&mut *conn)
    .await?;
    if rows.is_empty() {
        return Ok(SetState::Fresh);
    }
    let rows: Vec<(i64, String)> = rows.iter().map(|r| (r.get(0), r.get(1))).collect();
    Ok(compare(STEPS, &rows))
}

/// `rows`: what a store has, by rising version.
fn compare(steps: &[Step], rows: &[(i64, String)]) -> SetState {
    let mut there = Vec::with_capacity(rows.len());
    for (i, (version, name)) in rows.iter().enumerate() {
        let version = *version;
        let next = i as i64 + 1;
        if next <= IN_ORDER && version != next {
            return SetState::Inconsistent(format!(
                "expected version {next} at position {i}, found {version}"
            ));
        }
        match steps.iter().find(|s| s.version == version) {
            Some(step) if step.name != name.as_str() => {
                return SetState::Inconsistent(format!(
                    "version {version} is recorded as `{name}`, this binary calls it `{}`",
                    step.name
                ));
            }
            Some(_) => there.push(version),
            None => return SetState::Ahead(version),
        }
    }
    match steps.iter().position(|s| !there.contains(&s.version)) {
        None => SetState::Current,
        Some(0) => SetState::Fresh,
        Some(i) => SetState::Behind(steps[i - 1].version),
    }
}

async fn applied_versions(conn: &mut SqliteConnection) -> Result<Vec<i64>, sqlx::Error> {
    sqlx::query_scalar("SELECT version FROM _operator_migrations WHERE \"set\" = ?")
        .bind(SET)
        .fetch_all(conn)
        .await
}

/// Bring the access set to current, in one `BEGIN IMMEDIATE`, seeding a
/// fresh store. Returns the number of steps applied. `Ahead` and
/// `Inconsistent` are refused with nothing written.
pub async fn migrate(conn: &mut SqliteConnection, seed: &Seed) -> anyhow::Result<usize> {
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    match state(&mut tx).await? {
        SetState::Current => return Ok(0),
        SetState::Fresh | SetState::Behind(_) => {}
        SetState::Ahead(n) => anyhow::bail!(
            "access store migration set is at version {n}, newer than this binary's {}; \
             refusing to touch it (run the matching ikenga-server)",
            latest()
        ),
        SetState::Inconsistent(why) => {
            anyhow::bail!("access store migration set is inconsistent: {why}")
        }
    }
    sqlx::query(CREATE_BOOKKEEPING).execute(&mut *tx).await?;
    let there = applied_versions(&mut tx).await?;
    let mut applied = 0;
    for step in STEPS.iter().filter(|s| !there.contains(&s.version)) {
        match step.body {
            Body::Sql(sql) => {
                sqlx::raw_sql(sql).execute(&mut *tx).await?;
            }
            Body::AbsorbAuthEvents => absorb_auth_events::run(&mut tx, seed.tier).await?,
        }
        if step.version == 1 {
            post_core(&mut tx, seed).await?;
        }
        sqlx::query(
            "INSERT INTO _operator_migrations (\"set\", version, name, applied_at) VALUES (?, ?, ?, ?)",
        )
        .bind(SET)
        .bind(step.version)
        .bind(step.name)
        .bind(now_secs())
        .execute(&mut *tx)
        .await?;
        applied += 1;
    }
    tx.commit().await?;
    Ok(applied)
}

/// §8.1's Rust post-step after `0001_core`, inside the migration's
/// transaction: `store_meta`, the T0 host device, and the genesis row.
async fn post_core(conn: &mut SqliteConnection, seed: &Seed) -> anyhow::Result<()> {
    let store_id = PrincipalId::new_v7().to_string();
    let created = now_ms();
    let mut meta = vec![
        ("store_id", store_id.clone()),
        ("tier", seed.tier.as_str().to_string()),
        ("created_at", created.to_string()),
    ];
    let mut host_device: Option<String> = None;
    let mut owner: Option<String> = None;
    if seed.tier == StoreTier::T0 {
        // Minted once, never re-minted for the life of this data dir (§2.1).
        let owner_id = PrincipalId::new_v7().to_string();
        meta.push(("owner_principal_id", owner_id.clone()));
        let device_id = PrincipalId::new_v7().to_string();
        sqlx::query(
            "INSERT INTO devices (device_id, principal_id, kind, name, platform, tier, paired_at) \
             VALUES (?, ?, 'host', ?, ?, 'full', ?)",
        )
        .bind(&device_id)
        .bind(&owner_id)
        .bind(
            seed.host_device_name
                .clone()
                .unwrap_or_else(|| "this computer".into()),
        )
        .bind(&seed.host_platform)
        .bind(created)
        .execute(&mut *conn)
        .await?;
        host_device = Some(device_id);
        owner = Some(owner_id);
    }
    for (k, v) in meta {
        sqlx::query("INSERT INTO store_meta (k, v) VALUES (?, ?)")
            .bind(k)
            .bind(v)
            .execute(&mut *conn)
            .await?;
    }
    let mut ev = Event::new("store.created", AuditVia::System).detail(serde_json::json!({
        "tier": seed.tier.as_str(),
        "schema": super::caps::ACCESS_SCHEMA_VERSION,
    }));
    ev.subject_principal_id = owner;
    ev.subject_device_id = host_device;
    chain::insert_row(conn, &store_id, None, &ev).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn mem() -> SqliteConnection {
        SqliteConnection::connect("sqlite::memory:").await.unwrap()
    }

    fn t0() -> Seed {
        Seed {
            tier: StoreTier::T0,
            host_device_name: Some("ned-desktop".into()),
            host_platform: Some("linux".into()),
        }
    }

    #[test]
    fn steps_are_gap_free_from_one() {
        let versions: Vec<i64> = STEPS.iter().map(|s| s.version).collect();
        let all: Vec<i64> = (1..=latest()).collect();
        assert_eq!(versions, all);
        for s in STEPS {
            assert!(s.name.starts_with(&format!("{:04}_", s.version)));
        }
    }

    #[tokio::test]
    async fn t0_migrates_once_and_seeds_owner_host_and_genesis() {
        let mut conn = mem().await;
        assert_eq!(migrate(&mut conn, &t0()).await.unwrap(), STEPS.len());
        assert_eq!(migrate(&mut conn, &t0()).await.unwrap(), 0);
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Current);
        let tier: String = sqlx::query_scalar("SELECT v FROM store_meta WHERE k = 'tier'")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        assert_eq!(tier, "t0");
        let owner: String =
            sqlx::query_scalar("SELECT v FROM store_meta WHERE k = 'owner_principal_id'")
                .fetch_one(&mut conn)
                .await
                .unwrap();
        assert!(owner.parse::<PrincipalId>().is_ok());
        let hosts: Vec<(String, String, String)> =
            sqlx::query_as("SELECT principal_id, tier, name FROM devices WHERE kind = 'host'")
                .fetch_all(&mut conn)
                .await
                .unwrap();
        assert_eq!(hosts, vec![(owner, "full".into(), "ned-desktop".into())]);
        let store_id: String = sqlx::query_scalar("SELECT v FROM store_meta WHERE k = 'store_id'")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        let r = chain::verify_all(&mut conn, &store_id).await.unwrap();
        assert!(r.ok());
        assert_eq!(r.rows, 1);
        // A-28: no accounts table on T0, ever.
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='accounts'",
        )
        .fetch_one(&mut conn)
        .await
        .unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn t1_has_no_owner_and_no_host_device() {
        let mut conn = mem().await;
        migrate(
            &mut conn,
            &Seed {
                tier: StoreTier::T1,
                host_device_name: None,
                host_platform: None,
            },
        )
        .await
        .unwrap();
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM devices")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        assert_eq!(n, 0);
        let owner: Option<String> =
            sqlx::query_scalar("SELECT v FROM store_meta WHERE k = 'owner_principal_id'")
                .fetch_optional(&mut conn)
                .await
                .unwrap();
        assert!(owner.is_none());
    }

    #[tokio::test]
    async fn a_newer_set_is_refused_untouched() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        sqlx::query("INSERT INTO _operator_migrations VALUES ('access', 99, '0099_future', 0)")
            .execute(&mut conn)
            .await
            .unwrap();
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Ahead(99));
        assert!(migrate(&mut conn, &t0()).await.is_err());
    }

    /// Two changes made side by side: a store that has the later number and
    /// not the earlier gets the earlier when it comes.
    #[test]
    fn a_step_that_comes_late_is_still_wanted() {
        let step = |version, name| Step {
            version,
            name,
            body: Body::Sql(""),
        };
        let mut steps: Vec<Step> = STEPS.iter().filter(|s| s.version <= 5).copied().collect();
        steps.extend([step(6, "0006_a"), step(7, "0007_b")]);
        let has = |versions: &[i64]| -> Vec<(i64, String)> {
            let name = |v: i64| steps.iter().find(|s| s.version == v).unwrap().name;
            versions.iter().map(|v| (*v, name(*v).into())).collect()
        };
        let all = [1, 2, 3, 4, 5, 6, 7];
        assert_eq!(compare(&steps, &has(&all)), SetState::Current);
        let late = has(&[1, 2, 3, 4, 5, 7]);
        assert_eq!(compare(&steps, &late), SetState::Behind(5));
        // Without the step, this binary knows nothing of a gap.
        steps.remove(5);
        assert_eq!(compare(&steps, &late), SetState::Current);
        // One that it has never heard of is a newer binary's.
        let newer = [late.as_slice(), &[(8, "0008_c".to_string())]].concat();
        assert_eq!(compare(&steps, &newer), SetState::Ahead(8));
        // A gap in what every store has is damage.
        let broken: Vec<_> = late.iter().filter(|(v, _)| *v != 3).cloned().collect();
        assert!(matches!(
            compare(&steps, &broken),
            SetState::Inconsistent(_)
        ));
    }

    /// §8.2 CHECKs the code relies on.
    #[tokio::test]
    async fn ddl_checks_hold() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        let owner: String =
            sqlx::query_scalar("SELECT v FROM store_meta WHERE k = 'owner_principal_id'")
                .fetch_one(&mut conn)
                .await
                .unwrap();
        // A second host row.
        let second_host = sqlx::query(
            "INSERT INTO devices (device_id, principal_id, kind, name, tier, paired_at) \
             VALUES (?, ?, 'host', 'x', 'full', 0)",
        )
        .bind(PrincipalId::new_v7().to_string())
        .bind(&owner)
        .execute(&mut conn)
        .await;
        assert!(second_host.is_err(), "devices_one_host");
        // secrets is never an override cap (A-4's SQL half).
        let secrets = sqlx::query(
            "INSERT INTO project_role_caps VALUES ('o/p', 'operator', 'secrets', 1, 0, 'x')",
        )
        .execute(&mut conn)
        .await;
        assert!(secrets.is_err());
        // A revoked row can't keep a secret.
        let revoked_with_secret = sqlx::query(
            "INSERT INTO devices (device_id, principal_id, kind, name, tier, paired_at, \
             secret_sha256, revoked_at) VALUES (?, ?, 'paired', 'p', 'view', 0, zeroblob(32), 1)",
        )
        .bind(PrincipalId::new_v7().to_string())
        .bind(&owner)
        .execute(&mut conn)
        .await;
        assert!(revoked_with_secret.is_err());
    }

    /// `0008_agent_lists` and what came after it, as a store from before them.
    const UNDO_LISTS: &str = "DROP TABLE agent_lists; DROP TABLE key_lists; \
         DROP TABLE leaving_items; DROP TABLE leaving; DROP TABLE leaving_places; \
         DROP TABLE handovers; DROP TABLE service_asks; DROP TABLE service_always; \
         DROP TABLE service_grant_repos; DROP TABLE service_grants; DROP TABLE service_days; \
         DROP TABLE services; \
         DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version IN (8, 9, 10, 11)";

    /// `0006_ended_access`, as a store from before it was.
    const UNDO_ENDED: &str = "DROP TABLE ended_access; \
         ALTER TABLE file_links DROP COLUMN paused_at; \
         DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version = 6";

    /// It was made beside `0008_agent_lists`, so a store can have that one first.
    #[tokio::test]
    async fn a_store_without_ended_access_gets_it() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        sqlx::raw_sql(UNDO_ENDED).execute(&mut conn).await.unwrap();
        assert_eq!(migrate(&mut conn, &t0()).await.unwrap(), 1);
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Current);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ended_access")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        assert_eq!(n, 0);
        sqlx::raw_sql("SELECT paused_at FROM file_links")
            .execute(&mut conn)
            .await
            .unwrap();
    }

    /// `0007_shared_ai_key`, as a store from before it was.
    const UNDO_SHARED_KEY: &str = "DROP TABLE ai_key; DROP TABLE ai_key_users; \
         DROP TABLE ai_account_defaults; DROP TABLE ai_key_open; \
         DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version IN (7, 12)";

    const UNDO_STOPPED: &str = "DROP TABLE stopped_agents; DROP TABLE kept_files; \
         DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version IN (13, 14)";

    /// Everything `0005_spending` creates, as a store from before it was.
    const UNDO_SPENDING: &str = "DROP TABLE spending_runs; DROP TABLE spending_meters; \
         DROP TABLE spending_limits; DROP TABLE spending_months; \
         DROP TABLE spending_requests; DROP TABLE spending_notices; \
         DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version = 5";

    #[tokio::test]
    async fn a_v4_store_reaches_the_latest_with_spending() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        sqlx::raw_sql(UNDO_STOPPED)
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::raw_sql(UNDO_LISTS).execute(&mut conn).await.unwrap();
        sqlx::raw_sql(UNDO_ENDED).execute(&mut conn).await.unwrap();
        sqlx::raw_sql(UNDO_SHARED_KEY)
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::raw_sql(UNDO_SPENDING)
            .execute(&mut conn)
            .await
            .unwrap();
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Behind(4));
        assert_eq!(
            migrate(&mut conn, &t0()).await.unwrap(),
            STEPS.iter().filter(|s| s.version > 4).count()
        );
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Current);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM spending_runs")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        assert_eq!(n, 0);
    }

    /// box-files WP-15: a v3 store (before `0004_file_links`) gets the table,
    /// and everything after it; a fresh one is born with it.
    #[tokio::test]
    async fn a_v3_store_reaches_the_latest_with_file_links() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        // Roll the store back to how a v3 binary left it.
        sqlx::raw_sql(UNDO_STOPPED)
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::raw_sql(UNDO_LISTS).execute(&mut conn).await.unwrap();
        sqlx::raw_sql(UNDO_ENDED).execute(&mut conn).await.unwrap();
        sqlx::raw_sql(UNDO_SHARED_KEY)
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::raw_sql(UNDO_SPENDING)
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::raw_sql(
            "DROP TABLE file_links; \
             DELETE FROM _operator_migrations WHERE \"set\" = 'access' AND version = 4",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Behind(3));
        assert_eq!(
            migrate(&mut conn, &t0()).await.unwrap(),
            STEPS.iter().filter(|s| s.version > 3).count()
        );
        assert_eq!(state(&mut conn).await.unwrap(), SetState::Current);
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'file_links'",
        )
        .fetch_one(&mut conn)
        .await
        .unwrap();
        assert_eq!(n, 1);
    }

    /// 06-file-links-security §3: the CHECKs refuse `text/html`, a relative
    /// path, and a revoked row without a reason; a well-formed row inserts.
    #[tokio::test]
    async fn file_links_checks_hold() {
        let mut conn = mem().await;
        migrate(&mut conn, &t0()).await.unwrap();
        async fn insert(
            conn: &mut SqliteConnection,
            path: &str,
            mime: &str,
            revoked_at: Option<i64>,
            revoked_reason: Option<&str>,
        ) -> Result<sqlx::sqlite::SqliteQueryResult, sqlx::Error> {
            let mut hash = [0u8; 32];
            rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut hash);
            sqlx::query(
                "INSERT INTO file_links (link_id, token_sha256, owner_principal_id, path, name, \
                   preview_kind, mime, size_at_create, created_at, created_via, expires_at, \
                   revoked_at, revoked_reason) \
                 VALUES (?, ?, ?, ?, 'r.pdf', 'pdf', ?, 1, 10, 'session', 20, ?, ?)",
            )
            .bind(PrincipalId::new_v7().to_string())
            .bind(hash.as_slice())
            .bind(PrincipalId::new_v7().to_string())
            .bind(path)
            .bind(mime)
            .bind(revoked_at)
            .bind(revoked_reason)
            .execute(&mut *conn)
            .await
        }
        insert(&mut conn, "/home/a/r.pdf", "application/pdf", None, None)
            .await
            .expect("a well-formed row");
        assert!(
            insert(&mut conn, "/home/a/x.html", "text/html", None, None)
                .await
                .is_err(),
            "mime text/html"
        );
        assert!(
            insert(&mut conn, "/home/a/x.svg", "image/svg+xml", None, None)
                .await
                .is_err(),
            "mime image/svg+xml"
        );
        assert!(
            insert(&mut conn, "home/a/r.pdf", "application/pdf", None, None)
                .await
                .is_err(),
            "a relative path"
        );
        assert!(
            insert(
                &mut conn,
                "/home/a/r.pdf",
                "application/pdf",
                Some(15),
                None
            )
            .await
            .is_err(),
            "revoked without a reason"
        );
        assert!(
            insert(
                &mut conn,
                "/home/a/r.pdf",
                "application/pdf",
                None,
                Some("owner")
            )
            .await
            .is_err(),
            "a reason without revoked_at"
        );
        insert(
            &mut conn,
            "/home/a/r.pdf",
            "application/pdf",
            Some(15),
            Some("admin"),
        )
        .await
        .expect("revoked with a reason");
    }
}
