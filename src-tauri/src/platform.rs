//! Cross-platform user-home + shell helpers.
//!
//! The rest of the codebase used to read `$HOME` directly, which is unset
//! on Windows and produced "HOME not set" install failures. Route every
//! callsite through `home_dir()` so Windows can fall back to `%USERPROFILE%`
//! (and, as a last resort, `%HOMEDRIVE%%HOMEPATH%`).

use std::path::PathBuf;

/// Resolve the current user's home directory. Returns `None` only when no
/// reasonable env-var hint is set (effectively never on a real user session).
pub fn home_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        if let Some(p) = std::env::var_os("USERPROFILE") {
            let pb = PathBuf::from(p);
            if !pb.as_os_str().is_empty() {
                return Some(pb);
            }
        }
        match (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH")) {
            (Some(drive), Some(path)) => {
                let mut s = drive;
                s.push(&path);
                let pb = PathBuf::from(s);
                if !pb.as_os_str().is_empty() {
                    return Some(pb);
                }
            }
            _ => {}
        }
        // POSIX-style $HOME is sometimes set under MSYS / Git-Bash; honor
        // it as a last resort so those shells aren't broken.
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
    } else {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
    }
}

/// Platform-default interactive shell argv for a fresh terminal pane.
/// Windows prefers PowerShell (always present); falls back to `cmd.exe` when
/// PowerShell isn't on PATH. POSIX defaults to the user's `$SHELL` or bash.
pub fn default_shell_argv() -> Vec<String> {
    #[cfg(windows)]
    {
        // Prefer PowerShell 7 (`pwsh`) when available; otherwise the inbox
        // `powershell.exe` (Windows PowerShell 5.1, ships with every supported
        // Windows version). Fall back to `cmd.exe` if neither resolves —
        // shouldn't happen on a real Windows box, but keeps the spawn path
        // honest.
        if which::which("pwsh").is_ok() {
            return vec!["pwsh".to_string(), "-NoLogo".to_string()];
        }
        if which::which("powershell").is_ok() {
            return vec!["powershell.exe".to_string(), "-NoLogo".to_string()];
        }
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        return vec![comspec];
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
        vec![shell, "-l".to_string()]
    }
}

/// Windows-only: prevents a console-subsystem child (node, bun, npm.cmd,
/// taskkill, wsl.exe, ...) spawned from this GUI process from popping up its
/// own visible console window. No effect on macOS/Linux.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Windows-only: starts the child as the root of a new process group, the
/// same isolation `std::os::unix::process::CommandExt::process_group(0)`
/// gives a detached daemon on unix (so it survives the parent GUI window
/// exiting/reloading and doesn't share the parent's Ctrl+C group).
#[cfg(windows)]
pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Windows-only: the child is made but doesn't run until its thread is resumed, so that it
/// can be put into a job before it starts anything (`executor::Tree`).
#[cfg(windows)]
pub const CREATE_SUSPENDED: u32 = 0x0000_0004;

/// Windows-only: lets the child leave the Job Object the parent runs in, so a
/// job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (some launchers, terminals and
/// CI runners wrap the app in one) doesn't take a detached child down with it.
/// Spawning with it fails with `ERROR_ACCESS_DENIED` when the job does not
/// allow breakaway; callers retry without it (see the executor's detach path).
#[cfg(windows)]
pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// Windows: the flags a detached child is created with — its own process group
/// (the `process_group(0)` analogue) and no console window. One definition so
/// the daemon launch (`pty::daemon_client`) and the executor's `detached` knob
/// can't drift apart.
#[cfg(windows)]
pub const DETACHED_PROCESS_FLAGS: u32 = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;

/// Shared helper so every spawn site opts out of the console-flash consistently,
/// instead of each callsite re-deriving the flag (or forgetting it). Implemented
/// for both `std::process::Command` and `tokio::process::Command`.
///
/// `creation_flags` *replaces* whatever flags were previously set rather than
/// merging with them, so a callsite that also needs additional Windows
/// creation flags (e.g. `CREATE_NEW_PROCESS_GROUP`) must OR them together
/// into a single `creation_flags(CREATE_NO_WINDOW | extra)` call of its own
/// instead of calling `no_console_window()` and a separate `creation_flags()`
/// — the second call would clobber the first.
pub trait NoConsoleWindow {
    fn no_console_window(&mut self) -> &mut Self;
}

impl NoConsoleWindow for std::process::Command {
    fn no_console_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

impl NoConsoleWindow for tokio::process::Command {
    fn no_console_window(&mut self) -> &mut Self {
        // tokio::process::Command exposes `creation_flags` as an inherent
        // Windows-only method (no CommandExt import needed, unlike std's).
        #[cfg(windows)]
        {
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_dir_resolves_on_unix() {
        // On the CI hosts we run, HOME is always set. Don't assert content —
        // just that we get *something* back.
        #[cfg(not(windows))]
        {
            if std::env::var_os("HOME").is_some() {
                assert!(home_dir().is_some());
            }
        }
    }

    #[test]
    fn default_shell_argv_non_empty() {
        let argv = default_shell_argv();
        assert!(!argv.is_empty());
        assert!(!argv[0].is_empty());
    }
}
