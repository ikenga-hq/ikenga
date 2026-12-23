//! Save over a file only if it is still what the person was shown.
//!
//! Comparing and then writing leaves a moment in which another program's write
//! is lost unseen. Here the two are one step where the system allows it:
//!
//! * Linux, macOS: the new file is written beside the old one and the two trade
//!   names at once. What was there is compared *after* that, when nobody can
//!   change it under its name any more, and goes back if it isn't what was
//!   shown. At no moment is the file missing or half written.
//! * Windows, and where names can't be traded (a network drive, a folder that
//!   can't be written to): into the file itself. On Windows it is first held so
//!   that no one else can write; if another program already has it open for
//!   writing, and elsewhere, a moment between the look and the write remains.
//!   So does this: a file with other names (hard links), another owner, or
//!   attributes a new file wouldn't have keeps them, because it stays that file.

use std::collections::BTreeSet;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::rename_new::rename_new;

/// How [`save`] names "there was no file".
pub const NOTHING: &str = "-";

/// What a file says, as [`save`] compares it.
pub fn print(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum Saved {
    Saved {
        print: String,
    },
    /// Something else is there now. It was left as it is.
    Changed,
    /// The file is gone. Nothing was written.
    Missing,
}

/// Write `bytes` to `path` if what is there has the print `expect`. `path` is
/// where a link leads to, not the link.
pub fn save(path: &Path, bytes: &[u8], expect: &str) -> io::Result<Saved> {
    // Two of ours at once would only get in each other's way.
    let _one = Turn::take(path);
    let saved = || Saved::Saved {
        print: print(bytes),
    };
    if expect == NOTHING {
        let new = write_beside(path, bytes)?;
        return match rename_new(&new, path) {
            Ok(()) => Ok(saved()),
            Err(e) => {
                let _ = std::fs::remove_file(&new);
                match e.kind() {
                    io::ErrorKind::AlreadyExists => Ok(Saved::Changed),
                    _ => Err(e),
                }
            }
        };
    }
    let meta = match std::fs::metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Saved::Missing),
        m => m?,
    };
    if !meta.is_file() {
        return Err(io::Error::other("not a file"));
    }
    // Before anything is touched. The look that counts comes after the trade.
    match read(path) {
        Ok(b) if print(&b) == expect => {}
        Ok(_) => return Ok(Saved::Changed),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Saved::Missing),
        Err(e) => return Err(e),
    }
    #[cfg(test)]
    seams::run(&seams::BEFORE_TRADE, path);
    if let Some(new) = stand_in(path, &meta, bytes) {
        match trade(&new, path) {
            Ok(()) => return settle(&new, path, bytes, expect),
            Err(e) => {
                let _ = std::fs::remove_file(&new);
                if e.kind() == io::ErrorKind::NotFound {
                    return Ok(Saved::Missing);
                }
                // Not possible here.
            }
        }
    }
    into(path, bytes, expect)
}

/// Holds the one save there may be of a file at a time, in this process.
struct Turn(PathBuf);

static BUSY: (Mutex<BTreeSet<PathBuf>>, Condvar) = (Mutex::new(BTreeSet::new()), Condvar::new());

impl Turn {
    fn take(path: &Path) -> Self {
        let busy = BUSY.0.lock().unwrap_or_else(|e| e.into_inner());
        BUSY.1
            .wait_while(busy, |b| b.contains(path))
            .unwrap_or_else(|e| e.into_inner())
            .insert(path.to_path_buf());
        Turn(path.to_path_buf())
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        BUSY.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
        BUSY.1.notify_all();
    }
}

/// After the trade: `old` holds what was at `path`.
fn settle(old: &Path, path: &Path, bytes: &[u8], expect: &str) -> io::Result<Saved> {
    #[cfg(test)]
    seams::run(&seams::AFTER_TRADE, path);
    let was = read(old);
    if matches!(&was, Ok(b) if print(b) == expect) {
        std::fs::remove_file(old)?;
        sync_folder(path);
        return Ok(Saved::Saved {
            print: print(bytes),
        });
    }
    // Not what was shown, or it can't be told: it goes back.
    trade(old, path)?;
    // And what comes away is ours, unless someone wrote meanwhile. Then that is
    // the newest, and what it replaced is kept beside it.
    if !matches!(read(old), Ok(b) if b == bytes) {
        trade(old, path)?;
        return Err(io::Error::other(format!(
            "it changed twice while it was saved. Nothing of yours was written; the version before the last is in {}",
            old.display()
        )));
    }
    let _ = std::fs::remove_file(old);
    was.map(|_| Saved::Changed)
}

fn read(path: &Path) -> io::Result<Vec<u8>> {
    std::fs::read(path)
}

/// Best effort: the names are written down, not only the contents.
fn sync_folder(path: &Path) {
    #[cfg(unix)]
    if let Some(Ok(dir)) = path.parent().map(std::fs::File::open) {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn beside(path: &Path) -> io::Result<PathBuf> {
    let dir = path.parent().ok_or_else(|| io::Error::other("no folder"))?;
    // Short: a long name with something added could pass the 255-byte limit.
    Ok(dir.join(format!(".ikenga-save-{}", uuid::Uuid::new_v4().simple())))
}

fn write_beside(path: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
    let new = beside(path)?;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&new)?;
    fill(&mut f, bytes).inspect_err(|_| {
        let _ = std::fs::remove_file(&new);
    })?;
    Ok(new)
}

fn fill(f: &mut std::fs::File, bytes: &[u8]) -> io::Result<()> {
    f.write_all(bytes)?;
    f.sync_all()
}

/// A file with `bytes` that can take the place of the one at `path` with
/// nobody the wiser, or `None` when it would differ in more than its contents.
#[cfg(unix)]
fn stand_in(path: &Path, meta: &std::fs::Metadata, bytes: &[u8]) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt as _;
    if meta.nlink() != 1 || !may_write(path) {
        return None;
    }
    let new = beside(path).ok()?;
    let made = (|| -> io::Result<bool> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&new)?;
        let mine = f.metadata()?;
        if (mine.uid(), mine.gid()) != (meta.uid(), meta.gid()) || !like(path, &new)? {
            return Ok(false);
        }
        fill(&mut f, bytes)?;
        // Last: a file may be one its owner can't write to.
        f.set_permissions(meta.permissions())?;
        Ok(true)
    })();
    if matches!(made, Ok(true)) {
        return Some(new);
    }
    let _ = std::fs::remove_file(&new);
    None
}

#[cfg(not(unix))]
fn stand_in(_: &Path, _: &std::fs::Metadata, _: &[u8]) -> Option<PathBuf> {
    None
}

/// Trading names asks only the folder. A file that is read-only stays so.
#[cfg(unix)]
fn may_write(path: &Path) -> bool {
    std::fs::OpenOptions::new().write(true).open(path).is_ok()
}

/// Give `new` the access lists and attributes of `old`. `false`: it can't have them.
#[cfg(target_os = "macos")]
fn like(old: &Path, new: &Path) -> io::Result<bool> {
    let (old, new) = (c_path(old)?, c_path(new)?);
    // SAFETY: both are NUL-terminated and outlive the call; no state is passed.
    let done = unsafe {
        libc::copyfile(
            old.as_ptr(),
            new.as_ptr(),
            std::ptr::null_mut(),
            libc::COPYFILE_ACL | libc::COPYFILE_XATTR,
        )
    };
    Ok(done == 0)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn like(old: &Path, new: &Path) -> io::Result<bool> {
    // Access lists are among these, and a new file can get one from its folder
    // that lets in other people than this file's own does. So what each says
    // counts, not only that it is there.
    Ok(attributes(old)? == attributes(new)?)
}

/// Every attribute of `p` with its value, in the order of their names.
#[cfg(all(unix, not(target_os = "macos")))]
fn attributes(p: &Path) -> io::Result<std::collections::BTreeMap<Vec<u8>, Vec<u8>>> {
    let p = c_path(p)?;
    // Asked for its size first, and an error if it grew since.
    let read = |ask: &dyn Fn(*mut libc::c_void, usize) -> isize| -> io::Result<Vec<u8>> {
        let n = ask(std::ptr::null_mut(), 0);
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut b = vec![0u8; n as usize];
        if n > 0 {
            let n = ask(b.as_mut_ptr().cast(), b.len());
            if n < 0 {
                return Err(io::Error::last_os_error());
            }
            b.truncate(n as usize);
        }
        Ok(b)
    };
    // SAFETY: `p` is NUL-terminated, and the buffer is as long as said.
    let names = match read(&|b, n| unsafe { libc::listxattr(p.as_ptr(), b.cast(), n) }) {
        // A file system without them.
        Err(e) if e.raw_os_error() == Some(libc::ENOTSUP) => return Ok(Default::default()),
        names => names?,
    };
    names
        .split(|b| *b == 0)
        .filter(|n| !n.is_empty())
        .map(|name| {
            let c = std::ffi::CString::new(name)?;
            // SAFETY: as above, and so is `c`.
            let value = read(&|b, n| unsafe { libc::getxattr(p.as_ptr(), c.as_ptr(), b, n) })?;
            Ok((name.to_vec(), value))
        })
        .collect()
}

#[cfg(unix)]
fn c_path(p: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    Ok(std::ffi::CString::new(p.as_os_str().as_bytes())?)
}

/// `a` and `b` trade names, at once.
fn trade(a: &Path, b: &Path) -> io::Result<()> {
    #[cfg(test)]
    if seams::NO_TRADE.with(|n| n.get()) {
        return Err(io::ErrorKind::Unsupported.into());
    }
    #[cfg(target_os = "linux")]
    {
        let (a, b) = (c_path(a)?, c_path(b)?);
        // By number: see `rename_new`.
        // SAFETY: both are NUL-terminated and outlive the call.
        let done = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                a.as_ptr(),
                libc::AT_FDCWD,
                b.as_ptr(),
                libc::RENAME_EXCHANGE,
            )
        };
        return if done == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        };
    }
    #[cfg(target_os = "macos")]
    {
        let (a, b) = (c_path(a)?, c_path(b)?);
        // SAFETY: both are NUL-terminated and outlive the call.
        return if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        };
    }
    #[allow(unreachable_code)]
    {
        let _ = (a, b);
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Open for reading and writing. On Windows nobody else may write meanwhile,
/// unless someone already has it open to do so.
fn open(path: &Path) -> io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_SHARE_READ: u32 = 1;
        const ERROR_SHARING_VIOLATION: i32 = 32;
        match o.clone().share_mode(FILE_SHARE_READ).open(path) {
            Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => {}
            done => return done,
        }
    }
    o.open(path)
}

/// Into the file that is there.
fn into(path: &Path, bytes: &[u8], expect: &str) -> io::Result<Saved> {
    let mut f = match open(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Saved::Missing),
        f => f?,
    };
    let mut was = Vec::new();
    f.read_to_end(&mut was)?;
    if print(&was) != expect {
        return Ok(Saved::Changed);
    }
    let put = |f: &mut std::fs::File, b: &[u8]| -> io::Result<()> {
        f.seek(SeekFrom::Start(0))?;
        f.write_all(b)?;
        f.set_len(b.len() as u64)?;
        f.sync_all()
    };
    let done = put(&mut f, bytes);
    #[cfg(test)]
    let done = done.and_then(|_| seams::fail());
    if let Err(e) = done {
        // A full disk, perhaps. What was there took up no more than this.
        return Err(match put(&mut f, &was) {
            Ok(()) => e,
            Err(again) => io::Error::other(format!(
                "{e}. The version from before could not be put back either: {again}"
            )),
        });
    }
    Ok(Saved::Saved {
        print: print(bytes),
    })
}

#[cfg(test)]
mod seams {
    use std::cell::{Cell, RefCell};
    use std::path::Path;

    type Then = Box<dyn FnOnce(&Path)>;
    thread_local! {
        pub static NO_TRADE: Cell<bool> = const { Cell::new(false) };
        pub static FAIL: Cell<bool> = const { Cell::new(false) };
        /// Run once, after the first look and before anything is touched.
        pub static BEFORE_TRADE: RefCell<Option<Then>> = const { RefCell::new(None) };
        /// Run once, between the trade and the look at what was there.
        pub static AFTER_TRADE: RefCell<Option<Then>> = const { RefCell::new(None) };
    }
    pub fn run(at: &'static std::thread::LocalKey<RefCell<Option<Then>>>, path: &Path) {
        let then = at.with(|t| t.borrow_mut().take());
        if let Some(f) = then {
            f(path);
        }
    }
    pub fn fail() -> std::io::Result<()> {
        match FAIL.with(|f| f.replace(false)) {
            true => Err(std::io::Error::other("no space left")),
            false => Ok(()),
        }
    }
}

#[cfg(test)]
#[path = "save_text_tests.rs"]
mod tests;
