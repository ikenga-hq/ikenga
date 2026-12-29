//! A conversation continued in a terminal, and back (docs/chat/spec.md §8).
//!
//! A conversation has one controller: the host's own engine process, or the
//! engine's own screen in a terminal. [`super::session`] sees to that. This
//! is what it needs from outside: a terminal to run the engine in
//! ([`Terminals`]), and a look at which processes hold a conversation
//! ([`Procs`]), because a terminal can close before the engine in it has
//! gone, and people also resume a conversation by hand.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::Serialize;

use super::Actor;
use crate::pty::{PtyManager, SpawnOpts};
use crate::server::shared::ai_account::Gateway;
use crate::server::shared::service_access::GithubPass;

/// The terminal that holds a conversation, as the owner's devices see it. A
/// share is told only that there is one.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TerminalInfo {
    pub terminal_id: String,
    /// `None`: it was opened before this server started, so there is no
    /// screen to show any more. The engine is still running.
    pub pty_id: Option<String>,
    /// ms
    pub since: i64,
    /// Who opened it.
    pub by: Actor,
}

pub struct TerminalSpec {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub cmd: Vec<String>,
    pub rows: u16,
    pub cols: u16,
    /// For Claude on the shared key.
    pub gateway: Option<Gateway>,
    /// Its way to GitHub, when that is connected.
    pub github: Option<GithubPass>,
}

pub struct Opened {
    pub pty_id: String,
    /// The process in it. On Unix it leads its own session.
    pub pid: Option<u32>,
}

/// Where this process opens terminals.
pub trait Terminals: Send + Sync {
    /// Write the settings that make `claude` in terminal `id` report to
    /// Ikenga, as every Claude terminal here does. `None`: it can't.
    fn claude_settings<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Option<PathBuf>>;
    /// The terminal `id` will not open, or it closed.
    fn forget(&self, _id: &str) {}
    fn open(&self, spec: TerminalSpec) -> BoxFuture<'_, Result<Opened, String>>;
    /// Resolves with the exit code once the process in it has ended.
    fn exited(&self, pty_id: String) -> BoxFuture<'static, Option<i32>>;
}

/// A terminal's size as a device gave it. Its view sets the real one.
pub fn size(rows: Option<i64>, cols: Option<i64>) -> (u16, u16) {
    let fit = |n: Option<i64>, or: u16| n.map_or(or, |n| n.clamp(2, 500) as u16);
    (fit(rows, 24), fit(cols, 80))
}

pub(crate) fn opts(spec: TerminalSpec) -> SpawnOpts {
    SpawnOpts {
        terminal_id: Some(spec.id),
        title: Some(spec.title),
        cwd: spec.cwd,
        cmd: spec.cmd,
        env: HashMap::new(),
        rows: spec.rows,
        cols: spec.cols,
        gateway: spec.gateway,
        github: spec.github,
    }
}

pub(crate) fn exited(manager: &Arc<PtyManager>, pty_id: String) -> BoxFuture<'static, Option<i32>> {
    let manager = manager.clone();
    Box::pin(async move { manager.wait_for_exit(&pty_id).await })
}

// ─── processes ──────────────────────────────────────────────────────────────

struct Proc {
    parent: Option<u32>,
    session: Option<u32>,
    cmd: Vec<String>,
}

/// Every process this one can see. Inside WSL it can't see any.
pub(crate) struct Procs(HashMap<u32, Proc>);

impl Procs {
    pub async fn read() -> Self {
        tokio::task::spawn_blocking(Self::read_now)
            .await
            .unwrap_or_else(|_| Self(HashMap::new()))
    }

    fn read_now() -> Self {
        use sysinfo::{ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System, UpdateKind};
        // Exited, and only waiting to be noticed.
        let over = |s| matches!(s, ProcessStatus::Zombie | ProcessStatus::Dead);
        let mut system = System::new();
        let what = ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .without_tasks();
        system.refresh_processes_specifics(ProcessesToUpdate::All, true, what);
        // One that is just replacing its program has no command line for an
        // instant, and would be taken for something else. The kernel's own
        // never have one; they are in session 0.
        for _ in 0..10 {
            let unnamed = system.processes().iter().filter(|(_, p)| {
                p.cmd().is_empty()
                    && !over(p.status())
                    && p.session_id().is_some_and(|s| s.as_u32() != 0)
            });
            let unnamed: Vec<_> = unnamed.map(|(pid, _)| *pid).collect();
            if unnamed.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
            system.refresh_processes_specifics(ProcessesToUpdate::Some(&unnamed), true, what);
        }
        let all = system.processes().iter();
        let all = all.filter(|(_, p)| !over(p.status()));
        Self(
            all.map(|(pid, p)| {
                let cmd = p.cmd().iter().map(|a| a.to_string_lossy().into_owned());
                let proc = Proc {
                    parent: p.parent().map(|p| p.as_u32()),
                    session: p.session_id().map(|p| p.as_u32()),
                    cmd: cmd.collect(),
                };
                (pid.as_u32(), proc)
            })
            .collect(),
        )
    }

    /// Whose command line names `engine` and has `id` as an argument of its
    /// own. A shell that would run such a command later has not.
    pub fn resuming(&self, engine: &str, id: &str) -> HashSet<u32> {
        let named = |p: &Proc| {
            p.cmd
                .iter()
                .any(|a| a == id || a.strip_suffix(id).is_some_and(|a| a.ends_with('=')))
        };
        self.0
            .iter()
            .filter(|(pid, p)| named(p) && self.is(**pid, engine))
            .map(|(pid, _)| *pid)
            .collect()
    }

    pub fn is(&self, pid: u32, engine: &str) -> bool {
        self.0
            .get(&pid)
            .is_some_and(|p| p.cmd.iter().any(|a| a.contains(engine)))
    }

    /// Whether `pid` is `root` or was started from it. On Unix that still
    /// holds after `root` itself is gone, when it led a terminal's session.
    pub fn is_from(&self, pid: u32, root: u32) -> bool {
        let mut at = Some(pid);
        // Bounded: pids are reused, so parents could go round in a circle.
        for _ in 0..64 {
            match at {
                Some(p) if p == root => return true,
                Some(p) => at = self.0.get(&p).and_then(|p| p.parent),
                None => break,
            }
        }
        self.0.get(&pid).is_some_and(|p| p.session == Some(root))
    }

    /// The process to end to end `pid` and what belongs to it.
    pub fn root_of(&self, pid: u32) -> u32 {
        let session = self.0.get(&pid).and_then(|p| p.session);
        session
            .filter(|s| self.0.contains_key(s) && self.is_from(pid, *s))
            .unwrap_or(pid)
    }
}

/// Claude's own list of what is running: `<home>/.claude/sessions/<pid>.json`
/// names the conversation each one has open now, however it got there. Only
/// a help: the file is Claude's, and undocumented.
pub(super) fn claude_registry(home: &Path, id: &str) -> Vec<u32> {
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|d| !d.is_empty())
        .map_or_else(|| home.join(".claude"), PathBuf::from);
    let Ok(entries) = std::fs::read_dir(config.join("sessions")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            // Beside them are keys, which are none of our business.
            let pid: u32 = name.strip_suffix(".json")?.parse().ok()?;
            let raw = std::fs::read(e.path()).ok()?;
            let entry: serde_json::Value = serde_json::from_slice(&raw).ok()?;
            (entry["sessionId"] == id).then_some(pid)
        })
        .collect()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn finds_who_resumed_a_conversation_and_not_who_only_mentions_it() {
        let id = format!("ses-{}", uuid::Uuid::new_v4().simple());
        let run = |args: &[&str]| {
            tokio::process::Command::new("sh")
                .args(["-c", "sleep 30; :", "fake-claude"])
                .args(args)
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        };
        let a = run(&["--resume", &id]);
        let b = run(&[&format!("--session={id}")]);
        let _c = run(&[&format!("claude --resume {id}; exec bash")]);
        let _d = run(&["--resume", &format!("{id}x")]);
        let want = HashSet::from([a.id().unwrap(), b.id().unwrap()]);
        let mut got = HashSet::new();
        for _ in 0..100 {
            let procs = Procs::read().await;
            got = procs.resuming("claude", &id);
            assert!(procs.resuming("opencode", &id).is_empty());
            if got == want {
                assert!(procs.is_from(a.id().unwrap(), std::process::id()));
                assert!(!procs.is_from(a.id().unwrap(), b.id().unwrap()));
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("{got:?}, not {want:?}");
    }

    #[test]
    fn claudes_own_list_names_who_has_a_conversation_open() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".claude/sessions");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("41.json"), r#"{"pid":41,"sessionId":"one"}"#).unwrap();
        std::fs::write(dir.join("42.json"), r#"{"pid":42,"sessionId":"two"}"#).unwrap();
        std::fs::write(dir.join("43.json"), "not json").unwrap();
        std::fs::write(dir.join("41.abc.key"), "secret").unwrap();
        if std::env::var_os("CLAUDE_CONFIG_DIR").is_none() {
            assert_eq!(claude_registry(home.path(), "one"), [41]);
        }
        assert!(claude_registry(home.path(), "three").is_empty());
    }

    #[tokio::test]
    async fn one_that_is_replacing_its_program_is_still_seen() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join("claude");
        // It does nothing else, so many looks fall in between.
        std::fs::write(&claude, "#!/bin/sh\nexec \"$0\" \"$@\"\n").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let id = format!("ses-{}", uuid::Uuid::new_v4().simple());
        let mut child = tokio::process::Command::new(&claude)
            .args(["--resume", &id])
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        for look in 0..300 {
            let procs = Procs::read().await;
            assert_eq!(procs.resuming("claude", &id).len(), 1, "look {look}");
        }
        child.kill().await.unwrap();
        assert!(Procs::read().await.resuming("claude", &id).is_empty());
    }
}
