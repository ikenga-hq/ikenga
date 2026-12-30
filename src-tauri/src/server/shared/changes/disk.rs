//! Files on disk, read and replaced without following a link and without
//! losing a write that lands in between.

use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::git::is_git_name;
use super::super::win_path;
use super::hex;

/// Contents up to here are fingerprinted by what they say; larger files by
/// size, time and identity.
pub const HASH_MAX: u64 = 4 * 1024 * 1024;

/// What is at a path. A link is never followed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Node {
    Missing,
    File {
        exec: bool,
        size: u64,
        /// Contents (up to [`HASH_MAX`]), else size, time and identity.
        print: String,
    },
    Link(Vec<u8>),
    /// A directory, socket, FIFO, ...
    Other,
}

impl Node {
    pub fn print(&self) -> String {
        match self {
            Node::Missing => "-".into(),
            Node::File { exec, print, .. } => format!("f{}{print}", *exec as u8),
            Node::Link(t) => format!("l{}", hex(Sha256::digest(t))),
            Node::Other => "o".into(),
        }
    }
}

/// What a file on Windows has beside its contents and loses when it is deleted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Own {
    pub attributes: u32,
    /// What Windows wrote on it when it came from the internet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark: Option<String>,
    /// Who may open it (a security descriptor), where that isn't only what its folder says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<Vec<u32>>,
}

impl Own {
    pub fn of(path: &Path) -> Option<Own> {
        #[cfg(windows)]
        return Own::read(path);
        #[cfg(not(windows))]
        {
            let _ = path;
            None
        }
    }
}

/// What to put at a path.
// Windows doesn’t know what may be run and makes no links; `own` is for Windows alone.
#[allow(dead_code)]
pub enum New {
    Nothing,
    Bytes {
        bytes: Vec<u8>,
        exec: bool,
    },
    /// From a saved copy; streamed.
    CopyOf {
        file: PathBuf,
        exec: bool,
        /// Put on the file when it has to be made anew.
        own: Option<Own>,
    },
    Link(Vec<u8>),
}

#[derive(Debug)]
pub enum SwapErr {
    /// Not what was expected. Whatever is there now was left there.
    Changed,
    /// The same, and what was moved aside could not go back: something new is
    /// there already. It is at this path, beside the file.
    #[cfg_attr(windows, allow(dead_code))]
    Overtaken(PathBuf),
    /// It broke off in the middle of the file. Only on Windows, where a file is
    /// changed and not replaced. What it was is in the saved copy.
    #[cfg_attr(not(windows), allow(dead_code))]
    Half(io::Error),
    Io(io::Error),
}

impl From<io::Error> for SwapErr {
    fn from(e: io::Error) -> Self {
        SwapErr::Io(e)
    }
}

/// `root/rel`, refused unless every step stays in the project: relative, no
/// `..`, nothing inside a `.git`, and no parent that is a link or not a
/// directory. Missing parents are fine.
pub fn inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel);
    if rel.is_empty() || rel.contains('\0') || rel.ends_with('/') {
        return Err("not a file in this project".into());
    }
    let mut at = root.to_path_buf();
    let steps: Vec<_> = p.components().collect();
    for (i, c) in steps.iter().enumerate() {
        let Component::Normal(name) = c else {
            return Err("not a file in this project".into());
        };
        if is_git_name(name) {
            return Err("git's own files can't be changed here".into());
        }
        if cfg!(windows) && !win_path::is_name(&name.to_string_lossy()) {
            return Err(format!(
                "Windows has no file named `{}`",
                name.to_string_lossy()
            ));
        }
        at.push(name);
        if i + 1 < steps.len() {
            match std::fs::symlink_metadata(&at) {
                Ok(m) if m.is_dir() => {}
                Ok(m) if m.file_type().is_symlink() => {
                    return Err(format!("`{}` is a link", at.display()))
                }
                Ok(_) => return Err(format!("`{}` is not a folder", at.display())),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("{}: {e}", at.display())),
            }
        }
    }
    Ok(at)
}

/// Open a regular file without following a link or waiting on a FIFO.
pub fn open(path: &Path) -> io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let f = o.open(path)?;
    if !f.metadata()?.is_file() {
        return Err(io::Error::other("not a regular file"));
    }
    Ok(f)
}

fn is_exec(m: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        m.permissions().mode() & 0o100 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = m;
        false
    }
}

pub fn stat_print(m: &std::fs::Metadata) -> String {
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(m);
    #[cfg(windows)]
    let ino = std::os::windows::fs::MetadataExt::creation_time(m);
    format!("s{}-{mtime}-{ino}", m.len())
}

pub fn link_target(path: &Path) -> io::Result<Vec<u8>> {
    let t = std::fs::read_link(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt as _;
        Ok(t.into_os_string().into_vec())
    }
    // As git keeps it.
    #[cfg(not(unix))]
    Ok(t.to_string_lossy().replace('\\', "/").into_bytes())
}

/// Another program has the file open and lets nobody else read it, as only Windows allows.
pub fn is_held(e: &io::Error) -> bool {
    // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
    cfg!(windows) && matches!(e.raw_os_error(), Some(32 | 33))
}

/// Another program can hold a file for a moment on Windows, a scanner above all.
pub fn patient(mut f: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    let mut tries = 0;
    loop {
        match f() {
            Err(e) if cfg!(windows) && (is_held(&e) || e.raw_os_error() == Some(5)) && tries < 40 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            done => return done,
        }
    }
}

/// What is at `path`, with its contents when they are at most `keep` bytes.
pub fn read(path: &Path, keep: u64) -> io::Result<(Node, Option<Vec<u8>>)> {
    let m = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        // A parent that is a file: nothing can be at this path.
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(20) => {
            return Ok((Node::Missing, None))
        }
        Err(e) => return Err(e),
    };
    if m.file_type().is_symlink() {
        return Ok((Node::Link(link_target(path)?), None));
    }
    if !m.is_file() {
        return Ok((Node::Other, None));
    }
    let mut f = match open(path) {
        Ok(f) => f,
        // Gone since the look above.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((Node::Missing, None)),
        Err(e) => return Err(e),
    };
    let m = f.metadata()?;
    let exec = is_exec(&m);
    if m.len() > HASH_MAX {
        let node = Node::File {
            exec,
            size: m.len(),
            print: stat_print(&m),
        };
        return Ok((node, None));
    }
    let mut bytes = Vec::with_capacity(m.len() as usize);
    (&mut f).take(HASH_MAX + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > HASH_MAX {
        return Err(io::Error::other("the file grew while it was read"));
    }
    let node = Node::File {
        exec,
        size: bytes.len() as u64,
        print: hex(Sha256::digest(&bytes)),
    };
    let keep = bytes.len() as u64 <= keep;
    Ok((node, keep.then_some(bytes)))
}

/// Sha-256 of a file's contents, whatever its size.
pub fn full_hash(path: &Path) -> io::Result<String> {
    let mut h = Sha256::new();
    io::copy(&mut open(path)?, &mut h)?;
    Ok(hex(h.finalize()))
}

/// Copy a file's contents to a new private file, flushed to disk. Returns
/// their hash.
pub fn copy_out(from: &Path, to: &Path) -> io::Result<String> {
    struct Tee<'a>(&'a mut std::fs::File, Sha256);
    impl Write for Tee<'_> {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            let n = self.0.write(b)?;
            self.1.update(&b[..n]);
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()
        }
    }
    let mut src = open(from)?;
    let mut dst = private_file(to)?;
    let mut tee = Tee(&mut dst, Sha256::new());
    io::copy(&mut src, &mut tee)?;
    let hash = hex(tee.1.finalize());
    dst.sync_all()?;
    Ok(hash)
}

pub fn private_file(path: &Path) -> io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.mode(0o600);
    }
    o.open(path)
}

pub(super) fn beside(path: &Path, what: &str) -> io::Result<PathBuf> {
    let dir = path.parent().ok_or_else(|| io::Error::other("no folder"))?;
    // Short: a long file name plus a suffix could pass the 255-byte limit.
    Ok(dir.join(format!(".ikenga-{what}-{}", uuid::Uuid::new_v4().simple())))
}

/// Put `from` at `to` only if nothing is there.
#[cfg(not(windows))]
fn place(from: &Path, to: &Path) -> io::Result<()> {
    match std::fs::hard_link(from, to) {
        Ok(()) => std::fs::remove_file(from),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(e),
        // A file system without hard links.
        Err(_) => match std::fs::symlink_metadata(to) {
            Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
            Err(_) => std::fs::rename(from, to),
        },
    }
}

#[cfg(not(windows))]
fn same(path: &Path, expect: &Node, full: Option<&str>) -> io::Result<bool> {
    let (now, _) = read(path, 0)?;
    Ok(match (&now, expect, full) {
        // Large: by contents, from the copy that was just taken. Its time and
        // identity may have moved with the rename.
        (
            Node::File { exec, size, .. },
            Node::File {
                exec: e, size: s, ..
            },
            Some(hash),
        ) if *s > HASH_MAX => exec == e && size == s && full_hash(path)? == hash,
        _ => now == *expect,
    })
}

/// What a revert is told in the tests when it comes to a step: nothing, or that it fails there.
#[cfg(test)]
pub mod troubles {
    use std::cell::{Cell, RefCell};

    thread_local! {
        /// Steps to go until it fails, and whether everything fails from then on.
        static PLAN: Cell<Option<(usize, bool)>> = const { Cell::new(None) };
        static SEEN: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn plan(at: Option<(usize, bool)>) -> Vec<&'static str> {
        PLAN.set(at);
        SEEN.take()
    }

    pub fn at(step: &'static str) -> std::io::Result<()> {
        SEEN.with_borrow_mut(|s| s.push(step));
        match PLAN.get() {
            Some((0, on)) => {
                PLAN.set(on.then_some((0, true)));
                Err(std::io::Error::other(format!("trouble at: {step}")))
            }
            Some((n, on)) => {
                PLAN.set(Some((n - 1, on)));
                Ok(())
            }
            None => Ok(()),
        }
    }
}

/// A step of a revert at which the tests can make it fail.
pub(super) fn trouble(step: &'static str) -> io::Result<()> {
    #[cfg(test)]
    troubles::at(step)?;
    let _ = step;
    Ok(())
}

#[cfg(all(test, unix))]
type Then = Box<dyn FnOnce(&Path)>;
#[cfg(all(test, unix))]
thread_local! {
    /// Run on this thread's next swap, once the old file is out of the way.
    pub static AFTER_ASIDE: std::cell::RefCell<Option<Then>> = const { std::cell::RefCell::new(None) };
}

/// The same on Windows: see [`super::held`].
#[cfg(windows)]
pub fn swap(path: &Path, expect: &Node, full: Option<&str>, new: &New) -> Result<(), SwapErr> {
    let until = std::time::Instant::now() + super::held::PATIENCE;
    super::held::hold(path, expect, full, new, until)?.put(new)
}

/// Replace what is at `path`, only if it is `expect` (`full`: the hash of a
/// large file's contents).
///
/// The old file is moved aside first and compared there, so a write that lands
/// after the check is noticed and put back, never overwritten. The new one is
/// placed only where nothing is.
#[cfg(not(windows))]
pub fn swap(path: &Path, expect: &Node, full: Option<&str>, new: &New) -> Result<(), SwapErr> {
    let mode = std::fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.permissions());
    if !matches!(new, New::Nothing) {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
    }
    let ready = prepare(path, new, mode)?;
    let drop_ready = || {
        if let Some(r) = &ready {
            let _ = std::fs::remove_file(r);
        }
    };
    let mut aside = None;
    if *expect == Node::Missing {
        if std::fs::symlink_metadata(path).is_ok() {
            drop_ready();
            return Err(SwapErr::Changed);
        }
    } else {
        let to = beside(path, "aside")?;
        if let Err(e) = std::fs::rename(path, &to) {
            drop_ready();
            return Err(if e.kind() == io::ErrorKind::NotFound {
                SwapErr::Changed
            } else {
                e.into()
            });
        }
        #[cfg(test)]
        AFTER_ASIDE.with(|f| {
            if let Some(f) = f.borrow_mut().take() {
                f(path);
            }
        });
        let matches = same(&to, expect, full);
        if !matches!(matches, Ok(true)) {
            drop_ready();
            return Err(match (place(&to, path), matches) {
                // What is there now is newer than what we hold. Neither goes.
                (Err(_), _) => SwapErr::Overtaken(to),
                (_, Err(e)) => e.into(),
                _ => SwapErr::Changed,
            });
        }
        aside = Some(to);
    }
    if let Some(r) = &ready {
        if let Err(e) = place(r, path) {
            drop_ready();
            if let Some(a) = aside {
                if place(&a, path).is_err() {
                    return Err(SwapErr::Overtaken(a));
                }
            }
            return Err(if e.kind() == io::ErrorKind::AlreadyExists {
                SwapErr::Changed
            } else {
                e.into()
            });
        }
    }
    if let Some(a) = aside {
        std::fs::remove_file(a)?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn prepare(
    path: &Path,
    new: &New,
    mode: Option<std::fs::Permissions>,
) -> io::Result<Option<PathBuf>> {
    let tmp = beside(path, "new")?;
    let exec = match new {
        New::Nothing => return Ok(None),
        New::Link(target) => {
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt as _;
                std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(target), &tmp)?;
                return Ok(Some(tmp));
            }
            #[cfg(not(unix))]
            {
                let _ = target;
                return Err(io::Error::other("links can't be restored here"));
            }
        }
        New::Bytes { exec, .. } | New::CopyOf { exec, .. } => *exec,
    };
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.mode(if exec { 0o777 } else { 0o666 });
    }
    let mut f = o.open(&tmp)?;
    let filled = (|| {
        match new {
            New::Bytes { bytes, .. } => f.write_all(bytes)?,
            New::CopyOf { file, .. } => {
                io::copy(&mut open(file)?, &mut f)?;
            }
            _ => {}
        }
        #[cfg(unix)]
        if let Some(mut p) = mode {
            use std::os::unix::fs::PermissionsExt as _;
            let m = p.mode() & !0o111;
            // Whoever may read it may run it, as `chmod +x` does.
            p.set_mode(if exec { m | ((m & 0o444) >> 2) } else { m });
            f.set_permissions(p)?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        f.sync_all()
    })();
    if let Err(e) = filled {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(Some(tmp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_spelling_of_gits_own_folder_is_inside() {
        let root = tempfile::tempdir().unwrap();
        for name in [
            ".git",
            ".GIT",
            ".git.",
            ".git ",
            ".git::$INDEX_ALLOCATION",
            "GIT~1",
            ".g\u{200c}it",
        ] {
            for rel in [
                name.to_string(),
                format!("{name}/config"),
                format!("a/{name}/x"),
            ] {
                assert!(inside(root.path(), &rel).is_err(), "{rel}");
            }
        }
        for rel in [
            ".gitignore",
            ".github/x.yml",
            "a.git/x",
            "git~x",
            "docs/git",
        ] {
            assert!(inside(root.path(), rel).is_ok(), "{rel}");
        }
    }
}
