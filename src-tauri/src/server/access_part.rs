//! What a person's part of a server says about itself to the broker, for the
//! Access page (`access::org`): that person's agents, and to that person
//! alone also their own keys and packages. Names only.
//!
//! [`PART_PATH`] is for the broker's own calls only. The broker knows whose
//! part it is talking to and takes everything as said by that person.
//!
//! The broker asks when a part starts, every ten minutes while it runs, and
//! when somebody opens the page. It never starts one to ask. It also writes
//! the log of the keys that are set for everyone and for each account.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;

use super::AppState;
use crate::access::org::{Own, OwnPackage, Part};
use crate::access::overview;

pub const PART_PATH: &str = "/internal/access/part";

#[derive(Debug, Default, Deserialize)]
pub struct Ask {
    /// The person whose part this is asks for themselves.
    #[serde(default)]
    own: bool,
}

/// `GET /internal/access/part` (a person's part only).
pub async fn handler(State(state): State<Arc<AppState>>, Query(q): Query<Ask>) -> Json<Part> {
    let own = q.own.then(|| Own {
        keys: own_keys(&state),
        packages: state.pkg_index.manifests().map(package).collect(),
    });
    Json(Part {
        agents: agents(&state).await,
        own,
    })
}

/// `None`: they can't be read.
async fn agents(state: &AppState) -> Option<Vec<overview::AgentAccess>> {
    let db = state.pa_db.as_ref()?;
    let seats: Result<Vec<(String, String)>, String> = async {
        let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
        sqlx::query_as("SELECT name, project_id FROM iyke_seats")
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())
    }
    .await;
    match seats {
        Ok(seats) => Some(overview::agents(&seats)),
        Err(e) => {
            tracing::warn!("access: the agents can't be read: {e}");
            None
        }
    }
}

/// `None`: locked, or the store can't be read.
fn own_keys(state: &AppState) -> Option<Vec<String>> {
    if state.app_lock.is_locked() {
        return None;
    }
    state
        .secrets
        .own_names()
        .inspect_err(|e| tracing::warn!("access: the saved keys can't be listed: {e}"))
        .ok()
}

fn package(m: &crate::pkg::manifest::Manifest) -> OwnPackage {
    let p = overview::package_access::<&str>(m, None, true, &[]);
    let mut wants: Vec<String> = p.asks.into_iter().map(|a| a.key).collect();
    wants.sort();
    wants.dedup();
    OwnPackage {
        id: p.id,
        name: p.name,
        wants,
        mentions: p.mentions,
        programs: !m.sidecars.is_empty() || !m.mcp.is_empty(),
    }
}

// ─── the broker's side ──────────────────────────────────────────────────────

#[cfg(target_os = "linux")]
pub use broker::{spawn, Broker};

#[cfg(target_os = "linux")]
mod broker {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;

    use futures_util::future::{join_all, BoxFuture};
    use futures_util::StreamExt;
    use tokio::time::Instant;

    use super::PART_PATH;
    use crate::access::audit::chain::now_ms;
    use crate::access::org::{self, AccountKeys, Facts, Part};
    use crate::access::AccessStore;
    use crate::executor::{t1_account_env, PrincipalId};
    use crate::server::broker::children::{ChildEndpoint, Children, StartKeys};
    use crate::server::broker::proxy::PRINCIPAL_HEADER;
    use crate::server::operator::accounts;

    const LOOK_EVERY: Duration = Duration::from_secs(5);
    const ASK_EVERY: Duration = Duration::from_secs(10 * 60);
    /// After a part didn't answer.
    const ASK_AGAIN: Duration = Duration::from_secs(30);
    const PART_TIMEOUT: Duration = Duration::from_secs(2);
    /// Far more than the longest honest answer.
    const MAX_ANSWER: usize = 256 * 1024;

    #[derive(Clone)]
    pub struct Broker {
        pub children: Arc<Children>,
        pub http: reqwest::Client,
        pub pool: sqlx::SqlitePool,
        pub account_secrets_dir: PathBuf,
        pub started: Arc<StartKeys>,
    }

    /// Answers for the page from now on, and keeps the lists and the log.
    pub fn spawn(broker: Broker, store: AccessStore) {
        org::install(Arc::new(broker.clone()));
        tokio::spawn(async move {
            if let Err(e) = org::everyone(&store, &crate::secrets_env::list_keys()).await {
                tracing::warn!("access: the keys set for everyone weren't logged: {e}");
            }
            let mut due = HashMap::new();
            let mut tick = tokio::time::interval(LOOK_EVERY);
            loop {
                tick.tick().await;
                broker.look(&store, &mut due).await;
            }
        });
    }

    /// Which part was asked, and when it is asked next.
    pub(super) type Due = HashMap<PrincipalId, (ChildEndpoint, Instant)>;

    impl Broker {
        pub(super) async fn look(&self, store: &AccessStore, due: &mut Due) {
            for (id, names) in self.started.take_new() {
                if let Err(e) = org::started(store, &id.to_string(), &names).await {
                    tracing::warn!("access: the keys {id} started with weren't logged: {e}");
                }
            }
            let (running, _) = self.children.running_endpoints();
            due.retain(|id, (at, _)| running.iter().any(|(r, e)| r == id && e == at));
            let now = Instant::now();
            let ask: Vec<_> = running
                .into_iter()
                .filter(|(id, _)| due.get(id).is_none_or(|(_, next)| *next <= now))
                .collect();
            if ask.is_empty() {
                return;
            }
            let answers = join_all(ask.into_iter().map(|(id, endpoint)| async move {
                let part = self.ask(id, &endpoint, false).await;
                (id, endpoint, part)
            }))
            .await;
            for (id, endpoint, part) in answers {
                let next = if part.is_some() { ASK_EVERY } else { ASK_AGAIN };
                due.insert(id, (endpoint, now + next));
                let Some(agents) = part.and_then(|p| p.agents) else {
                    continue;
                };
                if let Err(e) = org::saw_agents(store, &id.to_string(), agents, now_ms()).await {
                    tracing::warn!("access: the agents of {id} weren't kept: {e}");
                }
            }
            if let Err(e) = org::forget_disabled(store).await {
                tracing::warn!("access: old lists of agents weren't removed: {e}");
            }
        }

        async fn ask(&self, id: PrincipalId, at: &ChildEndpoint, own: bool) -> Option<Part> {
            let answer = async {
                let resp = self
                    .http
                    .get(format!("http://{}{PART_PATH}?own={own}", at.addr))
                    .bearer_auth(&*at.token)
                    .header(PRINCIPAL_HEADER, id.to_string())
                    .header(crate::access::INTERNAL_CALL_HEADER, "1")
                    .send()
                    .await
                    .ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let mut body = Vec::new();
                let mut chunks = resp.bytes_stream();
                while let Some(chunk) = chunks.next().await {
                    let chunk = chunk.ok()?;
                    if body.len() + chunk.len() > MAX_ANSWER {
                        return None;
                    }
                    body.extend_from_slice(&chunk);
                }
                serde_json::from_slice(&body).ok()
            };
            tokio::time::timeout(PART_TIMEOUT, answer).await.ok()?
        }

        async fn account_keys(&self, only: Option<String>) -> Vec<AccountKeys> {
            let accounts = async {
                let mut conn = self.pool.acquire().await.ok()?;
                accounts::list(&mut conn).await.ok()
            }
            .await
            .unwrap_or_default();
            let (running, partial) = self.children.running_endpoints();
            let wanted: Vec<_> = accounts
                .into_iter()
                .filter(|a| {
                    only.as_ref()
                        .is_none_or(|o| *o == a.principal_id.to_string())
                })
                .map(|a| {
                    let runs = running.iter().any(|(id, _)| *id == a.principal_id);
                    let start = runs.then(|| self.started.of(a.principal_id)).flatten();
                    (a, runs, start)
                })
                .collect();
            let dir = self.account_secrets_dir.clone();
            let read = move || {
                wanted
                    .into_iter()
                    .map(|(a, runs, start)| {
                        let now = t1_account_env::names(&dir, &a.unix_name, a.principal().gid).ok();
                        let restart_needed = match (runs, &start, &now) {
                            (true, Some(start), Some(now)) => Some(start.stamp != now.stamp),
                            // One that is just starting, or that nothing is
                            // known about.
                            (true, ..) => None,
                            (false, ..) => (!partial).then_some(false),
                        };
                        AccountKeys {
                            person_id: a.principal_id.to_string(),
                            names: now.map(|n| n.names),
                            restart_needed,
                        }
                    })
                    .collect()
            };
            tokio::task::spawn_blocking(read).await.unwrap_or_default()
        }
    }

    impl Facts for Broker {
        fn everyone(&self) -> Vec<String> {
            crate::secrets_env::list_keys()
        }

        fn accounts(&self, only: Option<String>) -> BoxFuture<'_, Vec<AccountKeys>> {
            Box::pin(self.account_keys(only))
        }

        fn parts(
            &self,
            who: Vec<String>,
            own: Option<String>,
        ) -> BoxFuture<'_, Vec<(String, Part)>> {
            Box::pin(async move {
                let (running, _) = self.children.running_endpoints();
                let asks = running.into_iter().filter_map(|(id, at)| {
                    let name = id.to_string();
                    let mine = own.as_deref() == Some(name.as_str());
                    who.contains(&name).then(|| async move {
                        let part = self.ask(id, &at, mine).await?;
                        Some((name, part))
                    })
                });
                join_all(asks).await.into_iter().flatten().collect()
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::{route_requirement, ArmClass};

    /// Neither a browser nor anything the person runs may read it.
    #[test]
    fn the_route_is_for_the_broker_only() {
        assert_eq!(
            route_requirement(PART_PATH).expect("classified").class,
            ArmClass::Internal
        );
    }
}
