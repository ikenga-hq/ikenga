//! The present state of a project's work tree, read in the sandbox of
//! [`super::super::git`]: nothing the repository configures is run.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::super::git::{self, GitOut, GitPaths, GitSandbox, SandboxExtras};
use super::disk::{self, Node};
use super::parts::{self, Hunk, Raw, Section, MODE};
use super::super::win_path;
use super::*;

/// Per git command. Past it the read fails with a reason; it never shows less.
const TIMEOUT_SECS: u64 = 30;
const LIST_CAP: u64 = 8 * 1024 * 1024;
const DIFF_CAP: u64 = 48 * 1024 * 1024;
/// More changed files than this are refused, not cut off.
const MAX_FILES: usize = 2000;
/// Files over this are not compared line by line.
const LINES_MAX: u64 = 1024 * 1024;
const MAX_ROWS: usize = 6000;
const MAX_ROW_CHARS: usize = 4000;
const CONTEXT: usize = 3;
const COMMITS_MAX: usize = 20;
const LINK: u32 = 0o120000;
const GITLINK: u32 = 0o160000;

/// An opened repository: a private git directory to run git against.
pub struct Repo {
    root: PathBuf,
    pub git_dir: PathBuf,
    sandbox: GitSandbox,
    objects: PathBuf,
    /// The index as it was copied from.
    copied: String,
    asked: tokio::sync::OnceCell<Asked>,
    /// The person's own attributes file.
    attributes: Option<PathBuf>,
}

/// One changed path.
pub struct State {
    pub path: String,
    pub kind: &'static str,
    /// Last commit, index: mode (0 = not there) and blob.
    pub head: (u32, String),
    pub index: (u32, String),
    pub node: Node,
    pub hunks: Vec<Hunk>,
    /// Per hunk; meaningless while `differs`.
    pub ticked: Vec<bool>,
    /// The mode changed on disk and in both versions there is a plain file.
    pub mode: Option<bool>,
    pub tick: &'static str,
    pub differs: bool,
    pub opaque: Option<&'static str>,
    pub lock: Option<&'static str>,
    pub seen: String,
    bytes: Option<Vec<u8>>,
}

impl State {
    /// Its contents on disk, where they are small enough to compare.
    pub fn bytes(&self) -> Option<&[u8]> {
        self.bytes.as_deref()
    }

    /// Single parts can be ticked and reverted: an edited text file whose
    /// staged version is a selection of its parts.
    pub fn by_part(&self) -> bool {
        self.kind == "edited"
            && matches!(self.node, Node::File { .. })
            && !self.differs
            && self.opaque.is_none()
            && self.lock.is_none()
            && self.hunks.len() + self.mode.is_some() as usize > 0
    }
}

pub struct Snapshot {
    /// The index moved before `HEAD` was read: worth another look.
    apart: bool,
    pub branch: Option<String>,
    pub detached: bool,
    pub head: Option<String>,
    pub blocked: Option<&'static str>,
    pub identity: bool,
    pub hooks: bool,
    pub files: Vec<State>,
    pub staged: String,
}

/// The person's own settings that change what git reports.
struct Prefs {
    extras: SandboxExtras,
    attributes: Option<PathBuf>,
}

/// `of`: something in the project it is asked for.
fn plain_git(cwd: &Path, of: &Path) -> crate::executor::SpawnSpec {
    let mut spec = crate::executor::SpawnSpec::new(git::program(of));
    super::super::chi_exec::inherit_scrubbed_env(&mut spec);
    spec.current_dir(win_path::for_git(cwd))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    spec
}

async fn prefs(paths: &GitPaths) -> Result<Prefs, String> {
    // Outside any repository, so only the system's and the person's own config
    // is read. `git config` runs no program.
    let ask = |args: Vec<String>| async move {
        let mut spec = plain_git(&std::env::temp_dir(), &paths.objects);
        spec.env("GIT_CEILING_DIRECTORIES", std::env::temp_dir());
        spec.env("GIT_DIR", "/dev/null");
        spec.args(args);
        let out = git::run_fed(spec, None, 1024 * 1024, 5).await?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        Ok::<_, String>(if out.success { text } else { String::new() })
    };
    let args = |of: &[&str]| of.iter().map(|a| a.to_string()).collect::<Vec<_>>();
    let set = ask(args(&[
        "config",
        "-z",
        "--get-regexp",
        r"^core\.(autocrlf|eol|symlinks|precomposeunicode|excludesfile|attributesfile)$",
    ]))
    .await?;
    let mut core = Vec::new();
    let (mut excludes, mut attributes) = (String::new(), String::new());
    for (k, v) in set.split('\0').filter_map(|e| e.split_once('\n')) {
        match k.strip_prefix("core.") {
            // The last one said wins.
            Some("excludesfile") => excludes = v.into(),
            Some("attributesfile") => attributes = v.into(),
            Some(k) => core.push((k.to_string(), v.to_string())),
            None => {}
        }
    }
    // Only git knows what `~` and `%(prefix)` stand for.
    for (name, v) in [
        ("excludesfile", &mut excludes),
        ("attributesfile", &mut attributes),
    ] {
        if v.starts_with(['~', '%', ':']) {
            let key = format!("core.{name}");
            *v = ask(args(&["config", "-z", "--type=path", "--get", &key])).await?;
        }
    }
    let own = |set: String, name: &str| -> Option<PathBuf> {
        let set = set.trim_end_matches('\0');
        if !set.is_empty() {
            return Some(PathBuf::from(set));
        }
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| Some(crate::platform::home_dir()?.join(".config")))?;
        Some(base.join("git").join(name))
    };
    let (excludes, attributes) = (own(excludes, "ignore"), own(attributes, "attributes"));
    let repo_attributes = paths.attributes.clone();
    blocking(move || {
        let small = |p: Option<PathBuf>| {
            p.and_then(|p| p.canonicalize().ok())
                .and_then(|p| git::read_regular_capped(&p, LINES_MAX).ok())
                .unwrap_or_default()
        };
        Prefs {
            extras: SandboxExtras {
                core,
                excludes: small(excludes),
                attributes: small(repo_attributes),
            },
            attributes: attributes.filter(|p| p.is_file()),
        }
    })
    .await
}

pub enum Found {
    Repo(Repo),
    /// No git here.
    None,
    /// A folder of a larger repository, which this never reads.
    Inside,
}

impl Repo {
    pub async fn open(place: &Place) -> Result<Found, String> {
        let root = place.root.clone();
        let check = place.check_git.clone();
        let may = move |p: &Path| check(p).is_ok();
        let (r, m) = (root.clone(), may.clone());
        let git_dir = blocking(move || git::resolve_git_dir(&r, &m)).await??;
        let copied = git_dir.as_deref().map(index_print).unwrap_or_default();
        let paths = git::prepare_git_paths(root.clone(), may).await?;
        let (Some(git_dir), Some(paths)) = (git_dir, paths) else {
            let inside = root
                .ancestors()
                .skip(1)
                .any(|d| std::fs::symlink_metadata(d.join(".git")).is_ok());
            return Ok(if inside { Found::Inside } else { Found::None });
        };
        let prefs = prefs(&paths).await?;
        let objects = paths.objects.clone();
        Ok(Found::Repo(Repo {
            sandbox: git::open_sandbox(paths, prefs.extras).await?,
            attributes: prefs.attributes,
            copied,
            asked: Default::default(),
            root,
            git_dir,
            objects,
        }))
    }

    /// Look at the same repository again, as it is now, without opening it anew.
    async fn refresh(&mut self, place: &Place) -> Result<(), String> {
        let copied = index_print(&self.git_dir);
        let check = place.check_git.clone();
        let may = move |p: &Path| check(p).is_ok();
        let paths = git::prepare_git_paths(self.root.clone(), may).await?;
        let paths = paths.ok_or("bad object: the repository went away")?;
        git::refresh_sandbox(&mut self.sandbox, &paths)?;
        self.copied = copied;
        Ok(())
    }

    /// Open it for a write: anything but a repository is a refusal.
    pub async fn need(place: &Place) -> Result<Repo, Fail> {
        match Repo::open(place).await? {
            Found::Repo(r) => Ok(r),
            _ => Err(no_repo()),
        }
    }

    fn spec(&self, args: &[&str]) -> crate::executor::SpawnSpec {
        let own = self
            .attributes
            .as_ref()
            .map(|p| format!("core.attributesFile={}", p.display()));
        let big = format!("core.bigFileThreshold={LINES_MAX}");
        let mut tail = vec!["-c", big.as_str(), "-c", "core.splitIndex=false"];
        if let Some(own) = &own {
            tail.extend(["-c", own.as_str()]);
        }
        tail.extend(args);
        let mut spec = git::hardened_spec(&self.root, &self.sandbox.dir, &tail);
        // A path is a path, never a pattern.
        spec.env("GIT_LITERAL_PATHSPECS", "1");
        spec
    }

    pub async fn git(
        &self,
        args: &[&str],
        stdin: Option<Vec<u8>>,
        cap: u64,
    ) -> Result<GitOut, String> {
        let out = git::run_fed(self.spec(args), stdin, cap, TIMEOUT_SECS).await?;
        self.sandbox.outdated()?;
        Ok(out)
    }

    pub async fn ok(&self, args: &[&str], stdin: Option<Vec<u8>>, cap: u64) -> Result<Vec<u8>, String> {
        let out = self.git(args, stdin, cap).await?;
        if out.success {
            return Ok(out.stdout);
        }
        let why: String = out.stderr.trim().chars().take(300).collect();
        let what = args.iter().find(|a| !a.starts_with('-')).unwrap_or(&"");
        Err(format!("git {what} failed: {why}"))
    }

    /// A blob's bytes, as committed or staged.
    pub async fn blob(&self, oid: &str) -> Result<Vec<u8>, String> {
        self.ok(&["cat-file", "blob", oid], None, disk::HASH_MAX * 128)
            .await
    }

    /// A blob as it would be checked out at `path` (line endings applied).
    pub async fn checked_out(&self, oid: &str, path: &str) -> Result<Vec<u8>, String> {
        let at = format!("--path={path}");
        self.ok(
            &["cat-file", "--filters", &at, oid],
            None,
            disk::HASH_MAX * 128,
        )
        .await
    }

    /// Store bytes as a blob. With a path, line endings are converted the way
    /// staging that path would; no filter can run, none is defined here.
    pub async fn store(&self, bytes: Vec<u8>, path: Option<&str>) -> Result<String, String> {
        let at = match path {
            Some(p) => format!("--path={p}"),
            None => "--no-filters".into(),
        };
        let mut spec = self.spec(&["hash-object", "-w", "--stdin", &at]);
        spec.env("GIT_OBJECT_DIRECTORY", win_path::for_git(&self.objects));
        let out = git::run_fed(spec, Some(bytes), 4096, TIMEOUT_SECS).await?;
        let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.success || !is_oid(&oid) {
            return Err(format!(
                "git could not store the file: {}",
                out.stderr.trim()
            ));
        }
        Ok(oid)
    }

    /// Write `lines` (`mode oid 0\tpath`, NUL-terminated) into the sandbox's
    /// copy of the index and return where it is.
    pub async fn write_index(&self, lines: Vec<u8>) -> Result<PathBuf, String> {
        self.ok(&["update-index", "-z", "--index-info"], Some(lines), 4096)
            .await?;
        Ok(self.index_path())
    }

    /// This sandbox's copy of the index.
    pub fn index_path(&self) -> PathBuf {
        self.sandbox.dir.join("index")
    }

    /// The disk can't say which files may be run (`core.fileMode=false`).
    pub async fn ignores_mode(&self) -> Result<bool, String> {
        let v = self
            .text(&["config", "--type=bool", "core.filemode"])
            .await?;
        Ok(v.as_deref() == Some("false"))
    }

    /// `path → (mode, oid)` of an index file.
    pub async fn entries(&self, index: &Path) -> Result<BTreeMap<Vec<u8>, (u32, String)>, String> {
        let mut spec = self.spec(&["ls-files", "-s", "-z"]);
        spec.env("GIT_INDEX_FILE", index);
        let out = git::run_fed(spec, None, DIFF_CAP, TIMEOUT_SECS).await?;
        if !out.success {
            return Err(format!("git ls-files failed: {}", out.stderr.trim()));
        }
        let mut all = BTreeMap::new();
        for rec in out.stdout.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let tab = rec.iter().position(|b| *b == b'\t').ok_or("git ls-files")?;
            let head = String::from_utf8_lossy(&rec[..tab]);
            let mut f = head.split(' ');
            let mode = u32::from_str_radix(f.next().unwrap_or(""), 8).unwrap_or(0);
            all.insert(
                rec[tab + 1..].to_vec(),
                (mode, f.next().unwrap_or("").into()),
            );
        }
        Ok(all)
    }

    /// The tree an index file would commit.
    pub async fn tree_of(&self, index: &Path) -> Result<String, String> {
        let mut spec = self.spec(&["write-tree"]);
        spec.env("GIT_INDEX_FILE", index);
        spec.env("GIT_OBJECT_DIRECTORY", win_path::for_git(&self.objects));
        let out = git::run_fed(spec, None, 4096, TIMEOUT_SECS).await?;
        if !out.success {
            return Err(format!("git write-tree failed: {}", out.stderr.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    /// `git commit-tree`, which runs no hook and signs nothing.
    pub async fn commit_tree(
        &self,
        args: &[&str],
        message: String,
        by: &super::member_commit::Author,
    ) -> Result<String, String> {
        let mut spec = self.spec(args);
        spec.env("GIT_OBJECT_DIRECTORY", win_path::for_git(&self.objects));
        for who in ["AUTHOR", "COMMITTER"] {
            spec.env(format!("GIT_{who}_NAME"), &by.name);
            spec.env(format!("GIT_{who}_EMAIL"), &by.email);
        }
        let out = git::run_fed(spec, Some(message.into_bytes()), 4096, TIMEOUT_SECS).await?;
        if !out.success {
            return Err(format!("git commit-tree failed: {}", out.stderr.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    async fn empty_tree(&self) -> Result<String, String> {
        let out = self
            .ok(
                &["hash-object", "-t", "tree", "--stdin"],
                Some(Vec::new()),
                4096,
            )
            .await?;
        Ok(String::from_utf8_lossy(&out).trim().to_string())
    }

    /// What `HEAD` is now, read from the repository itself.
    pub async fn text(&self, args: &[&str]) -> Result<Option<String>, String> {
        let out = self.git(args, None, LIST_CAP).await?;
        Ok(out
            .success
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()))
    }

    /// What is under way that has to end before anything else is changed.
    fn under_way(&self) -> Option<&'static str> {
        let has = |n: &str| std::fs::symlink_metadata(self.git_dir.join(n)).is_ok();
        if has("rebase-merge") || has("rebase-apply") {
            Some("rebase")
        } else if has("MERGE_HEAD") {
            Some("merge")
        } else if has("CHERRY_PICK_HEAD") {
            Some("cherry-pick")
        } else if has("REVERT_HEAD") {
            Some("revert")
        } else {
            None
        }
    }

    pub fn locked(&self) -> bool {
        std::fs::symlink_metadata(self.git_dir.join("index.lock")).is_ok()
    }

    /// What the settings say about committing.
    pub(super) async fn asked(&self) -> Result<Asked, String> {
        self.asked.get_or_try_init(|| self.ask()).await.copied()
    }

    async fn ask(&self) -> Result<Asked, String> {
        let mut spec = plain_git(&self.root, &self.root);
        spec.env("GIT_DIR", win_path::for_git(&self.git_dir)).args([
            "config",
            "-z",
            "--get-regexp",
            r"^((user|author|committer)\.(name|email)|commit\.gpgsign|core\.hookspath|hook\..*\.event)$",
        ]);
        let out = git::run_fed(spec, None, 256 * 1024, 5).await?;
        let set = String::from_utf8_lossy(&out.stdout).into_owned();
        let set: Vec<(String, String)> = (set.split('\0').filter(|e| !e.is_empty()))
            .map(|e| e.split_once('\n').unwrap_or((e, "")))
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let names: Vec<&str> = set.iter().map(|(k, _)| k.as_str()).collect();
        let identity =
            std::env::var_os("GIT_AUTHOR_EMAIL").is_some() || knows_who(&names.join("\n"));
        // Alone in its line a setting means yes, and then it has no value.
        let no = ["false", "no", "off", "0"];
        let signs = set.iter().rev().find(|(k, _)| k == "commit.gpgsign");
        let signs = signs.is_some_and(|(_, v)| !no.contains(&v.to_lowercase().as_str()));
        let (root, git_dir) = (self.root.clone(), self.git_dir.clone());
        let hooks = blocking(move || has_hooks(&root, &git_dir, &set)).await?;
        Ok(Asked {
            identity,
            hooks,
            signs,
        })
    }

    /// The files git doesn't know, where it isn't left to look for them itself. They are
    /// those beside the index of this sandbox, so they hold until that is refreshed.
    async fn new_files(&self) -> Result<Vec<String>, String> {
        if !cfg!(windows) {
            return Ok(Vec::new());
        }
        let found = git::known_and_new(&self.root, &self.sandbox.dir).await;
        Ok(found.map_err(too_many)?.1)
    }

    /// `new`: from [`Self::new_files`].
    async fn status(&self, new: &[String]) -> Result<Vec<u8>, String> {
        let args = [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--no-renames",
            if cfg!(windows) {
                "--untracked-files=no"
            } else {
                "--untracked-files=all"
            },
            // `none` would run git inside each submodule, under its config.
            "--ignore-submodules=all",
        ];
        let mut tries = 0;
        let mut out = loop {
            self.sandbox.renew()?;
            match self.ok(&args, None, LIST_CAP).await {
                Err(e) if e == git::PACKED && tries < 5 => tries += 1,
                r => break r.map_err(too_many)?,
            }
        };
        for path in new {
            out.extend_from_slice(format!("? {path}\0").as_bytes());
        }
        Ok(out)
    }

    /// Whether what is on disk at `path` isn't in a commit, or not as it is.
    pub async fn is_changed(&self, path: &str) -> Result<bool, String> {
        let new = self.new_files().await?;
        let all = parse_status(&self.status(&new).await?)?;
        Ok(all.entries.contains_key(path.as_bytes()))
    }

    pub async fn snapshot(&mut self, place: &Place) -> Result<Snapshot, String> {
        // Listed once to know which files to look at, and again once they were.
        // What git says about a file holds only if the file is the same before
        // and after git read it; one that isn't is `CHANGING`.
        // Looking through the folders takes the longest, so that is done once: what
        // happens to one of the new files meanwhile shows when it is read.
        let mut new = self.new_files().await?;
        let mut listed = parse_status(&self.status(&new).await?)?;
        // The index was copied a moment before `HEAD` was read. A commit in
        // between would make what it committed look staged the other way round.
        for _ in 0..3 {
            if index_print(&self.git_dir) == self.copied {
                break;
            }
            self.refresh(place).await?;
            new = self.new_files().await?;
            listed = parse_status(&self.status(&new).await?)?;
        }
        let apart = index_print(&self.git_dir) != self.copied;
        if listed.entries.len() > MAX_FILES {
            return Err(format!(
                "{} files changed, more than can be shown here (the limit is {MAX_FILES}). A folder may be missing from .gitignore.",
                listed.entries.len()
            ));
        }
        let base = match &listed.head {
            Some(h) => {
                // From here on this sandbox is at that commit, wherever the
                // branch goes meanwhile: everything below is about one state.
                self.sandbox.pin(h)?;
                h.clone()
            }
            None => self.empty_tree().await?,
        };
        let root = self.root.clone();
        let entries = listed.entries;
        let (paths, before) = blocking(move || {
            // Git gives up on one of these, and says less about why.
            for (p, _) in entries.iter().filter(|(_, e)| !e.untracked) {
                if at(&root, p).is_ok_and(|p| disk::open(&p).is_err_and(|e| disk::is_held(&e))) {
                    return Err(format!(
                        "{} is open in another program that lets nobody else read it. Close it there to see what changed.",
                        String::from_utf8_lossy(p)
                    ));
                }
            }
            let paths: Vec<Vec<u8>> = entries.into_keys().collect();
            let before = stamps(&root, &paths);
            Ok((paths, before))
        })
        .await??;
        const DIFF: &[&str] = &[
            "--patch-with-raw",
            "-z",
            "-U0",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-abbrev",
        ];
        // Compared with the index only, so submodules can be named here: this
        // reads two ids and runs nothing.
        let mut cached = vec!["diff", "--cached", "--ignore-submodules=none"];
        cached.extend(DIFF);
        cached.extend([base.as_str(), "--"]);
        let mut disk = vec!["diff", "--ignore-submodules=all"];
        disk.extend(DIFF);
        disk.extend([base.as_str(), "--"]);
        let (status, cached, disk, filtered, asked) = tokio::join!(
            self.status(&new),
            self.ok(&cached, None, DIFF_CAP),
            self.ok(&disk, None, DIFF_CAP),
            self.filtered(paths.iter()),
            self.asked()
        );
        let mut st = parse_status(&status?)?;
        (st.head, st.branch, st.detached) = (listed.head, listed.branch, listed.detached);
        let filtered = filtered?;
        let mut staged = by_path(parts::parse(&cached.map_err(too_many)?)?);
        let mut on_disk = by_path(parts::parse(&disk.map_err(too_many)?)?);

        // `status` was told to leave submodules out: a staged move of one is
        // part of the next commit all the same.
        for (path, (raw, _)) in &staged {
            let link = raw.old_mode == GITLINK || raw.new_mode == GITLINK;
            if link && !st.entries.contains_key(path) {
                let ids = self
                    .ok(
                        &[
                            "diff-index",
                            "--cached",
                            "--raw",
                            "-z",
                            "--no-abbrev",
                            "--no-renames",
                            "--ignore-submodules=none",
                            &base,
                            "--",
                            &String::from_utf8_lossy(path),
                        ],
                        None,
                        LIST_CAP,
                    )
                    .await?;
                let ids = String::from_utf8_lossy(&ids).into_owned();
                let f: Vec<&str> = ids.split([' ', '\0']).collect();
                st.entries.insert(
                    path.clone(),
                    Entry {
                        head: (raw.old_mode, f.get(2).unwrap_or(&"").to_string()),
                        index: (raw.new_mode, f.get(3).unwrap_or(&"").to_string()),
                        ..Entry::default()
                    },
                );
            }
        }
        let root = self.root.clone();
        let entries = std::mem::take(&mut st.entries);
        let files = blocking(move || {
            entries
                .into_iter()
                .map(|(p, e)| {
                    let f = filtered.contains(&p);
                    let on_disk = on_disk.remove(&p);
                    let seen_there = on_disk.as_ref().is_some_and(|(r, _)| r.new_mode != 0);
                    let s = state_of(&root, p.clone(), e, staged.remove(&p), on_disk, f)?;
                    // Its stamp is taken again once everything was read. One
                    // that was only there for git has none.
                    let still = before
                        .get(&p)
                        .is_some_and(|b| matches!(stamp(&root, &p), Stamp::Sure(s) if s == *b))
                        && !(s.node == Node::Missing && seen_there);
                    Ok(settled(s, still))
                })
                .collect::<Result<Vec<_>, String>>()
        })
        .await??;

        let conflict = files.iter().any(|f| f.kind == "conflict");
        let mut token = Sha256::new();
        token.update(format!("{:?}{:?}", st.head, st.branch));
        for f in files.iter().filter(|f| f.index != f.head) {
            token.update(format!("{}\0{:?}\0", f.path, f.index));
        }
        let asked = asked?;
        Ok(Snapshot {
            apart,
            blocked: self.under_way().or(conflict.then_some("conflict")),
            identity: asked.identity,
            hooks: asked.hooks,
            branch: st.branch,
            detached: st.detached,
            head: st.head,
            files,
            staged: hex(token.finalize()),
        })
    }

    /// Paths some attribute sends through a filter (LFS, encryption, ...).
    pub async fn filtered(
        &self,
        paths: impl Iterator<Item = &Vec<u8>>,
    ) -> Result<HashSet<Vec<u8>>, String> {
        let mut ask = Vec::new();
        for p in paths.filter(|p| !p.ends_with(b"/")) {
            ask.extend_from_slice(p);
            ask.push(0);
        }
        if ask.is_empty() {
            return Ok(HashSet::new());
        }
        let out = self
            .ok(
                &["check-attr", "-z", "--stdin", "filter"],
                Some(ask),
                LIST_CAP,
            )
            .await?;
        let f: Vec<&[u8]> = out.split(|b| *b == 0).collect();
        Ok(f.chunks_exact(3)
            .filter(|c| c[2] != b"unspecified" && c[2] != b"unset")
            .map(|c| c[0].to_vec())
            .collect())
    }
}

/// See [`Repo::asked`].
#[derive(Clone, Copy)]
pub struct Asked {
    /// Whether git knows who commits. It would make a name up otherwise.
    pub identity: bool,
    pub hooks: bool,
    /// Whether commits are signed.
    pub signs: bool,
}

/// What git runs at a commit, by the names it has.
const HOOKS: [&str; 4] = [
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
];

/// Whether a commit here runs something of the project's or the person's. `set`: the settings
/// that say so, the last one of a name being the one that counts.
fn has_hooks(root: &Path, git_dir: &Path, set: &[(String, String)]) -> bool {
    // Newer versions of git take a program from the settings as well.
    let named = |(k, v): &(String, String)| k.starts_with("hook.") && HOOKS.contains(&v.as_str());
    if set.iter().any(named) {
        return true;
    }
    let own = set.iter().rev().find(|(k, _)| k == "core.hookspath");
    let dir = match own.map(|(_, v)| v.as_str()) {
        Some(v) if !v.is_empty() => match (v.strip_prefix("~/"), crate::platform::home_dir()) {
            (Some(rest), Some(home)) => home.join(rest),
            _ => root.join(v),
        },
        _ => {
            // Those of a second work tree are with the first.
            let common = std::fs::read_to_string(git_dir.join("commondir"));
            git_dir.join(common.unwrap_or_default().trim()).join("hooks")
        }
    };
    // Not looked at on another computer. That it is set is enough to say so.
    if win_path::leads_away(&dir, root) {
        return true;
    }
    HOOKS.iter().any(|h| runs(&dir.join(h)))
}

fn runs(hook: &Path) -> bool {
    let is = |p: &Path| std::fs::metadata(p).is_ok_and(|m| m.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        is(hook) && std::fs::metadata(hook).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        is(hook) || is(&hook.with_extension("exe"))
    }
}

/// `names`: the identity settings that are set, one a line.
pub fn knows_who(names: &str) -> bool {
    let has = |what: &str| {
        let one = |who: &str| names.lines().any(|l| l == format!("{who}.{what}"));
        one("user") || (one("author") && one("committer"))
    };
    has("name") && has("email")
}

/// Which index is there. Git replaces it whole, so its identity tells. Windows
/// gives a new file the identity of the one it replaces, and its clock is slow:
/// there the checksum at the end tells.
fn index_print(git_dir: &Path) -> String {
    let at = git_dir.join("index");
    let print = std::fs::symlink_metadata(&at).map_or(String::new(), |m| disk::stat_print(&m));
    #[cfg(windows)]
    let print = {
        use std::io::{Read as _, Seek as _};
        let mut sum = Vec::new();
        let _ = disk::open(&at).and_then(|mut f| {
            f.seek(std::io::SeekFrom::End(-20))?;
            f.read_to_end(&mut sum)
        });
        format!("{print}-{}", hex(sum))
    };
    print
}

fn no_repo() -> Fail {
    refuse("gone", "This folder isn’t tracked by git.")
}

fn too_many(e: String) -> String {
    if e.contains("exceeded") || e.contains("timed out") {
        format!("There is too much changed here to show ({e}). A folder may be missing from .gitignore.")
    } else {
        e
    }
}

pub fn is_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn by_path(all: Vec<(Raw, Section)>) -> HashMap<Vec<u8>, (Raw, Section)> {
    all.into_iter()
        .map(|(r, s)| (r.path.clone(), (r, s)))
        .collect()
}

#[derive(Default)]
struct Entry {
    head: (u32, String),
    index: (u32, String),
    /// The disk holds what is staged.
    clean: bool,
    untracked: bool,
    conflict: bool,
}

#[derive(Default)]
struct Status {
    branch: Option<String>,
    detached: bool,
    head: Option<String>,
    entries: BTreeMap<Vec<u8>, Entry>,
}

fn parse_status(out: &[u8]) -> Result<Status, String> {
    let bad = || "git status produced unrecognised output".to_string();
    let mut st = Status::default();
    let mut known = false;
    for rec in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
        let text = String::from_utf8_lossy(rec);
        if let Some(h) = text.strip_prefix("# ") {
            if let Some(oid) = h.strip_prefix("branch.oid ") {
                known = true;
                st.head = is_oid(oid).then(|| oid.to_string());
            } else if let Some(b) = h.strip_prefix("branch.head ") {
                st.detached = b == "(detached)";
                st.branch = (!st.detached).then(|| b.to_string());
            }
            continue;
        }
        // The path is the last field and may hold anything, spaces included.
        let path = |skip: usize| -> Result<Vec<u8>, String> {
            let p = rec
                .splitn(skip + 1, |b| *b == b' ')
                .nth(skip)
                .ok_or_else(bad)?;
            if git::escapes_root(p) {
                return Err("git reported a path outside the project; refusing".into());
            }
            Ok(p.to_vec())
        };
        let f: Vec<&str> = text.split(' ').collect();
        let mode = |i: usize| u32::from_str_radix(f.get(i).unwrap_or(&""), 8).map_err(|_| bad());
        match rec[0] {
            b'?' => st.entries.entry(path(1)?).or_default().untracked = true,
            b'u' => {
                let e = Entry {
                    conflict: true,
                    ..Entry::default()
                };
                st.entries.insert(path(10)?, e);
            }
            b'1' if f.len() > 8 => {
                let e = Entry {
                    head: (mode(3)?, f[6].to_string()),
                    index: (mode(4)?, f[7].to_string()),
                    clean: f[1].ends_with('.'),
                    ..Entry::default()
                };
                st.entries.insert(path(8)?, e);
            }
            _ => return Err(bad()),
        }
    }
    if !known {
        return Err(bad());
    }
    Ok(st)
}

/// Still being written: its lines and its contents were read at different times.
pub const CHANGING: &str = "changing";

/// Two writes this close together can carry the same time.
const CLOCK_STEP: Duration = Duration::from_millis(if cfg!(windows) { 20 } else { 10 });
/// The same where a file system keeps whole seconds only, or every other one
/// (exFAT, HFS+, some network folders).
const COARSE_STEP: Duration = Duration::from_secs(2);

/// How long after a change at `when` (since 1970) its time says for sure that
/// nothing else was written.
fn step_of(when: Duration) -> Duration {
    if when.subsec_nanos() == 0 {
        COARSE_STEP
    } else {
        CLOCK_STEP
    }
}

enum Stamp {
    Sure(String),
    /// Changed too recently to tell; sure after this long.
    Soon(Duration),
    /// Not a name that can be looked at.
    Unknown,
}

/// Where a path of git's is on disk. Git divides names with `/` alone.
fn at(root: &Path, path: &[u8]) -> Result<PathBuf, String> {
    let path = std::str::from_utf8(path).map_err(|e| e.to_string())?;
    if cfg!(windows) && path.contains('\\') {
        return Err(format!("Windows has no file named `{path}`"));
    }
    disk::inside(root, path)
}

/// What tells that a file was not written to: which one it is and when it last
/// changed. Its contents would not do: a file saved by emptying and filling it
/// is empty again at every save, with something else for git to read in between.
fn stamp(root: &Path, path: &[u8]) -> Stamp {
    if std::str::from_utf8(path).is_err() {
        return Stamp::Unknown;
    }
    let Some(m) = at(root, path).ok().and_then(|p| std::fs::symlink_metadata(p).ok()) else {
        return Stamp::Sure("-".into());
    };
    #[cfg(unix)]
    let when = {
        use std::os::unix::fs::MetadataExt as _;
        Duration::new(m.ctime().max(0) as u64, m.ctime_nsec() as u32)
    };
    #[cfg(not(unix))]
    let when = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .unwrap_or_default();
    #[cfg(test)]
    let when = if COARSE.lock().unwrap().contains(root) {
        Duration::from_secs(when.as_secs())
    } else {
        when
    };
    let step = step_of(when);
    match (std::time::UNIX_EPOCH + when).elapsed() {
        Ok(ago) if ago < step => Stamp::Soon(step - ago),
        _ => Stamp::Sure(format!("{}-{when:?}", disk::stat_print(&m))),
    }
}

/// Folders whose files keep whole seconds only, in the tests.
#[cfg(test)]
pub static COARSE: std::sync::LazyLock<std::sync::Mutex<HashSet<PathBuf>>> =
    std::sync::LazyLock::new(Default::default);

/// Each file's [`stamp`], after a short wait for those written just now. One
/// that would take longer to be sure of has none: it shows as being written,
/// and the next look settles it.
fn stamps(root: &Path, paths: &[Vec<u8>]) -> HashMap<Vec<u8>, String> {
    let all = || paths.iter().map(|p| (p.clone(), stamp(root, p)));
    let mut out: HashMap<_, _> = all().collect();
    let soon = |s: &Stamp| matches!(s, Stamp::Soon(d) if *d <= CLOCK_STEP);
    if out.values().any(soon) {
        std::thread::sleep(CLOCK_STEP);
        out = all().collect();
    }
    let sure = |(p, s)| match s {
        Stamp::Sure(s) => Some((p, s)),
        _ => None,
    };
    out.into_iter().filter_map(sure).collect()
}

fn node_at(root: &Path, path: &str) -> std::io::Result<(Node, Option<Vec<u8>>)> {
    if path.ends_with('/') {
        return Ok((Node::Other, None));
    }
    match at(root, path.as_bytes()) {
        Ok(p) => disk::read(&p, LINES_MAX),
        // Under a link or a file: git sees nothing there either.
        Err(_) => Ok((Node::Missing, None)),
    }
}

/// `s` as it is if the file wasn't written to while it was read (`still`);
/// else nothing about its lines or its tick is to be believed yet.
fn settled(s: State, still: bool) -> State {
    // Locked for good, or not read at all: nothing here depends on its contents.
    if s.lock.is_some_and(|l| l != "filter") || still {
        return s;
    }
    State {
        lock: Some(CHANGING),
        tick: if s.index == s.head { "out" } else { "part" },
        differs: false,
        hunks: Vec::new(),
        ticked: Vec::new(),
        mode: None,
        bytes: None,
        seen: format!("{CHANGING}-{}", s.seen),
        ..s
    }
}

fn is_text(bytes: &[u8]) -> bool {
    !bytes[..bytes.len().min(8000)].contains(&0)
}

fn state_of(
    root: &Path,
    raw_path: Vec<u8>,
    e: Entry,
    staged: Option<(Raw, Section)>,
    on_disk: Option<(Raw, Section)>,
    filtered: bool,
) -> Result<State, String> {
    let named = String::from_utf8(raw_path);
    let odd_name = named.is_err();
    let path = named.unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    let nested = path.ends_with('/');
    let mut held = false;
    let (node, bytes) = if odd_name {
        (Node::Other, None)
    } else {
        match node_at(root, &path) {
            Err(why) if e.untracked && disk::is_held(&why) => {
                held = true;
                (Node::Missing, None)
            }
            r => r.map_err(|e| format!("read {path}: {e}"))?,
        }
    };
    let gitlink = e.head.0 == GITLINK || e.index.0 == GITLINK;
    let kind = match () {
        _ if e.conflict => "conflict",
        _ if gitlink => "submodule",
        _ if nested || (e.untracked && node == Node::Other) => "repository",
        _ if e.head.0 == 0 => "new",
        _ if node == Node::Missing => "removed",
        _ => "edited",
    };
    let lock = match kind {
        "conflict" => Some("conflict"),
        "submodule" => Some("submodule"),
        "repository" => Some("repository"),
        _ if odd_name => Some("name"),
        _ if held => Some("held"),
        // Where it leads is written down there as a place on this computer.
        _ if cfg!(windows) && matches!(node, Node::Link(_)) => Some("link"),
        _ if filtered => Some("filter"),
        _ => None,
    };
    let large = matches!(node, Node::File { size, .. } if size > LINES_MAX);
    let binary = staged.as_ref().is_some_and(|(_, s)| s.binary)
        || on_disk.as_ref().is_some_and(|(_, s)| s.binary)
        || bytes.as_deref().is_some_and(|b| !is_text(b));
    let opaque = match () {
        _ if large => Some("large"),
        _ if binary => Some("binary"),
        _ => None,
    };

    let staged_hunks = staged.map(|(_, s)| s.hunks).unwrap_or_default();
    let mut hunks = on_disk.map(|(_, s)| s.hunks).unwrap_or_default();
    // Unstaged new files are not in git's diff.
    if e.untracked && opaque.is_none() {
        let added = match (&bytes, &node) {
            (Some(b), _) => parts::lines(b).into_iter().map(<[u8]>::to_vec).collect(),
            (_, Node::Link(t)) => vec![t.clone()],
            _ => Vec::new(),
        };
        // Back on disk after its removal was staged: not a new file.
        hunks = if added.is_empty() || e.head.0 != 0 {
            Vec::new()
        } else {
            vec![Hunk {
                old_start: 0,
                old: Vec::new(),
                new_start: 1,
                new: added,
            }]
        };
    }

    let changed = e.index != e.head;
    let ticked: Vec<bool> = hunks
        .iter()
        .map(|h| staged_hunks.iter().any(|s| s.same_edit(h)))
        .collect();
    let plain = |m: u32| m & 0o170000 == 0o100000;
    let disk_mode = match &node {
        // Windows doesn't know who may run a file: as git has it.
        Node::File { .. } if cfg!(windows) && plain(e.index.0) => e.index.0,
        Node::File { .. } if cfg!(windows) && plain(e.head.0) => e.head.0,
        Node::File { exec: true, .. } => 0o100755,
        Node::File { .. } => 0o100644,
        Node::Link(_) => LINK,
        _ => 0,
    };
    let moded = plain(e.head.0) && plain(disk_mode) && kind == "edited";
    let mode = (moded && e.head.0 != disk_mode).then_some(e.index.0 == disk_mode);
    let mode_differs = moded && e.index.0 != e.head.0 && e.index.0 != disk_mode;
    // Every staged run is one of the disk's: the staged version is a selection.
    let selection = staged_hunks
        .iter()
        .all(|s| hunks.iter().any(|h| s.same_edit(h)));
    let (tick, differs) = match () {
        _ if !changed => ("out", false),
        // What was staged is exactly what is on disk.
        _ if e.clean && !e.untracked => ("in", false),
        _ if kind == "edited"
            && plain(e.index.0)
            && plain(disk_mode)
            && opaque.is_none()
            && !e.untracked
            && !mode_differs
            && selection =>
        {
            let all = ticked.iter().all(|t| *t) && mode.unwrap_or(true);
            (if all { "in" } else { "part" }, false)
        }
        _ if lock.is_some() => ("in", false),
        _ => ("part", true),
    };
    let seen = hex(Sha256::digest(format!(
        "{:?}|{:?}|{}|{}|{}",
        e.head,
        e.index,
        e.untracked,
        e.conflict,
        node.print()
    )));
    Ok(State {
        path,
        kind,
        head: e.head,
        index: e.index,
        node,
        hunks,
        ticked,
        mode,
        tick,
        differs,
        opaque,
        lock,
        seen,
        bytes,
    })
}

fn view_part(h: &Hunk, ticked: bool) -> Part {
    Part {
        id: h.id(),
        kind: "lines",
        old_start: h.old_start,
        old_lines: h.old.len() as u32,
        new_start: h.new_start,
        new_lines: h.new.len() as u32,
        ticked,
        who: Vec::new(),
        rows: Vec::new(),
    }
}

async fn shown(place: &Place, f: &State) -> ChangedFile {
    let mut parts: Vec<Part> = f
        .hunks
        .iter()
        .zip(&f.ticked)
        .map(|(h, t)| view_part(h, *t && !f.differs))
        .collect();
    if let (Some(pool), false) = (&place.db, parts.is_empty()) {
        let who = authors::of_parts(
            pool,
            &place.root.join(&f.path),
            f.bytes.as_deref(),
            &f.hunks,
        )
        .await;
        for (p, w) in parts.iter_mut().zip(who) {
            p.who = w;
        }
    }
    if let Some(ticked) = f.mode {
        parts.push(Part {
            id: MODE.into(),
            kind: "mode",
            old_start: 0,
            old_lines: 0,
            new_start: 0,
            new_lines: 0,
            ticked,
            who: Vec::new(),
            rows: Vec::new(),
        });
    }
    let counted = f.opaque.is_none() && f.lock.map_or(true, |l| l == "filter");
    let sum = |n: fn(&Hunk) -> usize| counted.then(|| f.hunks.iter().map(n).sum::<usize>() as u32);
    ChangedFile {
        path: f.path.clone(),
        kind: f.kind,
        seen: f.seen.clone(),
        tick: f.tick,
        differs: f.differs,
        added: sum(|h| h.new.len()),
        removed: sum(|h| h.old.len()),
        opaque: f.opaque,
        lock: f.lock,
        by_part: f.by_part(),
        parts,
    }
}

/// How often to look before a file that is being written is taken for that. The
/// list says it at once, isn't held up, and is asked for again soon after.
const FOR_THE_LIST: usize = 1;
const FOR_ONE_FILE: usize = 2;

/// The repository and a state of it that hangs together: every file's lines,
/// tick and fingerprint are of the same contents.
async fn look_at(
    place: &Place,
    patience: usize,
) -> Result<Result<(Repo, Snapshot), Found>, String> {
    let waits = git::AGAIN_AFTER.iter().map(Some).chain([None]);
    let mut open: Option<Repo> = None;
    for (n, wait) in waits.enumerate() {
        let had = open.take();
        let looked = async {
            let mut repo = match had {
                Some(mut repo) => {
                    repo.refresh(place).await?;
                    repo
                }
                None => match Repo::open(place).await? {
                    Found::Repo(repo) => repo,
                    other => return Ok(Err(other)),
                },
            };
            let s = repo.snapshot(place).await?;
            Ok(Ok((repo, s)))
        };
        let r: Result<_, String> = looked.await;
        let again = match &r {
            Ok(Ok((_, s))) => {
                let changing = |f: &State| f.lock == Some(CHANGING);
                s.apart && n == 0 || n + 1 < patience && s.files.iter().any(changing)
            }
            Ok(Err(_)) => false,
            Err(e) => git::moved_under_us(e),
        };
        match wait {
            Some(ms) if again => {
                open = r.ok().and_then(Result::ok).map(|(repo, _)| repo);
                tokio::time::sleep(std::time::Duration::from_millis(*ms)).await;
            }
            _ => return r.map_err(git::gave_up),
        }
    }
    unreachable!("the last read is returned")
}

impl Repo {
    /// Open the repository and read its state, for a write.
    pub async fn look(place: &Place) -> Result<(Repo, Snapshot), Fail> {
        look_at(place, FOR_ONE_FILE).await?.map_err(|_| no_repo())
    }
}

/// Everything that changed since the last commit.
pub async fn view(place: &Place) -> Result<ChangesView, String> {
    let state = |state| ChangesView {
        state,
        ..Default::default()
    };
    let view = match view_ready(place).await {
        Err(e) if e.contains(git::refusal::NETWORK) => state("unsupported"),
        Err(e) if e.contains(git::refusal::NO_GIT) => state("noGit"),
        r => r?,
    };
    let p = place.clone();
    let interrupted = blocking(move || {
        // One that is under way says "begun" as well.
        (cfg!(windows) && !is_busy(&p.root))
            .then(|| copies::interrupted(&p))
            .flatten()
    })
    .await?;
    Ok(ChangesView {
        interrupted,
        ..view
    })
}

async fn view_ready(place: &Place) -> Result<ChangesView, String> {
    let (repo, s) = match look_at(place, FOR_THE_LIST).await? {
        Ok(found) => found,
        Err(not) => {
            let state = match not {
                Found::Inside => "inside",
                _ => "untracked",
            };
            return Ok(ChangesView {
                state,
                ..Default::default()
            });
        }
    };
    let mut files = Vec::with_capacity(s.files.len());
    for f in &s.files {
        files.push(shown(place, f).await);
    }
    Ok(ChangesView {
        state: "ready",
        interrupted: None,
        branch: s.branch,
        detached: s.detached,
        head: s.head,
        blocked: s.blocked,
        identity: s.identity,
        hooks: s.hooks,
        locked: repo.locked(),
        files,
        staged: s.staged,
        committing: commit::running(&place.root),
    })
}

fn row(mark: &'static str, n: u32, line: &[u8]) -> Row {
    let text = String::from_utf8_lossy(line);
    let text = text.trim_end_matches(['\n', '\r']);
    Row {
        mark,
        n,
        text: text.chars().take(MAX_ROW_CHARS).collect(),
    }
}

/// One changed file with its lines. `None` when it no longer differs.
pub async fn file(place: &Place, path: &str) -> Result<Option<FileView>, String> {
    let Ok((repo, s)) = look_at(place, FOR_ONE_FILE).await? else {
        return Ok(None);
    };
    let Some(f) = s.files.iter().find(|f| f.path == path) else {
        return Ok(None);
    };
    let mut file = shown(place, f).await;
    let base = if f.head.0 != 0 && f.head.0 != GITLINK && f.opaque.is_none() {
        repo.blob(&f.head.1).await?
    } else {
        Vec::new()
    };
    let base = parts::lines(&base);
    let (mut left, mut hidden) = (MAX_ROWS, 0);
    let mut shown_to = 0;
    for (i, h) in f.hunks.iter().enumerate() {
        let from = h.old_start as usize - (!h.old.is_empty()) as usize;
        let to = from + h.old.len();
        let next = f.hunks.get(i + 1).map_or(base.len(), |n| {
            n.old_start as usize - (!n.old.is_empty()) as usize
        });
        let before = from.saturating_sub(CONTEXT).max(shown_to).min(from);
        let after = (to + CONTEXT).min(next).min(base.len()).max(to);
        // Line numbers of unchanged lines are the new file's.
        let shift = h.new_at() as i64 - from as i64;
        let past = shift + h.new.len() as i64 - h.old.len() as i64;
        let n = |i: usize, by: i64| (i as i64 + by + 1) as u32;
        let mut rows = Vec::new();
        for (i, l) in base.iter().enumerate().take(from).skip(before) {
            rows.push(row(" ", n(i, shift), l));
        }
        for (i, l) in h.old.iter().enumerate() {
            rows.push(row("-", (from + i + 1) as u32, l));
        }
        for (i, l) in h.new.iter().enumerate() {
            rows.push(row("+", (h.new_at() + i + 1) as u32, l));
        }
        for (i, l) in base.iter().enumerate().take(after).skip(to) {
            rows.push(row(" ", n(i, past), l));
        }
        shown_to = after;
        if rows.len() > left {
            hidden += rows.len() - left;
            rows.truncate(left);
        }
        left -= rows.len();
        file.parts[i].rows = rows;
    }
    Ok(Some(FileView {
        file,
        hidden_rows: hidden as u32,
    }))
}

/// The commits made since `since`, newest first, or `None` when it is not an
/// ancestor of where the branch is now (a switch, not new commits).
pub async fn commits_since(
    place: &Place,
    since: &str,
) -> Result<Option<Vec<CommitSummary>>, String> {
    git::read_again(|| commits_since_once(place, since)).await
}

async fn commits_since_once(
    place: &Place,
    since: &str,
) -> Result<Option<Vec<CommitSummary>>, String> {
    if !is_oid(since) {
        return Err("`since` is not a commit".into());
    }
    let Found::Repo(repo) = Repo::open(place).await? else {
        return Ok(None);
    };
    let known = repo
        .git(&["merge-base", "--is-ancestor", since, "HEAD"], None, 4096)
        .await?;
    if !known.success {
        // Exit 1 says nothing; an error says why.
        return match known.stderr.trim() {
            "" => Ok(None),
            e if git::moved_under_us(e) => Err(e.to_string()),
            _ => Ok(None),
        };
    }
    let out = repo
        .ok(
            &[
                "log",
                "-z",
                "--first-parent",
                "-m",
                "--name-only",
                "--no-renames",
                "--ignore-submodules=all",
                "--no-show-signature",
                "--format=%x01%H%x02%an%x02%at%x02%s%x02",
                &format!("--max-count={COMMITS_MAX}"),
                &format!("{since}..HEAD"),
                "--",
            ],
            None,
            LIST_CAP,
        )
        .await?;
    let text = String::from_utf8_lossy(&out);
    Ok(Some(
        text.split('\u{1}')
            .skip(1)
            .filter_map(|c| {
                let mut f = c.splitn(5, '\u{2}');
                Some(CommitSummary {
                    oid: f.next()?.into(),
                    author: f.next()?.into(),
                    at: f.next()?.parse::<i64>().ok()? * 1000,
                    subject: f.next()?.into(),
                    files: f
                        .next()?
                        .split('\0')
                        .map(|p| p.trim_start_matches('\n').to_string())
                        .filter(|p| !p.is_empty())
                        .collect(),
                })
            })
            .collect(),
    ))
}

/// One commit and what it changed.
pub async fn show(place: &Place, oid: &str) -> Result<Option<CommitView>, String> {
    git::read_again(|| show_once(place, oid)).await
}

async fn show_once(place: &Place, oid: &str) -> Result<Option<CommitView>, String> {
    if !is_oid(oid) {
        return Err("not a commit".into());
    }
    let Found::Repo(repo) = Repo::open(place).await? else {
        return Ok(None);
    };
    let format = "--format=%P%x00%an%x00%at%x00%B";
    let head = ["log", "-1", "--no-show-signature", format, oid, "--"];
    let Some(head) = repo.text(&head).await? else {
        return Ok(None);
    };
    let mut f = head.splitn(4, '\0');
    let (parents, author, at) = (f.next(), f.next(), f.next());
    let base = match parents
        .and_then(|p| p.split(' ').next())
        .filter(|p| is_oid(p))
    {
        Some(p) => p.to_string(),
        None => repo.empty_tree().await?,
    };
    let patch = repo
        .ok(
            &[
                "diff",
                "--patch-with-raw",
                "-z",
                "-U3",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--no-abbrev",
                "--ignore-submodules=none",
                &base,
                oid,
                "--",
            ],
            None,
            DIFF_CAP,
        )
        .await?;
    let mut left = MAX_ROWS;
    let mut clipped = false;
    let files = parts::parse(&patch)?
        .into_iter()
        .map(|(raw, s)| {
            let count =
                |m: u8| (!s.binary).then(|| s.rows.iter().filter(|r| r.0 == m).count() as u32);
            let (added, removed) = (count(b'+'), count(b'-'));
            clipped |= s.rows.len() > left;
            let rows: Vec<Row> = s
                .rows
                .iter()
                .take(left)
                .map(|(m, n, l)| {
                    let mark = match m {
                        b'+' => "+",
                        b'-' => "-",
                        _ => " ",
                    };
                    row(mark, *n, l)
                })
                .collect();
            left -= rows.len();
            CommitFile {
                path: String::from_utf8_lossy(&raw.path).into_owned(),
                kind: match raw.status {
                    b'A' => "new",
                    b'D' => "removed",
                    _ => "edited",
                },
                added,
                removed,
                rows,
            }
        })
        .collect();
    Ok(Some(CommitView {
        oid: oid.to_string(),
        author: author.unwrap_or_default().to_string(),
        at: at.and_then(|a| a.parse::<i64>().ok()).unwrap_or(0) * 1000,
        message: f.next().unwrap_or_default().trim_end().to_string(),
        files,
        clipped,
    }))
}
