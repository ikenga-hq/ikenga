//! Rename that never replaces: the check that the new name is free and the
//! rename are one step, so a file that appears between them is not lost.

use std::io;
use std::path::Path;

/// Rename `from` to `to`, or fail with `AlreadyExists` when anything has that
/// name. A file system that can't do it in one step (some network ones) gets
/// the check and then the rename.
pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    match one_step(from, to) {
        Err(e) if not_supported(&e) => {
            if to.symlink_metadata().is_ok() {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            std::fs::rename(from, to)
        }
        done => done,
    }
}

#[cfg(unix)]
fn c_path(p: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    Ok(std::ffi::CString::new(p.as_os_str().as_bytes())?)
}

#[cfg(target_os = "linux")]
fn one_step(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (c_path(from)?, c_path(to)?);
    // By number: the C library's own `renameat2` is newer than some we run on.
    // SAFETY: both are NUL-terminated and outlive the call.
    let done = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn one_step(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (c_path(from)?, c_path(to)?);
    // SAFETY: both are NUL-terminated and outlive the call.
    if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn one_step(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain([0]).collect() };
    let (from, to) = (wide(from), wide(to));
    // No flags: it neither replaces a file nor copies to another drive.
    // SAFETY: both are NUL-terminated and outlive the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn one_step(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

/// The file system or kernel doesn't know the one-step rename. `EINVAL` also
/// means a folder into itself, which the plain rename then refuses as well.
fn not_supported(e: &io::Error) -> bool {
    #[cfg(unix)]
    if matches!(
        e.raw_os_error(),
        Some(libc::EINVAL | libc::ENOSYS | libc::ENOTSUP)
    ) {
        return true;
    }
    e.kind() == io::ErrorKind::Unsupported
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn renames_files_and_folders_and_replaces_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |n: &str| tmp.path().join(n);
        fs::write(at("a"), "a").unwrap();
        fs::write(at("b"), "b").unwrap();
        fs::create_dir(at("dir")).unwrap();
        fs::create_dir(at("empty")).unwrap();
        for (from, to) in [("a", "b"), ("a", "empty"), ("dir", "empty"), ("dir", "b")] {
            let e = rename_new(&at(from), &at(to)).unwrap_err();
            assert_eq!(
                e.kind(),
                io::ErrorKind::AlreadyExists,
                "{from} to {to}: {e}"
            );
        }
        assert_eq!(fs::read_to_string(at("a")).unwrap(), "a");
        assert_eq!(fs::read_to_string(at("b")).unwrap(), "b");
        rename_new(&at("a"), &at("dir/c")).unwrap();
        rename_new(&at("dir"), &at("moved")).unwrap();
        assert_eq!(fs::read_to_string(at("moved/c")).unwrap(), "a");
        assert_eq!(
            rename_new(&at("gone"), &at("x")).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_nothing_is_not_replaced_either() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, link) = (tmp.path().join("a"), tmp.path().join("link"));
        fs::write(&a, "a").unwrap();
        std::os::unix::fs::symlink("nowhere", &link).unwrap();
        assert!(rename_new(&a, &link).is_err());
        assert!(a.exists() && link.symlink_metadata().unwrap().is_symlink());
    }
}
