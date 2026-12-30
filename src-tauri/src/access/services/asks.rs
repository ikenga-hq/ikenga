//! What waits for an answer.
//!
//! A change that needs one is kept here word for word: what the person reads
//! is what is sent. The run that asked is kept on the line for a little
//! while, then told to send the same request again later. The same request
//! ([`digest`]) is the same question, so asking again never sends it twice,
//! and what came of it is told once.
//!
//! **Who answers.** The owner, always. For what an agent wants to do, its own
//! person too, where they may do that themselves without asking. Whether
//! somebody gets access at all is only for the owner.

use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;

use super::gateway::{Reply, Wish};
use super::*;
use crate::access::audit::chain::Head;
use crate::access::spending;
use crate::server::push::{self, PushEvent, PushKind};
use crate::server::shared::spending::{Agent, Notice};

/// How long a question stands, and how long a no does.
const STANDS: i64 = DAY;
const OPEN_EACH: i64 = 20;
const REASON_MAX: usize = 500;
/// How long whoever asked is kept on the line. Programs hang up after a
/// minute or two.
const HOLD: Duration = Duration::from_secs(50);
/// How long whoever answers waits to see what came of it.
const SEE: Duration = Duration::from_secs(25);
const ANSWER_KEPT: usize = 1024 * 1024;

#[derive(Debug, Clone, sqlx::FromRow)]
struct Ask {
    ask_id: String,
    kind: String,
    principal_id: String,
    agent_id: Option<String>,
    agent_name: Option<String>,
    repo: Option<String>,
    level: Option<String>,
    reason: String,
    method: Option<String>,
    path: Option<String>,
    body: Option<Vec<u8>>,
    action: Option<String>,
    words: String,
    deletes: bool,
    asked_at: i64,
    ends_at: i64,
    state: String,
    answered_by: Option<String>,
    answered_at: Option<i64>,
    status: Option<i64>,
    answer_type: Option<String>,
    answer: Option<Vec<u8>>,
}

const COLUMNS: &str = "ask_id, kind, principal_id, agent_id, agent_name, repo, level, reason, \
     method, path, body, action, words, deletes, asked_at, ends_at, state, answered_by, \
     answered_at, status, answer_type, answer";

impl Ask {
    fn whose(&self) -> For {
        For {
            who: self.principal_id.clone(),
            run: "ask".into(),
            session: "ask".into(),
            agent: self.agent_id.as_ref().map(|id| Agent {
                id: id.clone(),
                name: self.agent_name.clone().unwrap_or_default(),
            }),
        }
    }

    fn wish(&self) -> Option<Wish> {
        Some(Wish {
            method: self.method.as_ref()?.parse().ok()?,
            path: self.path.clone()?,
            headers: Default::default(),
            body: self.body.clone().unwrap_or_default().into(),
        })
    }
}

fn key_of(id: &str) -> String {
    format!("service-request:{id}")
}

fn digest(whose: &For, parts: &[&[u8]]) -> String {
    let mut h = Sha256::new();
    let (scope, id) = subject_of(whose);
    for part in [scope.as_bytes(), id.as_bytes()].iter().chain(parts) {
        h.update((part.len() as u64).to_le_bytes());
        h.update(part);
    }
    hex::encode(h.finalize())
}

pub(super) fn digest_of(whose: &For, wish: &Wish) -> String {
    digest(
        whose,
        &[
            wish.method.as_str().as_bytes(),
            wish.path.as_bytes(),
            &wish.body,
        ],
    )
}

async fn find(conn: &mut SqliteConnection, id: &str) -> Sql<Option<Ask>> {
    sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM service_asks WHERE ask_id = ?"
    ))
    .bind(id)
    .fetch_optional(conn)
    .await
}

/// The question that this request is, if it still counts: it waits, is being
/// sent, was turned down not long ago, or has an outcome nobody heard yet.
async fn same(conn: &mut SqliteConnection, who: &str, digest: &str) -> Sql<Option<Ask>> {
    sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM service_asks WHERE principal_id = ?1 AND digest = ?2 AND ( \
           (state = 'waiting' AND ends_at > ?3) OR state = 'sending' \
           OR (state = 'denied' AND answered_at > ?4) \
           OR (state IN ('done','unknown') AND told_at IS NULL AND kind = 'use' \
               AND answered_at > ?4)) \
         ORDER BY asked_at DESC LIMIT 1"
    ))
    .bind(who)
    .bind(digest)
    .bind(now_ms())
    .bind(now_ms() - STANDS)
    .fetch_optional(conn)
    .await
}

/// After a start: what was being sent when the server stopped, nobody can
/// say more about.
pub(super) async fn count_cut_off(store: &AccessStore) -> Sql<()> {
    sqlx::query("UPDATE service_asks SET state = 'unknown' WHERE state = 'sending'")
        .execute(store.pool())
        .await?;
    tidy(store).await
}

/// Questions nobody answered in time are over, and what is long over goes.
pub(super) async fn tidy(store: &AccessStore) -> Sql<()> {
    let mut conn = store.pool().acquire().await?;
    let late: Vec<String> =
        sqlx::query_scalar("SELECT ask_id FROM service_asks WHERE state = 'waiting' AND ends_at <= ?")
            .bind(now_ms())
            .fetch_all(&mut *conn)
            .await?;
    for id in &late {
        close(store, &mut conn, id, "over", None).await?;
    }
    // What was in them is nobody's business for longer.
    sqlx::query("DELETE FROM service_asks WHERE state <> 'waiting' AND asked_at < ?")
        .bind(now_ms() - 7 * DAY)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM service_days WHERE day < ?")
        .bind(now_ms() / DAY - 60)
        .execute(&mut *conn)
        .await?;
    if !late.is_empty() {
        store.services().bump();
    }
    Ok(())
}

// ─── who is told, and who answers ───────────────────────────────────────────

/// Whether `reader` may say what becomes of it.
async fn may_answer(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    reader: &str,
    ask: &Ask,
) -> Sql<bool> {
    if owners(store, conn).await?.iter().any(|o| o == reader) {
        return Ok(true);
    }
    if ask.kind != "use" || ask.principal_id != reader {
        return Ok(false);
    }
    let right = right(store, conn, reader, None).await?;
    Ok(right.level_in(ask.repo.as_deref()) == Some(Level::Use))
}

/// Whether the same change could be let go by from now on, by `reader`.
async fn may_always(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    reader: &str,
    ask: &Ask,
) -> Sql<bool> {
    if ask.kind != "use" || !may_answer(store, conn, reader, ask).await? {
        return Ok(false);
    }
    if ask.deletes {
        let seat = ask.agent_id.as_deref();
        let right = right(store, conn, &ask.principal_id, seat).await?;
        if right.ask_deletes() {
            return Ok(false);
        }
    }
    let owner = owners(store, conn).await?.iter().any(|o| o == reader);
    // What an agent may do from now on is the owner's to say.
    Ok(owner || ask.agent_id.is_none())
}

fn asker(ask: &Ask, person: &str, reader: &str) -> String {
    match &ask.agent_name {
        Some(name) if !name.trim().is_empty() => plain(name, 80),
        _ if ask.agent_id.is_some() => "An agent".into(),
        _ if ask.kind == "access" => person.to_string(),
        _ if ask.principal_id == reader => "A run of yours without a name".into(),
        _ => format!("A run of {person}'s without a name"),
    }
}

fn level_words(level: &str) -> &'static str {
    match level {
        "look" => "Look",
        "ask" => "Use, ask first",
        _ => "Use",
    }
}

fn upper_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(first) => first.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// Put it in front of whoever answers.
async fn announce(store: &AccessStore, conn: &mut SqliteConnection, ask: &Ask) -> Sql<Vec<String>> {
    let own = may_answer(store, conn, &ask.principal_id, ask).await?;
    let to = if own {
        vec![ask.principal_id.clone()]
    } else {
        owners(store, conn).await?
    };
    let person = username(store, conn, &ask.principal_id)
        .await?
        .unwrap_or_default();
    let place = ask.repo.as_deref().unwrap_or("every project");
    for reader in &to {
        let name = asker(ask, &person, reader);
        let working_for = match ask.agent_id {
            Some(_) if ask.principal_id == *reader => " It works for you.".to_string(),
            Some(_) => format!(" It works for {person}."),
            None => String::new(),
        };
        let (title, body) = if ask.kind == "use" {
            (
                format!("{name} asks before a change on GitHub"),
                format!("{} in {place}.{working_for}", upper_first(&ask.words)),
            )
        } else {
            let level = level_words(ask.level.as_deref().unwrap_or_default());
            let why = match ask.reason.as_str() {
                "" => String::new(),
                why => format!(" “{why}”"),
            };
            (
                format!("{name} asks for access to GitHub"),
                format!("{level}, in {place}.{why}{working_for}"),
            )
        };
        let notice = Notice::Show {
            key: key_of(&ask.ask_id),
            title,
            body,
            action: json!({
                "kind": "service.decide",
                "requestId": ask.ask_id,
                "requestKind": ask.kind,
            }),
            needs_you: true,
        };
        spending::tell(store, conn, reader, &notice).await?;
    }
    Ok(to)
}

fn ring(to: &[String]) {
    for who in to {
        if let Ok(principal) = who.parse() {
            push::emit(PushEvent::new(
                Some(principal),
                PushKind::ServiceAsk,
                "service:request",
            ));
        }
    }
}

/// It isn't waited for any more. `false`: it wasn't.
async fn close(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    id: &str,
    state: &str,
    by: Option<&AccessCtx>,
) -> Sql<bool> {
    let done = sqlx::query(
        "UPDATE service_asks SET state = ?, answered_at = ?, answered_by = ? \
         WHERE ask_id = ? AND state = 'waiting'",
    )
    .bind(state)
    .bind(now_ms())
    .bind(by.map(|c| c.principal_id.to_string()))
    .bind(id)
    .execute(&mut *conn)
    .await?;
    if done.rows_affected() == 0 {
        return Ok(false);
    }
    let whose: String = sqlx::query_scalar("SELECT principal_id FROM service_asks WHERE ask_id = ?")
        .bind(id)
        .fetch_one(&mut *conn)
        .await?;
    let mut to = owners(store, conn).await?;
    if !to.contains(&whose) {
        to.push(whose);
    }
    for reader in to {
        let over = Notice::Over { key: key_of(id) };
        spending::tell(store, conn, &reader, &over).await?;
    }
    Ok(true)
}

async fn close_each(store: &AccessStore, conn: &mut SqliteConnection, ids: Vec<String>) -> Sql<()> {
    for id in ids {
        close(store, conn, &id, "over", None).await?;
    }
    Ok(())
}

pub(super) async fn close_all_of(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
) -> Sql<()> {
    let ids = sqlx::query_scalar(
        "SELECT ask_id FROM service_asks WHERE state = 'waiting' AND principal_id = ?",
    )
    .bind(who)
    .fetch_all(&mut *conn)
    .await?;
    close_each(store, conn, ids).await
}

/// There is no key to do them with.
pub(super) async fn close_uses(store: &AccessStore, conn: &mut SqliteConnection) -> Sql<()> {
    let ids = sqlx::query_scalar(
        "SELECT ask_id FROM service_asks WHERE state = 'waiting' AND kind = 'use'",
    )
    .fetch_all(&mut *conn)
    .await?;
    close_each(store, conn, ids).await
}

/// `subject` was given something with `ask` in view.
pub(super) async fn given(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    ctx: &AccessCtx,
    ask: &str,
    subject: &str,
) -> Sql<()> {
    let Some(ask) = find(conn, ask).await? else {
        return Ok(());
    };
    if ask.kind == "access" && subject_of(&ask.whose()).1 == subject {
        close(store, conn, &ask.ask_id, "done", Some(ctx)).await?;
    }
    Ok(())
}

// ─── asking ─────────────────────────────────────────────────────────────────

pub(super) enum Asked {
    Waiting,
    /// Not taken, and why.
    Not(String),
}

const TOO_MANY: &str = "Too many questions of yours wait for an answer already.";

async fn open_of(conn: &mut SqliteConnection, whose: &For) -> Sql<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM service_asks WHERE state = 'waiting' AND ends_at > ? \
           AND principal_id = ? AND agent_id IS ?",
    )
    .bind(now_ms())
    .bind(&whose.who)
    .bind(whose.agent.as_ref().map(|a| &a.id))
    .fetch_one(conn)
    .await
}

async fn insert(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    ask: &Ask,
    digest: &str,
) -> Sql<Head> {
    sqlx::query(
        "INSERT INTO service_asks (ask_id, service, kind, principal_id, agent_id, agent_name, \
           repo, level, reason, method, path, content_type, body, action, words, deletes, \
           digest, asked_at, ends_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&ask.ask_id)
    .bind(GITHUB)
    .bind(&ask.kind)
    .bind(&ask.principal_id)
    .bind(&ask.agent_id)
    .bind(&ask.agent_name)
    .bind(&ask.repo)
    .bind(&ask.level)
    .bind(&ask.reason)
    .bind(&ask.method)
    .bind(&ask.path)
    .bind(ask.body.as_ref().map(|_| "application/json"))
    .bind(&ask.body)
    .bind(&ask.action)
    .bind(&ask.words)
    .bind(ask.deletes)
    .bind(digest)
    .bind(ask.asked_at)
    .bind(ask.ends_at)
    .execute(&mut *conn)
    .await?;
    let mut ev = by_run(
        "service.asked",
        &ask.whose(),
        ask.repo.as_deref(),
        json!({ "kind": ask.kind, "request": ask.ask_id }),
    );
    ev = match &ask.level {
        Some(level) => ev.detail(json!({ "level": level })),
        None => ev.detail(json!({
            "action": ask.words, "method": ask.method, "path": ask.path,
        })),
    };
    let head = store.chain().append(conn, &ev).await;
    head.map_err(|e| sqlx::Error::Protocol(e.to_string()))
}

fn blank(whose: &For, kind: &str) -> Ask {
    let now = now_ms();
    Ask {
        ask_id: uuid::Uuid::new_v4().to_string(),
        kind: kind.into(),
        principal_id: whose.who.clone(),
        agent_id: whose.agent.as_ref().map(|a| a.id.clone()),
        agent_name: whose.agent.as_ref().map(|a| plain(&a.name, 80)),
        repo: None,
        level: None,
        reason: String::new(),
        method: None,
        path: None,
        body: None,
        action: None,
        words: String::new(),
        deletes: false,
        asked_at: now,
        ends_at: now + STANDS,
        state: "waiting".into(),
        answered_by: None,
        answered_at: None,
        status: None,
        answer_type: None,
        answer: None,
    }
}

/// Somebody, or an agent, wants to have access.
pub(super) async fn for_access(
    store: &AccessStore,
    whose: &For,
    args: &Value,
) -> Result<Asked, AccessError> {
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let level = level_arg(args)?;
    let repo = match &args["repo"] {
        Value::Null => None,
        v => Some(
            v.as_str()
                .and_then(words::repo_name)
                .ok_or_else(|| invalid("A project on GitHub is written as owner/name."))?,
        ),
    };
    let mut ask = blank(whose, "access");
    ask.level = Some(level.as_str().into());
    ask.reason = plain(args["reason"].as_str().unwrap_or_default(), REASON_MAX);
    ask.repo = repo;
    let low = ask.repo.as_deref().unwrap_or_default().to_lowercase();
    let digest = digest(whose, &[b"access", level.as_str().as_bytes(), low.as_bytes()]);

    let rt = store.services();
    let _one = rt.one.lock().await;
    let mut conn = acquire(store).await?;
    let mut tx = begin(&mut conn).await?;
    let seat = whose.agent.as_ref().map(|a| a.id.as_str());
    let has = right(store, &mut tx, &whose.who, seat).await.map_err(bad)?;
    if has.stopped {
        return Ok(Asked::Not(why_not(&has, whose, None)));
    }
    if has.level_in(ask.repo.as_deref()) >= Some(level) {
        let has = if whose.agent.is_some() { "has" } else { "have" };
        return Ok(Asked::Not(format!(
            "{} {has} this access already.",
            speaker(whose)
        )));
    }
    if let Some(before) = same(&mut tx, &whose.who, &digest).await.map_err(bad)? {
        return Ok(if before.state == "denied" {
            Asked::Not("This was asked for in the last day, and the answer was no.".into())
        } else {
            Asked::Waiting
        });
    }
    if open_of(&mut tx, whose).await.map_err(bad)? >= OPEN_EACH {
        return Ok(Asked::Not(TOO_MANY.into()));
    }
    let head = insert(store, &mut tx, &ask, &digest).await.map_err(bad)?;
    let to = announce(store, &mut tx, &ask).await.map_err(bad)?;
    tx.commit().await.map_err(bad)?;
    store.chain().committed(head);
    drop(conn);
    ring(&to);
    rt.bump();
    count(store, whose, Count::Asked).await;
    Ok(Asked::Waiting)
}

/// What became of a change.
pub(super) enum Became {
    /// Nobody was asked, or needs to be any more: it can be sent.
    Free,
    /// The question with this id was allowed, and this is what GitHub said.
    /// Whoever passes it on says so with [`told`].
    Said(String, Reply),
    Waits,
    Denied,
    /// It was being sent when something broke off. With the question it was.
    Unknown(Option<String>),
    Not(String),
}

/// Before a change is sent straight away: whether it was asked about before.
pub(super) async fn before_sending(
    store: &AccessStore,
    whose: &For,
    digest: &str,
) -> Sql<Became> {
    let found = {
        let mut conn = store.pool().acquire().await?;
        same(&mut conn, &whose.who, digest).await?
    };
    let Some(ask) = found else {
        return Ok(Became::Free);
    };
    match ask.state.as_str() {
        "waiting" => {
            let _one = store.services().one.lock().await;
            let mut conn = store.pool().acquire().await?;
            if close(store, &mut conn, &ask.ask_id, "over", None).await? {
                store.services().bump();
                return Ok(Became::Free);
            }
        }
        // It may be done now, whatever was said then.
        "denied" => return Ok(Became::Free),
        _ => {}
    }
    hold(store, &ask.ask_id).await
}

/// Ask, or go on waiting for the answer to the same question.
pub(super) async fn wait(
    store: &AccessStore,
    whose: &For,
    digest: &str,
    wish: Wish,
    act: &words::Act,
) -> Sql<Became> {
    let rt = store.services();
    let look = async {
        let mut conn = store.pool().acquire().await?;
        same(&mut conn, &whose.who, digest).await
    };
    if let Some(ask) = look.await? {
        return hold(store, &ask.ask_id).await;
    }
    let Some(change) = &act.change else {
        return Ok(Became::Free);
    };
    let mut ask = blank(whose, "use");
    ask.repo = act.repo.clone();
    ask.action = Some(change.action.into());
    ask.words = change.words.clone();
    ask.deletes = change.deletes;
    let (wish, words) = super::gateway::made_clear(store, wish, change).await;
    if let Some(words) = words {
        ask.words = words;
    }
    ask.method = Some(wish.method.to_string());
    ask.path = Some(wish.path.clone());
    ask.body = (!wish.body.is_empty()).then(|| wish.body.to_vec());
    let id = {
        let _one = rt.one.lock().await;
        let mut conn = store.pool().acquire().await?;
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(ask) = same(&mut tx, &whose.who, digest).await? {
            ask.ask_id
        } else if open_of(&mut tx, whose).await? >= OPEN_EACH {
            return Ok(Became::Not(TOO_MANY.into()));
        } else {
            let head = insert(store, &mut tx, &ask, digest).await?;
            let to = announce(store, &mut tx, &ask).await?;
            tx.commit().await?;
            store.chain().committed(head);
            ring(&to);
            rt.bump();
            count(store, whose, Count::Asked).await;
            ask.ask_id
        }
    };
    hold(store, &id).await
}

/// Whoever asked is still there to hear what came of it. The same request is
/// a new one after this; before it, it never is.
pub(super) async fn told(store: &AccessStore, id: &str) {
    let done = sqlx::query("UPDATE service_asks SET told_at = ? WHERE ask_id = ?")
        .bind(now_ms())
        .bind(id)
        .execute(store.pool())
        .await;
    if let Err(e) = done {
        tracing::warn!("services: {e}");
    }
}

/// Until there is an answer, or for as long as a program stays on the line.
async fn hold(store: &AccessStore, id: &str) -> Sql<Became> {
    let mut changes = store.services().changes();
    let until = tokio::time::Instant::now() + hold_for();
    loop {
        changes.borrow_and_update();
        let mut conn = store.pool().acquire().await?;
        let Some(ask) = find(&mut conn, id).await? else {
            return Ok(Became::Not("This isn't waited for any more.".into()));
        };
        let became = match ask.state.as_str() {
            "waiting" | "sending" => None,
            "denied" => Some(Became::Denied),
            "over" => Some(Became::Not(
                "This isn't waited for any more. Send it again if it is still wanted.".into(),
            )),
            "unknown" => Some(Became::Unknown(Some(ask.ask_id))),
            _ => Some(Became::Said(ask.ask_id, Reply {
                status: ask.status.unwrap_or(502) as u16,
                content_type: ask.answer_type,
                body: ask.answer.unwrap_or_default().into(),
                ..Default::default()
            })),
        };
        if let Some(became) = became {
            return Ok(became);
        }
        drop(conn);
        if tokio::time::timeout_at(until, changes.changed()).await.is_err() {
            return Ok(Became::Waits);
        }
    }
}

#[cfg(not(test))]
fn hold_for() -> Duration {
    HOLD
}

/// Nobody answers in a test unless it says so.
#[cfg(test)]
fn hold_for() -> Duration {
    HOLD / 100
}

// ─── answering ──────────────────────────────────────────────────────────────

pub(super) async fn answer(
    store: &AccessStore,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<(), AccessError> {
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let id = args["id"].as_str().ok_or_else(|| invalid("`id` is required"))?;
    let me = ctx.principal_id.to_string();
    let rt = store.services();
    let no = |code, message: &str| Err(AccessError::new(code, message));

    let one = rt.one.lock().await;
    let mut conn = acquire(store).await?;
    let mut tx = begin(&mut conn).await?;
    let Some(ask) = find(&mut tx, id).await.map_err(bad)? else {
        return no(Code::NotFound, "There is no such request.");
    };
    if !may_answer(store, &mut tx, &me, &ask).await.map_err(bad)? {
        return if ask.principal_id == me {
            no(Code::Forbidden, "This is for the owner to answer.")
        } else {
            no(Code::NotFound, "There is no such request.")
        };
    }
    if ask.state != "waiting" {
        return no(Code::Conflict, "This request has already been answered.");
    }
    if ask.ends_at <= now_ms() {
        return no(Code::Expired, "Nobody waits for this any more.");
    }
    let said = args["answer"].as_str().unwrap_or_default();
    let name = match &ask.agent_name {
        Some(name) if !name.is_empty() => name.clone(),
        _ => username(store, &mut tx, &ask.principal_id)
            .await
            .map_err(bad)?
            .unwrap_or_default(),
    };
    let ev = Event::by("service.answered", ctx)
        .subject_principal(&ask.principal_id)
        .target(name)
        .detail(json!({
            "service": GITHUB, "kind": ask.kind, "request": ask.ask_id, "answer": said,
            "repo": ask.repo,
        }));
    let ev = match &ask.level {
        Some(level) => ev.detail(json!({ "level": level })),
        None => ev.detail(json!({ "action": ask.words })),
    };
    match (said, ask.kind.as_str()) {
        ("deny", _) => {
            close(store, &mut tx, id, "denied", Some(ctx))
                .await
                .map_err(bad)?;
            commit(store, tx, &[&ev]).await?;
            rt.bump();
            count(store, &ask.whose(), Count::Refused).await;
            return Ok(());
        }
        ("give", "access") => {
            let (scope, subject) = subject_of(&ask.whose());
            let grant = would(&mut tx, &ask).await.map_err(bad)?;
            let given = put(store, &mut tx, ctx, scope, &subject, &grant).await?;
            close(store, &mut tx, id, "done", Some(ctx))
                .await
                .map_err(bad)?;
            commit(store, tx, &[&given, &ev]).await?;
            rt.bump();
            return Ok(());
        }
        ("once" | "always", "use") => {}
        _ => return Err(invalid("`answer` must be once, always, deny or give")),
    }

    // Allowed. What it was allowed for still has to be so.
    let whose = ask.whose();
    if said == "always" {
        if !may_always(store, &mut tx, &me, &ask).await.map_err(bad)? {
            return no(
                Code::Forbidden,
                "Only the owner can let an agent do this without asking.",
            );
        }
        let (scope, subject) = subject_of(&whose);
        sqlx::query(
            "INSERT INTO service_always (service, scope, subject_id, repo, action, given_at, \
               given_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .bind(GITHUB)
        .bind(scope)
        .bind(subject)
        .bind(ask.repo.as_deref().unwrap_or_default().to_lowercase())
        .bind(&ask.action)
        .bind(now_ms())
        .bind(&me)
        .execute(&mut *tx)
        .await
        .map_err(bad)?;
    }
    let right = right(store, &mut tx, &whose.who, ask.agent_id.as_deref())
        .await
        .map_err(bad)?;
    if right.level_in(ask.repo.as_deref()) < Some(Level::Ask) {
        return no(
            Code::Conflict,
            "Whoever asked may not do this any more, so nothing was sent.",
        );
    }
    let on = connected(store).await.map_err(bad)?;
    let (Some(on), Some(home), Some(wish)) = (on, rt.home.get(), ask.wish()) else {
        return Err(not_connected());
    };
    let key = rt.key(&on.key_id).await.map_err(AccessError::internal)?;
    let upstream = home.upstream.clone();
    close(store, &mut tx, id, "sending", Some(ctx))
        .await
        .map_err(bad)?;
    let used = by_run(
        "service.used",
        &whose,
        ask.repo.as_deref(),
        json!({
            "action": ask.words, "method": ask.method, "path": ask.path, "request": ask.ask_id,
        }),
    );
    commit(store, tx, &[&ev, &used]).await?;
    drop(conn);
    drop(one);
    rt.bump();
    count(store, &whose, Count::Used).await;

    // It goes out whatever becomes of whoever answered.
    let sent = tokio::spawn({
        let (store, id) = (store.clone(), id.to_string());
        async move {
            let reply = upstream.send(&key, wish).await;
            if let Some(state) = reply.shows() {
                key_is(&store, &on.key_id, state).await;
            }
            if let Err(e) = came_of_it(&store, &id, reply).await {
                tracing::error!("services: what GitHub said couldn't be saved: {e}");
            }
            store.services().bump();
        }
    });
    let _ = tokio::time::timeout(SEE, sent).await;
    Ok(())
}

async fn came_of_it(store: &AccessStore, id: &str, reply: super::gateway::Sent) -> Sql<()> {
    let (state, reply) = match reply.into_reply() {
        Some(reply) => ("done", reply),
        None => ("unknown", Reply::default()),
    };
    let body = if reply.body.len() <= ANSWER_KEPT {
        reply.body.to_vec()
    } else {
        br#"{"message":"It was done. GitHub's answer was too long to keep."}"#.to_vec()
    };
    sqlx::query(
        "UPDATE service_asks SET state = ?, status = ?, answer_type = ?, answer = ? \
         WHERE ask_id = ?",
    )
    .bind(state)
    .bind((state == "done").then_some(i64::from(reply.status)))
    .bind(&reply.content_type)
    .bind(body)
    .bind(id)
    .execute(store.pool())
    .await?;
    Ok(())
}

/// What a yes to a wish for access gives: what was asked for beside what is
/// there already.
async fn would(conn: &mut SqliteConnection, ask: &Ask) -> Sql<Grant> {
    let asked = ask.level.as_deref().and_then(Level::parse);
    let asked = asked.unwrap_or(Level::Look);
    let repo = ask.repo.as_ref().map(|r| BTreeSet::from([r.to_lowercase()]));
    let (scope, subject) = subject_of(&ask.whose());
    Ok(match grant_of(conn, scope, &subject).await? {
        None => Grant {
            level: asked,
            repos: repo,
            ask_deletes: false,
            ends_at: None,
        },
        Some(has) => Grant {
            level: has.level.max(asked),
            repos: match (has.repos, repo) {
                (Some(has), Some(repo)) => Some(&has | &repo),
                _ => None,
            },
            ..has
        },
    })
}

// ─── showing ────────────────────────────────────────────────────────────────

/// Text with nothing hidden in it: what changes how the rest looks is written
/// out.
fn unhidden(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if words::is_unseen(c) || (c.is_control() && !matches!(c, '\n' | '\t')) {
            out.push_str(&c.escape_unicode().to_string());
        } else {
            out.push(c);
        }
    }
    out
}

async fn shown(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    ask: &Ask,
    reader: &str,
    whole: bool,
) -> Sql<Value> {
    let waits = ask.state == "waiting" && ask.ends_at > now_ms();
    let person = username(store, conn, &ask.principal_id)
        .await?
        .unwrap_or_default();
    let by = match &ask.answered_by {
        Some(by) => username(store, conn, by).await?,
        None => None,
    };
    let theirs = right(store, conn, &ask.principal_id, None).await?;
    let mut v = json!({
        "id": ask.ask_id,
        "kind": ask.kind,
        "person_id": ask.principal_id,
        "person_name": person,
        "agent_id": ask.agent_id.as_ref().map(|a| format!("{}/{a}", ask.principal_id)),
        "agent_name": ask.agent_name,
        "repo": ask.repo,
        "level": ask.level,
        "reason": ask.reason,
        "words": ask.words,
        "deletes": ask.deletes,
        "asked_at": ask.asked_at,
        "ends_at": ask.ends_at,
        "state": if ask.state == "waiting" && !waits { "over" } else { &ask.state },
        "answered_by": by,
        "answered_at": ask.answered_at,
        "status": ask.status,
        "person_level": theirs.level_in(ask.repo.as_deref()).map(Level::as_str),
        "can_answer": waits && may_answer(store, conn, reader, ask).await?,
        "can_always": waits && may_always(store, conn, reader, ask).await?,
        "always_words": ask.action.as_deref().map(words::of_action),
    });
    if ask.kind == "access" && waits {
        v["would"] = as_json(&would(conn, ask).await?);
    }
    if whole {
        v["method"] = json!(ask.method);
        v["path"] = json!(ask.path);
        v["body"] = json!(ask.body.as_ref().map(|b| {
            match serde_json::from_slice::<Value>(b) {
                Ok(v) => unhidden(&serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(_) => unhidden(&String::from_utf8_lossy(b)),
            }
        }));
        // Only its message: the rest is for whoever asked.
        let said = ask.answer.as_deref().unwrap_or_default();
        let said: Value = serde_json::from_slice(said).unwrap_or_default();
        v["answer_text"] = json!(said["message"].as_str().map(|m| plain(m, 300)));
    }
    Ok(v)
}

pub(super) async fn one(
    store: &AccessStore,
    ctx: &AccessCtx,
    id: &str,
) -> Result<Value, AccessError> {
    let me = ctx.principal_id.to_string();
    let bad = |e: sqlx::Error| AccessError::internal(e);
    let mut conn = acquire(store).await?;
    let gone = || AccessError::new(Code::NotFound, "There is no such request.");
    let ask = find(&mut conn, id).await.map_err(bad)?.ok_or_else(gone)?;
    if ask.principal_id != me && !may_answer(store, &mut conn, &me, &ask).await.map_err(bad)? {
        return Err(gone());
    }
    shown(store, &mut conn, &ask, &me, true).await.map_err(bad)
}

/// Those that wait and those of the last day: a person's own, and for the
/// owner everybody's.
pub(super) async fn all(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    me: &str,
    can_manage: bool,
) -> Sql<Vec<Value>> {
    let asks: Vec<Ask> = sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM service_asks WHERE (?1 OR principal_id = ?2) AND asked_at > ?3 \
         ORDER BY state = 'waiting' DESC, asked_at DESC LIMIT 100"
    ))
    .bind(can_manage)
    .bind(me)
    .bind(now_ms() - 2 * STANDS)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::new();
    for ask in asks {
        out.push(shown(store, conn, &ask, me, false).await?);
    }
    Ok(out)
}
