//! The `fs_kind` / `fs_mime` / `fs_search` / `fs_rename` bodies, shared by
//! the desktop commands (`commands::fs`) and the daemon's `/api/rpc` arms
//! (WP-19 slice 5a). [`exists`] is the daemon's copy of the desktop
//! `fs_exists` contract (the desktop command keeps its own body).
//!
//! Each takes the path resolver as an argument instead of calling
//! `resolve_allowlisted` itself: the desktop passes exactly that (so its
//! behaviour is unchanged); the daemon passes its `PathGuard`, which expands
//! and canonicalizes a caller's path the same way (`path_allow::
//! expand_absolute` + `canonical_for_check`) and checks it against the same
//! `fs_roots` set — `<data-dir>/fs_roots.json` in production. Canonicalizing
//! resolves `..` and symlinks before the check, so neither reaches outside the
//! allowlist.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::rename_new::rename_new;
use super::save_text::{self, Saved};

/// Resolves a caller's path to a canonical path inside the allowlist, or
/// says why not.
pub type Resolve<'a> = &'a (dyn Fn(&str) -> Result<PathBuf, String> + Sync);

// Mirror of the JS-side IGNORED_DIRS in files-mode.tsx — folders we skip when
// `show_ignored` is false. The dot-prefix filter handles `.git`/`.next`/`.cache`
// separately via `show_hidden`.
pub(crate) const IGNORED_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "out"];

/// The default `fs_search` cap when the caller passes no `limit`.
pub const DEFAULT_SEARCH_LIMIT: usize = 500;

#[derive(Serialize)]
pub struct FsSearchResult {
    pub matches: Vec<String>,
    /// Those of `matches` that are folders.
    pub folders: Vec<String>,
    pub truncated: bool,
}

/// A read file: its bytes, its MIME, and what they are. As JSON the bytes are a list of
/// numbers, three to four times their size; [`Self::framed`] and [`Self::with_base64`] are
/// the ways without that. `readResult` in `src/lib/tauri-cmd.ts` reads all three.
#[derive(Debug, Serialize)]
pub struct FsReadResult {
    pub bytes: Vec<u8>,
    pub mime: String,
    /// What `bytes` are, for [`save`] to tell whether they still are.
    pub print: String,
}

impl FsReadResult {
    /// For the app's window: how long the note is (four bytes, little end first), the note
    /// (`{"mime","print"}`), and the bytes as they are.
    pub fn framed(self) -> Vec<u8> {
        let note = serde_json::json!({ "mime": self.mime, "print": self.print }).to_string();
        let mut all = Vec::with_capacity(4 + note.len() + self.bytes.len());
        all.extend_from_slice(&(note.len() as u32).to_le_bytes());
        all.extend_from_slice(note.as_bytes());
        all.extend_from_slice(&self.bytes);
        all
    }

    /// For an answer that is JSON in any case.
    pub fn with_base64(self) -> serde_json::Value {
        use base64::Engine;
        serde_json::json!({
            "bytes64": base64::engine::general_purpose::STANDARD.encode(&self.bytes),
            "mime": self.mime,
            "print": self.print,
        })
    }
}

/// The largest file `fs_read` will return (25 MiB). Over it the read is refused with
/// [`preview_too_large_error`] before a byte is read: the whole file is held in memory, on
/// both sides. A viewer that
/// hits the refusal offers Download instead (the streamed `/api/fs/download` route).
/// Mirrored in `src/lib/tauri-cmd.ts` as `FS_PREVIEW_MAX_BYTES`.
pub const FS_PREVIEW_MAX_BYTES: u64 = 25 * 1024 * 1024;

/// The stable code of the too-large refusal; the frontend matches on it.
pub const PREVIEW_TOO_LARGE: &str = "preview_too_large";

/// The refusal text for a file of `size` bytes: `preview_too_large: <size> > <limit>`.
pub fn preview_too_large_error(size: u64) -> String {
    format!("{PREVIEW_TOO_LARGE}: {size} > {FS_PREVIEW_MAX_BYTES}")
}

/// Ok when a file of `size` bytes may be read whole, else the too-large refusal.
pub fn check_preview_size(size: u64) -> Result<(), String> {
    if size > FS_PREVIEW_MAX_BYTES {
        Err(preview_too_large_error(size))
    } else {
        Ok(())
    }
}

/// The size inside a [`preview_too_large_error`] text (also when a caller prefixed it, as
/// `respond` does with the command name), or `None` when `msg` is some other error.
pub fn preview_too_large_size(msg: &str) -> Option<u64> {
    let rest = &msg[msg.find(PREVIEW_TOO_LARGE)? + PREVIEW_TOO_LARGE.len()..];
    rest.strip_prefix(": ")?.split(' ').next()?.parse().ok()
}

/// Read a whole file as bytes. Mirrors the desktop `fs_read`, so a binary file reads too
/// (the daemon's original arm used `read_to_string` and returned a bare string, which no
/// viewer could use and which failed outright on anything that was not UTF-8).
///
/// One that a sync service keeps online (OneDrive, iCloud) is refused
/// ([`online_only_error`]) unless `fetch`: reading it downloads it, and that is
/// for a person to say.
pub async fn read(
    resolve: Resolve<'_>,
    path: &str,
    fetch: bool,
) -> Result<FsReadResult, String> {
    let resolved = resolve(path).map_err(|e| no_drive(path, e))?;
    let failed = |e: std::io::Error| format!("read failed: {}", why(&e));
    let meta = tokio::fs::metadata(&resolved).await.map_err(failed)?;
    check_preview_size(meta.len())?;
    if !fetch && is_online_only(&meta) {
        return Err(online_only_error(meta.len()));
    }
    let bytes = tokio::fs::read(&resolved).await.map_err(failed)?;
    let mime = mime_guess::from_path(&resolved)
        .first_or_octet_stream()
        .essence_str()
        .to_string();
    let print = save_text::print(&bytes);
    Ok(FsReadResult { bytes, mime, print })
}

/// The stable word in the refusal of a file that isn't on this computer.
pub const ONLINE_ONLY: &str = "file_online_only";

/// `file_online_only: <size>`
pub fn online_only_error(size: u64) -> String {
    format!("{ONLINE_ONLY}: {size}")
}

/// Whether a sync service has only the file's name here, and reading it would
/// download it. Asked of the metadata, which downloads nothing.
pub fn is_online_only(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        online_only_attributes(meta.file_attributes())
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        meta.st_flags() & SF_DATALESS != 0
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = meta;
        false
    }
}

/// Of Windows' file attributes: reading fetches the content. Not `OFFLINE`
/// alone, which some network drives set on files that are there.
#[cfg_attr(not(windows), allow(dead_code))]
fn online_only_attributes(attributes: u32) -> bool {
    const RECALL_ON_OPEN: u32 = 0x0004_0000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    attributes & (RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
}

/// `e`, with a stable word before it where the viewers have something to say
/// about it. The system's own text stays behind it: it is in the person's
/// language, and its `(os error N)` is what others go by.
fn why(e: &std::io::Error) -> String {
    match reason_of(e.raw_os_error()) {
        Some(word) => format!("{word}: {e}"),
        None if e.kind() == std::io::ErrorKind::PermissionDenied => format!("file_denied: {e}"),
        None => e.to_string(),
    }
}

/// The numbers mean something else on each system, so they are read here.
fn reason_of(code: Option<i32>) -> Option<&'static str> {
    #[cfg(windows)]
    {
        windows_reason(code?)
    }
    #[cfg(not(windows))]
    {
        let _ = code;
        None
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_reason(code: i32) -> Option<&'static str> {
    Some(match code {
        // Sharing violation, lock violation, the same said by the sync service.
        32 | 33 | 391 => "file_in_use",
        // Drive not found or not ready; network path, share or host not reached.
        15 | 21 | 53 | 55 | 59 | 64 | 67 | 1167 | 1201 | 1203 | 1231 | 1232 => "drive_away",
        // The sync service isn't running, isn't signed in, has no connection,
        // or gave up.
        362 | 386 | 388 | 389 | 393 | 398 | 404 | 426 => "cloud_away",
        395 => "file_denied",
        _ => return None,
    })
}

/// `error` of a path that couldn't be resolved, saying so when that is because
/// its drive isn't there: `Z:` that isn't connected, a disk under `/Volumes`
/// that was taken out. Without it the file reads as deleted.
fn no_drive(path: &str, error: String) -> String {
    // Refused because it is on someone else's computer: that isn't asked now either.
    if crate::path_allow::stays(Path::new(path)).is_err() {
        return error;
    }
    match drive_of(path) {
        Some(root) if !Path::new(&root).exists() => format!("drive_away: {root}: {error}"),
        _ => error,
    }
}

/// The drive or disk an absolute path is on, where its spelling says so.
fn drive_of(path: &str) -> Option<String> {
    if cfg!(windows) {
        return windows_drive_of(path);
    }
    let disk = path.strip_prefix("/Volumes/")?.split('/').next()?;
    (cfg!(target_os = "macos") && !disk.is_empty()).then(|| format!("/Volumes/{disk}"))
}

/// `Z:\`, or the share of `\\\\server\\share\\…`.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_drive_of(path: &str) -> Option<String> {
    let path = path.replace('/', "\\");
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    let b = path.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && &b[1..3] == b":\\" {
        return Some(path[..3].to_string());
    }
    let mut parts = path.strip_prefix(r"\\")?.split('\\');
    let (server, share) = (parts.next()?, parts.next()?);
    (!server.is_empty() && !share.is_empty()).then(|| format!(r"\\{server}\{share}\"))
}

/// What `fs_stat` answers: size, kind, mtime and extension-based MIME, without reading the
/// file. The viewers use it where they only need to know how big a file is.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsStat {
    pub size: u64,
    pub is_dir: bool,
    pub modified_ms: i64,
    pub mime: String,
    /// Reading it would download it ([`is_online_only`]).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub online_only: bool,
}

/// Stat `path` (followed through symlinks the resolver has already canonicalized).
pub async fn stat(resolve: Resolve<'_>, path: &str) -> Result<FsStat, String> {
    let resolved = resolve(path).map_err(|e| no_drive(path, e))?;
    let meta = tokio::fs::metadata(&resolved)
        .await
        .map_err(|e| format!("stat failed: {}", why(&e)))?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mime = mime_guess::from_path(&resolved)
        .first_or_octet_stream()
        .essence_str()
        .to_string();
    Ok(FsStat {
        size: meta.len(),
        is_dir: meta.is_dir(),
        modified_ms,
        mime,
        online_only: is_online_only(&meta),
    })
}

/// Write `bytes` to `path`, creating missing parent folders. Mirrors the desktop `fs_write`.
pub async fn write(resolve: Resolve<'_>, path: &str, bytes: &[u8]) -> Result<(), String> {
    let resolved = resolve(path)?;
    if let Some(parent) = resolved.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("mkdir failed: {e}"))?;
    }
    tokio::fs::write(&resolved, bytes)
        .await
        .map_err(|e| format!("write failed: {e}"))
}

/// Write `bytes` to `path` only if it still is what [`read`] gave with `expect`
/// ([`save_text::NOTHING`]: only if there is no file). A link is followed.
pub async fn save(
    resolve: Resolve<'_>,
    path: &str,
    bytes: Vec<u8>,
    expect: String,
) -> Result<Saved, String> {
    let resolved = resolve(path)?;
    tokio::task::spawn_blocking(move || {
        if let (save_text::NOTHING, Some(parent)) = (expect.as_str(), resolved.parent()) {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
        save_text::save(&resolved, &bytes, &expect).map_err(|e| format!("write failed: {e}"))
    })
    .await
    .map_err(|e| format!("write failed: {e}"))?
}

/// Write a file that must not exist yet, creating missing parent folders. Refuses
/// (`already exists`) in one step with creating it, so two writers can't both win.
pub async fn write_new(resolve: Resolve<'_>, path: &str, bytes: &[u8]) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let resolved = resolve(path)?;
    if let Some(parent) = resolved.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&resolved)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => format!("already exists: {path}"),
            _ => format!("write failed: {e}"),
        })?;
    let written = async {
        file.write_all(bytes).await?;
        file.flush().await
    }
    .await;
    if let Err(e) = written {
        // Half a file would look like a whole one.
        drop(file);
        let _ = tokio::fs::remove_file(&resolved).await;
        return Err(format!("write failed: {e}"));
    }
    Ok(())
}

/// One row of a directory listing: the desktop's `FileEntry` (`commands::fs`), which is
/// camelCase and carries size and mtime, plus `is_dir`, the spelling the daemon's original
/// `fs_list` used. The file picker still reads it, so both keys are sent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    #[serde(rename = "is_dir")]
    pub is_dir_legacy: bool,
    pub size: u64,
    pub modified_ms: i64,
    /// A link to something that isn't there. Left out when it isn't one, and always
    /// under a share.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub broken: bool,
    /// A link (or a junction), whatever it leads to. Said and left out like `broken`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub link: bool,
}

/// Whether following a link failed because there is nothing at its end.
pub fn leads_nowhere(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::NotFound
}

/// Whether the link `p` leads nowhere. `false` also when it would have led out of what
/// `resolve` accepts: such a link is only ever listed as itself.
async fn is_broken(resolve: Resolve<'_>, p: &Path) -> bool {
    if crate::path_allow::stays(p).is_err() {
        return false;
    }
    if !matches!(tokio::fs::metadata(p).await, Err(e) if leads_nowhere(&e)) {
        return false;
    }
    let (Ok(to), Some(from)) = (tokio::fs::read_link(p).await, p.parent()) else {
        return false;
    };
    let end = from.join(to);
    // The nearest folder on the way that is there says where it would have led.
    let there = end
        .ancestors()
        .skip(1)
        .find(|a| std::fs::symlink_metadata(a).is_ok());
    there.is_some_and(|a| resolve(&a.to_string_lossy()).is_ok())
}

/// List `dir`. Mirrors the desktop `fs_list` (unsorted; the caller sorts), with one difference
/// that only matters to a server. The desktop describes a symlink by its target. Here the target
/// is followed only when `resolve` accepts it, so a link that leaves the allowlist (or points
/// into the daemon's own state) is listed as itself: its name, but not the target's kind, size
/// or mtime. A plain entry, including the data dir's own name, is listed as on the desktop.
///
/// `tell_links`: say what is a link, and which lead nowhere. Not to a share member: beside a link that is
/// listed as itself, it would tell them what exists outside of what is shared.
pub async fn list(
    resolve: Resolve<'_>,
    dir: &str,
    tell_links: bool,
) -> Result<Vec<FsEntry>, String> {
    let resolved = resolve(dir)?;
    let mut rd = tokio::fs::read_dir(&resolved)
        .await
        .map_err(|e| format!("read_dir failed: {e}"))?;
    let mut out = Vec::new();
    while let Some(entry) = rd
        .next_entry()
        .await
        .map_err(|e| format!("next_entry failed: {e}"))?
    {
        let p = entry.path();
        let Ok(link_meta) = tokio::fs::symlink_metadata(&p).await else {
            continue;
        };
        let is_link = link_meta.file_type().is_symlink();
        let broken = tell_links && is_link && is_broken(resolve, &p).await;
        let meta = if is_link {
            match resolve(&p.to_string_lossy()) {
                Ok(real) => tokio::fs::metadata(&real).await.unwrap_or(link_meta),
                Err(_) => link_meta,
            }
        } else {
            link_meta
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let is_dir = meta.is_dir();
        out.push(FsEntry {
            path: p.to_string_lossy().into_owned(),
            name: p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string(),
            is_dir,
            is_dir_legacy: is_dir,
            size: meta.len(),
            modified_ms,
            broken,
            link: tell_links && is_link,
        });
    }
    Ok(out)
}

/// `'file' | 'dir' | 'missing'`. `'missing'` is returned both for not-found
/// and for allowlist-rejected paths so callers can fall back uniformly.
pub async fn kind(resolve: Resolve<'_>, path: &str) -> &'static str {
    let resolved = match resolve(path) {
        Ok(p) => p,
        Err(_) => return "missing",
    };
    match tokio::fs::metadata(&resolved).await {
        Ok(m) if m.is_dir() => "dir",
        Ok(m) if m.is_file() => "file",
        Ok(_) => "missing",
        Err(_) => "missing",
    }
}

/// For each of `names` in the folder `dir`, there or not: whether Git leaves it
/// out of a commit. `None`: no repository, or no Git here. An error: it couldn't
/// tell. Answers about names only, so a link in the folder isn't followed.
pub async fn ignored(
    resolve: Resolve<'_>,
    dir: &str,
    names: &[String],
) -> Result<Vec<Option<bool>>, String> {
    use std::path::Component;
    let dir = resolve(dir)?;
    if names.len() > 16 {
        return Err("too many names".into());
    }
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        let mut parts = Path::new(name).components();
        if !matches!(
            (parts.next(), parts.next()),
            (Some(Component::Normal(_)), None)
        ) {
            return Err(format!("not a file name: {name}"));
        }
        // `./`: a name is never one of git's own signs.
        out.push(
            match super::git::ignores(&dir, &Path::new(".").join(name)).await {
                Err(e) if e.starts_with("spawn git") => None,
                r => r?,
            },
        );
    }
    Ok(out)
}

/// The desktop `fs_exists` contract: `true` only for a regular file the
/// resolver accepts. A refused path is `false` whether or not it exists, so
/// the answer outside the allowlist (or inside the daemon's own state) is a
/// constant — never an existence oracle — and a caller probing candidate
/// paths (the markdown path linkifier) gets an answer, not a rejection.
pub async fn exists(resolve: Resolve<'_>, path: &str) -> bool {
    let Ok(resolved) = resolve(path) else {
        return false;
    };
    tokio::fs::metadata(&resolved)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false)
}

/// Extension-based MIME; the path must be allowlisted but need not exist.
pub fn mime(resolve: Resolve<'_>, path: &str) -> Result<String, String> {
    let resolved = resolve(path)?;
    Ok(mime_guess::from_path(&resolved)
        .first_or_octet_stream()
        .essence_str()
        .to_string())
}

/// Recursive basename search rooted at `root`. Case-insensitive substring
/// match. Honors the same dot-file and ignored-dir rules the JS sorter uses
/// so search results match what the user would see if they manually expanded
/// every folder. Capped at `limit` (default [`DEFAULT_SEARCH_LIMIT`]); when
/// the cap trips, `truncated` is true and the walk stops early.
///
/// The walk never leaves `root`: `DirEntry::file_type` does not follow
/// symlinks, so a symlinked directory is matched by name but not descended.
pub async fn search(
    resolve: Resolve<'_>,
    root: &str,
    query: &str,
    show_hidden: bool,
    show_ignored: bool,
    limit: Option<usize>,
) -> Result<FsSearchResult, String> {
    search_skipping(
        resolve,
        root,
        query,
        show_hidden,
        show_ignored,
        limit,
        |_| false,
    )
    .await
}

/// [`search`], leaving out every entry `skip` names: it is neither matched
/// nor, if a directory, descended. The desktop passes nothing (via
/// [`search`]); the daemon skips its own data dir and discovery file, which
/// every other daemon arm refuses (`server::reserved`).
pub async fn search_skipping(
    resolve: Resolve<'_>,
    root: &str,
    query: &str,
    show_hidden: bool,
    show_ignored: bool,
    limit: Option<usize>,
    skip: impl Fn(&std::fs::DirEntry) -> bool + Send + 'static,
) -> Result<FsSearchResult, String> {
    let resolved = resolve(root)?;
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(FsSearchResult {
            matches: Vec::new(),
            folders: Vec::new(),
            truncated: false,
        });
    }
    let cap = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).max(1);

    tokio::task::spawn_blocking(move || {
        let mut matches: Vec<String> = Vec::new();
        let mut folders: Vec<String> = Vec::new();
        let mut truncated = false;
        let mut stack: Vec<PathBuf> = vec![resolved];

        while let Some(dir) = stack.pop() {
            let rd = match std::fs::read_dir(&dir) {
                Ok(rd) => rd,
                // Permission denied, vanished mid-walk, etc. Skip silently —
                // search shouldn't surface every unreadable corner.
                Err(_) => continue,
            };
            for entry in rd.flatten() {
                if skip(&entry) {
                    continue;
                }
                let name = match entry.file_name().into_string() {
                    Ok(n) => n,
                    Err(_) => continue,
                };
                if !show_hidden && name.starts_with('.') {
                    continue;
                }
                let ft = match entry.file_type() {
                    Ok(ft) => ft,
                    Err(_) => continue,
                };
                let is_dir = ft.is_dir();
                if is_dir && !show_ignored && IGNORED_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if name.to_lowercase().contains(&needle) {
                    let path = entry.path().to_string_lossy().to_string();
                    if is_dir {
                        folders.push(path.clone());
                    }
                    matches.push(path);
                    if matches.len() >= cap {
                        truncated = true;
                        return FsSearchResult {
                            matches,
                            folders,
                            truncated,
                        };
                    }
                }
                if is_dir {
                    stack.push(entry.path());
                }
            }
        }
        FsSearchResult {
            matches,
            folders,
            truncated,
        }
    })
    .await
    .map_err(|e| format!("search join failed: {e}"))
}

/// Rename `from` to the basename `to_name` — in its own folder, or, when
/// `to_dir` is given, in that folder (a move; plans/file-editing F2). The
/// source, the destination folder and the resolved destination must all be
/// inside the allowlist. The destination must not already exist (checked in one
/// step with the rename, so nothing written meanwhile is replaced), and a folder
/// cannot move into itself. Returns the resolved destination.
///
/// `entry` resolves what is renamed, and the new name: as [`Resolve`], but a link is the
/// link itself and not where it leads. The folder it goes to is resolved by `resolve`.
pub async fn rename(
    resolve: Resolve<'_>,
    entry: Resolve<'_>,
    from: &str,
    to_name: &str,
    to_dir: Option<&str>,
) -> Result<String, String> {
    if to_name.is_empty() || to_name.contains('/') || to_name.contains('\\') {
        return Err("invalid name".to_string());
    }
    let resolved_from = entry(from)?;
    let parent = match to_dir {
        Some(dir) => {
            let resolved_dir = resolve(dir)?;
            match tokio::fs::metadata(&resolved_dir).await {
                Ok(m) if m.is_dir() => resolved_dir,
                _ => return Err(format!("not a folder: {}", resolved_dir.display())),
            }
        }
        None => resolved_from
            .parent()
            .ok_or_else(|| "source has no parent".to_string())?
            .to_path_buf(),
    };
    let dest = parent.join(to_name);
    let resolved_dest = entry(&dest.to_string_lossy())?;
    if resolved_dest != resolved_from && resolved_dest.starts_with(&resolved_from) {
        return Err("cannot move a folder into itself".to_string());
    }
    // Where case doesn't count, `A.html` finds `a.html` itself: not in the way.
    if recases(&resolved_from, &resolved_dest, &dest) {
        tokio::fs::rename(&resolved_from, &dest)
            .await
            .map_err(|e| format!("rename failed: {e}"))?;
        return Ok(path_string(&dest));
    }
    let (src, dst) = (resolved_from, resolved_dest.clone());
    tokio::task::spawn_blocking(move || rename_new(&src, &dst))
        .await
        .map_err(|e| format!("rename failed: {e}"))?
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => {
                format!("destination exists: {}", resolved_dest.display())
            }
            _ => format!("rename failed: {e}"),
        })?;
    Ok(path_string(&resolved_dest))
}

/// `dest` is another spelling of `from`'s own name, in the same folder, and
/// leads to that very file. (Not a link beside it, which can have such a name
/// where case does count.)
fn recases(from: &Path, resolved_dest: &Path, dest: &Path) -> bool {
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned());
    let (Some(old), Some(new)) = (name(from), name(dest)) else {
        return false;
    };
    let respelled = old != new
        && old.to_lowercase() == new.to_lowercase()
        && from.parent() == dest.parent();
    let is_link = |p: &Path| p.symlink_metadata().is_ok_and(|m| m.is_symlink());
    if respelled && is_link(from) {
        return crate::path_allow::is_same_entry(from, dest);
    }
    resolved_dest == from && respelled && !is_link(dest) && dest.symlink_metadata().is_ok()
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

/// Metadata preserved alongside a trashed file or folder.
#[derive(Debug, Serialize, Deserialize)]
pub struct TrashMetadata {
    pub original_path: String,
    pub trashed_at_ms: u64,
    pub file_name: String,
    pub is_dir: bool,
}

/// Move `canonical` into `trash_dir`, generating a unique name and sidecar JSON
/// metadata file (`<trashed_name>.meta.json`) recording original path and timestamp.
///
/// The sidecar is written **before** anything moves, so whatever lands in the
/// trash always carries its original path. A plain rename is tried first; only
/// a cross-device rename (`EXDEV`) falls back to copy + remove — any other
/// rename error (`EACCES`, `EINVAL` for a folder moved into its own subtree,
/// `EBUSY`) is reported as is, with nothing copied. The copy refuses anything
/// that is not a regular file, a directory or a symlink (a FIFO would block
/// the copy in `open()` forever), and when removing the original fails
/// partway the full copy and its sidecar stay in the trash and the error says
/// the original may be partly deleted.
///
/// The caller decides *what* may be trashed (the daemon's `fs_trash` refuses
/// allowlist roots, the data dir and its ancestors, the home): this only moves.
pub async fn trash(canonical: &Path, trash_dir: &Path) -> Result<(), String> {
    let canonical = canonical.to_path_buf();
    let trash_dir = trash_dir.to_path_buf();

    tokio::task::spawn_blocking(move || {
        trash_blocking(&canonical, &trash_dir, move_path_with_fallback)
    })
    .await
    .map_err(|e| format!("trash task join failed: {e}"))?
}

/// Why a move into the trash failed, and whether the source was touched.
#[derive(Debug)]
enum MoveError {
    /// Nothing moved: the source is as it was and none of it is in the trash.
    Untouched(String),
    /// The source was copied in full, but removing it failed partway: the full
    /// copy is in the trash, the source may be partly deleted.
    SourcePartlyRemoved(String),
}

/// [`trash`]'s body, with the mover injectable so the copy fallback can be
/// tested without a second filesystem.
fn trash_blocking(
    canonical: &Path,
    trash_dir: &Path,
    mv: impl Fn(&Path, &Path, bool) -> Result<(), MoveError>,
) -> Result<(), String> {
    // Ensure trash directory exists with mode 0700 permissions
    create_secure_trash_dir(trash_dir)?;

    let meta = std::fs::symlink_metadata(canonical)
        .map_err(|e| format!("cannot trash nonexistent path {}: {e}", canonical.display()))?;

    let is_dir = meta.is_dir();
    let orig_name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("item")
        .to_string();

    let id = uuid::Uuid::now_v7();
    let trashed_name = format!("{id}_{orig_name}");
    let dest_path = trash_dir.join(&trashed_name);
    let sidecar_path = trash_dir.join(format!("{trashed_name}.meta.json"));

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let metadata = TrashMetadata {
        original_path: canonical.to_string_lossy().into_owned(),
        trashed_at_ms: now_ms,
        file_name: orig_name,
        is_dir,
    };

    let meta_bytes = serde_json::to_vec_pretty(&metadata)
        .map_err(|e| format!("serialize trash metadata: {e}"))?;

    // The sidecar first: whatever reaches the trash, even half a move, is
    // recoverable by its original path.
    write_new_file(&sidecar_path, &meta_bytes)
        .map_err(|e| format!("write sidecar metadata: {e}"))?;

    match mv(canonical, &dest_path, is_dir) {
        Ok(()) => Ok(()),
        Err(MoveError::Untouched(e)) => {
            let _ = std::fs::remove_file(&sidecar_path);
            Err(e)
        }
        Err(MoveError::SourcePartlyRemoved(e)) => Err(format!(
            "{e}; a full copy is in the trash as {trashed_name} (with its metadata), \
             but the original at {} may be partly deleted",
            canonical.display()
        )),
    }
}

fn write_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}

fn create_secure_trash_dir(trash_dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        builder.mode(0o700);
        if let Err(e) = builder.create(trash_dir) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(format!("create trash dir {}: {e}", trash_dir.display()));
            }
        }
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(trash_dir) {
            let mut perms = meta.permissions();
            perms.set_mode(0o700);
            let _ = std::fs::set_permissions(trash_dir, perms);
        }
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(trash_dir)
            .map_err(|e| format!("create trash dir {}: {e}", trash_dir.display()))?;
    }
    Ok(())
}

/// A rename, falling back to copy + remove **only** when the rename failed
/// because source and trash are on different filesystems.
fn move_path_with_fallback(src: &Path, dst: &Path, is_dir: bool) -> Result<(), MoveError> {
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if is_cross_device(&e) => copy_then_remove(src, dst, is_dir),
        Err(e) => Err(MoveError::Untouched(format!("move into trash failed: {e}"))),
    }
}

fn is_cross_device(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        e.raw_os_error() == Some(libc::EXDEV)
    }
    #[cfg(windows)]
    {
        // ERROR_NOT_SAME_DEVICE
        e.raw_os_error() == Some(17)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = e;
        false
    }
}

/// The cross-device move of a link: another one like it, then this one goes.
fn relink_then_remove(src: &Path, dst: &Path) -> Result<(), MoveError> {
    #[cfg(unix)]
    let made = std::fs::read_link(src).and_then(|to| std::os::unix::fs::symlink(to, dst));
    #[cfg(not(unix))]
    let made: std::io::Result<()> = Err(std::io::ErrorKind::Unsupported.into());
    let _ = dst;
    made.map_err(|e| MoveError::Untouched(format!("cross-device move of a link failed: {e}")))?;
    std::fs::remove_file(src).map_err(|e| {
        let _ = std::fs::remove_file(dst);
        MoveError::Untouched(format!("remove original after copy failed: {e}"))
    })
}

/// The cross-device move. A copy that fails is removed, leaving the source
/// untouched; only a directory whose removal fails partway leaves both.
fn copy_then_remove(src: &Path, dst: &Path, is_dir: bool) -> Result<(), MoveError> {
    if dst.starts_with(src) {
        // A copy into its own subtree would re-copy its output until the path
        // or the disk ran out.
        return Err(MoveError::Untouched(format!(
            "cannot move {} into itself",
            src.display()
        )));
    }
    if std::fs::symlink_metadata(src).is_ok_and(|m| m.is_symlink()) {
        return relink_then_remove(src, dst);
    }
    if is_dir {
        if let Err(e) = copy_dir_recursive(src, dst) {
            let _ = std::fs::remove_dir_all(dst);
            return Err(MoveError::Untouched(format!(
                "cross-device copy failed: {e}"
            )));
        }
        std::fs::remove_dir_all(src).map_err(|e| {
            MoveError::SourcePartlyRemoved(format!("remove original after copy failed: {e}"))
        })
    } else {
        if let Err(e) = copy_regular_file(src, dst) {
            let _ = std::fs::remove_file(dst);
            return Err(MoveError::Untouched(format!(
                "cross-device copy failed: {e}"
            )));
        }
        if let Err(e) = std::fs::remove_file(src) {
            // One file: the original is intact, so drop the copy.
            let _ = std::fs::remove_file(dst);
            return Err(MoveError::Untouched(format!(
                "remove original after copy failed: {e}"
            )));
        }
        Ok(())
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if ft.is_symlink() {
            #[cfg(unix)]
            {
                let link_target = std::fs::read_link(&from)?;
                std::os::unix::fs::symlink(&link_target, &to)?;
            }
            #[cfg(not(unix))]
            {
                std::fs::copy(&from, &to)?;
            }
        } else {
            copy_regular_file(&from, &to)?;
        }
    }
    Ok(())
}

fn not_regular(path: &Path) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        format!(
            "{} is not a regular file (a FIFO, socket or device); refusing to copy it",
            path.display()
        ),
    )
}

/// `std::fs::copy` for a regular file only. `std::fs::copy` opens its source
/// with a blocking `open()`, which on a FIFO waits for a writer forever and
/// pins the blocking thread. This refuses anything `lstat` says is not a
/// regular file, then opens non-blocking without following a symlink and
/// checks the opened descriptor again, so a file swapped for a FIFO between
/// the two cannot block either. Permissions are carried over, as
/// `std::fs::copy` does.
fn copy_regular_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(from)?.is_file() {
        return Err(not_regular(from));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut src = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY)
            .open(from)?;
        let meta = src.metadata()?;
        if !meta.is_file() {
            return Err(not_regular(from));
        }
        let mut dst = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(to)?;
        std::io::copy(&mut src, &mut dst)?;
        dst.set_permissions(meta.permissions())?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::copy(from, to).map(|_| ())
    }
}

#[cfg(all(test, unix))]
mod trash_tests {
    //! The trash mover on its own: which rename errors may fall back to a
    //! copy, what a partial copy + remove leaves, and that a FIFO never
    //! blocks. Cross-device is forced by calling `copy_then_remove` (the
    //! `EXDEV` branch) directly, so no second filesystem is needed.

    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    fn is_root() -> bool {
        // SAFETY: geteuid has no preconditions.
        unsafe { libc::geteuid() == 0 }
    }

    fn mkfifo(p: &Path) {
        let c = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir)
            .map(|rd| {
                rd.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    }

    /// Run `f` on a thread and fail (instead of hanging the suite) if it
    /// does not return within 10s.
    fn bounded<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(Duration::from_secs(10))
            .expect("the trash mover blocked (a FIFO opened for reading?)")
    }

    #[test]
    fn a_link_goes_to_another_file_system_as_a_link() {
        let tmp = tempfile::TempDir::new().unwrap();
        let at = |n: &str| tmp.path().join(n);
        std::fs::create_dir(at("dir")).unwrap();
        std::fs::write(at("dir/in"), "in").unwrap();
        for (name, to) in [("folder", "dir"), ("file", "dir/in"), ("broken", "gone")] {
            std::os::unix::fs::symlink(to, at(name)).unwrap();
            let there = at(&format!("{name}-there"));
            copy_then_remove(&at(name), &there, false).unwrap();
            assert_eq!(std::fs::read_link(&there).unwrap(), Path::new(to));
            assert!(at(name).symlink_metadata().is_err());
        }
        assert_eq!(std::fs::read_to_string(at("dir/in")).unwrap(), "in");
    }

    /// Regression: a folder renamed into its own subtree fails with EINVAL.
    /// That is not a cross-device move, so it must not fall back to a copy
    /// (which recursed into its own output until ENAMETOOLONG / ENOSPC).
    #[test]
    fn a_non_cross_device_rename_error_never_falls_back_to_a_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("tree");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("sub/f.txt"), b"f").unwrap();
        let dst = src.join("sub/into-itself");

        let r = bounded({
            let (src, dst) = (src.clone(), dst.clone());
            move || move_path_with_fallback(&src, &dst, true)
        });
        assert!(matches!(r, Err(MoveError::Untouched(_))), "{r:?}");
        assert!(!dst.exists(), "nothing may be copied into the source");
        assert_eq!(names(&src.join("sub")), ["f.txt"]);

        // And the copy fallback itself refuses a destination inside its source.
        let r = copy_then_remove(&src, &dst, true);
        assert!(matches!(r, Err(MoveError::Untouched(_))), "{r:?}");
        assert!(!dst.exists());
    }

    /// Regression: EACCES on the rename used to fall back to copy + remove,
    /// leaving a copy in the trash with no sidecar. Now nothing is left.
    #[test]
    fn a_permission_denied_rename_leaves_nothing_in_the_trash() {
        if is_root() {
            return; // root ignores the 0555 that makes the rename fail
        }
        let tmp = tempfile::tempdir().unwrap();
        let rodir = tmp.path().join("rodir");
        let trash = tmp.path().join("trash");
        std::fs::create_dir(&rodir).unwrap();
        let f = rodir.join("f.txt");
        std::fs::write(&f, b"keep").unwrap();
        std::fs::set_permissions(&rodir, std::fs::Permissions::from_mode(0o555)).unwrap();

        let r = trash_blocking(&f, &trash, move_path_with_fallback);
        std::fs::set_permissions(&rodir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let e = r.unwrap_err();
        assert!(e.contains("Permission denied"), "{e}");
        assert_eq!(std::fs::read(&f).unwrap(), b"keep");
        assert!(names(&trash).is_empty(), "trash: {:?}", names(&trash));
    }

    /// Regression: when removing the original fails partway, the sidecar must
    /// already be in the trash next to the full copy, and the error must say
    /// the original may be partly deleted.
    #[test]
    fn a_partial_remove_keeps_the_full_copy_and_its_sidecar() {
        if is_root() {
            return; // root can delete inside a 0555 directory
        }
        let tmp = tempfile::tempdir().unwrap();
        let xp = tmp.path().join("xp");
        let trash = tmp.path().join("trash");
        std::fs::create_dir_all(xp.join("locked")).unwrap();
        std::fs::write(xp.join("a.txt"), b"a").unwrap();
        std::fs::write(xp.join("z.txt"), b"z").unwrap();
        std::fs::write(xp.join("locked/b.txt"), b"b").unwrap();
        let locked = xp.join("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();

        // Force the cross-device branch.
        let r = trash_blocking(&xp, &trash, copy_then_remove);
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();

        let e = r.unwrap_err();
        assert!(e.contains("may be partly deleted"), "{e}");
        let listed = names(&trash);
        let item = listed
            .iter()
            .find(|n| n.ends_with("_xp"))
            .unwrap_or_else(|| panic!("copy missing: {listed:?}"));
        let sidecar = listed
            .iter()
            .find(|n| n.ends_with("_xp.meta.json"))
            .unwrap_or_else(|| panic!("sidecar missing: {listed:?}"));
        let copy = trash.join(item);
        assert_eq!(std::fs::read(copy.join("a.txt")).unwrap(), b"a");
        assert_eq!(std::fs::read(copy.join("z.txt")).unwrap(), b"z");
        assert_eq!(std::fs::read(copy.join("locked/b.txt")).unwrap(), b"b");
        let meta: TrashMetadata =
            serde_json::from_slice(&std::fs::read(trash.join(sidecar)).unwrap()).unwrap();
        assert_eq!(meta.original_path, xp.to_string_lossy());
        assert!(meta.is_dir);
        assert!(meta.trashed_at_ms > 0);
    }

    /// A move that fails cleanly removes the sidecar it wrote first.
    #[test]
    fn a_clean_failure_removes_the_sidecar() {
        let tmp = tempfile::tempdir().unwrap();
        let trash = tmp.path().join("trash");
        let f = tmp.path().join("f.txt");
        std::fs::write(&f, b"f").unwrap();
        let r = trash_blocking(&f, &trash, |_, _, _| {
            Err(MoveError::Untouched("nope".into()))
        });
        assert_eq!(r.unwrap_err(), "nope");
        assert!(names(&trash).is_empty(), "{:?}", names(&trash));
        assert!(f.exists());
    }

    /// Regression: the copy fallback opened a FIFO for reading and blocked
    /// in `open()` forever, pinning a blocking thread and stopping the daemon
    /// from shutting down. It must refuse it at once and leave the source.
    #[test]
    fn a_fifo_is_refused_without_blocking() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("xfifo");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("k.txt"), b"k").unwrap();
        mkfifo(&dir.join("pipe"));
        let dst = tmp.path().join("trash-copy");

        let r = bounded({
            let (dir, dst) = (dir.clone(), dst.clone());
            move || copy_then_remove(&dir, &dst, true)
        });
        match r {
            Err(MoveError::Untouched(e)) => assert!(e.contains("not a regular file"), "{e}"),
            other => panic!("{other:?}"),
        }
        assert!(!dst.exists(), "a failed copy is cleaned up");
        assert_eq!(names(&dir), ["k.txt", "pipe"]);

        // A FIFO trashed on its own, across devices.
        let lone = tmp.path().join("lone-pipe");
        mkfifo(&lone);
        let dst = tmp.path().join("lone-copy");
        let r = bounded({
            let (lone, dst) = (lone.clone(), dst.clone());
            move || copy_then_remove(&lone, &dst, false)
        });
        assert!(matches!(r, Err(MoveError::Untouched(_))), "{r:?}");
        assert!(!dst.exists());
        assert!(std::fs::symlink_metadata(&lone).is_ok());
    }

    /// The copy fallback carries a regular file's bytes and mode across.
    #[test]
    fn the_copy_fallback_moves_a_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("t");
        std::fs::create_dir_all(src.join("d")).unwrap();
        std::fs::write(src.join("d/x.sh"), b"#!/bin/sh").unwrap();
        std::fs::set_permissions(src.join("d/x.sh"), std::fs::Permissions::from_mode(0o750))
            .unwrap();
        std::os::unix::fs::symlink("d/x.sh", src.join("ln")).unwrap();
        let dst = tmp.path().join("moved");
        copy_then_remove(&src, &dst, true).unwrap();
        assert!(!src.exists());
        assert_eq!(std::fs::read(dst.join("d/x.sh")).unwrap(), b"#!/bin/sh");
        let mode = std::fs::metadata(dst.join("d/x.sh"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o750);
        assert_eq!(
            std::fs::read_link(dst.join("ln")).unwrap(),
            Path::new("d/x.sh")
        );
    }

    #[test]
    fn preview_cap_refuses_over_the_limit_only() {
        assert!(check_preview_size(FS_PREVIEW_MAX_BYTES).is_ok());
        let e = check_preview_size(FS_PREVIEW_MAX_BYTES + 1).unwrap_err();
        assert!(e.starts_with(PREVIEW_TOO_LARGE));
        assert_eq!(preview_too_large_size(&e), Some(FS_PREVIEW_MAX_BYTES + 1));
        // `respond` prefixes the command name; the size still parses.
        assert_eq!(
            preview_too_large_size(&format!("fs_read: {e}")),
            Some(FS_PREVIEW_MAX_BYTES + 1)
        );
        assert_eq!(preview_too_large_size("read failed: nope"), None);
    }

    #[test]
    fn what_windows_says_of_a_file_is_put_in_words_of_ours() {
        assert_eq!(windows_reason(32), Some("file_in_use"));
        assert_eq!(windows_reason(21), Some("drive_away"));
        assert_eq!(windows_reason(362), Some("cloud_away"));
        // Not there, not allowed: said by their own text and kind.
        assert_eq!((windows_reason(2), windows_reason(5)), (None, None));
        for (path, drive) in [
            (r"Z:\work\a.pdf", Some(r"Z:\")),
            ("z:/work/a.pdf", Some(r"z:\")),
            (r"\\?\Z:\a", Some(r"Z:\")),
            (r"\\nas\files\a.pdf", Some(r"\\nas\files\")),
            ("//nas/files/a.pdf", Some(r"\\nas\files\")),
            ("a.pdf", None),
            ("/home/a.pdf", None),
        ] {
            assert_eq!(windows_drive_of(path).as_deref(), drive, "{path}");
        }
        // Kept online; there and pinned; an archive bit; a network drive's own.
        assert!(online_only_attributes(0x0040_0020));
        assert!(online_only_attributes(0x0004_0000));
        assert!(!online_only_attributes(0x0008_0020));
        assert!(!online_only_attributes(0x0000_1020));
    }

    #[tokio::test]
    async fn read_says_when_it_is_not_allowed_and_keeps_the_systems_words() {
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(why(&denied).starts_with("file_denied: "));
        let tmp = tempfile::tempdir().unwrap();
        let gone = tmp.path().join("gone.txt");
        let resolve = |p: &str| -> Result<PathBuf, String> { Ok(PathBuf::from(p)) };
        let e = read(&resolve, gone.to_str().unwrap(), false).await.unwrap_err();
        assert!(e.starts_with("read failed: ") && e.contains("(os error 2)"), "{e}");
    }

    #[tokio::test]
    async fn read_refuses_a_big_file_and_stat_reports_its_size() {
        let tmp = tempfile::tempdir().unwrap();
        let big = tmp.path().join("big.bin");
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(FS_PREVIEW_MAX_BYTES + 1).unwrap(); // sparse, costs no disk
        let small = tmp.path().join("small.txt");
        std::fs::write(&small, b"hi").unwrap();
        let resolve = |p: &str| -> Result<PathBuf, String> { Ok(PathBuf::from(p)) };
        let e = read(&resolve, big.to_str().unwrap(), false).await.unwrap_err();
        assert_eq!(preview_too_large_size(&e), Some(FS_PREVIEW_MAX_BYTES + 1));
        let ok = read(&resolve, small.to_str().unwrap(), false).await.unwrap();
        assert_eq!(ok.bytes, b"hi");
        let print = ok.print.clone();
        let framed = ok.framed();
        let note = u32::from_le_bytes(framed[..4].try_into().unwrap()) as usize;
        let said: serde_json::Value = serde_json::from_slice(&framed[4..4 + note]).unwrap();
        assert_eq!(said, serde_json::json!({ "mime": "text/plain", "print": print }));
        assert_eq!(&framed[4 + note..], b"hi");
        let st = stat(&resolve, big.to_str().unwrap()).await.unwrap();
        assert_eq!(st.size, FS_PREVIEW_MAX_BYTES + 1);
        assert!(!st.is_dir);
        assert!(
            stat(&resolve, tmp.path().to_str().unwrap())
                .await
                .unwrap()
                .is_dir
        );
    }
}

#[cfg(all(test, unix))]
mod rename_tests {
    use super::*;
    use std::fs;

    fn as_is(p: &str) -> Result<PathBuf, String> {
        Ok(PathBuf::from(p))
    }

    /// Several take one free name at the same moment. With the check and the
    /// rename as two steps, more than one finds it free, and the last replaces
    /// the others' files.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn of_several_renames_to_one_name_exactly_one_wins_and_no_file_is_lost() {
        const EACH: usize = 8;
        let tmp = tempfile::tempdir().unwrap();
        for round in 0..100 {
            let dir = tmp.path().join(round.to_string());
            fs::create_dir(&dir).unwrap();
            let start = std::sync::Arc::new(tokio::sync::Barrier::new(EACH));
            let tasks: Vec<_> = (0..EACH)
                .map(|i| {
                    let from = dir.join(format!("from-{i}"));
                    fs::write(&from, i.to_string()).unwrap();
                    let start = start.clone();
                    tokio::spawn(async move {
                        start.wait().await;
                        rename(&as_is, &as_is, &from.to_string_lossy(), "to", None).await
                    })
                })
                .collect();
            let mut won = 0;
            for t in tasks {
                match t.await.unwrap() {
                    Ok(_) => won += 1,
                    Err(e) => assert!(e.starts_with("destination exists: "), "{e}"),
                }
            }
            assert_eq!(won, 1, "round {round}");
            assert_eq!(fs::read_dir(&dir).unwrap().count(), EACH, "round {round}");
        }
    }

    /// What `rename` lets through where case doesn't count. Here both names
    /// exist, as they seem to there; a real one needs macOS or Windows.
    #[test]
    fn only_the_same_file_by_another_case_counts_as_recasing() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |n: &str| tmp.path().join(n);
        for n in ["a.html", "A.html", "b.html"] {
            fs::write(at(n), n).unwrap();
        }
        std::os::unix::fs::symlink("a.html", at("A.HTML")).unwrap();
        let from = at("a.html");
        assert!(recases(&from, &from, &at("A.html")));
        assert!(!recases(&from, &from, &at("a.html")), "the same name");
        assert!(!recases(&from, &from, &at("b.html")), "another name");
        assert!(!recases(&from, &from, &at("A.HTML")), "a link beside it");
        assert!(
            !recases(&from, &at("A.html"), &at("A.html")),
            "another file"
        );
    }
}
