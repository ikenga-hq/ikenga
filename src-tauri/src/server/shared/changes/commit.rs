//! Commit what is ticked, and undo that commit.
//!
//! This is the one place that runs the project's own code: the person's hooks
//! and signing run as they would for `git commit` in a terminal. So it starts
//! only from [`start`], which only the Commit button's command calls: no
//! background job, and no iyke route.
//!
//! **Exactly what is ticked.** The index is copied while `index.lock` is held
//! and checked against what the person saw, and `git commit` is given that
//! copy (`GIT_INDEX_FILE`, as `git commit -a` does for its own). Whatever an
//! agent stages while a slow hook runs stays staged and stays out. A hook that
//! stages (a formatter) works on the copy; its changes are carried into the
//! real index afterwards, for paths nobody touched meanwhile.
//!
//! **On top of what the person saw.** Git itself refuses to move a branch that
//! moved while its hooks ran. For the instant before git reads `HEAD`, the new
//! commit's parent is checked afterwards and the commit is taken back if it is
//! not the expected one.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWriteExt as _};

use super::read::{is_oid, Repo, Snapshot};
use super::write::{blocked_words, in_use_by_git, lock_name, IndexLock};
use super::super::win_path;
use super::*;
use crate::executor::{PipedOpts, SpawnSpec, StdioMode};

/// How long hooks and signing may take in all.
pub const TIME_LIMIT: Duration = Duration::from_secs(30 * 60);
/// Between asking a stopped commit to end and ending it.
const STOP_GRACE: Duration = Duration::from_secs(5);
/// How long a hook's leftovers may hold the output open.
const DRAIN_GRACE: Duration = Duration::from_secs(2);
/// Only the end of a long output is kept.
const OUTPUT_KEEP: usize = 128 * 1024;
pub(super) const MESSAGE_MAX: usize = 64 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRequest {
    pub message: String,
    /// What the person saw: the last commit, the branch, everything staged,
    /// and each file with a tick.
    pub head: Option<String>,
    pub branch: Option<String>,
    pub staged: String,
    pub files: Vec<Item>,
}

/// How a commit stands.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: String,
    /// `running` | `committed` | `failed` | `stopped` | `timedOut`.
    pub state: &'static str,
    /// For `failed`: `check` (a hook said no) | `signing` | `moved` | `git` |
    /// `locked` ([`Self::lock`]) | `unsure` (it may have been made after all).
    pub reason: Option<&'static str>,
    /// A lock of git's that is there after a commit that wasn't made: another git is at it, or
    /// this one was ended just then. Named, never deleted.
    pub lock: Option<String>,
    /// What the hooks and git printed.
    pub output: String,
    pub seconds: u64,
    /// Seconds since something was last printed, while it runs.
    pub quiet: u64,
    pub oid: Option<String>,
    pub files: u32,
    /// Files a hook changed in the commit.
    pub changed_by_hook: Vec<String>,
    pub message: String,
}

struct Run {
    id: String,
    message: String,
    /// The member of a share who made it; the owner is `None`.
    member: Option<String>,
    files: u32,
    started: Instant,
    output: Mutex<Vec<u8>>,
    /// When something was last printed.
    heard: Mutex<Instant>,
    stop: tokio::sync::Notify,
    stopping: AtomicBool,
    end: Mutex<Option<End>>,
}

#[derive(Clone)]
struct End {
    state: &'static str,
    reason: Option<&'static str>,
    oid: Option<String>,
    changed_by_hook: Vec<String>,
    seconds: u64,
    note: Option<String>,
    lock: Option<String>,
}

impl Run {
    fn ended(&self) -> Option<End> {
        self.end.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn progress(&self) -> Progress {
        let end = self.ended();
        let mut output =
            String::from_utf8_lossy(&self.output.lock().unwrap_or_else(|e| e.into_inner()))
                .into_owned();
        if let Some(note) = end.as_ref().and_then(|e| e.note.as_ref()) {
            if !output.is_empty() && !output.ends_with('\n') {
                output.push('\n');
            }
            output.push_str(note);
        }
        Progress {
            id: self.id.clone(),
            state: end.as_ref().map_or("running", |e| e.state),
            reason: end.as_ref().and_then(|e| e.reason),
            lock: end.as_ref().and_then(|e| e.lock.clone()),
            output,
            seconds: end
                .as_ref()
                .map_or(self.started.elapsed().as_secs(), |e| e.seconds),
            quiet: match end {
                Some(_) => 0,
                None => (self.heard.lock().unwrap_or_else(|e| e.into_inner()))
                    .elapsed()
                    .as_secs(),
            },
            oid: end.as_ref().and_then(|e| e.oid.clone()),
            files: self.files,
            changed_by_hook: end.map(|e| e.changed_by_hook).unwrap_or_default(),
            message: self.message.clone(),
        }
    }
}

/// The last commit of each project started in this process.
static RUNS: LazyLock<Mutex<HashMap<PathBuf, Arc<Run>>>> = LazyLock::new(Default::default);

fn run_of(root: &Path) -> Option<Arc<Run>> {
    RUNS.lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(root)
        .cloned()
}

pub(super) fn is_live(root: &Path) -> bool {
    run_of(root).is_some_and(|r| r.ended().is_none())
}

/// Remember a member's commit that is there, so they can undo it.
pub(super) fn known(root: &Path, member: &str, message: &str, files: u32, oid: String) -> Progress {
    let run = Arc::new(Run {
        id: uuid::Uuid::new_v4().simple().to_string(),
        message: message.to_string(),
        member: Some(member.to_string()),
        files,
        started: Instant::now(),
        output: Default::default(),
        heard: Mutex::new(Instant::now()),
        stop: tokio::sync::Notify::new(),
        stopping: AtomicBool::new(false),
        end: Mutex::new(Some(End {
            state: "committed",
            reason: None,
            oid: Some(oid),
            changed_by_hook: Vec::new(),
            seconds: 0,
            note: None,
            lock: None,
        })),
    });
    RUNS.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(root.to_path_buf(), run.clone());
    run.progress()
}

/// The running commit's id, so a window opened meanwhile can show it.
pub(super) fn running(root: &Path) -> Option<String> {
    run_of(root)
        .filter(|r| r.ended().is_none())
        .map(|r| r.id.clone())
}

#[cfg(test)]
pub(super) fn last_id(root: &Path) -> Option<String> {
    run_of(root).map(|r| r.id.clone())
}

/// Run `f` in the instant between the check of a request and git's start.
#[cfg(test)]
pub(super) fn before_git(root: &Path, f: impl FnOnce() + Send + 'static) {
    BEFORE_GIT
        .lock()
        .unwrap()
        .insert(root.to_path_buf(), Box::new(f));
}
#[cfg(test)]
type Between = Box<dyn FnOnce() + Send>;
#[cfg(test)]
static BEFORE_GIT: LazyLock<Mutex<HashMap<PathBuf, Between>>> = LazyLock::new(Default::default);

/// Start committing. The answer carries `view.committing`; ask [`progress`]
/// from there.
pub async fn start(place: &Place, req: &CommitRequest) -> Result<Reply, String> {
    start_within(place, req, TIME_LIMIT).await
}

pub(super) async fn start_within(
    place: &Place,
    req: &CommitRequest,
    limit: Duration,
) -> Result<Reply, String> {
    let r = start_inner(place, req, limit).await;
    settle(place, r).await
}

fn moved() -> Fail {
    refuse(
        "moved",
        "Something changed since you looked. Nothing was committed.",
    )
}

/// The request still describes how things are.
pub(super) fn check(snap: &Snapshot, req: &CommitRequest) -> Result<u32, Fail> {
    if let Some(b) = snap.blocked {
        return Err(refuse("blocked", blocked_words(b)));
    }
    if snap.detached || snap.branch.is_none() {
        return Err(refuse(
            "detached",
            "You’re not on a branch, so a commit here could get lost. Switch to one in a terminal.",
        ));
    }
    if snap.head != req.head || snap.branch != req.branch {
        return Err(moved());
    }
    let ticked: Vec<_> = snap.files.iter().filter(|f| f.tick != "out").collect();
    if let Some(f) = ticked
        .iter()
        .find(|f| f.lock == Some(super::read::CHANGING))
    {
        return Err(refuse_path(
            "changed",
            &f.path,
            format!("{} is still being written. Nothing was committed.", f.path),
        ));
    }
    for f in &ticked {
        if !req
            .files
            .iter()
            .any(|i| i.path == f.path && i.seen == f.seen)
        {
            return Err(refuse_path(
                "changed",
                &f.path,
                format!(
                    "{} changed since you looked. Nothing was committed.",
                    f.path
                ),
            ));
        }
    }
    if snap.staged != req.staged || req.files.len() != ticked.len() {
        return Err(moved());
    }
    if ticked.is_empty() {
        return Err(refuse("nothing", "Nothing is ticked."));
    }
    if !snap.identity {
        return Err(refuse(
            "identity",
            "Git doesn’t know your name and email yet.",
        ));
    }
    Ok(ticked.len() as u32)
}

async fn start_inner(place: &Place, req: &CommitRequest, limit: Duration) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    if is_live(&place.root) {
        return Err(refuse("busy", "A commit is already running."));
    }
    let message = req.message.trim();
    if message.is_empty() {
        return Err(refuse("message", "Write a message first."));
    }
    if message.contains('\0') || message.len() > MESSAGE_MAX {
        return Err(refuse("message", "That message can’t be used. Shorten it."));
    }
    let git_dir = Repo::need(place).await?.git_dir.clone();
    let lock = IndexLock::take(&git_dir)?;
    let (repo, snap) = Repo::look(place).await?;
    let files = check(&snap, req)?;
    // The sandbox's index is a copy taken under the lock and is what `check`
    // just read. It becomes the commit's own.
    let before = repo.entries(&repo.index_path()).await?;
    drop(lock);

    let run = Arc::new(Run {
        id: uuid::Uuid::new_v4().simple().to_string(),
        message: message.to_string(),
        member: None,
        files,
        started: Instant::now(),
        output: Default::default(),
        heard: Mutex::new(Instant::now()),
        stop: tokio::sync::Notify::new(),
        stopping: AtomicBool::new(false),
        end: Mutex::new(None),
    });
    RUNS.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(place.root.clone(), run.clone());
    let job = Job {
        place: place.clone(),
        repo,
        before,
        expected: snap.head,
        branch: snap.branch.unwrap_or_default(),
        run: run.clone(),
        limit,
    };
    tokio::spawn(async move {
        let run = job.run.clone();
        // A panic must not leave the project "committing" for good.
        let end = match tokio::spawn(job.go()).await {
            Ok(end) => end,
            Err(e) => End {
                note: Some(format!("The commit ended unexpectedly: {e}")),
                ..failed("git")
            },
        };
        *run.end.lock().unwrap_or_else(|e| e.into_inner()) = Some(End {
            seconds: run.started.elapsed().as_secs(),
            ..end
        });
    });
    Ok(Reply::default())
}

/// How the commit `id` stands. `None`: not known here (the app restarted).
pub fn progress(place: &Place, id: &str) -> Option<Progress> {
    run_of(&place.root)
        .filter(|r| r.id == id)
        .map(|r| r.progress())
}

/// Ask the commit `id` to stop.
pub fn stop(place: &Place, id: &str) -> bool {
    match run_of(&place.root).filter(|r| r.id == id && r.ended().is_none()) {
        Some(r) => {
            r.stopping.store(true, Ordering::SeqCst);
            r.stop.notify_one();
            true
        }
        None => false,
    }
}

fn failed(reason: &'static str) -> End {
    End {
        state: "failed",
        reason: Some(reason),
        oid: None,
        changed_by_hook: Vec::new(),
        seconds: 0,
        note: None,
        lock: None,
    }
}

struct Job {
    place: Place,
    /// Holds the commit's private index; removed when this is dropped.
    repo: Repo,
    before: std::collections::BTreeMap<Vec<u8>, (u32, String)>,
    expected: Option<String>,
    branch: String,
    run: Arc<Run>,
    limit: Duration,
}

/// What git holds for the instant it moves `branch`, if that is there.
fn lock_of_the_branch(git_dir: &Path, branch: &str) -> Option<PathBuf> {
    // A second work tree has its own `HEAD`, and the branches with the first.
    let common = std::fs::read_to_string(git_dir.join("commondir"));
    let common = git_dir.join(common.unwrap_or_default().trim());
    let locks = [
        git_dir.join("HEAD.lock"),
        common.join("refs/heads").join(format!("{branch}.lock")),
    ];
    (locks.into_iter()).find(|l| std::fs::symlink_metadata(l).is_ok())
}

/// What asks for the passphrase of a key. Git's own shell on Windows sets it, but here there is
/// none, and `ssh-keygen` would ask in a console nobody sees. `has`: whether the person has a
/// variable set; what they have is left as it is.
pub(super) fn asking(has: impl Fn(&str) -> bool, gits_own: Option<PathBuf>) -> Vec<(&'static str, PathBuf)> {
    let mut set = Vec::new();
    if !has("SSH_ASKPASS") {
        match gits_own {
            Some(ask) => set.push(("SSH_ASKPASS", ask)),
            None => return set,
        }
    }
    // Without a terminal and without this it isn't used, theirs neither.
    if !has("SSH_ASKPASS_REQUIRE") && !has("DISPLAY") {
        set.push(("SSH_ASKPASS_REQUIRE", "force".into()));
    }
    set
}

/// The window for a passphrase that comes with git for Windows.
pub(super) async fn gits_own_asking(root: &Path) -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(ask) = ASKS.lock().unwrap().get(root) {
        return Some(ask.clone());
    }
    let mut spec = persons_git(root);
    spec.arg("--exec-path");
    let out = super::super::git::run_fed(spec, None, 4096, 5).await.ok()?;
    let core = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim_end());
    let program = core.parent()?.parent()?.join("bin/git-askpass.exe");
    // The script needs git's own ssh, the program doesn't.
    [program, core.join("git-gui--askpass")]
        .into_iter()
        .find(|p| p.is_absolute() && p.is_file())
}

/// What asks instead in a test, where nobody can answer a window.
#[cfg(test)]
pub(super) static ASKS: LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> =
    LazyLock::new(Default::default);

/// Git's own variables would point it at another repository or index.
pub(super) fn persons_git(root: &Path) -> SpawnSpec {
    let mut spec = SpawnSpec::new(super::super::git::program(root));
    spec.env_clear().current_dir(win_path::for_git(root));
    for (k, v) in super::super::chi_exec::scrubbed_env(std::env::vars_os()) {
        // Windows takes a name in any case for the same.
        let name = match cfg!(windows) {
            true => k.to_string_lossy().to_uppercase(),
            false => k.to_string_lossy().into_owned(),
        };
        let who = name.starts_with("GIT_AUTHOR_")
            || name.starts_with("GIT_COMMITTER_")
            || name.starts_with("GIT_CONFIG_")
            || name.starts_with("GIT_SSH");
        if !name.starts_with("GIT_") || who {
            spec.env(k, v);
        }
    }
    spec.env("PATH", crate::runtime::augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(up) = root.parent() {
        spec.env("GIT_CEILING_DIRECTORIES", win_path::for_git(up));
    }
    spec
}

async fn keep_tail(from: Option<impl AsyncRead + Unpin>, run: Arc<Run>) {
    let Some(mut from) = from else { return };
    let mut buf = [0u8; 8192];
    while let Ok(n) = from.read(&mut buf).await {
        if n == 0 {
            break;
        }
        *run.heard.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        let mut out = run.output.lock().unwrap_or_else(|e| e.into_inner());
        out.extend_from_slice(&buf[..n]);
        if out.len() > OUTPUT_KEEP * 2 {
            let cut = out.len() - OUTPUT_KEEP;
            out.drain(..cut);
        }
    }
}

impl Job {
    async fn go(self) -> End {
        match self.try_go().await {
            Ok(end) => end,
            Err(e) => End {
                note: Some(e),
                ..failed("git")
            },
        }
    }

    async fn try_go(&self) -> Result<End, String> {
        #[cfg(test)]
        {
            let f = BEFORE_GIT.lock().unwrap().remove(&self.place.root);
            if let Some(f) = f {
                f();
            }
        }
        let index = self.repo.index_path();
        let mut spec = persons_git(&self.place.root);
        spec.env("GIT_INDEX_FILE", win_path::for_git(&index));
        if cfg!(windows) {
            let has = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
            for (k, v) in asking(has, gits_own_asking(&self.place.root).await) {
                spec.env(k, v);
            }
        }
        // Nothing of ours should start a clean-up in the background.
        spec.args(["-c", "maintenance.auto=false", "-c", "gc.auto=0"])
            .args(["commit", "--quiet", "--no-status", "--file=-"]);
        let opts = PipedOpts {
            stdin: StdioMode::Piped,
            stdout: StdioMode::Piped,
            stderr: StdioMode::Piped,
            kill_on_drop: true,
            no_console_window: true,
            detached: false,
            new_process_group: true,
        };
        let (mut child, tree) = crate::executor::current()
            .spawn_tree(spec, opts)
            .map_err(|e| format!("git could not be started: {e}"))?;
        if let Some(mut to) = child.stdin.take() {
            let _ = to.write_all(self.run.message.as_bytes()).await;
            let _ = to.write_all(b"\n").await;
        }
        let mut readers = tokio::spawn({
            let (out, err, run) = (child.stdout.take(), child.stderr.take(), self.run.clone());
            async move { tokio::join!(keep_tail(out, run.clone()), keep_tail(err, run)) }
        });

        let mut timed_out = false;
        let status = tokio::select! {
            s = child.wait() => Some(s),
            _ = self.run.stop.notified() => None,
            _ = tokio::time::sleep(self.limit) => { timed_out = true; None }
        };
        let status = match status {
            Some(s) => s,
            None => {
                let asked = match tree.ask() {
                    true => tokio::time::timeout(STOP_GRACE, child.wait()).await.ok(),
                    false => None,
                };
                tree.end();
                let status = match asked {
                    Some(s) => s,
                    None => {
                        let _ = child.start_kill();
                        child.wait().await
                    }
                };
                // Its hooks are gone as well before anything is said or looked at.
                let until = Instant::now() + DRAIN_GRACE;
                while !tree.is_empty() && Instant::now() < until {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                status
            }
        }
        .map_err(|e| format!("waiting for git: {e}"))?;
        // A process a hook left behind may still hold the output open.
        if tokio::time::timeout(DRAIN_GRACE, &mut readers)
            .await
            .is_err()
        {
            readers.abort();
        }

        // What git did, not what it said: a stop can land after the commit.
        let made = super::super::git::read_again(|| self.find(&index)).await;
        let made = match made {
            Ok(m) => m,
            // It may well be there: saying it isn't could have it made twice.
            Err(e) => {
                return Ok(End {
                    note: Some(e),
                    ..failed("unsure")
                })
            }
        };
        let Some((oid, parent)) = made else {
            let output =
                String::from_utf8_lossy(&self.run.output.lock().unwrap_or_else(|e| e.into_inner()))
                    .into_owned();
            let lock = lock_of_the_branch(&self.repo.git_dir, &self.branch)
                .map(|l| lock_name(&self.repo.git_dir, &l));
            if self.run.stopping.load(Ordering::SeqCst) {
                return Ok(End {
                    state: "stopped",
                    reason: None,
                    lock,
                    ..failed("git")
                });
            }
            if timed_out {
                return Ok(End {
                    state: "timedOut",
                    reason: None,
                    lock,
                    ..failed("git")
                });
            }
            if status.success() {
                return Err("git said it committed, but the commit can’t be found".into());
            }
            if lock.is_some() {
                return Ok(End {
                    lock,
                    ..failed("locked")
                });
            }
            return Ok(failed(self.why(&output).await));
        };
        if parent != self.expected {
            return self.take_back(&oid, parent.as_deref()).await;
        }
        let changed = self.carry_over(&index).await;
        let (changed_by_hook, note) = match changed {
            Ok(c) => (c, None),
            Err(e) => (
                Vec::new(),
                Some(format!(
                    "The commit is made, but what the checks changed is still shown as staged: {e}"
                )),
            ),
        };
        Ok(End {
            state: "committed",
            reason: None,
            oid: Some(oid),
            changed_by_hook,
            seconds: 0,
            note,
            lock: None,
        })
    }

    /// The commit of our index made since we looked, with its parent.
    async fn find(&self, index: &Path) -> Result<Option<(String, Option<String>)>, String> {
        let head = self
            .real(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
            .await?;
        let Some(head) = head.filter(|h| is_oid(h)) else {
            return Ok(None);
        };
        if Some(&head) == self.expected.as_ref() {
            return Ok(None);
        }
        let tree = self.repo.tree_of(index).await?;
        let mut args = vec![
            "log",
            "--first-parent",
            "--no-show-signature",
            "--max-count=50",
        ];
        args.extend(["--format=%H %T %P", head.as_str()]);
        let not = self.expected.as_ref().map(|e| format!("^{e}"));
        if let Some(n) = &not {
            args.push(n);
        }
        args.push("--");
        let list = self.real(&args).await?.unwrap_or_default();
        Ok(list.lines().find_map(|l| {
            let f: Vec<&str> = l.split(' ').collect();
            (f.get(1) == Some(&tree.as_str()))
                .then(|| (f[0].to_string(), f.get(2).map(|p| p.to_string())))
        }))
    }

    /// Git against the real repository, with nothing of it run.
    async fn real(&self, args: &[&str]) -> Result<Option<String>, String> {
        real_git(&self.place.root, &self.repo.git_dir, args).await
    }

    /// Someone committed in the instant between our check and git's. Our
    /// commit would undo theirs, so it goes: the branch steps back by exactly
    /// that one commit, or not at all.
    async fn take_back(&self, oid: &str, parent: Option<&str>) -> Result<End, String> {
        let at = format!("refs/heads/{}", self.branch);
        let back = match parent {
            Some(p) => {
                self.real(&["update-ref", "-m", "ikenga: take back", &at, p, oid])
                    .await?
            }
            None => None,
        };
        Ok(End {
            note: back.is_none().then(|| {
                format!(
                    "Another commit landed at the same moment. Check {} before going on.",
                    &oid[..7]
                )
            }),
            ..failed("moved")
        })
    }

    /// Why git said no, from what it printed. Anything a hook could have
    /// caused, in a project that has hooks, is the check's.
    async fn why(&self, output: &str) -> &'static str {
        let says = |w: &[&str]| w.iter().any(|w| output.contains(w));
        if says(&["cannot lock ref", "but expected"]) {
            return "moved";
        }
        if says(&[
            "failed to sign",
            "gpg failed",
            "Couldn't sign",
            "Couldn't load public key",
            // Of `ssh-keygen`, whose words git passes on.
            "Load key ",
        ]) {
            return "signing";
        }
        let asked = self.repo.asked().await;
        // Said once the hooks are through, for a signature as for a disk that is full.
        if says(&["failed to write commit object"]) && asked.as_ref().is_ok_and(|a| a.signs) {
            return "signing";
        }
        if asked.is_ok_and(|a| a.hooks) {
            "check"
        } else {
            "git"
        }
    }

    /// What hooks staged in the commit's index, staged in the real one too,
    /// except where someone else staged since. Returns the paths.
    async fn carry_over(&self, index: &Path) -> Result<Vec<String>, String> {
        let after = self.repo.entries(index).await?;
        let paths: std::collections::BTreeSet<_> = self.before.keys().chain(after.keys()).collect();
        let changed: Vec<_> = paths
            .into_iter()
            .filter(|p| self.before.get(*p) != after.get(*p))
            .collect();
        if changed.is_empty() {
            return Ok(Vec::new());
        }
        let mut lock = None;
        for _ in 0..50 {
            match IndexLock::take(&self.repo.git_dir) {
                Ok(l) => {
                    lock = Some(l);
                    break;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
        let lock = lock.ok_or("another git command is using the project")?;
        let repo = match Repo::need(&self.place).await {
            Ok(r) => r,
            Err(_) => return Err("the project is gone".into()),
        };
        let real = repo.entries(&repo.index_path()).await?;
        let width = after.values().next().map_or(40, |(_, o)| o.len());
        let mut lines = Vec::new();
        let zero = "0".repeat(width);
        for p in changed
            .iter()
            .filter(|p| real.get(**p) == self.before.get(**p))
        {
            let (mode, oid) = after
                .get(*p)
                .map_or((0, zero.as_str()), |(m, o)| (*m, o.as_str()));
            lines.extend(format!("{mode:o} {oid} 0\t").into_bytes());
            lines.extend_from_slice(p);
            lines.push(0);
        }
        let new = repo.write_index(lines).await?;
        blocking(move || lock.commit(&new)).await??;
        Ok(changed
            .into_iter()
            .map(|p| String::from_utf8_lossy(p).into_owned())
            .collect())
    }
}

/// Git on the real git directory, for the few things a sandbox can't do (its
/// refs). Hooks, fsmonitor and the person's config are off.
pub(super) async fn real_git(
    root: &Path,
    git_dir: &Path,
    args: &[&str],
) -> Result<Option<String>, String> {
    let mut spec = super::super::git::hardened_spec(root, git_dir, args);
    for (k, v) in [
        ("GIT_COMMITTER_NAME", "Ikenga"),
        ("GIT_COMMITTER_EMAIL", "ikenga@localhost"),
    ] {
        spec.env(k, v);
    }
    // `hardened_spec` pins these to a sandbox; here git finds its own.
    spec.env
        .vars
        .retain(|(k, _)| k != "GIT_COMMON_DIR" && k != "GIT_OBJECT_DIRECTORY");
    let out = super::super::git::run_fed(spec, None, 1024 * 1024, 15).await?;
    Ok(out
        .success
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()))
}

/// Undo the commit `oid`: the branch steps back one and everything in it is
/// ticked again. Only while it is the newest commit here, nobody else can have
/// it, and nothing was staged since.
pub async fn undo(place: &Place, oid: &str) -> Result<Reply, String> {
    let r = undo_inner(place, oid).await;
    settle(place, r).await
}

/// [`undo`] for a member of a share: only what they committed here themselves,
/// last of all.
pub async fn undo_for(place: &Place, oid: &str, member: &str) -> Result<Reply, String> {
    let theirs = run_of(&place.root).is_some_and(|r| {
        r.member.as_deref() == Some(member) && r.ended().and_then(|e| e.oid).as_deref() == Some(oid)
    });
    if !theirs {
        let no = refuse(
            "notYours",
            "Only the owner can undo this commit: someone else made it, or it isn’t the last one made here.",
        );
        return settle(place, Err(no)).await;
    }
    undo(place, oid).await
}

/// [`stop`] for a member: theirs are made in a moment, so what runs is the
/// owner's, and goes on.
pub fn stop_for(place: &Place, id: &str, member: &str) -> bool {
    run_of(&place.root).is_some_and(|r| r.member.as_deref() == Some(member)) && stop(place, id)
}

async fn undo_inner(place: &Place, oid: &str) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    if !is_oid(oid) {
        return Err(Fail::Error("not a commit".into()));
    }
    if is_live(&place.root) {
        return Err(refuse("busy", "A commit is running."));
    }
    let git_dir = Repo::need(place).await?.git_dir.clone();
    let _lock = IndexLock::take(&git_dir)?;
    let (repo, snap) = Repo::look(place).await?;
    if let Some(b) = snap.blocked {
        return Err(refuse("blocked", blocked_words(b)));
    }
    let Some(branch) = snap.branch.as_ref().filter(|_| !snap.detached) else {
        return Err(refuse("detached", "You’re not on a branch any more."));
    };
    if snap.head.as_deref() != Some(oid) {
        return Err(refuse(
            "notTip",
            "There’s a newer commit on top of it, so it can’t be undone here.",
        ));
    }
    if snap.files.iter().any(|f| f.index != f.head) {
        return Err(refuse(
            "stagedSince",
            "Something was ticked since. Untick it first, then undo.",
        ));
    }
    let real = |args: Vec<String>| {
        let (root, dir) = (place.root.clone(), git_dir.clone());
        async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            real_git(&root, &dir, &args).await
        }
    };
    let remote = real(vec![
        "for-each-ref".into(),
        "--count=1".into(),
        format!("--contains={oid}"),
        "--format=%(refname:short)".into(),
        "refs/remotes".into(),
    ])
    .await?
    .ok_or_else(|| Fail::Error("git could not tell whether it was pushed".into()))?;
    if !remote.is_empty() {
        return Err(refuse(
            "pushed",
            format!("It was already pushed to {remote}, so it can’t be undone here."),
        ));
    }
    let about = repo
        .text(&[
            "log",
            "-1",
            "--no-show-signature",
            "--format=%P%n%B",
            oid,
            "--",
        ])
        .await?
        .ok_or_else(|| Fail::Error("the commit could not be read".into()))?;
    // `text` trims, so a first commit's empty parent line is already gone.
    let first = about.lines().next().unwrap_or("");
    let parents: Vec<&str> = first.split(' ').filter(|p| is_oid(p)).collect();
    let message = if parents.is_empty() {
        about.clone()
    } else {
        about
            .split_once('\n')
            .map_or("", |(_, m)| m)
            .trim()
            .to_string()
    };
    let at = format!("refs/heads/{branch}");
    let why = "ikenga: undo commit".to_string();
    let args = match parents[..] {
        [] => vec![
            "update-ref".into(),
            "-m".into(),
            why,
            "-d".into(),
            at,
            oid.into(),
        ],
        [p] => vec![
            "update-ref".into(),
            "-m".into(),
            why,
            at,
            p.into(),
            oid.into(),
        ],
        _ => return Err(refuse("merge", "It’s a merge, so it can’t be undone here.")),
    };
    if real(args).await?.is_none() {
        return Err(match lock_of_the_branch(&git_dir, &branch) {
            Some(l) => refuse("locked", in_use_by_git(&git_dir, &l)),
            None => moved_since(),
        });
    }
    Ok(Reply {
        message: Some(message),
        ..Default::default()
    })
}

fn moved_since() -> Fail {
    refuse("notTip", "The branch moved just now. Nothing was undone.")
}
