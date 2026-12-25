//! `/api/rpc` bodies for the shell-state commands served in WP-19 slice 4:
//! notifications, projects, activity-bar pins / sections, artifact comments
//! and studio threads.
//!
//! Same house pattern as `rpc_local`: the arm *names* stay in `rpc.rs`'s
//! dispatch `match` (the parity ratchet reads them there) and delegate here;
//! every body calls the core the desktop `#[tauri::command]` calls
//! (`server::shared::{notifications, projects, activity_bar, comments,
//! studio_threads}`), over the daemon's `--data-dir` `ikenga.db`, and returns
//! the same serialized type — so the JSON shapes are the desktop's by
//! construction.
//!
//! **Arguments.** Each argument is decoded by [`targ`] into the Rust type the
//! desktop command declares, from the camelCase key `tauri-cmd.ts` sends (on
//! the desktop Tauri renames `snake_case` parameters to camelCase keys) or
//! the snake_case spelling, with Tauri's own rules: absent and `null` are the
//! same thing for an `Option`, so `Option<Option<T>>` "clear" semantics are
//! exactly the desktop's (`null` = leave unchanged).
//!
//! **Events.** The desktop emits `projects:active-changed` and relays
//! notification changes as `notifications://changed`. The daemon publishes
//! the same names and payloads on its event bus (`server::events`), which
//! `/ws/events` delivers to the browser: `project_set_active` here, and every
//! notification change through the bus's relay of the process-wide
//! notification channel.
//!
//! **Paths.** Caller-controlled paths never reach past the daemon's fs
//! allowlist (`<data-dir>/fs_roots.json`, the `fs_*` arms' boundary) or out
//! of the project root they name: see [`project_root`] and [`scaffold_root`].
//! The strings that are only stored as keys — a comment's `artifactPath`, a
//! studio thread's `folderPath` — are never opened by any daemon arm; the one
//! stored path something later opens (a comment's `screenshotPath`, which
//! `comment_route` hands to an agent) is confined to the data dir's
//! `pin-screenshots/`, where the daemon's `pin_screenshot_write` (slice 8)
//! writes under a name it mints itself.
//!
//! **Single-user seams (G-PRINCIPAL / WP-20).** Everything here is keyed by
//! the daemon's `--data-dir` and its process home, not by a principal: one
//! project list, one active project, one set of pins, one `mutedKinds` in
//! `<home>/.ikenga/settings.json`. That is correct under G-PRINCIPAL #310's
//! topology B (each principal runs its own daemon with its own data dir); a
//! shared multi-principal daemon would have to key all of it by principal.

use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde_json::Value;

use super::rpc::RpcResponse;
use super::rpc_local::{arg, data_dir, pa_db, respond, settings};
use super::shared::notifications::{mute, ops as notif};
use super::shared::projects::{self, CreateArgs, FsReach, ProjectInventory, ProjectPatch};
use super::shared::{activity_bar, comments, studio_threads};
use super::AppState;

// ─── arguments ───────────────────────────────────────────────────────────────

/// Decode one command argument the way Tauri does: into the type the desktop
/// command declares, from the first of `names` present with a non-null
/// value, or from `null` when none is (which an `Option` takes as `None` and
/// anything else refuses — reported as "required").
pub(super) fn targ<T: DeserializeOwned>(args: &Value, names: &[&str]) -> Result<T, String> {
    match arg(args, names) {
        Some(v) => {
            serde_json::from_value(v.clone()).map_err(|e| format!("invalid `{}`: {e}", names[0]))
        }
        None => {
            serde_json::from_value(Value::Null).map_err(|_| format!("`{}` is required", names[0]))
        }
    }
}

// ─── path boundary ───────────────────────────────────────────────────────────

const NO_ALLOWLIST: &str = "fs allowlist not initialized (the daemon needs --data-dir)";

/// The allowlist the daemon's filesystem arms check a canonical path against,
/// plus the daemon's own state no path may reach whatever the allowlist says
/// (see [`super::reserved`]).
///
/// In production the allowlist is the process-global `crate::fs_roots` set
/// the daemon installs from `<data-dir>/fs_roots.json` at boot — the same
/// boundary the `fs_*` arms enforce, so these arms reach nothing a token
/// holder could not already `fs_read`. Tests pass a local root set, because
/// the global is a `OnceLock` that would pin one set for the whole test
/// binary. The reserved set is attached by `server::router_with` from the
/// router's own `--data-dir`, so every router — tests included — has it.
#[derive(Clone)]
pub(crate) struct PathGuard {
    roots: GuardRoots,
    reserved: std::sync::Arc<super::reserved::Reserved>,
    /// G-ACCESS §4.5.4 (WP-76): a share request's confinement — the shared
    /// project's root, or the one artifact for artifact scope. `None` for
    /// every own-workspace guard. Set only by [`PathGuard::narrowed_to`].
    narrow: Option<std::sync::Arc<Narrow>>,
    /// WP-12: for an artifact-scope share (`Narrow::File`), what READS in the
    /// canonical directory that holds the shared file are admitted
    /// ([`PathGuard::resolve_read`] and friends), so a shared page's sibling
    /// css / images load. Writes, listings and every other resolver stay
    /// exact-file. Set only by [`PathGuard::with_sibling_reads`].
    siblings: Option<Siblings>,
    /// Where a share member's RELATIVE path is joined: the shared project
    /// root. For a tree share it is the narrow root itself; an artifact share
    /// sets it with [`PathGuard::with_share_root`] (artifact paths are
    /// project-relative). `None` everywhere else.
    rel_base: Option<PathBuf>,
}

/// The WP-12 sibling grant of an artifact-scope share (canonical folder).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Siblings {
    /// The shared file sits below the project root: everything under its
    /// folder (assets in `img/` and the like).
    Tree(PathBuf),
    /// The shared file sits directly in the project root: only the files
    /// directly in that folder. A tree grant there would be the whole
    /// project, which an artifact share is not.
    Flat(PathBuf),
}

impl Siblings {
    /// Whether a READ of `canonical` falls inside the grant.
    fn admits(&self, canonical: &Path) -> bool {
        match self {
            Siblings::Tree(d) => canonical.starts_with(d),
            Siblings::Flat(d) => {
                canonical == d.as_path()
                    || (canonical.parent() == Some(d.as_path()) && canonical.is_file())
            }
        }
    }
}

/// What a share member sees for every refused path, missing or forbidden
/// alike (WP-13): one text, one status (`not_found` is a 404), no path.
/// The detail goes to the tracing log.
pub(crate) const SHARE_REFUSAL: &str = "not_found: no such file or folder in this share";

/// Whether a resolution is for a read (which a file share's sibling
/// directory admits), for git's own reading of a repository, or anything else.
/// Under a share only git itself reaches into a `.git`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Access {
    Any,
    Read,
    Git,
}

/// What [`PathGuard::narrowed_to`] confines a guard to (canonical).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Narrow {
    /// The path itself and everything under it.
    Tree(PathBuf),
    /// Exactly this file (artifact scope, §4.2).
    File(PathBuf),
}

impl Narrow {
    fn admits(&self, canonical: &Path) -> bool {
        match self {
            Narrow::Tree(root) => canonical.starts_with(root),
            Narrow::File(file) => canonical == file,
        }
    }
}

#[derive(Clone)]
enum GuardRoots {
    Allowlist,
    #[cfg(test)]
    Local(std::sync::Arc<crate::fs_roots::FsRoots>),
}

impl PathGuard {
    /// The process-global `fs_roots` allowlist, nothing reserved yet.
    pub(crate) fn allowlist() -> Self {
        Self {
            roots: GuardRoots::Allowlist,
            reserved: Default::default(),
            narrow: None,
            siblings: None,
            rel_base: None,
        }
    }

    /// A local root set (tests), nothing reserved yet.
    #[cfg(test)]
    pub(crate) fn roots(roots: std::sync::Arc<crate::fs_roots::FsRoots>) -> Self {
        Self {
            roots: GuardRoots::Local(roots),
            reserved: Default::default(),
            narrow: None,
            siblings: None,
            rel_base: None,
        }
    }

    /// G-ACCESS §4.5.4 (WP-76): this guard, further confined to `target` —
    /// a share's project root (a directory: it and everything under it) or
    /// its one artifact (a file: exactly that path, §4.2). `target` is
    /// canonicalized first, so a symlink in its spelling can't widen it, and
    /// every later check compares the caller's **canonical** path, so neither
    /// `..` nor a symlink inside the tree escapes it (A-21). The allowlist and
    /// the reserved set still apply: narrowing only ever removes paths. A
    /// target that doesn't resolve is refused rather than left unconfined,
    /// and narrowing an already narrowed guard can only shrink it.
    pub(crate) fn narrowed_to(&self, target: &Path) -> Result<Self, String> {
        let c = target
            .canonicalize()
            .map_err(|e| format!("share root {}: {e}", target.display()))?;
        let narrow = if c.is_dir() {
            Narrow::Tree(c)
        } else if c.is_file() {
            Narrow::File(c)
        } else {
            return Err(format!(
                "share root is neither a directory nor a file: {}",
                c.display()
            ));
        };
        if let Some(outer) = &self.narrow {
            let inner = match &narrow {
                Narrow::Tree(p) | Narrow::File(p) => p,
            };
            if !outer.admits(inner) {
                return Err(format!("{} is outside the share", inner.display()));
            }
        }
        let rel_base = match &narrow {
            Narrow::Tree(root) => Some(root.clone()),
            Narrow::File(_) => None,
        };
        Ok(Self {
            narrow: Some(std::sync::Arc::new(narrow)),
            siblings: None,
            rel_base,
            ..self.clone()
        })
    }

    /// For a guard narrowed to one file (artifact scope): join a member's
    /// RELATIVE paths to the shared project `root`, the base the artifact
    /// path itself is relative to. Only the base moves: what a resolved path
    /// may reach is still decided by the narrow (and the sibling grant).
    /// Refused unless `root` holds the file; a tree guard must be narrowed
    /// to `root` itself and is returned unchanged.
    pub(crate) fn with_share_root(&self, root: &Path) -> Result<Self, String> {
        let c = root
            .canonicalize()
            .map_err(|e| format!("share root {}: {e}", root.display()))?;
        match self.narrow.as_deref() {
            Some(Narrow::File(file)) if file.starts_with(&c) => Ok(Self {
                rel_base: Some(c),
                ..self.clone()
            }),
            Some(Narrow::Tree(t)) if *t == c => Ok(self.clone()),
            _ => Err(format!("{} does not hold the share", c.display())),
        }
    }

    /// WP-12: for a guard narrowed to one file, additionally admit READS
    /// under the directory that holds it — never writes, never anything
    /// above. When that directory is the file's project root, only the files
    /// directly in it ([`Siblings::Flat`]: a tree grant there would read the
    /// whole project). Refused (the guard is returned unchanged, exact-file)
    /// when the directory is too broad to serve a tree from (a home
    /// directory, an ancestor of it, a top-level directory): the same rules
    /// `viewer_serve` applies ([`crate::viewer_guard::resolve_mount`]).
    /// A guard that is not file-narrowed is returned unchanged.
    pub(crate) fn with_sibling_reads(
        &self,
        project_roots: &[PathBuf],
        home: Option<&Path>,
    ) -> Self {
        let mut g = self.clone();
        g.siblings = None;
        let Some(Narrow::File(file)) = self.narrow.as_deref() else {
            return g;
        };
        let Some(dir) = file.parent() else {
            return g;
        };
        if !matches!(
            crate::viewer_guard::resolve_mount(dir, file, project_roots, home),
            Ok(crate::viewer_guard::MountScope::Tree)
        ) {
            return g;
        }
        // A file straight in its project root reads the files beside it and
        // nothing below them: a tree grant there would be the whole project.
        let in_project_root = crate::viewer_guard::project_root_of(file, project_roots, home)
            .is_some_and(|r| r == dir);
        g.siblings = Some(if in_project_root {
            Siblings::Flat(dir.to_path_buf())
        } else {
            Siblings::Tree(dir.to_path_buf())
        });
        g
    }

    /// What a share member's `viewer_serve` mount at `root` may serve,
    /// given the `scope` the project registry allows there
    /// ([`crate::viewer_guard::resolve_mount`]). A mount must never serve
    /// more than this guard reads: a file share whose sibling grant is flat
    /// gets a [`MountScope::Folder`](crate::viewer_guard::MountScope::Folder)
    /// of its folder, and one with no grant the file alone. Every other
    /// guard keeps `scope`.
    pub(crate) fn share_mount_scope(
        &self,
        root: &Path,
        scope: crate::viewer_guard::MountScope,
    ) -> crate::viewer_guard::MountScope {
        use crate::viewer_guard::MountScope;
        let Some(Narrow::File(file)) = self.narrow.as_deref() else {
            return scope;
        };
        match &self.siblings {
            Some(Siblings::Tree(_)) => scope,
            Some(Siblings::Flat(d)) if root == d.as_path() => MountScope::Folder(d.clone()),
            _ => MountScope::SingleFile(file.clone()),
        }
    }

    /// Where a RELATIVE path of a share member is joined: the shared project
    /// root (never the daemon's cwd, which is the Owner's). `None` for an
    /// own-workspace guard, and for a file-narrowed guard that was given no
    /// root, which then refuses relative paths.
    fn relative_base(&self) -> Option<&Path> {
        self.rel_base.as_deref()
    }

    /// The input half of every resolver: `~` / env expansion, then absolute.
    /// A share member's `~` is refused (the Owner's home is not theirs) and
    /// a relative path joins the shared root.
    fn expand(&self, input: &str) -> Result<PathBuf, String> {
        if self.narrow.is_some()
            && (input == "~" || input.starts_with("~/") || input.starts_with("~\\"))
        {
            return Err("home expansion is not available in a share".to_string());
        }
        if self.narrow.is_some() && self.rel_base.is_none() && Path::new(input).is_relative() {
            return Err("a relative path needs the shared project root".to_string());
        }
        crate::path_allow::expand_against(input, self.relative_base()).map_err(|e| e.to_string())
    }

    /// For a share member, every refusal is the one [`SHARE_REFUSAL`]: the
    /// real reason (which may carry absolute paths) is logged, not returned.
    /// An own-workspace guard passes its error through unchanged.
    fn quiet<T>(&self, input: &str, r: Result<T, String>) -> Result<T, String> {
        match (&self.narrow, r) {
            (Some(_), Err(detail)) => {
                tracing::info!(path = %input, %detail, "share path refused");
                Err(SHARE_REFUSAL.to_string())
            }
            (_, r) => r,
        }
    }

    /// This guard, refusing `reserved` on every check as well.
    pub(crate) fn reserving(self, reserved: super::reserved::Reserved) -> Self {
        Self {
            reserved: std::sync::Arc::new(reserved),
            ..self
        }
    }

    /// Whether this guards what a share member may reach, not the Owner.
    pub(crate) fn is_share(&self) -> bool {
        self.narrow.is_some()
    }

    /// Errors, naming the flag, when the production allowlist was never
    /// installed (the daemon was started without `--data-dir`). Arms whose
    /// desktop contract folds a refusal into an answer (`fs_kind`'s
    /// `"missing"`) call this first, so a misconfigured daemon says so
    /// instead of answering "missing" for every path.
    pub(crate) fn ready(&self) -> Result<(), String> {
        match &self.roots {
            GuardRoots::Allowlist => crate::fs_roots::current()
                .map(|_| ())
                .ok_or_else(|| NO_ALLOWLIST.to_string()),
            #[cfg(test)]
            GuardRoots::Local(_) => Ok(()),
        }
    }

    /// The root set this guard checks against — the one the `fs_roots_*`
    /// arms list and edit (`server::rpc_fs_roots`). `None` when the
    /// production allowlist was never installed (no `--data-dir`).
    pub(crate) fn allowlist_roots(&self) -> Option<std::sync::Arc<crate::fs_roots::FsRoots>> {
        match &self.roots {
            GuardRoots::Allowlist => crate::fs_roots::current(),
            #[cfg(test)]
            GuardRoots::Local(roots) => Some(roots.clone()),
        }
    }

    /// A caller's path, resolved exactly as the desktop's
    /// `path_allow::resolve_allowlisted` resolves it (`~` / env expansion,
    /// absolute, canonicalized — the parent when the leaf does not exist yet),
    /// then checked against this guard's roots. Canonicalizing first is what
    /// makes `..` and symlinks unable to leave the allowlist.
    pub(crate) fn resolve(&self, input: &str) -> Result<PathBuf, String> {
        self.resolve_as(input, Access::Any)
    }

    /// [`Self::resolve`] for a READ: a file share's sibling directory
    /// (WP-12) is admitted as well. Used by the read-only arms only.
    pub(crate) fn resolve_read(&self, input: &str) -> Result<PathBuf, String> {
        self.resolve_as(input, Access::Read)
    }

    /// For a share member the path must also exist, so a missing path and a
    /// forbidden one both end in the one [`SHARE_REFUSAL`] and neither can be
    /// told from the other by the answer.
    fn resolve_as(&self, input: &str, access: Access) -> Result<PathBuf, String> {
        let r = self.resolve_inner(input, access).and_then(|p| {
            if self.narrow.is_some() && access == Access::Read && !p.exists() {
                Err(format!("does not exist: {}", p.display()))
            } else {
                Ok(p)
            }
        });
        self.quiet(input, r)
    }

    fn resolve_inner(&self, input: &str, access: Access) -> Result<PathBuf, String> {
        let abs = self.expand(input)?;
        // By itself, so that nothing below looks there once more to say why.
        crate::path_allow::stays(&abs).map_err(|e| e.to_string())?;
        let canonical = match crate::path_allow::canonical_for_check(&abs) {
            Ok(c) => c,
            // A missing parent. Inside the daemon's own state that must read
            // as the same refusal as everything else there, not "does not
            // exist" — which would answer whether a subdirectory of the data
            // dir exists.
            Err(e) => {
                if let Some(reason) = super::reserved::lenient_reason(&self.reserved, &abs) {
                    return Err(format!("{reason}: {}", abs.display()));
                }
                return Err(e.to_string());
            }
        };
        self.check_spelling(&abs, access)?;
        self.check_as(&canonical, access)?;
        Ok(canonical)
    }

    /// [`Self::resolve`] for what renames, moves or deletes: a link is the link itself
    /// ([`crate::path_allow::link_at`]), and `None` is no link, which is resolved as
    /// ever.
    ///
    /// Every check is made that a resolved path gets, on the folder the link is in and
    /// on its own name. Where it leads is not looked at, and neither the answer nor
    /// its text tells: someone the project is shared with may delete a link in it, and
    /// not learn what is outside.
    ///
    /// `folders`: more that must stay reachable than the allowlist and the daemon's own.
    pub(crate) fn resolve_link(
        &self,
        input: &str,
        folders: &[PathBuf],
    ) -> Result<Option<PathBuf>, String> {
        let r = self.resolve_link_inner(input, folders);
        self.quiet(input, r)
    }

    fn resolve_link_inner(
        &self,
        input: &str,
        folders: &[PathBuf],
    ) -> Result<Option<PathBuf>, String> {
        use crate::path_allow::{is_on_the_way, link_at, REACHED_THROUGH};
        let abs = self.expand(input)?;
        let Some(link) = link_at(&abs).map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let parent = link.parent().ok_or("a link is in a folder")?;
        // Of a share of one file nothing is renamed or deleted, and its file is the one
        // that the link leads to: the folder isn't shared, and refuses here.
        self.check_as(parent, Access::Any)?;
        self.check_spelling(&abs, Access::Any)?;
        self.check_spelling(&link, Access::Any)?;
        if let Some(reason) = self.reserved.snapshot().link_reason(&link) {
            return Err(format!("{reason}: {}", link.display()));
        }
        // As ever, the Owner has nothing to do with a link into the daemon's own state. A
        // member isn't told that it is one.
        if self.narrow.is_none() && crate::path_allow::stays(&link).is_ok() {
            if let Ok(end) = link.canonicalize() {
                self.check_reserved(&end)?;
            }
        }
        let listed = self.allowlist_roots().map_or_else(Vec::new, |r| r.named());
        if [&listed, &self.reserved.named(), folders]
            .iter()
            .any(|f| is_on_the_way(&link, f))
        {
            return Err(REACHED_THROUGH.to_string());
        }
        Ok(Some(link))
    }

    /// [`Self::resolve`] for the served `fs_exists` / `fs_read` / `fs_write`
    /// / `fs_list` / `fs_mkdir` arms, which also accept a path whose parent
    /// does not exist yet (`mkdir -p` of a deep new chain): walk up to the
    /// nearest existing ancestor, canonicalize *that*, re-attach the missing
    /// tail, and check the result. `..` is refused on that walk, since a
    /// re-attached tail is never canonicalized. A path that canonicalizes
    /// (its leaf or parent exists) and is refused stays refused — the walk
    /// is only for a missing parent.
    pub(crate) fn resolve_deep(&self, input: &str) -> Result<PathBuf, String> {
        let r = self.resolve_deep_inner(input, Access::Any);
        self.quiet(input, r)
    }

    /// [`Self::resolve_deep`] for a READ (WP-12: admits a file share's
    /// sibling directory). Used by `viewer_serve` only.
    pub(crate) fn resolve_deep_read(&self, input: &str) -> Result<PathBuf, String> {
        let r = self.resolve_deep_inner(input, Access::Read);
        self.quiet(input, r)
    }

    fn resolve_deep_inner(&self, input: &str, access: Access) -> Result<PathBuf, String> {
        use std::path::Component;

        if input.is_empty() {
            return Err("path is required".to_string());
        }
        let abs = self.expand(input).map_err(|e| format!("expand path: {e}"))?;
        self.check_spelling(&abs, access)?;
        crate::path_allow::stays(&abs).map_err(|e| e.to_string())?;
        if let Ok(canonical) = crate::path_allow::canonical_for_check(&abs) {
            self.check_as(&canonical, access)?;
            return Ok(canonical);
        }
        if abs.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("path may not contain `..`".to_string());
        }
        let mut ancestor = abs.as_path();
        let existing = loop {
            if ancestor.exists() {
                break ancestor;
            }
            match ancestor.parent() {
                Some(parent) => ancestor = parent,
                None => return Err(format!("path outside allowlist: {}", abs.display())),
            }
        };
        let canonical_existing = existing
            .canonicalize()
            .map_err(|e| format!("canonicalize {}: {e}", existing.display()))?;
        let tail = abs
            .strip_prefix(existing)
            .map_err(|_| "failed to resolve path".to_string())?;
        let resolved = canonical_existing.join(tail);
        self.check_as(&resolved, access)?;
        Ok(resolved)
    }

    /// An absolute path, checked by its canonical form (symlinks resolved).
    /// Used for project roots (the actions `RootGuard`), which the shared
    /// scope resolver only hands over when they are existing directories; a
    /// path that does not exist is still handled safely — its nearest
    /// existing ancestor is canonicalized, the missing tail re-attached, and
    /// the result checked. `..` is refused outright, since a re-attached tail
    /// is never canonicalized.
    pub(crate) fn check_maybe_missing(&self, path: &Path) -> Result<(), String> {
        self.resolve_maybe_missing(path).map(|_| ())
    }

    /// [`Self::check_maybe_missing`] for what git itself reads of a repository.
    /// Never for a path a caller asks to write.
    pub(crate) fn check_git(&self, path: &Path) -> Result<(), String> {
        let r = self.resolve_maybe_missing_as(path, Access::Git);
        self.quiet(&path.to_string_lossy(), r).map(|_| ())
    }

    /// [`Self::check_maybe_missing`], returning the path it checked: the
    /// canonical nearest existing ancestor with the missing tail re-attached.
    /// A body that then creates under it works on that form, so no symlink in
    /// the existing part of the caller's spelling is left to follow later.
    pub(crate) fn resolve_maybe_missing(&self, path: &Path) -> Result<PathBuf, String> {
        let r = self.resolve_maybe_missing_as(path, Access::Any);
        self.quiet(&path.to_string_lossy(), r)
    }

    fn resolve_maybe_missing_as(&self, path: &Path, access: Access) -> Result<PathBuf, String> {
        use std::path::Component;
        if !path.is_absolute() {
            return Err(format!("path is not absolute: {}", path.display()));
        }
        if path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(format!("path may not contain `..`: {}", path.display()));
        }
        self.check_spelling(path, access)?;
        crate::path_allow::stays(path).map_err(|e| e.to_string())?;
        // `symlink_metadata`, not `exists`: a dangling symlink is present, and
        // must fail to canonicalize below rather than be skipped as missing
        // (its name would otherwise be re-attached uncanonicalized).
        let mut ancestor = path;
        while std::fs::symlink_metadata(ancestor).is_err() {
            ancestor = ancestor
                .parent()
                .ok_or_else(|| format!("path outside allowlist: {}", path.display()))?;
        }
        let canonical = ancestor
            .canonicalize()
            .map_err(|e| format!("canonicalize {}: {e}", ancestor.display()))?;
        let tail = path
            .strip_prefix(ancestor)
            .map_err(|_| format!("failed to resolve {}", path.display()))?;
        let resolved = canonical.join(tail);
        self.check_as(&resolved, access)?;
        Ok(resolved)
    }

    /// The allowlist, then [`Self::check_reserved`]. `canonical` is a
    /// canonical path, or a canonical ancestor plus a missing tail.
    pub(super) fn check(&self, canonical: &Path) -> Result<(), String> {
        self.check_as(canonical, Access::Any)
    }

    fn check_as(&self, canonical: &Path, access: Access) -> Result<(), String> {
        let allowed = match &self.roots {
            GuardRoots::Allowlist => crate::fs_roots::current()
                .ok_or(NO_ALLOWLIST)?
                .is_allowed(canonical),
            #[cfg(test)]
            GuardRoots::Local(roots) => roots.is_allowed(canonical),
        };
        if !allowed {
            return Err(format!("path outside allowlist: {}", canonical.display()));
        }
        if let Some(narrow) = &self.narrow {
            let sibling = access == Access::Read
                && self.siblings.as_ref().is_some_and(|s| {
                    s.admits(canonical)
                        && crate::viewer_guard::may_serve(
                            &crate::viewer_guard::MountScope::Tree,
                            canonical,
                        )
                });
            if !narrow.admits(canonical) && !sibling {
                return Err(format!(
                    "forbidden: outside the shared project: {}",
                    canonical.display()
                ));
            }
        }
        self.check_spelling(canonical, access)?;
        self.check_reserved(canonical)
    }

    /// People a project is shared with don't get into its `.git` folder. Git
    /// takes its settings from there, a remote's address may hold a password,
    /// and Changes doesn't show what is in it. Asked of the path as the caller
    /// spelled it and of where it leads: a part of either may be the `.git`,
    /// folder or file. Only [`Self::check_git`] is let through, so a new command
    /// has this without asking.
    ///
    /// It goes by the name `.git`. A repository without one (a bare one, a git
    /// folder kept elsewhere in the project, a project inside a git folder) isn't
    /// told apart from other folders here.
    fn check_spelling(&self, path: &Path, access: Access) -> Result<(), String> {
        let (Some(narrow), Access::Any | Access::Read) = (self.narrow.as_deref(), access) else {
            return Ok(());
        };
        // Where the project itself is isn't the member's doing.
        let inside = match narrow {
            Narrow::Tree(root) => path.strip_prefix(root).unwrap_or(path),
            Narrow::File(_) => path,
        };
        if inside.components().any(|c| {
            matches!(c, std::path::Component::Normal(n) if super::shared::git::is_git_name(n))
        }) {
            return Err(format!("forbidden: in a .git folder: {}", path.display()));
        }
        Ok(())
    }

    /// Refuse the daemon's own state (the data dir and everything in it, the
    /// discovery file) whatever the allowlist says, and a path that reaches
    /// through a symlink canonicalization could not resolve — a dangling
    /// link, which a write would follow to a target nothing checked (a
    /// not-yet-existing file inside the data dir, say).
    pub(crate) fn check_reserved(&self, canonical: &Path) -> Result<(), String> {
        if super::reserved::through_unresolved_symlink(canonical) {
            return Err(format!(
                "path goes through a symlink that does not resolve: {}",
                canonical.display()
            ));
        }
        match self.reserved.snapshot().reason(canonical) {
            Some(reason) => Err(format!("{reason}: {}", canonical.display())),
            None => Ok(()),
        }
    }

    /// For a subtree operation (`fs_trash`) on `canonical`, which must already
    /// have passed [`Self::check`]: refuse a path that is, or holds, an
    /// allowlist root (the whole root would leave the allowlist — under T1
    /// the root is the principal's home), the share's own root when the guard
    /// is narrowed, or the daemon's state (an ancestor of the data dir or the
    /// discovery file, which [`Self::check`] does not refuse because it only
    /// looks at the path itself and what lies under it).
    pub(crate) fn check_subtree_removable(&self, canonical: &Path) -> Result<(), String> {
        let root = match &self.roots {
            GuardRoots::Allowlist => crate::fs_roots::current()
                .ok_or(NO_ALLOWLIST)?
                .root_within(canonical),
            #[cfg(test)]
            GuardRoots::Local(roots) => roots.root_within(canonical),
        };
        if let Some(root) = root {
            return Err(format!(
                "path is, or holds, an fs allowlist root ({}): {}",
                root.display(),
                canonical.display()
            ));
        }
        if let Some(narrow) = &self.narrow {
            let (Narrow::Tree(r) | Narrow::File(r)) = narrow.as_ref();
            if r.starts_with(canonical) {
                return Err(format!(
                    "path is, or holds, the shared project root: {}",
                    canonical.display()
                ));
            }
            if holds_git(canonical) {
                return Err(format!("path holds a .git: {}", canonical.display()));
            }
        }
        match self.reserved.snapshot().holds_reason(canonical) {
            Some(reason) => Err(format!("{reason}: {}", canonical.display())),
            None => Ok(()),
        }
    }

    /// Whether `canonical` is the daemon's own state: the filter form of
    /// [`Self::check_reserved`], for paths the OS reports (watch events)
    /// rather than paths a caller asks for — no symlink rule.
    pub(crate) fn is_reserved(&self, canonical: &Path) -> bool {
        self.reserved.snapshot().reason(canonical).is_some()
    }

    /// The reserved set resolved now, for a walk that checks many entries.
    pub(crate) fn reserved_snapshot(&self) -> super::reserved::Snapshot {
        self.reserved.snapshot()
    }
}

/// Whether a `.git` is anywhere under `dir`. Links aren't followed; what can't
/// be read counts as one.
fn holds_git(dir: &Path) -> bool {
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        if !std::fs::symlink_metadata(&d).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&d) else {
            return true;
        };
        for e in entries {
            let Ok(e) = e else { return true };
            if super::shared::git::is_git_name(&e.file_name()) {
                return true;
            }
            todo.push(e.path());
        }
    }
    false
}

/// An absolute, existing directory inside the allowlist, canonicalized.
fn allowlisted_dir(state: &AppState, raw: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(format!("root_path must be absolute: {raw}"));
    }
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("root_path is not a directory: {raw} ({e})"))?;
    if !canonical.is_dir() {
        return Err(format!("root_path is not a directory: {raw}"));
    }
    state.path_guard.check(&canonical)?;
    Ok(canonical)
}

/// What a read arm may do with a caller's `rootPath`.
enum Root {
    /// It names an active project's root, which exists and is allowlisted.
    /// Carries the canonical path, which is what gets walked — so a symlink
    /// in the caller's spelling cannot be swapped between check and use.
    Walk(String),
    /// It is, verbatim, an active project's recorded root, but that directory
    /// no longer exists: the desktop reads it as empty, and so does this.
    Missing,
}

/// The read arms (`project_inventory`, `project_skills_list`,
/// `project_artifacts_walk`) only look inside the root of an **active
/// project** in the daemon's `ikenga.db`, and only when that root is inside
/// the fs allowlist. A path that is neither — `/`, `~/.ssh`, a sibling of a
/// project — is refused, not walked; inside the root, the shared helpers run
/// with [`FsReach::Confined`] so a symlink planted there reads as absent.
async fn project_root(state: &AppState, raw: &str) -> Result<Root, String> {
    let pool = pa_db(state)?.ensure_pool().await?;
    let active = projects::list_projects(&pool, false).await?;
    let roots: Vec<&str> = active
        .iter()
        .filter_map(|p| p.root_path.as_deref())
        .filter(|r| !r.trim().is_empty())
        .collect();
    let not_a_project = || format!("root_path is not the root of an active project: {raw}");
    if !Path::new(raw).is_absolute() {
        return Err(format!("root_path must be absolute: {raw}"));
    }
    let Ok(canonical) = Path::new(raw).canonicalize() else {
        return if roots.contains(&raw) {
            Ok(Root::Missing)
        } else {
            Err(not_a_project())
        };
    };
    let registered = roots
        .iter()
        .any(|r| Path::new(r).canonicalize().ok().as_deref() == Some(canonical.as_path()));
    if !registered {
        return Err(not_a_project());
    }
    if !canonical.is_dir() {
        return Ok(Root::Missing);
    }
    state.path_guard.check(&canonical)?;
    Ok(Root::Walk(canonical.to_string_lossy().into_owned()))
}

/// `project_scaffold_claude`'s boundary. Its only caller scaffolds a folder
/// the user just picked, BEFORE the project row exists, so this cannot demand
/// a registered root: the folder must be inside the fs allowlist (where the
/// token holder can already `fs_mkdir` / `fs_write`), and the shared helper
/// then refuses to create or write through a symlink.
fn scaffold_root(state: &AppState, raw: &str) -> Result<String, String> {
    allowlisted_dir(state, raw).map(|c| c.to_string_lossy().into_owned())
}

/// A project `root_path` the daemon would store: `None` / blank pass through
/// (the desktop stores them as given); anything else must be an allowlisted
/// directory. Without this, `project_create` + `settings_write_field` (scope
/// `project`, which writes `<root>/.ikenga/settings.json`) would be a write
/// anywhere on disk.
fn check_stored_root(state: &AppState, root: Option<&str>) -> Result<(), String> {
    match root {
        Some(r) if !r.trim().is_empty() => allowlisted_dir(state, r.trim()).map(|_| ()),
        _ => Ok(()),
    }
}

// ─── Notifications ───────────────────────────────────────────────────────────
//
// `mutedKinds` lives in the personal settings file under the daemon's home
// (G-PRINCIPAL seam, see the module doc). Reads that hide muted rows need
// that settings store and say so when it is missing, rather than returning
// muted rows as if nothing were muted.

pub(super) async fn notifications_list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let list_args = notif::ListArgs {
            unread_only: targ(args, &["unreadOnly", "unread_only"])?,
            needs_you: targ(args, &["needsYou", "needs_you"])?,
            kinds: targ(args, &["kinds"])?,
            limit: targ(args, &["limit"])?,
            before: targ(args, &["before"])?,
            include_muted: targ(args, &["includeMuted", "include_muted"])?,
        };
        let db = pa_db(state)?;
        let muted = if list_args.include_muted.unwrap_or(false) {
            Ok(Vec::new())
        } else {
            settings(state).await.map(mute::muted_kinds)
        };
        notif::list(db, move || muted, list_args).await
    }
    .await;
    respond("notifications_list", r)
}

pub(super) async fn notifications_unread_count(state: &AppState) -> RpcResponse {
    let r = async {
        let db = pa_db(state)?;
        let muted = mute::muted_kinds(settings(state).await?);
        notif::unread_count(db, &muted).await
    }
    .await;
    respond("notifications_unread_count", r)
}

pub(super) async fn notifications_mark_read(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let ids: Vec<i64> = targ(args, &["ids"])?;
        notif::mark_read(pa_db(state)?, &ids).await
    }
    .await;
    respond("notifications_mark_read", r)
}

pub(super) async fn notifications_mark_all_read(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let kind: Option<String> = targ(args, &["kind"])?;
        notif::mark_all_read(pa_db(state)?, kind).await
    }
    .await;
    respond("notifications_mark_all_read", r)
}

pub(super) async fn notifications_mute_state(state: &AppState) -> RpcResponse {
    let r = async { Ok(notif::mute_state(settings(state).await?)) }.await;
    respond("notifications_mute_state", r)
}

pub(super) async fn notifications_mute_kind(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let kind: String = targ(args, &["kind"])?;
        let db = pa_db(state)?;
        notif::mute_kind(db, settings(state).await?, kind).await
    }
    .await;
    respond("notifications_mute_kind", r)
}

pub(super) async fn notifications_unmute_kind(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let kind: String = targ(args, &["kind"])?;
        let db = pa_db(state)?;
        notif::unmute_kind(db, settings(state).await?, kind).await
    }
    .await;
    respond("notifications_unmute_kind", r)
}

// ─── Projects ────────────────────────────────────────────────────────────────

pub(super) async fn project_list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let include_archived: Option<bool> = targ(args, &["includeArchived", "include_archived"])?;
        let pool = pa_db(state)?.ensure_pool().await?;
        projects::list_projects(&pool, include_archived.unwrap_or(false)).await
    }
    .await;
    respond("project_list", r)
}

pub(super) async fn project_get_active(state: &AppState) -> RpcResponse {
    let r = async {
        let pool = pa_db(state)?.ensure_pool().await?;
        projects::get_active_project(&pool).await
    }
    .await;
    respond("project_get_active", r)
}

pub(super) async fn project_create(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let create = CreateArgs {
            id: targ(args, &["id"])?,
            display_name: targ(args, &["displayName", "display_name"])?,
            root_path: targ(args, &["rootPath", "root_path"])?,
            icon: targ(args, &["icon"])?,
            color: targ(args, &["color"])?,
            description: targ(args, &["description"])?,
        };
        let pool = pa_db(state)?.ensure_pool().await?;
        check_stored_root(state, create.root_path.as_deref())?;
        projects::create_project_announcing(&pool, create, &*state.events).await
    }
    .await;
    respond("project_create", r)
}

/// `patch` is decoded as the desktop's `ProjectPatch` — snake_case fields,
/// because Tauri renames only the top-level parameter names, not the fields
/// of a struct argument. `tauri-cmd.ts` sends it that way.
pub(super) async fn project_update(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let patch: ProjectPatch = targ(args, &["patch"])?;
        let pool = pa_db(state)?.ensure_pool().await?;
        if let Some(root) = &patch.root_path {
            check_stored_root(state, root.as_deref())?;
        }
        projects::update_project_announcing(&pool, &id, patch, &*state.events).await
    }
    .await;
    respond("project_update", r)
}

pub(super) async fn project_archive(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let pool = pa_db(state)?.ensure_pool().await?;
        projects::archive_project_announcing(&pool, &id, &*state.events).await
    }
    .await;
    respond("project_archive", r)
}

/// Then `projects:active-changed { id }`, exactly as the desktop emits it.
pub(super) async fn project_set_active(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let pool = pa_db(state)?.ensure_pool().await?;
        projects::set_active_project_id(&pool, &id).await?;
        state.events.publish(
            super::events::Topic::ProjectsActiveChanged,
            serde_json::json!({ "id": id }),
        );
        Ok(())
    }
    .await;
    respond("project_set_active", r)
}

pub(super) async fn project_inventory(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let root_path: Option<String> = targ(args, &["rootPath", "root_path"])?;
        let Some(raw) = root_path else {
            // No root: the desktop's all-zero answer, which reads nothing.
            return projects::inventory(None, FsReach::Confined);
        };
        match project_root(state, &raw).await? {
            // Counted under the canonical root; `root_path` echoes the
            // caller's spelling, as the desktop's does (the FE keys by it).
            Root::Walk(root) => {
                projects::inventory(Some(root), FsReach::Confined).map(|inv| ProjectInventory {
                    root_path: Some(raw),
                    ..inv
                })
            }
            Root::Missing => Ok(ProjectInventory {
                root_path: Some(raw),
                has_claude_dir: false,
                skills: 0,
                commands: 0,
                mcp: 0,
            }),
        }
    }
    .await;
    respond("project_inventory", r)
}

/// The user-global half reads `<home>/.claude/skills` for the router's home —
/// the daemon PROCESS's home (G-PRINCIPAL seam) — confined to that dir.
pub(super) async fn project_skills_list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let root_path: Option<String> = targ(args, &["rootPath", "root_path"])?;
        let include_user_global: bool = targ(args, &["includeUserGlobal", "include_user_global"])?;
        let root_path = match root_path {
            Some(raw) => match project_root(state, &raw).await? {
                Root::Walk(root) => Some(root),
                Root::Missing => None,
            },
            None => None,
        };
        projects::skills_list(
            root_path,
            include_user_global,
            state.home.as_deref(),
            FsReach::Confined,
        )
    }
    .await;
    respond("project_skills_list", r)
}

pub(super) async fn project_artifacts_walk(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let root_path: Option<String> = targ(args, &["rootPath", "root_path"])?;
        let Some(raw) = root_path else {
            return Ok(Vec::new());
        };
        match project_root(state, &raw).await? {
            Root::Walk(root) => projects::artifacts_walk(Some(root)),
            Root::Missing => Ok(Vec::new()),
        }
    }
    .await;
    respond("project_artifacts_walk", r)
}

/// `project_artifacts_walk` with what its rows leave out. A root that is gone is
/// said so here, where the walk reads it as empty.
pub(super) async fn project_artifacts_scan(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let root_path: Option<String> = targ(args, &["rootPath", "root_path"])?;
        let Some(raw) = root_path else {
            return Ok(projects::ArtifactScan::nothing(
                projects::ArtifactRoot::None,
            ));
        };
        match project_root(state, &raw).await? {
            Root::Walk(root) => {
                tokio::task::spawn_blocking(move || projects::artifacts_scan(Some(root)))
                    .await
                    .map_err(|e| format!("artifact scan: {e}"))
            }
            Root::Missing => Ok(projects::ArtifactScan::nothing(
                projects::ArtifactRoot::Missing,
            )),
        }
    }
    .await;
    respond("project_artifacts_scan", r)
}

pub(super) fn project_scaffold_claude(state: &AppState, args: &Value) -> RpcResponse {
    let r = (|| {
        let root_path: String = targ(args, &["rootPath", "root_path"])?;
        // The fs allowlist is installed from `--data-dir`; without one there
        // is no boundary to check against, so say which flag is missing.
        data_dir(state, super::rpc::NO_DB)?;
        if !Path::new(&root_path).is_dir() {
            return Err(format!("root_path is not a directory: {root_path}"));
        }
        let root = scaffold_root(state, &root_path)?;
        projects::scaffold_claude(&root, FsReach::Confined)
    })();
    respond("project_scaffold_claude", r)
}

/// `scaffold_agent_config` (WP-19 slice 8): the onboarding wizard lays the
/// provider's starter tree under `<root>/.claude/`. Same boundary as
/// [`project_scaffold_claude`] — the wizard scaffolds a folder the user just
/// picked, so the root need only be an existing directory inside the fs
/// allowlist and outside the daemon's own state ([`scaffold_root`]) — and the
/// shared body runs from its canonical form with `confined_fs::Reach::Confined`
/// over the guard: a symlink at `.claude` refuses the call before anything is
/// written, and no directory or file below it is created through a link
/// (live or dangling) or outside what the guard admits. The response is the
/// desktop's `ScaffoldResponse`; its paths are template-relative.
pub(super) fn scaffold_agent_config(state: &AppState, args: &Value) -> RpcResponse {
    use super::shared::agent_scaffold::{self, Reach, ScaffoldRequest};
    let r = (|| {
        let provider: String = targ(args, &["provider"])?;
        let root_path: String = targ(args, &["rootPath", "root_path"])?;
        let profile: String = targ(args, &["profile"])?;
        let mode: Option<String> = targ(args, &["mode"])?;
        data_dir(state, super::rpc::NO_DB)?;
        let root = scaffold_root(state, &root_path)?;
        let guard = &state.path_guard;
        let check = |p: &Path| guard.check_maybe_missing(p);
        agent_scaffold::scaffold_in(
            ScaffoldRequest {
                provider,
                root_path: root,
                profile,
                mode,
            },
            Reach::Confined(&check),
        )
    })();
    respond("scaffold_agent_config", r)
}

// ─── Activity-bar pins / sections ────────────────────────────────────────────

pub(super) async fn activity_sections_list(state: &AppState) -> RpcResponse {
    let r = async { activity_bar::sections_list(pa_db(state)?).await }.await;
    respond("activity_sections_list", r)
}

pub(super) async fn activity_sections_create(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let label: String = targ(args, &["label"])?;
        let icon_lucide: Option<String> = targ(args, &["iconLucide", "icon_lucide"])?;
        let icon_emoji: Option<String> = targ(args, &["iconEmoji", "icon_emoji"])?;
        activity_bar::sections_create(pa_db(state)?, id, label, icon_lucide, icon_emoji).await
    }
    .await;
    respond("activity_sections_create", r)
}

pub(super) async fn activity_sections_update(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        let label: Option<String> = targ(args, &["label"])?;
        let icon_lucide: Option<Option<String>> = targ(args, &["iconLucide", "icon_lucide"])?;
        let icon_emoji: Option<Option<String>> = targ(args, &["iconEmoji", "icon_emoji"])?;
        activity_bar::sections_update(pa_db(state)?, id, label, icon_lucide, icon_emoji).await
    }
    .await;
    respond("activity_sections_update", r)
}

pub(super) async fn activity_sections_remove(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        activity_bar::sections_remove(pa_db(state)?, id).await
    }
    .await;
    respond("activity_sections_remove", r)
}

pub(super) async fn activity_pins_list(state: &AppState) -> RpcResponse {
    let r = async { activity_bar::pins_list(pa_db(state)?).await }.await;
    respond("activity_pins_list", r)
}

/// A pin's `target` is a stored string the FE interprets (a route, a URL, a
/// path it opens through the fs arms, which have their own boundary); no
/// daemon arm opens it.
pub(super) async fn activity_pins_add(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let kind: String = targ(args, &["kind"])?;
        let target: String = targ(args, &["target"])?;
        let label: String = targ(args, &["label"])?;
        let icon_lucide: Option<String> = targ(args, &["iconLucide", "icon_lucide"])?;
        let icon_emoji: Option<String> = targ(args, &["iconEmoji", "icon_emoji"])?;
        let section_id: Option<String> = targ(args, &["sectionId", "section_id"])?;
        let manifest_id: Option<String> = targ(args, &["manifestId", "manifest_id"])?;
        activity_bar::pins_add(
            pa_db(state)?,
            kind,
            target,
            label,
            icon_lucide,
            icon_emoji,
            section_id,
            manifest_id,
        )
        .await
    }
    .await;
    respond("activity_pins_add", r)
}

pub(super) async fn activity_pins_resolve_artifact(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let manifest_id: String = targ(args, &["manifestId", "manifest_id"])?;
        activity_bar::pins_resolve_artifact(pa_db(state)?, &manifest_id).await
    }
    .await;
    respond("activity_pins_resolve_artifact", r)
}

pub(super) async fn activity_pins_touch_open(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let pin_id: String = targ(args, &["pinId", "pin_id"])?;
        activity_bar::pins_touch_open(pa_db(state)?, &pin_id).await
    }
    .await;
    respond("activity_pins_touch_open", r)
}

pub(super) async fn activity_pins_remove(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        activity_bar::pins_remove(pa_db(state)?, id).await
    }
    .await;
    respond("activity_pins_remove", r)
}

pub(super) async fn activity_pins_reorder(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let ordered_ids: Vec<String> = targ(args, &["orderedIds", "ordered_ids"])?;
        let section_id: String = targ(args, &["sectionId", "section_id"])?;
        activity_bar::pins_reorder(pa_db(state)?, ordered_ids, section_id).await
    }
    .await;
    respond("activity_pins_reorder", r)
}

// ─── Comments ────────────────────────────────────────────────────────────────

/// A comment's `screenshotPath` is the one stored path something later opens:
/// `comment_route` (desktop-only) hands it to an agent as "Screenshot: …".
/// The desktop's comes from `pin_screenshot_write`, under
/// `<app_data_dir>/pin-screenshots/`; the daemon's from its own
/// `pin_screenshot_write` arm, under `<data-dir>/pin-screenshots/`. So it
/// accepts only an existing file directly in that dir (stored canonical), or
/// none. Blank passes through as the desktop stores it.
fn check_screenshot_path(state: &AppState, path: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = path else { return Ok(None) };
    if raw.trim().is_empty() {
        return Ok(Some(raw));
    }
    let dir = data_dir(state, super::rpc::NO_DB)?.join(comments::SCREENSHOTS_DIR);
    let refuse = || {
        format!(
            "screenshotPath must be a file in {} (one pin_screenshot_write returned)",
            dir.display()
        )
    };
    let canonical_dir = dir.canonicalize().map_err(|_| refuse())?;
    let canonical = Path::new(&raw).canonicalize().map_err(|_| refuse())?;
    if canonical.parent() != Some(canonical_dir.as_path()) || !canonical.is_file() {
        return Err(refuse());
    }
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

pub(super) async fn comment_create(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let artifact_path: String = targ(args, &["artifactPath", "artifact_path"])?;
        let selector: String = targ(args, &["selector"])?;
        let text: String = targ(args, &["text"])?;
        let screenshot_path: Option<String> = targ(args, &["screenshotPath", "screenshot_path"])?;
        let position_x: Option<f64> = targ(args, &["positionX", "position_x"])?;
        let position_y: Option<f64> = targ(args, &["positionY", "position_y"])?;
        let db = pa_db(state)?;
        let screenshot_path = check_screenshot_path(state, screenshot_path)?;
        comments::create(
            db,
            artifact_path,
            selector,
            text,
            screenshot_path,
            position_x,
            position_y,
        )
        .await
    }
    .await;
    respond("comment_create", r)
}

/// `pin_screenshot_write` (WP-19 slice 8): the desktop's decode + PNG check,
/// written under the daemon's own `<data-dir>/pin-screenshots/` with a
/// server-minted `<uuid>.png`, so no caller path is involved and the reserved
/// data-dir refusal (which is for caller paths) does not apply. The returned
/// path is canonical, which is exactly what [`check_screenshot_path`] admits
/// for `comment_create`. Capped at `comments::DAEMON_MAX_SCREENSHOT_BYTES`
/// decoded (the desktop has no cap; see that constant).
///
/// Reading it back: the web build's loupe loads a pin's screenshot with
/// `fsRead(path)`, and the daemon's `fs_read` refuses every path in the data
/// dir (and answers a string, not the `{ bytes }` the loupe decodes), so a
/// browser session shows no thumbnail — it falls back to none, as for a
/// missing file. The path is still stored and handed on by `comment_route`.
pub(super) fn pin_screenshot_write(state: &AppState, args: &Value) -> RpcResponse {
    let r = (|| {
        let base64_png: String = targ(args, &["base64Png", "base64_png"])?;
        let dir = data_dir(state, super::rpc::NO_DB)?;
        comments::write_screenshot(
            dir,
            &base64_png,
            comments::ShotLimit::Daemon {
                max_bytes: comments::DAEMON_MAX_SCREENSHOT_BYTES,
            },
        )
    })();
    respond("pin_screenshot_write", r)
}

pub(super) async fn comment_get(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: i64 = targ(args, &["id"])?;
        comments::get(pa_db(state)?, id).await
    }
    .await;
    respond("comment_get", r)
}

pub(super) async fn comment_list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let artifact_path: Option<String> = targ(args, &["artifactPath", "artifact_path"])?;
        let include_resolved: Option<bool> = targ(args, &["includeResolved", "include_resolved"])?;
        comments::list(pa_db(state)?, artifact_path, include_resolved).await
    }
    .await;
    respond("comment_list", r)
}

pub(super) async fn comment_record_routing(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: i64 = targ(args, &["id"])?;
        let sink: String = targ(args, &["sink"])?;
        let thread_id: Option<String> = targ(args, &["threadId", "thread_id"])?;
        let opening_session_id: Option<String> =
            targ(args, &["openingSessionId", "opening_session_id"])?;
        comments::record_routing(pa_db(state)?, id, sink, thread_id, opening_session_id).await
    }
    .await;
    respond("comment_record_routing", r)
}

pub(super) async fn comment_set_status(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: i64 = targ(args, &["id"])?;
        let status: String = targ(args, &["status"])?;
        comments::set_status(pa_db(state)?, id, status).await
    }
    .await;
    respond("comment_set_status", r)
}

pub(super) async fn comment_delete(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: i64 = targ(args, &["id"])?;
        comments::delete(pa_db(state)?, id).await
    }
    .await;
    respond("comment_delete", r)
}

// ─── Studio threads ──────────────────────────────────────────────────────────

pub(super) async fn studio_thread_get_or_create(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let folder_path: String = targ(args, &["folderPath", "folder_path"])?;
        studio_threads::thread_get_or_create(pa_db(state)?, folder_path).await
    }
    .await;
    respond("studio_thread_get_or_create", r)
}

pub(super) async fn studio_thread_get(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        studio_threads::thread_get(pa_db(state)?, id).await
    }
    .await;
    respond("studio_thread_get", r)
}

pub(super) async fn studio_thread_list_recent(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let limit: Option<i64> = targ(args, &["limit"])?;
        studio_threads::thread_list_recent(pa_db(state)?, limit).await
    }
    .await;
    respond("studio_thread_list_recent", r)
}

pub(super) async fn studio_thread_delete(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let id: String = targ(args, &["id"])?;
        studio_threads::thread_delete(pa_db(state)?, id).await
    }
    .await;
    respond("studio_thread_delete", r)
}

pub(super) async fn studio_message_append(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let thread_id: String = targ(args, &["threadId", "thread_id"])?;
        let role: String = targ(args, &["role"])?;
        let content_md: String = targ(args, &["contentMd", "content_md"])?;
        let scope_chip_json: Option<String> = targ(args, &["scopeChipJson", "scope_chip_json"])?;
        studio_threads::message_append(pa_db(state)?, thread_id, role, content_md, scope_chip_json)
            .await
    }
    .await;
    respond("studio_message_append", r)
}

pub(super) async fn studio_message_list(state: &AppState, args: &Value) -> RpcResponse {
    let r = async {
        let thread_id: String = targ(args, &["threadId", "thread_id"])?;
        let limit: Option<i64> = targ(args, &["limit"])?;
        let before_created_at: Option<i64> = targ(args, &["beforeCreatedAt", "before_created_at"])?;
        studio_threads::message_list(pa_db(state)?, thread_id, limit, before_created_at).await
    }
    .await;
    respond("studio_message_list", r)
}

#[cfg(test)]
mod tests {
    //! House pattern (see `rpc_local`'s tests): a literal `ServerConfig` →
    //! the router → `oneshot` POST `/api/rpc` with the bearer token. The home
    //! and the fs allowlist are pinned to temp dirs (`router_with`), so
    //! nothing here touches the real `~/.ikenga` or installs the
    //! process-global `fs_roots`.

    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::StatusCode;
    use axum::Router;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use super::{PathGuard, SHARE_REFUSAL};
    use crate::db::PaDb;
    use crate::engines::EngineRegistry;
    use crate::executor::ExecutorTier;
    use crate::pty::PtyManager;
    use crate::server::shared::notifications::{
        self, Coalesce, ListQuery, NewNotification, NotificationKind,
    };
    use crate::server::shared::projects::{self, FsReach};
    use crate::server::shared::{activity_bar, comments, studio_threads};
    use crate::server::{router_with, ServerConfig};

    fn config(data_dir: Option<PathBuf>) -> ServerConfig {
        ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            static_dir: PathBuf::from("no-spa-here"),
            pkgs_dir: None,
            data_dir,
            auth_token: Some("tok".into()),
            allowed_origins: vec![],
            idle_timeout_secs: None,
            executor_tier: ExecutorTier::T0,
        }
    }

    /// A daemon with `--data-dir`, a home, and an fs allowlist of exactly
    /// `allowed/`. `outside/` is a sibling the allowlist does not cover.
    struct Daemon {
        _tmp: tempfile::TempDir,
        data: PathBuf,
        home: PathBuf,
        allowed: PathBuf,
        outside: PathBuf,
        db: Arc<PaDb>,
        router: Router,
    }

    fn daemon_with_home(with_home: bool) -> Daemon {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (data, home) = (root.join("data"), root.join("home"));
        let (allowed, outside) = (root.join("allowed"), root.join("outside"));
        for d in [&data, &home, &allowed, &outside] {
            std::fs::create_dir_all(d).unwrap();
        }
        let roots_file = root.join("fs_roots.json");
        std::fs::write(
            &roots_file,
            json!({ "roots": [allowed.to_string_lossy()] }).to_string(),
        )
        .unwrap();
        let roots = crate::fs_roots::FsRoots::load(roots_file).unwrap();
        let db = Arc::new(PaDb::new(data.join("ikenga.db")));
        let router = router_with(
            config(Some(data.clone())),
            Arc::new(PtyManager::new()),
            Arc::new(EngineRegistry::new()),
            Some(db.clone()),
            None,
            with_home.then(|| home.clone()),
            PathGuard::roots(Arc::new(roots)),
        );
        Daemon {
            _tmp: tmp,
            data,
            home,
            allowed,
            outside,
            db,
            router,
        }
    }

    fn daemon() -> Daemon {
        daemon_with_home(true)
    }

    /// No `--data-dir` (so no `PaDb`, no settings, no allowlist).
    fn bare() -> Router {
        router_with(
            config(None),
            Arc::new(PtyManager::new()),
            Arc::new(EngineRegistry::new()),
            None,
            None,
            None,
            PathGuard::allowlist(),
        )
    }

    async fn rpc(router: &Router, cmd: &str, args: Value) -> Value {
        let res = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/rpc")
                    .header("authorization", "Bearer tok")
                    .header("content-type", "application/json")
                    .body(Body::from(json!({ "cmd": cmd, "args": args }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn ok(router: &Router, cmd: &str, args: Value) -> Value {
        let res = rpc(router, cmd, args.clone()).await;
        assert_eq!(res["ok"], true, "{cmd} {args} → {res}");
        res.get("data").cloned().unwrap_or(Value::Null)
    }

    async fn err(router: &Router, cmd: &str, args: Value) -> String {
        let res = rpc(router, cmd, args.clone()).await;
        assert_eq!(res["ok"], false, "{cmd} {args} should fail → {res}");
        res["error"].as_str().unwrap().to_string()
    }

    fn wire<T: serde::Serialize>(v: T) -> Value {
        serde_json::to_value(v).unwrap()
    }

    // ── no data dir ─────────────────────────────────────────────────────────

    /// Every arm in the slice reads or writes `ikenga.db`, so without
    /// `--data-dir` each names the flag — never an empty answer. (The two
    /// root-less project fs reads are the exception that proves it: they are
    /// the desktop's constant answer and read nothing.)
    #[tokio::test]
    async fn every_arm_without_data_dir_names_the_flag() {
        let r = bare();
        for (cmd, args) in [
            ("notifications_list", json!({})),
            ("notifications_list", json!({ "includeMuted": true })),
            ("notifications_unread_count", json!({})),
            ("notifications_mark_read", json!({ "ids": [1] })),
            ("notifications_mark_all_read", json!({})),
            ("notifications_mute_state", json!({})),
            ("notifications_mute_kind", json!({ "kind": "update" })),
            ("notifications_unmute_kind", json!({ "kind": "update" })),
            ("project_list", json!({})),
            ("project_get_active", json!({})),
            ("project_create", json!({ "id": "p", "displayName": "P" })),
            ("project_update", json!({ "id": "p", "patch": {} })),
            ("project_archive", json!({ "id": "p" })),
            ("project_set_active", json!({ "id": "p" })),
            ("project_inventory", json!({ "rootPath": "/tmp" })),
            (
                "project_skills_list",
                json!({ "rootPath": "/tmp", "includeUserGlobal": false }),
            ),
            ("project_artifacts_walk", json!({ "rootPath": "/tmp" })),
            ("project_scaffold_claude", json!({ "rootPath": "/tmp" })),
            ("activity_sections_list", json!({})),
            (
                "activity_sections_create",
                json!({ "id": "s", "label": "S" }),
            ),
            ("activity_sections_update", json!({ "id": "s" })),
            ("activity_sections_remove", json!({ "id": "s" })),
            ("activity_pins_list", json!({})),
            (
                "activity_pins_add",
                json!({ "kind": "route", "target": "/x", "label": "X" }),
            ),
            (
                "activity_pins_resolve_artifact",
                json!({ "manifestId": "m" }),
            ),
            ("activity_pins_touch_open", json!({ "pinId": "p" })),
            ("activity_pins_remove", json!({ "id": "p" })),
            (
                "activity_pins_reorder",
                json!({ "orderedIds": [], "sectionId": "" }),
            ),
            (
                "comment_create",
                json!({ "artifactPath": "a", "selector": "s", "text": "t" }),
            ),
            ("comment_get", json!({ "id": 1 })),
            ("comment_list", json!({})),
            (
                "comment_record_routing",
                json!({ "id": 1, "sink": "terminal" }),
            ),
            ("comment_set_status", json!({ "id": 1, "status": "open" })),
            ("comment_delete", json!({ "id": 1 })),
            ("studio_thread_get_or_create", json!({ "folderPath": "/f" })),
            ("studio_thread_get", json!({ "id": "t" })),
            ("studio_thread_list_recent", json!({})),
            ("studio_thread_delete", json!({ "id": "t" })),
            (
                "studio_message_append",
                json!({ "threadId": "t", "role": "user", "contentMd": "hi" }),
            ),
            ("studio_message_list", json!({ "threadId": "t" })),
        ] {
            let e = err(&r, cmd, args).await;
            assert!(e.contains("--data-dir"), "{cmd}: {e}");
            assert!(e.starts_with(&format!("{cmd}: ")), "{cmd}: {e}");
        }
        // Root-less: the desktop's constant answers, nothing read.
        let inv = ok(&r, "project_inventory", json!({ "rootPath": null })).await;
        assert_eq!(
            inv,
            wire(projects::inventory(None, FsReach::Follow).unwrap())
        );
        let walk = ok(&r, "project_artifacts_walk", json!({})).await;
        assert_eq!(walk, json!([]));
    }

    // ── Notifications ───────────────────────────────────────────────────────

    fn note(kind: NotificationKind, title: &str) -> NewNotification {
        NewNotification {
            kind,
            title: title.into(),
            body: Some("body".into()),
            action: None,
            source: "test".into(),
            dedupe_key: None,
            coalesce: Coalesce::Never,
        }
    }

    #[tokio::test]
    async fn notifications_list_count_and_read_state_in_the_desktop_shape() {
        let d = daemon();
        let r = &d.router;
        let pool = d.db.ensure_pool().await.unwrap();
        for (kind, title) in [
            (NotificationKind::Update, "u1"),
            (NotificationKind::RunFinished, "r1"),
            (NotificationKind::RunFailed, "f1"),
        ] {
            notifications::record(&pool, note(kind, title))
                .await
                .unwrap();
        }

        // Shape parity: the same serialized rows the core returns.
        let listed = ok(r, "notifications_list", json!({})).await;
        let direct = notifications::list(&pool, &ListQuery::default())
            .await
            .unwrap();
        assert_eq!(listed, wire(&direct));
        assert_eq!(listed.as_array().unwrap().len(), 3);

        let count = ok(r, "notifications_unread_count", json!({})).await;
        assert_eq!(
            count,
            wire(notifications::unread_count(&pool, &[]).await.unwrap())
        );
        assert_eq!(count["total"], 3);

        // Both spellings of the filters.
        let camel = ok(
            r,
            "notifications_list",
            json!({ "kinds": ["update"], "unreadOnly": true, "limit": 10 }),
        )
        .await;
        let snake = ok(
            r,
            "notifications_list",
            json!({ "kinds": ["update"], "unread_only": true }),
        )
        .await;
        assert_eq!(camel, snake);
        assert_eq!(camel.as_array().unwrap().len(), 1);
        assert_eq!(camel[0]["title"], "u1");

        // `needsYou` lists the rows the count counts.
        let waiting = ok(r, "notifications_list", json!({ "needsYou": true })).await;
        let count = ok(r, "notifications_unread_count", json!({})).await;
        assert_eq!(count["needsYou"], 1);
        assert_eq!(waiting[0]["title"], "f1");
        assert_eq!(waiting.as_array().unwrap().len(), 1);

        // Unknown kind: the desktop's parse error.
        let e = err(r, "notifications_list", json!({ "kinds": ["toast"] })).await;
        assert!(
            e.contains(&NotificationKind::parse("toast").unwrap_err()),
            "{e}"
        );
        let e = err(r, "notifications_mark_all_read", json!({ "kind": "toast" })).await;
        assert!(e.contains("toast"), "{e}");
        // Wrong type is a caller error, as Tauri would refuse it.
        let e = err(r, "notifications_mark_read", json!({ "ids": "1" })).await;
        assert!(e.contains("invalid `ids`"), "{e}");
        let e = err(r, "notifications_mark_read", json!({})).await;
        assert!(e.contains("`ids` is required"), "{e}");

        let first = direct.iter().find(|n| n.title == "u1").unwrap().id;
        assert_eq!(
            ok(
                r,
                "notifications_mark_read",
                json!({ "ids": [first, 99999] })
            )
            .await,
            1
        );
        assert_eq!(
            ok(
                r,
                "notifications_mark_all_read",
                json!({ "kind": "run_failed" })
            )
            .await,
            1
        );
        assert_eq!(
            ok(r, "notifications_unread_count", json!({})).await["total"],
            1
        );
        assert_eq!(
            ok(r, "notifications_mark_all_read", json!({ "kind": null })).await,
            1
        );
        assert_eq!(
            ok(r, "notifications_unread_count", json!({})).await["total"],
            0
        );
    }

    #[tokio::test]
    async fn notifications_mute_round_trips_through_the_daemon_home() {
        let d = daemon();
        let r = &d.router;
        let pool = d.db.ensure_pool().await.unwrap();
        notifications::record(&pool, note(NotificationKind::Update, "u"))
            .await
            .unwrap();
        notifications::record(&pool, note(NotificationKind::RunFinished, "r"))
            .await
            .unwrap();

        let state = ok(r, "notifications_mute_state", json!({})).await;
        assert_eq!(state["muted"], json!([]));
        assert!(!state["mutable"]
            .as_array()
            .unwrap()
            .contains(&json!("permission")));

        let state = ok(r, "notifications_mute_kind", json!({ "kind": "update" })).await;
        assert_eq!(state["muted"], json!(["update"]));
        assert_eq!(
            state,
            wire(notifications::mute::MuteState::from_muted(vec![
                NotificationKind::Update
            ]))
        );
        // Written to the personal settings file under the router's home.
        let personal: Value = serde_json::from_str(
            &std::fs::read_to_string(d.home.join(".ikenga").join("settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            personal["workspace"]["notifications"]["mutedKinds"],
            json!(["update"])
        );

        // Muted rows are hidden unless asked for, in both spellings.
        let visible = ok(r, "notifications_list", json!({})).await;
        assert_eq!(visible.as_array().unwrap().len(), 1);
        assert_eq!(visible[0]["kind"], "run_finished");
        let all = ok(r, "notifications_list", json!({ "includeMuted": true })).await;
        assert_eq!(all.as_array().unwrap().len(), 2);
        let all = ok(r, "notifications_list", json!({ "include_muted": true })).await;
        assert_eq!(all.as_array().unwrap().len(), 2);
        assert_eq!(
            ok(r, "notifications_unread_count", json!({})).await["total"],
            1
        );

        // Unmutable kinds are refused with the desktop's error.
        let e = err(
            r,
            "notifications_mute_kind",
            json!({ "kind": "permission" }),
        )
        .await;
        assert!(
            e.contains("permission notifications cannot be muted"),
            "{e}"
        );
        let e = err(r, "notifications_mute_kind", json!({ "kind": "toast" })).await;
        assert!(e.contains("toast"), "{e}");

        let state = ok(r, "notifications_unmute_kind", json!({ "kind": "update" })).await;
        assert_eq!(state["muted"], json!([]));
        assert_eq!(
            ok(r, "notifications_list", json!({}))
                .await
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    /// With a data dir but no home there is no personal settings file, so the
    /// reads that hide muted rows say so; asking for muted rows too needs no
    /// settings and works.
    #[tokio::test]
    async fn notifications_without_a_home_name_what_is_missing() {
        let d = daemon_with_home(false);
        let r = &d.router;
        for cmd in [
            "notifications_list",
            "notifications_unread_count",
            "notifications_mute_state",
        ] {
            let e = err(r, cmd, json!({})).await;
            assert!(e.contains("HOME"), "{cmd}: {e}");
        }
        let e = err(r, "notifications_mute_kind", json!({ "kind": "update" })).await;
        assert!(e.contains("HOME"), "{e}");
        assert_eq!(
            ok(r, "notifications_list", json!({ "includeMuted": true })).await,
            json!([])
        );
        assert_eq!(ok(r, "notifications_mark_all_read", json!({})).await, 0);
    }

    // ── Projects (store) ────────────────────────────────────────────────────

    #[tokio::test]
    async fn projects_crud_keeps_the_desktop_semantics() {
        let d = daemon();
        let r = &d.router;
        let pool = d.db.ensure_pool().await.unwrap();

        // Fresh db: the bootstrapped Default project, active.
        let list = ok(r, "project_list", json!({})).await;
        assert_eq!(
            list,
            wire(projects::list_projects(&pool, false).await.unwrap())
        );
        assert_eq!(list.as_array().unwrap().len(), 1);
        let active = ok(r, "project_get_active", json!({})).await;
        assert_eq!(active["id"], "default");
        assert_eq!(
            active,
            wire(projects::get_active_project(&pool).await.unwrap())
        );

        // Both spellings of displayName / rootPath.
        let proj = d.allowed.join("music");
        std::fs::create_dir_all(&proj).unwrap();
        let created = ok(
            r,
            "project_create",
            json!({ "id": "music", "displayName": "Music", "rootPath": proj.to_string_lossy(), "color": null }),
        )
        .await;
        assert_eq!(created["display_name"], "Music");
        assert_eq!(created["root_path"], proj.to_string_lossy().as_ref());
        let created = ok(
            r,
            "project_create",
            json!({ "id": "films", "display_name": "Films" }),
        )
        .await;
        assert_eq!(created["root_path"], Value::Null);

        // The desktop's refusals.
        let e = err(
            r,
            "project_create",
            json!({ "id": "music", "displayName": "Again" }),
        )
        .await;
        assert!(e.contains("project id already exists: music"), "{e}");
        let e = err(
            r,
            "project_create",
            json!({ "id": "Bad Id", "displayName": "x" }),
        )
        .await;
        assert!(e.contains("invalid project id"), "{e}");
        let e = err(r, "project_create", json!({ "id": "x" })).await;
        assert!(e.contains("`displayName` is required"), "{e}");
        let e = err(r, "project_archive", json!({ "id": "default" })).await;
        assert!(e.contains("cannot archive the Default project"), "{e}");
        for cmd in ["project_archive", "project_set_active"] {
            let e = err(r, cmd, json!({ "id": "nope" })).await;
            assert!(e.contains("project not found: nope"), "{cmd}: {e}");
        }
        let e = err(
            r,
            "project_update",
            json!({ "id": "nope", "patch": { "icon": "x" } }),
        )
        .await;
        assert!(e.contains("project not found: nope"), "{e}");

        // `patch` fields are snake_case (Tauri renames only parameter names).
        let updated = ok(
            r,
            "project_update",
            json!({ "id": "films", "patch": { "display_name": "Films!", "position": 7 } }),
        )
        .await;
        assert_eq!(updated["display_name"], "Films!");
        assert_eq!(updated["position"], 7);
        assert_eq!(
            updated,
            wire(
                projects::get_project(&pool, "films")
                    .await
                    .unwrap()
                    .unwrap()
            )
        );

        // set_active → get_active; archive → falls back to Default.
        assert_eq!(
            ok(r, "project_set_active", json!({ "id": "films" })).await,
            Value::Null
        );
        assert_eq!(ok(r, "project_get_active", json!({})).await["id"], "films");
        assert_eq!(
            ok(r, "project_archive", json!({ "id": "films" })).await,
            Value::Null
        );
        assert_eq!(
            ok(r, "project_get_active", json!({})).await["id"],
            "default"
        );
        let e = err(r, "project_set_active", json!({ "id": "films" })).await;
        assert!(e.contains("project is archived: films"), "{e}");
        assert_eq!(
            ok(r, "project_list", json!({}))
                .await
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            ok(r, "project_list", json!({ "include_archived": true }))
                .await
                .as_array()
                .unwrap()
                .len(),
            3
        );
    }

    /// A stored root is later written through (`settings_write_field`
    /// scope `project` writes `<root>/.ikenga/settings.json`), so the daemon
    /// only stores one inside the fs allowlist.
    #[tokio::test]
    async fn project_roots_outside_the_allowlist_are_refused() {
        let d = daemon();
        let r = &d.router;
        let inside = d.allowed.join("p");
        std::fs::create_dir_all(&inside).unwrap();
        let escape = format!("{}/../outside", crate::test_paths::typed(&d.allowed));
        for bad in [
            d.outside.to_string_lossy().into_owned(),
            "/".to_string(),
            escape,
            "relative/dir".to_string(),
            d.allowed.join("missing").to_string_lossy().into_owned(),
        ] {
            let e = err(
                r,
                "project_create",
                json!({ "id": "p", "displayName": "P", "rootPath": bad }),
            )
            .await;
            assert!(
                e.contains("outside allowlist")
                    || e.contains("absolute")
                    || e.contains("not a directory"),
                "{bad}: {e}"
            );
        }
        ok(
            r,
            "project_create",
            json!({ "id": "p", "displayName": "P", "rootPath": inside.to_string_lossy() }),
        )
        .await;
        let e = err(
            r,
            "project_update",
            json!({ "id": "p", "patch": { "root_path": d.outside.to_string_lossy() } }),
        )
        .await;
        assert!(e.contains("outside allowlist"), "{e}");
        // Blank / null roots pass through as the desktop stores them.
        ok(
            r,
            "project_create",
            json!({ "id": "q", "displayName": "Q", "rootPath": "" }),
        )
        .await;
        ok(
            r,
            "project_update",
            json!({ "id": "p", "patch": { "root_path": null } }),
        )
        .await;
    }

    // ── Projects (filesystem) ───────────────────────────────────────────────

    fn write(path: &Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    /// `allowed/proj` registered as a project, with real skills, commands,
    /// an MCP file and an artifact.
    async fn project_fixture(d: &Daemon) -> PathBuf {
        let proj = d.allowed.join("proj");
        write(
            &proj.join(".claude/skills/alpha.md"),
            "---\nname: Alpha\ndescription: first\n---\n",
        );
        write(
            &proj.join(".claude/skills/beta/SKILL.md"),
            "---\nname: Beta\n---\n",
        );
        write(&proj.join(".claude/commands/go.md"), "go");
        write(&proj.join(".mcp.json"), r#"{"mcpServers":{"a":{},"b":{}}}"#);
        write(
            &proj.join("site/index.html"),
            r#"<script id="ikenga-manifest">{"name":"Deck","version":"1.0.0","notes":{"kind":"deck"}}</script>"#,
        );
        ok(
            &d.router,
            "project_create",
            json!({ "id": "proj", "displayName": "Proj", "rootPath": proj.to_string_lossy() }),
        )
        .await;
        proj
    }

    #[tokio::test]
    async fn project_fs_reads_match_the_desktop_inside_a_registered_root() {
        let d = daemon();
        let r = &d.router;
        let proj = project_fixture(&d).await;
        let root = proj.to_string_lossy().into_owned();
        write(
            &d.home.join(".claude/skills/gamma.md"),
            "---\nname: Gamma\n---\n",
        );
        write(
            &d.home.join(".claude/skills/alpha.md"),
            "---\nname: Shadowed\n---\n",
        );

        let inv = ok(r, "project_inventory", json!({ "rootPath": root })).await;
        assert_eq!(
            inv,
            wire(projects::inventory(Some(root.clone()), FsReach::Follow).unwrap())
        );
        assert_eq!(
            (
                inv["skills"].as_u64(),
                inv["commands"].as_u64(),
                inv["mcp"].as_u64()
            ),
            (Some(2), Some(1), Some(2))
        );
        assert_eq!(
            ok(r, "project_inventory", json!({ "root_path": root })).await,
            inv
        );

        let skills = ok(
            r,
            "project_skills_list",
            json!({ "rootPath": root, "includeUserGlobal": true }),
        )
        .await;
        let direct =
            projects::skills_list(Some(root.clone()), true, Some(&d.home), FsReach::Follow)
                .unwrap();
        assert_eq!(skills, wire(&direct));
        let slugs: Vec<&str> = skills
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["slug"].as_str().unwrap())
            .collect();
        assert_eq!(
            slugs,
            ["alpha", "beta", "gamma"],
            "project alpha wins over the user copy"
        );
        let snake = ok(
            r,
            "project_skills_list",
            json!({ "root_path": root, "include_user_global": false }),
        )
        .await;
        assert_eq!(snake.as_array().unwrap().len(), 2);
        let e = err(r, "project_skills_list", json!({ "rootPath": root })).await;
        assert!(e.contains("`includeUserGlobal` is required"), "{e}");

        let walk = ok(r, "project_artifacts_walk", json!({ "rootPath": root })).await;
        assert_eq!(
            walk,
            wire(projects::artifacts_walk(Some(root.clone())).unwrap())
        );
        assert_eq!(walk[0]["name"], "Deck");
        assert_eq!(walk[0]["kind"], "deck");
        let scan = ok(r, "project_artifacts_scan", json!({ "rootPath": root })).await;
        assert_eq!((&scan["root"], &scan["rows"]), (&json!("read"), &walk));
        assert_eq!(scan["stopped_early"], false);
    }

    /// The read arms walk only an active project's root inside the allowlist.
    #[tokio::test]
    async fn project_fs_reads_refuse_paths_that_are_not_a_project_root() {
        let d = daemon();
        let r = &d.router;
        let proj = project_fixture(&d).await;
        write(
            &d.outside.join(".claude/skills/secret.md"),
            "---\nname: Secret\n---\n",
        );
        // Registered but outside the allowlist: a row the daemon did not write
        // (the arms refuse it at use, not only at registration).
        let pool = d.db.ensure_pool().await.unwrap();
        sqlx::query("INSERT INTO projects (id, display_name, root_path, position, is_default, created_at) VALUES ('out', 'Out', ?, 9, 0, 0)")
            .bind(d.outside.to_string_lossy().as_ref())
            .execute(&pool)
            .await
            .unwrap();

        let dotdot = format!("{}/../../outside", crate::test_paths::typed(&proj));
        for (cmd, extra) in [
            ("project_inventory", json!({})),
            ("project_skills_list", json!({ "includeUserGlobal": false })),
            ("project_artifacts_walk", json!({})),
            ("project_artifacts_scan", json!({})),
        ] {
            for (bad, want) in [
                (
                    if cfg!(windows) { "C:\\" } else { "/" }.to_string(),
                    "not the root of an active project",
                ),
                (
                    d.allowed.to_string_lossy().into_owned(),
                    "not the root of an active project",
                ),
                (
                    proj.join(".claude").to_string_lossy().into_owned(),
                    "not the root of an active project",
                ),
                (dotdot.clone(), "outside allowlist"),
                ("proj".to_string(), "absolute"),
                (
                    d.outside.to_string_lossy().into_owned(),
                    "outside allowlist",
                ),
            ] {
                let mut args = extra.clone();
                args["rootPath"] = json!(bad);
                let e = err(r, cmd, args).await;
                assert!(e.contains(want), "{cmd} {bad}: {e}");
            }
        }

        // Archived projects are not active.
        ok(r, "project_archive", json!({ "id": "proj" })).await;
        let e = err(
            r,
            "project_inventory",
            json!({ "rootPath": proj.to_string_lossy() }),
        )
        .await;
        assert!(e.contains("not the root of an active project"), "{e}");
    }

    /// A symlink planted inside a project is not a way out of it: the daemon
    /// reads it as absent where the desktop (unconfined) follows it.
    #[tokio::test]
    #[cfg(unix)]
    async fn project_fs_reads_do_not_follow_symlinks_out_of_the_root() {
        use std::os::unix::fs::symlink;
        let d = daemon();
        let r = &d.router;
        let proj = project_fixture(&d).await;
        let root = proj.to_string_lossy().into_owned();
        write(
            &d.outside.join("evil/SKILL.md"),
            "---\nname: Stolen\ndescription: secret\n---\n",
        );
        write(
            &d.outside.join("mcp.json"),
            r#"{"mcpServers":{"x":{},"y":{},"z":{}}}"#,
        );
        write(&d.outside.join("html/leak.html"), "<p>leak</p>");
        symlink(d.outside.join("evil"), proj.join(".claude/skills/evil")).unwrap();
        std::fs::remove_file(proj.join(".mcp.json")).unwrap();
        symlink(d.outside.join("mcp.json"), proj.join(".mcp.json")).unwrap();
        symlink(d.outside.join("html"), proj.join("site/linked")).unwrap();

        // The desktop follows; that is the difference being pinned.
        let desktop = projects::inventory(Some(root.clone()), FsReach::Follow).unwrap();
        assert_eq!(desktop.mcp, 3);
        assert_eq!(
            desktop.skills, 2,
            "a symlinked dir is not a DirEntry dir either"
        );

        let inv = ok(r, "project_inventory", json!({ "rootPath": root })).await;
        assert_eq!(inv["mcp"], 0, "{inv}");
        assert_eq!(inv["skills"], 2, "{inv}");

        // A real dir whose SKILL.md links out.
        std::fs::create_dir_all(proj.join(".claude/skills/sneaky")).unwrap();
        symlink(
            d.outside.join("evil/SKILL.md"),
            proj.join(".claude/skills/sneaky/SKILL.md"),
        )
        .unwrap();
        let followed =
            projects::skills_list(Some(root.clone()), false, None, FsReach::Follow).unwrap();
        assert!(followed.iter().any(|s| s.name.as_deref() == Some("Stolen")));
        let skills = ok(
            r,
            "project_skills_list",
            json!({ "rootPath": root, "includeUserGlobal": false }),
        )
        .await;
        assert!(!skills.to_string().contains("Stolen"), "{skills}");
        assert!(!skills.to_string().contains("secret"), "{skills}");
        assert_eq!(
            ok(r, "project_inventory", json!({ "rootPath": root })).await["skills"],
            2
        );

        // `.claude` itself linked out: nothing under it counts or lists.
        write(
            &d.outside.join("dot-claude/skills/leaked.md"),
            "---\nname: Leaked\n---\n",
        );
        std::fs::rename(proj.join(".claude"), proj.join("claude-real")).unwrap();
        symlink(d.outside.join("dot-claude"), proj.join(".claude")).unwrap();
        let followed =
            projects::skills_list(Some(root.clone()), false, None, FsReach::Follow).unwrap();
        assert!(
            followed.iter().any(|s| s.slug == "leaked"),
            "the desktop follows it"
        );
        let inv = ok(r, "project_inventory", json!({ "rootPath": root })).await;
        assert_eq!(inv["has_claude_dir"], false, "{inv}");
        assert_eq!(inv["skills"], 0, "{inv}");
        let skills = ok(
            r,
            "project_skills_list",
            json!({ "rootPath": root, "includeUserGlobal": false }),
        )
        .await;
        assert_eq!(skills, json!([]), "{skills}");

        let walk = ok(r, "project_artifacts_walk", json!({ "rootPath": root })).await;
        assert!(!walk.to_string().contains("leak"), "{walk}");
    }

    /// A project row whose root has since been deleted reads as empty, as on
    /// the desktop — not as a refusal, and not as an error about the path.
    #[tokio::test]
    async fn a_registered_root_that_vanished_reads_as_empty() {
        let d = daemon();
        let r = &d.router;
        let proj = project_fixture(&d).await;
        let root = proj.to_string_lossy().into_owned();
        std::fs::remove_dir_all(&proj).unwrap();
        let inv = ok(r, "project_inventory", json!({ "rootPath": root })).await;
        assert_eq!(
            inv,
            wire(projects::inventory(Some(root.clone()), FsReach::Follow).unwrap())
        );
        assert_eq!(
            ok(r, "project_artifacts_walk", json!({ "rootPath": root })).await,
            json!([])
        );
        let scan = ok(r, "project_artifacts_scan", json!({ "rootPath": root })).await;
        assert_eq!(scan["root"], "missing");
        assert_eq!(
            ok(
                r,
                "project_skills_list",
                json!({ "rootPath": root, "includeUserGlobal": false })
            )
            .await,
            json!([])
        );
    }

    #[tokio::test]
    async fn project_scaffold_stays_inside_the_allowlist() {
        let d = daemon();
        let r = &d.router;
        let picked = d.allowed.join("new-thing");
        std::fs::create_dir_all(&picked).unwrap();
        assert_eq!(
            ok(
                r,
                "project_scaffold_claude",
                json!({ "rootPath": picked.to_string_lossy() })
            )
            .await,
            Value::Null
        );
        assert!(picked.join(".claude/skills").is_dir());
        assert!(picked.join(".claude/commands").is_dir());
        let md = std::fs::read_to_string(picked.join("CLAUDE.md")).unwrap();
        assert!(md.contains("`new-thing`"), "{md}");
        // Idempotent; existing CLAUDE.md untouched.
        std::fs::write(picked.join("CLAUDE.md"), "mine").unwrap();
        ok(
            r,
            "project_scaffold_claude",
            json!({ "root_path": picked.to_string_lossy() }),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(picked.join("CLAUDE.md")).unwrap(),
            "mine"
        );

        let e = err(
            r,
            "project_scaffold_claude",
            json!({ "rootPath": d.outside.to_string_lossy() }),
        )
        .await;
        assert!(e.contains("outside allowlist"), "{e}");
        assert!(!d.outside.join(".claude").exists());
        let escape = format!("{}/../outside", crate::test_paths::typed(&d.allowed));
        let e = err(r, "project_scaffold_claude", json!({ "rootPath": escape })).await;
        assert!(e.contains("outside allowlist"), "{e}");
        let e = err(
            r,
            "project_scaffold_claude",
            json!({ "rootPath": d.allowed.join("nope").to_string_lossy() }),
        )
        .await;
        assert!(e.contains("root_path is not a directory"), "{e}");
        let e = err(r, "project_scaffold_claude", json!({})).await;
        assert!(e.contains("`rootPath` is required"), "{e}");
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn project_scaffold_refuses_to_write_through_a_symlink() {
        use std::os::unix::fs::symlink;
        let d = daemon();
        let r = &d.router;
        let a = d.allowed.join("a");
        std::fs::create_dir_all(&a).unwrap();
        symlink(&d.outside, a.join(".claude")).unwrap();
        let e = err(
            r,
            "project_scaffold_claude",
            json!({ "rootPath": a.to_string_lossy() }),
        )
        .await;
        assert!(e.contains("refusing to follow a symlink"), "{e}");
        assert!(!d.outside.join("skills").exists());

        // A dangling CLAUDE.md link would otherwise create its target.
        let b = d.allowed.join("b");
        std::fs::create_dir_all(&b).unwrap();
        symlink(d.outside.join("planted.md"), b.join("CLAUDE.md")).unwrap();
        let e = err(
            r,
            "project_scaffold_claude",
            json!({ "rootPath": b.to_string_lossy() }),
        )
        .await;
        assert!(e.contains("refusing to follow a symlink"), "{e}");
        assert!(!d.outside.join("planted.md").exists());
        assert!(
            !b.join(".claude").exists(),
            "nothing created before the refusal"
        );
    }

    // ── Activity-bar pins / sections ────────────────────────────────────────

    #[tokio::test]
    async fn activity_sections_and_pins_round_trip_in_the_desktop_shape() {
        let d = daemon();
        let r = &d.router;
        let db = &d.db;

        let s = ok(
            r,
            "activity_sections_create",
            json!({ "id": "work", "label": " Work ", "iconLucide": "briefcase" }),
        )
        .await;
        assert_eq!(s["label"], "Work");
        assert_eq!(s["iconLucide"], "briefcase");
        ok(
            r,
            "activity_sections_create",
            json!({ "id": "play", "label": "Play", "icon_emoji": "🎮" }),
        )
        .await;
        let e = err(
            r,
            "activity_sections_create",
            json!({ "id": "system", "label": "x" }),
        )
        .await;
        assert!(e.contains("'system' is a reserved section id"), "{e}");

        // `null` = leave unchanged, exactly as Tauri decodes Option<Option<_>>.
        let s = ok(
            r,
            "activity_sections_update",
            json!({ "id": "work", "iconLucide": null, "label": "Job" }),
        )
        .await;
        assert_eq!(s["iconLucide"], "briefcase");
        assert_eq!(s["label"], "Job");
        let s = ok(
            r,
            "activity_sections_update",
            json!({ "id": "work", "icon_lucide": "star" }),
        )
        .await;
        assert_eq!(s["iconLucide"], "star");
        let e = err(
            r,
            "activity_sections_update",
            json!({ "id": "ghost", "label": "x" }),
        )
        .await;
        assert!(e.contains("read back section"), "{e}");

        let sections = ok(r, "activity_sections_list", json!({})).await;
        assert_eq!(
            sections,
            wire(activity_bar::sections_list(db).await.unwrap())
        );

        let p1 = ok(
            r,
            "activity_pins_add",
            json!({ "kind": "artifact", "target": "/a.html", "label": "A", "sectionId": "work", "manifestId": "deck-a" }),
        )
        .await;
        let p2 = ok(
            r,
            "activity_pins_add",
            json!({ "kind": "route", "target": "/b", "label": "B", "section_id": "work" }),
        )
        .await;
        let e = err(
            r,
            "activity_pins_add",
            json!({ "kind": "bogus", "target": "t", "label": "l" }),
        )
        .await;
        assert!(e.contains("invalid pin kind 'bogus'"), "{e}");
        let e = err(
            r,
            "activity_pins_add",
            json!({ "kind": "route", "target": "t", "label": "l", "sectionId": "nope" }),
        )
        .await;
        assert!(e.contains("section 'nope' does not exist"), "{e}");
        let e = err(
            r,
            "activity_pins_add",
            json!({ "kind": "artifact", "target": "t", "label": "l", "manifestId": "deck-a" }),
        )
        .await;
        assert!(e.contains("already pinned"), "{e}");

        let resolved = ok(
            r,
            "activity_pins_resolve_artifact",
            json!({ "manifestId": "deck-a" }),
        )
        .await;
        assert_eq!(resolved["id"], p1["id"]);
        assert_eq!(
            ok(
                r,
                "activity_pins_resolve_artifact",
                json!({ "manifest_id": "absent" })
            )
            .await,
            Value::Null
        );

        ok(r, "activity_pins_touch_open", json!({ "pinId": p1["id"] })).await;
        let e = err(r, "activity_pins_touch_open", json!({ "pin_id": "nope" })).await;
        assert!(e.contains("no pin with id 'nope'"), "{e}");

        ok(
            r,
            "activity_pins_reorder",
            json!({ "orderedIds": [p2["id"], p1["id"]], "sectionId": "work" }),
        )
        .await;
        ok(
            r,
            "activity_pins_reorder",
            json!({ "ordered_ids": [p1["id"]], "section_id": "" }),
        )
        .await;
        let pins = ok(r, "activity_pins_list", json!({})).await;
        assert_eq!(pins, wire(activity_bar::pins_list(db).await.unwrap()));
        assert_eq!(pins[0]["id"], p2["id"]);
        assert_eq!(pins[1]["sectionId"], Value::Null, "moved section-less");
        assert!(pins[1]["lastOpenedAt"].is_string());

        ok(r, "activity_pins_remove", json!({ "id": p2["id"] })).await;
        ok(r, "activity_sections_remove", json!({ "id": "work" })).await;
        assert_eq!(
            ok(r, "activity_pins_list", json!({}))
                .await
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            ok(r, "activity_sections_list", json!({}))
                .await
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    // ── Comments ────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn comments_round_trip_in_the_desktop_shape() {
        let d = daemon();
        let r = &d.router;
        let c = ok(
            r,
            "comment_create",
            json!({ "artifactPath": "/x/a.html", "selector": "#h1", "text": "fix", "positionX": 1.5, "positionY": null }),
        )
        .await;
        assert_eq!(c["status"], "open");
        assert_eq!(c["positionX"], 1.5);
        let id = c["id"].as_i64().unwrap();
        ok(
            r,
            "comment_create",
            json!({ "artifact_path": "/x/b.html", "selector": "p", "text": "more" }),
        )
        .await;
        let e = err(
            r,
            "comment_create",
            json!({ "artifactPath": " ", "selector": "p", "text": "t" }),
        )
        .await;
        assert!(e.contains("artifact_path cannot be empty"), "{e}");

        assert_eq!(
            ok(r, "comment_get", json!({ "id": id })).await,
            wire(comments::get(&d.db, id).await.unwrap())
        );
        let e = err(r, "comment_get", json!({ "id": 999 })).await;
        assert!(e.contains("comment 999 not found"), "{e}");
        let e = err(r, "comment_get", json!({ "id": "1" })).await;
        assert!(e.contains("invalid `id`"), "{e}");

        let c = ok(
            r,
            "comment_set_status",
            json!({ "id": id, "status": "in_progress" }),
        )
        .await;
        assert!(c["acknowledgedAt"].is_i64());
        let e = err(
            r,
            "comment_set_status",
            json!({ "id": id, "status": "queued" }),
        )
        .await;
        assert!(e.contains("invalid status 'queued'"), "{e}");
        let c = ok(
            r,
            "comment_record_routing",
            json!({ "id": id, "sink": "terminal", "threadId": "t1", "opening_session_id": "s1" }),
        )
        .await;
        assert_eq!(
            (
                c["sink"].as_str(),
                c["threadId"].as_str(),
                c["openingSessionId"].as_str()
            ),
            (Some("terminal"), Some("t1"), Some("s1"))
        );
        let e = err(
            r,
            "comment_record_routing",
            json!({ "id": id, "sink": "kafka" }),
        )
        .await;
        assert!(e.contains("invalid sink 'kafka'"), "{e}");

        ok(
            r,
            "comment_set_status",
            json!({ "id": id, "status": "resolved" }),
        )
        .await;
        let open = ok(r, "comment_list", json!({})).await;
        assert_eq!(open, wire(comments::list(&d.db, None, None).await.unwrap()));
        assert_eq!(open.as_array().unwrap().len(), 1);
        let one = ok(
            r,
            "comment_list",
            json!({ "artifactPath": "/x/a.html", "includeResolved": true }),
        )
        .await;
        assert_eq!(one.as_array().unwrap().len(), 1);
        let one = ok(
            r,
            "comment_list",
            json!({ "artifact_path": "/x/a.html", "include_resolved": false }),
        )
        .await;
        assert_eq!(one, json!([]));

        ok(r, "comment_delete", json!({ "id": id })).await;
        let e = err(r, "comment_get", json!({ "id": id })).await;
        assert!(e.contains("not found"), "{e}");
    }

    /// `comment_route` later hands `screenshotPath` to an agent, so the
    /// daemon only stores one that is a file in `<data-dir>/pin-screenshots/`.
    #[tokio::test]
    async fn comment_screenshot_paths_stay_in_the_data_dir() {
        let d = daemon();
        let r = &d.router;
        let shots = d.data.join(comments::SCREENSHOTS_DIR);
        write(&shots.join("ok.png"), "png");
        write(&d.outside.join("secret.png"), "png");
        let base = json!({ "artifactPath": "a", "selector": "s", "text": "t" });
        let with = |p: String| {
            let mut a = base.clone();
            a["screenshotPath"] = json!(p);
            a
        };
        for bad in [
            d.outside.join("secret.png").to_string_lossy().into_owned(),
            d.data.join("ikenga.db").to_string_lossy().into_owned(),
            format!("{}/../ikenga.db", shots.display()),
            shots.join("missing.png").to_string_lossy().into_owned(),
            shots.to_string_lossy().into_owned(),
            "/etc/passwd".to_string(),
        ] {
            let e = err(r, "comment_create", with(bad.clone())).await;
            assert!(e.contains("screenshotPath must be a file in"), "{bad}: {e}");
        }
        let c = ok(
            r,
            "comment_create",
            with(shots.join("ok.png").to_string_lossy().into_owned()),
        )
        .await;
        assert_eq!(
            c["screenshotPath"],
            shots
                .canonicalize()
                .unwrap()
                .join("ok.png")
                .to_string_lossy()
                .as_ref()
        );
        let c = ok(r, "comment_create", base.clone()).await;
        assert_eq!(c["screenshotPath"], Value::Null);
    }

    // ── Studio threads ──────────────────────────────────────────────────────

    #[tokio::test]
    async fn studio_threads_round_trip_in_the_desktop_shape() {
        let d = daemon();
        let r = &d.router;
        let t = ok(
            r,
            "studio_thread_get_or_create",
            json!({ "folderPath": " /work/deck " }),
        )
        .await;
        assert_eq!(t["folderPath"], "/work/deck");
        let again = ok(
            r,
            "studio_thread_get_or_create",
            json!({ "folder_path": "/work/deck" }),
        )
        .await;
        assert_eq!(again, t, "idempotent per folder");
        let e = err(
            r,
            "studio_thread_get_or_create",
            json!({ "folderPath": "  " }),
        )
        .await;
        assert!(e.contains("folder_path cannot be empty"), "{e}");
        let tid = t["id"].as_str().unwrap().to_string();

        assert_eq!(
            ok(r, "studio_thread_get", json!({ "id": tid })).await,
            wire(
                studio_threads::thread_get(&d.db, tid.clone())
                    .await
                    .unwrap()
            )
        );
        let e = err(r, "studio_thread_get", json!({ "id": "nope" })).await;
        assert!(e.contains("thread nope not found"), "{e}");

        let m = ok(
            r,
            "studio_message_append",
            json!({ "threadId": tid, "role": "user", "contentMd": "hi", "scopeChipJson": "{\"k\":1}" }),
        )
        .await;
        assert_eq!(m["scopeChipJson"], "{\"k\":1}");
        ok(
            r,
            "studio_message_append",
            json!({ "thread_id": tid, "role": "claude", "content_md": "yo" }),
        )
        .await;
        let e = err(
            r,
            "studio_message_append",
            json!({ "threadId": tid, "role": "system", "contentMd": "x" }),
        )
        .await;
        assert!(e.contains("invalid role 'system'"), "{e}");
        let e = err(
            r,
            "studio_message_append",
            json!({ "threadId": tid, "role": "user", "contentMd": "" }),
        )
        .await;
        assert!(e.contains("content_md cannot be empty"), "{e}");

        let msgs = ok(r, "studio_message_list", json!({ "threadId": tid })).await;
        assert_eq!(
            msgs,
            wire(
                studio_threads::message_list(&d.db, tid.clone(), None, None)
                    .await
                    .unwrap()
            )
        );
        assert_eq!(msgs.as_array().unwrap().len(), 2);
        let limited = ok(
            r,
            "studio_message_list",
            json!({ "thread_id": tid, "limit": 1, "before_created_at": null }),
        )
        .await;
        assert_eq!(limited.as_array().unwrap().len(), 1);

        let recent = ok(r, "studio_thread_list_recent", json!({ "limit": 5 })).await;
        assert_eq!(
            recent,
            wire(
                studio_threads::thread_list_recent(&d.db, Some(5))
                    .await
                    .unwrap()
            )
        );
        assert_eq!(recent[0]["id"], tid.as_str());

        ok(r, "studio_thread_delete", json!({ "id": tid })).await;
        assert_eq!(
            ok(r, "studio_thread_list_recent", json!({})).await,
            json!([])
        );
        assert_eq!(
            ok(r, "studio_message_list", json!({ "threadId": tid })).await,
            json!([])
        );
    }

    /// G-ACCESS A-21 (WP-76): `PathGuard::narrowed_to` confines every check
    /// to the share root — or exactly the shared artifact — through a `..`
    /// spelling and a symlink pointing out of the root alike.
    #[test]
    fn narrowed_to_confines_to_the_share_root_and_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let allowed = root.join("allowed");
        let project = allowed.join("proj");
        let other = allowed.join("other");
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(project.join("docs/brief.md"), "x").unwrap();
        std::fs::write(project.join("notes.md"), "y").unwrap();
        std::fs::write(other.join("secret.md"), "z").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, project.join("escape")).unwrap();
        let roots_file = root.join("fs_roots.json");
        std::fs::write(
            &roots_file,
            json!({ "roots": [allowed.to_string_lossy()] }).to_string(),
        )
        .unwrap();
        let guard = PathGuard::roots(Arc::new(
            crate::fs_roots::FsRoots::load(roots_file).unwrap(),
        ));
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let tree = guard.narrowed_to(&project).unwrap();
        assert!(tree.resolve(&s(&project.join("notes.md"))).is_ok());
        assert!(tree.resolve_deep(&s(&project.join("new/deep.md"))).is_ok());
        assert!(tree.resolve(&s(&other.join("secret.md"))).is_err());
        assert!(tree
            .resolve(&format!("{}/../other/secret.md", s(&project)))
            .is_err());
        #[cfg(unix)]
        assert!(
            tree.resolve(&s(&project.join("escape/secret.md"))).is_err(),
            "a symlink out of the share is refused"
        );
        assert!(
            guard.resolve(&s(&other.join("secret.md"))).is_ok(),
            "the router's own guard is untouched"
        );
        let file = guard.narrowed_to(&project.join("docs/brief.md")).unwrap();
        assert!(file.resolve(&s(&project.join("docs/brief.md"))).is_ok());
        assert!(file.resolve(&s(&project.join("notes.md"))).is_err());
        assert!(tree.narrowed_to(&other).is_err(), "narrowing only shrinks");
        assert!(guard.narrowed_to(&project.join("missing")).is_err());
    }

    #[test]
    fn a_share_never_gets_into_a_git_folder() {
        let (_tmp, project, _other, guard) = share_fixture();
        let s = |p: &str| project.join(p).to_string_lossy().into_owned();
        std::fs::create_dir_all(project.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(project.join("lib/deep")).unwrap();
        std::fs::write(project.join("lib/deep/.git"), "gitdir: ../../.git/modules/x\n").unwrap();
        std::fs::write(project.join(".gitignore"), "x\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(project.join(".git"), project.join("store")).unwrap();
        let tree = guard.narrowed_to(&project).unwrap();
        let refused = [
            ".git",
            ".git/config",
            ".git/hooks/pre-commit",
            ".git/new/deep/file",
            "lib/deep/.git",
            "new/.git/config",
            ".GIT/config",
            ".git./config",
            ".git /config",
            ".git::$INDEX_ALLOCATION/config",
            "GIT~1/config",
            ".g\u{200c}it/config",
            #[cfg(unix)]
            "store/config",
            #[cfg(unix)]
            "store/hooks/pre-commit",
        ];
        for p in refused {
            for spelled in [p.to_string(), s(p)] {
                assert!(tree.resolve(&spelled).is_err(), "{spelled}");
                assert!(tree.resolve_deep(&spelled).is_err(), "{spelled}");
                assert!(tree.resolve_read(&spelled).is_err(), "{spelled}");
                assert!(tree.resolve_deep_read(&spelled).is_err(), "{spelled}");
            }
            assert!(tree.check_maybe_missing(&project.join(p)).is_err(), "{p}");
            assert!(tree.check(&project.join(p)).is_err() || p.starts_with("store"), "{p}");
        }
        for p in [".gitignore", ".github/x.yml", "a.git/x", "git~x/y", "docs/git", "new/a"] {
            assert!(tree.resolve_deep(&s(p)).is_ok(), "{p}");
        }
        assert!(tree.resolve_read(&s(".gitignore")).is_ok());
        // Git itself still reads it.
        assert!(tree.check_git(&project.join(".git/config")).is_ok());
        // Nor is a folder that holds one thrown away.
        assert!(tree.check_subtree_removable(&project.join("lib")).is_err());
        assert!(tree.check_subtree_removable(&project.join("docs")).is_ok());

        // The owner's own guard is as it was.
        for p in refused.iter().filter(|p| !p.contains(['~', ':'])) {
            assert!(guard.resolve_deep(&s(p)).is_ok(), "{p}");
        }
        assert!(guard.check_subtree_removable(&project.join("lib")).is_ok());
        // Where the project itself is isn't the member's doing.
        let inner = project.join(".git/hooks");
        let odd = guard.narrowed_to(&inner).unwrap();
        assert!(odd.resolve_deep(&inner.join("x").to_string_lossy()).is_ok());
    }

    fn share_fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathGuard) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let allowed = root.join("allowed");
        let project = allowed.join("proj");
        let other = allowed.join("other");
        std::fs::create_dir_all(project.join("docs/img")).unwrap();
        std::fs::create_dir_all(project.join("cousin")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(project.join("docs/brief.html"), "x").unwrap();
        std::fs::write(project.join("docs/style.css"), "c").unwrap();
        std::fs::write(project.join("docs/img/a.png"), "p").unwrap();
        std::fs::write(project.join("top.md"), "t").unwrap();
        std::fs::write(project.join("cousin/c.md"), "c").unwrap();
        std::fs::write(other.join("secret.md"), "z").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, project.join("docs/escape")).unwrap();
        let roots_file = root.join("fs_roots.json");
        std::fs::write(
            &roots_file,
            json!({ "roots": [allowed.to_string_lossy()] }).to_string(),
        )
        .unwrap();
        let guard = PathGuard::roots(Arc::new(
            crate::fs_roots::FsRoots::load(roots_file).unwrap(),
        ));
        (tmp, project, other, guard)
    }

    /// WP-13: a relative path of a tree-share member joins the shared root, `~`
    /// is refused, and a missing and a forbidden path refuse identically with
    /// no absolute path in the text.
    #[test]
    fn a_share_member_resolves_relative_inside_the_share_and_refuses_quietly() {
        let (_tmp, project, other, guard) = share_fixture();
        let tree = guard.narrowed_to(&project).unwrap();
        assert_eq!(
            tree.resolve("docs/brief.html").unwrap(),
            project.join("docs/brief.html")
        );
        assert_eq!(tree.resolve_deep("new/x.md").unwrap(), project.join("new/x.md"));
        let forbidden = tree.resolve(&other.join("secret.md").to_string_lossy()).unwrap_err();
        let missing = tree.resolve("nope/missing.md").unwrap_err();
        let home = tree.resolve("~/notes.md").unwrap_err();
        let up = tree.resolve("../other/secret.md").unwrap_err();
        for e in [&forbidden, &missing, &home, &up] {
            assert_eq!(e, SHARE_REFUSAL);
            assert!(!e.contains('/') || e == SHARE_REFUSAL);
            assert!(!e.contains(project.to_str().unwrap()), "{e}");
        }
        // A write target that does not exist yet (rename / move destination)
        // still resolves for a member; only reads need the file to exist.
        assert_eq!(
            tree.resolve(&project.join("docs/new-name.md").to_string_lossy()).unwrap(),
            project.join("docs/new-name.md")
        );
        // The Owner's own guard keeps its detailed text.
        let own = guard.resolve(&other.join("nope.md").to_string_lossy());
        assert!(own.is_ok(), "owner may name a missing leaf in an allowlisted dir");
    }

    /// WP-12: a file share admits READS in the shared file's folder and below,
    /// refuses the parent, a cousin, writes, and a symlink out of the folder.
    #[test]
    fn a_file_share_reads_its_folder_and_nothing_else() {
        let (_tmp, project, _other, guard) = share_fixture();
        let file = guard.narrowed_to(&project.join("docs/brief.html")).unwrap();
        // Without the sibling grant: exact file only.
        assert!(file.resolve_read(&project.join("docs/style.css").to_string_lossy()).is_err());
        let g = file.with_sibling_reads(&[], None);
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        assert!(g.resolve_read(&s(project.join("docs/style.css"))).is_ok());
        assert!(g.resolve_read(&s(project.join("docs/img/a.png"))).is_ok());
        assert!(g.resolve_deep_read(&s(project.join("docs"))).is_ok());
        assert!(g.resolve_read(&s(project.join("top.md"))).is_err(), "parent refused");
        assert!(g.resolve_read(&s(project.join("cousin/c.md"))).is_err(), "cousin refused");
        assert!(g.resolve_read(&s(project.join("docs/../top.md"))).is_err());
        #[cfg(unix)]
        assert!(
            g.resolve_read(&s(project.join("docs/escape/secret.md"))).is_err(),
            "a symlink out of the folder is refused"
        );
        // Not a read: every other resolver stays exact-file.
        assert!(g.resolve(&s(project.join("docs/style.css"))).is_err());
        assert!(g.resolve_deep(&s(project.join("docs/style.css"))).is_err());
        assert!(g.resolve_deep(&s(project.join("docs/new.css"))).is_err());
    }

    /// WP-12: in a project root the grant is the files beside the shared
    /// one only (never a sub-folder); in the home directory there is none.
    #[test]
    fn a_file_share_in_a_project_root_or_home_gets_no_sibling_tree() {
        let (_tmp, project, _other, guard) = share_fixture();
        let file = guard.narrowed_to(&project.join("top.md")).unwrap();
        let g = file.with_sibling_reads(&[project.clone()], None);
        assert!(g.resolve_read(&project.join("cousin/c.md").to_string_lossy()).is_err());
        assert!(g.resolve_read(&project.join("docs/style.css").to_string_lossy()).is_err());
        let g = file.with_sibling_reads(&[], Some(&project));
        assert!(g.resolve_read(&project.join("cousin/c.md").to_string_lossy()).is_err());
        // A tree share never takes the grant.
        let tree = guard.narrowed_to(&project).unwrap().with_sibling_reads(&[], None);
        assert!(tree.siblings.is_none());
    }

    /// Live defect D1: an artifact-scope (file-narrowed) guard joins a
    /// member's RELATIVE paths to the shared project root it was given, as a
    /// tree guard does; with no root it refuses them rather than joining the
    /// daemon's cwd. Only the base moves: the narrow still decides.
    #[test]
    fn a_file_share_resolves_relative_paths_against_the_project_root() {
        let (_tmp, project, other, guard) = share_fixture();
        let file = guard.narrowed_to(&project.join("docs/brief.html")).unwrap();
        assert_eq!(file.resolve("docs/brief.html").unwrap_err(), SHARE_REFUSAL);
        let g = file.with_share_root(&project).unwrap();
        for p in [
            "docs/brief.html",
            "./docs/brief.html",
            "docs/img/../brief.html",
        ] {
            assert_eq!(
                g.resolve_read(p).unwrap(),
                project.join("docs/brief.html"),
                "{p}"
            );
        }
        for p in [
            "top.md",
            "docs/style.css",
            "x/../../other/secret.md",
            "../other/secret.md",
            "brief.html",
        ] {
            assert_eq!(g.resolve_read(p).unwrap_err(), SHARE_REFUSAL, "{p}");
        }
        // With the sibling grant a relative sibling reads too.
        let g = g.with_sibling_reads(&[project.clone()], None);
        assert!(g.resolve_read("docs/style.css").is_ok());
        assert!(g.resolve_read("top.md").is_err());
        // The root must hold the file.
        assert!(file.with_share_root(&other).is_err());
        let tree = guard.narrowed_to(&project).unwrap();
        assert!(tree.with_share_root(&project).is_ok());
        assert!(tree.with_share_root(&project.join("docs")).is_err());
    }

    /// Live defect D2: a file straight in its project root reads the FILES
    /// beside it — and nothing below them, nor the project through a symlink
    /// — and its viewer mount is a `Folder` mount of the same reach.
    #[test]
    fn a_file_share_in_a_project_root_reads_only_the_files_beside_it() {
        let (_tmp, project, other, guard) = share_fixture();
        std::fs::write(project.join("chart.png"), "png").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            project.join("docs/style.css"),
            project.join("style-link.css"),
        )
        .unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let g = guard
            .narrowed_to(&project.join("top.md"))
            .unwrap()
            .with_share_root(&project)
            .unwrap()
            .with_sibling_reads(&[project.clone()], None);
        assert!(g.resolve_read(&s(project.join("chart.png"))).is_ok());
        assert!(g.resolve_read("chart.png").is_ok());
        assert!(
            g.resolve_deep_read(&s(project.clone())).is_ok(),
            "the mount root"
        );
        for p in [
            project.join("docs/style.css"),
            project.join("docs/img/a.png"),
            project.join("cousin/c.md"),
            project.join("cousin"),
            other.join("secret.md"),
        ] {
            assert!(g.resolve_read(&s(p.clone())).is_err(), "{}", p.display());
        }
        #[cfg(unix)]
        assert!(
            g.resolve_read(&s(project.join("style-link.css"))).is_err(),
            "a link beside the file into a sub-folder reads as that sub-folder"
        );
        // Not a read: listings and writes stay exact-file.
        assert!(g.resolve(&s(project.join("chart.png"))).is_err());
        assert!(g.resolve_deep(&s(project.clone())).is_err());
        // The mount it may open serves the same set.
        use crate::viewer_guard::MountScope;
        assert_eq!(
            g.share_mount_scope(&project, MountScope::Tree),
            MountScope::Folder(project.clone())
        );
        // A file share with no grant mounts the file alone; a tree share and
        // the Owner keep the registry's scope.
        let bare = guard.narrowed_to(&project.join("top.md")).unwrap();
        assert_eq!(
            bare.share_mount_scope(&project, MountScope::Tree),
            MountScope::SingleFile(project.join("top.md"))
        );
        let tree = guard.narrowed_to(&project).unwrap();
        assert_eq!(
            tree.share_mount_scope(&project, MountScope::Tree),
            MountScope::Tree
        );
        assert_eq!(
            guard.share_mount_scope(&project, MountScope::Tree),
            MountScope::Tree
        );
    }
}
