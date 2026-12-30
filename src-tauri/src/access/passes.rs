//! Passes: what a run gets in place of a key that is the server's alone
//! (`super::ai_key`, `super::services`).
//!
//! A pass is a long random number that one gateway takes for one run of one
//! person or agent. Every program on the computer can reach a gateway, so
//! the pass is all that tells one from another. It ends with the run and with
//! the process that started it. Only its hash is kept here.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rand::RngCore;
use sha2::{Digest, Sha256};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

use super::spending::For;

/// More runs than anybody has at once.
const EACH: usize = 1_000;

pub(super) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn random(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut b);
    hex::encode(b)
}

fn hash(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

/// Leave for one run to use a gateway.
pub(super) struct Pass {
    pub id: String,
    hash: String,
    pub whose: For,
    /// The process it was given to.
    pub from: String,
    /// The key it is for. Empty: whichever there is.
    pub key_id: String,
    pub ended: watch::Sender<bool>,
}

pub(super) struct Passes {
    /// What every pass of this gateway begins with.
    prefix: &'static str,
    all: Mutex<HashMap<String, Arc<Pass>>>,
}

impl Passes {
    pub fn new(prefix: &'static str) -> Self {
        Self {
            prefix,
            all: Mutex::default(),
        }
    }

    pub fn end_where(&self, over: impl Fn(&Pass) -> bool) {
        lock(&self.all).retain(|_, p| {
            let over = over(p);
            if over {
                p.ended.send_replace(true);
            }
            !over
        });
    }

    pub fn run_over(&self, who: &str, run: &str) {
        self.end_where(|p| p.whose.who == who && p.whose.run == run);
    }

    /// A process ended: nothing it started is still running.
    pub fn gone(&self, who: &str, from: &str) {
        self.end_where(|p| p.whose.who == who && p.from == from);
    }

    /// A new pass for a run, in place of any it had. `None`: it has too many.
    pub fn give(&self, whose: For, from: &str, key_id: String) -> Option<String> {
        self.run_over(&whose.who, &whose.run);
        let mut all = lock(&self.all);
        if all.values().filter(|p| p.whose.who == whose.who).count() >= EACH {
            return None;
        }
        let (id, secret) = (random(8), random(32));
        let text = format!("{}_{id}_{secret}", self.prefix);
        let pass = Pass {
            id: id.clone(),
            hash: hash(&secret),
            whose,
            from: from.to_string(),
            key_id,
            ended: watch::channel(false).0,
        };
        all.insert(id, Arc::new(pass));
        Some(text)
    }

    /// Whose pass this is, while it is good.
    pub fn get(&self, text: &str) -> Option<Arc<Pass>> {
        let rest = text.strip_prefix(self.prefix)?.strip_prefix('_')?;
        let (id, secret) = rest.split_once('_')?;
        let pass = lock(&self.all).get(id).cloned()?;
        super::http::ct_eq(&hash(secret), &pass.hash).then_some(pass)
    }

    pub fn has(&self, whose: &For, key_id: &str) -> bool {
        lock(&self.all)
            .values()
            .any(|p| p.whose == *whose && p.key_id == key_id)
    }

    pub fn all(&self) -> Vec<Arc<Pass>> {
        lock(&self.all).values().cloned().collect()
    }
}

/// How many requests one gateway works on at once, and how many of those may
/// be one person's.
pub(super) struct Places {
    all: Arc<Semaphore>,
    total: u32,
    each: usize,
    at_once: Mutex<HashMap<String, usize>>,
}

/// One of the requests a person has under way.
pub(super) struct Place {
    of: Arc<Places>,
    who: String,
    _all: OwnedSemaphorePermit,
}

impl Places {
    pub fn new(total: u32, each: usize) -> Arc<Self> {
        Arc::new(Self {
            all: Arc::new(Semaphore::new(total as usize)),
            total,
            each,
            at_once: Mutex::default(),
        })
    }

    pub fn take(self: &Arc<Self>, who: &str) -> Option<Place> {
        let all = self.all.clone().try_acquire_owned().ok()?;
        let mut at_once = lock(&self.at_once);
        let n = at_once.entry(who.to_string()).or_default();
        if *n >= self.each {
            return None;
        }
        *n += 1;
        Some(Place {
            of: self.clone(),
            who: who.to_string(),
            _all: all,
        })
    }

    /// Whether everything under way was over within `wait`. Nothing new
    /// starts after that.
    pub async fn empty_within(&self, wait: Duration) -> bool {
        let all = tokio::time::timeout(wait, self.all.acquire_many(self.total)).await;
        match all {
            Ok(Ok(all)) => {
                all.forget();
                true
            }
            _ => false,
        }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut at_once = lock(&self.of.at_once);
        if let Some(n) = at_once.get_mut(&self.who) {
            *n -= 1;
            if *n == 0 {
                at_once.remove(&self.who);
            }
        }
    }
}
