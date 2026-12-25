//! The files git doesn't know yet, found without git.
//!
//! Git's own search leaves the project on Windows: it goes into a link to a folder, and it asks
//! wherever the `.git` file of a folder inside says that folder's repository is, which can be
//! another computer. This walks the folders itself and follows nothing; git only says which
//! names are ignored, for which it looks at `.gitignore` files and at nothing else.
//!
//! What git does know is compared by git, name by name. [`find`] refuses where even that would
//! lead out: a file's place taken by such a folder, or files below what is a link by now.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};

use super::git::is_git_name;
use super::win_path::leads_away;
use crate::executor::{PipedOpts, SpawnSpec, StdioMode};

const GITLINK: u32 = 0o160000;
/// Files and folders looked at. A project with more isn't one git could list in time either.
const MOST: usize = 400_000;
const TIMEOUT: Duration = Duration::from_secs(30);

/// What `find` asks git with, after the arguments that shut it in.
pub const ASK: [&str; 6] = ["check-ignore", "--stdin", "-z", "-v", "-n", "--no-index"];

/// One name in a folder, with its path from the project, divided by `/`.
struct Seen {
    path: String,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    File,
    Link,
    Folder { git: bool },
}

/// As the disk compares names.
fn key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

/// Where the repository of the folder at `at` is, if it says it has one. `Some(None)`: on
/// another computer, which isn't asked.
fn repository_of(at: &Path) -> Option<Option<PathBuf>> {
    let git = at.join(".git");
    let m = std::fs::symlink_metadata(&git).ok()?;
    if leads_away(&git, at) {
        return Some(None);
    }
    let to = if m.is_dir() {
        git
    } else {
        let text = super::git::read_regular_capped(&git, 8192).ok()?;
        let text = String::from_utf8_lossy(&text);
        at.join(text.strip_prefix("gitdir:")?.trim())
    };
    // For a submodule git reads its branch as well, which can be in a third place.
    let away = |p: &Path| leads_away(p, at);
    let common = |to: &Path| {
        super::git::read_regular_capped(&to.join("commondir"), 8192)
            .is_ok_and(|c| away(&to.join(String::from_utf8_lossy(&c).trim())))
    };
    let parts = ["HEAD", "commondir", "refs", "packed-refs", "objects"];
    let all_here = !away(&to) && !parts.iter().any(|p| away(&to.join(p))) && !common(&to);
    Some(all_here.then_some(to))
}

fn is_repository(at: &Path) -> bool {
    repository_of(at).is_some_and(|to| {
        to.map_or(true, |to| {
            std::fs::symlink_metadata(to.join("HEAD")).is_ok()
        })
    })
}

fn look(root: &Path, folder: &str) -> Result<Vec<Seen>, String> {
    let entries = match std::fs::read_dir(root.join(folder)) {
        Ok(d) => d,
        // Gone since it was seen, or not ours to read: git passes over it too.
        Err(_) if !folder.is_empty() => return Ok(Vec::new()),
        Err(e) => return Err(format!("read the project's folder: {e}")),
    };
    let mut all = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name();
        let Ok(t) = e.file_type() else { continue };
        if is_git_name(&name) {
            continue;
        }
        let name = name.to_string_lossy();
        let path = match folder {
            "" => name.into_owned(),
            f => format!("{f}/{name}"),
        };
        let kind = if t.is_symlink() {
            Kind::Link
        } else if t.is_dir() {
            Kind::Folder {
                git: is_repository(&e.path()),
            }
        } else if t.is_file() {
            Kind::File
        } else {
            continue;
        };
        all.push(Seen { path, kind });
    }
    Ok(all)
}

/// Git, asked name by name which are ignored.
struct Ignored {
    child: tokio::process::Child,
    to: tokio::process::ChildStdin,
    from: BufReader<tokio::process::ChildStdout>,
}

impl Ignored {
    fn start(spec: SpawnSpec) -> Result<Self, String> {
        let opts = PipedOpts {
            stdin: StdioMode::Piped,
            stdout: StdioMode::Piped,
            stderr: StdioMode::Null,
            kill_on_drop: true,
            no_console_window: true,
            detached: false,
            new_process_group: false,
        };
        let mut child = crate::executor::current()
            .spawn_piped(spec, opts)
            .map_err(|e| super::git::spawn_words(&e, None))?;
        let (Some(to), Some(from)) = (child.stdin.take(), child.stdout.take()) else {
            return Err("spawn git: no pipes".into());
        };
        Ok(Self {
            child,
            to,
            from: BufReader::new(from),
        })
    }

    async fn of(&mut self, names: &[&str]) -> Result<Vec<bool>, String> {
        let mut ask = Vec::new();
        for n in names {
            // A name is never one of git's own signs.
            ask.extend_from_slice(b"./");
            ask.extend_from_slice(n.as_bytes());
            ask.push(0);
        }
        let (to, from) = (&mut self.to, &mut self.from);
        // It answers while it is still being asked.
        let say = async {
            to.write_all(&ask).await?;
            to.flush().await
        };
        let hear = async {
            let mut out = Vec::with_capacity(names.len());
            let mut field = Vec::new();
            for _ in names {
                // Where the rule is, its line, the rule, the name.
                let mut rule = Vec::new();
                for i in 0..4 {
                    field.clear();
                    from.read_until(0, &mut field).await?;
                    if field.pop() != Some(0) {
                        return Err(std::io::ErrorKind::UnexpectedEof.into());
                    }
                    if i == 2 {
                        rule = field.clone();
                    }
                }
                out.push(!rule.is_empty() && rule[0] != b'!');
            }
            Ok::<_, std::io::Error>(out)
        };
        let (said, heard) = tokio::join!(say, hear);
        let failed = |e: std::io::Error| format!("git check-ignore failed: {e}");
        let heard = heard.map_err(failed)?;
        said.map_err(failed)?;
        Ok(heard)
    }

    async fn end(self) {
        let Self {
            mut child,
            to,
            from,
            ..
        } = self;
        drop((to, from));
        let _ = child.wait().await;
    }
}

/// Untracked and not ignored: files and links, and repositories in here with a `/` at the end.
/// `tracked` is git's list of what it knows, mode and path. `ask` is [`ASK`], shut in.
pub async fn find(
    root: &Path,
    tracked: Vec<(u32, String)>,
    ask: SpawnSpec,
) -> Result<Vec<String>, String> {
    match tokio::time::timeout(TIMEOUT, walk(root, tracked, ask)).await {
        Ok(found) => found,
        Err(_) => Err(format!("git timed out after {}s", TIMEOUT.as_secs())),
    }
}

async fn walk(
    root: &Path,
    tracked: Vec<(u32, String)>,
    ask: SpawnSpec,
) -> Result<Vec<String>, String> {
    // Git has a submodule as one name.
    let submodules: HashSet<String> = tracked
        .iter()
        .filter(|(mode, _)| *mode == GITLINK)
        .map(|(_, p)| key(p))
        .collect();
    let mut known = HashSet::new();
    let mut holds_known = HashSet::new();
    for (_, path) in &tracked {
        let path = key(path);
        for (i, _) in path.match_indices('/').rev() {
            if !holds_known.insert(path[..i].to_string()) {
                break;
            }
        }
        known.insert(path);
    }
    let mut git = Ignored::start(ask)?;
    let mut out = Vec::new();
    let mut entered = HashSet::from([String::new()]);
    let mut taken = HashSet::new();
    let mut level = vec![String::new()];
    let mut count = 0;
    while !level.is_empty() {
        let (at, folders) = (root.to_path_buf(), std::mem::take(&mut level));
        let seen = tokio::task::spawn_blocking(move || {
            let mut all = Vec::new();
            for f in &folders {
                all.extend(look(&at, f)?);
                if all.len() > MOST {
                    break;
                }
            }
            Ok::<_, String>(all)
        })
        .await
        .map_err(|e| format!("look through the project: {e}"))??;
        count += seen.len();
        if count > MOST {
            return Err(format!(
                "git output exceeded {MOST} files and folders to look at"
            ));
        }
        let new: Vec<Seen> = seen
            .into_iter()
            .filter(|s| matches!(s.kind, Kind::Folder { .. }) || !known.contains(&key(&s.path)))
            .collect();
        let names: Vec<&str> = new.iter().map(|s| s.path.as_str()).collect();
        let ignored = git.of(&names).await?;
        for (s, ignored) in new.into_iter().zip(ignored) {
            let k = key(&s.path);
            if s.kind != Kind::File && known.contains(&k) {
                taken.insert(k.clone());
            }
            if ignored {
                continue;
            }
            match s.kind {
                Kind::File | Kind::Link => out.push(s.path),
                Kind::Folder { .. } if submodules.contains(&k) => {}
                Kind::Folder { git: true } if !holds_known.contains(&k) => {
                    out.push(format!("{}/", s.path));
                }
                Kind::Folder { .. } => {
                    entered.insert(k);
                    level.push(s.path);
                }
            }
        }
    }
    git.end().await;
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || stays(&root, &tracked, entered, &taken))
        .await
        .map_err(|e| format!("look through the project: {e}"))??;
    out.sort_unstable();
    Ok(out)
}

/// What git looks at for the names it knows: none below a link, and no folder in a file's place
/// whose repository is on another computer. `entered` was walked, `taken` are the folders seen
/// there under a known name.
fn stays(
    root: &Path,
    tracked: &[(u32, String)],
    entered: HashSet<String>,
    taken: &HashSet<String>,
) -> Result<(), String> {
    let out = |p: &str| {
        Err(format!(
            "What changed can’t be shown, because `{p}` leads out of this folder."
        ))
    };
    // A folder that was walked is a real one, and so is every folder above it.
    let mut real = entered;
    'names: for (_, path) in tracked {
        for (i, _) in path.match_indices('/') {
            let up = &path[..i];
            if real.contains(&key(up)) {
                continue;
            }
            match std::fs::symlink_metadata(root.join(up)) {
                Ok(m) if m.file_type().is_symlink() => return out(up),
                Ok(m) if m.is_dir() => {
                    real.insert(key(up));
                }
                // Nothing is below it.
                _ => continue 'names,
            }
        }
        let k = key(path);
        let at = root.join(path);
        let folder = k.rsplit_once('/').map_or("", |(f, _)| f);
        let is_folder = taken.contains(&k)
            || !real.contains(folder) && std::fs::symlink_metadata(&at).is_ok_and(|m| m.is_dir());
        if is_folder && repository_of(&at).is_some_and(|to| to.is_none()) {
            return out(path);
        }
    }
    Ok(())
}

/// The files of a new folder by its name alone, as git's short list has them.
pub fn folded(new: Vec<String>, tracked: &[(u32, String)]) -> Vec<String> {
    let holds: HashSet<String> = tracked
        .iter()
        .flat_map(|(_, p)| p.match_indices('/').map(|(i, _)| key(&p[..i])))
        .collect();
    let mut out: Vec<String> = new
        .into_iter()
        .map(|p| {
            let whole = p
                .match_indices('/')
                .find(|(i, _)| !holds.contains(&key(&p[..*i])));
            whole.map_or(p.clone(), |(i, _)| p[..=i].to_string())
        })
        .collect();
    out.dedup();
    out
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::git::{
        known_and_new, open_sandbox, resolve_git_paths, run_hardened_git_status, SandboxExtras,
    };
    use super::*;

    fn git(at: &Path, args: &[&str]) -> Vec<u8> {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=a", "-c", "user.email=a@example.com"])
            .args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"])
            .args(args)
            .current_dir(at)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        out.stdout
    }

    fn put(root: &Path, files: &[(&str, &str)]) {
        for (p, t) in files {
            let at = root.join(p);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, t).unwrap();
        }
    }

    async fn found(root: &Path) -> Result<Vec<String>, String> {
        let paths = resolve_git_paths(&root.join(".git"), &|_| true)
            .unwrap()
            .unwrap();
        let sandbox = open_sandbox(paths, SandboxExtras::default()).await.unwrap();
        known_and_new(root, &sandbox.dir).await.map(|r| r.1)
    }

    /// Every kind of thing there is, and git's own two lists to compare with.
    #[tokio::test]
    async fn it_finds_what_git_finds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        put(
            &root,
            &[
                (
                    ".gitignore",
                    "*.log\n!keep.log\n/out/\nnode_modules/\n:(top)x\n",
                ),
                ("src/.gitignore", "gen/*\n!gen/kept\n"),
                ("src/a.txt", ""),
                ("out/known.txt", ""),
                ("deep/er/known", ""),
                ("was-file", ""),
            ],
        );
        git(&root, &["add", "-f", "."]);
        git(&root, &["commit", "-qm", "x"]);
        std::fs::remove_file(root.join("was-file")).unwrap();
        put(
            &root,
            &[
                ("a b ü.txt", ""),
                ("x.log", ""),
                ("keep.log", ""),
                ("src/new", ""),
                ("src/gen/no", ""),
                ("src/gen/kept", ""),
                ("out/new", ""),
                ("node_modules/a/b.js", ""),
                ("all/new/one", ""),
                ("all/new/two", ""),
                ("deep/er/new", ""),
                ("was-file/inside", ""),
                ("not-one/.git/x", ""),
                ("not-one/y", ""),
                ("half/.git", "gitdir: nowhere\n"),
                ("half/z", ""),
                (":(top)src/magic", ""),
                ("-dash", ""),
                ("sub/in", ""),
            ],
        );
        std::fs::create_dir(root.join("empty")).unwrap();
        git(&root.join("sub"), &["init", "-q"]);
        git(&root.join("sub"), &["commit", "-qm", "x", "--allow-empty"]);
        std::os::unix::fs::symlink("src", root.join("link")).unwrap();
        std::os::unix::fs::symlink("/nowhere", root.join("broken")).unwrap();

        let theirs = git(&root, &["status", "--porcelain", "-z", "-uall"]);
        let mut theirs: Vec<String> = String::from_utf8(theirs)
            .unwrap()
            .split('\0')
            .filter_map(|l| l.strip_prefix("?? ").map(String::from))
            .collect();
        theirs.sort_unstable();
        let ours = found(&root).await.unwrap();
        assert_eq!(ours, theirs);
        assert!(ours.len() > 12, "{ours:?}");

        let paths = resolve_git_paths(&root.join(".git"), &|_| true)
            .unwrap()
            .unwrap();
        let known = String::from_utf8(git(&root, &["ls-files"])).unwrap();
        let known: Vec<_> = known.lines().map(|l| (0, l.to_string())).collect();
        let short = run_hardened_git_status(&root, paths)
            .await
            .unwrap()
            .unwrap();
        let mut short: Vec<String> = short.untracked.into_iter().map(|c| c.path).collect();
        // Git leaves this one out of its short list: it knows a file of that name.
        short.push("was-file/".into());
        short.sort_unstable();
        assert_eq!(folded(ours, &known), short);
    }

    /// Where even comparing what git knows would lead out, nothing is compared.
    #[tokio::test]
    async fn known_files_below_a_link_are_not_looked_at() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        put(
            &root,
            &[
                (".gitignore", "ig\n"),
                ("a/b/c", ""),
                ("ig/b/c", ""),
                ("d", ""),
            ],
        );
        git(&root, &["add", "-f", "."]);
        for at in ["a", "ig"] {
            std::fs::rename(root.join(at), root.join("aside")).unwrap();
            std::os::unix::fs::symlink("aside", root.join(at)).unwrap();
            let e = found(&root).await.unwrap_err();
            assert!(e.contains(&format!("`{at}`")), "{e}");
            std::fs::remove_file(root.join(at)).unwrap();
            std::fs::rename(root.join("aside"), root.join(at)).unwrap();
        }
        assert_eq!(found(&root).await.unwrap(), Vec::<String>::new());
    }
}
