//! Writes to to-dos and scratchpads that never silently lose someone's text.
//!
//! The person and several agents write the same rows. Two rules keep them apart:
//!
//! 1. **A writer may say what it read.** A scratchpad write carries
//!    `if_updated_at` (`0` = it must not exist yet), a to-do change carries
//!    `expect` (`{field: the value it read}`). If that is no longer true nothing
//!    is written, and the refusal carries the row as it is now. The app always
//!    says.
//! 2. **A writer that doesn't say may not replace what the person wrote.** It
//!    can still append, move a to-do along, and rewrite text no person touched.
//!
//! Text from before writers were recorded (migration 0076) counts as the
//! person's, until a writer that has read it replaces it.
//!
//! `by` is the writer's own word for itself, not proof of who it is.
//!
//! Pool in, value out: `memory.rs` wraps these as `/iyke/scratchpad/*` and
//! `/iyke/todo/*` and emits the change events.

use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

/// The writer name the app uses for the person.
pub const PERSON: &str = "you";
pub const TODO_STATUSES: [&str; 5] = ["open", "in_progress", "blocked", "done", "cancelled"];

const TITLE_MAX: usize = 300;
const BODY_MAX: usize = 100_000;
const BY_MAX: usize = 120;
/// Another writer got in between the read and the write this many times.
const MAX_TRIES: usize = 8;

#[derive(Debug, PartialEq)]
pub enum Refusal {
    Bad(String),
    TooLarge(String),
    NotFound(String),
    /// Not what the writer read, or the person's text it hasn't read.
    /// `current` is the row now, `null` when it is gone.
    Changed {
        message: String,
        current: Value,
    },
    Db(String),
}

impl From<Refusal> for (StatusCode, String) {
    fn from(r: Refusal) -> Self {
        match r {
            Refusal::Bad(m) => (StatusCode::BAD_REQUEST, m),
            Refusal::TooLarge(m) => (StatusCode::PAYLOAD_TOO_LARGE, m),
            Refusal::NotFound(m) => (StatusCode::NOT_FOUND, m),
            Refusal::Changed { message, current } => (
                StatusCode::CONFLICT,
                json!({ "error": "changed", "message": message, "current": current }).to_string(),
            ),
            Refusal::Db(m) => (StatusCode::INTERNAL_SERVER_ERROR, m),
        }
    }
}

fn db_err(what: &'static str) -> impl Fn(sqlx::Error) -> Refusal {
    move |e| Refusal::Db(format!("{what}: {e}"))
}

/// A writer's name, or `None` when it gave none.
pub fn writer(by: Option<&str>) -> Result<Option<String>, Refusal> {
    let Some(by) = by.map(str::trim).filter(|b| !b.is_empty()) else {
        return Ok(None);
    };
    if by.chars().count() > BY_MAX || by.chars().any(char::is_control) {
        return Err(Refusal::Bad("by: not a name".into()));
    }
    Ok(Some(by.to_string()))
}

fn is_person(by: Option<&str>) -> bool {
    by == Some(PERSON)
}

// ─── Scratchpads ────────────────────────────────────────────────────────────

struct Pad {
    id: String,
    body: String,
    updated_at: i64,
    updated_by: Option<String>,
    person_wrote_at: Option<i64>,
}

impl Pad {
    fn json(&self, scope: &str, name: &str) -> Value {
        json!({
            "id": self.id,
            "scope": scope,
            "name": name,
            "body": self.body,
            "updated_at": self.updated_at,
            "updated_by": self.updated_by,
        })
    }
}

async fn read_pad(pool: &SqlitePool, scope: &str, name: &str) -> Result<Option<Pad>, Refusal> {
    let row = sqlx::query(
        "SELECT id, body, updated_at, updated_by, person_wrote_at
         FROM iyke_scratchpads WHERE scope = ? AND name = ?",
    )
    .bind(scope)
    .bind(name)
    .fetch_optional(pool)
    .await
    .map_err(db_err("scratchpad read"))?;
    Ok(row.map(|r| Pad {
        id: r.get("id"),
        body: r.get("body"),
        updated_at: r.get("updated_at"),
        updated_by: r.get("updated_by"),
        person_wrote_at: r.get("person_wrote_at"),
    }))
}

pub async fn pad_json(
    pool: &SqlitePool,
    scope: &str,
    name: &str,
) -> Result<Option<Value>, Refusal> {
    Ok(read_pad(pool, scope, name)
        .await?
        .map(|p| p.json(scope, name)))
}

/// Does what is stored still match what the writer read, and if it read nothing,
/// is it free to replace?
fn check_pad(
    pad: Option<&Pad>,
    scope: &str,
    name: &str,
    by: Option<&str>,
    if_updated_at: Option<i64>,
    replaces_text: bool,
) -> Result<(), Refusal> {
    let current = || pad.map_or(Value::Null, |p| p.json(scope, name));
    let changed = |message: String| {
        Err(Refusal::Changed {
            message,
            current: current(),
        })
    };
    match (if_updated_at, pad) {
        (Some(0), None) => Ok(()),
        (Some(0), Some(_)) => changed(format!("a scratchpad called \"{name}\" already exists")),
        (Some(_), None) => changed(format!("\"{name}\" was deleted")),
        (Some(v), Some(p)) if v != p.updated_at => {
            changed(format!("\"{name}\" changed since updated_at {v}"))
        }
        (None, Some(p)) if replaces_text && p.person_wrote_at.is_some() && !is_person(by) => {
            changed(format!(
                "\"{name}\" may hold words the person wrote, and this would lose them. Read it, then write \
                 again with \"if_updated_at\": {}, or use /iyke/scratchpad/append",
                p.updated_at
            ))
        }
        _ => Ok(()),
    }
}

/// Create or replace a scratchpad. Returns its id and new version.
pub async fn write_pad(
    pool: &SqlitePool,
    scope: &str,
    name: &str,
    body: &str,
    by: Option<&str>,
    if_updated_at: Option<i64>,
    now: i64,
) -> Result<(String, i64), Refusal> {
    for _ in 0..MAX_TRIES {
        let pad = read_pad(pool, scope, name).await?;
        // Adding to the end of the text loses none of it.
        let replaces = pad.as_ref().is_some_and(|p| !body.starts_with(&p.body));
        check_pad(pad.as_ref(), scope, name, by, if_updated_at, replaces)?;
        let person_wrote_at = if is_person(by) {
            (!body.is_empty()).then_some(now)
        } else if replaces {
            None
        } else {
            pad.as_ref().and_then(|p| p.person_wrote_at)
        };
        let done: Option<(String, i64)> = match pad {
            None => {
                sqlx::query_as(
                    "INSERT INTO iyke_scratchpads
                       (id, scope, name, body, created_at, updated_at, updated_by, person_wrote_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(scope, name) DO NOTHING
                     RETURNING id, updated_at",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(scope)
                .bind(name)
                .bind(body)
                .bind(now)
                .bind(now)
                .bind(by)
                .bind(person_wrote_at)
                .fetch_optional(pool)
                .await
            }
            Some(p) => {
                sqlx::query_as(
                    "UPDATE iyke_scratchpads
                     SET body = ?, updated_at = MAX(updated_at + 1, ?), updated_by = ?,
                         person_wrote_at = ?
                     WHERE id = ? AND updated_at = ?
                     RETURNING id, updated_at",
                )
                .bind(body)
                .bind(now)
                .bind(by)
                .bind(person_wrote_at)
                .bind(p.id)
                .bind(p.updated_at)
                .fetch_optional(pool)
                .await
            }
        }
        .map_err(db_err("scratchpad write"))?;
        if let Some(done) = done {
            return Ok(done);
        }
    }
    Err(Refusal::Db("scratchpad write: too busy, try again".into()))
}

/// Delete a scratchpad. Already gone is fine.
pub async fn delete_pad(
    pool: &SqlitePool,
    scope: &str,
    name: &str,
    by: Option<&str>,
    if_updated_at: Option<i64>,
) -> Result<(), Refusal> {
    for _ in 0..MAX_TRIES {
        let Some(pad) = read_pad(pool, scope, name).await? else {
            return Ok(());
        };
        check_pad(Some(&pad), scope, name, by, if_updated_at, true)?;
        let gone = sqlx::query("DELETE FROM iyke_scratchpads WHERE id = ? AND updated_at = ?")
            .bind(&pad.id)
            .bind(pad.updated_at)
            .execute(pool)
            .await
            .map_err(db_err("scratchpad delete"))?
            .rows_affected();
        if gone > 0 {
            return Ok(());
        }
    }
    Err(Refusal::Db("scratchpad delete: too busy, try again".into()))
}

// ─── To-dos ─────────────────────────────────────────────────────────────────

/// What to change. An empty string clears `body`, `assignee` and `blocker_id`.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct TodoPatch {
    pub status: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub assignee: Option<String>,
    pub blocker_id: Option<String>,
    pub tags: Option<Vec<String>>,
}

impl TodoPatch {
    /// The fields it sets, as stored values.
    fn fields(&self) -> Result<Map<String, Value>, Refusal> {
        let mut out = Map::new();
        if let Some(s) = &self.status {
            if !TODO_STATUSES.contains(&s.as_str()) {
                return Err(Refusal::Bad(format!(
                    "status must be one of {}",
                    TODO_STATUSES.join(", ")
                )));
            }
            out.insert("status".into(), json!(s));
        }
        if let Some(t) = &self.title {
            if t.trim().is_empty() || t.chars().count() > TITLE_MAX {
                return Err(Refusal::Bad("title length".into()));
            }
            out.insert("title".into(), json!(t));
        }
        if let Some(b) = &self.body {
            if b.len() > BODY_MAX {
                return Err(Refusal::TooLarge("body > 100 KB".into()));
            }
            out.insert("body".into(), or_null(b));
        }
        if let Some(a) = &self.assignee {
            out.insert("assignee".into(), or_null(a.trim()));
        }
        if let Some(b) = &self.blocker_id {
            out.insert("blocker_id".into(), or_null(b));
        }
        if let Some(t) = &self.tags {
            out.insert("tags".into(), json!(t));
        }
        Ok(out)
    }
}

fn or_null(s: &str) -> Value {
    if s.is_empty() {
        Value::Null
    } else {
        json!(s)
    }
}

const TODO_COLUMNS: &str = "id, scope, title, body, status, tags, blocker_id, assignee, created_at,
     updated_at, completed_at, created_by, updated_by, person_fields";

fn todo_json(r: &sqlx::sqlite::SqliteRow) -> Value {
    let tags: Vec<String> =
        serde_json::from_str(r.get::<String, _>("tags").as_str()).unwrap_or_default();
    json!({
        "id": r.get::<String, _>("id"),
        "scope": r.get::<String, _>("scope"),
        "title": r.get::<String, _>("title"),
        "body": r.get::<Option<String>, _>("body"),
        "status": r.get::<String, _>("status"),
        "tags": tags,
        "blocker_id": r.get::<Option<String>, _>("blocker_id"),
        "assignee": r.get::<Option<String>, _>("assignee"),
        "created_at": r.get::<i64, _>("created_at"),
        "updated_at": r.get::<i64, _>("updated_at"),
        "completed_at": r.get::<Option<i64>, _>("completed_at"),
        "created_by": r.get::<Option<String>, _>("created_by"),
        "updated_by": r.get::<Option<String>, _>("updated_by"),
    })
}

pub async fn list_todos(
    pool: &SqlitePool,
    scope: &str,
    status: Option<&str>,
    assignee: Option<&str>,
    tag: Option<&str>,
) -> Result<Vec<Value>, Refusal> {
    let mut sql = format!("SELECT {TODO_COLUMNS} FROM iyke_todos WHERE scope = ?");
    if status.is_some() {
        sql.push_str(" AND status = ?");
    }
    if assignee.is_some() {
        sql.push_str(" AND assignee = ?");
    }
    sql.push_str(" ORDER BY created_at DESC");
    let mut q = sqlx::query(&sql).bind(scope);
    for v in [status, assignee].into_iter().flatten() {
        q = q.bind(v);
    }
    let rows = q.fetch_all(pool).await.map_err(db_err("todo list"))?;
    Ok(rows
        .iter()
        .map(todo_json)
        .filter(|t| {
            tag.is_none_or(|tag| {
                t["tags"]
                    .as_array()
                    .is_some_and(|ts| ts.iter().any(|x| x == tag))
            })
        })
        .collect())
}

pub async fn create_todo(
    pool: &SqlitePool,
    scope: &str,
    patch: &TodoPatch,
    by: Option<&str>,
    now: i64,
) -> Result<String, Refusal> {
    let fields = patch.fields()?;
    if !fields.contains_key("title") {
        return Err(Refusal::Bad("title length".into()));
    }
    let person: Vec<&String> = fields
        .iter()
        .filter(|(_, v)| is_person(by) && !v.is_null())
        .map(|(k, _)| k)
        .collect();
    let text = |k: &str| fields.get(k).and_then(Value::as_str);
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO iyke_todos (id, scope, title, body, status, tags, blocker_id, assignee,
                                 created_at, updated_at, created_by, updated_by, person_fields)
         VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(scope)
    .bind(text("title"))
    .bind(text("body"))
    .bind(fields.get("tags").unwrap_or(&json!([])).to_string())
    .bind(text("blocker_id"))
    .bind(text("assignee"))
    .bind(now)
    .bind(now)
    .bind(by)
    .bind(by)
    .bind(json!(person).to_string())
    .execute(pool)
    .await
    .map_err(db_err("todo create"))?;
    Ok(id)
}

/// Would setting `field` undo something the person decided? A status an agent
/// moves along is its job; one the person closed is a decision.
fn persons_choice(field: &str, now: &Value, person: &[String]) -> bool {
    person.iter().any(|f| f == field)
        && (field != "status" || matches!(now.as_str(), Some("done" | "cancelled")))
}

/// Change a to-do. Returns it as it is afterwards.
pub async fn change_todo(
    pool: &SqlitePool,
    id: &str,
    patch: &TodoPatch,
    by: Option<&str>,
    expect: Option<&Map<String, Value>>,
    now: i64,
) -> Result<Value, Refusal> {
    let fields = patch.fields()?;
    if fields.is_empty() {
        return Err(Refusal::Bad("no fields to update".into()));
    }
    if fields.get("blocker_id").and_then(Value::as_str) == Some(id) {
        return Err(Refusal::Bad("a to-do can't wait for itself".into()));
    }
    let select = format!("SELECT {TODO_COLUMNS} FROM iyke_todos WHERE id = ?");
    for _ in 0..MAX_TRIES {
        let Some(row) = sqlx::query(&select)
            .bind(id)
            .fetch_optional(pool)
            .await
            .map_err(db_err("todo read"))?
        else {
            return Err(Refusal::NotFound("todo not found".into()));
        };
        let current = todo_json(&row);
        let mut person: Vec<String> =
            serde_json::from_str(row.get::<String, _>("person_fields").as_str())
                .unwrap_or_default();

        // What the writer says it read. `""` and `null` are the same nothing.
        let nothing = |v: &Value| v.is_null() || v == "";
        if let Some((field, _)) = expect.into_iter().flatten().find(|(k, v)| {
            let have = current.get(k.as_str()).unwrap_or(&Value::Null);
            have != *v && !(nothing(have) && nothing(v))
        }) {
            return Err(Refusal::Changed {
                message: format!("{field} is no longer what you read"),
                current,
            });
        }
        if !is_person(by) {
            let unread = fields.iter().find(|(k, v)| {
                current[k.as_str()] != **v
                    && persons_choice(k, &current[k.as_str()], &person)
                    && !expect.is_some_and(|e| e.contains_key(k.as_str()))
            });
            if let Some((field, _)) = unread {
                return Err(Refusal::Changed {
                    message: format!(
                        "the person may have set {field}. Read the to-do again, then repeat with \
                         \"expect\": {{\"{field}\": <the value you read>}}"
                    ),
                    current,
                });
            }
        }

        for (k, v) in &fields {
            if current[k.as_str()] == *v {
                continue;
            }
            person.retain(|f| f != k);
            if is_person(by) {
                person.push(k.clone());
            }
        }
        let merged = |k: &str| fields.get(k).unwrap_or(&current[k]).clone();
        let text = |k: &str| merged(k).as_str().map(str::to_string);
        let completed_at = match text("status").as_deref() {
            Some("done") => Some(current["completed_at"].as_i64().unwrap_or(now)),
            _ => None,
        };
        let done = sqlx::query(
            "UPDATE iyke_todos
             SET status = ?, title = ?, body = ?, assignee = ?, blocker_id = ?, tags = ?,
                 completed_at = ?, updated_by = ?, person_fields = ?,
                 updated_at = MAX(updated_at + 1, ?)
             WHERE id = ? AND updated_at = ?",
        )
        .bind(text("status"))
        .bind(text("title"))
        .bind(text("body"))
        .bind(text("assignee"))
        .bind(text("blocker_id"))
        .bind(merged("tags").to_string())
        .bind(completed_at)
        .bind(by)
        .bind(json!(person).to_string())
        .bind(now)
        .bind(id)
        .bind(current["updated_at"].as_i64())
        .execute(pool)
        .await
        .map_err(db_err("todo update"))?
        .rows_affected();
        if done == 0 {
            continue;
        }
        let row = sqlx::query(&select)
            .bind(id)
            .fetch_optional(pool)
            .await
            .map_err(db_err("todo read"))?;
        return row
            .map(|r| todo_json(&r))
            .ok_or_else(|| Refusal::NotFound("todo not found".into()));
    }
    Err(Refusal::Db("todo update: too busy, try again".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::db::PaDb;

    const S: &str = "project:p";
    const LEAD: Option<&str> = Some("@lead");
    const YOU: Option<&str> = Some(PERSON);

    /// The real schema, so the migration is under test too.
    async fn pool() -> (tempfile::TempDir, SqlitePool) {
        let dir = tempfile::tempdir().unwrap();
        let pool = PaDb::new(dir.path().join("w.db"))
            .ensure_pool()
            .await
            .unwrap();
        (dir, pool)
    }

    async fn body(pool: &SqlitePool, name: &str) -> String {
        read_pad(pool, S, name).await.unwrap().unwrap().body
    }

    fn current(r: Refusal) -> Value {
        match r {
            Refusal::Changed { current, .. } => current,
            other => panic!("expected Changed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_pad_saved_from_an_old_read_is_refused_with_the_text_as_it_is_now() {
        let (_d, p) = pool().await;
        let (_, v1) = write_pad(&p, S, "n", "one", YOU, Some(0), 100)
            .await
            .unwrap();
        let (_, v2) = write_pad(&p, S, "n", "agent's", LEAD, Some(v1), 100)
            .await
            .unwrap();
        assert!(
            v2 > v1,
            "a version never repeats, even within a millisecond"
        );
        let now = current(
            write_pad(&p, S, "n", "mine", YOU, Some(v1), 200)
                .await
                .unwrap_err(),
        );
        assert_eq!(now["body"], "agent's");
        assert_eq!(now["updated_by"], "@lead");
        assert_eq!(body(&p, "n").await, "agent's");
        // Having read it, the person may replace it.
        write_pad(&p, S, "n", "mine", YOU, Some(v2), 200)
            .await
            .unwrap();
        assert_eq!(body(&p, "n").await, "mine");
    }

    #[tokio::test]
    async fn creating_a_pad_never_empties_one_that_exists() {
        let (_d, p) = pool().await;
        write_pad(&p, S, "n", "kept", None, None, 1).await.unwrap();
        let r = write_pad(&p, S, "n", "", YOU, Some(0), 2)
            .await
            .unwrap_err();
        assert_eq!(current(r)["body"], "kept");
        assert_eq!(body(&p, "n").await, "kept");
    }

    #[tokio::test]
    async fn an_agent_that_read_nothing_cannot_replace_or_delete_the_persons_text() {
        let (_d, p) = pool().await;
        write_pad(&p, S, "n", "person's words", YOU, None, 1)
            .await
            .unwrap();
        for by in [LEAD, None] {
            let r = write_pad(&p, S, "n", "plan", by, None, 2)
                .await
                .unwrap_err();
            assert_eq!(current(r)["body"], "person's words");
            assert!(delete_pad(&p, S, "n", by, None).await.is_err());
        }
        // Adding to it is fine, and it stays the person's.
        write_pad(&p, S, "n", "person's words\nmore", LEAD, None, 3)
            .await
            .unwrap();
        assert!(write_pad(&p, S, "n", "plan", LEAD, None, 4).await.is_err());
        // Once read, an agent may rewrite it; after that it is no longer theirs.
        let v = read_pad(&p, S, "n").await.unwrap().unwrap().updated_at;
        write_pad(&p, S, "n", "plan", LEAD, Some(v), 5)
            .await
            .unwrap();
        write_pad(&p, S, "n", "plan 2", LEAD, None, 6)
            .await
            .unwrap();
        assert_eq!(body(&p, "n").await, "plan 2");
    }

    #[tokio::test]
    async fn deleting_checks_what_was_read_and_a_deleted_pad_is_not_brought_back() {
        let (_d, p) = pool().await;
        let (_, v) = write_pad(&p, S, "n", "a", YOU, None, 1).await.unwrap();
        let (_, v2) = write_pad(&p, S, "n", "b", LEAD, Some(v), 2).await.unwrap();
        assert!(delete_pad(&p, S, "n", YOU, Some(v)).await.is_err());
        delete_pad(&p, S, "n", YOU, Some(v2)).await.unwrap();
        delete_pad(&p, S, "n", YOU, Some(v2)).await.unwrap();
        let r = write_pad(&p, S, "n", "typed", YOU, Some(v2), 3)
            .await
            .unwrap_err();
        assert_eq!(current(r), Value::Null);
    }

    /// A database from the version before writers were recorded.
    #[tokio::test]
    async fn text_from_before_the_update_is_kept_from_agents_that_have_not_read_it() {
        old_text_is_protected(false).await;
    }

    /// One that already has 0077, which reached `main` before 0076 did.
    #[tokio::test]
    async fn it_is_kept_too_when_0077_was_applied_before_0076() {
        old_text_is_protected(true).await;
    }

    async fn old_text_is_protected(has_0077: bool) {
        let had = move |id| id < 76 || (has_0077 && id == 77);
        let (_d, p) = crate::db::pool_updated_from(had, |old| async move {
            if has_0077 {
                // Recorded by hand while this branch doesn't carry 0077 itself.
                sqlx::query("INSERT OR IGNORE INTO _pa_migrations (id, applied_at) VALUES (77, 1)")
                    .execute(&old)
                    .await
                    .unwrap();
            }
            for (name, body) in [("full", "last week's words"), ("empty", "")] {
                sqlx::query(
                    "INSERT INTO iyke_scratchpads (id, scope, name, body, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 5, 5)",
                )
                .bind(name)
                .bind(S)
                .bind(name)
                .bind(body)
                .execute(&old)
                .await
                .unwrap();
            }
            for (id, notes) in [("noted", Some("old notes")), ("bare", None)] {
                sqlx::query(
                    "INSERT INTO iyke_todos (id, scope, title, body, created_at, updated_at)
                     VALUES (?, ?, 'old title', ?, 5, 5)",
                )
                .bind(id)
                .bind(S)
                .bind(notes)
                .execute(&old)
                .await
                .unwrap();
            }
        })
        .await;

        // Unread: refused, and nobody is named as its author.
        let now = current(
            write_pad(&p, S, "full", "plan", LEAD, None, 9)
                .await
                .unwrap_err(),
        );
        assert_eq!(
            (&now["body"], &now["updated_by"]),
            (&json!("last week's words"), &Value::Null)
        );
        assert!(delete_pad(&p, S, "full", LEAD, None).await.is_err());
        write_pad(&p, S, "empty", "plan", LEAD, None, 9)
            .await
            .unwrap();
        // Read: replaced, and from then on it is not the person's.
        write_pad(&p, S, "full", "plan", LEAD, Some(5), 9)
            .await
            .unwrap();
        write_pad(&p, S, "full", "plan 2", LEAD, None, 9)
            .await
            .unwrap();

        let change = |id: &'static str, v: Value, seen: Option<Value>| {
            let p = p.clone();
            async move { change_todo(&p, id, &patch(v), LEAD, seen.map(map).as_ref(), 9).await }
        };
        for (id, v) in [
            ("noted", json!({"title": "new"})),
            ("noted", json!({"body": "new"})),
            ("bare", json!({"title": "new"})),
        ] {
            assert!(change(id, v, None).await.is_err());
        }
        // The work itself goes on, and notes can be added where there were none.
        change(
            "noted",
            json!({"status": "done", "assignee": "@lead"}),
            None,
        )
        .await
        .unwrap();
        change("bare", json!({"body": "found it"}), None)
            .await
            .unwrap();
        change(
            "noted",
            json!({"body": "new"}),
            Some(json!({"body": "old notes"})),
        )
        .await
        .unwrap();
    }

    fn patch(v: Value) -> TodoPatch {
        serde_json::from_value(v).unwrap()
    }
    fn map(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }
    async fn todo(p: &SqlitePool, by: Option<&str>) -> String {
        create_todo(p, S, &patch(json!({"title": "T", "body": "notes"})), by, 1)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_todo_changed_from_an_old_read_is_refused_but_other_fields_are_free() {
        let (_d, p) = pool().await;
        let id = todo(&p, LEAD).await;
        change_todo(&p, &id, &patch(json!({"status": "blocked"})), LEAD, None, 2)
            .await
            .unwrap();
        // The person saw "open" and presses Done.
        let expect = map(json!({"status": "open"}));
        let r = change_todo(
            &p,
            &id,
            &patch(json!({"status": "done"})),
            YOU,
            Some(&expect),
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(current(r)["status"], "blocked");
        // Editing the title at the same moment is not a conflict.
        let expect = map(json!({"title": "T"}));
        let t = change_todo(
            &p,
            &id,
            &patch(json!({"title": "T2"})),
            YOU,
            Some(&expect),
            3,
        )
        .await
        .unwrap();
        assert_eq!(
            (t["title"].as_str(), t["status"].as_str()),
            (Some("T2"), Some("blocked"))
        );
        assert_eq!(
            (t["created_by"].as_str(), t["updated_by"].as_str()),
            (LEAD, YOU)
        );
    }

    #[tokio::test]
    async fn an_agent_moves_a_persons_todo_along_but_cannot_undo_what_they_decided() {
        let (_d, p) = pool().await;
        let id = todo(&p, YOU).await;
        let agent = |v: Value| {
            let (p, id) = (p.clone(), id.clone());
            async move { change_todo(&p, &id, &patch(v), LEAD, None, 5).await }
        };
        agent(json!({"status": "in_progress", "assignee": "@lead"}))
            .await
            .unwrap();
        assert!(agent(json!({"body": "rewritten"})).await.is_err());
        assert!(agent(json!({"title": "rewritten"})).await.is_err());
        change_todo(
            &p,
            &id,
            &patch(json!({"status": "cancelled", "assignee": ""})),
            YOU,
            None,
            6,
        )
        .await
        .unwrap();
        assert!(agent(json!({"status": "done"})).await.is_err());
        assert!(agent(json!({"assignee": "@lead"})).await.is_err());
        // Having read that it was cancelled, it may reopen it.
        let expect = map(json!({"status": "cancelled"}));
        let t = change_todo(
            &p,
            &id,
            &patch(json!({"status": "open"})),
            LEAD,
            Some(&expect),
            7,
        )
        .await
        .unwrap();
        assert_eq!(t["status"], "open");
        assert_eq!(t["assignee"], Value::Null);
    }

    #[tokio::test]
    async fn done_sets_when_and_reopening_clears_it() {
        let (_d, p) = pool().await;
        let id = todo(&p, None).await;
        let set = |s: &'static str, at: i64| {
            let (p, id) = (p.clone(), id.clone());
            async move {
                change_todo(&p, &id, &patch(json!({"status": s})), YOU, None, at)
                    .await
                    .unwrap()["completed_at"]
                    .clone()
            }
        };
        assert_eq!(set("done", 50).await, 50);
        assert_eq!(set("done", 60).await, 50);
        assert_eq!(set("open", 70).await, Value::Null);
    }

    #[tokio::test]
    async fn a_status_nobody_can_show_is_refused() {
        let (_d, p) = pool().await;
        let id = todo(&p, None).await;
        for bad in [
            json!({"status": "pending"}),
            json!({"title": " "}),
            json!({"blocker_id": id}),
            json!({}),
        ] {
            assert!(matches!(
                change_todo(&p, &id, &patch(bad), None, None, 2).await,
                Err(Refusal::Bad(_))
            ));
        }
    }
}
