//! Saved copies: what a revert or a replaced staged version would have lost.
//!
//! One folder per copy under `<app data>/change-copies/<project>/<id>/`,
//! outside the project and readable by its owner only: `copy.json` and the
//! files it names. A copy is complete before it appears under its name, and is
//! never cleaned up on its own.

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
    /// `revert` | `staged`.
    pub why: String,
    /// Whose changes they were, where known.
    pub who: Vec<Who>,
    pub files: Vec<FileCopy>,
    /// When it was put back.
    pub restored_at: Option<i64>,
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
}

fn dir(place: &Place) -> PathBuf {
    let key = hex(&Sha256::digest(place.root.to_string_lossy().as_bytes())[..12]);
    place.data.join("change-copies").join(key)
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
    let fail = |e: std::io::Error| format!("the copy could not be saved: {e}");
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
            restored_at: None,
        };
        write_json(&tmp, &copy)?;
        std::fs::rename(&tmp, home.join(&id)).map_err(fail)?;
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
    write_json(&dir(place).join(&copy.id), copy)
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
    std::fs::rename(&tmp, d.join("copy.json")).map_err(fail)
}

/// Drop a copy nothing was changed for.
pub fn discard(place: &Place, id: &str) {
    let _ = std::fs::remove_dir_all(dir(place).join(id));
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
                let bytes = std::fs::read_dir(e.path())
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|f| f.metadata().ok())
                    .map(|m| m.len())
                    .sum();
                Some((serde_json::from_slice::<SavedCopy>(&b).ok()?, bytes))
            })
            .map(|(c, bytes)| CopyRow {
                bytes,
                id: c.id,
                at: c.at,
                why: c.why,
                who: c.who,
                files: c.files.into_iter().map(|f| f.path).collect(),
                restored_at: c.restored_at,
            })
            .collect();
        rows.sort_by(|a, b| b.id.cmp(&a.id));
        rows
    })
    .await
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
