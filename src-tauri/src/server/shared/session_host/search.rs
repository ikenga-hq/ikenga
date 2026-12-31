//! Search across conversations (docs/chat/spec.md §6.7).
//!
//! There is no index: the logs are read each time. 500 conversations of
//! 1 GB in all take one or two seconds, and what isn't kept can't outlive a
//! deleted conversation or be read by someone else.
//!
//! One call works for [`STEP`] and answers with what it found and where it
//! stopped. Whoever asked shows that and asks for the rest, or doesn't:
//! typing another letter ends a search by not going on with it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::find::{self, Found, Query};
use super::store::{self, SessionRow};
use super::{log, HostError, SessionHost};
use crate::access::AccessCtx;
use crate::server::shared::chi_exec::now_iso;

/// How long one call reads logs. It finishes the ones it has begun.
const STEP: Duration = Duration::from_millis(150);
const MAX_QUERY_CHARS: usize = 200;
/// Conversations one call answers with.
const MAX_FOUND: usize = 20;
/// Titles are all looked at in the first call.
const MAX_TITLES: usize = 50;
/// Calls that read at the same time, for one account.
pub(super) const AT_ONCE: usize = 2;

/// Where a search is. It goes through the conversations newest activity
/// first, then through those that something happened in since it started:
/// they moved to the front, behind its back.
#[derive(Debug, Clone, PartialEq)]
struct Place {
    started: String,
    /// The last one read. `None` for its time: it is among those that moved.
    seen: Option<String>,
    id: String,
}

impl Place {
    fn write(&self) -> String {
        let seen = self.seen.as_deref().unwrap_or("-");
        format!("{}|{seen}|{}", self.started, self.id)
    }

    fn read(s: &str) -> Option<Self> {
        let mut parts = s.splitn(3, '|');
        let (started, seen, id) = (parts.next()?, parts.next()?, parts.next()?);
        Some(Self {
            started: started.to_string(),
            seen: (seen != "-").then(|| seen.to_string()),
            id: id.to_string(),
        })
    }
}

fn seen(row: &SessionRow) -> &str {
    row.last_seen_at.as_deref().unwrap_or("")
}

/// The rows still to read, in order, each with its place.
fn after(rows: Vec<SessionRow>, started: &str, place: Option<&Place>) -> Vec<(SessionRow, Place)> {
    let (mut moved, mut rest): (Vec<_>, Vec<_>) = rows.into_iter().partition(|r| seen(r) > started);
    rest.sort_by(|a, b| (seen(b), &b.id).cmp(&(seen(a), &a.id)));
    moved.sort_by(|a, b| a.id.cmp(&b.id));
    if let Some(p) = place {
        match &p.seen {
            Some(at) => rest.retain(|r| (seen(r), r.id.as_str()) < (at.as_str(), p.id.as_str())),
            None => {
                rest.clear();
                moved.retain(|r| r.id > p.id);
            }
        }
    }
    let at = |r: SessionRow, moved: bool| {
        let place = Place {
            started: started.to_string(),
            seen: (!moved).then(|| seen(&r).to_string()),
            id: r.id.clone(),
        };
        (r, place)
    };
    let rest = rest.into_iter().map(|r| at(r, false));
    rest.chain(moved.into_iter().map(|r| at(r, true))).collect()
}

/// Read `paths` in order until the time is up. One entry for each that was
/// read, so what comes back is always the first so many.
fn read(paths: &[PathBuf], query: &Query, stop: &AtomicBool) -> Vec<Found> {
    let until = Instant::now() + STEP;
    let (next, hits) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let done = Mutex::new(Vec::new());
    let work = || loop {
        // One is always read, or a slow disk would never get anywhere.
        let late = Instant::now() >= until || hits.load(Ordering::Relaxed) >= MAX_FOUND;
        if stop.load(Ordering::Relaxed) || (late && next.load(Ordering::SeqCst) > 0) {
            return;
        }
        let i = next.fetch_add(1, Ordering::SeqCst);
        let Some(path) = paths.get(i) else { return };
        let found = find::in_log(path, query, || stop.load(Ordering::Relaxed));
        let found = found.unwrap_or_else(|e| {
            // Deleted meanwhile, or never written to.
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("search: {}: {e}", path.display());
            }
            Found::default()
        });
        if !found.matches.is_empty() {
            hits.fetch_add(1, Ordering::Relaxed);
        }
        let mut done = done.lock().unwrap_or_else(|e| e.into_inner());
        done.push((i, found));
    };
    // Half the machine at most: somebody's engine is working on it too.
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    std::thread::scope(|s| {
        for _ in 1..(cores / 2).clamp(1, 4) {
            s.spawn(work);
        }
        work();
    });
    let mut done = done.into_inner().unwrap_or_else(|e| e.into_inner());
    done.sort_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, found)| found).collect()
}

/// Ends the reading when whoever asked has gone.
struct StopOnDrop(Arc<AtomicBool>);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

impl SessionHost {
    /// What `session_search` answers: `titles`, the conversations whose name
    /// matches (all in the first answer); `found`, those where a message
    /// does, with the newest such messages; and `next`, to go on with, until
    /// it is null.
    ///
    /// Archived conversations are included. Someone in a share gets those
    /// they could open (`rpc_sessions::open_for`): the others are left out
    /// before anything is read, so neither the answer, the time it takes nor
    /// `next` says that there are any.
    pub async fn search(
        &self,
        ctx: Option<&AccessCtx>,
        query: &str,
        next: Option<&str>,
    ) -> Result<Value, HostError> {
        if query.chars().count() > MAX_QUERY_CHARS {
            return Err(HostError::new(
                "invalid_request",
                format!("Search for at most {MAX_QUERY_CHARS} characters."),
            ));
        }
        let place = match next {
            Some(n) => Some(Place::read(n).ok_or_else(|| {
                HostError::new("invalid_request", "That isn't a place in a search.")
            })?),
            None => None,
        };
        let nothing = json!({ "titles": [], "found": [], "next": null });
        let Some(query) = Query::new(query) else {
            return Ok(nothing);
        };
        let db = &self.shared.env.db;
        let mut rows = store::all(db).await.map_err(HostError::internal)?;
        if let Some(ctx) = ctx.filter(|c| c.share.is_some()) {
            let mut known: HashMap<String, bool> = HashMap::new();
            rows.retain(|r| {
                *known.entry(r.cwd.clone()).or_insert_with(|| {
                    crate::access::share::chat_cwd(ctx, Some(r.cwd.clone())).is_ok()
                })
            });
        }
        // The row can be written by `db_exec`; its id becomes a file name.
        rows.retain(|r| log::safe_id(&r.id));

        let mut scratch = String::new();
        let titles: Vec<SessionRow> = if place.is_none() {
            let named = |r: &&SessionRow| {
                let title = r.title.as_deref();
                title.is_some_and(|t| query.matches(t, &mut scratch))
            };
            rows.iter()
                .filter(named)
                .take(MAX_TITLES)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        if !query.reads_messages {
            return Ok(json!({ "titles": titles, "found": [], "next": null }));
        }

        let started = place.as_ref().map_or_else(now_iso, |p| p.started.clone());
        let mut todo = after(rows, &started, place.as_ref());
        let stop = StopOnDrop(Default::default());
        let turn = self.searching.acquire().await;
        let _turn = turn.map_err(HostError::internal)?;
        let paths: Vec<_> = todo
            .iter()
            .map(|(r, _)| log::path_in(&self.shared.env.cache_dir, &r.id))
            .collect();
        let flag = stop.0.clone();
        let read = tokio::task::spawn_blocking(move || read(&paths, &query, &flag))
            .await
            .map_err(HostError::internal)?;

        let next = (read.len() < todo.len())
            .then(|| read.len().checked_sub(1).map(|i| todo[i].1.write()))
            .flatten();
        let mut found = Vec::new();
        for ((row, _), f) in todo.drain(..read.len()).zip(read) {
            if f.matches.is_empty() {
                continue;
            }
            // As it is now: it may have been deleted while it was read.
            let Some(row) = store::get(db, &row.id).await.map_err(HostError::internal)? else {
                continue;
            };
            let mut v = json!(row);
            v["matches"] = json!(f.matches);
            v["more"] = json!(f.more);
            found.push(v);
        }
        Ok(json!({ "titles": titles, "found": found, "next": next }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::PaDb;
    use crate::server::shared::chi::OutputFiles;
    use crate::server::shared::chi_exec::tests::StubResolver;
    use crate::server::shared::chi_exec::{ChiEnv, ChiRuntime, CwdExpansion};
    use crate::server::shared::session_host::log::EventLog;
    use crate::server::shared::session_host::LiveState;

    struct Desk {
        _tmp: tempfile::TempDir,
        host: SessionHost,
    }

    fn host() -> Desk {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let env = ChiEnv {
            db: Arc::new(PaDb::new(root.join("ikenga.db"))),
            cache_dir: root.join("chi-cache"),
            runtime: Arc::new(ChiRuntime::new()),
            default_cwd: Some(root.clone()),
            files: OutputFiles::InCacheDir,
            resolver: Arc::new(StubResolver("no-engine".into())),
            cwd_expansion: CwdExpansion::TildeOnly,
        };
        std::fs::create_dir_all(&env.cache_dir).unwrap();
        Desk {
            _tmp: tmp,
            host: SessionHost::new(env, Default::default()),
        }
    }

    impl Desk {
        /// A parked conversation in which `text` was asked at `minute`.
        async fn add(&self, id: &str, title: &str, text: &str, minute: u32) {
            let env = &self.host.shared.env;
            let (log, _, _) = EventLog::open(&env.cache_dir, id).unwrap();
            log.append(&json!({ "type": "turn_started", "turn_id": "t" }))
                .unwrap();
            log.append(&json!({ "type": "user_message", "client_id": "c",
                "content": [{ "type": "text", "text": text }] }))
                .unwrap();
            log.append(&json!({ "type": "turn_ended", "turn_id": "t", "reason": "end_turn" }))
                .unwrap();
            let row = SessionRow {
                id: id.into(),
                engine_id: "claude-code".into(),
                title: Some(title.into()),
                cwd: env.default_cwd.clone().unwrap().to_string_lossy().into(),
                project_id: None,
                model: None,
                effort: None,
                mode: "default".into(),
                state: LiveState::Parked,
                error: None,
                started_at: None,
                last_seen_at: None,
                archived_at: None,
                account: None,
                shares: Vec::new(),
                external_id: None,
                log_epoch: Some(log.epoch().into()),
            };
            store::insert(&env.db, &row, "").await.unwrap();
            self.touch(id, &format!("2026-01-01T10:{minute:02}:00Z"))
                .await;
        }

        async fn touch(&self, id: &str, at: &str) {
            let pool = self.host.shared.env.db.ensure_pool().await.unwrap();
            sqlx::query("UPDATE chi_cache SET last_seen_at = ? WHERE run_id = ?")
                .bind(at)
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
        }

        async fn step(&self, query: &str, next: Option<&str>) -> Value {
            self.host.search(None, query, next).await.unwrap()
        }

        /// Every id with a message that matches, in the order they came.
        async fn all(&self, query: &str) -> Vec<String> {
            let (mut out, mut next) = (Vec::new(), None::<String>);
            loop {
                let v = self.step(query, next.as_deref()).await;
                out.extend(ids(&v["found"]));
                match v["next"].as_str() {
                    Some(n) => next = Some(n.to_string()),
                    None => return out,
                }
            }
        }
    }

    fn ids(rows: &Value) -> Vec<String> {
        let rows = rows.as_array().unwrap().iter();
        rows.map(|r| r["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn names_and_messages_are_found_archived_ones_too() {
        let p = host();
        p.add("a", "Fix the login page", "it loops", 1).await;
        p.add("b", "Weekly report", "after LOGIN\nit loops", 2)
            .await;
        p.host.get("b").await.unwrap().archive(true).await.unwrap();
        let v = p.step("login", None).await;
        assert_eq!(ids(&v["titles"]), ["a"]);
        assert_eq!(ids(&v["found"]), ["b"]);
        assert_eq!(v["next"], Value::Null);
        let b = &v["found"][0];
        assert!(b["archived_at"].is_i64());
        assert_eq!(
            (&b["more"], &b["matches"][0]["seq"]),
            (&json!(false), &json!(2))
        );
        assert_eq!(b["matches"][0]["from"], "person");
        assert_eq!(
            b["matches"][0]["line"],
            json!([{ "text": "after " }, { "text": "LOGIN", "hit": true }])
        );
        assert_eq!(p.all("loops").await, ["b", "a"]);
        // Nothing worth reading every conversation for.
        let v = p.step("w", None).await;
        assert_eq!(
            (ids(&v["titles"]), ids(&v["found"])),
            (vec!["b".into()], vec![])
        );
        assert_eq!(p.step("  ", None).await["titles"], json!([]));
    }

    #[tokio::test]
    async fn a_deleted_conversation_is_gone_at_once() {
        let p = host();
        p.add("a", "Login", "login", 1).await;
        p.add("b", "Login", "login", 2).await;
        p.host.delete("b").await.unwrap();
        let v = p.step("login", None).await;
        assert_eq!(
            (ids(&v["titles"]), ids(&v["found"])),
            (vec!["a".into()], vec!["a".into()])
        );
        assert_eq!(v["next"], Value::Null);
    }

    #[tokio::test]
    async fn it_goes_on_where_it_stopped_and_misses_none() {
        let p = host();
        let many = MAX_FOUND as u32 * 2 + 5;
        for i in 0..many {
            p.add(&format!("s{i:02}"), "x", "login", i).await;
        }
        let first = p.step("login", None).await;
        let next = first["next"].as_str().expect("more to come").to_string();
        let mut got = ids(&first["found"]);
        assert_eq!(got[0], format!("s{:02}", many - 1), "newest first");
        // Someone goes on with the oldest: it moves in front of the place.
        p.touch("s00", "2999-01-01T00:00:00Z").await;
        let mut next = Some(next);
        while let Some(n) = next {
            let v = p.step("login", Some(&n)).await;
            assert_eq!(v["titles"], json!([]), "only the first time");
            got.extend(ids(&v["found"]));
            next = v["next"].as_str().map(str::to_string);
        }
        assert_eq!(got.last().unwrap(), "s00");
        got.sort();
        got.dedup();
        assert_eq!(got.len() as u32, many, "each of them, once");
    }

    #[tokio::test]
    async fn what_makes_no_sense_is_refused() {
        let p = host();
        for (query, next) in [("x".repeat(201), None), ("login".into(), Some("nowhere"))] {
            let e = p.host.search(None, &query, next).await.unwrap_err();
            assert_eq!(e.code, "invalid_request");
        }
    }

    #[test]
    fn a_place_survives_being_sent() {
        for seen in [
            None,
            Some("2026-01-01T10:00:00Z".to_string()),
            Some(String::new()),
        ] {
            let (started, id) = ("2026-02-01T10:00:00Z".to_string(), "a-1".to_string());
            let place = Place { started, seen, id };
            assert_eq!(Place::read(&place.write()), Some(place));
        }
    }

    /// `cargo test --release … search_speed -- --ignored --nocapture`, with
    /// `SEARCH_LOGS` a folder of logs.
    #[test]
    #[ignore = "a measurement"]
    fn search_speed() {
        let dir = std::env::var("SEARCH_LOGS").expect("SEARCH_LOGS");
        let paths: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        let query = Query::new("zebra unicorn").unwrap();
        let (begun, mut at, mut steps, mut worst) = (Instant::now(), 0, 0, Duration::ZERO);
        while at < paths.len() {
            let t = Instant::now();
            at += read(&paths[at..], &query, &AtomicBool::new(false)).len();
            (steps, worst) = (steps + 1, worst.max(t.elapsed()));
        }
        println!(
            "{at} logs, {steps} steps, {:?}, slowest {worst:?}",
            begun.elapsed()
        );
    }
}
