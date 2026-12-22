//! Is a terminal's shell waiting at its prompt, with nothing else running in
//! the terminal? Then closing the terminal loses nothing.
//!
//! `Some(false)` and `None` (can't be told) come to the same for a caller:
//! something may be running. Nothing is cached: a command started a moment ago
//! has to be seen.

const SHELLS: &[&str] = &[
    "bash", "zsh", "sh", "fish", "dash", "ksh", "nu", "csh", "tcsh", "pwsh",
];

fn is_shell(name: &str) -> bool {
    SHELLS.contains(&name.trim_start_matches('-'))
}

/// `shell` is the process the terminal was opened with: the leader of the
/// session that everything started in the terminal belongs to, jobs in the
/// background included.
pub fn at_prompt(shell: i32) -> Option<bool> {
    let p = imp::process(shell)?;
    if p.running || p.front != shell || !is_shell(&p.name) {
        return Some(false);
    }
    Some(!imp::anyone_else(shell, &p)?)
}

struct Process {
    name: String,
    /// The process group in front in its terminal.
    front: i32,
    /// On a processor right now, so not waiting for a command.
    running: bool,
    #[cfg(target_os = "linux")]
    session: i32,
    #[cfg(target_os = "macos")]
    tty: u32,
}

#[cfg(target_os = "linux")]
mod imp {
    use super::Process;

    pub fn process(pid: i32) -> Option<Process> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // `pid (comm) state ppid pgrp session tty_nr tpgid ...`; the name can
        // hold spaces and parentheses.
        let (open, close) = (stat.find('(')?, stat.rfind(')')?);
        let f: Vec<&str> = stat[close + 1..].split_whitespace().take(6).collect();
        Some(Process {
            name: stat[open + 1..close].to_string(),
            running: *f.first()? == "R",
            session: f.get(3)?.parse().ok()?,
            front: f.get(5)?.parse().ok()?,
        })
    }

    pub fn anyone_else(shell: i32, _: &Process) -> Option<bool> {
        let pids = std::fs::read_dir("/proc").ok()?.filter_map(|e| {
            let name = e.ok()?.file_name();
            name.to_str()?.parse::<i32>().ok()
        });
        Some(
            pids.filter(|pid| *pid != shell)
                .any(|pid| process(pid).is_some_and(|p| p.session == shell)),
        )
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Process;
    use std::mem::{size_of, MaybeUninit};

    /// `sys/proc_info.h`; not in the libc crate.
    const PROC_TTY_ONLY: u32 = 3;

    pub fn process(pid: i32) -> Option<Process> {
        let size = size_of::<libc::proc_bsdinfo>() as i32;
        let mut info = MaybeUninit::<libc::proc_bsdinfo>::zeroed();
        // SAFETY: the buffer is as large as said, and zeroed is valid for it.
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        if got != size {
            return None;
        }
        // SAFETY: filled in by the call above.
        let info = unsafe { info.assume_init() };
        let name = info
            .pbi_comm
            .iter()
            .take_while(|c| **c != 0)
            .map(|c| *c as u8)
            .collect();
        Some(Process {
            name: String::from_utf8(name).ok()?,
            front: info.e_tpgid as i32,
            // It counts one that sleeps as running, so it doesn't tell.
            running: false,
            tty: info.e_tdev,
        })
    }

    pub fn anyone_else(shell: i32, p: &Process) -> Option<bool> {
        // Everything with the same controlling terminal. There is room for a
        // few: that there is a second one is all that matters.
        let mut pids = [0i32; 64];
        // SAFETY: the buffer is as large as said.
        let bytes = unsafe {
            libc::proc_listpids(
                PROC_TTY_ONLY,
                p.tty,
                pids.as_mut_ptr().cast(),
                size_of::<[i32; 64]>() as i32,
            )
        };
        let n = usize::try_from(bytes).ok()? / size_of::<i32>();
        let seen = &pids[..n.min(pids.len())];
        // The shell itself has to be there, or this list says nothing.
        if !seen.contains(&shell) {
            return None;
        }
        Some(seen.iter().any(|pid| *pid != 0 && *pid != shell))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod imp {
    use super::Process;

    pub fn process(_: i32) -> Option<Process> {
        None
    }

    pub fn anyone_else(_: i32, _: &Process) -> Option<bool> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_that_is_not_there_can_not_be_told() {
        assert_eq!(at_prompt(i32::MAX - 1), None);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_shell_is_at_its_prompt_until_something_runs_in_its_terminal() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Write as _;
        use std::time::{Duration, Instant};

        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let mut cmd = CommandBuilder::new("bash");
        cmd.args(["--norc", "--noprofile", "-i"]);
        cmd.env("HISTFILE", "/dev/null");
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let shell = child.process_id().unwrap() as i32;
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || std::io::copy(&mut reader, &mut std::io::sink()));
        let mut to = pair.master.take_writer().unwrap();
        let mut run = |line: &str| {
            to.write_all(format!("{line}\r").as_bytes()).unwrap();
            to.flush().unwrap();
        };
        let becomes = |want: bool, what: &str| {
            let end = Instant::now() + Duration::from_secs(20);
            while at_prompt(shell) != Some(want) {
                assert!(Instant::now() < end, "{what}: {:?}", at_prompt(shell));
                std::thread::sleep(Duration::from_millis(20));
            }
        };

        becomes(true, "opened");
        run("sleep 1.5");
        becomes(false, "a command in front");
        becomes(true, "it ended");
        run("sleep 300 &");
        becomes(false, "a job in the background");
        run("kill %1; wait");
        becomes(true, "the job ended");
        // Started from a shell of its own, which is gone: not a child any more.
        run("(sleep 301 &)");
        becomes(false, "a job that belongs to nobody");
        run("pkill -f 'sleep 301'");
        becomes(true, "that ended too");
        run("while :; do :; done");
        std::thread::sleep(Duration::from_millis(300));
        #[cfg(target_os = "linux")]
        becomes(false, "a loop of the shell's own");
        child.kill().unwrap();
        child.wait().unwrap();
        #[cfg(target_os = "linux")]
        assert_eq!(at_prompt(shell), None);
    }
}
