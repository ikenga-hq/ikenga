//! File-system watcher pool. One `FsWatchManager` instance per consumer,
//! holding a `DashMap<String, WatcherEntry>` keyed by short uuid (the
//! "watcher id" the frontend sees).
//!
//! # Two consumers, one core
//!
//! The desktop app owns one manager as Tauri state and emits each change on
//! `fs://{watcher_id}` through the webview event bus. The headless daemon
//! owns one manager *per `/ws/fs` connection* and writes each change down
//! that socket. Neither of those belongs in here, so the watcher takes an
//! [`FsEventSink`] instead of an `AppHandle`: this module compiles into the
//! daemon (no `wry`, no `tauri::Wry`), and the emit-backed sink is the only
//! part gated behind `feature = "desktop"`.
//!
//! # The allowlist is re-checked per event, not per watch
//!
//! `path_allow::resolve_allowlisted` canonicalizes the watch ROOT once, at
//! watch time. That is not enough: a symlinked directory planted inside a
//! watched root makes the kernel report paths whose canonical form sits
//! outside every allowed root, and on a network socket those paths are a leak
//! of filenames and write timing to whoever holds the token. Every reported
//! path therefore goes back through `path_allow::check_allowlisted` before it
//! reaches a sink, and the canonical form is what gets emitted.
//!
//! # Debouncing, and what it costs
//!
//! Events come from `notify-debouncer-mini` (the same 250 ms debouncer
//! `pkg::file_watcher` uses), not from raw `notify`. An editor's
//! write-temp-then-rename fires a burst of events for one logical save; 1:1
//! forwarding would put every one of them on the wire.
//!
//! The debouncer collapses that burst to one event per path and **drops
//! notify's `EventKind` doing it** — `DebouncedEvent` carries only a path and
//! `Any`/`AnyContinuous`. So `ChangeKind` is reconstructed from the filesystem
//! state after the window closes; see [`classify`] for exactly how, and for
//! the one case where it can be wrong.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use anyhow::{anyhow, Context, Result};
use dashmap::DashMap;
use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use uuid::Uuid;

/// Matches `pkg::file_watcher::DEBOUNCE_WINDOW`. Long enough to swallow an
/// editor's save burst, short enough that a hot-reload still feels immediate.
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(250);

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Create,
    Modify,
    Remove,
    /// No longer produced: the debouncer discards notify's event kind, so a
    /// rename now surfaces as `Remove` on the old path and `Create` on the
    /// new one. Kept because `FileChange['kind']` in `src/lib/tauri-cmd.ts`
    /// still declares it and no consumer branches on it.
    Rename,
}

#[derive(Debug, Serialize, Clone)]
pub struct FileChange {
    pub kind: ChangeKind,
    /// Canonical absolute path — the form that passed the allowlist check,
    /// not the raw string `notify` reported.
    pub path: String,
}

/// Where a watcher's changes go. The manager knows nothing about webview
/// events or WebSockets; it hands each change to one of these.
///
/// Implementors are called from the debouncer's own thread, so `emit` must not
/// block: the desktop sink is a fire-and-forget `AppHandle::emit`, the daemon
/// sink an unbounded channel send.
pub trait FsEventSink: Send + Sync + 'static {
    fn emit(&self, watcher_id: &str, change: FileChange);
}

/// Folders watched alone share one OS watcher, because each one costs threads
/// and, on Linux, an inotify instance, of which a user gets 128 in all.
///
/// Not on macOS: FSEvents restarts the whole stream whenever a folder is added
/// or removed, and what happens in between is lost.
const SHARE: bool = !cfg!(target_os = "macos");

enum WatcherEntry {
    /// Holding the debouncer keeps the watch alive; dropping it sends the
    /// shutdown message that ends its worker thread. There is no separate
    /// forwarder thread or stop channel any more — the callback runs on the
    /// debouncer's thread and calls the sink directly.
    Own {
        _debouncer: Debouncer<RecommendedWatcher>,
        shallow: bool,
    },
    /// One of the folders in [`FsWatchManager::shared`], or one file in it.
    Shared { folder: PathBuf, file: bool },
}

/// Who asked for a watch, and what it has reported.
struct Watching {
    id: String,
    sink: Arc<dyn FsEventSink>,
    since: SystemTime,
    seen: HashSet<PathBuf>,
    /// The one file it is about, as the OS names it. `None`: all in the folder.
    only: Option<PathBuf>,
}

impl Watching {
    fn new(sink: Arc<dyn FsEventSink>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            sink,
            since: SystemTime::now(),
            seen: HashSet::new(),
            only: None,
        }
    }

    fn report(&mut self, canonical: &Path) {
        let kind = classify(canonical, self.since, &mut self.seen);
        let path = canonical.to_string_lossy().into_owned();
        self.sink.emit(&self.id, FileChange { kind, path });
    }
}

/// Folder → who watches it.
type Folders = Arc<Mutex<HashMap<PathBuf, Vec<Watching>>>>;

/// How many watches are live, by what they cost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    /// One folder alone.
    pub shallow: usize,
    /// A file, or a folder with everything below it.
    pub deep: usize,
}

/// The per-event check (see the module docs).
type Check = fn(&Path) -> Result<PathBuf>;

pub struct FsWatchManager {
    check: Check,
    watchers: DashMap<String, WatcherEntry>,
    folders: Folders,
    /// Made for the first folder, dropped with the last.
    shared: Mutex<Option<Debouncer<RecommendedWatcher>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A debouncer that hands `report` each changed path, as the OS named it and
/// in the canonical form that passed the allowlist.
fn debounced(
    check: Check,
    mut report: impl FnMut(&Path, &Path) + Send + 'static,
) -> Result<Debouncer<RecommendedWatcher>> {
    new_debouncer(DEBOUNCE_WINDOW, move |res: DebounceEventResult| {
        let events = match res {
            Ok(events) => events,
            Err(e) => {
                tracing::debug!("[fs_watch] watcher error: {e}");
                return;
            }
        };
        for ev in events {
            // Per-event allowlist re-check. See the module docs — the
            // watch root's canonicalisation does not cover the paths the
            // kernel reports underneath it.
            match check(&ev.path) {
                Ok(canonical) => report(&ev.path, &canonical),
                Err(e) => {
                    tracing::debug!("[fs_watch] dropping event for {}: {e}", ev.path.display())
                }
            }
        }
    })
    .context("create fs debouncer")
}

/// Tell everyone who watches the folder `raw` is in.
fn route(folders: &Mutex<HashMap<PathBuf, Vec<Watching>>>, raw: &Path, canonical: &Path) {
    let Some(folder) = raw.parent() else { return };
    for w in lock(folders).get_mut(folder).into_iter().flatten() {
        if w.only.as_deref().is_none_or(|f| f == raw) {
            w.report(canonical);
        }
    }
}

impl FsWatchManager {
    pub fn new() -> Self {
        Self {
            check: crate::path_allow::check_allowlisted,
            watchers: DashMap::new(),
            folders: Default::default(),
            shared: Mutex::new(None),
        }
    }

    /// Start watching `path`, delivering debounced, allowlist-checked changes
    /// to `sink`. Returns the watcher id.
    ///
    /// `path` is expected to have come through
    /// `path_allow::resolve_allowlisted` already — this call re-checks the
    /// paths the watcher *reports*, which is a different guarantee.
    ///
    /// A file is still watched after another took its place under its name. A
    /// folder is watched with everything below it, unless `shallow`. A
    /// recursive watch costs one OS watch per folder on Linux, so one over a
    /// project with `node_modules` can use up the machine's limit.
    pub fn watch_with_sink(
        &self,
        path: &Path,
        shallow: bool,
        sink: Arc<dyn FsEventSink>,
    ) -> Result<String> {
        let mut watching = Watching::new(sink);
        let id = watching.id.clone();
        if SHARE && shallow && path.is_dir() {
            self.watch_folder(path, watching)?;
            let folder = path.to_path_buf();
            self.watchers.insert(
                id.clone(),
                WatcherEntry::Shared {
                    folder,
                    file: false,
                },
            );
            return Ok(id);
        }
        // A file, by way of its folder. To Linux a watched file is that one on
        // disk, whatever its name: replaced, as editors and agents do and our
        // own save does, it would be the last change we heard of.
        if let (true, true, Some(folder)) = (SHARE, path.is_file(), path.parent()) {
            watching.only = Some(path.to_path_buf());
            self.watch_folder(folder, watching)?;
            let folder = folder.to_path_buf();
            self.watchers
                .insert(id.clone(), WatcherEntry::Shared { folder, file: true });
            return Ok(id);
        }
        let mut debouncer = debounced(self.check, move |_, canonical| watching.report(canonical))?;
        debouncer
            .watcher()
            .watch(path, mode_for(path, shallow))
            .with_context(|| format!("watch {}", path.display()))?;
        self.watchers.insert(
            id.clone(),
            WatcherEntry::Own {
                _debouncer: debouncer,
                shallow: shallow && path.is_dir(),
            },
        );
        Ok(id)
    }

    fn watch_folder(&self, path: &Path, watching: Watching) -> Result<()> {
        let mut shared = lock(&self.shared);
        let debouncer = match &mut *shared {
            Some(d) => d,
            none => {
                let folders = self.folders.clone();
                none.insert(debounced(self.check, move |raw, canonical| {
                    route(&folders, raw, canonical)
                })?)
            }
        };
        // Also when it is watched already: a folder that was deleted and made
        // again is a new one to the OS.
        let watched = debouncer.watcher().watch(path, RecursiveMode::NonRecursive);
        if let Err(e) = watched {
            if lock(&self.folders).is_empty() {
                *shared = None;
            }
            return Err(e).with_context(|| format!("watch {}", path.display()));
        }
        lock(&self.folders)
            .entry(path.to_path_buf())
            .or_default()
            .push(watching);
        Ok(())
    }

    fn unwatch_folder(&self, path: &Path, id: &str) {
        let mut shared = lock(&self.shared);
        let last = {
            let mut folders = lock(&self.folders);
            let Some(watching) = folders.get_mut(path) else {
                return;
            };
            watching.retain(|w| w.id != id);
            if !watching.is_empty() {
                return;
            }
            folders.remove(path);
            folders.is_empty()
        };
        if last {
            *shared = None;
        } else if let Some(d) = &mut *shared {
            // Fails when the folder is gone, and its watch with it.
            let _ = d.watcher().unwatch(path);
        }
    }

    pub fn unwatch(&self, id: &str) -> Result<()> {
        match self.watchers.remove(id) {
            // Dropping the entry drops the debouncer, which stops the watch.
            Some((_, WatcherEntry::Own { .. })) => Ok(()),
            Some((_, WatcherEntry::Shared { folder, .. })) => {
                self.unwatch_folder(&folder, id);
                Ok(())
            }
            None => Err(anyhow!("unknown watcher id: {id}")),
        }
    }

    /// Live watches. The daemon caps how many one socket may hold.
    pub fn counts(&self) -> Counts {
        let shallow = self
            .watchers
            .iter()
            .filter(|w| {
                matches!(
                    **w,
                    WatcherEntry::Shared { file: false, .. }
                        | WatcherEntry::Own { shallow: true, .. }
                )
            })
            .count();
        Counts {
            shallow,
            deep: self.watchers.len() - shallow,
        }
    }

    pub fn len(&self) -> usize {
        self.watchers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.watchers.is_empty()
    }
}

impl Default for FsWatchManager {
    fn default() -> Self {
        Self::new()
    }
}

fn mode_for(path: &Path, shallow: bool) -> RecursiveMode {
    if path.is_dir() && !shallow {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    }
}

/// Reconstruct a [`ChangeKind`] from the filesystem state after the debounce
/// window closed.
///
/// - Path is gone → `Remove` (and it leaves `seen`, so a re-create later reads
///   as `Create` again).
/// - Path exists and this watcher has reported on it before → `Modify`.
/// - Path exists and this is its first report → `Create` if the filesystem
///   says it was born after the watch started, else `Modify`.
///
/// This is a *different* answer from the raw event stream, and in the cases
/// where they differ it is the more useful one: a file created and deleted
/// inside one window now reads `remove`, where raw notify would have reported
/// `create` for a file that no longer exists.
///
/// **Where it can be wrong:** on a filesystem with no birth time (`created()`
/// returns `Unsupported` — some older ext4 without `statx` btime, several
/// network mounts) the first report for a path always reads `Create`, so the
/// first edit to a pre-existing file looks like a creation. The consumer that
/// cares is `src/shell/artifact-wizard/scaffold.ts`, which fires on
/// `kind === 'create'`; on such a filesystem it can fire early. Everything
/// else in the frontend ignores `kind` entirely.
///
/// `symlink_metadata` rather than `metadata` so the creation of a symlink is
/// reported as a create rather than as a remove of its dangling target.
fn classify(path: &Path, watch_start: SystemTime, seen: &mut HashSet<PathBuf>) -> ChangeKind {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        seen.remove(path);
        return ChangeKind::Remove;
    };
    // `insert` returns false when the path was already present.
    if !seen.insert(path.to_path_buf()) {
        return ChangeKind::Modify;
    }
    match meta.created() {
        Ok(born) if born < watch_start => ChangeKind::Modify,
        _ => ChangeKind::Create,
    }
}

/// Desktop sink: forwards each change onto the webview event bus as
/// `fs://{watcher_id}`, which is what `fsListenWatch` subscribes to.
#[cfg(feature = "desktop")]
pub struct AppHandleSink {
    app: tauri::AppHandle,
}

#[cfg(feature = "desktop")]
impl AppHandleSink {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

#[cfg(feature = "desktop")]
impl FsEventSink for AppHandleSink {
    fn emit(&self, watcher_id: &str, change: FileChange) {
        use tauri::Emitter;
        let _ = self.app.emit(&format!("fs://{watcher_id}"), change);
    }
}

#[cfg(feature = "desktop")]
impl FsWatchManager {
    /// Desktop entry point, kept at its original name and signature so the
    /// `commands::fs` / `commands::claude_config` call sites are unchanged.
    pub fn watch(&self, app: tauri::AppHandle, path: &Path) -> Result<String> {
        self.watch_with_sink(path, false, Arc::new(AppHandleSink::new(app)))
    }
}

#[allow(dead_code)]
pub fn canonicalize_for_watch(path: &str) -> Result<PathBuf> {
    let expanded = shellexpand::full(path)
        .map(|c| c.into_owned())
        .unwrap_or_else(|_| path.to_string());
    Ok(PathBuf::from(expanded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Heard(Mutex<Vec<(String, String)>>);

    impl FsEventSink for Heard {
        fn emit(&self, id: &str, change: FileChange) {
            lock(&self.0).push((id.to_string(), change.path));
        }
    }

    /// Many folders, one OS watcher, and each hears only of its own files.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn folders_watched_alone_share_one_watcher() {
        let tmp = tempfile::TempDir::new().unwrap();
        let heard = Arc::new(Heard::default());
        let mgr = FsWatchManager::new();
        // More than the 128 inotify instances a user gets.
        let watched: Vec<(PathBuf, String)> = (0..300)
            .map(|i| {
                let dir = tmp.path().join(format!("d{i}"));
                std::fs::create_dir(&dir).unwrap();
                let id = mgr.watch_with_sink(&dir, true, heard.clone()).unwrap();
                (dir, id)
            })
            .collect();
        let counts = |shallow, deep| Counts { shallow, deep };
        assert_eq!(mgr.counts(), counts(300, 0));

        let (dir, id) = &watched[7];
        let again = mgr.watch_with_sink(dir, true, heard.clone()).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        route(&mgr.folders, &file, &file);
        route(&mgr.folders, &dir.join("sub/b.txt"), &file);
        let path = file.to_string_lossy().into_owned();
        let both = vec![(id.clone(), path.clone()), (again.clone(), path)];
        assert_eq!(std::mem::take(&mut *lock(&heard.0)), both);

        // One of two letting go leaves the other watching.
        mgr.unwatch(id).unwrap();
        route(&mgr.folders, &file, &file);
        assert_eq!(lock(&heard.0).len(), 1);
        mgr.unwatch(&again).unwrap();
        for (_, id) in watched.iter().filter(|(d, _)| d != dir) {
            mgr.unwatch(id).unwrap();
        }
        assert_eq!(mgr.counts(), counts(0, 0));
        assert!(lock(&mgr.shared).is_none(), "nothing is left running");
        assert!(mgr.unwatch(id).is_err());
    }

    #[test]
    fn only_a_folder_that_is_not_shallow_is_watched_all_the_way_down() {
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("f.txt");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(mode_for(tmp.path(), false), RecursiveMode::Recursive);
        assert_eq!(mode_for(tmp.path(), true), RecursiveMode::NonRecursive);
        assert_eq!(mode_for(&file, false), RecursiveMode::NonRecursive);
    }

    /// A file is replaced, not written into, by many editors and agents, and by
    /// our own save. The one that comes after is still the file being watched.
    #[test]
    fn a_file_is_still_watched_after_it_was_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("round.ts");
        std::fs::write(&file, "0").unwrap();
        std::fs::write(root.join("other.ts"), "0").unwrap();
        let m = FsWatchManager {
            check: |p| Ok(p.to_path_buf()),
            ..FsWatchManager::new()
        };
        let (tx, rx) = std::sync::mpsc::channel();
        struct To(std::sync::Mutex<std::sync::mpsc::Sender<String>>);
        impl FsEventSink for To {
            fn emit(&self, _: &str, c: FileChange) {
                let _ = self.0.lock().unwrap().send(c.path);
            }
        }
        let id = m
            .watch_with_sink(&file, false, Arc::new(To(std::sync::Mutex::new(tx))))
            .unwrap();
        for n in 1..4 {
            let new = root.join(".new");
            std::fs::write(&new, n.to_string()).unwrap();
            std::fs::rename(&new, &file).unwrap();
            let told = rx.recv_timeout(Duration::from_secs(5));
            assert_eq!(
                told.as_deref(),
                Ok(file.to_str().unwrap()),
                "replaced {n} times"
            );
            // The debouncer may tell of one change twice, a window apart.
            while rx.recv_timeout(DEBOUNCE_WINDOW * 3).is_ok() {}
        }
        std::fs::write(root.join("other.ts"), "1").unwrap();
        assert!(
            rx.recv_timeout(Duration::from_millis(900)).is_err(),
            "only that file"
        );
        assert_eq!(
            m.counts(),
            Counts {
                shallow: 0,
                deep: 1
            }
        );
        m.unwatch(&id).unwrap();
        std::fs::write(&file, "9").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(900)).is_err());
    }

    #[test]
    fn a_missing_path_classifies_as_remove_and_leaves_seen() {
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("gone.txt");
        let mut seen = HashSet::new();
        seen.insert(file.clone());

        assert_eq!(
            classify(&file, SystemTime::now(), &mut seen),
            ChangeKind::Remove
        );
        assert!(
            !seen.contains(&file),
            "a removed path must leave `seen` so a re-create reads as create"
        );
    }

    /// A file that existed before the watch started reads as `modify` on
    /// its first report — the case the wizard's `kind === 'create'` filter
    /// must not trip over.
    #[test]
    fn a_pre_existing_file_reads_as_modify_not_create() {
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("f.txt");
        std::fs::write(&file, b"x").unwrap();
        // Birth-time resolution can be coarse; make the gap unambiguous.
        std::thread::sleep(Duration::from_millis(20));
        let start = SystemTime::now();

        let mut seen = HashSet::new();
        if std::fs::symlink_metadata(&file).unwrap().created().is_err() {
            // No birth time on this filesystem — documented fallback, and the
            // assertion below cannot hold. See `classify`'s doc comment.
            return;
        }
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Modify);
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Modify);
    }

    #[test]
    fn a_file_born_after_the_watch_started_is_a_create() {
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("new.txt");
        let start = SystemTime::now();
        // Guard against coarse birth-time resolution: the file must be born
        // strictly after `start` for the "born < start" branch to be false.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&file, b"x").unwrap();

        let mut seen = HashSet::new();
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Create);
        // …and the follow-up edit is a modify, because the path is now `seen`.
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Modify);
    }

    #[test]
    fn a_removed_then_recreated_path_reads_create_again() {
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("flap.txt");
        let start = SystemTime::now();
        let mut seen = HashSet::new();

        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Create);
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Modify);

        std::fs::remove_file(&file).unwrap();
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Remove);
        assert!(!seen.contains(&file));

        std::fs::write(&file, b"y").unwrap();
        assert_eq!(classify(&file, start, &mut seen), ChangeKind::Create);
    }

    #[test]
    fn change_kinds_serialize_lowercase_for_the_typescript_union() {
        // `FileChange['kind']` in src/lib/tauri-cmd.ts is
        // 'create' | 'modify' | 'remove' | 'rename'.
        for (kind, want) in [
            (ChangeKind::Create, "create"),
            (ChangeKind::Modify, "modify"),
            (ChangeKind::Remove, "remove"),
            (ChangeKind::Rename, "rename"),
        ] {
            assert_eq!(serde_json::to_string(&kind).unwrap(), format!("\"{want}\""));
        }
    }

    #[test]
    fn a_file_change_serializes_with_the_field_names_typescript_reads() {
        let json = serde_json::to_value(FileChange {
            kind: ChangeKind::Create,
            path: "/tmp/x".into(),
        })
        .unwrap();
        assert_eq!(json["kind"], "create");
        assert_eq!(json["path"], "/tmp/x");
        assert_eq!(json.as_object().unwrap().len(), 2);
    }

    #[test]
    fn unwatch_of_an_unknown_id_is_an_error() {
        let mgr = FsWatchManager::new();
        assert!(mgr.is_empty());
        assert!(mgr.unwatch("nope").is_err());
    }
}
