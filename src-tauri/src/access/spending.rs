//! Spending, on the side that has the store: what was spent, the limits, and
//! the requests to go past them. `server::shared::spending` is the other
//! side, in the processes that run engines; [`handle`] is where they meet.
//!
//! * **Whose.** `who` always comes from the connection a [`Batch`] arrived
//!   on: a person's part of a server speaks for that person only, and an
//!   agent is always `<that person>/<seat>`. Nothing in a batch can set a
//!   limit or answer a request.
//! * **Who may change limits.** The owner: on a server with accounts an
//!   administrator, otherwise the one person there is, and in both cases at
//!   admin strength ([`authorize`]).
//! * **Shares.** A turn that starts sets aside part of what is left, so that
//!   turns running at once can't each spend all of it. Shares are only in
//!   memory: they end with the run, with its process ([`Runtime::gone`]), and
//!   when that process hasn't been heard from for [`QUIET`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};
use tokio::sync::watch;

use super::audit::Event;
use super::devices::audit_err;
use super::rpc::Env;
use super::store::{AccessStore, StoreTier};
use super::{AccessCtx, AccessError, Code};
use crate::db::PaDb;
use crate::server::push::{self, PushEvent, PushKind};
use crate::server::shared::spending::{
    self as shared, month_of, Amount, Answer, Batch, Billing, Cost, Notice, Outcome, Say, Spending,
};

const DOLLAR: i64 = 1_000_000;
const CENT: i64 = DOLLAR / 100;
/// No amount anybody types or an engine reports is above this.
const MAX_USD: f64 = 1_000_000.0;
/// Shares of a process that hasn't been heard from this long are let go.
pub const QUIET: Duration = Duration::from_secs(180);
/// Notices kept for one place that doesn't fetch them.
const NOTICES_KEPT: i64 = 50;
/// An agent that hasn't run for this long isn't listed, unless it has a limit
/// of its own.
const LISTED_FOR_MS: i64 = 92 * 24 * 60 * 60 * 1000;

const PERSON: &str = "person";
const AGENT: &str = "agent";

type Sql<T> = Result<T, sqlx::Error>;

/// Where a person's notifications are kept. The desktop app and its daemon
/// each have their own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reader {
    Server,
    Desktop,
}

impl Reader {
    const fn as_str(self) -> &'static str {
        match self {
            Reader::Server => "server",
            Reader::Desktop => "desktop",
        }
    }
}

// ─── in memory ──────────────────────────────────────────────────────────────

struct Share {
    from: String,
    agent: Option<String>,
    /// `None`: no limit applied when it started.
    amount: Option<i64>,
}

struct Seen {
    at: Instant,
    told: u64,
}

#[derive(Default)]
struct Live {
    /// By person and run.
    shares: HashMap<(String, String), Share>,
    /// By person and process.
    seen: HashMap<(String, String), Seen>,
}

/// The part of spending that isn't in the database.
pub struct Runtime {
    one: tokio::sync::Mutex<()>,
    live: Mutex<Live>,
    changed: watch::Sender<u64>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            one: tokio::sync::Mutex::new(()),
            live: Mutex::default(),
            changed: watch::channel(0).0,
        }
    }
}

impl Runtime {
    fn live(&self) -> std::sync::MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Something here changed: whoever watches looks again.
    pub fn bump(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    /// Moves when an amount, a limit or a request changed.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// A process ended: nothing it started is still running.
    pub fn gone(&self, who: &str, from: &str) {
        let freed = {
            let mut live = self.live();
            live.seen.remove(&(who.to_string(), from.to_string()));
            let before = live.shares.len();
            live.shares.retain(|(w, _), s| w != who || s.from != from);
            live.shares.len() != before
        };
        if freed {
            self.bump();
        }
    }

    fn heard(&self, who: &str, from: &str) {
        let mut live = self.live();
        let version = *self.changed.borrow();
        live.seen
            .entry((who.to_string(), from.to_string()))
            .and_modify(|s| s.at = Instant::now())
            .or_insert(Seen {
                at: Instant::now(),
                told: version,
            });
        live.seen.retain(|_, s| s.at.elapsed() < QUIET);
        let Live { shares, seen } = &mut *live;
        shares.retain(|(w, _), s| seen.contains_key(&(w.clone(), s.from.clone())));
    }

    /// Whether anything changed since `from` was last told.
    fn news(&self, who: &str, from: &str) -> bool {
        let version = *self.changed.borrow();
        match self
            .live()
            .seen
            .get_mut(&(who.to_string(), from.to_string()))
        {
            Some(s) => std::mem::replace(&mut s.told, version) != version,
            None => false,
        }
    }

    /// What other runs of this person, or of this agent, have set aside.
    fn set_aside(&self, who: &str, run: &str, agent: Option<&str>) -> i64 {
        self.live()
            .shares
            .iter()
            .filter(|((w, r), s)| {
                w == who && r != run && (agent.is_none() || s.agent.as_deref() == agent)
            })
            .filter_map(|(_, s)| s.amount)
            .sum()
    }
}

// ─── amounts ────────────────────────────────────────────────────────────────

fn micros(usd: f64) -> Option<i64> {
    (usd.is_finite() && (0.0..=MAX_USD).contains(&usd))
        .then(|| (usd * DOLLAR as f64).round() as i64)
}

fn usd(amount: i64) -> f64 {
    amount as f64 / DOLLAR as f64
}

fn dollars(amount: i64) -> String {
    format!("${:.2}", usd(amount))
}

/// The start of a month here, and of the one after, in Unix ms.
fn bounds(month: &str) -> Option<(i64, i64)> {
    use chrono::{Local, NaiveDate, TimeZone};
    let (y, m) = month.split_once('-')?;
    if y.len() != 4 || m.len() != 2 {
        return None;
    }
    let (y, m): (i32, u32) = (y.parse().ok()?, m.parse().ok()?);
    let start = |y, m| {
        let day = NaiveDate::from_ymd_opt(y, m, 1)?;
        // Where the clock skips midnight, the first hour there is.
        (0..4).find_map(|h| {
            Local
                .from_local_datetime(&day.and_hms_opt(h, 0, 0)?)
                .earliest()
                .map(|t| t.timestamp_millis())
        })
    };
    let next = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    Some((start(y, m)?, start(next.0, next.1)?))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

// ─── reading the store ──────────────────────────────────────────────────────

/// How one person or agent stands in a month.
#[derive(Debug, Clone, Default, PartialEq)]
struct Stand {
    spent: i64,
    unpriced: i64,
    limit: Option<i64>,
    source: Option<&'static str>,
    extra: i64,
}

impl Stand {
    fn allowed(&self) -> Option<i64> {
        self.limit.map(|l| l.saturating_add(self.extra))
    }

    fn state(&self) -> &'static str {
        match self.allowed() {
            // The last cent is too little to start anything with.
            Some(a) if a - self.spent < CENT => "reached",
            Some(a) if self.spent as i128 * 5 >= a as i128 * 4 => "near",
            _ => "ok",
        }
    }
}

async fn limit_of(
    conn: &mut SqliteConnection,
    scope: &str,
    subject: &str,
) -> Sql<(Option<i64>, Option<&'static str>)> {
    let rows: Vec<(String, Option<i64>)> = sqlx::query_as(
        "SELECT subject_id, amount FROM spending_limits WHERE scope = ? AND subject_id IN (?, '')",
    )
    .bind(scope)
    .bind(subject)
    .fetch_all(conn)
    .await?;
    let find = |id: &str| rows.iter().find(|(s, _)| s == id).map(|(_, a)| *a);
    Ok(match (find(subject), find("")) {
        (Some(own), _) => (own, Some("own")),
        (None, Some(Some(all))) => (Some(all), Some("default")),
        _ => (None, None),
    })
}

/// Whether nothing can be spent for this person: their account is off.
async fn is_off(store: &AccessStore, conn: &mut SqliteConnection, who: &str) -> Sql<bool> {
    if store.meta().tier == StoreTier::T0 {
        return Ok(false);
    }
    let on: Option<bool> =
        sqlx::query_scalar("SELECT disabled_at IS NULL FROM accounts WHERE principal_id = ?")
            .bind(who)
            .fetch_optional(conn)
            .await?;
    Ok(on == Some(false))
}

/// Where somebody whose account is off stands: their limit counts as zero, and
/// their agents' too. The limits that were set stay stored.
const ENDED: &str = "ended";

async fn stand(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    scope: &str,
    subject: &str,
    month: &str,
) -> Sql<Stand> {
    let column = if scope == AGENT {
        "agent_id"
    } else {
        "principal_id"
    };
    let (spent, unpriced): (i64, i64) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(amount), 0), COUNT(*) - COUNT(amount) FROM spending_runs \
         WHERE {column} = ? AND month = ? AND billing <> 'own_sign_in'"
    ))
    .bind(subject)
    .bind(month)
    .fetch_one(&mut *conn)
    .await?;
    let who = subject.split('/').next().unwrap_or(subject);
    if is_off(store, conn, who).await? {
        return Ok(Stand {
            spent,
            unpriced,
            limit: Some(0),
            source: Some(ENDED),
            extra: 0,
        });
    }
    let extra: Option<i64> = sqlx::query_scalar(
        "SELECT extra FROM spending_months WHERE scope = ? AND subject_id = ? AND month = ?",
    )
    .bind(scope)
    .bind(subject)
    .bind(month)
    .fetch_optional(&mut *conn)
    .await?;
    let (limit, source) = limit_of(conn, scope, subject).await?;
    Ok(Stand {
        spent,
        unpriced,
        limit,
        source,
        extra: extra.unwrap_or(0),
    })
}

/// Everybody who may change limits.
async fn owners(store: &AccessStore, conn: &mut SqliteConnection) -> Sql<Vec<String>> {
    match store.meta().owner_principal_id {
        Some(id) => Ok(vec![id.to_string()]),
        None => {
            sqlx::query_scalar(
                "SELECT principal_id FROM accounts \
                 WHERE is_admin = 1 AND disabled_at IS NULL ORDER BY principal_id",
            )
            .fetch_all(conn)
            .await
        }
    }
}

/// `None` where there is only one person.
async fn username(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
) -> Sql<Option<String>> {
    if store.meta().tier == StoreTier::T0 {
        return Ok(None);
    }
    sqlx::query_scalar("SELECT username FROM accounts WHERE principal_id = ?")
        .bind(who)
        .fetch_optional(conn)
        .await
}

async fn agent_name(conn: &mut SqliteConnection, agent: &str) -> Sql<Option<String>> {
    sqlx::query_scalar(
        "SELECT agent_name FROM spending_runs WHERE agent_id = ? AND agent_name IS NOT NULL \
         ORDER BY at_ms DESC LIMIT 1",
    )
    .bind(agent)
    .fetch_optional(conn)
    .await
}

/// Whether any limit can apply to this person or their agents.
async fn limited(store: &AccessStore, conn: &mut SqliteConnection, who: &str) -> Sql<bool> {
    if is_off(store, conn, who).await? || limit_of(conn, PERSON, who).await?.0.is_some() {
        return Ok(true);
    }
    let agents: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM spending_limits WHERE scope = 'agent' AND amount IS NOT NULL \
         AND (subject_id = '' OR substr(subject_id, 1, ?) = ?)",
    )
    .bind(who.len() as i64 + 1)
    .bind(format!("{who}/"))
    .fetch_one(conn)
    .await?;
    Ok(agents > 0)
}

// ─── notices ────────────────────────────────────────────────────────────────

fn request_key(id: &str) -> String {
    format!("spending-request:{id}")
}

/// Keep `notice` for `to`, and wake their phone if `push` names something.
async fn tell(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    to: &str,
    notice: &Notice,
) -> Sql<()> {
    let text = serde_json::to_string(notice).map_err(|e| sqlx::Error::Encode(e.into()))?;
    let readers: &[Reader] = match store.meta().tier {
        StoreTier::T0 => &[Reader::Server, Reader::Desktop],
        StoreTier::T1 => &[Reader::Server],
    };
    for reader in readers {
        sqlx::query(
            "INSERT INTO spending_notices (principal_id, reader, notice, at_ms) VALUES (?, ?, ?, ?)",
        )
        .bind(to)
        .bind(reader.as_str())
        .bind(&text)
        .bind(now_ms())
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "DELETE FROM spending_notices WHERE principal_id = ?1 AND reader = ?2 AND id <= \
             (SELECT id FROM spending_notices WHERE principal_id = ?1 AND reader = ?2 \
              ORDER BY id DESC LIMIT 1 OFFSET ?3)",
        )
        .bind(to)
        .bind(reader.as_str())
        .bind(NOTICES_KEPT)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

fn ring(to: &str, what: &str) {
    if let Ok(principal) = to.parse() {
        push::emit(PushEvent::new(
            Some(principal),
            PushKind::Spending,
            format!("spend:{what}"),
        ));
    }
}

/// The subject at the head of a sentence, for `reader`.
fn subject_name(scope: &str, who: &str, name: &str, reader: &str) -> String {
    if scope == PERSON && who == reader {
        "You".to_string()
    } else {
        name.to_string()
    }
}

// ─── what the engines say ───────────────────────────────────────────────────

fn text_ok(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control)
}

fn agent_ok(agent: Option<&shared::Agent>) -> bool {
    agent.is_none_or(|a| text_ok(&a.id, 128) && a.name.len() <= 512)
}

fn agent_subject(who: &str, agent: Option<&shared::Agent>) -> Option<String> {
    agent.map(|a| format!("{who}/{}", a.id))
}

/// Take in what one process of `who`'s said, and answer it. A message that
/// isn't in the outcome wasn't dealt with and has to come again.
pub async fn handle(
    store: &AccessStore,
    who: &str,
    reader: Reader,
    batch: &Batch,
) -> Result<Outcome, AccessError> {
    let rt = store.spending().clone();
    let from = batch.from.as_str();
    if !text_ok(from, 64) {
        return Err(AccessError::new(Code::InvalidRequest, "`from` is required"));
    }
    let _one = rt.one.lock().await;
    rt.heard(who, from);
    let mut out = Outcome::default();
    for m in &batch.messages {
        let answer = match &m.say {
            Say::Cost(c) => cost(store, who, c).await.map(|changed| {
                if changed {
                    rt.bump();
                }
                None
            }),
            Say::Reserve {
                run,
                session,
                agent,
                look_only,
            } => reserve(store, who, from, run, session, agent.as_ref(), *look_only)
                .await
                .map(Some),
            Say::Release { run } => {
                let share = rt.live().shares.remove(&(who.to_string(), run.clone()));
                if share.is_some_and(|s| s.amount.is_some()) {
                    rt.bump();
                }
                Ok(None)
            }
        };
        match answer {
            Ok(answer) => out.done.push((m.id, answer)),
            Err(e) => {
                tracing::warn!("spending: {e}");
                break;
            }
        }
    }
    let rest = async {
        let mut conn = store.pool().acquire().await?;
        sqlx::query(
            "DELETE FROM spending_notices WHERE principal_id = ? AND reader = ? AND id <= ?",
        )
        .bind(who)
        .bind(reader.as_str())
        .bind(batch.shown)
        .execute(&mut *conn)
        .await?;
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT id, notice FROM spending_notices WHERE principal_id = ? AND reader = ? \
             ORDER BY id",
        )
        .bind(who)
        .bind(reader.as_str())
        .fetch_all(&mut *conn)
        .await?;
        Sql::Ok((rows, limited(store, &mut conn, who).await?))
    };
    match rest.await {
        Ok((rows, any)) => {
            out.notices = rows
                .into_iter()
                .filter_map(|(id, n)| Some((id, serde_json::from_str(&n).ok()?)))
                .collect();
            out.limited = Some(any);
        }
        Err(e) => tracing::warn!("spending: {e}"),
    }
    out.changed = rt.news(who, from);
    Ok(out)
}

/// Add what a run cost. `false`: it said nothing new.
async fn cost(store: &AccessStore, who: &str, c: &Cost) -> Sql<bool> {
    let usage = match &c.amount {
        Amount::NotKnown { usage: Some(u) } => Some(u.to_string()),
        _ => None,
    };
    let meter_ok = match &c.amount {
        Amount::Total { meter, usd, before } => {
            text_ok(meter, 256)
                && micros(*usd).is_some()
                && before.is_none_or(|b| micros(b).is_some())
        }
        Amount::NotKnown { .. } => true,
    };
    if !meter_ok
        || !agent_ok(c.agent.as_ref())
        || ![&c.run, &c.session].iter().all(|s| text_ok(s, 256))
        || ![&c.engine, &c.provider].iter().all(|s| text_ok(s, 64))
        || usage.as_ref().is_some_and(|u| u.len() > 4096)
    {
        tracing::warn!(
            "spending: dropped a cost that makes no sense ({})",
            c.engine
        );
        return Ok(false);
    }
    let now = now_ms();
    // A cost can come late, but not from the future.
    let at = if (now - 400 * 86_400_000..=now + 60_000).contains(&c.at) {
        c.at
    } else {
        now
    };
    let month = month_of(at);
    let agent = agent_subject(who, c.agent.as_ref());

    let mut conn = store.pool().acquire().await?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    // Only known once it had run for a while.
    let mut settled = 0;
    if c.billing != Billing::Unknown {
        sqlx::query(
            "INSERT INTO spending_runs (principal_id, run_id, month, billing, agent_id, \
               agent_name, engine, provider, session_id, amount, basis, usage, at_ms) \
             SELECT principal_id, run_id, month, ?3, agent_id, agent_name, engine, provider, \
               session_id, amount, basis, usage, at_ms FROM spending_runs \
             WHERE principal_id = ?1 AND run_id = ?2 AND billing = 'unknown' \
             ON CONFLICT (principal_id, run_id, month, billing, agent_id) DO UPDATE SET \
               amount = CASE WHEN amount IS NULL AND excluded.amount IS NULL THEN NULL \
                 ELSE COALESCE(amount, 0) + COALESCE(excluded.amount, 0) END, \
               basis = COALESCE(basis, excluded.basis), \
               at_ms = MAX(at_ms, excluded.at_ms)",
        )
        .bind(who)
        .bind(&c.run)
        .bind(c.billing.as_str())
        .execute(&mut *tx)
        .await?;
        settled = sqlx::query(
            "DELETE FROM spending_runs \
             WHERE principal_id = ? AND run_id = ? AND billing = 'unknown'",
        )
        .bind(who)
        .bind(&c.run)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    }

    let added = match &c.amount {
        Amount::NotKnown { .. } => None,
        Amount::Total { meter, usd, before } => {
            let total = micros(*usd).unwrap_or(0);
            match meter_moved(&mut tx, who, c, meter, total, before.and_then(micros)).await? {
                Moved::Stale => return Ok(false),
                Moved::By(0) => {
                    tx.commit().await?;
                    if settled > 0 {
                        warn_if_near(store, &mut conn, who, c, agent.as_deref(), &month).await?;
                    }
                    return Ok(settled > 0);
                }
                Moved::By(n) => Some(n),
                Moved::Unknown => None,
            }
        }
    };
    sqlx::query(
        "INSERT INTO spending_runs (principal_id, run_id, month, billing, agent_id, agent_name, \
           engine, provider, session_id, amount, basis, usage, at_ms) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT (principal_id, run_id, month, billing, agent_id) DO UPDATE SET \
           amount = CASE WHEN amount IS NULL AND excluded.amount IS NULL THEN NULL \
             ELSE COALESCE(amount, 0) + COALESCE(excluded.amount, 0) END, \
           basis = COALESCE(basis, excluded.basis), \
           usage = COALESCE(excluded.usage, usage), \
           agent_name = COALESCE(excluded.agent_name, agent_name), \
           at_ms = MAX(at_ms, excluded.at_ms)",
    )
    .bind(who)
    .bind(&c.run)
    .bind(&month)
    .bind(c.billing.as_str())
    .bind(agent.as_deref().unwrap_or(""))
    .bind(c.agent.as_ref().map(|a| a.name.as_str()))
    .bind(&c.engine)
    .bind(&c.provider)
    .bind(&c.session)
    .bind(added)
    .bind(added.map(|_| "reported"))
    .bind(usage)
    .bind(at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    warn_if_near(store, &mut conn, who, c, agent.as_deref(), &month).await?;
    Ok(true)
}

enum Moved {
    /// Sent before one that was already taken in.
    Stale,
    By(i64),
    /// It had started before anybody counted.
    Unknown,
}

async fn meter_moved(
    conn: &mut SqliteConnection,
    who: &str,
    c: &Cost,
    meter: &str,
    total: i64,
    before: Option<i64>,
) -> Sql<Moved> {
    let last: Option<(i64, i64)> = sqlx::query_as(
        "SELECT total, seq FROM spending_meters WHERE principal_id = ? AND meter = ?",
    )
    .bind(who)
    .bind(meter)
    .fetch_optional(&mut *conn)
    .await?;
    let moved = match (last, before) {
        (Some((_, seq)), _) if c.seq <= seq => return Ok(Moved::Stale),
        (Some((last, _)), _) if total >= last => Moved::By(total - last),
        // It started again from nothing.
        (Some(_), _) => Moved::By(total),
        (None, None) => Moved::Unknown,
        (None, Some(0)) => {
            // A new session in the same place can go on counting from the old
            // one's total ("/clear" in a terminal does). Another engine never
            // does.
            let old: Option<i64> = sqlx::query_scalar(
                "SELECT total FROM spending_meters WHERE principal_id = ?1 AND session_id = ?2 \
                   AND substr(meter, 1, length(?3) + 1) = ?3 || ':' \
                 ORDER BY seq DESC LIMIT 1",
            )
            .bind(who)
            .bind(&c.session)
            .bind(&c.engine)
            .fetch_optional(&mut *conn)
            .await?;
            Moved::By(total - old.filter(|o| *o <= total).unwrap_or(0))
        }
        (None, Some(before)) => Moved::By((total - before).max(0)),
    };
    sqlx::query(
        "INSERT INTO spending_meters (principal_id, meter, session_id, total, seq) \
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (principal_id, meter) DO UPDATE SET \
         session_id = excluded.session_id, total = excluded.total, seq = excluded.seq",
    )
    .bind(who)
    .bind(meter)
    .bind(&c.session)
    .bind(total)
    .bind(c.seq)
    .execute(conn)
    .await?;
    Ok(moved)
}

/// The one warning a month, at 80%.
async fn warn_if_near(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
    c: &Cost,
    agent: Option<&str>,
    month: &str,
) -> Sql<()> {
    if c.billing == Billing::OwnSignIn || month != month_of(now_ms()) {
        return Ok(());
    }
    for (scope, subject) in [(PERSON, Some(who)), (AGENT, agent)] {
        let Some(subject) = subject else { continue };
        let s = stand(store, conn, scope, subject, month).await?;
        let (Some(allowed), "near" | "reached") = (s.allowed(), s.state()) else {
            continue;
        };
        if s.source == Some(ENDED) {
            continue;
        }
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        let first = sqlx::query(
            "INSERT INTO spending_months (scope, subject_id, month, warned_at) \
             VALUES (?, ?, ?, ?) ON CONFLICT (scope, subject_id, month) DO UPDATE SET \
             warned_at = excluded.warned_at WHERE warned_at IS NULL",
        )
        .bind(scope)
        .bind(subject)
        .bind(month)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?
        .rows_affected()
            > 0;
        if !first {
            continue;
        }
        let name = match (&c.agent, scope) {
            (Some(a), AGENT) => a.name.clone(),
            _ => username(store, &mut tx, who).await?.unwrap_or_default(),
        };
        let mut to = owners(store, &mut tx).await?;
        if !to.iter().any(|t| t == who) {
            to.push(who.to_string());
        }
        for reader in &to {
            let subject_is = subject_name(scope, who, &name, reader);
            let you = subject_is == "You";
            let title = match (s.state(), you) {
                ("reached", true) => "You've reached your spending limit".to_string(),
                ("reached", false) => format!("{subject_is} has reached the spending limit"),
                (_, true) => "You've used 80% of your spending limit".to_string(),
                (_, false) => format!("{subject_is} has used 80% of the spending limit"),
            };
            let notice = Notice::Show {
                key: format!("spending-near:{scope}:{subject}:{month}"),
                title,
                body: format!(
                    "{} of {} spent this month. At the limit, new turns wait until more is allowed.",
                    dollars(s.spent),
                    dollars(allowed)
                ),
                action: json!({ "kind": "open.spending" }),
                needs_you: false,
            };
            tell(store, &mut tx, reader, &notice).await?;
        }
        tx.commit().await?;
        for reader in &to {
            ring(reader, "near");
        }
    }
    Ok(())
}

/// Whether a run may start, and with how much. `look_only`: its engine can't
/// be told how much, so nothing is set aside for it.
#[allow(clippy::too_many_arguments)]
async fn reserve(
    store: &AccessStore,
    who: &str,
    from: &str,
    run: &str,
    session: &str,
    agent: Option<&shared::Agent>,
    look_only: bool,
) -> Sql<Answer> {
    if !text_ok(run, 256) || !text_ok(session, 256) || !agent_ok(agent) {
        return Ok(Answer::Wait {
            message: "Ikenga couldn't check the spending limit for this.".into(),
        });
    }
    let rt = store.spending();
    let month = month_of(now_ms());
    let subject = agent_subject(who, agent);
    let mut conn = store.pool().acquire().await?;
    if is_off(store, &mut conn, who).await? {
        // Nobody is asked for more: there is no limit to raise.
        return Ok(Answer::Wait {
            message: "Access to this server has ended for this account, so nothing can be \
                      spent for it."
                .into(),
        });
    }
    let mut share: Option<i64> = None;
    for (scope, id) in [(PERSON, Some(who)), (AGENT, subject.as_deref())] {
        let Some(id) = id else { continue };
        let s = stand(store, &mut conn, scope, id, &month).await?;
        let (Some(allowed), Some(limit)) = (s.allowed(), s.limit) else {
            continue;
        };
        let name = agent.map(|a| a.name.as_str()).unwrap_or_default();
        if s.state() == "reached" {
            let asked = ask(
                store, &mut conn, who, scope, id, name, &month, allowed, limit, s.spent, session,
            )
            .await?;
            let is = if scope == AGENT {
                format!("{name} has reached its spending limit")
            } else {
                "You've reached the spending limit".to_string()
            };
            let next = if asked {
                "The owner has been asked for more. This waits until they answer."
            } else {
                "The owner is keeping the limit. This waits until next month or until more is allowed."
            };
            return Ok(Answer::Wait {
                message: format!("{is} for this month ({}). {next}", dollars(allowed)),
            });
        }
        let others = rt.set_aside(who, run, (scope == AGENT).then_some(id));
        let left = allowed - s.spent - others;
        if left < CENT {
            return Ok(Answer::Wait {
                message: "What is left of the spending limit is set aside for turns that are \
                          still running. This starts when one of them ends."
                    .into(),
            });
        }
        // Something is left for a second one, while there is enough.
        let part = if left > DOLLAR { left / 2 } else { left };
        share = Some(share.map_or(part, |s| s.min(part)));
    }
    if look_only {
        return Ok(Answer::Go { budget_usd: None });
    }
    rt.live().shares.insert(
        (who.to_string(), run.to_string()),
        Share {
            from: from.to_string(),
            agent: subject,
            amount: share,
        },
    );
    Ok(Answer::Go {
        // An engine looks after it has spent, so it is told to stop earlier.
        budget_usd: share.map(|s| usd(s / 10 * 9)),
    })
}

/// Ask the owner for more, once. `false`: they have said that this limit
/// stays.
#[allow(clippy::too_many_arguments)]
async fn ask(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
    scope: &str,
    subject: &str,
    agent: &str,
    month: &str,
    allowed: i64,
    limit: i64,
    spent: i64,
    session: &str,
) -> Sql<bool> {
    let earlier: Vec<(Option<String>, i64)> = sqlx::query_as(
        "SELECT answer, allowed FROM spending_requests \
         WHERE scope = ? AND subject_id = ? AND month = ?",
    )
    .bind(scope)
    .bind(subject)
    .bind(month)
    .fetch_all(&mut *conn)
    .await?;
    if earlier.iter().any(|(answer, _)| answer.is_none()) {
        return Ok(true);
    }
    if earlier
        .iter()
        .any(|(answer, at)| answer.as_deref() == Some("stays") && *at == allowed)
    {
        return Ok(false);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let name = if scope == AGENT {
        agent.to_string()
    } else {
        username(store, conn, who).await?.unwrap_or_default()
    };
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO spending_requests (request_id, scope, subject_id, subject_name, \
           principal_id, month, allowed, limit_amount, session_id, asked_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(scope)
    .bind(subject)
    .bind(&name)
    .bind(who)
    .bind(month)
    .bind(allowed)
    .bind(limit)
    .bind(session)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    let to = owners(store, &mut tx).await?;
    for reader in &to {
        let is = subject_name(scope, who, &name, reader);
        let title = if is == "You" {
            "You've reached your spending limit".to_string()
        } else {
            format!("{is} reached the spending limit")
        };
        let notice = Notice::Show {
            key: request_key(&id),
            title,
            body: format!(
                "{} of {} spent this month. New turns wait until you answer.",
                dollars(spent),
                dollars(allowed)
            ),
            action: json!({ "kind": "spending.decide", "requestId": id, "limitUsd": usd(limit) }),
            needs_you: true,
        };
        tell(store, &mut tx, reader, &notice).await?;
    }
    tx.commit().await?;
    for reader in &to {
        ring(reader, "request");
    }
    store.spending().bump();
    Ok(true)
}

// ─── the daemon of one person ───────────────────────────────────────────────

/// Carry this process's own spending to the store beside it.
pub fn serve_here(
    store: AccessStore,
    spending: Arc<Spending>,
    db: Option<Arc<PaDb>>,
    changed: impl Fn() + Send + 'static,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Some(who) = store.meta().owner_principal_id.map(|p| p.to_string()) else {
            return;
        };
        let mut news = store.spending().changes();
        let mut batch = spending.take(Duration::ZERO).await;
        loop {
            let stuck = match handle(&store, &who, Reader::Server, &batch).await {
                Ok(outcome) => {
                    let stuck = outcome.done.len() < batch.messages.len();
                    let moved = outcome.changed;
                    let notices = spending.deliver(outcome);
                    if let Some(db) = &db {
                        shared::show(db, notices).await;
                    }
                    if moved {
                        changed();
                    }
                    stuck
                }
                Err(e) => {
                    tracing::warn!("spending: {e}");
                    true
                }
            };
            if stuck {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            batch = tokio::select! {
                b = spending.take(shared::LOOK_AGAIN) => b,
                _ = news.changed() => spending.take(Duration::ZERO).await,
            };
        }
    })
}

// ─── the commands ───────────────────────────────────────────────────────────

/// Who may set limits and answer. Never somebody a project is shared with,
/// and never a call that only passed through a person's own part of a server.
fn authorize(env: &Env<'_>, ctx: &AccessCtx) -> Result<(), AccessError> {
    own_account(ctx)?;
    match env.tier {
        StoreTier::T1 if !env.principal.is_admin => Err(AccessError::new(
            Code::Forbidden,
            "only the owner can change spending limits",
        )),
        _ if !ctx.admin_strength => Err(AccessError::forbidden_admin()),
        _ => Ok(()),
    }
}

fn own_account(ctx: &AccessCtx) -> Result<(), AccessError> {
    use super::Via;
    if ctx.share.is_some() || ctx.share_headers || matches!(ctx.via, Via::ChildToken | Via::Relayed)
    {
        return Err(AccessError::new(
            Code::Forbidden,
            "spending is only for your own account",
        ));
    }
    Ok(())
}

fn invalid(message: &str) -> AccessError {
    AccessError::new(Code::InvalidRequest, message)
}

pub async fn dispatch(
    env: &Env<'_>,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Result<Value, AccessError> {
    let store = env.store.ok_or_else(AccessError::store_unavailable)?;
    match cmd {
        "spending_overview" => overview(env, store, ctx, args).await,
        "spending_set_limit" => {
            authorize(env, ctx)?;
            set_limit(store, ctx, args).await
        }
        "spending_answer" => {
            authorize(env, ctx)?;
            answer(store, ctx, args).await
        }
        // The desktop app, for the engines it runs itself.
        "spending_sync" => {
            own_account(ctx)?;
            if env.tier != StoreTier::T0 || !ctx.is_operator() {
                return Err(AccessError::new(
                    Code::Forbidden,
                    "only the app on this computer",
                ));
            }
            let batch: Batch =
                serde_json::from_value(args["batch"].clone()).map_err(|_| invalid("`batch`"))?;
            let who = ctx.principal_id.to_string();
            let outcome = handle(store, &who, Reader::Desktop, &batch).await?;
            serde_json::to_value(outcome).map_err(AccessError::internal)
        }
        other => Err(AccessError::new(
            Code::NotFound,
            format!("no access command `{other}`"),
        )),
    }
}

fn scope_of(args: &Value) -> Result<&'static str, AccessError> {
    match args["scope"].as_str() {
        Some(PERSON) => Ok(PERSON),
        Some(AGENT) => Ok(AGENT),
        _ => Err(invalid("`scope` must be person or agent")),
    }
}

fn amount_of(value: &Value, what: &str) -> Result<i64, AccessError> {
    value
        .as_f64()
        .and_then(micros)
        .filter(|a| *a >= CENT)
        .ok_or_else(|| invalid(&format!("{what} must be between $0.01 and $1,000,000")))
}

/// The name of somebody a limit can be set for; `None` if there is nobody.
async fn known(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    scope: &str,
    subject: &str,
) -> Sql<Option<String>> {
    if scope == AGENT {
        return Ok(sqlx::query_scalar(
            "SELECT COALESCE(agent_name, '') FROM spending_runs WHERE agent_id = ? \
             ORDER BY at_ms DESC LIMIT 1",
        )
        .bind(subject)
        .fetch_optional(conn)
        .await?
        .filter(|_| !subject.is_empty()));
    }
    match store.meta().owner_principal_id {
        Some(id) => Ok((id.to_string() == subject).then(String::new)),
        None => username(store, conn, subject).await,
    }
}

async fn set_limit(
    store: &AccessStore,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<Value, AccessError> {
    let scope = scope_of(args)?;
    let subject = match &args["subject_id"] {
        Value::Null => "",
        Value::String(s) if !s.is_empty() => s.as_str(),
        _ => return Err(invalid("`subject_id` must be an id or null")),
    };
    // `Some(None)`: no limit. `None`: whatever the default is.
    let wanted = match args["limit"]["kind"].as_str() {
        Some("amount") => Some(Some(amount_of(&args["limit"]["usd"], "The limit")?)),
        Some("none") => Some(None),
        Some("default") => None,
        _ => return Err(invalid("`limit.kind` must be amount, none or default")),
    };
    let _one = store.spending().one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let mut tx = conn
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(AccessError::internal)?;
    let name = if subject.is_empty() {
        String::new()
    } else {
        known(store, &mut tx, scope, subject)
            .await
            .map_err(AccessError::internal)?
            .ok_or_else(|| AccessError::new(Code::NotFound, "nobody has that id"))?
    };
    let before: Option<Option<i64>> =
        sqlx::query_scalar("SELECT amount FROM spending_limits WHERE scope = ? AND subject_id = ?")
            .bind(scope)
            .bind(subject)
            .fetch_optional(&mut *tx)
            .await
            .map_err(AccessError::internal)?;
    if before == wanted {
        return Ok(Value::Null);
    }
    match wanted {
        Some(amount) => sqlx::query(
            "INSERT INTO spending_limits (scope, subject_id, amount, set_by, set_at) \
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (scope, subject_id) DO UPDATE SET \
             amount = excluded.amount, set_by = excluded.set_by, set_at = excluded.set_at",
        )
        .bind(scope)
        .bind(subject)
        .bind(amount)
        .bind(ctx.principal_id.to_string())
        .bind(now_ms()),
        None => sqlx::query("DELETE FROM spending_limits WHERE scope = ? AND subject_id = ?")
            .bind(scope)
            .bind(subject),
    }
    .execute(&mut *tx)
    .await
    .map_err(AccessError::internal)?;

    let word = |l: Option<Option<i64>>| match l {
        None => json!("default"),
        Some(None) => json!("none"),
        Some(Some(a)) => json!(usd(a)),
    };
    let mut ev = Event::by("spending.limit_changed", ctx).detail(json!({
        "scope": scope,
        "everyone": subject.is_empty(),
        "from": word(before),
        "to": word(wanted),
    }));
    if !subject.is_empty() {
        ev = ev.subject_principal(subject.split('/').next().unwrap_or(subject));
        if !name.is_empty() {
            ev = ev.target(name);
        }
    }
    let head = store
        .chain()
        .append(&mut tx, &ev)
        .await
        .map_err(audit_err)?;
    close_not_needed(store, &mut tx)
        .await
        .map_err(AccessError::internal)?;
    tx.commit().await.map_err(AccessError::internal)?;
    store.chain().committed(head);
    store.spending().bump();
    Ok(Value::Null)
}

/// Requests of this month whose limit is out of the way.
async fn close_not_needed(store: &AccessStore, conn: &mut SqliteConnection) -> Sql<()> {
    let month = month_of(now_ms());
    let open: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT request_id, scope, subject_id FROM spending_requests \
         WHERE answered_at IS NULL AND month = ?",
    )
    .bind(&month)
    .fetch_all(&mut *conn)
    .await?;
    for (id, scope, subject) in open {
        if stand(store, conn, &scope, &subject, &month).await?.state() == "reached" {
            continue;
        }
        close(store, conn, &id, "not_needed", None).await?;
    }
    Ok(())
}

/// `who`'s access ended: what they asked for isn't waited for any more.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn close_requests_of(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    who: &str,
) -> Sql<()> {
    let open: Vec<String> = sqlx::query_scalar(
        "SELECT request_id FROM spending_requests WHERE answered_at IS NULL AND principal_id = ?",
    )
    .bind(who)
    .fetch_all(&mut *conn)
    .await?;
    for id in open {
        close(store, conn, &id, "not_needed", None).await?;
    }
    Ok(())
}

async fn close(
    store: &AccessStore,
    conn: &mut SqliteConnection,
    id: &str,
    answer: &str,
    by: Option<String>,
) -> Sql<()> {
    sqlx::query(
        "UPDATE spending_requests SET answered_at = ?, answer = ?, answered_by = ? \
         WHERE request_id = ?",
    )
    .bind(now_ms())
    .bind(answer)
    .bind(by)
    .bind(id)
    .execute(&mut *conn)
    .await?;
    let over = Notice::Over {
        key: request_key(id),
    };
    for reader in owners(store, conn).await? {
        tell(store, conn, &reader, &over).await?;
    }
    Ok(())
}

async fn answer(store: &AccessStore, ctx: &AccessCtx, args: &Value) -> Result<Value, AccessError> {
    let id = args["request_id"]
        .as_str()
        .ok_or_else(|| invalid("`request_id` is required"))?;
    let extra = match args["decision"]["kind"].as_str() {
        Some("allow") => Some(amount_of(
            &args["decision"]["extra_usd"],
            "The extra amount",
        )?),
        Some("stay") => None,
        _ => return Err(invalid("`decision.kind` must be allow or stay")),
    };
    let _one = store.spending().one.lock().await;
    let mut conn = store
        .pool()
        .acquire()
        .await
        .map_err(AccessError::internal)?;
    let mut tx = conn
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(AccessError::internal)?;
    type Row = (String, String, String, String, String, Option<i64>);
    let row: Option<Row> = sqlx::query_as(
        "SELECT scope, subject_id, subject_name, principal_id, month, answered_at \
         FROM spending_requests WHERE request_id = ?",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AccessError::internal)?;
    let Some((scope, subject, name, who, month, answered)) = row else {
        return Err(AccessError::new(Code::NotFound, "no such request"));
    };
    if answered.is_some() {
        return Err(AccessError::new(
            Code::Conflict,
            "this request has already been answered",
        ));
    }
    if let Some(extra) = extra {
        sqlx::query(
            "INSERT INTO spending_months (scope, subject_id, month, extra) VALUES (?, ?, ?, ?) \
             ON CONFLICT (scope, subject_id, month) DO UPDATE SET extra = extra + excluded.extra",
        )
        .bind(&scope)
        .bind(&subject)
        .bind(&month)
        .bind(extra)
        .execute(&mut *tx)
        .await
        .map_err(AccessError::internal)?;
    }
    let said = if extra.is_some() { "allowed" } else { "stays" };
    close(store, &mut tx, id, said, Some(ctx.principal_id.to_string()))
        .await
        .map_err(AccessError::internal)?;
    let mut ev = Event::by("spending.answered", ctx)
        .subject_principal(who)
        .detail(json!({
            "scope": scope,
            "answer": said,
            "extra_usd": extra.map(usd),
            "month": month,
        }));
    if !name.is_empty() {
        ev = ev.target(name);
    }
    let head = store
        .chain()
        .append(&mut tx, &ev)
        .await
        .map_err(audit_err)?;
    tx.commit().await.map_err(AccessError::internal)?;
    store.chain().committed(head);
    store.spending().bump();
    Ok(Value::Null)
}

// ─── the overview ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
struct Line {
    id: String,
    name: String,
    spent_usd: f64,
    unpriced_runs: i64,
    limit_usd: Option<f64>,
    limit_source: Option<&'static str>,
    extra_usd: f64,
    state: &'static str,
}

impl Line {
    fn new(id: String, name: String, s: Stand) -> Self {
        Self {
            id,
            name,
            spent_usd: usd(s.spent),
            unpriced_runs: s.unpriced,
            limit_usd: s.limit.map(usd),
            limit_source: s.source,
            extra_usd: usd(s.extra),
            state: s.state(),
        }
    }
}

async fn overview(
    env: &Env<'_>,
    store: &AccessStore,
    ctx: &AccessCtx,
    args: &Value,
) -> Result<Value, AccessError> {
    own_account(ctx)?;
    let now = now_ms();
    let month = match &args["month"] {
        Value::Null => month_of(now),
        Value::String(m) => m.clone(),
        _ => return Err(invalid("`month` must look like 2026-01")),
    };
    let (_, ends) = bounds(&month).ok_or_else(|| invalid("`month` must look like 2026-01"))?;
    let me = ctx.principal_id.to_string();
    let can_manage = authorize(env, ctx).is_ok();
    look(env, store, &me, can_manage, &month, ends, now)
        .await
        .map_err(AccessError::internal)
}

async fn look(
    env: &Env<'_>,
    store: &AccessStore,
    me: &str,
    can_manage: bool,
    month: &str,
    ends: i64,
    now: i64,
) -> Sql<Value> {
    let mut conn = store.pool().acquire().await?;
    let conn = &mut *conn;
    // Everybody for an owner, else one's own.
    let only = (!can_manage).then_some(me);

    let mut names: Vec<(String, String)> = match store.meta().tier {
        StoreTier::T0 => vec![(me.to_string(), env.principal.username.clone())],
        StoreTier::T1 => {
            sqlx::query_as(
                "SELECT principal_id, username FROM accounts a \
                 WHERE (?1 IS NULL OR principal_id = ?1) AND (disabled_at IS NULL OR EXISTS \
                   (SELECT 1 FROM spending_runs r WHERE r.principal_id = a.principal_id \
                    AND r.month = ?2 AND r.billing <> 'own_sign_in')) \
                 ORDER BY username",
            )
            .bind(only)
            .bind(month)
            .fetch_all(&mut *conn)
            .await?
        }
    };
    names.dedup();
    let mut people = Vec::new();
    for (id, name) in names.iter().cloned() {
        let s = stand(store, conn, PERSON, &id, month).await?;
        people.push(Line::new(id, name, s));
    }

    let ids: Vec<(String, String)> = sqlx::query_as(
        "SELECT DISTINCT agent_id, principal_id FROM spending_runs r \
         WHERE agent_id <> '' AND (?1 IS NULL OR principal_id = ?1) \
           AND (month = ?2 OR at_ms > ?3 OR EXISTS (SELECT 1 FROM spending_limits l \
             WHERE l.scope = 'agent' AND l.subject_id = r.agent_id)) \
         ORDER BY principal_id, agent_id",
    )
    .bind(only)
    .bind(month)
    .bind(now - LISTED_FOR_MS)
    .fetch_all(&mut *conn)
    .await?;
    let mut agents = Vec::new();
    for (id, person) in ids {
        let s = stand(store, conn, AGENT, &id, month).await?;
        let name = agent_name(conn, &id).await?.unwrap_or_default();
        let mut line = serde_json::to_value(Line::new(id, name, s))
            .map_err(|e| sqlx::Error::Encode(e.into()))?;
        line["person_id"] = json!(person);
        agents.push(line);
    }

    let providers: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT provider, SUM(amount), \
           CASE WHEN MIN(basis) = MAX(basis) THEN MIN(basis) ELSE 'mixed' END \
         FROM spending_runs WHERE month = ?2 AND billing <> 'own_sign_in' \
           AND amount IS NOT NULL AND (?1 IS NULL OR principal_id = ?1) \
         GROUP BY provider ORDER BY 2 DESC, 1",
    )
    .bind(only)
    .bind(month)
    .fetch_all(&mut *conn)
    .await?;
    let own: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM spending_runs \
         WHERE principal_id = ? AND month = ? AND billing = 'own_sign_in'",
    )
    .bind(me)
    .bind(month)
    .fetch_one(&mut *conn)
    .await?;

    type Row = (
        String,
        String,
        String,
        String,
        String,
        i64,
        String,
        Option<String>,
        i64,
    );
    let open: Vec<Row> = sqlx::query_as(
        "SELECT request_id, scope, subject_id, subject_name, principal_id, limit_amount, month, \
           session_id, asked_at FROM spending_requests \
         WHERE answered_at IS NULL AND (?1 IS NULL OR principal_id = ?1) ORDER BY asked_at",
    )
    .bind(only)
    .fetch_all(&mut *conn)
    .await?;
    let mut requests = Vec::new();
    for (id, scope, subject, name, person, limit, asked_in, session, asked_at) in open {
        let s = stand(store, conn, &scope, &subject, &asked_in).await?;
        let name = if name.is_empty() && scope == PERSON {
            env.principal.username.clone()
        } else {
            name
        };
        requests.push(json!({
            "id": id,
            "scope": scope,
            "subject_id": subject,
            "subject_name": name,
            "person_id": person,
            "spent_usd": usd(s.spent),
            "limit_usd": usd(s.limit.unwrap_or(limit)),
            "month": asked_in,
            "session_id": session,
            "asked_at": asked_at,
        }));
    }

    let default = |l: (Option<i64>, Option<&'static str>)| l.0.map(usd);
    Ok(json!({
        "month": month,
        "month_ends_at": ends,
        "now": now,
        "can_manage": can_manage,
        "me": me,
        "defaults": {
            "person_usd": default(limit_of(conn, PERSON, "").await?),
            "agent_usd": default(limit_of(conn, AGENT, "").await?),
        },
        "total_usd": usd(providers.iter().map(|p| p.1).sum()),
        "people": people,
        "agents": agents,
        "providers": providers
            .iter()
            .map(|(provider, spent, basis)| json!({
                "provider": provider, "spent_usd": usd(*spent), "basis": basis,
            }))
            .collect::<Vec<_>>(),
        "own_sign_in_usd": usd(own),
        "requests": requests,
    }))
}

#[cfg(test)]
pub(crate) mod tests;
