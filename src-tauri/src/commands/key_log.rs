//! Key use on the desktop, sent to the audit log: `key.used`, `key.saved` and
//! `key.removed` ([`crate::access::audit::keys`]). Names and reasons only.
//!
//! The log is the daemon's, so every entry goes through
//! `access_audit_record_local`. Sending is spawned and never holds up, fails
//! or changes the read or the save it is about. Programs start and backups
//! come back before the daemon answers, so an entry waits for it a while.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Manager, Runtime};

use crate::access::audit::keys::{self, By, Entry, Reason, Seen};
use crate::pty::daemon_client::DaemonState;

const TRIES: u32 = 6;
const WAIT: Duration = Duration::from_secs(10);

fn seen() -> &'static Seen {
    static SEEN: OnceLock<Seen> = OnceLock::new();
    SEEN.get_or_init(Seen::default)
}

/// `vault_name` was read for `why`. Called only when there was a value.
pub(crate) fn used<R: Runtime>(app: &AppHandle<R>, vault_name: &str, why: &Reason) {
    send(app, keys::used(vault_name, why));
}

/// `kind`: [`keys::SAVED`] or [`keys::REMOVED`].
pub(crate) fn changed<R: Runtime>(
    app: &AppHandle<R>,
    kind: &'static str,
    vault_name: &str,
    by: By,
) {
    send(app, keys::changed(kind, vault_name, by));
}

pub(crate) fn supabase_changed<R: Runtime>(app: &AppHandle<R>, kind: &'static str) {
    send(app, keys::supabase_changed(kind));
}

/// Every saved key went into a backup ([`keys::USED`]) or came back from one
/// ([`keys::SAVED`]).
pub(crate) fn backup<R: Runtime>(app: &AppHandle<R>, kind: &'static str, count: usize) {
    if count > 0 {
        send(app, keys::backup(kind, count));
    }
}

fn send<R: Runtime>(app: &AppHandle<R>, entry: Entry) {
    if !seen().opens(&entry, crate::access::devices::now_ms()) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = deliver(&app, &entry).await {
            seen().forget(&entry);
            log::warn!(
                "[key-log] {} of `{}` not recorded: {e}",
                entry.kind,
                entry.target
            );
        }
    });
}

async fn deliver<R: Runtime>(app: &AppHandle<R>, entry: &Entry) -> Result<(), String> {
    let args = json!({ "kind": entry.kind, "target": entry.target, "detail": entry.detail });
    let mut last = String::from("store_unavailable: not started");
    for attempt in 0..TRIES {
        if attempt > 0 {
            tokio::time::sleep(WAIT).await;
        }
        let Some(daemon) = app.try_state::<Arc<DaemonState>>() else {
            continue;
        };
        let daemon = daemon.inner().clone();
        match super::access::proxy(app, &daemon, "access_audit_record_local", args.clone()).await {
            Ok(_) => return Ok(()),
            Err(e) if e.starts_with("store_unavailable") => last = e,
            Err(e) => return Err(e),
        }
    }
    Err(last)
}
