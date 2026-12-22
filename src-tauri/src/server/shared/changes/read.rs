//! The present state of a project's work tree, read in the sandbox of
//! [`super::super::git`]: nothing the repository configures is run.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::super::git::{self, GitOut, GitPaths, GitSandbox, SandboxExtras};
use super::disk::{self, Node};
use super::parts::{self, Hunk, Raw, Section, MODE};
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
    pub branch: Option<String>,
    pub detached: bool,
    pub head: Option<String>,
    pub blocked: Option<&'static str>,
    pub identity: bool,
    pub files: Vec<State>,
    pub staged: String,
}

/// The person's own settings that change what git reports.
struct Prefs {
    extras: SandboxExtras,
    attributes: Option<PathBuf>,
}

fn plain_git(cwd: &Path) -> crate::executor::SpawnSpec {
    let mut spec = crate::executor::SpawnSpec::new("git");
    super::super::chi_exec::inherit_scrubbed_env(&mut spec);
    spec.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    spec
}

async fn prefs(paths: &GitPaths) -> Result<Prefs, String> {
    // Outside any repository, so only the system's and the person's own config
    // is read. `git config` runs no program.
    let ask = |args: &'static [&'static str]| async move {
        let mut spec = plain_git(&std::env::temp_dir());
        spec.env("GIT_CEILING_DIRECTORIES", std::env::temp_dir());
        spec.env("GIT_DIR", "/dev/null");
        spec.args(args);
        let out = git::run_fed(spec, None, 1024 * 1024, 5).await?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        Ok::<_, String>(if out.success { text } else { String::new() })
    };
    let (list, excludes, attributes) = tokio::join!(
        ask(&[
            "config",
            "-z",
            "--get-regexp",
            r"^core\.(autocrlf|eol|precomposeunicode)$"
        ]),
        ask(&["config", "-z", "--type=path", "--get", "core.excludesfile"]),
        ask(&[
            "config",
            "-z",
            "--type=path",
            "--get",
            "core.attributesfile"
        ]),
    );
    let core = list?
        .split('\0')
        .filter_map(|e| e.split_once('\n'))
        .filter_map(|(k, v)| Some((k.strip_prefix("core.")?.to_string(), v.to_string())))
        .collect();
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
    let (excludes, attributes) = (own(excludes?, "ignore"), own(attributes?, "attributes"));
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
        let check = place.check.clone();
        let may = move |p: &Path| check(p).is_ok();
        let (r, m) = (root.clone(), may.clone());
        let git_dir = blocking(move || git::resolve_git_dir(&r, &m)).await??;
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
            root,
            git_dir,
            objects,
        }))
    }

    /// Open it for a write: anything but a repository is a refusal.
    pub async fn need(place: &Place) -> Result<Repo, Fail> {
        match Repo::open(place).await? {
            Found::Repo(r) => Ok(r),
            _ => Err(refuse("gone", "This folder isn’t tracked by git.")),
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
        git::run_fed(self.spec(args), stdin, cap, TIMEOUT_SECS).await
    }

    async fn ok(&self, args: &[&str], stdin: Option<Vec<u8>>, cap: u64) -> Result<Vec<u8>, String> {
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
        spec.env("GIT_OBJECT_DIRECTORY", &self.objects);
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
        spec.env("GIT_OBJECT_DIRECTORY", &self.objects);
        let out = git::run_fed(spec, None, 4096, TIMEOUT_SECS).await?;
        if !out.success {
            return Err(format!("git write-tree failed: {}", out.stderr.trim()));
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

    /// Whether git knows who commits. It would make a name up otherwise.
    async fn identity(&self) -> bool {
        if std::env::var_os("GIT_AUTHOR_EMAIL").is_some() {
            return true;
        }
        let mut spec = plain_git(&self.root);
        spec.env("GIT_DIR", &self.git_dir).args([
            "config",
            "--name-only",
            "--get-regexp",
            r"^(user|author|committer)\.(name|email)$",
        ]);
        let Ok(out) = git::run_fed(spec, None, 64 * 1024, 5).await else {
            return false;
        };
        knows_who(&String::from_utf8_lossy(&out.stdout))
    }

    pub async fn snapshot(&self) -> Result<Snapshot, String> {
        let status = self
            .ok(
                &[
                    "status",
                    "--porcelain=v2",
                    "-z",
                    "--branch",
                    "--no-renames",
                    "--untracked-files=all",
                    // `none` would run git inside each submodule, under its config.
                    "--ignore-submodules=all",
                ],
                None,
                LIST_CAP,
            )
            .await
            .map_err(too_many)?;
        let mut st = parse_status(&status)?;
        let base = match &st.head {
            Some(h) => h.clone(),
            None => self.empty_tree().await?,
        };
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
        let (cached, disk) = tokio::join!(
            self.ok(&cached, None, DIFF_CAP),
            self.ok(&disk, None, DIFF_CAP)
        );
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
        if st.entries.len() > MAX_FILES {
            return Err(format!(
                "{} files changed, more than can be shown here (the limit is {MAX_FILES}). A folder may be missing from .gitignore.",
                st.entries.len()
            ));
        }
        let filtered = self.filtered(st.entries.keys()).await?;
        let root = self.root.clone();
        let entries = std::mem::take(&mut st.entries);
        let files = blocking(move || {
            entries
                .into_iter()
                .map(|(p, e)| {
                    let f = filtered.contains(&p);
                    state_of(
                        &root,
                        p.clone(),
                        e,
                        staged.remove(&p),
                        on_disk.remove(&p),
                        f,
                    )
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
        Ok(Snapshot {
            blocked: self.under_way().or(conflict.then_some("conflict")),
            identity: self.identity().await,
            branch: st.branch,
            detached: st.detached,
            head: st.head,
            files,
            staged: hex(token.finalize()),
        })
    }

    /// Paths some attribute sends through a filter (LFS, encryption, ...).
    async fn filtered(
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

/// `names`: the identity settings that are set, one a line.
pub fn knows_who(names: &str) -> bool {
    let has = |what: &str| {
        let one = |who: &str| names.lines().any(|l| l == format!("{who}.{what}"));
        one("user") || (one("author") && one("committer"))
    };
    has("name") && has("email")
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
    let (node, bytes) = if odd_name || nested {
        (Node::Other, None)
    } else {
        match disk::inside(root, &path) {
            Ok(p) => disk::read(&p, LINES_MAX).map_err(|e| format!("read {path}: {e}"))?,
            // Under a link or a file: git sees nothing there either.
            Err(_) => (Node::Missing, None),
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

/// The sandbox links the object folders that exist when it is made, and a
/// commit made a moment later can put its objects in a new one. That is a
/// reason to look again, not to report a broken repository.
fn moved_under_us(e: &str) -> bool {
    [
        "bad object",
        "unable to read",
        "bad revision",
        "Not a valid object",
        "missing object",
    ]
    .iter()
    .any(|w| e.contains(w))
}

macro_rules! steady {
    ($read:expr) => {{
        let mut left = 4;
        loop {
            match $read {
                Err(e) if left > 0 && moved_under_us(&e) => left -= 1,
                r => break r,
            }
        }
    }};
}

impl Repo {
    /// Open the repository and read its state, for a write.
    pub async fn look(place: &Place) -> Result<(Repo, Snapshot), Fail> {
        let mut left = 4;
        loop {
            let repo = Repo::need(place).await?;
            match repo.snapshot().await {
                Ok(s) => return Ok((repo, s)),
                Err(e) if left > 0 && moved_under_us(&e) => left -= 1,
                Err(e) => return Err(e.into()),
            }
        }
    }
}

/// Everything that changed since the last commit.
pub async fn view(place: &Place) -> Result<ChangesView, String> {
    steady!(view_once(place).await)
}

async fn view_once(place: &Place) -> Result<ChangesView, String> {
    if cfg!(not(unix)) {
        return Ok(ChangesView {
            state: "unsupported",
            ..Default::default()
        });
    }
    let repo = match Repo::open(place).await? {
        Found::Repo(r) => r,
        Found::None => {
            return Ok(ChangesView {
                state: "untracked",
                ..Default::default()
            })
        }
        Found::Inside => {
            return Ok(ChangesView {
                state: "inside",
                ..Default::default()
            })
        }
    };
    let s = repo.snapshot().await?;
    let mut files = Vec::with_capacity(s.files.len());
    for f in &s.files {
        files.push(shown(place, f).await);
    }
    Ok(ChangesView {
        state: "ready",
        branch: s.branch,
        detached: s.detached,
        head: s.head,
        blocked: s.blocked,
        identity: s.identity,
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
    steady!(file_once(place, path).await)
}

async fn file_once(place: &Place, path: &str) -> Result<Option<FileView>, String> {
    let Found::Repo(repo) = Repo::open(place).await? else {
        return Ok(None);
    };
    let s = repo.snapshot().await?;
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
    steady!(commits_since_once(place, since).await)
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
            e if moved_under_us(e) => Err(e.to_string()),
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
    steady!(show_once(place, oid).await)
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
