//! Saved copies: what a revert or a replaced staged version would have lost.
//!
//! One folder per copy under `<app data>/change-copies/<project>/<id>/`,
//! outside the project and readable by its owner only: `copy.json` and the
//! files it names. A copy is complete before it appears under its name. It is
//! deleted after [`KEEP_DAYS`] ([`sweep`]), or when a person deletes it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::disk::{self, Node};
use super::*;

/// Something at a path, as it can be put back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Kept {
    Nothing,
    /// `blob`: the file in the copy's folder, where it was saved. `sha`: its
    /// contents.
    File {
        exec: bool,
        size: u64,
        sha: String,
        blob: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        own: Option<disk::Own>,
    },
    Link {
        target: Vec<u8>,
    },
}

/// An entry of the index: mode 0 is "not there".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Staged {
    pub mode: u32,
    pub oid: String,
    /// Its contents in the copy's folder, where nothing else may hold them.
    pub blob: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCopy {
    pub path: String,
    /// On disk before and after; absent when only the index changed.
    pub disk: Option<(Kept, Kept)>,
    /// In the index before and after.
    pub index: (Staged, Staged),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCopy {
    pub id: String,
    pub root: String,
    /// ms.
    pub at: i64,
    /// `revert` | `staged` | `overtaken` (written while a revert was replacing it)
    /// | `undo` (only while one is under way) | `interrupted` (what a revert that
    /// broke off had left, when it was put back)
    /// | `swapped` ([`super::page_copy`]) | `restored` ([`super::put_version`]).
    pub why: String,
    /// Whose changes they were, where known.
    pub who: Vec<Who>,
    pub files: Vec<FileCopy>,
    /// Said on disk before the first of the files is changed, and taken back when it is known
    /// what was left. Still there later: it broke off, and a file may be half written. Only on
    /// Windows, where a file is changed and not replaced.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub begun: bool,
    /// When it was put back.
    pub restored_at: Option<i64>,
}

/// How long a copy is kept. Then [`sweep`] deletes it.
pub const KEEP_DAYS: i64 = 60;
const KEEP_MS: i64 = KEEP_DAYS * 24 * 3600 * 1000;

/// Offered in Changes: put it back, or leave it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Interrupted {
    pub id: String,
    pub at: i64,
    pub files: Vec<String>,
}

/// A copy as a list shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyRow {
    pub id: String,
    pub at: i64,
    pub why: String,
    pub who: Vec<Who>,
    pub files: Vec<String>,
    /// Space it takes on disk.
    pub bytes: u64,
    pub restored_at: Option<i64>,
    /// When it is deleted, ms.
    pub until: i64,
}

fn dir(place: &Place) -> PathBuf {
    dir_of(&place.data, &place.root)
}

fn dir_of(data: &Path, root: &Path) -> PathBuf {
    let key = hex(&Sha256::digest(root.to_string_lossy().as_bytes())[..12]);
    data.join("change-copies").join(key)
}

fn private_dirs(d: &Path) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        b.mode(0o700);
    }
    b.create(d)
}

/// What to save of one file, before anything about it changes.
pub struct Before {
    pub path: String,
    /// Where it is and what is there now; `None` when the disk is not touched.
    pub disk: Option<(PathBuf, Node)>,
    pub index: (u32, String),
    /// The staged contents, when they may exist nowhere else.
    pub staged: Option<Vec<u8>>,
}

/// Save full copies of `files`. The "after" halves start equal to the
/// "before" ones; [`seal`] fills them in.
pub fn save(
    place: &Place,
    why: &str,
    who: Vec<Who>,
    files: Vec<Before>,
) -> Result<SavedCopy, String> {
    let fail = |e: std::io::Error| match disk::is_held(&e) {
        true => "it is open in another program that lets nobody else read it".to_string(),
        false => format!("the copy could not be saved: {e}"),
    };
    let id = uuid::Uuid::now_v7().simple().to_string();
    let home = dir(place);
    if home.starts_with(&place.root) {
        return Err(
            "the copy could not be saved: the app's own folder is inside this project".into(),
        );
    }
    private_dirs(&home).map_err(fail)?;
    let tmp = home.join(format!(".{id}"));
    private_dirs(&tmp).map_err(fail)?;
    let made = (|| -> Result<SavedCopy, String> {
        let mut all = Vec::with_capacity(files.len());
        for (i, f) in files.into_iter().enumerate() {
            let disk = match f.disk {
                None => None,
                Some((path, node)) => {
                    let kept = match &node {
                        Node::Missing => Kept::Nothing,
                        Node::Link(t) => Kept::Link { target: t.clone() },
                        Node::Other => return Err(format!("`{}` is not a file", f.path)),
                        Node::File { exec, size, print } => {
                            let blob = format!("{i}");
                            let sha = disk::copy_out(&path, &tmp.join(&blob)).map_err(fail)?;
                            // What was copied must be what was shown.
                            let (now, _) = disk::read(&path, 0).map_err(fail)?;
                            if now != node || (*size <= disk::HASH_MAX && sha != *print) {
                                return Err(CHANGED.into());
                            }
                            Kept::File {
                                exec: *exec,
                                size: *size,
                                sha,
                                blob: Some(blob),
                                own: disk::Own::of(&path),
                            }
                        }
                    };
                    Some((kept.clone(), kept))
                }
            };
            let blob = match f.staged {
                None => None,
                Some(bytes) => {
                    use std::io::Write as _;
                    let name = format!("{i}.staged");
                    let mut to = disk::private_file(&tmp.join(&name)).map_err(fail)?;
                    to.write_all(&bytes)
                        .and_then(|_| to.sync_all())
                        .map_err(fail)?;
                    Some(name)
                }
            };
            let was = Staged {
                mode: f.index.0,
                oid: f.index.1,
                blob,
            };
            all.push(FileCopy {
                path: f.path,
                disk,
                index: (was.clone(), was),
            });
        }
        let copy = SavedCopy {
            id: id.clone(),
            root: place.root.to_string_lossy().into_owned(),
            at: now_ms(),
            why: why.into(),
            who,
            files: all,
            begun: false,
            restored_at: None,
        };
        write_json(&tmp, &copy)?;
        disk::patient(|| std::fs::rename(&tmp, home.join(&id))).map_err(fail)?;
        #[cfg(unix)]
        std::fs::File::open(&home)
            .and_then(|d| d.sync_all())
            .map_err(fail)?;
        Ok(copy)
    })();
    if made.is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    made
}

/// What [`save`] answers when the file moved under it.
pub const CHANGED: &str = "the file changed while it was copied";

/// Record what the write left behind, which is what an undo must still find.
pub fn seal(place: &Place, copy: &SavedCopy) -> Result<(), String> {
    disk::trouble("seal").map_err(|e| format!("the copy could not be saved: {e}"))?;
    write_json(&dir(place).join(&copy.id), copy)?;
    if !copy.begun {
        ended(place, &copy.id);
    }
    Ok(())
}

fn write_json(d: &Path, copy: &SavedCopy) -> Result<(), String> {
    use std::io::Write as _;
    let fail = |e: std::io::Error| format!("the copy could not be saved: {e}");
    let bytes = serde_json::to_vec_pretty(copy).map_err(|e| e.to_string())?;
    let tmp = d.join(format!("copy.json.{}", uuid::Uuid::new_v4().simple()));
    let mut f = disk::private_file(&tmp).map_err(fail)?;
    f.write_all(&bytes)
        .and_then(|_| f.sync_all())
        .map_err(fail)?;
    disk::patient(|| std::fs::rename(&tmp, d.join("copy.json"))).map_err(fail)
}

/// Beside the copies while a revert is at its files: which one. It is looked for at each look at
/// the project, so that needn't read all of them.
const BEGUN: &str = ".begun-";

/// Say on disk that the first file is changed next.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn begin(place: &Place, copy: &mut SavedCopy) -> Result<(), String> {
    copy.begun = true;
    // Flushed by itself: without its name nobody would look at the copy.
    std::fs::File::create(dir(place).join(format!("{BEGUN}{}", copy.id)))
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("the copy could not be saved: {e}"))?;
    seal(place, copy)
}

/// It isn't under way any more, however it ended.
fn ended(place: &Place, id: &str) {
    if cfg!(windows) {
        let at = dir(place).join(format!("{BEGUN}{id}"));
        let _ = disk::patient(|| std::fs::remove_file(&at));
    }
}

/// Nothing is asked about this one any more.
pub fn settle(place: &Place, copy: &mut SavedCopy) -> Result<(), String> {
    copy.begun = false;
    seal(place, copy)
}

/// A revert that broke off in the middle of its files, and wasn't dealt with since. One that
/// hadn't changed any yet is over: at most a file wasn't read-only any more, and is again.
pub fn interrupted(place: &Place) -> Option<Interrupted> {
    let all = std::fs::read_dir(dir(place)).ok()?;
    let ids = all.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        name.strip_prefix(BEGUN).map(String::from)
    });
    // One whose copy was deleted has nothing to put back any more.
    ids.filter_map(|id| load(place, &id).map_err(|_| ended(place, &id)).ok())
        .filter(|(c, _)| c.begun && c.restored_at.is_none())
        .find_map(|(mut c, d)| {
            let as_it_was = |f: &FileCopy| {
                let was = f.disk.as_ref().map(|d| &d.0);
                let at = disk::inside(&place.root, &f.path);
                was.map_or(true, |was| at.is_ok_and(|at| write::is_as_it_was(&at, was)))
            };
            // All of them, so that each has its marks again.
            let changed = c.files.iter().filter(|f| !as_it_was(f)).count();
            if changed == 0 && settle(place, &mut c).is_ok() {
                discard(place, &c.id);
                return None;
            }
            Some((c, d))
        })
        .map(|(c, _)| Interrupted {
            id: c.id,
            at: c.at,
            files: c.files.into_iter().map(|f| f.path).collect(),
        })
}

/// Drop a copy nothing was changed for.
pub fn discard(place: &Place, id: &str) {
    let _ = std::fs::remove_dir_all(dir(place).join(id));
    ended(place, id);
}

pub fn load(place: &Place, id: &str) -> Result<(SavedCopy, PathBuf), Fail> {
    let gone = || refuse("gone", "That saved copy isn’t there any more.");
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(gone());
    }
    let d = dir(place).join(id);
    let bytes = std::fs::read(d.join("copy.json")).map_err(|_| gone())?;
    let copy: SavedCopy =
        serde_json::from_slice(&bytes).map_err(|e| format!("the saved copy is damaged: {e}"))?;
    if Path::new(&copy.root) != place.root {
        return Err(gone());
    }
    Ok((copy, d))
}

/// This project's saved copies, newest first.
pub async fn list(place: &Place) -> Result<Vec<CopyRow>, String> {
    let home = dir(place);
    blocking(move || {
        let Ok(rd) = std::fs::read_dir(&home) else {
            return Vec::new();
        };
        let mut rows: Vec<CopyRow> = rd
            .flatten()
            .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
            .filter_map(|e| {
                let b = std::fs::read(e.path().join("copy.json")).ok()?;
                let bytes = size_of(&e.path());
                let copy = serde_json::from_slice::<SavedCopy>(&b).ok()?;
                let until = until(&copy, &e.path());
                Some((copy, bytes, until))
            })
            .map(|(c, bytes, until)| CopyRow {
                bytes,
                id: c.id,
                at: c.at,
                why: c.why,
                who: c.who,
                files: c.files.into_iter().map(|f| f.path).collect(),
                restored_at: c.restored_at,
                until,
            })
            .collect();
        rows.sort_by(|a, b| b.id.cmp(&a.id));
        rows
    })
    .await
}

/// This project's copies that hold `path` as it was on disk, or as it was staged
/// where only that changed.
pub(super) async fn holding(
    place: &Place,
    path: &str,
) -> Result<Vec<super::history::CopyVersion>, String> {
    let (home, path) = (dir(place), path.to_string());
    blocking(move || {
        let mut all: Vec<_> = std::fs::read_dir(home)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
            .filter_map(|e| std::fs::read(e.path().join("copy.json")).ok())
            .filter_map(|b| serde_json::from_slice::<SavedCopy>(&b).ok())
            .filter(|c| {
                c.files
                    .iter()
                    .any(|f| f.path == path && blob_of(f).is_some())
            })
            .map(|c| super::history::CopyVersion {
                id: c.id,
                at: c.at,
                why: c.why,
                who: c.who,
            })
            .collect();
        all.sort_by(|a, b| b.id.cmp(&a.id));
        all
    })
    .await
}

fn blob_of(f: &FileCopy) -> Option<&str> {
    match &f.disk {
        Some((Kept::File { blob, .. }, _)) => blob.as_deref(),
        Some(_) => None,
        None => f.index.0.blob.as_deref(),
    }
}

/// What a copy holds of `path`.
pub(super) async fn contents_of(place: &Place, id: &str, path: &str) -> Result<Vec<u8>, String> {
    let (copy, d) = load(place, id).map_err(|f| match f {
        Fail::Refused(r) => r.message,
        Fail::Error(e) => e,
    })?;
    let held = copy.files.iter().find(|f| f.path == path);
    let sha = held.and_then(|f| match &f.disk {
        Some((Kept::File { sha, .. }, _)) => Some(sha.clone()),
        _ => None,
    });
    let blob = held
        .and_then(blob_of)
        // A plain name, whatever the file says.
        .filter(|b| !b.contains(['/', '\\']) && *b != "..")
        .ok_or("That copy doesn’t hold this file.")?;
    let file = d.join(blob);
    let bytes = blocking(move || std::fs::read(file))
        .await?
        .map_err(|e| format!("the saved copy could not be read: {e}"))?;
    match sha {
        Some(s) if s != hex(&Sha256::digest(&bytes)) => Err("the saved copy is damaged".into()),
        _ => Ok(bytes),
    }
}

/// The saved copies of one project folder, as Settings counts them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopiesOf {
    pub root: String,
    /// The folder isn't there: deleted, moved, or on a disk that isn't
    /// connected. Its Changes tab can't be opened to manage them.
    pub gone: bool,
    /// How long each is kept.
    pub keep_days: i64,
    pub copies: u32,
    pub bytes: u64,
}

fn size_of(d: &Path) -> u64 {
    std::fs::read_dir(d)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| f.metadata().ok())
        .map(|m| m.len())
        .sum()
}

/// Every folder that has saved copies, the ones that are gone included.
pub async fn everywhere(data: &Path) -> Result<Vec<CopiesOf>, String> {
    let home = data.join("change-copies");
    blocking(move || {
        let mut all: Vec<CopiesOf> = Vec::new();
        for project in std::fs::read_dir(&home).into_iter().flatten().flatten() {
            let mut of: Option<CopiesOf> = None;
            let saved = std::fs::read_dir(project.path())
                .into_iter()
                .flatten()
                .flatten();
            for e in saved.filter(|e| !e.file_name().to_string_lossy().starts_with('.')) {
                let Some(copy) = std::fs::read(e.path().join("copy.json"))
                    .ok()
                    .and_then(|b| serde_json::from_slice::<SavedCopy>(&b).ok())
                else {
                    continue;
                };
                let of = of.get_or_insert_with(|| CopiesOf {
                    gone: !Path::new(&copy.root).is_dir(),
                    root: copy.root,
                    keep_days: KEEP_DAYS,
                    copies: 0,
                    bytes: 0,
                });
                of.copies += 1;
                of.bytes += size_of(&e.path());
            }
            all.extend(of);
        }
        all.sort_by(|a, b| a.root.cmp(&b.root));
        all
    })
    .await
}

/// Delete the copies of a folder that is gone. Refused while it is there: its
/// own Changes tab shows what would be lost.
pub async fn delete_left(data: &Path, root: &str) -> Result<Vec<CopiesOf>, String> {
    let at = PathBuf::from(root);
    let _one = hold(&at).await;
    if everywhere(data)
        .await?
        .iter()
        .any(|c| c.root == root && c.gone)
    {
        let d = dir_of(data, &at);
        blocking(move || std::fs::remove_dir_all(d))
            .await?
            .map_err(|e| format!("the saved copies could not be deleted: {e}"))?;
    } else {
        return Err("that folder is there again; delete its copies in its Changes tab".into());
    }
    everywhere(data).await
}

/// Delete saved copies for good, and list what is left. Only ever for a
/// person's press on Delete; an id that isn't there any more is skipped.
pub async fn delete(place: &Place, ids: &[String]) -> Result<Vec<CopyRow>, String> {
    // Not while one of them is being put back.
    let _one = hold(&place.root).await;
    for id in ids {
        let d = match load(place, id) {
            Ok((_, d)) => d,
            Err(Fail::Refused(_)) => continue,
            Err(Fail::Error(e)) => return Err(e),
        };
        blocking(move || std::fs::remove_dir_all(d))
            .await?
            .map_err(|e| format!("a saved copy could not be deleted: {e}"))?;
    }
    list(place).await
}

/// When the copy in `dir` may go: [`KEEP_DAYS`] after the time it says it was
/// made and after its folder was last written to, so that one wrong time isn't
/// enough to lose it.
fn until(copy: &SavedCopy, dir: &Path) -> i64 {
    let written = std::fs::metadata(dir)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(i64::MAX, |d| d.as_millis() as i64);
    copy.at.max(written).saturating_add(KEEP_MS)
}

/// The last time [`sweep`] ran, in ms.
const SWEPT: &str = ".swept";
/// A longer pause than this, and the copies get another day: the clock may have
/// jumped, or the person was away and hasn't seen what is about to go.
const PAUSE_MS: i64 = 7 * 24 * 3600 * 1000;

/// Delete the copies of every project whose time is over at `now` (ms), and say
/// how many. What can't be read as a copy is left: nothing says how old it is.
pub async fn sweep(data: &Path, now: i64) -> usize {
    let home = data.join("change-copies");
    let old = blocking(move || {
        let mark = home.join(SWEPT);
        let last = std::fs::read_to_string(&mark)
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok());
        if !home.is_dir() || std::fs::write(&mark, now.to_string()).is_err() {
            return Vec::new();
        }
        if !last.is_some_and(|l| (0..=PAUSE_MS).contains(&(now - l))) {
            return Vec::new();
        }
        let dirs = |d: &Path| {
            let all = std::fs::read_dir(d).into_iter().flatten().flatten();
            all.filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.path())
                .collect::<Vec<_>>()
        };
        let all = dirs(&home);
        all.iter()
            .flat_map(|p| dirs(p))
            .filter_map(|d| Some((over(&d, now)?, d)))
            .collect()
    })
    .await
    .unwrap_or_default();
    let mut gone = 0;
    for (root, d) in old {
        // One that is being put back is waited for, and looked at again.
        let _one = hold(&root).await;
        let done = blocking(move || match over(&d, now) {
            Some(_) => std::fs::remove_dir_all(d).map(|()| true),
            None => Ok(false),
        })
        .await;
        match done.and_then(|r| r.map_err(|e| e.to_string())) {
            Ok(true) => gone += 1,
            Ok(false) => {}
            Err(e) => log::warn!("changes: an old copy could not be deleted: {e}"),
        }
    }
    gone
}

/// The project of the copy in `dir`, if its time is over.
fn over(dir: &Path, now: i64) -> Option<PathBuf> {
    let copy = std::fs::read(dir.join("copy.json")).ok()?;
    let copy: SavedCopy = serde_json::from_slice(&copy).ok()?;
    (dir.file_name()? == copy.id.as_str() && until(&copy, dir) <= now)
        .then(|| PathBuf::from(copy.root))
}

/// [`sweep`] now and once a day, for as long as the app runs.
pub async fn sweep_daily(data: PathBuf) {
    let mut day = tokio::time::interval(std::time::Duration::from_secs(24 * 3600));
    loop {
        day.tick().await;
        let n = sweep(&data, now_ms()).await;
        if n > 0 {
            log::info!("changes: deleted {n} saved copies older than {KEEP_DAYS} days");
        }
    }
}

/// Put a copy of one file back as the new file `name`, beside where that file
/// was, and return its path in the project. Never over anything: it fails with
/// "already exists" when that name is taken. Needs no git, and the copy stays.
pub async fn put_back_as_new(place: &Place, id: &str, name: &str) -> Result<String, String> {
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(|c: char| matches!(c, '/' | '\\' | ':') || c.is_control())
    {
        return Err("that can't be a file name".into());
    }
    let _one = hold(&place.root).await;
    let (copy, dir) = load(place, id).map_err(|e| match e {
        Fail::Refused(r) => r.message,
        Fail::Error(e) => e,
    })?;
    let [FileCopy {
        path,
        disk:
            Some((
                Kept::File {
                    sha,
                    exec,
                    blob: Some(blob),
                    ..
                },
                _,
            )),
        ..
    }] = copy.files.as_slice()
    else {
        return Err("that copy is not of one file".into());
    };
    let rel = match path.rsplit_once('/') {
        Some((folder, _)) => format!("{folder}/{name}"),
        None => name.to_string(),
    };
    let to = disk::inside(&place.root, &rel)?;
    (place.check)(&to)?;
    let (from, sha, exec) = (dir.join(blob), sha.clone(), *exec);
    blocking(move || {
        let fail = |e: std::io::Error| format!("it could not be put back: {e}");
        // Whole before it has its name.
        let ready = to.with_file_name(format!(".{}.back", uuid::Uuid::new_v4().simple()));
        let done = (|| {
            if disk::copy_out(&from, &ready).map_err(fail)? != sha {
                return Err("the saved copy is damaged".to_string());
            }
            #[cfg(unix)]
            {
                // The copy was private; this is an ordinary file.
                use std::os::unix::fs::PermissionsExt as _;
                let mode = if exec { 0o755 } else { 0o644 };
                std::fs::set_permissions(&ready, std::fs::Permissions::from_mode(mode))
                    .map_err(fail)?;
            }
            crate::server::shared::rename_new::rename_new(&ready, &to).map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => format!("already exists: {rel}"),
                _ => fail(e),
            })
        })();
        if done.is_err() {
            let _ = std::fs::remove_file(&ready);
        }
        done.map(|()| rel)
    })
    .await?
}
