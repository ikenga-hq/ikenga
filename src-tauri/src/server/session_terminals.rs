//! Where a conversation of this server continues in a terminal
//! (docs/chat/spec.md §8): its own PTYs, which every signed-in device can
//! show, with the hooks each Claude terminal here gets.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;

use super::shared::session_host::terminal::{self, Opened, TerminalSpec, Terminals};
use super::term_hooks::{self, Grant, TermHooks};
use super::ServerConfig;
use crate::pty::PtyManager;

pub(super) struct ServerTerminals {
    pub pty: Arc<PtyManager>,
    pub hooks: Arc<TermHooks>,
    pub config: Arc<ServerConfig>,
    /// By terminal id: each dies with its terminal.
    pub grants: Mutex<HashMap<String, Grant>>,
}

impl ServerTerminals {
    fn grants(&self) -> std::sync::MutexGuard<'_, HashMap<String, Grant>> {
        self.grants.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Terminals for ServerTerminals {
    fn claude_settings<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Option<PathBuf>> {
        Box::pin(async move {
            let info = self.hooks.info(&self.config);
            let dir = PathBuf::from(info["settingsDir"].as_str()?);
            let path = dir.join(term_hooks::terminal_file_name(id));
            match self.hooks.wire(&self.config, id, &path.to_string_lossy()) {
                Ok(grant) => {
                    self.grants().insert(id.to_string(), grant);
                    Some(path)
                }
                Err(e) => {
                    tracing::warn!("terminal {id}: no claude hooks: {e}");
                    None
                }
            }
        })
    }

    fn forget(&self, id: &str) {
        if let Some(grant) = self.grants().remove(id) {
            self.hooks.revoke(&grant);
        }
    }

    fn open(&self, spec: TerminalSpec) -> BoxFuture<'_, Result<Opened, String>> {
        Box::pin(async move {
            let id = spec.id.clone();
            let opts = terminal::opts(spec);
            let pty_id = self.pty.spawn_headless(opts).await;
            let pty_id = pty_id.map_err(|e| format!("The terminal didn't open: {e}"))?;
            if let Some(grant) = self.grants().remove(&id) {
                let (hooks, exited) = (self.hooks.clone(), self.exited(pty_id.clone()));
                tokio::spawn(async move {
                    exited.await;
                    hooks.revoke(&grant);
                });
            }
            let pid = self.pty.child_pid(&pty_id);
            Ok(Opened { pty_id, pid })
        })
    }

    fn exited(&self, pty_id: String) -> BoxFuture<'static, Option<i32>> {
        terminal::exited(&self.pty, pty_id)
    }
}
