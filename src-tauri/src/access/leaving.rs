//! What is left for the owner to do once somebody's access has ended: the
//! keys to replace, because that person could have seen them, and the places
//! outside Ikenga to remove them from. Ikenga can do neither by itself, so it
//! keeps the list, and who said each thing was done.
//!
//! The list is made at the ending (`access::people`), from the names of the
//! keys as they were then. It holds names only, never a value. It goes when
//! the person comes back, and starts over with another ending.

use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;

use super::audit::Event;
use super::share::now_ms;
use super::{AccessCtx, AccessError, Code};
use crate::executor::PrincipalId;

/// Services most teams give people a seat at. The page has their words.
pub const SERVICES: &[&str] = &["github", "claude", "openai", "openrouter"];
const NAME_MAX: usize = 80;
const PLACES_MAX: i64 = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A key set for everyone, and one given to their account.
    Everyone,
    Account,
    /// One of [`SERVICES`], and a place the owner wrote down.
    Service,
    Own,
    /// In a project that was handed over: it may hold a key they know.
    File,
}

impl Kind {
    const fn as_str(self) -> &'static str {
        match self {
            Kind::Everyone => "everyone",
            Kind::Account => "account",
            Kind::Service => "service",
            Kind::Own => "own",
            Kind::File => "file",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Kind::Everyone, Kind::Account, Kind::Service, Kind::Own, Kind::File]
            .into_iter()
            .find(|k| k.as_str() == s)
    }
}

/// The names of the keys somebody could have seen, as they are now.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    pub everyone: Vec<String>,
    /// `None`: they couldn't be read.
    pub account: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub kind: String,
    pub name: String,
    /// `done`, `not_needed`, or still to do.
    pub answer: Option<String>,
    pub answered_at: Option<i64>,
    pub answered_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub items: Vec<Item>,
    /// `false`: the keys given to their account couldn't be read then.
    pub keys_known: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Count {
    pub total: i64,
    pub left: i64,
}

fn no_item() -> AccessError {
    AccessError::new(Code::NotFound, "that isn't on the list any more")
}

/// AI keys first: they can run up a bill. Then GitHub, then the rest.
fn urgency(name: &str) -> u8 {
    let name = name.to_ascii_uppercase();
    let has = |words: &[&str]| words.iter().any(|w| name.contains(w));
    if has(&[
        "ANTHROPIC",
        "CLAUDE",
        "OPENAI",
        "OPENROUTER",
        "GEMINI",
        "AIML",
        "MISTRAL",
        "GROQ",
        "DEEPSEEK",
        "XAI",
    ]) {
        0
    } else if has(&["GITHUB", "GH_"]) {
        1
    } else {
        2
    }
}

/// Starts the list, inside the ending's transaction.
pub async fn start(
    conn: &mut SqliteConnection,
    id: PrincipalId,
    seen: &Seen,
) -> Result<(), sqlx::Error> {
    forget(conn, id).await?;
    let id = id.to_string();
    sqlx::query("INSERT INTO leaving (principal_id, noted_at, keys_known) VALUES (?, ?, ?)")
        .bind(&id)
        .bind(now_ms())
        .bind(seen.account.is_some())
        .execute(&mut *conn)
        .await?;
    let own: Vec<String> = sqlx::query_scalar("SELECT name FROM leaving_places ORDER BY added_at")
        .fetch_all(&mut *conn)
        .await?;
    let account = seen.account.as_deref().unwrap_or_default();
    let rows = (seen.everyone.iter().map(|n| (Kind::Everyone, n.as_str())))
        .chain(account.iter().map(|n| (Kind::Account, n.as_str())))
        .chain(SERVICES.iter().map(|n| (Kind::Service, *n)))
        .chain(own.iter().map(|n| (Kind::Own, n.as_str())));
    for (kind, name) in rows {
        add(conn, &id, kind, name).await?;
    }
    Ok(())
}

async fn add(
    conn: &mut SqliteConnection,
    id: &str,
    kind: Kind,
    name: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT OR IGNORE INTO leaving_items (principal_id, kind, name) VALUES (?, ?, ?)")
        .bind(id)
        .bind(kind.as_str())
        .bind(name)
        .execute(conn)
        .await?;
    Ok(())
}

/// A file of a project that changed hands. Nothing to do when there is no
/// list (they came back, or left before there was one).
pub async fn add_file(
    conn: &mut SqliteConnection,
    id: &str,
    name: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT OR IGNORE INTO leaving_items (principal_id, kind, name) \
         SELECT principal_id, 'file', ? FROM leaving WHERE principal_id = ?",
    )
    .bind(name)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn forget(conn: &mut SqliteConnection, id: PrincipalId) -> Result<(), sqlx::Error> {
    for sql in [
        "DELETE FROM leaving_items WHERE principal_id = ?",
        "DELETE FROM leaving WHERE principal_id = ?",
    ] {
        sqlx::query(sql)
            .bind(id.to_string())
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// How much is on somebody's list, and how much of it is still to do.
pub async fn count(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<Option<Count>, sqlx::Error> {
    let row: Option<(i64, i64)> = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM leaving_items i WHERE i.principal_id = l.principal_id), \
           (SELECT COUNT(*) FROM leaving_items i \
              WHERE i.principal_id = l.principal_id AND answer IS NULL) \
         FROM leaving l WHERE l.principal_id = ?",
    )
    .bind(id)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(|(total, left)| Count { total, left }))
}

pub async fn read(
    conn: &mut SqliteConnection,
    id: PrincipalId,
) -> Result<Option<List>, sqlx::Error> {
    let keys_known: Option<bool> =
        sqlx::query_scalar("SELECT keys_known FROM leaving WHERE principal_id = ?")
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await?;
    let Some(keys_known) = keys_known else {
        return Ok(None);
    };
    let mut items: Vec<Item> = sqlx::query_as(
        "SELECT kind, name, answer, answered_at, COALESCE((SELECT username FROM accounts a \
           WHERE a.principal_id = i.answered_by), i.answered_by) AS answered_by \
         FROM leaving_items i WHERE principal_id = ? ORDER BY rowid",
    )
    .bind(id.to_string())
    .fetch_all(conn)
    .await?;
    items.sort_by_key(|i| match Kind::parse(&i.kind) {
        Some(Kind::Everyone | Kind::Account) => urgency(&i.name),
        Some(Kind::File) => 3,
        Some(Kind::Service) => 4,
        _ => 5,
    });
    Ok(Some(List { items, keys_known }))
}

/// Answer one thing, or open it again (`None`). The log entry for it, or
/// `None` when it already said that.
pub async fn answer(
    conn: &mut SqliteConnection,
    ctx: &AccessCtx,
    id: PrincipalId,
    kind: Kind,
    name: &str,
    answer: Option<&str>,
) -> Result<Option<Event>, AccessError> {
    if !matches!(answer, None | Some("done" | "not_needed")) {
        return Err(AccessError::new(
            Code::InvalidRequest,
            "`answer` is \"done\", \"not_needed\" or null",
        ));
    }
    let before: Option<Option<String>> = sqlx::query_scalar(
        "SELECT answer FROM leaving_items WHERE principal_id = ? AND kind = ? AND name = ?",
    )
    .bind(id.to_string())
    .bind(kind.as_str())
    .bind(name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    if before.ok_or_else(no_item)?.as_deref() == answer {
        return Ok(None);
    }
    sqlx::query(
        "UPDATE leaving_items SET answer = ?, answered_at = ?, answered_by = ? \
         WHERE principal_id = ? AND kind = ? AND name = ?",
    )
    .bind(answer)
    .bind(answer.map(|_| now_ms()))
    .bind(answer.map(|_| ctx.principal_id.to_string()))
    .bind(id.to_string())
    .bind(kind.as_str())
    .bind(name)
    .execute(conn)
    .await
    .map_err(AccessError::internal)?;
    let said = answer.unwrap_or("open");
    Ok(Some(event(ctx, id, name).detail(
        json!({ "item": kind.as_str(), "answer": said }),
    )))
}

fn event(ctx: &AccessCtx, id: PrincipalId, name: &str) -> Event {
    Event::by("person.leaving_answered", ctx)
        .subject_principal(id.to_string())
        .target(name)
}

/// A place the owner writes down, for this person and the next ones.
pub async fn add_place(
    conn: &mut SqliteConnection,
    id: PrincipalId,
    name: &str,
) -> Result<(), AccessError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > NAME_MAX || name.chars().any(char::is_control) {
        return Err(AccessError::new(
            Code::InvalidRequest,
            format!("a place needs a name of up to {NAME_MAX} characters, on one line"),
        ));
    }
    let id = id.to_string();
    let (there, own): (i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(name = ? COLLATE NOCASE), 0), COUNT(*) FROM leaving_items \
         WHERE principal_id = ? AND kind = 'own'",
    )
    .bind(name)
    .bind(&id)
    .fetch_one(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    if there > 0 {
        return Err(AccessError::new(Code::Conflict, "it is already on the list"));
    }
    if own >= PLACES_MAX {
        return Err(AccessError::new(
            Code::InvalidRequest,
            format!("the list holds up to {PLACES_MAX} places of your own"),
        ));
    }
    if count(conn, &id).await.map_err(AccessError::internal)?.is_none() {
        return Err(no_item());
    }
    add(conn, &id, Kind::Own, name)
        .await
        .map_err(AccessError::internal)?;
    sqlx::query("INSERT OR IGNORE INTO leaving_places (name, added_at) VALUES (?, ?)")
        .bind(name)
        .bind(now_ms())
        .execute(conn)
        .await
        .map_err(AccessError::internal)?;
    Ok(())
}

/// Takes it off this list, and off the ones to come.
pub async fn remove_place(
    conn: &mut SqliteConnection,
    id: PrincipalId,
    name: &str,
) -> Result<(), AccessError> {
    let gone = sqlx::query(
        "DELETE FROM leaving_items WHERE principal_id = ? AND kind = 'own' AND name = ?",
    )
    .bind(id.to_string())
    .bind(name)
    .execute(&mut *conn)
    .await
    .map_err(AccessError::internal)?;
    if gone.rows_affected() == 0 {
        return Err(no_item());
    }
    sqlx::query("DELETE FROM leaving_places WHERE name = ?")
        .bind(name)
        .execute(conn)
        .await
        .map_err(AccessError::internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_keys_come_first_and_then_github() {
        let mut names = [
            "RESEND_API_KEY",
            "GITHUB_TOKEN",
            "OPENROUTER_API_KEY",
            "DB_URL",
            "gh_token",
            "anthropic_api_key",
        ];
        names.sort_by_key(|n| urgency(n));
        assert_eq!(
            names,
            [
                "OPENROUTER_API_KEY",
                "anthropic_api_key",
                "GITHUB_TOKEN",
                "gh_token",
                "RESEND_API_KEY",
                "DB_URL",
            ]
        );
    }

    #[test]
    fn kinds_go_both_ways() {
        for k in [
            Kind::Everyone,
            Kind::Account,
            Kind::Service,
            Kind::Own,
            Kind::File,
        ] {
            assert_eq!(Kind::parse(k.as_str()), Some(k));
        }
        assert_eq!(Kind::parse("other"), None);
    }
}
