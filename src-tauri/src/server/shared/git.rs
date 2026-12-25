//! The `{{branch}}` action variable (G-ACTIONS §8.2): the branch checked out
//! at a work tree, read from `.git/HEAD` — no subprocess. Shared by the
//! desktop's `action_git_branch` (`commands::action_exec`, which passes a
//! reader that admits everything, exactly as it always read) and the daemon's
//! arm (WP-19 slice 6, which admits only paths inside its fs allowlist and
//! outside its own state).

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::untracked;
use super::win_path::{self, leads_away};

/// The branch checked out at `root`, read from `.git/HEAD` (no subprocess).
/// `None` when `root` is not a git work tree or HEAD is detached.
pub fn git_branch_at(root: &Path) -> Option<String> {
    git_branch_at_with(root, &|_| true)
}

/// Whether a file system may take `name` for `.git`: in other letter cases,
/// with what Windows drops from the end of a name, as its short name (`GIT~1`)
/// or a stream of it (`.git::$INDEX_ALLOCATION`), and with the characters macOS
/// ignores. Git refuses the same names in a commit (`core.protectNTFS`,
/// `core.protectHFS`).
pub fn is_git_name(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    let plain: String = name
        .split(':')
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| {
            !matches!(*c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
                | '\u{206a}'..='\u{206f}' | '\u{feff}')
        })
        .collect::<String>()
        .to_lowercase();
    let plain = plain.trim_end_matches([' ', '.']);
    let short = plain.strip_prefix("git~");
    plain == ".git" || short.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// [`git_branch_at`], consulting `may_read` before touching `<root>/.git`
/// and before reading the `HEAD` it resolves to (which, for a worktree or
/// submodule, is wherever the `.git` file's `gitdir:` line points — a path the
/// caller did not name). A path `may_read` refuses reads as `None`: no branch.
pub fn git_branch_at_with(root: &Path, may_read: &dyn Fn(&Path) -> bool) -> Option<String> {
    let dot_git = root.join(".git");
    if leads_away(&dot_git, root) || !may_read(&dot_git) {
        return None;
    }
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        // A worktree / submodule: `.git` is a file `gitdir: <path>`.
        let text = std::fs::read_to_string(&dot_git).ok()?;
        let target = text
            .lines()
            .find_map(|line| line.strip_prefix("gitdir:"))?
            .trim();
        let path = PathBuf::from(target);
        if path.is_absolute() {
            path
        } else {
            root.join(path)
        }
    };
    let head_path = git_dir.join("HEAD");
    if leads_away(&head_path, root) || !may_read(&head_path) {
        return None;
    }
    let head = std::fs::read_to_string(head_path).ok()?;
    head.trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_string)
}

/// 1 MiB cap on `git status` output.
pub const GIT_STATUS_OUTPUT_CAP: u64 = 1024 * 1024;
/// 5-second timeout for `git status`.
pub const GIT_STATUS_TIMEOUT_SECS: u64 = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusResult {
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub detached: bool,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<GitFileChange>,
    pub unstaged: Vec<GitFileChange>,
    pub untracked: Vec<GitFileChange>,
    pub conflicted: Vec<GitFileChange>,
    pub modified: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub path: String,
}

/// Strip wrapping quotes if git quoted a path with spaces or special chars.
fn unquote_path(p: &str) -> String {
    let p = p.trim();
    if p.starts_with('"') && p.ends_with('"') && p.len() >= 2 {
        &p[1..p.len() - 1]
    } else {
        p
    }
    .to_string()
}

/// Parse stdout of `git status --porcelain=v2 --branch`.
pub fn parse_porcelain_v2(stdout: &str) -> GitStatusResult {
    let mut branch_head: Option<String> = None;
    let mut head_oid: Option<String> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut detached = false;

    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut conflicted = Vec::new();

    for line in stdout.lines() {
        let line = line.trim_end();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# ") {
            if let Some(head) = rest.strip_prefix("branch.head ") {
                let head = head.trim();
                if head == "(detached)" || head == "(none)" {
                    detached = true;
                } else {
                    branch_head = Some(head.to_string());
                }
            } else if let Some(oid) = rest.strip_prefix("branch.oid ") {
                let oid = oid.trim();
                if oid != "(initial)" && !oid.is_empty() {
                    head_oid = Some(oid.to_string());
                }
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                for part in ab.split_whitespace() {
                    if let Some(a) = part.strip_prefix('+') {
                        ahead = a.parse().unwrap_or(0);
                    } else if let Some(b) = part.strip_prefix('-') {
                        behind = b.parse().unwrap_or(0);
                    }
                }
            }
        } else if let Some(path) = line.strip_prefix("? ") {
            untracked.push(GitFileChange {
                path: unquote_path(path),
            });
        } else if let Some(rest) = line.strip_prefix("u ") {
            // Unmerged: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                conflicted.push(GitFileChange {
                    path: unquote_path(parts[9]),
                });
            }
        } else if let Some(rest) = line.strip_prefix("1 ") {
            // Ordinary change: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let parts: Vec<&str> = rest.splitn(8, ' ').collect();
            if parts.len() == 8 {
                let xy = parts[0];
                let path_clean = unquote_path(parts[7]);
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.');
                let y = chars.next().unwrap_or('.');
                if x != '.' {
                    staged.push(GitFileChange {
                        path: path_clean.clone(),
                    });
                }
                if y != '.' {
                    unstaged.push(GitFileChange { path: path_clean });
                }
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            // Renamed/copied: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path><TAB><origPath>
            let parts: Vec<&str> = rest.splitn(9, ' ').collect();
            if parts.len() == 9 {
                let xy = parts[0];
                let path_tab = parts[8];
                let path = path_tab.split('\t').next().unwrap_or(path_tab);
                let path_clean = unquote_path(path);
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.');
                let y = chars.next().unwrap_or('.');
                if x != '.' {
                    staged.push(GitFileChange {
                        path: path_clean.clone(),
                    });
                }
                if y != '.' {
                    unstaged.push(GitFileChange { path: path_clean });
                }
            }
        }
    }

    let effective_branch = if detached {
        head_oid.as_ref().map(|s| s.chars().take(7).collect())
    } else {
        branch_head
    };
    // A file that was staged and then edited again is in two lists, and one file.
    let modified = [&staged, &unstaged, &untracked, &conflicted]
        .into_iter()
        .flatten()
        .map(|c| c.path.as_str())
        .collect::<std::collections::HashSet<_>>()
        .len();

    GitStatusResult {
        branch: effective_branch,
        head_sha: head_oid,
        detached,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        conflicted,
        modified,
    }
}

/// Why a repository isn't read, whatever is tried. The window tells these apart
/// by their words: `src/lib/shell/git-refusals.json` has them too, and a test
/// below holds the two together.
pub(crate) mod refusal {
    /// Windows only: the private folder needs links, and none there leads off this computer.
    pub const NETWORK: &str = "Ikenga can’t read git in a network folder or in WSL yet";
    pub const NO_GIT: &str = "Git isn’t installed on this computer";
    pub const ALTERNATES: &str =
        "this repository uses alternate object stores, which are not supported here";
    pub const REF_STORAGE: &str = "this repository's ref storage is not supported here";
    pub const GIT_IS_A_LINK: &str = "`.git` is a symlink; refusing to read it";
    /// After the name of the link.
    pub const LINK_INSIDE: &str = "is a symlink inside the repository; refusing to follow it";
    pub const OUTSIDE: &str = "`.git` points outside the readable roots";
}

/// Where `root`'s git directory is, or `None` when `root` is not a work tree
/// root. `root/.git` must be a real directory (pinned as `GIT_DIR`) or a
/// `gitdir:` file (worktree / submodule) whose target `may_read` admits. A
/// symlinked `.git` is refused: it would read some other repository's index
/// through a project the caller may read. Git is never left to *discover* a
/// repository above `root`, so a project that is a subdirectory of a larger
/// repo reads as "not a repository" instead of listing paths outside itself.
pub fn resolve_git_dir(
    root: &Path,
    may_read: &dyn Fn(&Path) -> bool,
) -> Result<Option<PathBuf>, String> {
    let dot_git = root.join(".git");
    let meta = match std::fs::symlink_metadata(&dot_git) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if meta.file_type().is_symlink() {
        return Err(refusal::GIT_IS_A_LINK.to_string());
    }
    if meta.is_dir() {
        return Ok(Some(dot_git));
    }
    let text = read_small_text(&dot_git, 8192).map_err(|e| format!("read .git file: {e}"))?;
    let target = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .ok_or_else(|| "`.git` file has no `gitdir:` line".to_string())?
        .trim();
    let path = PathBuf::from(target);
    let path = if path.is_absolute() {
        path
    } else {
        root.join(path)
    };
    if leads_away(&path, root) {
        return Err(refusal::OUTSIDE.to_string());
    }
    let canon = path
        .canonicalize()
        .map_err(|e| format!("`.git` gitdir target is unreadable: {e}"))?;
    if !may_read(&canon) {
        return Err(refusal::OUTSIDE.to_string());
    }
    Ok(Some(canon))
}

/// What a hardened git run returned.
pub(crate) struct GitOut {
    pub(crate) success: bool,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: String,
}

/// Which git is started for something in the project `within` is in. On Windows by its whole path, from the folders
/// of `PATH`: none that depends on where one is, none on another computer, and none that is
/// really in the project, however it is written. If there is none, a place that can't have one,
/// so that nobody looks for it by name: it is then said that git isn't installed.
pub(crate) fn program(within: &Path) -> PathBuf {
    if !cfg!(windows) {
        return "git".into();
    }
    let has_git = |d: &&Path| std::fs::symlink_metadata(d.join(".git")).is_ok();
    let root = within.ancestors().find(has_git).unwrap_or(within);
    static FOUND: LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> = LazyLock::new(Default::default);
    let mut found = FOUND.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(git) = found.get(root).filter(|p| p.is_file()) {
        return git.clone();
    }
    let git = program_in(
        path_dirs(),
        Some(root),
        crate::platform::home_dir().as_deref(),
    );
    match git {
        Some(git) => {
            found.insert(root.to_path_buf(), git.clone());
            git
        }
        None => no_program(),
    }
}

/// [`program`] for what isn't done in a project.
pub(crate) fn program_anywhere() -> PathBuf {
    match cfg!(windows) {
        true => program_in(path_dirs(), None, None).unwrap_or_else(no_program),
        false => "git".into(),
    }
}

fn path_dirs() -> impl Iterator<Item = PathBuf> {
    std::env::split_paths(crate::runtime::augmented_path())
}

fn no_program() -> PathBuf {
    let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    Path::new(&windows).join("no git found").join("git.exe")
}

fn program_in(
    dirs: impl Iterator<Item = PathBuf>,
    root: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    // Windows takes any case for the same, so all is compared in one.
    let real = |p: &Path| {
        let p = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        PathBuf::from(p.to_string_lossy().to_lowercase())
    };
    // Who opens their whole home as a project has their own programs in it.
    let root = root.map(real);
    let root = root.filter(|r| !home.is_some_and(|h| real(h).starts_with(r)));
    dirs.filter(|d| d.is_absolute())
        .map(|d| d.join("git.exe"))
        .filter(|p| !leads_away(p, Path::new("")) && p.is_file())
        .find(|p| !root.as_ref().is_some_and(|r| real(p).starts_with(r)))
}

/// The `-c` pairs and env every hardened invocation shares. `git_dir` is the
/// private sandbox git directory (see [`GitSandbox`]), never the repository's
/// own: the repo's config is not read at all.
pub(crate) fn hardened_spec(
    root: &Path,
    git_dir: &Path,
    tail: &[&str],
) -> crate::executor::SpawnSpec {
    use crate::executor::SpawnSpec;
    let (root, git_dir) = (&win_path::for_git(root), &win_path::for_git(git_dir));
    let mut spec = SpawnSpec::new(program(root));
    spec.current_dir(root);
    spec.env("GIT_CONFIG_NOSYSTEM", "1");
    spec.env("GIT_CONFIG_GLOBAL", "/dev/null");
    spec.env("GIT_OPTIONAL_LOCKS", "0");
    spec.env("GIT_TERMINAL_PROMPT", "0");
    spec.env("PAGER", "cat");
    spec.env("GIT_PAGER", "cat");
    // Pin the repository and the work tree: no discovery above `root`, and no
    // `core.worktree` to move the work tree (the sandbox config has none, and
    // `GIT_WORK_TREE` wins over it regardless).
    spec.env("GIT_DIR", git_dir);
    spec.env("GIT_WORK_TREE", root);
    // Everything else that could redirect where git reads from, pinned to the
    // sandbox (or neutralised), whatever the daemon's own environment holds.
    spec.env("GIT_COMMON_DIR", git_dir);
    spec.env("GIT_INDEX_FILE", git_dir.join("index"));
    spec.env("GIT_OBJECT_DIRECTORY", git_dir.join("objects"));
    spec.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", "");
    spec.env("GIT_CONFIG_COUNT", "0");
    spec.env("GIT_CONFIG_PARAMETERS", "");
    // Stable English diagnostics: `is_not_a_repo` matches git's own message.
    spec.env("LC_ALL", "C");
    if let Some(parent) = root.parent() {
        spec.env("GIT_CEILING_DIRECTORIES", parent);
    }
    let mut args: Vec<String> = vec![
        "--no-pager".into(),
        "--no-optional-locks".into(),
        "-c".into(),
        "core.fsmonitor=false".into(),
        "-c".into(),
        "core.hooksPath=/dev/null".into(),
        "-c".into(),
        "core.quotepath=false".into(),
        "-c".into(),
        "core.attributesFile=/dev/null".into(),
        "-c".into(),
        "core.untrackedCache=false".into(),
        "-c".into(),
        "diff.external=".into(),
        "-c".into(),
        "diff.textconv=false".into(),
        "-c".into(),
        format!("safe.directory={}", root.to_string_lossy()),
    ];
    if cfg!(windows) {
        // Else a file whose path has more than 260 letters is missing for git.
        args.extend(["-c".into(), "core.longpaths=true".into()]);
    }
    args.extend(tail.iter().map(|s| s.to_string()));
    spec.args(args);
    spec
}

pub(crate) fn spawn_words(e: &std::io::Error, cwd: Option<&Path>) -> String {
    // The same is said of a folder that isn't there.
    if e.kind() == std::io::ErrorKind::NotFound && cwd.map_or(true, Path::is_dir) {
        refusal::NO_GIT.to_string()
    } else {
        format!("spawn git: {e}")
    }
}

/// What git knows in `root`, mode and path, and what is new there and not ignored. For Windows,
/// where git can't be left to look for new files itself (see [`untracked`]).
pub(crate) async fn known_and_new(
    root: &Path,
    git_dir: &Path,
) -> Result<(Vec<(u32, String)>, Vec<String>), String> {
    let list = hardened_spec(root, git_dir, &["ls-files", "-s", "-z"]);
    let out = run_fed(list, None, MAX_INDEX_BYTES, GIT_STATUS_TIMEOUT_SECS).await?;
    if !out.success {
        return Err(format!("git ls-files failed: {}", out.stderr.trim()));
    }
    let known: Vec<(u32, String)> = String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter_map(|r| {
            let (head, path) = r.split_once('\t')?;
            let mode = u32::from_str_radix(head.split(' ').next()?, 8).ok()?;
            Some((mode, path.to_string()))
        })
        .collect();
    let ask = hardened_spec(root, git_dir, &untracked::ASK);
    let new = untracked::find(root, known.clone(), ask).await?;
    Ok((known, new))
}

/// Run `spec` with a timeout and a stdout cap. Output past `cap` kills git and
/// is an error: a clipped status would read as a smaller, wrong one.
async fn run_capped(spec: crate::executor::SpawnSpec, cap: u64) -> Result<GitOut, String> {
    run_fed(spec, None, cap, GIT_STATUS_TIMEOUT_SECS).await
}

/// [`run_capped`] with bytes for git's stdin and a chosen timeout.
pub(crate) async fn run_fed(
    spec: crate::executor::SpawnSpec,
    stdin: Option<Vec<u8>>,
    cap: u64,
    timeout_secs: u64,
) -> Result<GitOut, String> {
    use crate::executor::{PipedOpts, StdioMode};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    #[cfg(test)]
    let spec = {
        let mut spec = spec;
        killed::apply(&mut spec);
        spec
    };
    let opts = PipedOpts {
        stdin: if stdin.is_some() {
            StdioMode::Piped
        } else {
            StdioMode::Null
        },
        stdout: StdioMode::Piped,
        stderr: StdioMode::Piped,
        kill_on_drop: true,
        no_console_window: true,
        detached: false,
        new_process_group: false,
    };
    let cwd = spec.cwd.clone();
    let mut child = crate::executor::current()
        .spawn_piped(spec, opts)
        .map_err(|e| spawn_words(&e, cwd.as_deref()))?;

    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    let mut overflow = false;

    let mut feed = child.stdin.take().zip(stdin);
    let read_task = async {
        let stdin_fut = async {
            if let Some((mut to, bytes)) = feed.take() {
                // A git that stopped reading says why on stderr.
                let _ = to.write_all(&bytes).await;
                let _ = to.shutdown().await;
            }
        };
        let stdout_fut = async {
            if let Some(mut out) = child.stdout.take() {
                let mut limited = (&mut out).take(cap + 1);
                let _ = limited.read_to_end(&mut stdout_bytes).await;
            }
        };
        let stderr_fut = async {
            if let Some(mut err) = child.stderr.take() {
                let mut limited = (&mut err).take(64 * 1024);
                let _ = limited.read_to_end(&mut stderr_bytes).await;
            }
        };
        tokio::join!(stdin_fut, stdout_fut, stderr_fut);
        if stdout_bytes.len() as u64 > cap {
            overflow = true;
            let _ = child.start_kill();
        }
        child.wait().await
    };

    let status = match tokio::time::timeout(Duration::from_secs(timeout_secs), read_task).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => return Err(format!("git wait: {e}")),
        Err(_) => {
            let _ = child.start_kill();
            return Err(format!("git timed out after {timeout_secs}s"));
        }
    };
    if overflow {
        return Err(format!("git output exceeded {cap} bytes"));
    }
    // Not a kind of "no": git says those itself, with an exit code. The caps
    // and the timeout above are the only times this ends git, and both have
    // already returned.
    #[cfg(unix)]
    if let Some(n) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Err(format!("{ENDED_BY}{n}"));
    }
    Ok(GitOut {
        success: status.success(),
        stdout: stdout_bytes,
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
    })
}

/// Only on Windows, see [`GitSandbox::outdated`].
pub(crate) const PACKED: &str = "bad object: the branches were packed meanwhile";
const ENDED_BY: &str = "git was ended by signal ";

/// The work tree or the object store changed while git read it.
///
/// Git maps a file into memory to compare it. One that is cut short at that
/// moment (`std::fs::write` does it, and so does any editor that writes in
/// place) ends git with SIGBUS and not a word; a small one is "short read"
/// instead. A commit made meanwhile can put its objects where the sandbox
/// hasn't looked. Each is a reason to read again, never an answer.
pub(crate) fn moved_under_us(e: &str) -> bool {
    // Windows, of a file or folder that git is just replacing or deleting.
    let in_use = ["(os error 5)", "(os error 32)", "(os error 33)", "(os error 303)"];
    let in_use = cfg!(windows) && in_use.iter().any(|w| e.contains(w));
    in_use || e.contains(ENDED_BY) || cut_short(e) || {
        [
            "bad object",
            "unable to read",
            "bad revision",
            "Not a valid object",
            "missing object",
            // The files it lists and the lines it shows were read at two
            // moments, and don't match (`changes::parts`).
            "git's diff could not be read",
        ]
        .iter()
        .any(|w| e.contains(w))
    }
}

fn cut_short(e: &str) -> bool {
    #[cfg(unix)]
    if e.contains(ENDED_BY) && e.ends_with(&format!("{ENDED_BY}{}", libc::SIGBUS)) {
        return true;
    }
    [
        "short read while indexing",
        "failed to insert into database",
        "Unable to hash",
        "unable to index file",
        // Our own reads of the same files (`changes::disk`).
        "grew while it was read",
        "Too many levels of symbolic links",
    ]
    .iter()
    .any(|w| e.contains(w))
}

/// What to say when reading again didn't help.
pub(crate) fn gave_up(e: String) -> String {
    if cut_short(&e) || e == PACKED {
        "The files here keep changing. Try again in a moment.".into()
    } else {
        e
    }
}

/// Waits before each time something is read again, in ms.
pub(crate) const AGAIN_AFTER: [u64; 5] = [20, 60, 150, 300, 500];

/// Run `read` until nothing moves under it, a few times.
pub(crate) async fn read_again<T, F, Fut>(mut read: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    for wait in AGAIN_AFTER {
        match read().await {
            Err(e) if moved_under_us(&e) => tokio::time::sleep(Duration::from_millis(wait)).await,
            r => return r,
        }
    }
    read().await.map_err(gave_up)
}

/// `git status` of the repository at `root`, or `None` where there is none.
pub async fn read_git_status(
    root: &Path,
    may_read: impl Fn(&Path) -> bool + Clone + Send + 'static,
) -> Result<Option<GitStatusResult>, String> {
    read_again(|| {
        let may_read = may_read.clone();
        async move {
            match prepare_git_paths(root.to_path_buf(), may_read).await? {
                Some(paths) => run_hardened_git_status(root, paths).await,
                None => Ok(None),
            }
        }
    })
    .await
}

/// Stand in for git in the tests: end the next runs of a subcommand in a
/// folder with a signal, or do something around them.
#[cfg(test)]
pub(crate) mod killed {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{LazyLock, Mutex};

    type Plan = HashMap<PathBuf, (String, String, u32)>;
    static PLAN: LazyLock<Mutex<Plan>> = LazyLock::new(Default::default);

    pub fn next(root: &Path, subcommand: &str, signal: i32, times: u32) {
        around(root, subcommand, &format!("kill -{signal} $$"), times);
    }

    /// Run this shell script in place of git, which is its `"$@"`.
    pub fn around(root: &Path, subcommand: &str, script: &str, times: u32) {
        let plan = (subcommand.to_string(), script.to_string(), times);
        PLAN.lock().unwrap().insert(root.to_path_buf(), plan);
    }

    /// How many are still to come.
    pub fn left(root: &Path) -> u32 {
        PLAN.lock().unwrap().get(root).map_or(0, |p| p.2)
    }

    pub fn apply(spec: &mut crate::executor::SpawnSpec) {
        let Some(root) = &spec.cwd else { return };
        let mut plan = PLAN.lock().unwrap();
        let Some((sub, script, times)) = plan.get_mut(root) else {
            return;
        };
        if *times == 0 || !spec.args.iter().any(|a| a == sub.as_str()) {
            return;
        }
        *times -= 1;
        let git = std::mem::replace(&mut spec.program, "/bin/sh".into());
        let args = std::mem::take(&mut spec.args);
        spec.args = vec!["-c".into(), script.as_str().into(), "sh".into(), git];
        spec.args.extend(args);
    }
}

/// Only git's own "not a repository" message means "not a repository". Any
/// other failure (a corrupt index, a missing object, a shallow repo we could
/// not describe...) is an error, never a quiet "no chip".
pub(crate) fn is_not_a_repo(out: &GitOut) -> bool {
    out.stderr.contains("not a git repository")
}

/// Read a small regular file without ever blocking on it: `O_NONBLOCK` (a FIFO
/// opens at once instead of waiting for a writer), `O_NOFOLLOW`, then `fstat`
/// on the open descriptor must say "regular file" and a size within `max`.
/// A repository is untrusted input; `.git/HEAD` as a FIFO must not park a
/// worker thread.
pub(crate) fn read_regular_capped(path: &Path, max: u64) -> std::io::Result<Vec<u8>> {
    read_regular_capped_mtime(path, max).map(|(b, _)| b)
}

/// [`read_regular_capped`] plus the file's mtime, taken from the open
/// descriptor BEFORE the bytes are read: if the file is rewritten in between,
/// the (older) mtime is the conservative one for git's racy-entry check.
fn read_regular_capped_mtime(
    path: &Path,
    max: u64,
) -> std::io::Result<(Vec<u8>, Option<std::time::SystemTime>)> {
    use std::io::Read as _;
    if leads_away(path, path) {
        return Err(std::io::Error::other("not a file on this computer"));
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    if meta.len() > max {
        return Err(std::io::Error::other(format!(
            "file is larger than {max} bytes"
        )));
    }
    let mtime = meta.modified().ok();
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > max {
        return Err(std::io::Error::other(format!(
            "file is larger than {max} bytes"
        )));
    }
    Ok((buf, mtime))
}

fn read_small_text(path: &Path, max: u64) -> std::io::Result<String> {
    String::from_utf8(read_regular_capped(path, max)?)
        .map_err(|_| std::io::Error::other("not valid UTF-8"))
}

/// Largest `index` / `sharedindex.*` read and copied (a clipped index would be
/// a wrong status).
const MAX_INDEX_BYTES: u64 = 128 * 1024 * 1024;
/// Directory entries visited while checking `refs/` and `objects/` for
/// symlinks. Past it the repository is "too large to verify", an error.
const MAX_SCAN_ENTRIES: usize = 1_000_000;

/// Refuse any symlink anywhere under `dir`. A symlink in `refs/` or `objects/`
/// lets a repository make git read a ref / pack / object from wherever the
/// serving principal can read, past the allowlist.
fn scan_no_symlinks(dir: &Path, budget: &mut usize, depth: u8) -> Result<(), String> {
    if depth > 64 {
        return Err("repository directories are nested too deeply to verify".to_string());
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        // Git tidied up just now (`git gc`): no link is in what is gone.
        Err(e) if depth > 0 && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("read repository directory: {e}")),
    };
    for entry in rd {
        let entry = entry.map_err(|e| format!("read repository directory: {e}"))?;
        *budget = budget
            .checked_sub(1)
            .ok_or_else(|| "repository is too large to verify (run `git gc`)".to_string())?;
        let ft = entry
            .file_type()
            .map_err(|e| format!("read repository directory: {e}"))?;
        if ft.is_symlink() {
            return Err(format!(
                "`{}` {}",
                entry.file_name().to_string_lossy(),
                refusal::LINK_INSIDE
            ));
        }
        if ft.is_dir() {
            scan_no_symlinks(&entry.path(), budget, depth + 1)?;
        } else if !ft.is_file() {
            // A FIFO / socket / device: git would block on it until the
            // timeout. Refuse it up front instead of tying up a git process.
            return Err(format!(
                "`{}` is not a regular file inside the repository; refusing it",
                entry.file_name().to_string_lossy()
            ));
        }
    }
    Ok(())
}

fn is_fanout_dir(name: &str) -> bool {
    name.len() == 2 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `true` when an `info/alternates` body names at least one store.
fn names_alternates(body: &str) -> bool {
    body.lines().any(|l| {
        let l = l.trim();
        !l.is_empty() && !l.starts_with('#')
    })
}

/// A path git must never be told to `lstat`: absolute, or climbing out with `..`.
pub(crate) fn escapes_root(path: &[u8]) -> bool {
    if cfg!(windows) && win_path::escapes(&String::from_utf8_lossy(path)) {
        return true;
    }
    path.first() == Some(&b'/') || path.split(|b| *b == b'/').any(|c| c == b"..")
}

/// Read a variable-length offset the way git's index v4 does.
fn index_varint(buf: &[u8], pos: &mut usize) -> Option<usize> {
    let mut c = *buf.get(*pos)?;
    *pos += 1;
    let mut val = (c & 127) as usize;
    while c & 128 != 0 {
        val = val.checked_add(1)?;
        c = *buf.get(*pos)?;
        *pos += 1;
        val = val.checked_mul(128)?.checked_add((c & 127) as usize)?;
    }
    Some(val)
}

/// Parse an index with `hash` -byte object ids. `Ok(link)` carries the split-index
/// `link` extension's data when present. `Err(Bad)` = this is not an index with
/// that hash width; `Err(Escape)` = an entry names a path outside the root.
enum IndexErr {
    Bad,
    Escape,
}

fn parse_index(buf: &[u8], hash: usize) -> Result<Option<Vec<u8>>, IndexErr> {
    if buf.len() < 12 + hash || &buf[..4] != b"DIRC" {
        return Err(IndexErr::Bad);
    }
    let version = u32::from_be_bytes(buf[4..8].try_into().unwrap());
    if !(2..=4).contains(&version) {
        return Err(IndexErr::Bad);
    }
    let count = u32::from_be_bytes(buf[8..12].try_into().unwrap()) as usize;
    let end = buf.len() - hash;
    let mut pos = 12usize;
    let mut prev: Vec<u8> = Vec::new();
    for _ in 0..count {
        let fixed = 40 + hash + 2;
        let start = pos;
        let flags_at = start + 40 + hash;
        let flags = u16::from_be_bytes(
            buf.get(flags_at..flags_at + 2)
                .ok_or(IndexErr::Bad)?
                .try_into()
                .unwrap(),
        );
        let mut name_at = start + fixed;
        if version >= 3 && flags & 0x4000 != 0 {
            name_at += 2;
        }
        if name_at > end {
            return Err(IndexErr::Bad);
        }
        let path: Vec<u8>;
        if version == 4 {
            let mut p = name_at;
            let strip = index_varint(&buf[..end], &mut p).ok_or(IndexErr::Bad)?;
            if strip > prev.len() {
                return Err(IndexErr::Bad);
            }
            let nul = buf[p..end]
                .iter()
                .position(|b| *b == 0)
                .ok_or(IndexErr::Bad)?;
            let mut full = prev[..prev.len() - strip].to_vec();
            full.extend_from_slice(&buf[p..p + nul]);
            pos = p + nul + 1;
            path = full;
        } else {
            let nul = buf[name_at..end]
                .iter()
                .position(|b| *b == 0)
                .ok_or(IndexErr::Bad)?;
            path = buf[name_at..name_at + nul].to_vec();
            pos = start + ((name_at - start + nul + 8) & !7);
            if pos > end {
                return Err(IndexErr::Bad);
            }
        }
        if escapes_root(&path) {
            return Err(IndexErr::Escape);
        }
        prev = path;
    }
    // Extensions, then exactly the trailing checksum.
    let mut link = None;
    while pos < end {
        let head = buf.get(pos..pos + 8).ok_or(IndexErr::Bad)?;
        let size = u32::from_be_bytes(head[4..8].try_into().unwrap()) as usize;
        let data = buf
            .get(pos + 8..pos + 8 + size)
            .filter(|_| pos + 8 + size <= end)
            .ok_or(IndexErr::Bad)?;
        if &head[..4] == b"link" {
            link = Some(data.to_vec());
        }
        pos += 8 + size;
    }
    if pos != end {
        return Err(IndexErr::Bad);
    }
    Ok(link)
}

/// Check an index (or shared index) before git sees it: every entry path must
/// stay inside the work tree. Git `lstat`s each entry, so an entry such as
/// `../../x` would make the arm an existence oracle for files outside the
/// root. Returns the split-index `link` data, if any.
fn scan_index(buf: &[u8]) -> Result<Option<Vec<u8>>, String> {
    for hash in [20usize, 32] {
        match parse_index(buf, hash) {
            Ok(link) => return Ok(link),
            Err(IndexErr::Escape) => {
                return Err("the index names a path outside the project; refusing".to_string())
            }
            Err(IndexErr::Bad) => continue,
        }
    }
    Err("the repository index is not in a recognised format".to_string())
}

/// The repository's files a status run needs, resolved to canonical paths that
/// `may_read` admitted and checked. Built synchronously by
/// [`resolve_git_paths`] (on a blocking thread, under a timeout) so the
/// caller's reader never has to live across an `await`.
#[cfg_attr(test, derive(Debug))]
pub struct GitPaths {
    /// The repo's `config` (in the common dir for a linked worktree), read only
    /// as data for an allowlist of keys; `None` when the file is absent.
    config: Option<PathBuf>,
    /// `(name inside the sandbox, bytes)`: HEAD, the index and any shared
    /// index. COPIED, not linked, so what was checked is what git reads.
    files: Vec<(String, Vec<u8>, Option<std::time::SystemTime>)>,
    /// `(name inside the sandbox, target)` symlinks to data git only reads:
    /// refs, packed-refs, shallow, info/exclude, objects/pack and the loose
    /// fan-out directories. `packed-refs` and the fan-out ones may lead nowhere yet.
    links: Vec<(String, PathBuf)>,
    /// The repository's real object store, for the one writer of blobs
    /// (`changes`); a sandbox itself never sees it whole.
    pub(crate) objects: PathBuf,
    /// The repository's `info/attributes`, where present.
    pub(crate) attributes: Option<PathBuf>,
}

fn checked(p: &Path, may_read: &dyn Fn(&Path) -> bool) -> Result<Option<PathBuf>, String> {
    // By the drive: a project on another computer is refused further on.
    if leads_away(p, p) {
        return Err(refusal::OUTSIDE.to_string());
    }
    match p.canonicalize() {
        Ok(c) if may_read(&c) => Ok(Some(c)),
        Ok(_) => Err(refusal::OUTSIDE.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("`.git` entry is unreadable: {e}")),
    }
}

/// [`checked`], and the target must be a regular file (git would block on a
/// FIFO until the timeout).
fn checked_file(p: &Path, may_read: &dyn Fn(&Path) -> bool) -> Result<Option<PathBuf>, String> {
    let name = || p.file_name().unwrap_or_default().to_string_lossy();
    let mut tries = 0;
    loop {
        let Some(c) = checked(p, may_read)? else {
            // Git may be putting a new one there. Without its index every file would be
            // new or deleted, and without `HEAD` this would be no repository.
            let told = p.file_name().is_some_and(|n| n == "HEAD" || n == "index");
            if cfg!(windows) && told && tries < 5 {
                tries += 1;
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            return Ok(None);
        };
        match std::fs::metadata(&c) {
            Ok(m) if m.is_file() => return Ok(Some(c)),
            Ok(_) => {
                return Err(format!(
                    "`{}` in the repository is not a regular file",
                    name()
                ))
            }
            // Windows, of one that git is just putting a new one in the place of.
            Err(_) if tries < 10 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("read {}: {e}", name())),
        }
    }
}

/// Resolve the files of the repository at `git_dir` (from [`resolve_git_dir`]).
/// `Ok(None)` when it lacks `HEAD`, `objects` or `refs` (not a repository).
/// A linked worktree's `commondir` and every entry that is a symlink are
/// followed only if `may_read` admits where they land; `refs/` and `objects/`
/// may hold no symlink at all; `objects/info/alternates` must be empty; and the
/// index is parsed so no entry can name a path outside the work tree.
pub fn resolve_git_paths(
    git_dir: &Path,
    may_read: &dyn Fn(&Path) -> bool,
) -> Result<Option<GitPaths>, String> {
    let common = match read_small_text(&git_dir.join("commondir"), 4096) {
        Ok(t) => {
            let p = PathBuf::from(t.trim());
            let p = if p.is_absolute() { p } else { git_dir.join(p) };
            if leads_away(&p, git_dir) {
                return Err(refusal::OUTSIDE.to_string());
            }
            checked(&p, may_read)?.ok_or_else(|| "`commondir` target is missing".to_string())?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => git_dir.to_path_buf(),
        Err(e) => return Err(format!("read commondir: {e}")),
    };
    let Some(head) = checked_file(&git_dir.join("HEAD"), may_read)? else {
        return Ok(None);
    };
    let (Some(objects), Some(refs)) = (
        checked(&common.join("objects"), may_read)?,
        checked(&common.join("refs"), may_read)?,
    ) else {
        return Ok(None);
    };
    if win_path::is_elsewhere(&objects) || win_path::is_elsewhere(&refs) {
        return Err(refusal::NETWORK.to_string());
    }
    let head_bytes = read_regular_capped(&head, 4096).map_err(|e| format!("read HEAD: {e}"))?;

    let mut budget = MAX_SCAN_ENTRIES;
    scan_no_symlinks(&refs, &mut budget, 0)?;

    // Objects: never link the directory whole (git would then follow its
    // `info/alternates`, which a writer can set at any moment). The sandbox
    // gets its own `objects/` holding only symlinks to `pack/` and the loose
    // fan-out directories, so alternates cannot be reached at all; a
    // repository that uses them is refused up front with a reason.
    for alt in ["info/alternates", "info/http-alternates"] {
        match read_small_text(&objects.join(alt), 1024 * 1024) {
            Ok(body) if names_alternates(&body) => {
                return Err(
                    refusal::ALTERNATES.to_string(),
                )
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("read objects/{alt}: {e}")),
        }
    }
    let store = objects.clone();
    let mut links: Vec<(String, PathBuf)> = vec![("refs".into(), refs)];
    let rd = std::fs::read_dir(&objects).map_err(|e| format!("read objects: {e}"))?;
    for entry in rd {
        let entry = entry.map_err(|e| format!("read objects: {e}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let ft = entry
            .file_type()
            .map_err(|e| format!("read objects: {e}"))?;
        if ft.is_symlink() {
            return Err(format!(
                "`objects/{name}` {}",
                refusal::LINK_INSIDE
            ));
        }
        if ft.is_dir() && (name == "pack" || is_fanout_dir(&name)) {
            scan_no_symlinks(&entry.path(), &mut budget, 1)?;
            links.push((format!("objects/{name}"), entry.path()));
        }
    }
    // The other fan-out folders, for objects written from here on: a commit made
    // while git reads puts its objects in a folder that may not exist yet, and
    // `refs` is live, so git would see a branch whose commit it can't find.
    // Until one is created its link leads nowhere, which git reads as empty.
    let known: std::collections::HashSet<String> = links.iter().map(|(n, _)| n.clone()).collect();
    for i in 0..=255u8 {
        let name = format!("objects/{i:02x}");
        if !known.contains(&name) {
            links.push((name, store.join(format!("{i:02x}"))));
        }
    }
    for (name, p) in [
        ("packed-refs", common.join("packed-refs")),
        ("info/exclude", common.join("info").join("exclude")),
        ("shallow", common.join("shallow")),
    ] {
        match checked_file(&p, may_read)? {
            Some(c) => links.push((name.to_string(), c)),
            // Git may pack the branches for the first time while it is read. Without
            // this they would be gone, and the project without a commit.
            None if name == "packed-refs" => links.push((name.to_string(), p)),
            None => {}
        }
    }

    let mut files: Vec<(String, Vec<u8>, Option<std::time::SystemTime>)> =
        vec![("HEAD".into(), head_bytes, None)];
    if let Some(idx) = checked_file(&git_dir.join("index"), may_read)? {
        let (bytes, idx_mtime) = read_regular_capped_mtime(&idx, MAX_INDEX_BYTES)
            .map_err(|e| format!("read index: {e}"))?;
        if let Some(link) = scan_index(&bytes)? {
            // Split index: the entries of the shared base live in
            // `sharedindex.<hash>` next to the index. The `link` data starts
            // with that hash; its width is the repo's (20 or 32 bytes).
            for width in [20usize, 32] {
                let Some(raw) = link.get(..width) else {
                    continue;
                };
                let name = format!(
                    "sharedindex.{}",
                    raw.iter().map(|b| format!("{b:02x}")).collect::<String>()
                );
                if let Some(sp) = checked_file(&git_dir.join(&name), may_read)? {
                    let (sb, sb_mtime) = read_regular_capped_mtime(&sp, MAX_INDEX_BYTES)
                        .map_err(|e| format!("read shared index: {e}"))?;
                    scan_index(&sb)?;
                    files.push((name, sb, sb_mtime));
                    break;
                }
            }
        }
        files.push(("index".into(), bytes, idx_mtime));
    }
    Ok(Some(GitPaths {
        config: checked_file(&common.join("config"), may_read)?,
        files,
        links,
        objects: store,
        attributes: checked_file(&common.join("info").join("attributes"), may_read)?,
    }))
}

/// [`resolve_git_dir`] + [`resolve_git_paths`] on a blocking thread under the
/// same timeout as git itself. Every read of the repository's own files (a
/// repository is untrusted input: FIFOs, huge directories) happens here, off
/// the async workers, and a stall past the timeout is an error.
pub async fn prepare_git_paths(
    root: PathBuf,
    may_read: impl Fn(&Path) -> bool + Send + 'static,
) -> Result<Option<GitPaths>, String> {
    let work = tokio::task::spawn_blocking(move || {
        // Said first of all: where this answers anything else, the window may have the git
        // package look, which is git by itself.
        if cfg!(windows) && std::fs::symlink_metadata(root.join(".git")).is_ok() {
            stays_here(&root)?;
        }
        let Some(git_dir) = resolve_git_dir(&root, &may_read)? else {
            return Ok(None);
        };
        resolve_git_paths(&git_dir, &may_read)
    });
    match tokio::time::timeout(Duration::from_secs(GIT_STATUS_TIMEOUT_SECS), work).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => Err(format!("reading the repository failed: {e}")),
        Err(_) => Err(format!(
            "reading the repository timed out after {GIT_STATUS_TIMEOUT_SECS}s"
        )),
    }
}

/// A private git directory git is run against instead of the repository's own.
///
/// Why: git has no switch for "no filters" and the repo's config can define
/// `filter.<n>.clean`, `core.fsmonitor`, `core.worktree`, ... Enumerating names
/// out of the config and blanking them is racy (the config can change between
/// the read and the run) and incomplete. Here git never reads the repo's
/// config or `info/attributes`: the sandbox holds copies of `HEAD` and the
/// index, symlinks to the repo's `refs` / `packed-refs` / `shallow` /
/// `info/exclude` and to `objects/pack` plus each loose fan-out directory
/// (data git only reads; never `objects/info`, so no alternates), and a
/// `config` this module authored from an allowlist of inert keys (see
/// [`sanitize_config`]). With no driver defined anywhere, a `filter=x`
/// attribute is inert, and there is no second run for the repo to change
/// underneath.
///
/// On Windows only folders can be linked, so `packed-refs`, `shallow` and
/// `info/exclude` are copies there, and one that has been overtaken is told by
/// [`GitSandbox::outdated`].
pub(crate) struct GitSandbox {
    pub(crate) dir: PathBuf,
    /// `packed-refs`, and what it was when it was copied.
    #[cfg(windows)]
    packed: std::sync::Mutex<Option<(PathBuf, String)>>,
    #[cfg(windows)]
    _links: Option<std::sync::Arc<super::git_private::Links>>,
}

/// The person's own settings that change what git reports, all data: what
/// `changes` adds to a sandbox so its answers match the person's own git.
/// Nothing here can name a program to run.
#[derive(Default)]
pub(crate) struct SandboxExtras {
    /// `[core]` lines from their global config, before the repository's.
    pub(crate) core: Vec<(String, String)>,
    /// Their global ignore list, before the repository's `info/exclude`.
    pub(crate) excludes: Vec<u8>,
    /// The repository's `info/attributes`. Attributes only name drivers, and
    /// no driver is defined in a sandbox.
    pub(crate) attributes: Vec<u8>,
}

/// A private git directory over `paths` (see [`GitSandbox`]).
pub(crate) async fn open_sandbox(
    paths: GitPaths,
    extras: SandboxExtras,
) -> Result<GitSandbox, String> {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut sandbox = GitSandbox::create()?;

    // Read the repo's config once, as data only: `--file` + `--no-includes` has
    // git parse that one file and nothing else, and parsing runs no program.
    let raw_config = match &paths.config {
        Some(cfg) => {
            let mut spec = crate::executor::SpawnSpec::new(program(&paths.objects));
            spec.current_dir(&sandbox.dir);
            spec.env("GIT_CONFIG_NOSYSTEM", "1");
            spec.env("GIT_CONFIG_GLOBAL", "/dev/null");
            if let Some(tmp) = sandbox.dir.parent() {
                spec.env("GIT_CEILING_DIRECTORIES", tmp);
            }
            spec.args([
                OsStr::new("config"),
                OsStr::new("--file"),
                win_path::for_git(cfg).as_os_str(),
                OsStr::new("--no-includes"),
                OsStr::new("--list"),
                OsStr::new("-z"),
            ]);
            let out = run_capped(spec, 1024 * 1024).await?;
            if !out.success {
                return Err("git could not read the repository config".to_string());
            }
            out.stdout
        }
        None => Vec::new(),
    };
    let mut raw = Vec::new();
    for (k, v) in &extras.core {
        raw.extend_from_slice(format!("core.{k}\n{v}\0").as_bytes());
    }
    raw.extend_from_slice(&raw_config);
    let config = sanitize_config(&raw)?;
    tokio::task::spawn_blocking(move || {
        #[cfg(unix)]
        populate_sandbox(&sandbox.dir, &paths, &config)?;
        #[cfg(windows)]
        populate_sandbox(&mut sandbox, &paths, &config)?;
        add_extras(&sandbox.dir, &extras)?;
        Ok(sandbox)
    })
    .await
    .map_err(|e| format!("sandbox setup failed: {e}"))?
}

fn add_extras(dir: &Path, extras: &SandboxExtras) -> Result<(), String> {
    let info = dir.join("info");
    let put = |name: &str, bytes: &[u8]| -> Result<(), String> {
        std::fs::create_dir_all(&info).map_err(|e| format!("sandbox dir: {e}"))?;
        std::fs::write(info.join(name), bytes).map_err(|e| format!("write info/{name}: {e}"))
    };
    if !extras.excludes.is_empty() {
        let own = info.join("exclude");
        let mut all = extras.excludes.clone();
        all.push(b'\n');
        if own.exists() {
            all.extend(read_linked(&own)?);
            // A link to the repository's file: replace the link, not the file.
            std::fs::remove_file(&own).map_err(|e| format!("info/exclude: {e}"))?;
        }
        put("exclude", &all)?;
    }
    if !extras.attributes.is_empty() {
        put("attributes", &extras.attributes)?;
    }
    Ok(())
}

/// The file a sandbox link names, capped.
fn read_linked(link: &Path) -> Result<Vec<u8>, String> {
    let target = link.canonicalize().map_err(|e| format!("read link: {e}"))?;
    read_regular_capped(&target, 1024 * 1024).map_err(|e| format!("read exclude: {e}"))
}

impl GitSandbox {
    #[cfg(unix)]
    fn create() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("ikenga-gitstatus-{}", uuid::Uuid::new_v4()));
        // Not `create_dir_all`: fail if the name exists, and owner-only.
        let mut b = std::fs::DirBuilder::new();
        use std::os::unix::fs::DirBuilderExt as _;
        b.mode(0o700);
        b.create(&dir).map_err(|e| format!("create sandbox: {e}"))?;
        // Drop removes `dir`, also on the early returns below.
        Ok(Self { dir })
    }

    /// In the person's own folder for temporary files, which others can't read.
    #[cfg(windows)]
    fn create() -> Result<Self, String> {
        Ok(Self {
            dir: super::git_private::look().map_err(|e| format!("create sandbox: {e}"))?,
            packed: Default::default(),
            _links: None,
        })
    }

    /// `HEAD` is a commit from here on, wherever the branch goes meanwhile. The
    /// branches don't matter to this sandbox any more, until it is refreshed.
    pub(crate) fn pin(&mut self, commit: &str) -> Result<(), String> {
        std::fs::write(self.dir.join("HEAD"), format!("{commit}\n"))
            .map_err(|e| format!("pin HEAD: {e}"))?;
        #[cfg(windows)]
        {
            *self.packed() = None;
        }
        Ok(())
    }

    #[cfg(windows)]
    fn packed(&self) -> std::sync::MutexGuard<'_, Option<(PathBuf, String)>> {
        self.packed.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Before git is asked about a branch, after something that took a while.
    pub(crate) fn renew(&self) -> Result<(), String> {
        #[cfg(windows)]
        {
            let of = self.packed().as_ref().map(|(of, _)| of.clone());
            if let Some(of) = of {
                copy_packed(self, &of)?;
            }
        }
        Ok(())
    }

    /// The branches were packed anew since they were copied, so one may be missing here.
    /// What git said in between isn't to be believed.
    pub(crate) fn outdated(&self) -> Result<(), String> {
        #[cfg(windows)]
        if let Some((at, was)) = &*self.packed() {
            if file_print(at) != *was {
                return Err(PACKED.into());
            }
        }
        Ok(())
    }
}

/// Which file is at `at`. Git replaces those it is asked about whole.
#[cfg(windows)]
fn file_print(at: &Path) -> String {
    use std::os::windows::fs::MetadataExt as _;
    std::fs::symlink_metadata(at).map_or(String::new(), |m| {
        format!("{}-{}", m.file_size(), m.last_write_time())
    })
}

impl Drop for GitSandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Fill the sandbox `dir`. Blocking (writes up to two index copies).
#[cfg(unix)]
fn populate_sandbox(dir: &Path, paths: &GitPaths, config: &str) -> Result<(), String> {
    std::fs::write(dir.join("config"), config).map_err(|e| format!("write config: {e}"))?;
    std::fs::create_dir(dir.join("objects")).map_err(|e| format!("sandbox dir: {e}"))?;
    copy_files(dir, paths)?;
    for (name, target) in &paths.links {
        let link = dir.join(name);
        if let Some(parent) = link.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("sandbox dir: {e}"))?;
        }
        std::os::unix::fs::symlink(target, &link)
            .map_err(|e| format!("sandbox link `{name}`: {e}"))?;
    }
    Ok(())
}

/// Bring an open sandbox up to where the repository is now: its `HEAD` and its
/// index, and the packed branches where they are a copy. The rest of a sandbox is
/// links, or settings that can wait.
pub(crate) fn refresh_sandbox(sandbox: &mut GitSandbox, paths: &GitPaths) -> Result<(), String> {
    #[cfg(windows)]
    copy_packed(sandbox, &paths.objects.with_file_name("packed-refs"))?;
    match std::fs::remove_file(sandbox.dir.join("index")) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("index: {e}")),
        _ => copy_files(&sandbox.dir, paths),
    }
}

fn copy_files(dir: &Path, paths: &GitPaths) -> Result<(), String> {
    for (name, bytes, mtime) in &paths.files {
        let path = dir.join(name);
        std::fs::write(&path, bytes).map_err(|e| format!("write {name}: {e}"))?;
        // Keep the source's mtime. Git decides an entry is "racily clean" by
        // comparing its mtime with the INDEX FILE's mtime; a copy stamped
        // "now" never trips that check, so a same-size rewrite made in the
        // same second as the last index write would read as clean.
        if let Some(m) = mtime {
            std::fs::File::options()
                .write(true)
                .open(&path)
                .and_then(|f| f.set_modified(*m))
                .map_err(|e| format!("set mtime of {name}: {e}"))?;
        }
    }
    Ok(())
}

/// The same with what anyone may make on Windows: folders by junction, files as copies.
#[cfg(windows)]
fn populate_sandbox(
    sandbox: &mut GitSandbox,
    paths: &GitPaths,
    config: &str,
) -> Result<(), String> {
    let dir = sandbox.dir.as_path();
    std::fs::write(dir.join("config"), config).map_err(|e| format!("write config: {e}"))?;
    copy_files(dir, paths)?;
    let link = |target: &Path, name: &str| {
        super::junction::create(target, &dir.join(name))
            .map_err(|e| format!("sandbox link `{name}`: {e}"))
    };
    let links = super::git_private::links(&paths.objects)
        .map_err(|e| format!("sandbox links: {e}"))?;
    link(&links.dir, "objects")?;
    for (name, target) in &paths.links {
        if name.starts_with("objects/") || name == "packed-refs" {
            continue;
        }
        if name == "refs" {
            link(target, name)?;
            continue;
        }
        let bytes = read_regular_capped(target, MAX_INDEX_BYTES)
            .map_err(|e| format!("read {name}: {e}"))?;
        let at = dir.join(name);
        if let Some(parent) = at.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("sandbox dir: {e}"))?;
        }
        std::fs::write(&at, bytes).map_err(|e| format!("write {name}: {e}"))?;
    }
    sandbox._links = Some(links);
    copy_packed(sandbox, &paths.objects.with_file_name("packed-refs"))
}

/// The branches git keeps in one file, as they are now.
#[cfg(windows)]
fn copy_packed(sandbox: &GitSandbox, of: &Path) -> Result<(), String> {
    let at = sandbox.dir.join("packed-refs");
    let was = file_print(of);
    match read_regular_capped(of, MAX_INDEX_BYTES) {
        Ok(bytes) => {
            std::fs::write(&at, bytes).map_err(|e| format!("write packed-refs: {e}"))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if at.exists() {
                std::fs::remove_file(&at).map_err(|e| format!("packed-refs: {e}"))?;
            }
        }
        Err(e) => return Err(format!("read packed-refs: {e}")),
    }
    *sandbox.packed() = Some((of.to_path_buf(), was));
    Ok(())
}

/// Author the sandbox `config` from the raw `git config --list -z` output of
/// the repo's config: only keys that change what `status` reports and cannot
/// make git run anything. Everything else (filters, fsmonitor, hooks, includes,
/// `core.worktree`, remotes' urls, ...) is dropped. Values are re-escaped.
fn sanitize_config(raw: &[u8]) -> Result<String, String> {
    fn quote(v: &str) -> String {
        let mut o = String::from("\"");
        for c in v.chars() {
            match c {
                '\\' => o.push_str("\\\\"),
                '"' => o.push_str("\\\""),
                '\n' => o.push_str("\\n"),
                '\t' => o.push_str("\\t"),
                c => o.push(c),
            }
        }
        o.push('"');
        o
    }
    fn plain(s: &str) -> bool {
        !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    }
    let text = String::from_utf8_lossy(raw);
    let mut version = "0".to_string();
    let mut objectformat: Option<String> = None;
    let mut body = String::new();
    for entry in text.split('\0').filter(|e| !e.is_empty()) {
        let (key, value) = match entry.split_once('\n') {
            Some((k, v)) => (k, Some(v)),
            None => (entry, None),
        };
        let (Some(first), Some(last)) = (key.find('.'), key.rfind('.')) else {
            continue;
        };
        let section = &key[..first];
        let var = &key[last + 1..];
        let sub = (first != last).then(|| &key[first + 1..last]);
        if !plain(section) || !plain(var) {
            continue;
        }
        let kept = match (section, sub, var) {
            ("core", None, "repositoryformatversion") => {
                if matches!(value, Some("0") | Some("1")) {
                    version = value.unwrap().to_string();
                }
                false
            }
            ("extensions", None, "objectformat") => {
                if matches!(value, Some("sha1") | Some("sha256")) {
                    objectformat = value.map(str::to_string);
                }
                false
            }
            ("extensions", None, "refstorage") => {
                if value.map(|v| v.to_ascii_lowercase()) != Some("files".to_string()) {
                    return Err(refusal::REF_STORAGE.to_string());
                }
                false
            }
            (
                "core",
                None,
                "ignorecase" | "filemode" | "symlinks" | "precomposeunicode" | "autocrlf" | "eol"
                | "sharedrepository",
            ) => true,
            ("status", None, "showuntrackedfiles" | "aheadbehind") => true,
            ("branch", Some(_), "remote" | "merge") => true,
            ("remote", Some(_), "fetch") => true,
            _ => false,
        };
        if !kept {
            continue;
        }
        if sub.is_some_and(|s| s.contains('\n')) {
            continue;
        }
        match sub {
            Some(s) => body.push_str(&format!("[{section} {}]\n", quote(s))),
            None => body.push_str(&format!("[{section}]\n")),
        }
        match value {
            Some(v) => body.push_str(&format!("\t{var} = {}\n", quote(v))),
            None => body.push_str(&format!("\t{var}\n")),
        }
    }
    let mut out = format!("[core]\n\trepositoryformatversion = {version}\n\tbare = false\n");
    if let (Some(f), "1") = (&objectformat, version.as_str()) {
        out.push_str(&format!("[extensions]\n\tobjectformat = {f}\n"));
    }
    out.push_str(&body);
    Ok(out)
}

/// Whether git, started in `dir`, finds everything on the computer `dir` is on. It looks for
/// the repository and reads its settings by itself, and goes wherever those say.
fn stays_here(dir: &Path) -> Result<(), String> {
    let away = || Err(refusal::OUTSIDE.to_string());
    let Some(root) = dir
        .ancestors()
        .find(|a| std::fs::symlink_metadata(a.join(".git")).is_ok())
    else {
        return Ok(());
    };
    if leads_away(&root.join(".git"), root) {
        return away();
    }
    let git_dir = resolve_git_dir(root, &|_| true)?.unwrap_or_else(|| root.join(".git"));
    let common = git_dir.join(small_or_empty(&git_dir.join("commondir"))?.trim());
    let opened = ["", "objects", "refs", "packed-refs", "info/exclude", "info/attributes"];
    if opened.iter().any(|n| leads_away(&common.join(n), root)) {
        return away();
    }
    for config in [common.join("config"), git_dir.join("config.worktree")] {
        if config_leads_away(&config, root, 0)? {
            return away();
        }
    }
    if others_lead_away(&common.join("objects"), root, 0)? {
        return away();
    }
    Ok(())
}

/// Whether the history in `objects` goes on, by its own list of further folders, on another
/// computer. Each of those can have such a list too; git follows five.
fn others_lead_away(objects: &Path, root: &Path, deep: u8) -> Result<bool, String> {
    let list = objects.join("info/alternates");
    if deep > 5 || leads_away(&list, root) {
        return Ok(true);
    }
    for line in small_or_empty(&list)?.lines() {
        // In quotes git takes signs by their number: not told apart here, so not trusted.
        if line.starts_with('"') {
            return Ok(true);
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let next = objects.join(line);
        if leads_away(&next, root) || others_lead_away(&next, root, deep + 1)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn small_or_empty(p: &Path) -> Result<String, String> {
    match read_small_text(p, 1024 * 1024) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        r => r.map_err(|e| format!("read {}: {e}", p.display())),
    }
}

/// Whether the settings in `config`, or in a file they include, name a place on another
/// computer than `root`'s.
fn config_leads_away(config: &Path, root: &Path, deep: u8) -> Result<bool, String> {
    if deep > 10 || leads_away(config, root) {
        return Ok(true);
    }
    let text = small_or_empty(config)?
        .replace("\\\r\n", "")
        .replace("\\\n", "")
        .replace('"', "");
    let includes = text.to_lowercase().contains("[include");
    for line in text.lines() {
        let mut key = "";
        for part in line.split('=') {
            let value = part.trim();
            if value.starts_with(['/', '\\']) && value[1..].starts_with(['/', '\\', '?']) {
                return Ok(true);
            }
            // The person's own folder is theirs to fill.
            let more = includes && key.to_lowercase().ends_with("path") && !value.starts_with('~');
            if more && !value.is_empty() {
                let next = config.with_file_name(value.replace(r"\\", r"\"));
                if config_leads_away(&next, root, deep + 1)? {
                    return Ok(true);
                }
            }
            key = value;
        }
    }
    Ok(false)
}

/// Whether git leaves `path` out of what it would commit. `Ok(None)`: `dir` is
/// in no repository. A tracked file counts as not ignored, as git has it.
///
/// Unlike `git status` this has to see the person's own ignore file
/// (`core.excludesFile`), so it reads the real config; the two settings that
/// could start a program are turned off.
pub async fn ignores(dir: &Path, path: &Path) -> Result<Option<bool>, String> {
    if cfg!(windows) {
        let dir = dir.to_path_buf();
        tokio::task::spawn_blocking(move || stays_here(&dir))
            .await
            .map_err(|e| e.to_string())??;
    }
    let mut spec = crate::executor::SpawnSpec::new(program(dir));
    spec.current_dir(dir);
    spec.env("GIT_OPTIONAL_LOCKS", "0");
    spec.env("GIT_TERMINAL_PROMPT", "0");
    spec.env("LC_ALL", "C");
    spec.args([
        OsStr::new("-c"),
        OsStr::new("core.fsmonitor=false"),
        OsStr::new("-c"),
        OsStr::new("core.hooksPath=/dev/null"),
        OsStr::new("check-ignore"),
        OsStr::new("--quiet"),
        OsStr::new("--"),
        path.as_os_str(),
    ]);
    let out = run_capped(spec, 64 * 1024).await?;
    if out.success {
        return Ok(Some(true));
    }
    if is_not_a_repo(&out) {
        return Ok(None);
    }
    // Git says "not ignored" by its exit code alone; anything it prints is why
    // it couldn't tell.
    let msg = out.stderr.trim();
    if msg.is_empty() {
        return Ok(Some(false));
    }
    Err(msg.chars().take(300).collect())
}

/// Run a hardened `git status --porcelain=v2 --branch` confined to `root`
/// (`paths` from [`prepare_git_paths`]), against a private sandbox git dir (see
/// [`GitSandbox`]). Returns `Ok(None)` if git says `root` is not a repository.
/// A truncated, timed-out or unrecognisable result is an error, never a
/// smaller-looking state.
pub async fn run_hardened_git_status(
    root: &Path,
    paths: GitPaths,
) -> Result<Option<GitStatusResult>, String> {
    let sandbox = open_sandbox(paths, SandboxExtras::default()).await?;

    let new = if cfg!(windows) {
        let (known, new) = known_and_new(root, &sandbox.dir).await?;
        untracked::folded(new, &known)
    } else {
        Vec::new()
    };

    // `--ignore-submodules=all`: status would otherwise run `git status` inside
    // each submodule, under that submodule's own (hostile) config. The cost: a
    // dirty submodule is not shown (only a moved submodule commit would be, and
    // not even that is reported as a file change here).
    let args = [
        "status",
        "--porcelain=v2",
        "--branch",
        "--ignore-submodules=all",
        if cfg!(windows) {
            "--untracked-files=no"
        } else {
            "--untracked-files=normal"
        },
    ];
    let mut tries = 0;
    let out = loop {
        sandbox.renew()?;
        let spec = hardened_spec(root, &sandbox.dir, &args);
        let out = run_capped(spec, GIT_STATUS_OUTPUT_CAP).await?;
        match sandbox.outdated() {
            Err(_) if tries < 5 => tries += 1,
            r => break r.map(|()| out)?,
        }
    };
    if !out.success {
        if is_not_a_repo(&out) {
            return Ok(None);
        }
        let msg = out.stderr.trim();
        let msg: String = msg.chars().take(300).collect();
        return Err(format!("git status failed: {msg}"));
    }
    let mut stdout_text = String::from_utf8_lossy(&out.stdout).into_owned();
    for path in new {
        stdout_text.push_str(&format!("? {path}\n"));
    }
    // `--branch` always emits a `# branch.oid` header; its absence means this
    // was not git's status output.
    if !stdout_text.lines().any(|l| l.starts_with("# branch.oid ")) {
        return Err("git status produced unrecognised output".to_string());
    }
    let res = parse_porcelain_v2(&stdout_text);
    // Belt and braces behind the index pre-scan: never echo a path that is not
    // inside the root.
    let all = [&res.staged, &res.unstaged, &res.untracked, &res.conflicted];
    if all
        .iter()
        .flat_map(|v| v.iter())
        .any(|c| escapes_root(c.path.as_bytes()))
    {
        return Err("git reported a path outside the project; refusing".to_string());
    }
    Ok(Some(res))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Where a project's own files say its git folder is. Another computer isn't even asked.
    #[test]
    fn a_git_folder_on_another_computer_is_not_looked_for() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let asked = std::cell::RefCell::new(Vec::new());
        let may = |p: &Path| {
            asked.borrow_mut().push(p.to_path_buf());
            true
        };
        let far = [
            "//127.0.0.1/none/x",
            r"\\127.0.0.1\none\x",
            r"\\?\UNC\127.0.0.1\none",
        ];
        for far in far {
            std::fs::write(root.join(".git"), format!("gitdir: {far}\n")).unwrap();
            let said = resolve_git_dir(&root, &may).unwrap_err();
            assert_eq!(said == refusal::OUTSIDE, cfg!(windows), "{far}: {said}");
            assert_eq!(git_branch_at_with(&root, &may), None);
            assert!(stays_here(&root).is_err());
        }
        if cfg!(windows) {
            assert!(asked.borrow().iter().all(|p| p.ends_with(".git")), "{asked:?}");
        }
        std::fs::remove_file(root.join(".git")).unwrap();
        for dir in ["objects", "refs", "info"] {
            std::fs::create_dir_all(root.join(".git").join(dir)).unwrap();
        }
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/x\n").unwrap();
        assert_eq!(stays_here(&root), Ok(()));
        assert_eq!(git_branch_at(&root).as_deref(), Some("x"));
        for far in far {
            std::fs::write(root.join(".git/commondir"), format!("{far}\n")).unwrap();
            let said = resolve_git_paths(&root.join(".git"), &|_| true).unwrap_err();
            assert_eq!(said == refusal::OUTSIDE, cfg!(windows), "{far}: {said}");
        }
        std::fs::remove_file(root.join(".git/commondir")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n\tworktree = //x/y\n").unwrap();
        assert!(stays_here(&root).is_err());
        std::fs::remove_file(root.join(".git/config")).unwrap();
        assert_eq!(stays_here(&root), Ok(()));
        let list = |of: &str, line: &str| {
            std::fs::create_dir_all(root.join(of).join("info")).unwrap();
            std::fs::write(root.join(of).join("info/alternates"), format!("{line}\n")).unwrap();
        };
        list(".git/objects", "../../other");
        list("other", "# none");
        assert_eq!(stays_here(&root), Ok(()), "one on this computer");
        // As git takes them: in quotes, and by way of another folder or round in a circle.
        for (of, line) in [
            ("other", "\"//x/y\""),
            ("other", "\"\\057\\057x/y\""),
            ("other", "../.git/objects"),
            (".git/objects", "\"//x/y\""),
        ] {
            list(of, line);
            assert_eq!(stays_here(&root), Err(refusal::OUTSIDE.to_string()), "{of}: {line}");
        }
        list(".git/objects", "//x/y");
        assert_eq!(stays_here(&root).is_err(), cfg!(windows));
    }

    #[test]
    fn settings_that_name_another_computer_are_known() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let says = |text: &str| {
            std::fs::write(&config, text).unwrap();
            config_leads_away(&config, tmp.path(), 0).unwrap()
        };
        std::fs::write(tmp.path().join("far"), "[core]\n\tworktree = //srv/x\n").unwrap();
        std::fs::write(tmp.path().join("near"), "[user]\n\tname = Ada\n").unwrap();
        for bad in [
            "[core]\n\tworktree = //srv/x\n",
            "[core] excludesFile=\"\\\\\\\\srv\\\\x\"\n",
            "[core]\n\texcludesfile = \\\n//srv/x\n",
            "[core]\n\tattributesfile = /\"/srv/x\"\n",
            "[core]\n\tworktree = /??/UNC/srv/x\n",
            "[Include]\n\tpath = far\n",
            "[includeIf \"gitdir:x\"] path = far\n",
            // In a circle.
            "[include]\n\tpath = config\n",
        ] {
            assert!(says(bad), "{bad}");
        }
        for ok in [
            "[core]\n\tbare = false\n\texcludesfile = ~/.ignore\n[remote \"origin\"]\n\turl = \
             https://example.com/a//b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
            "[include]\n\tpath = near\n\tpath = ~/more\n\tpath = missing\n",
            "",
        ] {
            assert!(!says(ok), "{ok}");
        }
    }

    #[test]
    fn the_window_knows_each_refusal_by_the_same_words() {
        let theirs: serde_json::Value =
            serde_json::from_str(include_str!("../../../../src/lib/shell/git-refusals.json"))
                .unwrap();
        assert_eq!(
            theirs,
            serde_json::json!({
                "network": refusal::NETWORK,
                "noGit": refusal::NO_GIT,
                "alternates": refusal::ALTERNATES,
                "refStorage": refusal::REF_STORAGE,
                "gitIsALink": refusal::GIT_IS_A_LINK,
                "linkInside": refusal::LINK_INSIDE,
                "outside": refusal::OUTSIDE,
            })
        );
    }

    /// Someone without git, in a folder that is no repository, isn't told that git
    /// can't be read: it isn't even started.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_folder_that_is_no_repository_needs_no_git() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        for sub in ["status", "config"] {
            killed::around(dir.path(), sub, "exit 1", 1);
            let r = read_git_status(dir.path(), |_| true).await;
            assert_eq!(r.map(|s| s.is_none()), Ok(true));
            assert_eq!(killed::left(dir.path()), 1, "git {sub} was run");
        }
    }

    #[test]
    fn parse_porcelain_v2_normal_branch_with_changes() {
        let sample = "\
# branch.oid 0123456789abcdef0123456789abcdef01234567
# branch.head feat/test
# branch.upstream origin/main
# branch.ab +3 -1
1 .M N... 100644 100644 100644 h1 h2 unstaged.txt
1 M. N... 100644 100644 100644 h1 h2 staged.txt
1 MM N... 100644 100644 100644 h1 h2 both.txt
2 R. N... 100644 100644 100644 h1 h2 R100 renamed.txt\told.txt
? untracked.txt
u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.txt
";
        let res = parse_porcelain_v2(sample);
        assert_eq!(res.branch.as_deref(), Some("feat/test"));
        assert_eq!(
            res.head_sha.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567")
        );
        assert!(!res.detached);
        assert_eq!(res.ahead, 3);
        assert_eq!(res.behind, 1);
        assert_eq!(
            res.staged,
            vec![
                GitFileChange {
                    path: "staged.txt".into()
                },
                GitFileChange {
                    path: "both.txt".into()
                },
                GitFileChange {
                    path: "renamed.txt".into()
                },
            ]
        );
        assert_eq!(
            res.unstaged,
            vec![
                GitFileChange {
                    path: "unstaged.txt".into()
                },
                GitFileChange {
                    path: "both.txt".into()
                },
            ]
        );
        assert_eq!(
            res.untracked,
            vec![GitFileChange {
                path: "untracked.txt".into()
            }]
        );
        assert_eq!(
            res.conflicted,
            vec![GitFileChange {
                path: "conflict.txt".into()
            }]
        );
        // `both.txt` is in two lists.
        assert_eq!(res.modified, 6);
    }

    #[test]
    fn parse_porcelain_v2_detached_head() {
        let sample = "\
# branch.oid abcdef1234567890abcdef1234567890abcdef12
# branch.head (detached)
# branch.ab +0 -0
";
        let res = parse_porcelain_v2(sample);
        assert_eq!(res.branch.as_deref(), Some("abcdef1"));
        assert!(res.detached);
        assert_eq!(res.modified, 0);
    }

    #[test]
    fn sanitize_config_keeps_inert_keys_and_drops_the_rest() {
        let raw =
            b"core.repositoryformatversion\n0\0core.fsmonitor\n/x/evil\0core.worktree\n/etc\0\
            core.hookspath\n/x\0filter.evil.clean\n/x/evil\0filter.a.b.c.process\n/x\0\
            include.path\nmore.cfg\0core.ignorecase\ntrue\0core.filemode\0\
            branch.main.remote\norigin\0branch.main.merge\nrefs/heads/main\0\
            remote.origin.url\n/x\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0\
            branch.we\"ird.remote\nor\"igin\0diff.external\n/x/evil\0";
        let out = sanitize_config(raw).unwrap();
        for bad in [
            "fsmonitor",
            "worktree",
            "hookspath",
            "filter",
            "include",
            "url",
            "external",
        ] {
            assert!(!out.to_lowercase().contains(bad), "{bad} leaked: {out}");
        }
        assert!(out.contains("ignorecase = \"true\""), "{out}");
        assert!(out.contains("\tfilemode\n"), "{out}");
        assert!(
            out.contains("[branch \"main\"]\n\tremote = \"origin\""),
            "{out}"
        );
        assert!(out.contains("[branch \"we\\\"ird\"]"), "{out}");
        assert!(out.contains("remote = \"or\\\"igin\""), "{out}");
        assert!(
            out.contains("fetch = \"+refs/heads/*:refs/remotes/origin/*\""),
            "{out}"
        );
    }

    #[test]
    fn sanitize_config_refuses_unsupported_ref_storage() {
        assert!(sanitize_config(b"extensions.refstorage\nreftable\0").is_err());
        assert!(sanitize_config(b"extensions.refstorage\nfiles\0").is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_capped_errors_on_oversized_output_instead_of_truncating() {
        let mut spec = crate::executor::SpawnSpec::new("sh");
        spec.args(["-c", "head -c 5000000 /dev/zero | tr '\\0' x"]);
        let e = run_capped(spec, 1024).await.err().expect("must error");
        assert!(e.contains("exceeded"), "{e}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_capped_times_out_a_hanging_process() {
        let mut spec = crate::executor::SpawnSpec::new("sh");
        spec.args(["-c", "sleep 30"]);
        let started = std::time::Instant::now();
        let e = run_capped(spec, 1024).await.err().expect("must error");
        assert!(e.contains("timed out"), "{e}");
        assert!(started.elapsed() < Duration::from_secs(GIT_STATUS_TIMEOUT_SECS + 3));
    }

    // ── hostile-repository checks ───────────────────────────────────────────

    fn out(stderr: &str) -> GitOut {
        GitOut {
            success: false,
            stdout: Vec::new(),
            stderr: stderr.to_string(),
        }
    }

    #[test]
    fn only_gits_not_a_repository_message_means_not_a_repo() {
        assert!(is_not_a_repo(&out(
            "fatal: not a git repository (or any of the parent directories): .git"
        )));
        // Exit 128 for any other reason (a shallow/split repo we mis-described,
        // a missing object, a corrupt index) is an error, not "no chip".
        for e in [
            "fatal: bad object HEAD",
            "fatal: unable to read tree 0123",
            "fatal: index file corrupt",
            "fatal: could not read split-index file",
            "",
        ] {
            assert!(!is_not_a_repo(&out(e)), "{e}");
        }
    }

    #[test]
    fn escapes_root_catches_absolute_and_parent_components() {
        for bad in [
            "/etc/passwd",
            "../x",
            "a/../b",
            "a/b/..",
            "..",
            "../../../outside/f",
        ] {
            assert!(escapes_root(bad.as_bytes()), "{bad}");
        }
        for good in ["a.txt", "dir/sub/f", "..hidden", "a/..b/c", "dir/", "x..y"] {
            assert!(!escapes_root(good.as_bytes()), "{good}");
        }
    }

    /// A syntactically valid index (checksum bytes are not verified by the
    /// pre-scan; git does that itself).
    fn build_index(version: u32, hash: usize, paths: &[&str]) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"DIRC");
        b.extend_from_slice(&version.to_be_bytes());
        b.extend_from_slice(&(paths.len() as u32).to_be_bytes());
        let mut prev: Vec<u8> = Vec::new();
        for p in paths {
            let start = b.len();
            b.extend_from_slice(&[0u8; 40]);
            b.extend_from_slice(&vec![7u8; hash]);
            b.extend_from_slice(&((p.len().min(0xFFF)) as u16).to_be_bytes());
            if version == 4 {
                let common = prev
                    .iter()
                    .zip(p.as_bytes())
                    .take_while(|(a, b)| a == b)
                    .count();
                let strip = prev.len() - common;
                // git's encode_varint
                let mut v = vec![(strip & 127) as u8];
                let mut val = strip;
                while {
                    val >>= 7;
                    val != 0
                } {
                    val -= 1;
                    v.insert(0, 128 | (val & 127) as u8);
                }
                b.extend_from_slice(&v);
                b.extend_from_slice(&p.as_bytes()[common..]);
                b.push(0);
            } else {
                b.extend_from_slice(p.as_bytes());
                let name_at = 40 + hash + 2;
                let total = (name_at + p.len() + 8) & !7;
                b.resize(start + total, 0);
            }
            prev = p.as_bytes().to_vec();
        }
        b.extend_from_slice(&vec![0u8; hash]);
        b
    }

    #[test]
    fn scan_index_refuses_entries_outside_the_root_in_every_format() {
        for (version, hash) in [(2u32, 20usize), (3, 20), (4, 20), (2, 32), (4, 32)] {
            let ok = build_index(version, hash, &["a.txt", "dir/b.txt", "dir/sub/c.txt"]);
            assert!(scan_index(&ok).is_ok(), "v{version}/{hash} clean index");
            for bad in ["../../../outside/secret", "/etc/passwd", "dir/../../x"] {
                let idx = build_index(version, hash, &["a.txt", "dir/b.txt", bad]);
                let e = scan_index(&idx).err().unwrap_or_default();
                assert!(
                    e.contains("outside the project"),
                    "v{version}/{hash} {bad}: {e:?}"
                );
            }
        }
        // v4 prefix compression must not let a `..` hide in a shared prefix.
        let idx = build_index(4, 20, &["dir/a", "dir/../x"]);
        assert!(scan_index(&idx).is_err());
        assert!(scan_index(b"not an index at all, just text").is_err());
    }

    #[test]
    fn scan_index_reports_the_split_index_link() {
        let mut idx = build_index(2, 20, &["a.txt"]);
        let trailer = idx.split_off(idx.len() - 20);
        idx.extend_from_slice(b"link");
        idx.extend_from_slice(&20u32.to_be_bytes());
        idx.extend_from_slice(&[0xab; 20]);
        idx.extend_from_slice(&trailer);
        assert_eq!(scan_index(&idx).unwrap(), Some(vec![0xab; 20]));
    }

    #[test]
    fn scan_no_symlinks_refuses_any_symlink_at_any_depth() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        std::fs::create_dir_all(d.join("heads/feat")).unwrap();
        std::fs::write(d.join("heads/feat/x"), "ref").unwrap();
        let mut budget = 100;
        assert!(scan_no_symlinks(d, &mut budget, 0).is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/hostname", d.join("heads/feat/link")).unwrap();
            let mut budget = 100;
            let e = scan_no_symlinks(d, &mut budget, 0).unwrap_err();
            assert!(e.contains("symlink"), "{e}");
        }
        let mut budget = 1;
        assert!(
            scan_no_symlinks(d, &mut budget, 0).is_err(),
            "budget must bound the scan"
        );
    }

    #[cfg(unix)]
    #[test]
    fn scan_no_symlinks_refuses_a_fifo_without_opening_it() {
        use std::os::unix::ffi::OsStrExt as _;
        let tmp = tempfile::tempdir().unwrap();
        let fifo = tmp.path().join("main");
        let c = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let mut budget = 10;
        let e = scan_no_symlinks(tmp.path(), &mut budget, 0).unwrap_err();
        assert!(e.contains("not a regular file"), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn populate_sandbox_keeps_the_source_mtime_of_the_index() {
        let sb = GitSandbox::create().unwrap();
        let old = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        let paths = GitPaths {
            objects: PathBuf::new(),
            attributes: None,
            config: None,
            files: vec![
                ("HEAD".into(), b"ref: refs/heads/main\n".to_vec(), None),
                ("index".into(), b"DIRC".to_vec(), Some(old)),
            ],
            links: vec![],
        };
        populate_sandbox(&sb.dir, &paths, "[core]\n").unwrap();
        let got = std::fs::metadata(sb.dir.join("index"))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(got, old);
    }

    #[cfg(unix)]
    #[test]
    fn read_regular_capped_never_blocks_on_a_fifo_and_caps_size() {
        use std::os::unix::ffi::OsStrExt as _;
        let tmp = tempfile::tempdir().unwrap();
        let fifo = tmp.path().join("HEAD");
        let c = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let started = std::time::Instant::now();
        assert!(read_regular_capped(&fifo, 4096).is_err());
        assert!(read_small_text(&fifo, 4096).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        let big = tmp.path().join("big");
        std::fs::write(&big, vec![b'x'; 5000]).unwrap();
        assert!(read_regular_capped(&big, 4096).is_err());
        assert_eq!(read_regular_capped(&big, 5000).unwrap().len(), 5000);
        std::os::unix::fs::symlink(&big, tmp.path().join("l")).unwrap();
        assert!(read_regular_capped(&tmp.path().join("l"), 5000).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn sandbox_is_owner_only_and_has_no_way_to_alternates() {
        use std::os::unix::fs::PermissionsExt as _;
        let sb = GitSandbox::create().unwrap();
        let mode = std::fs::metadata(&sb.dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        let tmp = tempfile::tempdir().unwrap();
        let pack = tmp.path().join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        let paths = GitPaths {
            objects: PathBuf::new(),
            attributes: None,
            config: None,
            files: vec![("HEAD".into(), b"ref: refs/heads/main\n".to_vec(), None)],
            links: vec![("objects/pack".into(), pack)],
        };
        populate_sandbox(&sb.dir, &paths, "[core]\n").unwrap();
        assert!(sb.dir.join("objects/pack").exists());
        assert!(!sb.dir.join("objects/info").exists());
        assert!(std::fs::symlink_metadata(sb.dir.join("objects"))
            .unwrap()
            .file_type()
            .is_dir());
    }

    #[test]
    fn hardened_spec_pins_every_repository_redirect() {
        let spec = hardened_spec(Path::new("/p/root"), Path::new("/sb"), &["status"]);
        let get = |k: &str| {
            spec.env
                .vars
                .iter()
                .rev()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.to_string_lossy().into_owned())
        };
        assert_eq!(get("GIT_DIR").as_deref(), Some("/sb"));
        assert_eq!(get("GIT_COMMON_DIR").as_deref(), Some("/sb"));
        let in_sandbox = |n: &str| Some(Path::new("/sb").join(n).to_string_lossy().into_owned());
        assert_eq!(get("GIT_OBJECT_DIRECTORY"), in_sandbox("objects"));
        assert_eq!(get("GIT_INDEX_FILE"), in_sandbox("index"));
        assert_eq!(get("GIT_ALTERNATE_OBJECT_DIRECTORIES").as_deref(), Some(""));
        assert_eq!(get("GIT_CONFIG_COUNT").as_deref(), Some("0"));
        assert_eq!(get("LC_ALL").as_deref(), Some("C"));
        assert!(spec.args.iter().any(|a| a == "core.untrackedCache=false"));
    }

    #[cfg(unix)]
    mod resolve {
        use super::super::*;

        fn git(dir: &Path, args: &[&str]) {
            assert!(std::process::Command::new("git")
                .args(["-c", "user.name=T", "-c", "user.email=t@e.x"])
                .args(args)
                .current_dir(dir)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap()
                .status
                .success());
        }

        fn repo() -> tempfile::TempDir {
            let t = tempfile::tempdir().unwrap();
            git(t.path(), &["init", "-q", "-b", "main"]);
            std::fs::write(t.path().join("a.txt"), "a").unwrap();
            git(t.path(), &["add", "-A"]);
            git(t.path(), &["commit", "-qm", "i"]);
            t
        }

        #[test]
        fn resolves_a_clean_repo_and_copies_head_and_index() {
            let t = repo();
            let g = t.path().join(".git");
            let p = resolve_git_paths(&g, &|_| true).unwrap().unwrap();
            let names: Vec<_> = p.files.iter().map(|(n, _, _)| n.as_str()).collect();
            assert!(
                names.contains(&"HEAD") && names.contains(&"index"),
                "{names:?}"
            );
            assert!(p.links.iter().any(|(n, _)| n == "refs"));
            // `objects/info` is never linked, so alternates are unreachable.
            assert!(p.links.iter().all(|(n, _)| !n.starts_with("objects/info")));
        }

        #[test]
        fn alternates_naming_a_store_are_refused_and_comments_are_not() {
            let t = repo();
            let g = t.path().join(".git");
            let alt = g.join("objects/info/alternates");
            std::fs::write(&alt, "/somewhere/else/objects\n").unwrap();
            let e = resolve_git_paths(&g, &|_| true).err().unwrap();
            assert!(e.contains("alternate"), "{e}");
            std::fs::write(&alt, "# nothing\n\n").unwrap();
            assert!(resolve_git_paths(&g, &|_| true).is_ok());
            std::fs::remove_file(&alt).unwrap();
            std::fs::write(g.join("objects/info/http-alternates"), "http://x/objects\n").unwrap();
            assert!(resolve_git_paths(&g, &|_| true).is_err());
        }

        #[test]
        fn a_symlinked_ref_pack_or_fanout_is_refused() {
            let t = repo();
            let g = t.path().join(".git");
            let outside = tempfile::tempdir().unwrap();
            let target = outside.path().join("f");
            std::fs::write(&target, "x").unwrap();
            let link = g.join("refs/heads/evil");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(resolve_git_paths(&g, &|_| true)
                .unwrap_err()
                .contains("symlink"));
            std::fs::remove_file(&link).unwrap();
            assert!(resolve_git_paths(&g, &|_| true).is_ok());
            let fan = std::fs::read_dir(g.join("objects"))
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.file_name().unwrap().len() == 2)
                .unwrap();
            let obj = std::fs::read_dir(&fan)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let keep = std::fs::read(&obj).unwrap();
            std::fs::remove_file(&obj).unwrap();
            let moved = outside.path().join("obj");
            std::fs::write(&moved, keep).unwrap();
            std::os::unix::fs::symlink(&moved, &obj).unwrap();
            assert!(resolve_git_paths(&g, &|_| true)
                .unwrap_err()
                .contains("symlink"));
        }

        #[test]
        fn non_regular_repo_files_are_refused_not_waited_on() {
            use std::os::unix::ffi::OsStrExt as _;
            let t = repo();
            let g = t.path().join(".git");
            let packed = g.join("packed-refs");
            let c = std::ffi::CString::new(packed.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
            let started = std::time::Instant::now();
            assert!(resolve_git_paths(&g, &|_| true).is_err());
            assert!(started.elapsed() < Duration::from_secs(2));
        }

        #[test]
        fn shallow_and_shared_index_are_carried_into_the_sandbox() {
            let t = repo();
            let g = t.path().join(".git");
            std::fs::write(
                g.join("shallow"),
                "0123456789012345678901234567890123456789\n",
            )
            .unwrap();
            git(t.path(), &["update-index", "--split-index"]);
            let p = resolve_git_paths(&g, &|_| true).unwrap().unwrap();
            assert!(p.links.iter().any(|(n, _)| n == "shallow"));
            assert!(
                p.files
                    .iter()
                    .any(|(n, _, _)| n.starts_with("sharedindex.")),
                "{:?}",
                p.files.iter().map(|(n, _, _)| n).collect::<Vec<_>>()
            );
        }

        #[tokio::test]
        async fn prepare_reports_a_may_read_refusal() {
            let t = repo();
            let r = prepare_git_paths(t.path().to_path_buf(), |_| false).await;
            assert!(r.is_err(), "a guard that admits nothing must refuse");
        }
    }
}

#[cfg(all(test, windows))]
#[path = "git_windows_tests.rs"]
mod windows_tests;
