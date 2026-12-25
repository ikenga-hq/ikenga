//! Stage, revert, put back, start tracking. See the rules in [`super`].

use std::io::Write as _;
use std::path::{Path, PathBuf};

use super::copies::{Before, FileCopy, Kept, SavedCopy, Staged};
use super::disk::{self, New, Node, SwapErr};
use super::parts::{self, Hunk, MODE};
use super::read::{Repo, Snapshot, State};
use super::super::win_path;
use super::*;

/// Whole files up to here can be staged.
const STAGE_MAX: u64 = 512 * 1024 * 1024;

/// `index.lock`, taken the way git takes it: created only if it isn't there,
/// filled, then renamed over the index. Dropped without a commit, only our own
/// is removed.
pub struct IndexLock {
    lock: PathBuf,
    index: PathBuf,
    file: Option<std::fs::File>,
}

/// A lock of git's as the person finds it: from the project where it is in there.
pub(super) fn lock_name(git_dir: &Path, lock: &Path) -> String {
    match lock.strip_prefix(git_dir) {
        Ok(rest) if git_dir.file_name().is_some_and(|n| n == ".git") => {
            format!(".git/{}", rest.to_string_lossy().replace('\\', "/"))
        }
        _ => win_path::for_git(lock).to_string_lossy().into_owned(),
    }
}

/// A git that was ended hard leaves its lock. Whether that is so only the person can tell, so
/// it is never deleted here.
pub(super) fn in_use_by_git(git_dir: &Path, lock: &Path) -> String {
    let age = std::fs::symlink_metadata(lock)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.elapsed().ok());
    if age.is_some_and(|a| a > std::time::Duration::from_secs(60)) {
        return format!(
            "Another git command is using this project, or one was cut short. If no other git is running, delete the file {}, then try again.",
            lock_name(git_dir, lock)
        );
    }
    "Another git command is using this project. Try again when it’s done.".into()
}

impl IndexLock {
    pub fn take(git_dir: &Path) -> Result<IndexLock, Fail> {
        let index = git_dir.join("index");
        if std::fs::symlink_metadata(&index).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(Fail::Error("the repository's index is a link".into()));
        }
        let lock = git_dir.join("index.lock");
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock)
        {
            Ok(f) => Ok(IndexLock {
                lock,
                index,
                file: Some(f),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(refuse("locked", in_use_by_git(git_dir, &lock)))
            }
            Err(e) => Err(Fail::Error(format!("lock the index: {e}"))),
        }
    }

    /// Make `new` the index.
    pub fn commit(mut self, new: &Path) -> Result<(), String> {
        let fail = |e: std::io::Error| format!("write the index: {e}");
        let bytes = std::fs::read(new).map_err(fail)?;
        let mut f = self.file.take().ok_or("the index lock was already used")?;
        f.write_all(&bytes).map_err(fail)?;
        if let Ok(m) = std::fs::metadata(&self.index) {
            f.set_permissions(m.permissions()).map_err(fail)?;
        }
        f.sync_all().map_err(fail)?;
        drop(f);
        disk::trouble("index").map_err(fail)?;
        disk::patient(|| std::fs::rename(&self.lock, &self.index)).map_err(fail)?;
        self.lock = PathBuf::new();
        Ok(())
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        if !self.lock.as_os_str().is_empty() {
            let _ = disk::patient(|| std::fs::remove_file(&self.lock));
        }
    }
}

fn index_line(mode: u32, oid: &str, path: &str) -> Vec<u8> {
    // Mode 0 removes; git wants an id of the right length all the same.
    format!("{mode:o} {oid} 0\t{path}\0").into_bytes()
}

/// Lines that make each path what it should be, removals first: a file can
/// only take the place of a folder once the folder's entries are gone.
fn index_lines(to: &[(String, (u32, String))], width: usize) -> Vec<u8> {
    let zero = "0".repeat(width);
    let mut out = Vec::new();
    for (p, _) in to.iter().filter(|(_, (m, _))| *m == 0) {
        out.extend(index_line(0, &zero, p));
    }
    for (p, (mode, oid)) in to.iter().filter(|(_, (m, _))| *m != 0) {
        out.extend(index_line(*mode, oid, p));
    }
    out
}

fn oid_width(s: &Snapshot) -> usize {
    let of = |o: &String| (o.len() == 64).then_some(64);
    s.head
        .as_ref()
        .and_then(of)
        .or_else(|| s.files.iter().find_map(|f| of(&f.index.1)))
        .unwrap_or(40)
}

pub fn blocked_words(why: &str) -> String {
    match why {
        "conflict" => "Some files have conflicts. Resolve them in a terminal first.".into(),
        w => format!("A {w} is under way. Finish or stop it in a terminal first."),
    }
}

fn changed(path: &str) -> Fail {
    refuse_path(
        "changed",
        path,
        format!("{path} changed since you looked. Nothing was done."),
    )
}

/// The state behind each item, exactly as the person saw it.
fn pick<'a>(
    snap: &'a Snapshot,
    items: &[Item],
) -> Result<Vec<(&'a State, Option<Vec<bool>>, bool)>, Fail> {
    if let Some(b) = snap.blocked {
        return Err(refuse("blocked", blocked_words(b)));
    }
    if items.is_empty() {
        return Err(refuse("nothing", "Nothing was chosen."));
    }
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let f = snap
            .files
            .iter()
            .find(|f| f.path == it.path && f.seen == it.seen)
            .ok_or_else(|| changed(&it.path))?;
        if out
            .iter()
            .any(|(g, _, _): &(&State, _, _)| g.path == f.path)
        {
            return Err(Fail::Error(format!("`{}` is named twice", f.path)));
        }
        let Some(ids) = &it.parts else {
            out.push((f, None, false));
            continue;
        };
        if !f.by_part() {
            return Err(refuse_path(
                "whole",
                &f.path,
                format!("{} can only be handled as a whole file.", f.path),
            ));
        }
        let chosen: Vec<bool> = f.hunks.iter().map(|h| ids.contains(&h.id())).collect();
        let mode = f.mode.is_some() && ids.iter().any(|i| i == MODE);
        let found = chosen.iter().filter(|c| **c).count() + mode as usize;
        if found != ids.len() || ids.is_empty() {
            return Err(changed(&f.path));
        }
        // Every part is the whole file.
        if chosen.iter().all(|c| *c) && (mode || f.mode.is_none()) {
            out.push((f, None, false));
        } else {
            out.push((f, Some(chosen), mode));
        }
    }
    Ok(out)
}

fn open_elsewhere(path: &str) -> String {
    format!("{path} is open in another program. Close it there, then try again.")
}

fn locked_out(f: &State) -> Option<Fail> {
    let why = match f.lock? {
        "filter" => format!(
            "{} goes through a git filter. Stage or revert it in a terminal.",
            f.path
        ),
        "submodule" => format!("{} is a submodule. Change it in a terminal.", f.path),
        "repository" => format!(
            "{} is another git project. Open it as its own project.",
            f.path
        ),
        super::read::CHANGING => {
            format!("{} is still being written. Try again in a moment.", f.path)
        }
        "name" => format!("{} has a name that can’t be handled here.", f.path),
        "link" => format!("{} is a link. Stage or revert it in a terminal.", f.path),
        "held" => open_elsewhere(&f.path),
        _ => format!(
            "{} has conflicts. Resolve them in a terminal first.",
            f.path
        ),
    };
    Some(refuse_path("lockedFile", &f.path, why))
}

/// The index entry that holds the last commit's file with some parts applied.
async fn staged_parts(
    repo: &Repo,
    f: &State,
    keep: &[bool],
    mode: bool,
) -> Result<(u32, String), Fail> {
    let base = repo.blob(&f.head.1).await?;
    let on: Vec<&Hunk> = f
        .hunks
        .iter()
        .zip(keep)
        .filter(|(_, k)| **k)
        .map(|(h, _)| h)
        .collect();
    let oid = if on.is_empty() {
        f.head.1.clone()
    } else {
        repo.store(parts::apply(&base, &on)?, None).await?
    };
    let mode = if mode && f.mode.is_some() {
        f.head.0 ^ 0o111
    } else {
        f.head.0
    };
    Ok((mode, oid))
}

/// The index entry for what is on disk.
async fn staged_whole(place: &Place, repo: &Repo, f: &State) -> Result<(u32, String), Fail> {
    match &f.node {
        Node::Missing => Ok((0, String::new())),
        Node::Link(t) => Ok((0o120000, repo.store(t.clone(), None).await?)),
        Node::Other => Err(refuse_path(
            "lockedFile",
            &f.path,
            format!("{} is not a file.", f.path),
        )),
        Node::File { exec, size, .. } => {
            if *size > STAGE_MAX {
                return Err(refuse_path(
                    "tooLarge",
                    &f.path,
                    format!("{} is too large to stage here.", f.path),
                ));
            }
            let path = disk::inside(&place.root, &f.path)?;
            let node = f.node.clone();
            let bytes = blocking(move || -> std::io::Result<Option<Vec<u8>>> {
                let mut b = Vec::new();
                std::io::Read::read_to_end(&mut disk::open(&path)?, &mut b)?;
                // What is staged must be what was shown.
                let (now, _) = disk::read(&path, 0)?;
                let same = match &node {
                    Node::File { size, print, .. } if *size <= disk::HASH_MAX => {
                        hex(<sha2::Sha256 as sha2::Digest>::digest(&b)) == *print
                    }
                    _ => true,
                };
                Ok((now == node && same).then_some(b))
            })
            .await?
            .map_err(|e| step_failed("read", &f.path, e.into()))?
            .ok_or_else(|| changed(&f.path))?;
            // What git has of it, the last commit's if its removal is staged.
            let known = if f.index.0 != 0 { f.index.0 } else { f.head.0 };
            if cfg!(windows) && known == 0o120000 {
                // A link that git keeps as a file with its target in it.
                return Ok((known, repo.store(bytes, None).await?));
            }
            let oid = repo.store(bytes, Some(&f.path)).await?;
            // Where the disk can't say who may run a file, keep what git knows.
            let mode = if cfg!(windows) && known & 0o170000 == 0o100000 {
                known
            } else if repo.ignores_mode().await? && f.index.0 & 0o170000 == 0o100000 {
                f.index.0
            } else if *exec {
                0o100755
            } else {
                0o100644
            };
            Ok((mode, oid))
        }
    }
}

/// The staged contents of `f`, when dropping them could lose something.
async fn only_staged(repo: &Repo, f: &State) -> Result<Option<Vec<u8>>, String> {
    if f.index.0 == 0 || f.index.0 == 0o160000 || f.index == f.head {
        return Ok(None);
    }
    repo.blob(&f.index.1).await.map(Some)
}

/// Tick or untick files, or parts of them.
pub async fn stage(place: &Place, items: &[Item], on: bool) -> Result<Reply, String> {
    let r = stage_inner(place, items, on).await;
    settle(place, r).await
}

pub(super) fn not_while_committing(place: &Place) -> Result<(), Fail> {
    if commit::is_live(&place.root) {
        return Err(refuse(
            "busy",
            "A commit is running. Wait for it, or stop it.",
        ));
    }
    Ok(())
}

async fn stage_inner(place: &Place, items: &[Item], on: bool) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    not_while_committing(place)?;
    let git_dir = Repo::need(place).await?.git_dir.clone();
    let lock = IndexLock::take(&git_dir)?;
    // Opened again under the lock: this is the index the lock protects.
    let (repo, snap) = Repo::look(place).await?;
    let picked = pick(&snap, items)?;
    let mut to = Vec::with_capacity(picked.len());
    let mut losing = Vec::new();
    for (f, chosen, mode) in &picked {
        // Taking a submodule's move out of the commit touches the index only.
        if !(f.kind == "submodule" && !on) {
            if let Some(no) = locked_out(f) {
                return Err(no);
            }
        }
        let entry = match (chosen, on) {
            (None, true) => staged_whole(place, &repo, f).await?,
            (None, false) => f.head.clone(),
            (Some(c), _) => {
                let keep: Vec<bool> = f
                    .ticked
                    .iter()
                    .zip(c)
                    .map(|(t, c)| if *c { on } else { *t })
                    .collect();
                let m = if *mode { on } else { f.mode.unwrap_or(false) };
                staged_parts(&repo, f, &keep, m).await?
            }
        };
        if f.differs {
            losing.push(Before {
                path: f.path.clone(),
                disk: None,
                index: f.index.clone(),
                staged: only_staged(&repo, f).await?,
            });
        }
        to.push((f.path.clone(), entry));
    }
    clear_way(&snap, &to)?;
    let copy = if losing.is_empty() {
        None
    } else {
        let p = place.clone();
        let saved = blocking(move || copies::save(&p, "staged", Vec::new(), losing)).await?;
        let mut copy = saved.map_err(copy_failed)?;
        for f in &mut copy.files {
            if let Some((_, (mode, oid))) = to.iter().find(|(p, _)| *p == f.path) {
                f.index.1 = Staged {
                    mode: *mode,
                    oid: oid.clone(),
                    blob: None,
                };
            }
        }
        copies::seal(place, &copy)?;
        Some(copy.id)
    };
    let written = async {
        let new = repo.write_index(index_lines(&to, oid_width(&snap))).await?;
        lock.commit(&new)
    }
    .await;
    if let Err(e) = written {
        if let Some(id) = &copy {
            copies::discard(place, id);
        }
        return Err(e.into());
    }
    Ok(Reply {
        copy,
        ..Default::default()
    })
}

fn copy_failed(e: String) -> Fail {
    if e == copies::CHANGED {
        refuse(
            "changed",
            "A file changed while it was copied. Nothing was done.",
        )
    } else {
        refuse("copyFailed", format!("Nothing was done: {e}."))
    }
}

/// Git would silently drop `a/b` from the index when a file `a` is staged.
/// The person has to have asked for that too.
fn clear_way(snap: &Snapshot, to: &[(String, (u32, String))]) -> Result<(), Fail> {
    for (p, (mode, _)) in to.iter().filter(|(_, (m, _))| *m != 0) {
        let _ = mode;
        let in_way = snap.files.iter().find(|q| {
            let nested = q
                .path
                .strip_prefix(p.as_str())
                .is_some_and(|r| r.starts_with('/'))
                || p.strip_prefix(q.path.as_str())
                    .is_some_and(|r| r.starts_with('/'));
            let still = match to.iter().find(|(t, _)| *t == q.path) {
                Some((_, (m, _))) => *m != 0,
                None => q.index.0 != 0,
            };
            nested && still
        });
        if let Some(q) = in_way {
            return Err(refuse_path(
                "inWay",
                &q.path,
                format!("{p} takes the place of {}. Choose both.", q.path),
            ));
        }
    }
    Ok(())
}

struct Step {
    path: PathBuf,
    from: Node,
    /// Hash of the saved copy, for a file too large to be fingerprinted.
    full: Option<String>,
    new: New,
    copy_at: usize,
}

/// Take files, or parts of them, back to the last commit.
pub async fn revert(place: &Place, items: &[Item]) -> Result<Reply, String> {
    let r = revert_inner(place, items).await;
    settle(place, r).await
}

async fn revert_inner(place: &Place, items: &[Item]) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    not_while_committing(place)?;
    let git_dir = Repo::need(place).await?.git_dir.clone();
    let lock = IndexLock::take(&git_dir)?;
    let (repo, snap) = Repo::look(place).await?;
    let picked = pick(&snap, items)?;

    let mut before = Vec::new();
    let mut steps = Vec::new();
    let mut to = Vec::new();
    let mut who: Vec<Who> = Vec::new();
    for (i, (f, chosen, mode)) in picked.iter().enumerate() {
        if let Some(no) = locked_out(f) {
            return Err(no);
        }
        // Before anything is touched: one can't be made there.
        if cfg!(windows) && [f.head.0, f.index.0].contains(&0o120000) {
            let why = format!("{} is a link. Revert it in a terminal.", f.path);
            return Err(refuse_path("lockedFile", &f.path, why));
        }
        let path =
            disk::inside(&place.root, &f.path).map_err(|e| refuse_path("inWay", &f.path, e))?;
        (place.check)(&path)?;
        if f.node == Node::Other {
            return Err(refuse_path(
                "inWay",
                &f.path,
                format!("A folder is where {} was. Move it first.", f.path),
            ));
        }
        let (new, entry) = match chosen {
            None => {
                let new = match f.head.0 {
                    0 => New::Nothing,
                    0o120000 => New::Link(repo.blob(&f.head.1).await?),
                    m => New::Bytes {
                        bytes: repo.checked_out(&f.head.1, &f.path).await?,
                        exec: m == 0o100755,
                    },
                };
                (new, f.head.clone())
            }
            Some(c) => {
                let Node::File { exec, .. } = &f.node else {
                    return Err(changed(&f.path));
                };
                let raw = f.bytes().ok_or_else(|| changed(&f.path))?;
                let base = repo.blob(&f.head.1).await?;
                let bytes = parts::take_out(&base, raw, &f.hunks, c)
                    .map_err(|e| refuse_path("whole", &f.path, format!("{}: {e}.", f.path)))?;
                let keep: Vec<bool> = f.ticked.iter().zip(c).map(|(t, c)| *t && !*c).collect();
                let m = f.mode.unwrap_or(false) && !*mode;
                let entry = staged_parts(&repo, f, &keep, m).await?;
                let exec = if *mode { !*exec } else { *exec };
                (New::Bytes { bytes, exec }, entry)
            }
        };
        for w in authors_of(place, f, chosen.as_deref()).await {
            if !who.contains(&w) {
                who.push(w);
            }
        }
        before.push(Before {
            path: f.path.clone(),
            disk: Some((path.clone(), f.node.clone())),
            index: f.index.clone(),
            staged: only_staged(&repo, f).await?,
        });
        steps.push(Step {
            path,
            from: f.node.clone(),
            full: None,
            new,
            copy_at: i,
        });
        to.push((f.path.clone(), entry));
    }
    clear_way(&snap, &to)?;

    let p = place.clone();
    let mut copy = blocking(move || copies::save(&p, "revert", who, before))
        .await?
        .map_err(copy_failed)?;
    for s in &mut steps {
        if let Some((Kept::File { sha, .. }, _)) = &copy.files[s.copy_at].disk {
            s.full = Some(sha.clone());
        }
    }
    let new_index = repo.write_index(index_lines(&to, oid_width(&snap))).await;
    let new_index = match new_index {
        Ok(n) => n,
        Err(e) => {
            copies::discard(place, &copy.id);
            return Err(e.into());
        }
    };
    let p = place.clone();
    let (copy, done) = blocking(move || {
        let done = apply_steps("revert", &p, &mut copy, steps, &to, Some((lock, &new_index)));
        (copy, done)
    })
    .await?;
    done?;
    Ok(Reply {
        copy: Some(copy.id),
        ..Default::default()
    })
}

/// Every file, then the index; all of it or none of it.
fn apply_steps(
    what: &str,
    place: &Place,
    copy: &mut SavedCopy,
    steps: Vec<Step>,
    to: &[(String, (u32, String))],
    index: Option<(IndexLock, &Path)>,
) -> Result<(), Fail> {
    let mut done: Vec<(PathBuf, usize)> = Vec::new();
    let mut failed = None;
    // One that is open elsewhere is known before the first is changed. "Begun" is said before
    // that: to be held, one that is read-only is made writable.
    #[cfg(windows)]
    let mut held = {
        failed = copies::begin(place, copy).err().map(Fail::Error);
        let until = std::time::Instant::now() + super::held::PATIENCE;
        let mut held = std::collections::VecDeque::new();
        for s in &steps {
            if failed.is_some() {
                break;
            }
            match super::held::hold(&s.path, &s.from, s.full.as_deref(), &s.new, until) {
                Ok(h) => held.push_back(h),
                Err(e) => failed = Some(step_failed(what, &copy.files[s.copy_at].path, e)),
            }
        }
        held
    };
    for s in &steps {
        if failed.is_some() {
            break;
        }
        #[cfg(windows)]
        let done_it = match held.pop_front() {
            Some(h) => h.put(&s.new),
            None => Err(SwapErr::Changed),
        };
        let file = &mut copy.files[s.copy_at];
        #[cfg(not(windows))]
        let done_it = swap(
            place,
            &file.path,
            &s.path,
            &s.from,
            s.full.as_deref(),
            &s.new,
        );
        match done_it {
            // Half of it is taken back like all of it.
            Ok(()) | Err(SwapErr::Half(_)) => {
                if let Err(e) = done_it {
                    failed = Some(step_failed(what, &file.path, e));
                }
                let left = keep_of(&s.path);
                done.push((s.path.clone(), s.copy_at));
                match left {
                    Ok(left) => {
                        if let Some(d) = &mut file.disk {
                            d.1 = left;
                        }
                    }
                    Err(e) => failed = Some(Fail::Error(format!("read {}: {e}", file.path))),
                }
            }
            Err(e) => failed = Some(step_failed(what, &file.path, e)),
        }
    }
    // None may be in the way of what follows.
    #[cfg(windows)]
    drop(held);
    for f in &mut copy.files {
        if let Some((_, (mode, oid))) = to.iter().find(|(p, _)| *p == f.path) {
            f.index.1 = Staged {
                mode: *mode,
                oid: oid.clone(),
                blob: None,
            };
        }
    }
    // Its last word replaces "begun", or it goes, or it says so again below.
    let begun = std::mem::take(&mut copy.begun);
    let result = match failed {
        Some(e) => Err(e),
        None => copies::seal(place, copy)
            .and_then(|_| match index {
                Some((lock, new)) => lock.commit(new),
                None => Ok(()),
            })
            .map_err(Fail::Error),
    };
    let Err(e) = result else { return Ok(()) };
    // Put back what was already done.
    let d = copies::load(place, &copy.id).map(|(_, d)| d);
    let mut stuck = Vec::new();
    for (path, i) in done.iter().rev() {
        let f = &copy.files[*i];
        let back = match (&f.disk, &d) {
            (Some((was, left)), Ok(d)) => put_back(place, &f.path, path, was, left, d),
            _ => Err(SwapErr::Changed),
        };
        if back.is_err() {
            stuck.push(f.path.clone());
            // Trying to put it back can have changed it again.
            if let (true, Some(d)) = (cfg!(windows), &mut copy.files[*i].disk) {
                match keep_of(path) {
                    Ok(now) => d.1 = now,
                    Err(_) => copy.begun = begun,
                }
            }
        }
    }
    if stuck.is_empty() {
        copies::discard(place, &copy.id);
        return Err(e);
    }
    let _ = copies::seal(place, copy);
    Err(refuse_path(
        "half",
        &stuck[0],
        format!(
            "Only part of this could be undone after a problem. {} was reverted; its copy is in Saved copies.",
            stuck.join(", ")
        ),
    ))
}

/// What a step that didn't go is told as.
fn step_failed(what: &str, path: &str, e: SwapErr) -> Fail {
    match e {
        SwapErr::Changed | SwapErr::Overtaken(_) => changed(path),
        SwapErr::Io(e) if disk::is_held(&e) => refuse_path(
            "inUse",
            path,
            open_elsewhere(path),
        ),
        SwapErr::Io(e) | SwapErr::Half(e) => Fail::Error(format!("{what} {path}: {e}")),
    }
}

async fn authors_of(place: &Place, f: &State, chosen: Option<&[bool]>) -> Vec<Who> {
    let Some(pool) = &place.db else {
        return Vec::new();
    };
    let of = authors::of_parts(pool, &place.root.join(&f.path), f.bytes(), &f.hunks).await;
    let taken = |i: usize| chosen.map_or(true, |c| c[i]);
    let mut all: Vec<Who> = of
        .into_iter()
        .enumerate()
        .filter(|(i, _)| taken(*i))
        .flat_map(|(_, w)| w)
        .collect();
    all.sort();
    all.dedup();
    all
}

/// What is at `path`, in the form a copy records.
fn keep_of(path: &Path) -> std::io::Result<Kept> {
    Ok(match disk::read(path, 0)?.0 {
        Node::Missing => Kept::Nothing,
        Node::Link(target) => Kept::Link { target },
        Node::Other => return Err(std::io::Error::other("not a file")),
        Node::File { exec, size, print } => Kept::File {
            exec,
            size,
            sha: if size > disk::HASH_MAX {
                disk::full_hash(path)?
            } else {
                print
            },
            blob: None,
            own: disk::Own::of(path),
        },
    })
}

fn is_there(now: &Kept, want: &Kept) -> bool {
    match (now, want) {
        (
            Kept::File {
                exec, size, sha, ..
            },
            Kept::File {
                exec: e,
                size: s,
                sha: h,
                ..
            },
        ) => exec == e && size == s && sha == h,
        _ => now == want,
    }
}

/// [`disk::swap`], and a version it had to leave beside the file goes to Saved
/// copies instead: nothing of ours stays in the project, and nothing is lost.
fn swap(
    place: &Place,
    rel: &str,
    path: &Path,
    expect: &Node,
    full: Option<&str>,
    new: &New,
) -> Result<(), SwapErr> {
    let r = disk::swap(path, expect, full, new);
    if let Err(SwapErr::Overtaken(aside)) = &r {
        if let Err(e) = keep_overtaken(place, rel, path, aside) {
            tracing::warn!("[changes] {} was left in the project: {e}", aside.display());
        }
    }
    r
}

fn keep_overtaken(place: &Place, rel: &str, path: &Path, aside: &Path) -> Result<(), String> {
    let (node, _) = disk::read(aside, 0).map_err(|e| e.to_string())?;
    let before = Before {
        path: rel.to_string(),
        disk: Some((aside.to_path_buf(), node)),
        index: (0, String::new()),
        staged: None,
    };
    let mut copy = copies::save(place, "overtaken", Vec::new(), vec![before])?;
    // It can be put back while what overtook it is still there.
    let now = keep_of(path).map_err(|e| e.to_string())?;
    if let Some(d) = copy.files.first_mut().and_then(|f| f.disk.as_mut()) {
        d.1 = now;
    }
    copies::seal(place, &copy)?;
    std::fs::remove_file(aside).map_err(|e| e.to_string())
}

/// What to make of a file to have `was` again, from the copy in `dir`.
fn new_from(was: &Kept, dir: &Path) -> Result<New, SwapErr> {
    Ok(match was {
        Kept::Nothing => New::Nothing,
        Kept::Link { target } => New::Link(target.clone()),
        Kept::File {
            exec,
            sha,
            blob,
            own,
            ..
        } => {
            let file = dir.join(blob.as_deref().unwrap_or("missing"));
            if disk::full_hash(&file)? != *sha {
                return Err(SwapErr::Io(std::io::Error::other(
                    "the saved copy is damaged",
                )));
            }
            New::CopyOf {
                file,
                exec: *exec,
                own: own.clone(),
            }
        }
    })
}

/// `was` again at `path`, only if `left` is what is there.
fn put_back(
    place: &Place,
    rel: &str,
    path: &Path,
    was: &Kept,
    left: &Kept,
    dir: &Path,
) -> Result<(), SwapErr> {
    let (node, _) = disk::read(path, 0)?;
    if !is_there(&keep_of(path)?, left) {
        return Err(SwapErr::Changed);
    }
    let full = match left {
        Kept::File { sha, .. } => Some(sha.as_str()),
        _ => None,
    };
    let new = new_from(was, dir)?;
    swap(place, rel, path, &node, full, &new)
}

/// Put a saved copy back, where nothing has changed since.
pub async fn restore(place: &Place, id: &str) -> Result<Reply, String> {
    // Replacing it touched one file and no index: the way back needs no git.
    let copy = copies::load(place, id).ok();
    let r = if copy.as_ref().is_some_and(|(c, _)| c.why == put_version::WHY) {
        put_version::undo(place, id).await
    } else if copy.is_some_and(|(c, _)| c.begun && c.restored_at.is_none()) {
        after_a_break(place, id).await
    } else {
        restore_inner(place, id).await
    };
    settle(place, r).await
}

async fn restore_inner(place: &Place, id: &str) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    not_while_committing(place)?;
    let (mut copy, dir) = copies::load(place, id)?;
    if copy.restored_at.is_some() {
        return Err(refuse("gone", "That copy was already put back."));
    }
    if copy.why == page_copy::WHY {
        return Err(refuse(
            "swapped",
            "That page’s name is in use for another version. Put it back as a new version.",
        ));
    }
    let git_dir = Repo::need(place).await?.git_dir.clone();
    let lock = IndexLock::take(&git_dir)?;
    let (repo, snap) = Repo::look(place).await?;
    if let Some(b) = snap.blocked {
        return Err(refuse("blocked", blocked_words(b)));
    }

    // All of it is checked before any of it is written.
    let mut todo: Vec<(PathBuf, FileCopy)> = Vec::new();
    for f in &copy.files {
        let path =
            disk::inside(&place.root, &f.path).map_err(|e| refuse_path("inWay", &f.path, e))?;
        (place.check)(&path)?;
        if let Some((_, left)) = &f.disk {
            let (p, left) = (path.clone(), left.clone());
            let same = blocking(move || keep_of(&p).is_ok_and(|now| is_there(&now, &left))).await?;
            if !same {
                return Err(refuse_path(
                    "changed",
                    &f.path,
                    format!("{} changed since. The copy is still saved.", f.path),
                ));
            }
        }
        todo.push((path, f.clone()));
    }
    // The staged version comes back only where nobody staged since.
    let entries = repo.entries(&repo.index_path()).await?;
    let mut to = Vec::new();
    for (_, f) in &todo {
        let now = entries
            .get(f.path.as_bytes())
            .cloned()
            .unwrap_or((0, String::new()));
        let (was, left) = &f.index;
        let untouched = now.0 == left.mode && (left.mode == 0 || now.1 == left.oid);
        if !untouched {
            if f.disk.is_none() {
                return Err(refuse_path(
                    "changed",
                    &f.path,
                    format!(
                        "What’s ticked in {} changed since. The copy is still saved.",
                        f.path
                    ),
                ));
            }
            continue;
        }
        if let Some(b) = &was.blob {
            let file = dir.join(b);
            let bytes = blocking(move || std::fs::read(file))
                .await?
                .map_err(|e| format!("the saved copy is damaged: {e}"))?;
            if repo.store(bytes, None).await? != was.oid {
                return Err(Fail::Error("the saved copy is damaged".into()));
            }
        }
        to.push((f.path.clone(), (was.mode, was.oid.clone())));
    }
    clear_way(&snap, &to)?;
    let new_index = if to.is_empty() {
        None
    } else {
        Some(repo.write_index(index_lines(&to, oid_width(&snap))).await?)
    };
    #[cfg(windows)]
    {
        let p = place.clone();
        let index = new_index.map(|n| (lock, n));
        blocking(move || put_all_back(&p, "undo", &todo, &dir, &to, index)).await??;
        copy.restored_at = Some(now_ms());
        copies::seal(place, &copy)?;
        return Ok(Reply::default());
    }
    #[cfg(not(windows))]
    let p = place.clone();
    #[cfg(not(windows))]
    let done = blocking(move || {
        let mut done: Vec<&(PathBuf, FileCopy)> = Vec::new();
        let mut failed = None;
        for t in &todo {
            let Some((was, left)) = &t.1.disk else {
                continue;
            };
            match put_back(&p, &t.1.path, &t.0, was, left, &dir) {
                Ok(()) => done.push(t),
                Err(e) => failed = Some(step_failed("put back", &t.1.path, e)),
            }
            if failed.is_some() {
                break;
            }
        }
        match failed {
            None => match new_index {
                Some(n) => lock.commit(&n).map_err(Fail::Error),
                None => Ok(()),
            },
            // The copy still holds everything; say which files are back.
            Some(e) if done.is_empty() => Err(e),
            Some(_) => {
                let names: Vec<&str> = done.iter().map(|t| t.1.path.as_str()).collect();
                Err(refuse_path(
                    "half",
                    names[0],
                    format!(
                        "Only {} could be put back. The copy is still saved.",
                        names.join(", ")
                    ),
                ))
            }
        }
    })
    .await?;
    #[cfg(not(windows))]
    {
        done?;
        copy.restored_at = Some(now_ms());
        copies::seal(place, &copy)?;
        Ok(Reply::default())
    }
}

/// Undo as a revert of its own: what is there now is copied first, all files are held before
/// the first is changed, and one that fails takes the others back. That copy goes when it is
/// done; it is only of what the revert had made.
#[cfg_attr(not(windows), allow(dead_code))]
fn put_all_back(
    place: &Place,
    why: &str,
    todo: &[(PathBuf, FileCopy)],
    dir: &Path,
    to: &[(String, (u32, String))],
    index: Option<(IndexLock, PathBuf)>,
) -> Result<(), Fail> {
    let mut before = Vec::new();
    let mut steps = Vec::new();
    for (path, f) in todo {
        let Some((was, _)) = &f.disk else { continue };
        let failed = |e: SwapErr| step_failed("put back", &f.path, e);
        let (node, _) = disk::read(path, 0).map_err(|e| failed(e.into()))?;
        steps.push(Step {
            path: path.clone(),
            from: node.clone(),
            full: None,
            new: new_from(was, dir).map_err(failed)?,
            copy_at: before.len(),
        });
        before.push(Before {
            path: f.path.clone(),
            disk: Some((path.clone(), node)),
            index: (f.index.1.mode, f.index.1.oid.clone()),
            staged: None,
        });
    }
    let mut now = copies::save(place, why, Vec::new(), before).map_err(copy_failed)?;
    for s in &mut steps {
        if let Some((Kept::File { sha, .. }, _)) = &now.files[s.copy_at].disk {
            s.full = Some(sha.clone());
        }
    }
    match index {
        Some((lock, new)) => apply_steps("put back", place, &mut now, steps, to, Some((lock, &new))),
        None => apply_steps("put back", place, &mut now, steps, to, None),
    }?;
    if why == "undo" {
        copies::discard(place, &now.id);
    }
    Ok(())
}

/// Whether `was` is what is at `path`, or is again: it can have lost its marks only.
pub(super) fn is_as_it_was(path: &Path, was: &Kept) -> bool {
    let same = keep_of(path).is_ok_and(|now| is_there(&now, was));
    #[cfg(windows)]
    if let (true, Kept::File { own, .. }) = (same, was) {
        own.clone().unwrap_or_default().mark_again(path);
    }
    same
}

/// Put back what a revert was in the middle of when it broke off. What is there now is neither
/// the one nor the other, or was mended by hand since: it is kept as a copy of its own. The
/// index is the last thing a revert changes, so that is as it was.
async fn after_a_break(place: &Place, id: &str) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    not_while_committing(place)?;
    let (mut copy, dir) = copies::load(place, id)?;
    let mut todo = Vec::new();
    for f in &copy.files {
        let path =
            disk::inside(&place.root, &f.path).map_err(|e| refuse_path("inWay", &f.path, e))?;
        (place.check)(&path)?;
        let Some((was, _)) = &f.disk else { continue };
        let (p, was) = (path.clone(), was.clone());
        let already = blocking(move || is_as_it_was(&p, &was)).await?;
        if !already {
            todo.push((path, f.clone()));
        }
    }
    if !todo.is_empty() {
        let p = place.clone();
        blocking(move || put_all_back(&p, "interrupted", &todo, &dir, &[], None)).await??;
    }
    copy.restored_at = Some(now_ms());
    copies::settle(place, &mut copy)?;
    Ok(Reply::default())
}

/// Leave the files as a revert that broke off left them, and don't ask again. Its copy stays.
pub async fn leave_interrupted(place: &Place, id: &str) -> Result<Reply, String> {
    let r = async {
        let _one = hold(&place.root).await;
        let (mut copy, _) = copies::load(place, id)?;
        copies::settle(place, &mut copy)?;
        Ok(Reply::default())
    }
    .await;
    settle(place, r).await
}

/// `git init` here. No template, so no hooks arrive with it.
pub async fn start_tracking(place: &Place) -> Result<Reply, String> {
    let r = async {
        may_commit(place)?;
        let _one = hold(&place.root).await;
        if std::fs::symlink_metadata(place.root.join(".git")).is_ok() {
            return Err(refuse("changed", "This folder is already tracked by git."));
        }
        // Git makes it, from no template: nothing in it is the caller's.
        (place.check_git)(&place.root.join(".git"))?;
        let mut spec = crate::executor::SpawnSpec::new(super::super::git::program(&place.root));
        super::super::chi_exec::inherit_scrubbed_env(&mut spec);
        let root = win_path::for_git(&place.root);
        spec.current_dir(&root)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .env("GIT_DIR", root.join(".git"))
            .env("GIT_WORK_TREE", &root)
            .args(["init", "--quiet", "--template="]);
        let out = super::super::git::run_fed(spec, None, 64 * 1024, 15).await?;
        if !out.success {
            return Err(Fail::Error(format!(
                "git init failed: {}",
                out.stderr.trim()
            )));
        }
        Ok(Reply::default())
    }
    .await;
    settle(place, r).await
}

#[cfg(test)]
pub(super) mod tests_support {
    use super::*;

    /// A revert without git: each file made `new`, `None` for deleted, and the index as well.
    #[cfg(windows)]
    pub fn revert_now(place: &Place, files: &[(&str, Option<&[u8]>)]) -> Result<SavedCopy, Fail> {
        revert_shown(place, files, &shown(place, files))
    }

    /// What the person sees of them before they ask for it.
    #[cfg(windows)]
    pub fn shown(place: &Place, files: &[(&str, Option<&[u8]>)]) -> Vec<Node> {
        let at = |rel: &str| disk::inside(&place.root, rel).unwrap();
        let node = |rel: &str| disk::read(&at(rel), 0).unwrap().0;
        files.iter().map(|(rel, _)| node(rel)).collect()
    }

    #[cfg(windows)]
    pub fn revert_shown(
        place: &Place,
        files: &[(&str, Option<&[u8]>)],
        shown: &[Node],
    ) -> Result<SavedCopy, Fail> {
        let lock = IndexLock::take(&place.root.join(".git"))?;
        let at = |rel: &str| disk::inside(&place.root, rel).unwrap();
        let before = files
            .iter()
            .zip(shown)
            .map(|((rel, _), node)| Before {
                path: rel.to_string(),
                disk: Some((at(rel), node.clone())),
                index: (0, String::new()),
                staged: None,
            })
            .collect::<Vec<_>>();
        let steps = before.iter().zip(files).enumerate();
        let mut steps: Vec<Step> = steps
            .map(|(i, (b, (_, new)))| Step {
                path: b.disk.as_ref().unwrap().0.clone(),
                from: b.disk.as_ref().unwrap().1.clone(),
                full: None,
                new: match new {
                    None => New::Nothing,
                    Some(bytes) => New::Bytes {
                        bytes: bytes.to_vec(),
                        exec: false,
                    },
                },
                copy_at: i,
            })
            .collect();
        let mut copy = copies::save(place, "revert", Vec::new(), before).map_err(copy_failed)?;
        for s in &mut steps {
            if let Some((Kept::File { sha, .. }, _)) = &copy.files[s.copy_at].disk {
                s.full = Some(sha.clone());
            }
        }
        let new_index = place.data.join("new-index");
        apply_steps("revert", place, &mut copy, steps, &[], Some((lock, &new_index)))?;
        Ok(copy)
    }

    /// What undo does with the files.
    #[cfg(windows)]
    pub fn undo_now(place: &Place, copy: &SavedCopy) -> Result<(), Fail> {
        let (_, dir) = copies::load(place, &copy.id)?;
        let mut todo = Vec::new();
        for f in &copy.files {
            let at = disk::inside(&place.root, &f.path).unwrap();
            if !is_there(&keep_of(&at).unwrap(), &f.disk.as_ref().unwrap().1) {
                return Err(changed(&f.path));
            }
            todo.push((at, f.clone()));
        }
        put_all_back(place, "undo", &todo, &dir, &[], None)
    }

    #[cfg(unix)]
    /// A swap of what is at `rel` now for `new`, as a revert makes it.
    pub fn swap_now(place: &Place, rel: &str, new: &str) -> Result<(), SwapErr> {
        let path = place.root.join(rel);
        let shown = disk::read(&path, 0).unwrap().0;
        let new = New::Bytes {
            bytes: new.into(),
            exec: false,
        };
        swap(place, rel, &path, &shown, None, &new)
    }

    #[cfg(unix)]
    /// A revert whose last step, replacing the index, fails.
    pub async fn fail_after_files(place: &Place, files: &[(PathBuf, Node)]) {
        let before = files
            .iter()
            .map(|(p, n)| Before {
                path: p
                    .strip_prefix(&place.root)
                    .unwrap()
                    .to_string_lossy()
                    .into(),
                disk: Some((p.clone(), n.clone())),
                index: (0, String::new()),
                staged: None,
            })
            .collect();
        let mut copy = copies::save(place, "revert", Vec::new(), before).unwrap();
        let steps = files
            .iter()
            .enumerate()
            .map(|(i, (p, n))| Step {
                path: p.clone(),
                from: n.clone(),
                full: None,
                new: New::Bytes {
                    bytes: b"reverted".to_vec(),
                    exec: false,
                },
                copy_at: i,
            })
            .collect();
        let lock = IndexLock::take(&place.root.join(".git"))
            .map_err(|_| ())
            .unwrap();
        let missing = place.data.join("no-such-index");
        let index = Some((lock, missing.as_path()));
        assert!(apply_steps("revert", place, &mut copy, steps, &[], index).is_err());
        assert!(!place.root.join(".git/index.lock").exists());
        assert!(
            copies::load(place, &copy.id).is_err(),
            "no copy is left for nothing"
        );
    }
}
