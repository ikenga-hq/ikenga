//! Spending between a person's part of a server and the broker, which has the
//! store (`access::spending`).
//!
//! The same shape as the audit notes (`access::audit::child`): the broker
//! long-polls [`EVENTS_PATH`] and posts what comes of it to [`OUTCOME_PATH`].
//! Both are for the broker's own calls only. The broker knows whose part it
//! is talking to and takes everything as said by that person, whatever is in
//! it; there is nothing here that sets a limit or answers a request.
//!
//! The broker also says when something changed that this part didn't cause: a
//! limit was raised, or a request answered. Passes for the shared Claude key
//! and for GitHub come the same way, and end with the part (`access::ai_key`,
//! `access::services`). If it can't be reached, see `server::shared::spending`.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

use super::events::{EventBus, Topic};
use super::shared::spending::{self, Outcome};
use super::AppState;
use crate::access::audit::child::WaitQuery;
use crate::access::DaemonAccess;

pub const EVENTS_PATH: &str = "/internal/spending/events";
pub const OUTCOME_PATH: &str = "/internal/spending/outcome";
/// The longest a poll may hold.
const MAX_WAIT: Duration = Duration::from_secs(25);

/// Once per process, with the router: a daemon that has the store itself
/// needs no channel.
pub(super) fn serve_here(
    access: &DaemonAccess,
    db: Option<Arc<crate::db::PaDb>>,
    events: Arc<EventBus>,
) {
    if let (Some(spending), Some(store)) = (spending::here(), access.store()) {
        crate::access::spending::serve_here(store.clone(), spending, db, move || {
            events.publish(Topic::SpendingChanged, serde_json::json!({}))
        });
    }
}

/// `GET /internal/spending/events` (a person's part only).
pub async fn events_handler(Query(q): Query<WaitQuery>) -> Response {
    let Some(spending) = spending::here() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let wait = Duration::from_millis(q.wait_ms.unwrap_or(0)).min(MAX_WAIT);
    Json(spending.take(wait).await).into_response()
}

/// `POST /internal/spending/outcome` (a person's part only).
pub async fn outcome_handler(
    State(state): State<Arc<AppState>>,
    Json(outcome): Json<Outcome>,
) -> StatusCode {
    let Some(spending) = spending::here() else {
        return StatusCode::NOT_FOUND;
    };
    let changed = outcome.changed;
    let accounts_changed = outcome.accounts_changed;
    let notices = spending.deliver(outcome);
    if accounts_changed {
        state
            .events
            .publish(Topic::AiAccountsChanged, serde_json::json!({}));
    }
    if changed {
        state
            .events
            .publish(Topic::SpendingChanged, serde_json::json!({}));
    }
    if let Some(db) = &state.pa_db {
        spending::show(db, notices).await;
    }
    StatusCode::OK
}

/// The broker's side: one task per running part.
#[cfg(target_os = "linux")]
pub fn spawn(
    children: Arc<crate::server::broker::children::Children>,
    store: crate::access::AccessStore,
) {
    use crate::server::broker::children::ChildEndpoint;
    use std::collections::HashMap;
    const RECONCILE_EVERY: Duration = Duration::from_secs(5);

    tokio::spawn(async move {
        let client = match reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(MAX_WAIT + Duration::from_secs(10))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!("spending: no HTTP client: {e}");
                return;
            }
        };
        let mut tasks: HashMap<
            crate::executor::PrincipalId,
            (ChildEndpoint, tokio::task::JoinHandle<()>),
        > = HashMap::new();
        let mut tick = tokio::time::interval(RECONCILE_EVERY);
        loop {
            tick.tick().await;
            tasks.retain(|_, (_, h)| !h.is_finished());
            for id in children.running().await {
                let Some(endpoint) = children.running_endpoint(id).await else {
                    continue;
                };
                if tasks.get(&id).is_some_and(|(e, _)| e == &endpoint) {
                    continue;
                }
                if let Some((_, old)) = tasks.remove(&id) {
                    old.abort();
                }
                let part = Part {
                    client: client.clone(),
                    store: store.clone(),
                    who: id.to_string(),
                    endpoint: endpoint.clone(),
                    from: String::new(),
                };
                tasks.insert(id, (endpoint, tokio::spawn(part.carry())));
            }
        }
    });
}

/// One running part of a server. Dropped when it goes, and what its runs had
/// set aside goes with it.
#[cfg(target_os = "linux")]
struct Part {
    client: reqwest::Client,
    store: crate::access::AccessStore,
    who: String,
    endpoint: crate::server::broker::children::ChildEndpoint,
    from: String,
}

#[cfg(target_os = "linux")]
impl Drop for Part {
    fn drop(&mut self) {
        self.gone();
    }
}

#[cfg(target_os = "linux")]
impl Part {
    fn gone(&self) {
        self.store.spending().gone(&self.who, &self.from);
        self.store.ai_key().gone(&self.who, &self.from);
        self.store.services().gone(&self.who, &self.from);
    }

    async fn carry(mut self) {
        use crate::access::spending::{handle, Reader};
        use spending::Batch;
        let mut news = self.store.spending().changes();
        let mut accounts = self.store.ai_key().changes();
        let mut services = self.store.services().changes();
        let mut failures = 0u32;
        let mut shown = 0;
        // The first look comes back at once, to tell it where it stands.
        let mut wait = Duration::ZERO;
        loop {
            let got = tokio::select! {
                got = self.fetch(wait) => got,
                _ = async {
                    tokio::select! {
                        _ = news.changed() => {}
                        _ = accounts.changed() => {}
                        _ = services.changed() => {}
                    }
                }, if !self.from.is_empty() => {
                    // Several changes in a row are told once.
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    news.borrow_and_update();
                    accounts.borrow_and_update();
                    services.borrow_and_update();
                    Ok(Some(Batch { from: self.from.clone(), messages: Vec::new(), shown }))
                }
            };
            let batch = match got {
                Ok(Some(b)) => b,
                Ok(None) => {
                    failures += 1;
                    if failures >= 5 {
                        return;
                    }
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                // It is gone (reaped, or restarted on another port).
                Err(()) => return,
            };
            let first = self.from != batch.from;
            if first {
                self.gone();
                self.from = batch.from.clone();
            }
            shown = batch.shown;
            wait = MAX_WAIT;
            let outcome = match handle(&self.store, &self.who, Reader::Server, &batch).await {
                Ok(o) => o,
                Err(e) => {
                    tracing::warn!("spending: part {}: {e}", self.who);
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
            };
            let stuck = outcome.done.len() < batch.messages.len();
            let worth_it = first
                || outcome.changed
                || outcome.accounts_changed
                || !outcome.done.is_empty()
                || outcome.notices.iter().any(|(id, _)| *id > shown);
            if worth_it {
                if self.post(&outcome).await {
                    failures = 0;
                } else {
                    failures += 1;
                    if failures >= 5 {
                        return;
                    }
                }
            } else {
                failures = 0;
            }
            if stuck || failures > 0 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }

    fn call(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.client
            .request(method, format!("http://{}{path}", self.endpoint.addr))
            .bearer_auth(&*self.endpoint.token)
            .header(crate::server::broker::proxy::PRINCIPAL_HEADER, &self.who)
            .header(crate::access::INTERNAL_CALL_HEADER, "1")
    }

    /// `Err`: nobody is there any more.
    async fn fetch(&self, wait: Duration) -> Result<Option<spending::Batch>, ()> {
        let path = format!("{EVENTS_PATH}?waitMs={}", wait.as_millis());
        match self.call(reqwest::Method::GET, &path).send().await {
            Ok(r) if r.status().is_success() => Ok(match r.bytes().await {
                Ok(b) => serde_json::from_slice(&b).ok(),
                Err(_) => None,
            }),
            Ok(r) => {
                tracing::debug!("spending: part {} answered {}", self.who, r.status());
                Ok(None)
            }
            Err(e) if e.is_connect() => Err(()),
            Err(_) => Ok(None),
        }
    }

    async fn post(&self, outcome: &Outcome) -> bool {
        let Ok(body) = serde_json::to_vec(outcome) else {
            return false;
        };
        let sent = self
            .call(reqwest::Method::POST, OUTCOME_PATH)
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await;
        matches!(sent, Ok(r) if r.status().is_success())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::{route_requirement, ArmClass};

    /// Neither a browser nor anything the person runs may read or answer it.
    #[test]
    fn both_routes_are_for_the_broker_only() {
        for path in [EVENTS_PATH, OUTCOME_PATH] {
            assert_eq!(
                route_requirement(path).expect("classified").class,
                ArmClass::Internal,
                "{path}"
            );
        }
    }
}
