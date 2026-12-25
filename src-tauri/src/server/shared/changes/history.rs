//! One file's earlier versions: its commits, across renames, and the saved
//! copies that hold it. Reading only; nothing here changes a file, the index or
//! the repository.

use super::read::{is_oid, Found, Repo};
use super::*;
use crate::server::shared::git;

/// Commits in one answer. More are asked for by how many are known already.
pub const PAGE: usize = 100;
/// The largest version whose text is given.
pub const SHOW_MAX: u64 = 2 * 1024 * 1024;
const LIST_CAP: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    pub oid: String,
    /// What the file was called then.
    pub path: String,
    /// What it was called before that commit, when the commit renamed it.
    pub was: Option<String>,
    /// As the commit names them.
    pub author: String,
    /// ms.
    pub at: i64,
    pub subject: String,
    /// `new` | `edited` | `removed` | `renamed`.
    pub kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistory {
    /// `yes`, `none`, or `inside`: a folder of a larger repository.
    pub repo: &'static str,
    /// Why no version can be put back ([`LOOK_ONLY`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub look_only: Option<&'static str>,
    /// Newest first.
    pub versions: Vec<FileVersion>,
    pub more: bool,
    /// What is on disk isn't in a commit, or not as it is.
    pub uncommitted: bool,
    /// Those that hold this file, newest first. With the first page only.
    pub copies: Vec<CopyVersion>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyVersion {
    pub id: String,
    /// ms.
    pub at: i64,
    pub why: String,
    pub who: Vec<Who>,
}

/// Which version: a commit's, or a saved copy's.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum Which {
    Commit { oid: String, was: Option<String> },
    Copy { id: String },
    /// Sent along: what an edit began with. Only to be put somewhere
    /// ([`super::put_version`]).
    Text { text: String },
}

/// What a version says, or why that can't be shown.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Contents {
    Text {
        text: String,
    },
    /// There was no file.
    Nothing,
    Binary {
        size: u64,
    },
    Large {
        size: u64,
    },
    /// A link, or a repository of its own.
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionView {
    pub after: Contents,
    /// Before that commit. `None` for a saved copy: nothing is known of it.
    pub before: Option<Contents>,
}

fn contents(bytes: Vec<u8>) -> Contents {
    let size = bytes.len() as u64;
    if size > SHOW_MAX {
        return Contents::Large { size };
    }
    // As git tells it: a NUL near the start.
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return Contents::Binary { size };
    }
    match String::from_utf8(bytes) {
        Ok(text) => Contents::Text { text },
        Err(_) => Contents::Binary { size },
    }
}

/// `path` as a place in the project the caller may read.
fn allowed(place: &Place, path: &str) -> Result<PathBuf, String> {
    let at = disk::inside(&place.root, path)?;
    (place.check)(&at)?;
    Ok(at)
}

pub async fn of(place: &Place, path: &str, skip: usize) -> Result<FileHistory, String> {
    allowed(place, path)?;
    let mut h = git::read_again(|| commits(place, path, skip)).await?;
    if skip == 0 {
        h.copies = copies::holding(place, path).await?;
    }
    Ok(h)
}

async fn commits(place: &Place, path: &str, skip: usize) -> Result<FileHistory, String> {
    let mut h = FileHistory {
        repo: "yes",
        look_only: LOOK_ONLY,
        versions: Vec::new(),
        more: false,
        uncommitted: false,
        copies: Vec::new(),
    };
    let repo = match Repo::open(place).await? {
        Found::Repo(r) => r,
        Found::Inside => {
            return Ok(FileHistory {
                repo: "inside",
                ..h
            })
        }
        Found::None => return Ok(FileHistory { repo: "none", ..h }),
    };
    let status = [
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=all",
        "--",
        path,
    ];
    h.uncommitted = if cfg!(windows) {
        repo.is_changed(path).await?
    } else {
        !repo.ok(&status, None, LIST_CAP).await?.is_empty()
    };
    // Nothing committed yet: `git log` calls that an error.
    if repo
        .text(&["rev-parse", "--verify", "-q", "HEAD"])
        .await?
        .is_none()
    {
        return Ok(h);
    }
    let out = repo
        .ok(
            &[
                "log",
                "-z",
                "--follow",
                "--name-status",
                "--ignore-submodules=all",
                "--no-show-signature",
                "--no-ext-diff",
                "--no-textconv",
                "--format=%x01%H%x02%an%x02%at%x02%s%x02",
                &format!("--max-count={}", PAGE + 1),
                &format!("--skip={skip}"),
                "--",
                path,
            ],
            None,
            LIST_CAP,
        )
        .await?;
    h.versions = parse(&String::from_utf8_lossy(&out));
    h.more = h.versions.len() > PAGE;
    h.versions.truncate(PAGE);
    // A name it had once may be one the caller may not read.
    h.versions.retain(|v| allowed(place, &v.path).is_ok());
    Ok(h)
}

fn parse(log: &str) -> Vec<FileVersion> {
    log.split('\u{1}')
        .skip(1)
        .filter_map(|c| {
            let mut f = c.splitn(5, '\u{2}');
            let (oid, author, at, subject) = (f.next()?, f.next()?, f.next()?, f.next()?);
            let mut names = f
                .next()?
                .split('\0')
                .map(|n| n.trim_start_matches('\n'))
                .filter(|n| !n.is_empty());
            let status = names.next()?;
            let first = names.next()?.to_string();
            let (kind, path, was) = match status.as_bytes()[0] {
                b'R' => ("renamed", names.next()?.to_string(), Some(first)),
                // Copied from another file, which has a history of its own.
                b'C' => ("new", names.next()?.to_string(), None),
                b'A' => ("new", first, None),
                b'D' => ("removed", first, None),
                _ => ("edited", first, None),
            };
            Some(FileVersion {
                oid: oid.into(),
                path,
                was,
                author: author.into(),
                at: at.parse::<i64>().ok()? * 1000,
                subject: subject.into(),
                kind,
            })
        })
        .collect()
}

/// One version of `path`, which is what it was called then.
pub async fn version(place: &Place, path: &str, which: &Which) -> Result<VersionView, String> {
    allowed(place, path)?;
    match which {
        Which::Copy { id } => Ok(VersionView {
            after: contents(copies::contents_of(place, id, path).await?),
            before: None,
        }),
        Which::Text { .. } => Err("that version is not kept here".into()),
        Which::Commit { oid, was } => {
            if !is_oid(oid) {
                return Err("not a commit".into());
            }
            let before = was.as_deref().unwrap_or(path);
            allowed(place, before)?;
            git::read_again(|| committed(place, oid, path, before)).await
        }
    }
}

async fn committed(
    place: &Place,
    oid: &str,
    path: &str,
    before: &str,
) -> Result<VersionView, String> {
    let Found::Repo(repo) = Repo::open(place).await? else {
        return Err("There is no repository here any more.".into());
    };
    let parent = repo
        .text(&["rev-parse", "--verify", "-q", &format!("{oid}^")])
        .await?;
    Ok(VersionView {
        after: at(&repo, oid, path).await?,
        before: Some(match parent {
            Some(p) => at(&repo, &p, before).await?,
            None => Contents::Nothing,
        }),
    })
}

pub(super) struct Blob {
    pub oid: String,
    /// Not a link, nor a repository of its own.
    pub is_file: bool,
    pub size: u64,
}

pub(super) async fn blob_at(repo: &Repo, oid: &str, path: &str) -> Result<Option<Blob>, String> {
    let out = repo
        .ok(&["ls-tree", "-z", "-l", oid, "--", path], None, LIST_CAP)
        .await?;
    let line = String::from_utf8_lossy(&out);
    // `mode type oid size\tpath`
    let mut f = line.split('\t').next().unwrap_or("").split_whitespace();
    let (Some(mode), Some(kind), Some(blob)) = (f.next(), f.next(), f.next()) else {
        return Ok(None);
    };
    Ok(Some(Blob {
        oid: blob.into(),
        is_file: kind == "blob" && mode != "120000",
        size: f.next().and_then(|s| s.parse().ok()).unwrap_or(0),
    }))
}

/// `path` in a commit, with the line endings it would have on disk.
async fn at(repo: &Repo, oid: &str, path: &str) -> Result<Contents, String> {
    Ok(match blob_at(repo, oid, path).await? {
        None => Contents::Nothing,
        Some(b) if !b.is_file => Contents::Other,
        Some(b) if b.size > SHOW_MAX => Contents::Large { size: b.size },
        Some(b) => contents(repo.checked_out(&b.oid, path).await?),
    })
}
