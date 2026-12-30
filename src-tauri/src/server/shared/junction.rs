//! A link to a folder that anyone may make on Windows, unlike a symbolic link: a junction.
//!
//! It holds the whole path of a folder on this computer. Nothing checks that the folder is
//! there, so one can be made before it is.

use std::io;
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::fs::OpenOptionsExt as _;
use std::os::windows::io::AsRawHandle as _;
use std::path::Path;

use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
};
use windows_sys::Win32::System::IO::DeviceIoControl;

const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

/// `target` as a junction holds it: a whole path that begins with a drive. `None` for anything
/// else, a network folder above all, where a junction can't lead.
fn whole(target: &Path) -> Option<Vec<u16>> {
    let wide: Vec<u16> = target.as_os_str().encode_wide().collect();
    let long: Vec<u16> = r"\\?\".encode_utf16().collect();
    let plain = wide.strip_prefix(long.as_slice()).unwrap_or(&wide);
    let drive = |c: u16| u8::try_from(c).is_ok_and(|c| c.is_ascii_alphabetic());
    let (slash, back) = (u16::from(b'/'), u16::from(b'\\'));
    match plain {
        [d, colon, sep, ..]
            if drive(*d) && *colon == u16::from(b':') && [slash, back].contains(sep) =>
        {
            // It is taken letter by letter: no `/`, and nothing left to work out.
            Some(
                plain
                    .iter()
                    .map(|c| if *c == slash { back } else { *c })
                    .collect(),
            )
        }
        _ => None,
    }
}

/// Make `link` a junction to `target`. Nothing may be at `link` yet.
pub fn create(target: &Path, link: &Path) -> io::Result<()> {
    let shown = whole(target).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("a junction can't lead to {}", target.display()),
        )
    })?;
    let held: Vec<u16> = r"\??\"
        .encode_utf16()
        .chain(shown.iter().copied())
        .collect();

    // REPARSE_DATA_BUFFER, by hand: the two names, each with a zero after it.
    let bytes = |s: &[u16]| s.len() * 2;
    let names = bytes(&held) + 2 + bytes(&shown) + 2;
    let too_long = || io::Error::new(io::ErrorKind::InvalidInput, "the path is too long");
    let short = |n: usize| u16::try_from(n).map_err(|_| too_long());
    let mut data = Vec::with_capacity(16 + names);
    data.extend_from_slice(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    for n in [
        8 + names,
        0,
        0,
        bytes(&held),
        bytes(&held) + 2,
        bytes(&shown),
    ] {
        data.extend_from_slice(&short(n)?.to_le_bytes());
    }
    for name in [&held, &shown] {
        for c in name.iter().chain([&0u16]) {
            data.extend_from_slice(&c.to_le_bytes());
        }
    }
    let len = u32::try_from(data.len()).map_err(|_| too_long())?;

    std::fs::create_dir(link)?;
    let set = || -> io::Result<()> {
        let folder = std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(link)?;
        let mut returned = 0u32;
        // SAFETY: the handle is open for the whole call, and `data` is `len` bytes long.
        let ok = unsafe {
            DeviceIoControl(
                folder.as_raw_handle(),
                FSCTL_SET_REPARSE_POINT,
                data.as_ptr().cast(),
                len,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    set().inspect_err(|_| {
        // Only the empty folder of a moment ago.
        let _ = std::fs::remove_dir(link);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_leads_to_its_folder_and_goes_without_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let folder = root.join("the folder ü");
        let link = root.join("link");
        // Before the folder is there.
        create(&folder, &link).unwrap();
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            std::fs::read_dir(&link).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("a.txt"), "x").unwrap();
        assert_eq!(std::fs::read_to_string(link.join("a.txt")).unwrap(), "x");
        assert_eq!(link.canonicalize().unwrap(), folder);
        assert!(create(&folder, &link).is_err(), "something is there");

        std::fs::remove_dir(&link).unwrap();
        assert!(folder.join("a.txt").exists());
    }

    #[test]
    fn it_leads_nowhere_but_to_a_drive() {
        let tmp = tempfile::tempdir().unwrap();
        for bad in [r"\\srv\share\x", r"\\?\UNC\srv\share", "x", r"\x", "C:x"] {
            let link = tmp.path().join("link");
            assert!(create(Path::new(bad), &link).is_err(), "{bad}");
            assert!(!link.exists() && std::fs::symlink_metadata(&link).is_err());
        }
    }
}
