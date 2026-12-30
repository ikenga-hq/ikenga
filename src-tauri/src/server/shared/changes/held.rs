//! Changing a file on Windows without letting go of it.
//!
//! Elsewhere a file is replaced: the old one steps aside and a new one takes its name
//! ([`super::disk::swap`]). On Windows the new one would come without what the old one has beside
//! its contents: who may read it, that it is hidden or came from the internet, its other names.
//! And a scanner that holds one of the two for a moment would leave it half done.
//!
//! So the file stays the file it is. It is opened so that nobody else can write it, compared
//! with what was shown, and changed or deleted by that same handle: nothing can come in between.
//! What was in it is in the saved copy by then. All the files of a revert are held before the
//! first is changed, so one that is open elsewhere is known while there is nothing to take back.

use std::io::{self, Seek as _, SeekFrom, Write as _};
use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};
use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
use std::os::windows::io::AsRawHandle as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest as _, Sha256};
use windows_sys::Win32::Security::{
    GetAce, GetFileSecurityW, GetSecurityDescriptorDacl, GetSecurityDescriptorLength,
    IsValidSecurityDescriptor, SetFileSecurityW, ACE_HEADER, DACL_SECURITY_INFORMATION,
    INHERITED_ACE,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, FileDispositionInfoEx, GetFinalPathNameByHandleW, SetFileAttributesW,
    SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_FLAG_DELETE,
    FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};

use super::disk::{self, New, Node, Own, SwapErr};
use super::hex;
use crate::server::shared::rename_new::rename_new;

const READONLY: u32 = 0x1;
/// Read-only, hidden, system, not to be indexed: what a person or a program set.
const SET: u32 = READONLY | 0x2 | 0x4 | 0x2000;
const NORMAL: u32 = 0x80;
/// How long a file that is open elsewhere is waited for: scanners look at each for a moment.
pub const PATIENCE: Duration = Duration::from_secs(2);

fn mark_of(path: &Path) -> PathBuf {
    let mut at = path.as_os_str().to_owned();
    at.push(":Zone.Identifier");
    at.into()
}

impl Own {
    pub(super) fn read(path: &Path) -> Option<Own> {
        let m = std::fs::symlink_metadata(path).ok()?;
        let mark = std::fs::read_to_string(mark_of(path)).ok();
        let own = Own {
            access: access_of(path),
            attributes: m.file_attributes() & SET,
            mark: mark.filter(|m| m.len() < 64 * 1024),
        };
        (own != Own::default()).then_some(own)
    }

    /// Read-only and the like again, if it has lost them.
    pub(super) fn mark_again(&self, path: &Path) {
        let now = std::fs::symlink_metadata(path).map(|m| m.file_attributes() & SET);
        if now.is_ok_and(|now| now != self.attributes) {
            let _ = set_attributes(path, self.attributes);
        }
    }

    fn put_on(&self, path: &Path) -> io::Result<()> {
        if let Some(mark) = &self.mark {
            std::fs::write(mark_of(path), mark)?;
        }
        if let Some(access) = &self.access {
            // Who made it may not be allowed to say that. It has its folder's then.
            if let Err(e) = set_access(path, access) {
                log::warn!(
                    "[changes] {} has its folder's permissions now: {e}",
                    path.display()
                );
            }
        }
        set_attributes(path, self.attributes)
    }
}

/// Who may open it, where that isn't only what its folder says.
fn access_of(path: &Path) -> Option<Vec<u32>> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut len = 0u32;
    // SAFETY: with no room given it only says how much it needs.
    unsafe {
        GetFileSecurityW(
            wide.as_ptr(),
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut len,
        )
    };
    if len == 0 || len > 64 * 1024 {
        return None;
    }
    // By fours, which is how it has to lie in memory.
    let mut held = vec![0u32; (len as usize).div_ceil(4)];
    // SAFETY: `held` has room for `len` bytes, and what is read of it afterwards was filled by
    // the first call.
    let own = unsafe {
        let at = held.as_mut_ptr().cast();
        if GetFileSecurityW(wide.as_ptr(), DACL_SECURITY_INFORMATION, at, len, &mut len) == 0 {
            return None;
        }
        let (mut there, mut list, mut by_default) = (0, std::ptr::null_mut(), 0);
        if GetSecurityDescriptorDacl(at, &mut there, &mut list, &mut by_default) == 0 {
            return None;
        }
        // One that has no list is open to all, which is something its folder doesn't say.
        there != 0
            && (list.is_null()
                || (0..u32::from((*list).AceCount)).any(|i| {
                    let mut entry = std::ptr::null_mut();
                    GetAce(list, i, &mut entry) != 0
                        && u32::from((*entry.cast::<ACE_HEADER>()).AceFlags) & INHERITED_ACE == 0
                }))
    };
    own.then_some(held)
}

fn set_access(path: &Path, access: &[u32]) -> io::Result<()> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: `access` is what `access_of` was given, checked before it is used.
    unsafe {
        let at = access.as_ptr().cast_mut().cast();
        if IsValidSecurityDescriptor(at) == 0
            || GetSecurityDescriptorLength(at) as usize > access.len() * 4
        {
            return Err(io::Error::other("the saved permissions are damaged"));
        }
        match SetFileSecurityW(wide.as_ptr(), DACL_SECURITY_INFORMATION, at) {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(()),
        }
    }
}

fn set_attributes(path: &Path, to: u32) -> io::Result<()> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let to = if to == 0 { NORMAL } else { to };
    // SAFETY: `wide` ends in a zero and outlives the call.
    match unsafe { SetFileAttributesW(wide.as_ptr(), to) } {
        0 => Err(io::Error::last_os_error()),
        _ => Ok(()),
    }
}

/// Where an open file or folder really is. A handle speaks for itself: what any name on the way
/// to it has become since is no matter.
fn whereabouts(of: &std::fs::File) -> io::Result<PathBuf> {
    let mut room = vec![0u16; 1024];
    loop {
        // SAFETY: the handle is open for the whole call, and `room` is as long as is said.
        let n = unsafe {
            GetFinalPathNameByHandleW(of.as_raw_handle(), room.as_mut_ptr(), room.len() as u32, 0)
        } as usize;
        match n {
            0 => return Err(io::Error::last_os_error()),
            n if n < room.len() => return Ok(std::ffi::OsString::from_wide(&room[..n]).into()),
            n => room.resize(n + 1, 0),
        }
    }
}

fn by_a_link() -> io::Error {
    io::Error::other("a folder it is in is a link by now")
}

/// `of` was opened as `path`, which begins with the project's real folder. If it is somewhere
/// else, one of the folders in between has become a link.
fn is_at(of: &std::fs::File, path: &Path) -> io::Result<()> {
    // Windows finds a name in any case, and git may have it in another than the disk.
    let told = |p: &Path| p.to_string_lossy().to_lowercase();
    match told(&whereabouts(of)?) == told(path) {
        true => Ok(()),
        false => Err(by_a_link()),
    }
}

/// A folder of the project that nobody can rename or replace while this is there. Made if it is
/// missing, one step at a time, each held before the next: so none lands behind a link.
fn hold_folder(dir: &Path) -> io::Result<Vec<std::fs::File>> {
    let open = || {
        std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(dir)
    };
    let (mut above, held) = match open() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let up = dir.parent().ok_or(e)?;
            let above = hold_folder(up)?;
            match std::fs::create_dir(dir) {
                Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
                _ => {}
            }
            (above, open()?)
        }
        f => (Vec::new(), f?),
    };
    is_at(&held, dir)?;
    let what = held.metadata()?;
    if what.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 && !what.is_dir() {
        return Err(by_a_link());
    }
    if !what.is_dir() {
        return Err(io::Error::other("something else is where its folder was"));
    }
    above.push(held);
    Ok(above)
}

/// A file that can't be written while it is read-only, and is again afterwards.
struct Writable(Option<(PathBuf, u32)>);

impl Writable {
    fn make(path: &Path, attributes: u32) -> io::Result<Self> {
        if attributes & READONLY == 0 {
            return Ok(Self(None));
        }
        set_attributes(path, attributes & !READONLY)?;
        Ok(Self(Some((path.to_path_buf(), attributes))))
    }
}

impl Drop for Writable {
    fn drop(&mut self) {
        if let Some((path, attributes)) = self.0.take() {
            // Not there any more when it was deleted.
            let _ = set_attributes(&path, attributes);
        }
    }
}

/// A file nobody else can write, found to be what was shown. Or a name nothing is at.
pub struct Held {
    path: PathBuf,
    // The file is closed before it is made read-only again.
    file: Option<std::fs::File>,
    _writable: Writable,
}

/// Take hold of `path`, if it is `expect` (`full`: the hash of a large one), to make it `new`.
///
/// Others may go on reading one that is changed. One that is deleted must be open nowhere: where
/// Windows lets its name go only when the last of them closes it, nothing could be put back
/// under that name until then.
pub fn hold(
    path: &Path,
    expect: &Node,
    full: Option<&str>,
    new: &New,
    until: Instant,
) -> Result<Held, SwapErr> {
    disk::trouble("hold")?;
    let there = std::fs::symlink_metadata(path);
    let nothing = |path: &Path| Held {
        path: path.to_path_buf(),
        file: None,
        _writable: Writable(None),
    };
    let (size, print) = match (expect, &there) {
        (Node::Missing, Err(e)) if e.kind() == io::ErrorKind::NotFound => return Ok(nothing(path)),
        (Node::File { size, print, .. }, Ok(m)) if m.is_file() => (*size, print),
        (Node::Link(_) | Node::Other, _) => {
            return Err(io::Error::other("links can't be changed here").into())
        }
        (_, Err(e)) if e.kind() != io::ErrorKind::NotFound => {
            return Err(io::Error::from(e.kind()).into())
        }
        _ => return Err(SwapErr::Changed),
    };
    let there = there?;
    if crate::server::shared::fs::is_online_only(&there) {
        return Err(io::Error::other("it isn't on this computer, only in the cloud").into());
    }
    let writable = Writable::make(path, there.file_attributes())?;
    let mut file = loop {
        let opened = std::fs::OpenOptions::new()
            .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
            .share_mode(match new {
                New::Nothing => 0,
                _ => FILE_SHARE_READ,
            })
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path);
        match opened {
            Err(e) if disk::is_held(&e) && Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(SwapErr::Changed),
            f => break f?,
        }
    };
    is_at(&file, path)?;
    // From here on it stays as it is.
    let now = file.metadata()?;
    let same = now.is_file()
        && now.len() == size
        && if size <= disk::HASH_MAX {
            hash(&mut file)? == *print
        } else {
            match full {
                Some(full) => hash(&mut file)? == full,
                None => disk::stat_print(&now) == *print,
            }
        };
    if !same {
        return Err(SwapErr::Changed);
    }
    Ok(Held {
        path: path.to_path_buf(),
        file: Some(file),
        _writable: writable,
    })
}

fn hash(file: &mut std::fs::File) -> io::Result<String> {
    let mut h = Sha256::new();
    file.seek(SeekFrom::Start(0))?;
    io::copy(file, &mut h)?;
    Ok(hex(h.finalize()))
}

impl Held {
    /// Make it `new`. [`SwapErr::Half`]: some of it may be written.
    pub fn put(mut self, new: &New) -> Result<(), SwapErr> {
        let (mut from, own): (Box<dyn io::Read>, _) = match new {
            New::Link(_) => return Err(io::Error::other("links can't be restored here").into()),
            New::Nothing => {
                if let Some(file) = self.file.take() {
                    disk::trouble("delete")?;
                    delete(&file)?;
                }
                return Ok(());
            }
            New::Bytes { bytes, .. } => (Box::new(io::Cursor::new(bytes)), None),
            New::CopyOf { file, own, .. } => (Box::new(disk::open(file)?), own.as_ref()),
        };
        let len = match new {
            New::Bytes { bytes, .. } => bytes.len() as u64,
            New::CopyOf { file, .. } => std::fs::metadata(file)?.len(),
            _ => 0,
        };
        match self.file.take() {
            Some(mut file) => change(&mut file, &mut from, len),
            None => create(&self.path, &mut from, own),
        }
    }
}

/// What is new goes over what is there, then what is left of that is cut off: in between the
/// file is longer than either, and never empty.
fn change(file: &mut std::fs::File, from: &mut dyn io::Read, len: u64) -> Result<(), SwapErr> {
    let had = file.metadata()?.len();
    disk::trouble("room")?;
    if len > had {
        // The room for it first: on a full disk that is all that fails.
        if let Err(e) = file.set_len(len) {
            let _ = file.set_len(had);
            return Err(e.into());
        }
    }
    let written = (|| {
        disk::trouble("write")?;
        file.seek(SeekFrom::Start(0))?;
        let mut first = [0u8; 8];
        let n = from.read(&mut first)?;
        file.write_all(&first[..n])?;
        disk::trouble("write on")?;
        io::copy(from, file)?;
        disk::trouble("cut")?;
        file.set_len(len)?;
        disk::trouble("flush")?;
        file.sync_all()
    })();
    written.map_err(SwapErr::Half)
}

fn create(path: &Path, from: &mut dyn io::Read, own: Option<&Own>) -> Result<(), SwapErr> {
    disk::trouble("create")?;
    let _folder = match path.parent() {
        Some(dir) => hold_folder(dir)?,
        None => Vec::new(),
    };
    let tmp = disk::beside(path, "new")?;
    let made = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        io::copy(from, &mut f)?;
        disk::trouble("flush new")?;
        f.sync_all()?;
        drop(f);
        if let Some(own) = own {
            own.put_on(&tmp)?;
        }
        disk::trouble("name")?;
        rename_new(&tmp, path)
    })();
    made.map_err(|e| {
        let _ = set_attributes(&tmp, 0);
        let _ = std::fs::remove_file(&tmp);
        match e.kind() {
            io::ErrorKind::AlreadyExists => SwapErr::Changed,
            _ => e.into(),
        }
    })
}

/// Its name goes at once. Its other names, if it has some, stay.
fn delete(file: &std::fs::File) -> io::Result<()> {
    let set = |class, info: *const std::ffi::c_void, size: usize| {
        // SAFETY: the handle is open for the whole call, and `info` is `size` bytes of what
        // `class` takes.
        match unsafe { SetFileInformationByHandle(file.as_raw_handle(), class, info, size as u32) }
        {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(()),
        }
    };
    let now = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    set(
        FileDispositionInfoEx,
        (&raw const now).cast(),
        std::mem::size_of_val(&now),
    )
    .or_else(|_| {
        // Older systems and other file systems: when the last one who has it open lets go.
        let gone = FILE_DISPOSITION_INFO { DeleteFile: true };
        set(
            FileDispositionInfo,
            (&raw const gone).cast(),
            std::mem::size_of_val(&gone),
        )
    })
}
