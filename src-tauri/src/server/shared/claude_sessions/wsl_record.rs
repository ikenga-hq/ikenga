//! The record of a Claude session that runs in WSL, read from Windows.
//!
//! It is in the distribution's own file system. `\\wsl$` would be a network path, and links in
//! there lead anywhere; so one small program inside reads it: `sh` with a fixed script, started
//! by Windows' own `wsl.exe`. What differs, the folder and the id, are arguments of their own,
//! and the script answers for that one record only, if it really lies in that folder.
//!
//! Starting it wakes WSL. That happens when a person looks at such a session and at no other
//! time. One that was started is asked again and again, a line for each question, so following a
//! session starts nothing. Nobody asking for a while ends it: its input closes.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::runtime::Handle;

use super::check_session_id;
use super::replay::Agent;
use crate::executor::{PipedOpts, SpawnSpec, StdioMode};
use crate::server::shared::wsl::{decode_wsl_output, distro_args, normalise_distro};
use crate::server::shared::wsl_health::valid_distro_name;

/// WSL starts first, and then the distribution.
const TO_START: Duration = Duration::from_secs(30);
const TO_ANSWER: Duration = Duration::from_secs(20);
const UNUSED: Duration = Duration::from_secs(20);
/// Asked for at once: little for a step, more and more for all of it.
const LEAST: usize = 64 * 1024;
const MOST: usize = 4 * 1024 * 1024;

/// For each `<from> <how many>` on its input: `<size> <how many follow>` and the bytes, or one
/// word for why not. The links are followed anew each time, so none can be put there later.
/// With a fourth argument it is the record of the agent which that call began: beside the
/// session's own, by the name in the fifth or by what Claude Code noted about each. No link there.
///
/// `stat` first, as not every `wc -c` knows a file's size without reading it.
const SCRIPT: &str = r#"
while read -r from len; do
  b=$(readlink -f "$1") && [ -d "$b" ] || { echo folder; continue; }
  f=$(readlink -f "$1/$2/$3.jsonl") && [ -f "$f" ] || {
    k=$(grep -o '"cleanupPeriodDays"[[:space:]]*:[[:space:]]*[0-9]*' "${1%/*}/settings.json" 2>/dev/null | head -n 1 | tr -dc 0-9)
    echo "gone $k"; continue; }
  case "$f" in "$b"/*) ;; *) echo elsewhere; continue;; esac
  if [ -n "$4" ]; then
    d="${f%.jsonl}"
    [ -d "$d" ] && [ ! -L "$d" ] && [ -d "$d/subagents" ] && [ ! -L "$d/subagents" ] || { echo agent; continue; }
    d="$d/subagents"; a="$d/agent-$5.jsonl"
    [ -n "$5" ] && [ -f "$a" ] || {
      m=$(find "$d/" -type f -name 'agent-*.meta.json' -exec grep -l "\"toolUseId\"[[:space:]]*:[[:space:]]*\"$4\"" {} + 2>/dev/null | head -n 1)
      a="${m%.meta.json}.jsonl"; }
    n="${a##*/agent-}"; n="${n%.jsonl}"
    case "$n" in ''|*[!0-9a-f]*) echo agent; continue;; esac
    [ -f "$a" ] && [ ! -L "$a" ] || { echo agent; continue; }
    f="$a"
  fi
  s=$(stat -c %s "$f" 2>/dev/null || wc -c < "$f") || exit 1
  n=$((s - from))
  [ "$n" -gt "$len" ] && n=$len
  [ "$n" -gt 0 ] || n=0
  echo "$((s)) $n"
  [ "$n" -eq 0 ] || tail -c "+$((from + 1))" "$f" | head -c "$n"
done
"#;

/// Where a session in WSL has its record, as Claude's hook there said.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize, serde::Serialize)]
pub struct InWsl {
    /// `None`: the one that is the default.
    pub distro: Option<String>,
    /// `/home/ada/.claude/projects/-home-ada-site/<session>.jsonl`
    pub record: String,
}

/// The arguments of the script. Somebody's text, so it has to have the form of a record's path.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Asked {
    distro: Option<String>,
    projects: String,
    project: String,
    session: String,
    agent: Option<Agent>,
}

impl Asked {
    fn of(at: &InWsl, session_id: &str, agent: Option<&Agent>) -> Result<Self, String> {
        check_session_id(session_id)?;
        if let Some(agent) = agent {
            agent.check()?;
        }
        let not = || "This isn't the path of a Claude record.".to_string();
        let distro = normalise_distro(at.distro.as_deref());
        if distro.as_deref().is_some_and(|d| !valid_distro_name(d)) {
            return Err("This isn't the name of a WSL distribution.".into());
        }
        let mut parts = at.record.rsplitn(3, '/');
        let (file, project, projects) = (parts.next(), parts.next(), parts.next());
        let (Some(file), Some(project), Some(projects)) = (file, project, projects) else {
            return Err(not());
        };
        let plain = |p: &str| !matches!(p, "" | "." | "..") && !p.contains(char::is_control);
        let ok = at.record.len() < 4096
            && file.strip_suffix(".jsonl") == Some(session_id)
            && plain(project)
            && projects.starts_with('/')
            && projects.ends_with("/projects")
            && projects[1..].split('/').all(plain);
        ok.then(|| Asked {
            distro,
            projects: projects.into(),
            project: project.into(),
            session: session_id.into(),
            agent: agent.cloned(),
        })
        .ok_or_else(not)
    }
}

/// Whether `at` has the form of the path of this session's record.
pub(super) fn is_record(at: &InWsl, session_id: &str) -> bool {
    Asked::of(at, session_id, None).is_ok()
}

/// Why there is nothing to read.
#[derive(Debug, Clone, PartialEq)]
pub enum Not {
    /// How long they are kept, if somebody set that.
    Gone(Option<u64>),
    Elsewhere,
    /// Claude's folder isn't there.
    Folder,
    /// The session's is there, but none of this agent.
    Agent,
    NoWsl,
    NoDistro,
    /// It didn't answer in time.
    Slow,
    Failed(String),
}

impl Not {
    pub fn status(&self) -> &'static str {
        match self {
            Not::Gone(_) => "gone",
            Not::Elsewhere => "elsewhere",
            Not::Folder => "noFolder",
            Not::Agent => "noAgent",
            Not::NoWsl => "noWsl",
            Not::NoDistro => "noDistro",
            Not::Slow => "slow",
            Not::Failed(_) => "wslFailed",
        }
    }
}

impl std::fmt::Display for Not {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Not::Gone(_) | Not::Elsewhere | Not::Folder => {
                "This session's record isn't there any more."
            }
            Not::Agent => "This agent's record isn't there any more.",
            Not::NoWsl => "WSL isn't there any more.",
            Not::NoDistro => "This WSL distribution isn't there any more.",
            Not::Slow => "WSL didn't answer in time.",
            Not::Failed(_) => "WSL couldn't read this session's record.",
        })
    }
}

/// How to get inside: `program`, then `before`, then what [`Way::args`] adds.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Way {
    program: OsString,
    before: Vec<OsString>,
    to_start: Duration,
    unused: Duration,
}

impl Way {
    /// Windows' own, by its full path: no other of that name is ever started.
    pub(super) fn windows() -> Result<Self, Not> {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let exe = std::path::Path::new(&root).join(r"System32\wsl.exe");
        if !cfg!(windows) || !exe.is_file() {
            return Err(Not::NoWsl);
        }
        Ok(Way {
            program: exe.into(),
            before: Vec::new(),
            to_start: TO_START,
            unused: UNUSED,
        })
    }

    #[cfg(test)]
    pub(super) fn of(program: OsString, before: Vec<OsString>) -> Self {
        let wait = Duration::from_secs(20);
        Way {
            program,
            before,
            to_start: wait,
            unused: wait,
        }
    }

    fn args(&self, asked: &Asked) -> Vec<OsString> {
        let record = [&asked.projects, &asked.project, &asked.session].map(OsString::from);
        let mut all = self.inside(asked.distro.as_deref(), SCRIPT, record);
        if let Some(Agent { call, id }) = &asked.agent {
            all.push(call.into());
            all.push(id.as_deref().unwrap_or_default().into());
        }
        all
    }

    pub(super) fn program(&self) -> &OsString {
        &self.program
    }

    pub(super) fn to_start(&self) -> Duration {
        self.to_start
    }

    /// To run `script` in there with `args`, which are nothing but its arguments.
    pub(super) fn inside(
        &self,
        distro: Option<&str>,
        script: &str,
        args: impl IntoIterator<Item = OsString>,
    ) -> Vec<OsString> {
        let mut all = self.before.clone();
        all.extend(distro_args(distro).into_iter().map(OsString::from));
        // `-e`: no shell of the person's, and nothing of their profile.
        let run = ["--cd", "/", "-e", "sh", "-c", script, "sh"];
        all.extend(run.map(OsString::from));
        all.extend(args);
        all
    }
}

// ─── the program that is asked ───────────────────────────────────────────────

struct Running {
    child: tokio::process::Child,
    to: tokio::process::ChildStdin,
    from: tokio::io::BufReader<tokio::process::ChildStdout>,
    answered: bool,
}

struct Asking {
    now: tokio::sync::Mutex<Option<Running>>,
    last: Mutex<Instant>,
}

type Key = (Way, Asked);
static ALL: LazyLock<Mutex<HashMap<Key, Arc<Asking>>>> = LazyLock::new(Default::default);

pub(super) const OPTS: PipedOpts = PipedOpts {
    stdin: StdioMode::Piped,
    stdout: StdioMode::Piped,
    stderr: StdioMode::Null,
    kill_on_drop: true,
    no_console_window: true,
    detached: false,
    new_process_group: false,
};

fn start(way: &Way, asked: &Asked) -> Result<Running, Not> {
    let mut spec = SpawnSpec::new(&way.program);
    for a in way.args(asked) {
        spec.arg(a);
    }
    let mut child = crate::executor::current()
        .spawn_piped(spec, OPTS)
        .map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => Not::NoWsl,
            _ => Not::Failed(e.to_string()),
        })?;
    match (child.stdin.take(), child.stdout.take()) {
        (Some(to), Some(from)) => Ok(Running {
            child,
            to,
            from: tokio::io::BufReader::new(from),
            answered: false,
        }),
        _ => Err(Not::Failed("it has no input or output".into())),
    }
}

impl Running {
    /// The size of the record, and the bytes at `from`.
    async fn ask(&mut self, from: u64, len: usize) -> Result<(u64, Vec<u8>), Not> {
        let failed = |e: io::Error| Not::Failed(e.to_string());
        // One that is over already says why on its output.
        let asked = format!("{from} {len}\n");
        let sent = self.to.write_all(asked.as_bytes()).await;
        let mut line = Vec::new();
        let mut head = (&mut self.from).take(4096);
        head.read_until(b'\n', &mut line).await.map_err(failed)?;
        let said = String::from_utf8_lossy(&line).into_owned();
        let mut words = said.trim_end().split(' ');
        match (words.next(), words.next().map(str::parse::<u64>)) {
            (Some("gone"), days) => return Err(Not::Gone(days.and_then(Result::ok))),
            (Some("elsewhere"), _) => return Err(Not::Elsewhere),
            (Some("folder"), _) => return Err(Not::Folder),
            (Some("agent"), _) => return Err(Not::Agent),
            (Some(size), Some(Ok(n))) if sent.is_ok() && n <= len as u64 => {
                if let Ok(size) = size.parse() {
                    let mut bytes = vec![0; n as usize];
                    self.from.read_exact(&mut bytes).await.map_err(failed)?;
                    self.answered = true;
                    return Ok((size, bytes));
                }
            }
            _ => {}
        }
        // Not the script: `wsl.exe` itself, in UTF-16.
        let mut rest = (&mut self.from).take(4096);
        let _ = rest.read_to_end(&mut line).await;
        Err(Not::Failed(decode_wsl_output(&line).trim().to_string()))
    }
}

impl Asking {
    /// Again from the start if the one that ran is over.
    async fn ask(&self, key: &Key, from: u64, len: usize) -> Result<(u64, Vec<u8>), Not> {
        let mut now = self.now.lock().await;
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        for again in [true, false] {
            let known = now.is_some();
            if now.is_none() {
                *now = Some(start(&key.0, &key.1)?);
            }
            let Some(running) = now.as_mut() else { break };
            let limit = if running.answered {
                TO_ANSWER.min(key.0.to_start)
            } else {
                key.0.to_start
            };
            let said = tokio::time::timeout(limit, running.ask(from, len)).await;
            match said {
                Ok(Err(Not::Failed(why))) => {
                    *now = None;
                    if !(known && again) {
                        tracing::warn!(target: "ikenga::wsl", "a session's record: {why}");
                        return Err(Not::Failed(why));
                    }
                }
                Ok(said) => return said,
                Err(_) => {
                    *now = None;
                    return Err(Not::Slow);
                }
            }
        }
        Err(Not::Failed(String::new()))
    }
}

/// Ends the program once nobody has asked for a while.
async fn end_unused(key: Key, asking: Arc<Asking>) {
    let after = key.0.unused;
    loop {
        tokio::time::sleep(after / 4).await;
        let unused = || {
            let last = asking.last.lock().unwrap_or_else(|e| e.into_inner());
            last.elapsed() > after
        };
        if !unused() {
            continue;
        }
        let mut now = asking.now.lock().await;
        if !unused() {
            continue;
        }
        ALL.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        if let Some(running) = now.take() {
            end(running).await;
        }
        return;
    }
}

/// Its input closes, and it goes by itself. Ending `wsl.exe` first would leave it to WSL.
async fn end(running: Running) {
    let Running {
        mut child,
        to,
        from,
        ..
    } = running;
    drop((to, from));
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
}

// ─── what the reader sees of it ──────────────────────────────────────────────

/// A record that was found. Only for a thread that may wait.
#[derive(Clone)]
pub struct WslRecord {
    key: Key,
    asking: Arc<Asking>,
    on: Handle,
}

/// The record and how long it is.
pub fn find(
    at: &InWsl,
    session_id: &str,
    agent: Option<&Agent>,
) -> Result<Result<(WslRecord, u64), Not>, String> {
    let asked = Asked::of(at, session_id, agent)?;
    #[cfg(test)]
    if let Some(way) = tests::WAY.with_borrow(Clone::clone) {
        return Ok(find_by(way, asked));
    }
    #[cfg(windows)]
    if let Some(d) = asked.distro.as_deref() {
        // As Windows has it in its registry: asking that wakes nothing.
        if crate::server::shared::wsl::launch_identity(Some(d)).is_none() {
            return Ok(Err(Not::NoDistro));
        }
    }
    Ok(Way::windows().and_then(|way| find_by(way, asked)))
}

fn find_by(way: Way, asked: Asked) -> Result<(WslRecord, u64), Not> {
    let on = Handle::try_current().map_err(|e| Not::Failed(e.to_string()))?;
    let key = (way, asked);
    let mut all = ALL.lock().unwrap_or_else(|e| e.into_inner());
    let asking = all.entry(key.clone()).or_insert_with(|| {
        let new = Arc::new(Asking {
            now: Default::default(),
            last: Mutex::new(Instant::now()),
        });
        on.spawn(end_unused(key.clone(), new.clone()));
        new
    });
    let asking = asking.clone();
    drop(all);
    let record = WslRecord { key, asking, on };
    let (size, _) = record.ask(0, 0)?;
    Ok((record, size))
}

impl WslRecord {
    fn ask(&self, from: u64, len: usize) -> Result<(u64, Vec<u8>), Not> {
        self.on.block_on(self.asking.ask(&self.key, from, len))
    }

    pub fn opened(&self, at: u64) -> impl BufRead + '_ {
        BufReader::with_capacity(
            LEAST,
            Pieces {
                record: self,
                at,
                next: LEAST,
                piece: io::Cursor::default(),
            },
        )
    }
}

struct Pieces<'a> {
    record: &'a WslRecord,
    at: u64,
    next: usize,
    piece: io::Cursor<Vec<u8>>,
}

impl Read for Pieces<'_> {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        if self.piece.position() == self.piece.get_ref().len() as u64 {
            let (_, bytes) = self
                .record
                .ask(self.at, self.next)
                .map_err(|e| io::Error::other(e.to_string()))?;
            self.at += bytes.len() as u64;
            self.next = (self.next * 4).min(MOST);
            self.piece = io::Cursor::new(bytes);
        }
        Read::read(&mut self.piece, into)
    }
}

#[cfg(test)]
#[path = "wsl_record_tests.rs"]
pub(super) mod tests;
