//! What a Claude session in a terminal has cost. Its statusline says so while it runs, and the
//! last figure is kept here for Replay: newer versions of Claude Code write it into the record as
//! well, but only now and then, and not for one that was ended from outside.
//!
//! Claude counts per session and goes on counting when it is resumed; `/clear` begins another
//! session. So the highest figure is all of it.

use sqlx::SqlitePool;

use super::claude_sessions::check_session_id;

/// As long as Claude keeps a session's record.
const KEEP_MS: i64 = 30 * 24 * 60 * 60 * 1000;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A statusline came. It comes several times a second, and mostly with nothing new. What isn't
/// kept is only not known later, so this never fails for anybody.
pub async fn hear(db: &crate::db::PaDb, session: Option<&str>, usd: Option<f64>) {
    let (Some(session), Some(usd)) = (session, usd) else {
        return;
    };
    if !(usd.is_finite() && usd > 0.0) || check_session_id(session).is_err() {
        return;
    }
    let Ok(pool) = db.ensure_pool().await else {
        return;
    };
    if let Err(e) = keep(&pool, session, usd, now_ms()).await {
        tracing::debug!("the cost of a session wasn't kept: {e}");
    }
}

async fn keep(pool: &SqlitePool, session: &str, usd: f64, at: i64) -> sqlx::Result<()> {
    if read(pool, session, at).await?.is_some_and(|had| had >= usd) {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO session_costs (session_id, usd, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(session_id) DO UPDATE SET usd = MAX(usd, excluded.usd), \
         updated_at = excluded.updated_at",
    )
    .bind(session)
    .bind(usd)
    .bind(at)
    .execute(pool)
    .await?;
    drop_old(pool, at).await
}

async fn drop_old(pool: &SqlitePool, now: i64) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM session_costs WHERE updated_at < ?")
        .bind(now - KEEP_MS)
        .execute(pool)
        .await
        .map(|_| ())
}

async fn read(pool: &SqlitePool, session: &str, now: i64) -> sqlx::Result<Option<f64>> {
    sqlx::query_scalar("SELECT usd FROM session_costs WHERE session_id = ? AND updated_at >= ?")
        .bind(session)
        .bind(now - KEEP_MS)
        .fetch_optional(pool)
        .await
}

/// Once at start: somebody who uses Claude in no terminal any more writes nothing new.
pub async fn tidy(db: &crate::db::PaDb) {
    if let Ok(pool) = db.ensure_pool().await {
        if let Err(e) = drop_old(&pool, now_ms()).await {
            tracing::debug!("old costs of sessions weren't dropped: {e}");
        }
    }
}

/// `None`: not known. Never 0 for that.
pub async fn of(db: &crate::db::PaDb, session: &str) -> Result<Option<f64>, String> {
    check_session_id(session)?;
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    read(&pool, session, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Take them out of the copy of the database that goes into a backup.
pub async fn leave_out(snapshot: &std::path::Path) -> Result<(), String> {
    let pool = SqlitePool::connect_with(super::backups::db_at(snapshot, false))
        .await
        .map_err(|e| format!("open snapshot: {e}"))?;
    let done = async {
        let mut db = pool.acquire().await?;
        let there: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE name = 'session_costs'")
                .fetch_one(&mut *db)
                .await?;
        if there > 0 {
            sqlx::query("PRAGMA secure_delete = ON")
                .execute(&mut *db)
                .await?;
            sqlx::query("DELETE FROM session_costs")
                .execute(&mut *db)
                .await?;
        }
        Ok::<_, sqlx::Error>(())
    }
    .await;
    pool.close().await;
    done.map_err(|e| format!("leave the costs of sessions out: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "11111111-2222-4333-8444-555555555555";
    const OTHER: &str = "99999999-2222-4333-8444-555555555555";

    #[tokio::test]
    async fn the_last_figure_is_kept_for_thirty_days() {
        let tmp = tempfile::tempdir().unwrap();
        let db = crate::db::PaDb::new(tmp.path().join("ikenga.db"));
        assert_eq!(of(&db, ONE).await, Ok(None));
        for (session, usd) in [
            (Some(ONE), None),
            (Some(ONE), Some(0.0)),
            (Some(ONE), Some(f64::NAN)),
            (Some(ONE), Some(-1.0)),
            (Some("../x"), Some(1.0)),
            (None, Some(1.0)),
        ] {
            hear(&db, session, usd).await;
        }
        assert_eq!(of(&db, ONE).await, Ok(None));
        for usd in [0.5, 1.12, 0.0, 0.2] {
            hear(&db, Some(ONE), Some(usd)).await;
        }
        assert_eq!(of(&db, ONE).await, Ok(Some(1.12)));
        assert_eq!(of(&db, OTHER).await, Ok(None));
        assert!(of(&db, "../x").await.is_err());

        let pool = db.ensure_pool().await.unwrap();
        keep(&pool, OTHER, 1.0, now_ms() + KEEP_MS + 60_000)
            .await
            .unwrap();
        assert_eq!(of(&db, ONE).await, Ok(None));
        assert_eq!(of(&db, OTHER).await, Ok(Some(1.0)));

        // Nothing new is written, and what is too old is neither told nor kept.
        sqlx::query("INSERT INTO session_costs VALUES (?, 2.0, ?)")
            .bind(ONE)
            .bind(now_ms() - KEEP_MS - 1000)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(of(&db, ONE).await, Ok(None));
        tidy(&db).await;
        let left: Vec<String> = sqlx::query_scalar("SELECT session_id FROM session_costs")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(left, [OTHER]);
        pool.close().await;

        leave_out(&tmp.path().join("ikenga.db")).await.unwrap();
        let after = crate::db::PaDb::new(tmp.path().join("ikenga.db"));
        assert_eq!(of(&after, OTHER).await, Ok(None));
        // One made before there was such a table.
        let old = tmp.path().join("old.db");
        let pool = SqlitePool::connect_with(crate::server::shared::backups::db_at(&old, false))
            .await
            .unwrap();
        sqlx::query("CREATE TABLE a (b)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        leave_out(&old).await.unwrap();
    }
}
