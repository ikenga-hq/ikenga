//! The files of a project that goes from somebody whose access has ended to
//! its new owner (`access::handover`).
//!
//! Root reads folders the one person could write to until their access ended,
//! and writes into the other's home, so every step is made from a held folder
//! and one name in it ([`super::safe_fs`]), and no link is ever followed.
//! Nothing in the old folder is changed.
//!
//! The copy grows in a *parcel*, a folder in the new owner's home that only
//! root can open. Once it was compared with the original, file by file, it is
//! given to the new owner, whose own part of the server puts everything in its
//! place (`access::handover_child`). Until then a parcel can go at any moment
//! and nothing has happened.

use std::ffi::{OsStr, OsString};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use super::accounts::Account;
use super::leaving::{refuse, Owners, Places};
use super::safe_fs::{
    chown_fd, free_space, set_mtime, sync_all_of, Dir, Kind, Stat,
};

/// A parcel's name in the new owner's home, before the hand-over's id.
pub const PARCEL: &str = ".ikenga-handover-";
/// The parts of a parcel.
pub const PROJECT: &str = "project";
pub const CLAUDE: &str = "claude";
pub const EVENTS: &str = "events";
pub const ATTACHED: &str = "attached";

/// A project's folders inside each other. Each level is an open folder.
pub(super) const DEPTH_MAX: usize = 200;
/// What stays free on the disk.
const SPARE: u64 = 512 * 1024 * 1024;
const KEY_FILES_MAX: usize = 50;
/// Folders of what a package manager or a build puts back by itself: no keys
/// are looked for in there. They are copied like everything else.
const MADE: &[&str] = &["node_modules", ".venv", "venv", "target", ".next", "dist"];
/// Larger than any `.git/config`.
const CONFIG_MAX: u64 = 256 * 1024;

/// What is in a project's folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    pub bytes: u64,
    pub files: u64,
    /// Files that may hold a key, by their path in the project. Never what is
    /// in them.
    pub key_files: Vec<String>,
    /// There are more than fit.
    pub more_key_files: bool,
    /// It has its Git history with it; `false` when that is (also) kept in a
    /// folder outside the project, and `None` without Git.
    pub whole_git: Option<bool>,
}

/// How far a copy is. The page asks while it runs.
#[derive(Debug, Default)]
pub struct Progress {
    pub bytes: AtomicU64,
    /// 0 until it was measured.
    pub total: AtomicU64,
    pub stop: AtomicBool,
}

impl Progress {
    fn check(&self) -> io::Result<()> {
        if self.stop.load(Ordering::Relaxed) {
            return Err(refuse("it was stopped"));
        }
        Ok(())
    }
}

/// The files of the conversations that go with a project, by what the old
/// owner's part of the server said they are. Each name is checked here.
#[derive(Debug, Clone, Default)]
pub struct Talks {
    /// Ikenga's ids.
    pub conversations: Vec<String>,
    /// Claude's own ids that were deleted in Ikenga: those stay.
    pub deleted: Vec<String>,
}

/// What a parcel came to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Packed {
    pub bytes: u64,
    pub files: u64,
    /// Claude conversations that can be gone on with.
    pub claude: u64,
    /// As in [`Look`].
    pub key_files: Vec<String>,
}

/// Where a parcel's project will be, and what was said in its files before.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Way {
    pub from_root: PathBuf,
    pub from_data: PathBuf,
    pub to_root: PathBuf,
    pub to_data: PathBuf,
}

fn show(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn at(path: &Path, e: io::Error) -> io::Error {
    io::Error::new(e.kind(), format!("{}: {e}", path.display()))
}

/// One name, that is neither hidden nor a way out of its folder.
fn is_plain_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.starts_with('.')
        && !name.contains(['/', '\0'])
        && !name.chars().any(char::is_control)
}

/// Claude's name for a folder: every character but letters and digits is a
/// dash.
pub fn claude_folder(root: &Path) -> String {
    root.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

impl Places {
    pub(super) fn owned(&self, stat: &Stat, account: &Account) -> bool {
        self.owners != Owners::Checked || stat.uid == account.unix_uid
    }

    /// The project's folder, held. It has to be a folder of theirs inside
    /// their home, on the way there no hidden one and no link.
    fn project(&self, account: &Account, root: &Path) -> io::Result<Dir> {
        let home = std::fs::canonicalize(&account.home)?;
        let inside = root
            .strip_prefix(&home)
            .map_err(|_| refuse("its folder isn't in their home folder"))?;
        let mut dir = self
            .home(account)?
            .ok_or_else(|| refuse("their home folder isn't there"))?;
        let mut deep = false;
        for part in inside.components() {
            let Component::Normal(name) = part else {
                return Err(refuse("its folder isn't in their home folder"));
            };
            if name.as_bytes().starts_with(b".") {
                return Err(refuse("its folder is inside a hidden one"));
            }
            dir = dir.open_dir(name).map_err(|e| at(root, e))?;
            deep = true;
        }
        if !deep {
            return Err(refuse("it is their whole home folder"));
        }
        if !self.owned(&dir.stat()?, account) {
            return Err(refuse("its folder belongs to somebody else"));
        }
        Ok(dir)
    }

    /// How much is in a project, and which of its files may hold a key.
    /// Blocking.
    pub fn look(&self, account: &Account, root: &Path) -> io::Result<Look> {
        let dir = self.project(account, root)?;
        let mut look = Look {
            whole_git: git(&dir)?,
            ..Look::default()
        };
        let dev = dir.stat()?.dev;
        self.measure(&dir, account, dev, Path::new(""), 0, false, &mut look)?;
        Ok(look)
    }

    #[allow(clippy::too_many_arguments)]
    fn measure(
        &self,
        dir: &Dir,
        account: &Account,
        dev: u64,
        rel: &Path,
        depth: usize,
        made: bool,
        look: &mut Look,
    ) -> io::Result<()> {
        if depth > DEPTH_MAX {
            return Err(refuse("its folders go too deep"));
        }
        for name in dir.entries()? {
            let path = rel.join(&name);
            let stat = dir.stat_at(&name).map_err(|e| at(&path, e))?;
            self.fits(&stat, account, dev, &path)?;
            match stat.kind {
                Kind::Dir => {
                    let made = made || MADE.iter().any(|m| name == *m);
                    let sub = dir.open_dir(&name).map_err(|e| at(&path, e))?;
                    self.measure(&sub, account, dev, &path, depth + 1, made, look)?;
                }
                Kind::File => {
                    look.files += 1;
                    look.bytes += stat.size;
                    if !made && may_hold_a_key(dir, &path, &stat) {
                        if look.key_files.len() < KEY_FILES_MAX {
                            look.key_files.push(show(&path));
                        } else {
                            look.more_key_files = true;
                        }
                    }
                }
                Kind::Symlink | Kind::Other => {}
            }
        }
        Ok(())
    }

    /// Theirs, and on the project's own disk.
    fn fits(&self, stat: &Stat, account: &Account, dev: u64, path: &Path) -> io::Result<()> {
        if stat.dev != dev {
            return Err(refuse(&format!("{} is on another disk", path.display())));
        }
        if !self.owned(stat, account) {
            return Err(refuse(&format!(
                "{} belongs to somebody else",
                path.display()
            )));
        }
        Ok(())
    }

    fn new_home(&self, to: &Account) -> io::Result<Dir> {
        self.home(to)?
            .ok_or_else(|| refuse("the new owner's home folder isn't there"))
    }

    /// Where `root` goes in the new owner's home: a folder of its name, or
    /// with a number after it. Blocking.
    pub fn new_place(&self, to: &Account, root: &Path) -> io::Result<PathBuf> {
        let name = root
            .file_name()
            .and_then(OsStr::to_str)
            .filter(|n| is_plain_name(n))
            .ok_or_else(|| refuse("the folder's name can't be used"))?;
        let home = self.new_home(to)?;
        for n in 1..1000 {
            let name = match n {
                1 => name.to_string(),
                n => format!("{name}-{n}"),
            };
            if home.try_stat_at(OsStr::new(&name))?.is_none() {
                return Ok(std::fs::canonicalize(&to.home)?.join(name));
            }
        }
        Err(refuse("the new owner has too many folders of that name"))
    }

    /// Copy a project and its conversations into a new parcel, compare every
    /// file with the original, and give the parcel to the new owner. On an
    /// error the parcel is gone again. Blocking.
    pub fn pack(
        &self,
        from: &Account,
        to: &Account,
        id: &str,
        way: &Way,
        talks: &Talks,
        rows: &[u8],
        progress: &Progress,
    ) -> io::Result<Packed> {
        self.remove_parcel(to, id)?;
        let packed = self.pack_into(from, to, id, way, talks, rows, progress);
        if packed.is_err() {
            if let Err(e) = self.remove_parcel(to, id) {
                tracing::warn!("a hand-over that didn't finish: its copy is still there: {e}");
            }
        }
        packed
    }

    #[allow(clippy::too_many_arguments)]
    fn pack_into(
        &self,
        from: &Account,
        to: &Account,
        id: &str,
        way: &Way,
        talks: &Talks,
        rows: &[u8],
        progress: &Progress,
    ) -> io::Result<Packed> {
        let source = self.project(from, &way.from_root)?;
        let look = self.look(from, &way.from_root)?;
        let home = self.new_home(to)?;
        progress.total.store(look.bytes, Ordering::Relaxed);
        let free = free_space(home.raw())?;
        if free < look.bytes.saturating_add(look.bytes / 50).saturating_add(SPARE) {
            return Err(refuse("there isn't enough free space on this server"));
        }
        let parcel = home.mkdir(OsStr::new(&parcel_name(id)?), 0o700)?;
        let copy = Copy {
            places: self,
            from,
            to,
            dev: source.stat()?.dev,
            way,
            progress,
        };
        let project = parcel.mkdir(OsStr::new(PROJECT), 0o700)?;
        let mut packed = Packed {
            key_files: look.key_files,
            ..Packed::default()
        };
        copy.tree(&source, &project, Path::new(""), 0, &mut packed)?;
        self.conversations(&copy, &parcel, talks, &mut packed)?;
        let mut file = parcel.create_file(OsStr::new("rows.json"), 0o600)?;
        file.write_all(rows)?;
        copy.give(file.as_raw_fd())?;
        // Written out before it is read back.
        sync_all_of(parcel.raw())?;
        copy.same(&source, &project, Path::new(""))?;
        // Last: from here on the new owner can open it.
        copy.give(parcel.raw())?;
        Ok(packed)
    }

    fn conversations(
        &self,
        copy: &Copy<'_>,
        parcel: &Dir,
        talks: &Talks,
        packed: &mut Packed,
    ) -> io::Result<()> {
        let events = copy.folder(parcel, EVENTS)?;
        let attached = copy.folder(parcel, ATTACHED)?;
        if let Some(cache) = self.own_folder(copy.from, &["data", "chi-cache"])? {
            for id in talks.conversations.iter().filter(|id| is_plain_name(id)) {
                let name = OsString::from(format!("{id}.events.ndjson"));
                if copy.is_theirs(&cache, &name, Kind::File)? {
                    copy.lines(&cache, &events, &name, &copy.way.in_events())?;
                }
            }
        }
        if let Some(all) = self.own_folder(copy.from, &["data", "session-files"])? {
            for id in talks.conversations.iter().filter(|id| is_plain_name(id)) {
                let name = OsStr::new(id);
                if copy.is_theirs(&all, name, Kind::Dir)? {
                    let (from, to) = (all.open_dir(name)?, copy.folder(&attached, id)?);
                    copy.tree(&from, &to, Path::new(ATTACHED), 0, &mut Packed::default())?;
                    copy.same(&from, &to, Path::new(ATTACHED))?;
                }
            }
        }
        let claude = copy.folder(parcel, CLAUDE)?;
        packed.claude = self.claude(copy, &claude, talks)?;
        Ok(())
    }

    /// Claude's own record of each conversation in the project. Claude looks
    /// for them by the folder they were in.
    fn claude(&self, copy: &Copy<'_>, to: &Dir, talks: &Talks) -> io::Result<u64> {
        let Some(home) = self.home(copy.from)? else {
            return Ok(0);
        };
        let mut all = home;
        for name in [".claude", "projects"] {
            match all.try_stat_at(OsStr::new(name))?.map(|s| s.kind) {
                Some(Kind::Dir) => all = all.open_dir(OsStr::new(name))?,
                _ => return Ok(0),
            }
        }
        let (old, new) = (
            claude_folder(&copy.way.from_root),
            claude_folder(&copy.way.to_root),
        );
        let mut count = 0;
        for name in all.entries()? {
            // A folder inside the project has its name with more after it;
            // so has another project of a longer name, which the content
            // tells apart.
            let Some(rest) = name.to_str().and_then(|n| n.strip_prefix(&old)) else {
                continue;
            };
            if !(rest.is_empty() || rest.starts_with('-'))
                || !copy.is_theirs(&all, &name, Kind::Dir)?
            {
                continue;
            }
            let dir = all.open_dir(&name)?;
            let mut made = None;
            for file in dir.entries()? {
                let Some(id) = file.to_str().and_then(|n| n.strip_suffix(".jsonl")) else {
                    continue;
                };
                if !is_plain_name(id)
                    || talks.deleted.iter().any(|d| d == id)
                    || !copy.is_theirs(&dir, &file, Kind::File)?
                    || !copy.was_here(&dir, &file)?
                {
                    continue;
                }
                let into = match &made {
                    Some(dir) => dir,
                    None => made.insert(copy.folder(to, &format!("{new}{rest}"))?),
                };
                copy.lines(&dir, into, &file, &copy.way.in_claude())?;
                // What its helpers wrote.
                let more = OsStr::new(id);
                if copy.is_theirs(&dir, more, Kind::Dir)? {
                    let (from, to) = (dir.open_dir(more)?, copy.folder(into, id)?);
                    copy.tree(&from, &to, Path::new(CLAUDE), 0, &mut Packed::default())?;
                }
                count += 1;
            }
        }
        Ok(count)
    }

    /// Take a parcel away: one that didn't finish, or that was unpacked.
    /// Blocking.
    pub fn remove_parcel(&self, to: &Account, id: &str) -> io::Result<()> {
        let name = parcel_name(id)?;
        let name = OsStr::new(&name);
        let Some(home) = self.home(to)? else {
            return Ok(());
        };
        match home.try_stat_at(name)?.map(|s| s.kind) {
            None => Ok(()),
            Some(Kind::Dir) => {
                let dir = home.open_dir(name)?;
                empty(&dir, dir.stat()?.dev, 0)?;
                home.rmdir(name)
            }
            Some(_) => home.unlink(name),
        }
    }
}

fn parcel_name(id: &str) -> io::Result<String> {
    let plain = !id.is_empty() && id.len() <= 64;
    if !plain || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(refuse("a hand-over without a proper id"));
    }
    Ok(format!("{PARCEL}{id}"))
}

/// Delete everything in `dir`.
pub(super) fn empty(dir: &Dir, dev: u64, depth: usize) -> io::Result<()> {
    if depth > DEPTH_MAX + 8 {
        return Err(refuse("its folders go too deep"));
    }
    for name in dir.entries()? {
        let stat = dir.stat_at(&name)?;
        if stat.kind != Kind::Dir {
            dir.unlink(&name)?;
            continue;
        }
        if stat.dev != dev {
            return Err(refuse("another disk is in the way"));
        }
        empty(&dir.open_dir(&name)?, dev, depth + 1)?;
        dir.rmdir(&name)?;
    }
    Ok(())
}

/// Words of a path, as they stand inside JSON.
fn quoted(path: &Path) -> String {
    let text = serde_json::to_string(&path.to_string_lossy()).unwrap_or_default();
    text.trim_matches('"').to_string()
}

type Swaps = Vec<(Vec<u8>, Vec<u8>)>;

impl Way {
    /// Whole paths in Ikenga's own log.
    fn in_events(&self) -> Swaps {
        let mut out = Vec::new();
        for (from, to) in [
            (&self.from_root, &self.to_root),
            (&self.from_data, &self.to_data),
        ] {
            let (from, to) = (quoted(from), quoted(to));
            for end in ["\"", "/"] {
                out.push((
                    format!("\"{from}{end}").into_bytes(),
                    format!("\"{to}{end}").into_bytes(),
                ));
            }
        }
        out
    }

    /// Only where Claude notes which folder it was in: what was said stays
    /// word for word.
    fn in_claude(&self) -> Swaps {
        let (from, to) = (quoted(&self.from_root), quoted(&self.to_root));
        let swap = |end: &str| {
            (
                format!("\"cwd\":\"{from}{end}").into_bytes(),
                format!("\"cwd\":\"{to}{end}").into_bytes(),
            )
        };
        vec![swap("\""), swap("/")]
    }
}

fn swapped(line: &[u8], swaps: &Swaps) -> Vec<u8> {
    let mut out = Vec::with_capacity(line.len() + 64);
    let mut i = 0;
    while i < line.len() {
        match swaps.iter().find(|(from, _)| line[i..].starts_with(from)) {
            Some((from, to)) => {
                out.extend_from_slice(to);
                i += from.len();
            }
            None => {
                // Every swap begins with a quote.
                let next = line[i + 1..].iter().position(|b| *b == b'"');
                let end = next.map_or(line.len(), |n| i + 1 + n);
                out.extend_from_slice(&line[i..end]);
                i = end;
            }
        }
    }
    out
}

struct Copy<'a> {
    places: &'a Places,
    from: &'a Account,
    to: &'a Account,
    dev: u64,
    way: &'a Way,
    progress: &'a Progress,
}

impl Copy<'_> {
    fn give(&self, fd: i32) -> io::Result<()> {
        if self.places.owners == Owners::Checked {
            chown_fd(fd, self.to.unix_uid, self.to.unix_gid)?;
        }
        Ok(())
    }

    /// A new folder in the parcel, already the new owner's: the parcel itself
    /// is still shut.
    fn folder(&self, dir: &Dir, name: &str) -> io::Result<Dir> {
        let new = dir.mkdir(OsStr::new(name), 0o700)?;
        self.give(new.raw())?;
        Ok(new)
    }

    fn is_theirs(&self, dir: &Dir, name: &OsStr, kind: Kind) -> io::Result<bool> {
        let stat = dir.try_stat_at(name)?;
        Ok(stat.is_some_and(|s| s.kind == kind && self.places.owned(&s, self.from)))
    }

    fn open(&self, dir: &Dir, name: &OsStr, path: &Path) -> io::Result<(std::fs::File, Stat)> {
        let (file, stat) = dir.open_file(name).map_err(|e| at(path, e))?;
        if stat.kind != Kind::File || !self.places.owned(&stat, self.from) {
            return Err(refuse(&format!("{} changed meanwhile", path.display())));
        }
        Ok((file, stat))
    }

    /// Whoever could run or read it still can; others never.
    fn mode(stat: &Stat) -> u32 {
        stat.mode & 0o700
    }

    fn tree(
        &self,
        from: &Dir,
        to: &Dir,
        rel: &Path,
        depth: usize,
        packed: &mut Packed,
    ) -> io::Result<()> {
        if depth > DEPTH_MAX {
            return Err(refuse("its folders go too deep"));
        }
        let own = from.stat()?;
        for name in from.entries()? {
            self.progress.check()?;
            let path = rel.join(&name);
            let stat = from.stat_at(&name).map_err(|e| at(&path, e))?;
            self.places.fits(&stat, self.from, self.dev, &path)?;
            match stat.kind {
                Kind::Dir => {
                    let sub = from.open_dir(&name).map_err(|e| at(&path, e))?;
                    let new = to.mkdir(&name, 0o700).map_err(|e| at(&path, e))?;
                    self.tree(&sub, &new, &path, depth + 1, packed)?;
                }
                Kind::File => {
                    let (mut file, stat) = self.open(from, &name, &path)?;
                    let mut new = to
                        .create_file(&name, Self::mode(&stat))
                        .map_err(|e| at(&path, e))?;
                    let n = io::copy(&mut file, &mut new).map_err(|e| at(&path, e))?;
                    self.give(new.as_raw_fd())?;
                    set_mtime(new.as_raw_fd(), stat.mtime)?;
                    packed.files += 1;
                    packed.bytes += n;
                    self.progress.bytes.fetch_add(n, Ordering::Relaxed);
                }
                Kind::Symlink => {
                    let target = self.target(from.read_link(&name)?);
                    to.symlink(&target, &name).map_err(|e| at(&path, e))?;
                    self.give(to.open_path(&name)?.0.as_raw_fd())?;
                }
                // A socket or a pipe is nothing without what opened it.
                Kind::Other => {}
            }
        }
        self.give(to.raw())?;
        to.chmod(Self::mode(&own) | 0o300)?;
        set_mtime(to.raw(), own.mtime)
    }

    /// A link into the project by its whole path goes on into the project.
    fn target(&self, target: PathBuf) -> PathBuf {
        match target.strip_prefix(&self.way.from_root) {
            Ok(rest) if rest.as_os_str().is_empty() => self.way.to_root.clone(),
            Ok(rest) => self.way.to_root.join(rest),
            Err(_) => target,
        }
    }

    /// Whether `to` holds exactly what `from` does.
    fn same(&self, from: &Dir, to: &Dir, rel: &Path) -> io::Result<()> {
        let differs = |path: &Path| {
            refuse(&format!(
                "{} is not the same in the copy, so nothing was handed over",
                path.display()
            ))
        };
        let there = |dir: &Dir| -> io::Result<Vec<OsString>> {
            let mut names = dir.entries()?;
            let mut other = Vec::new();
            for n in &names {
                if dir.stat_at(n)?.kind == Kind::Other {
                    other.push(n.clone());
                }
            }
            names.retain(|n| !other.contains(n));
            Ok(names)
        };
        let names = there(from)?;
        if names != there(to)? {
            return Err(differs(rel));
        }
        for name in names {
            self.progress.check()?;
            let path = rel.join(&name);
            let (a, b) = (from.stat_at(&name)?, to.stat_at(&name)?);
            let same = a.kind == b.kind
                && match a.kind {
                    Kind::Dir => {
                        self.same(&from.open_dir(&name)?, &to.open_dir(&name)?, &path)?;
                        true
                    }
                    Kind::File => {
                        Self::mode(&a) == b.mode
                            && a.size == b.size
                            && same_content(from.open_file(&name)?.0, to.open_file(&name)?.0)?
                    }
                    Kind::Symlink => self.target(from.read_link(&name)?) == to.read_link(&name)?,
                    Kind::Other => true,
                };
            if !same {
                return Err(differs(&path));
            }
        }
        Ok(())
    }

    /// A file of lines, with the places in it moved.
    fn lines(&self, from: &Dir, to: &Dir, name: &OsStr, swaps: &Swaps) -> io::Result<()> {
        self.progress.check()?;
        let path = Path::new(name);
        let (file, stat) = self.open(from, name, path)?;
        let new = to.create_file(name, 0o600).map_err(|e| at(path, e))?;
        let mut out = io::BufWriter::new(&new);
        let mut file = BufReader::new(file);
        let mut line = Vec::new();
        while file.read_until(b'\n', &mut line)? > 0 {
            out.write_all(&swapped(&line, swaps))?;
            line.clear();
        }
        out.flush()?;
        drop(out);
        self.give(new.as_raw_fd())?;
        set_mtime(new.as_raw_fd(), stat.mtime)
    }

    /// Whether Claude was in the project's folder in this conversation.
    fn was_here(&self, dir: &Dir, name: &OsStr) -> io::Result<bool> {
        let (file, _) = self.open(dir, name, Path::new(name))?;
        let swaps = self.way.in_claude();
        let mut file = BufReader::new(file);
        let mut line = Vec::new();
        while file.read_until(b'\n', &mut line)? > 0 {
            if has(&line, b"\"cwd\":\"") {
                return Ok(swaps.iter().any(|(from, _)| has(&line, from)));
            }
            line.clear();
        }
        Ok(false)
    }
}

fn has(text: &[u8], what: &[u8]) -> bool {
    text.windows(what.len()).any(|w| w == what)
}

fn same_content(a: std::fs::File, b: std::fs::File) -> io::Result<bool> {
    let (mut a, mut b) = (
        BufReader::with_capacity(1 << 17, a),
        BufReader::with_capacity(1 << 17, b),
    );
    loop {
        let n = {
            let (x, y) = (a.fill_buf()?, b.fill_buf()?);
            let n = x.len().min(y.len());
            if n == 0 {
                return Ok(x.len() == y.len());
            }
            if x[..n] != y[..n] {
                return Ok(false);
            }
            n
        };
        a.consume(n);
        b.consume(n);
    }
}

/// See [`Look::whole_git`].
fn git(dir: &Dir) -> io::Result<Option<bool>> {
    let name = OsStr::new(".git");
    match dir.try_stat_at(name)?.map(|s| s.kind) {
        None => Ok(None),
        Some(Kind::Dir) => {
            let mut at = dir.open_dir(name)?;
            for name in ["objects", "info"] {
                match at.try_stat_at(OsStr::new(name))?.map(|s| s.kind) {
                    Some(Kind::Dir) => at = at.open_dir(OsStr::new(name))?,
                    _ => return Ok(Some(true)),
                }
            }
            // The list of other folders to look for history in.
            let more = at.try_stat_at(OsStr::new("alternates"))?;
            Ok(Some(more.map_or(true, |s| s.size == 0)))
        }
        Some(_) => Ok(Some(false)),
    }
}

/// By its name, or for Git's own settings by a password in an address. It is
/// better to name one too many.
fn may_hold_a_key(dir: &Dir, path: &Path, stat: &Stat) -> bool {
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    if path.ends_with(".git/config") {
        return stat.size <= CONFIG_MAX
            && dir.open_file(OsStr::new("config")).is_ok_and(|(f, _)| {
                let mut text = String::new();
                f.take(CONFIG_MAX).read_to_string(&mut text).is_ok() && has_password(&text)
            });
    }
    if stat.size == 0 || path.components().any(|c| c.as_os_str() == ".git") {
        return false;
    }
    let sample = ["example", "sample", "template", "dist"]
        .iter()
        .any(|s| name.contains(s));
    let env = name == ".env" || name.starts_with(".env.") || name.ends_with(".env");
    let json = name.ends_with(".json");
    (env && !sample)
        || [".npmrc", ".netrc", ".pypirc", "credentials", "id_rsa", "id_ed25519", "id_ecdsa"]
            .contains(&name.as_str())
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]
            .iter()
            .any(|end| name.ends_with(end))
        || (json && (name.starts_with("credentials") || name.starts_with("service-account")))
        || (name.starts_with("secrets.") && !sample)
}

/// `https://name:password@host`.
fn has_password(text: &str) -> bool {
    text.split("://").skip(1).any(|rest| {
        let host = rest.split(['/', '\n', ' ', '"']).next().unwrap_or_default();
        host.rsplit_once('@')
            .is_some_and(|(who, _)| who.contains(':') || who.len() >= 20)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    use crate::executor::PrincipalId;
    use crate::server::operator::test_support::temp_root;

    const ID: &str = "0193-made-up";

    struct Desk {
        _tmp: tempfile::TempDir,
        places: Places,
        tobi: Account,
        nkem: Account,
        site: PathBuf,
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(path: impl AsRef<Path>) -> String {
        fs::read_to_string(path).unwrap()
    }

    impl Desk {
        fn new() -> Self {
            let (tmp, root) = temp_root();
            let account = |name: &str, uid: u32| {
                let id = PrincipalId::new_v7();
                fs::create_dir_all(root.principal_home(id)).unwrap();
                fs::create_dir_all(root.principal_data(id)).unwrap();
                Account {
                    principal_id: id,
                    username: name.into(),
                    password_phc: None,
                    unix_name: format!("ik-{name}"),
                    unix_uid: uid,
                    unix_gid: uid,
                    home: fs::canonicalize(root.principal_home(id)).unwrap(),
                    shell: "/bin/sh".into(),
                    is_admin: false,
                    session_epoch: 1,
                    adopted: false,
                    disabled_at: None,
                    created_at: 1,
                    updated_at: 1,
                    password_changed_at: None,
                }
            };
            let (tobi, nkem) = (account("tobi", 3_900_000_001), account("nkem", 3_900_000_002));
            let site = tobi.home.join("work/site");
            write(&site.join("index.html"), "<h1>Hi</h1>");
            write(&site.join("src/deep/run.sh"), "#!/bin/sh\n");
            fs::set_permissions(
                site.join("src/deep/run.sh"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            write(&site.join(".git/HEAD"), "ref: refs/heads/main\n");
            write(&site.join("empty.txt"), "");
            symlink("index.html", site.join("home.html")).unwrap();
            symlink(site.join("src"), site.join("whole")).unwrap();
            symlink("/etc/hostname", site.join("outside")).unwrap();
            let places = Places {
                root,
                given_keys: tmp.path().join("given"),
                owners: Owners::Any,
            };
            Self {
                _tmp: tmp,
                places,
                tobi,
                nkem,
                site,
            }
        }

        fn way(&self) -> Way {
            let data = |a: &Account| {
                fs::canonicalize(self.places.root.principal_data(a.principal_id)).unwrap()
            };
            Way {
                from_root: self.site.clone(),
                from_data: data(&self.tobi),
                to_root: self.places.new_place(&self.nkem, &self.site).unwrap(),
                to_data: data(&self.nkem),
            }
        }

        fn pack(&self, talks: &Talks) -> io::Result<Packed> {
            let (way, progress) = (self.way(), Progress::default());
            self.places
                .pack(&self.tobi, &self.nkem, ID, &way, talks, b"{}", &progress)
        }

        fn parcel(&self) -> PathBuf {
            self.nkem.home.join(format!("{PARCEL}{ID}"))
        }
    }

    #[test]
    fn a_project_arrives_whole_and_the_original_stays_as_it_was() {
        let d = Desk::new();
        let before = fs::metadata(d.site.join("index.html")).unwrap();
        let packed = d.pack(&Talks::default()).unwrap();
        assert_eq!((packed.files, packed.claude), (4, 0));
        let new = d.parcel().join(PROJECT);
        assert_eq!(read(new.join("index.html")), "<h1>Hi</h1>");
        assert_eq!(read(new.join(".git/HEAD")), "ref: refs/heads/main\n");
        assert_eq!(read(new.join("empty.txt")), "");
        assert_eq!(read(d.parcel().join("rows.json")), "{}");
        let run = fs::metadata(new.join("src/deep/run.sh")).unwrap();
        assert_eq!(run.mode() & 0o777, 0o700);
        let copied = fs::metadata(new.join("index.html")).unwrap();
        assert_eq!(copied.mode() & 0o777, 0o600);
        assert_eq!(copied.mtime(), before.mtime());
        assert_eq!(fs::metadata(d.parcel()).unwrap().mode() & 0o777, 0o700);
        // A link inside the project goes on inside it; any other stays as is.
        let link = |n: &str| fs::read_link(new.join(n)).unwrap();
        assert_eq!(link("home.html"), Path::new("index.html"));
        assert_eq!(link("whole"), d.nkem.home.join("site/src"));
        assert_eq!(link("outside"), Path::new("/etc/hostname"));
        assert_eq!(read(d.site.join("index.html")), "<h1>Hi</h1>");
        let after = fs::metadata(d.site.join("index.html")).unwrap();
        assert_eq!((after.ino(), after.mode()), (before.ino(), before.mode()));

        // Again over what is there, and away.
        d.pack(&Talks::default()).unwrap();
        d.places.remove_parcel(&d.nkem, ID).unwrap();
        d.places.remove_parcel(&d.nkem, ID).unwrap();
        assert!(!d.parcel().exists());
        assert!(d.site.join("index.html").exists());
    }

    #[test]
    fn a_copy_that_is_cut_short_leaves_nothing() {
        let d = Desk::new();
        let progress = Progress::default();
        progress.stop.store(true, Ordering::Relaxed);
        let (way, talks) = (d.way(), Talks::default());
        let got = d
            .places
            .pack(&d.tobi, &d.nkem, ID, &way, &talks, b"{}", &progress);
        assert!(got.is_err());
        assert_eq!(fs::read_dir(&d.nkem.home).unwrap().count(), 0);
    }

    #[test]
    fn a_copy_that_differs_is_found() {
        let d = Desk::new();
        d.pack(&Talks::default()).unwrap();
        let (way, progress) = (d.way(), Progress::default());
        let (from, to) = (
            Dir::open_no_symlinks(&d.site).unwrap(),
            Dir::open_no_symlinks(&d.parcel().join(PROJECT)).unwrap(),
        );
        let copy = Copy {
            places: &d.places,
            from: &d.tobi,
            to: &d.nkem,
            dev: from.stat().unwrap().dev,
            way: &way,
            progress: &progress,
        };
        let same = || copy.same(&from, &to, Path::new(""));
        same().unwrap();
        let new = d.parcel().join(PROJECT);
        // The same size, one letter off.
        write(&new.join("index.html"), "<h1>Ho</h1>");
        assert!(same().unwrap_err().to_string().starts_with("index.html"));
        write(&new.join("index.html"), "<h1>Hi</h1>");
        same().unwrap();
        fs::remove_file(new.join("src/deep/run.sh")).unwrap();
        assert!(same().unwrap_err().to_string().starts_with("src/deep"));
        write(&d.site.join("src/deep/run.sh"), "#!/bin/sh\n");
        write(&new.join("src/deep/run.sh"), "#!/bin/sh\n");
        write(&new.join("more.txt"), "");
        assert!(same().is_err());
    }

    #[test]
    fn only_a_folder_of_theirs_in_their_home_can_go() {
        let d = Desk::new();
        let look = |p: &Path| d.places.look(&d.tobi, p).map(|_| ()).map_err(|e| e.to_string());
        look(&d.site).unwrap();
        for bad in [
            d.tobi.home.clone(),
            d.nkem.home.clone(),
            PathBuf::from("/etc"),
            d.tobi.home.join("work/../../x"),
            d.tobi.home.join("none"),
        ] {
            look(&bad).unwrap_err();
        }
        write(&d.tobi.home.join(".claude/projects/x/a"), "a");
        assert!(look(&d.tobi.home.join(".claude/projects")).is_err());
        symlink(&d.nkem.home, d.tobi.home.join("link")).unwrap();
        assert!(look(&d.tobi.home.join("link")).is_err());
    }

    #[test]
    fn a_look_names_files_that_may_hold_a_key() {
        let d = Desk::new();
        for (path, text) in [
            (".env", "A=1"),
            (".env.example", "A="),
            ("api/.env.local", "A=1"),
            ("node_modules/x/.env", "A=1"),
            ("certs/server.pem", "x"),
            ("service-account-prod.json", "{}"),
            ("credentials.json", ""),
            ("package.json", "{}"),
        ] {
            write(&d.site.join(path), text);
        }
        let got = d.places.look(&d.tobi, &d.site).unwrap();
        assert_eq!(
            got.key_files,
            [
                ".env",
                "api/.env.local",
                "certs/server.pem",
                "service-account-prod.json"
            ]
        );
        assert_eq!((got.files, got.whole_git), (12, Some(true)));
        let config = d.site.join(".git/config");
        write(&config, "url = https://github.com/acme/site.git\nemail = a@b.co");
        assert_eq!(d.places.look(&d.tobi, &d.site).unwrap().key_files.len(), 4);
        write(&config, "url = https://tobi:made-up@github.com/acme/site.git");
        let got = d.places.look(&d.tobi, &d.site).unwrap();
        assert!(got.key_files.contains(&".git/config".to_string()));
        // History in another folder doesn't come with it.
        write(&d.site.join(".git/objects/info/alternates"), "/srv/other\n");
        let got = d.places.look(&d.tobi, &d.site).unwrap();
        assert_eq!(got.whole_git, Some(false));
    }

    #[test]
    fn conversations_come_along_and_say_the_new_place() {
        let d = Desk::new();
        let way = d.way();
        let (old, new) = (show(&d.site), show(&way.to_root));
        let claude = d.tobi.home.join(".claude/projects");
        let here = claude.join(claude_folder(&d.site));
        let line = |cwd: &str| {
            format!(
                "{{\"type\":\"summary\"}}\n{{\"cwd\":\"{cwd}\",\"text\":\"see {cwd}/a and \\\"cwd\\\":\\\"{cwd}\\\"\"}}\n"
            )
        };
        write(&here.join("one.jsonl"), &line(&old));
        write(&here.join("one/helper.jsonl"), "helper");
        write(&here.join("gone.jsonl"), &line(&old));
        // The same folder name for Claude, another project.
        write(&here.join("other.jsonl"), &line(&old.replace("/site", "-site")));
        let deeper = claude.join(format!("{}-api", claude_folder(&d.site)));
        write(&deeper.join("two.jsonl"), &line(&format!("{old}/api")));
        write(&deeper.join("three.jsonl"), &line(&format!("{old}-api")));

        let log = format!(
            "{{\"epoch\":\"e\"}}\n{{\"path\":\"{old}/a.txt\",\"cwd\":\"{old}\",\"file\":\"{}/session-files/c1/f/x.png\",\"near\":\"{old}2\"}}\n",
            show(&way.from_data)
        );
        write(&way.from_data.join("chi-cache/c1.events.ndjson"), &log);
        write(&way.from_data.join("chi-cache/c9.events.ndjson"), &log);
        write(&way.from_data.join("session-files/c1/f/x.png"), "picture");

        let talks = Talks {
            conversations: vec!["c1".into(), "none".into(), "../c9".into()],
            deleted: vec!["gone".into()],
        };
        let packed = d.pack(&talks).unwrap();
        assert_eq!(packed.claude, 2);
        let into = d.parcel().join(CLAUDE).join(claude_folder(&way.to_root));
        let one = read(into.join("one.jsonl"));
        assert!(one.contains(&format!("\"cwd\":\"{new}\"")), "{one}");
        assert!(one.contains(&format!("see {old}/a and \\\"cwd\\\":\\\"{old}")), "{one}");
        assert_eq!(read(into.join("one/helper.jsonl")), "helper");
        assert_eq!(fs::read_dir(&into).unwrap().count(), 2);
        let two = read(
            d.parcel()
                .join(CLAUDE)
                .join(format!("{}-api", claude_folder(&way.to_root)))
                .join("two.jsonl"),
        );
        assert!(two.contains(&format!("\"cwd\":\"{new}/api\"")), "{two}");

        let events = read(d.parcel().join(EVENTS).join("c1.events.ndjson"));
        let data = show(&way.to_data);
        assert_eq!(
            events,
            format!(
                "{{\"epoch\":\"e\"}}\n{{\"path\":\"{new}/a.txt\",\"cwd\":\"{new}\",\"file\":\"{data}/session-files/c1/f/x.png\",\"near\":\"{old}2\"}}\n"
            )
        );
        assert_eq!(fs::read_dir(d.parcel().join(EVENTS)).unwrap().count(), 1);
        assert_eq!(read(d.parcel().join(ATTACHED).join("c1/f/x.png")), "picture");
        assert_eq!(read(way.from_data.join("chi-cache/c1.events.ndjson")), log);
    }

    #[test]
    fn a_name_that_is_taken_gets_a_number() {
        let d = Desk::new();
        let place = || d.places.new_place(&d.nkem, &d.site).unwrap();
        assert_eq!(place(), d.nkem.home.join("site"));
        fs::create_dir(d.nkem.home.join("site")).unwrap();
        symlink("/nowhere", d.nkem.home.join("site-2")).unwrap();
        assert_eq!(place(), d.nkem.home.join("site-3"));
    }

    #[test]
    fn a_password_in_an_address_is_seen() {
        assert!(has_password("url = https://x:y@host/a.git"));
        assert!(has_password("https://ghp_madeupmadeupmadeup1@github.com/a"));
        for ok in [
            "https://github.com/a@b:c",
            "git@github.com:a/b.git",
            "https://tobi@host/a",
            "",
        ] {
            assert!(!has_password(ok), "{ok}");
        }
    }
}
