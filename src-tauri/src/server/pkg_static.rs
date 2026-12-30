//! Serving already-installed pkgs to a browser session. Two surfaces:
//!
//! * `GET /pkgs/:id/*path` — read-only bytes straight off disk.
//! * `PkgStaticService::mint_html` — the daemon's `pkg_content_html`, which
//!   hands `<PkgIframeHost>` a mountable entry document.
//!
//! # What this is not
//!
//! This is **not** the desktop `pkg_content` server and it is not a second
//! kernel. It installs nothing, trusts nothing, spawns nothing, and never
//! writes. At startup it walks `--pkgs-dir`, reads each `manifest.json`, and
//! records `pkg_id → <install_path>/dist` for the pkgs that declare an
//! `iframe` UI route.
//!
//! It also mints no per-mount token, resolves no vault, and builds no CSP.
//! `pkg_content` does all three; the `token` field on [`MintedPkgHtml`] is an
//! opaque handle that exists only because the frontend contract has the field.
//!
//! # Auth, and why `mint_html` inlines
//!
//! Both routes are mounted **inside** the daemon's protected router, so the
//! existing `auth_middleware` (bearer header or `?token=`) gates every
//! request. No second token is minted.
//!
//! The consequence drives the whole design of `mint_html`: a browser attaches
//! neither an `Authorization` header nor the `?token=` query to an iframe's
//! *relative subresource* fetches. `<iframe src="/pkgs/x/">` would get its
//! `index.html`, and then `./assets/app.js` would arrive with no credential
//! and be rejected with 401 — a blank pane. So `mint_html` inlines the entry
//! document's scripts and stylesheets (sharing `crate::pkg_html` with the
//! desktop path, which does the same thing for an unrelated WebKitGTK
//! reason), leaving a bundle that issues no subresource request at all.
//!
//! That covers `index.html` + JS chunk + CSS chunk, which is the shape the
//! pkg templates produce. It does **not** cover what a stylesheet reaches
//! through `url(...)`, `<img src>`, fonts, or dynamic `import()` — those
//! still resolve against `base_url` and still 401. Fixing that properly needs
//! a credential a browser replays on subresources (a cookie), which is a
//! daemon-wide auth change and deliberately out of scope here.
//!
//! # Origin isolation
//!
//! This serves pkg HTML from the daemon's own origin, so a framed pkg document
//! would be same-origin with the SPA — except the shared frontend host
//! (`pkg-iframe-host.tsx`) mounts every pkg frame with
//! `sandbox="allow-scripts allow-forms"` (no `allow-same-origin`), giving it an
//! opaque origin. So the frame cannot
//! reach `window.parent` or the SPA's authenticated RPC, the same boundary the
//! desktop path gets from its distinct `127.0.0.1:<port>` origin. The page's
//! own module graph still loads: its requests to `/pkgs/*` are same-site, and
//! cross-origin subresources carry `Origin: null` with the server's CORS `*`.
//!
//! Per-package storage works differently in a browser session: the daemon
//! serves no `pkg_storage_*` commands and injects an empty seed, which the
//! frontend fills from the browser's own storage, per account and package
//! (`src/lib/pkg/pkg-storage-client.ts`).

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;

use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, Response, StatusCode};
use axum::response::IntoResponse;
use mime_guess::from_path;
use serde::Serialize;
use tokio::fs;
use tracing::{info, warn};

use super::shared::win_path::leads_away;
use super::AppState;
use crate::pkg::manifest::Package;
use crate::pkg_html::{inject_base_href, inline_subresources};

/// A random, unguessable per-mount token, the credential in a `/__pkg/<token>/`
/// address. Same shape the viewer mounts use: under a multi-user broker the
/// token is prefixed `<principal-uuid-simple>_<random>` so the broker (which
/// sees no cookie from the opaque frame) can read the principal from the token
/// and route the request to that person's child — see `broker::proxy`. Without
/// a principal (the single-user daemon), it is a bare 256-bit random; the prefix
/// is never needed there and `mount_pkg` looks the whole token up either way.
fn mount_token(principal: Option<&str>) -> String {
    use rand::RngCore;
    let mut buf = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut buf);
    let random = hex::encode(buf);
    match principal {
        Some(p) => format!("{p}_{random}"),
        None => random,
    }
}

/// One serveable pkg: where its bytes live, plus the host capabilities its
/// manifest declared.
///
/// The capability flags are read once, at discovery, so [`PkgStaticService::mint_html`]
/// can refuse a mount it cannot honour without re-reading the manifest off
/// disk on every request.
#[derive(Clone)]
struct PkgEntry {
    /// Canonicalised `<install_path>/dist`.
    dist_root: PathBuf,
    /// `capabilities.supabase.required` — `None` when the block is absent.
    supabase_required: Option<bool>,
    /// Logical names of `capabilities.secrets` declarations marked `required`.
    required_secrets: Vec<String>,
    /// Whether `capabilities.secrets` was declared at all (a pkg with only
    /// optional declarations still gets a warning, not an error).
    declares_secrets: bool,
}

/// What `pkg_content_html` returns to the frontend.
///
/// **The field names are a hand-matched contract** with
/// `PkgContentHtmlHandle` in `src/lib/tauri-cmd.ts`, which is destructured in
/// `pkg-iframe-host.tsx` as `handle.html` / `handle.baseUrl` / `handle.token`.
/// `base_url` therefore MUST serialize as `baseUrl`; snake_case here would
/// leave the host waiting on a `baseUrl` that is forever `undefined`, and
/// `if (!srcDoc || !baseUrl)` renders the loading state forever — a blank
/// pane with no error anywhere.
///
/// `supabase` and `secrets` are **deliberately absent**, not `null`-valued.
/// The frontend reads them as `handle.supabase ?? null`, so an omitted field
/// and an explicit `null` are the same value to it; omitting says the daemon
/// has no vault at all rather than implying it looked and found nothing.
/// `sqlite` is omitted for a different reason — see the note on `mint_html`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedPkgHtml {
    /// Entry document with its relative `<script src>` / `<link rel=stylesheet>`
    /// inlined and a `<base href>` injected. Assign to `<iframe srcdoc>`.
    pub html: String,
    /// Where any remaining relative subresource resolves: `/pkgs/<id>/…`.
    pub base_url: String,
    /// The per-mount token, also embedded in `base_url` as `/__pkg/<token>/`.
    /// The frontend hands it back to `pkg_content_revoke` on unmount, which
    /// drops the mount (`revoke_mount`); until then it is the credential that
    /// authorizes this package's `dist/` file requests from its opaque frame.
    pub token: String,
}

/// How long a per-mount address stays usable without being touched. A live
/// `<PkgIframeHost>` fetches its files well within this; `pkg_content_revoke`
/// drops the mount on unmount, and this idle sweep is the backstop for a mount
/// whose revoke never arrived (tab closed, crash). Mirrors the viewer mount's
/// idle expiry and sits well under the `ikenga_pkgs` cookie's 12h.
const MOUNT_IDLE_TTL: Duration = Duration::from_secs(60 * 60);

/// Response CSP for every byte of package content, on both the bearer `/pkgs`
/// path and the per-mount `/__pkg` path. `sandbox allow-scripts allow-forms`
/// forces an OPAQUE origin on the document no matter how it is opened —
/// including if a package tricks the host into opening its own
/// `/pkgs/<id>/index.html` as a top-level tab, which would otherwise run on the
/// app's origin with the person's cookies and could call the API as them.
/// Scripts still run (so the package works), but it can't reach same-origin
/// credentials. `allow-forms` is present because the effective sandbox of the
/// framed document is this CSP sandbox INTERSECTED with the iframe's `sandbox`
/// attribute (`pkg-iframe-host.tsx`); without it here, a form in the page would
/// still be blocked in Chromium/WebView2 even though the attribute allows it.
/// It grants nothing `allow-same-origin` would — the origin stays opaque and a
/// form can only do what the page already can. The directive applies to
/// DOCUMENTS; an imported ES module (the frame's `app.js`) is unaffected.
/// Mirrors the viewer mounts (plus forms).
const PKG_DOC_CSP: &str = "sandbox allow-scripts allow-forms";

/// Ceiling on live per-mount addresses at once. A browser session holds a
/// handful (one per open package pane); this only bounds a runaway or hostile
/// caller that mints without unmounting. On overflow the stalest (soonest to
/// idle out) is dropped. On the single-user daemon this is effectively a
/// per-person cap; the multi-user broker runs one server per principal, so a
/// principal's mounts are already isolated to their own process.
const MAX_MOUNTS: usize = 128;

/// One live per-mount address: which pkg its token grants, and when it goes
/// idle. `expires` slides forward on every use (see [`PkgStaticService::mount_pkg`]).
struct Mount {
    pkg_id: String,
    expires: Instant,
    /// Who minted this address — the caller's device id (preferred) or, absent
    /// one, their principal id. Lets `revoke_mounts_for` drop a device's (or a
    /// person's) mounts the instant their access ends, so a revoked device's
    /// package files stop being reachable at once rather than idling out.
    minter: Option<String>,
}

/// `pkg_id → its entry`, plus the live per-mount address table.
///
/// The `roots` map is built once at router construction and immutable
/// thereafter — there is no install path in the daemon. `mounts` IS mutable:
/// `mint_html` adds a random per-mount address so an opaque-origin package
/// frame can load its `dist/` files without a cookie it cannot send (a
/// SameSite cookie is dropped on the frame's cross-origin, `Origin: null`
/// subresource fetches). Same shape as the desktop `pkg_content` server and
/// the viewer mounts.
#[derive(Clone, Default)]
pub struct PkgStaticService {
    roots: HashMap<String, PkgEntry>,
    mounts: Arc<DashMap<String, Mount>>,
}

impl PkgStaticService {
    /// Walk `pkgs_dir` and register every pkg that can actually be served.
    ///
    /// Deliberately forgiving: a directory that isn't a pkg, or a pkg whose
    /// manifest doesn't parse, is skipped with a warning rather than failing
    /// the daemon's startup. An operator with one broken pkg still gets a
    /// running server. The walk itself is [`super::pkg_index::scan`], shared
    /// with the `pkg_kernel_status` index.
    pub fn discover(pkgs_dir: Option<&Path>) -> Self {
        Self::from_packages(pkgs_dir, &super::pkg_index::scan(pkgs_dir))
    }

    /// Build from an already-walked pkg list (`create_router` walks once and
    /// feeds both this and [`super::pkg_index::PkgIndex`]). `pkgs_dir` is only
    /// used to name the directory in the startup log.
    pub fn from_packages(pkgs_dir: Option<&Path>, pkgs: &[Package]) -> Self {
        let Some(dir) = pkgs_dir else {
            return Self::default();
        };

        let mut roots: HashMap<String, PkgEntry> = HashMap::new();
        for pkg in pkgs {
            let path = pkg.install_path.as_path();

            // Same rule the desktop content server applies: only `iframe`
            // routes need bytes served. `component` routes are markers.
            let serves_iframe = pkg
                .manifest
                .ui
                .as_ref()
                .is_some_and(|ui| ui.routes.iter().any(|r| r.kind == "iframe"));
            if !serves_iframe {
                continue;
            }

            // Canonicalise once, here. Every later traversal check compares
            // against this, so it must not be a path containing `..` or a
            // symlink itself.
            let dist_root = match path.join("dist").canonicalize() {
                Ok(p) if p.is_dir() => p,
                Ok(p) => {
                    warn!(
                        "[pkg_static] {} has a dist/ that is not a directory ({})",
                        pkg.manifest.id,
                        p.display()
                    );
                    continue;
                }
                Err(e) => {
                    warn!(
                        "[pkg_static] {} declares iframe routes but has no readable dist/: {e}",
                        pkg.manifest.id
                    );
                    continue;
                }
            };

            if let Some(existing) = roots.get(&pkg.manifest.id) {
                warn!(
                    "[pkg_static] duplicate pkg id {} — keeping {}, ignoring {}",
                    pkg.manifest.id,
                    existing.dist_root.display(),
                    dist_root.display()
                );
                continue;
            }

            let caps = pkg.manifest.capabilities.as_ref();
            let supabase_required = caps.and_then(|c| c.supabase.as_ref()).map(|s| s.required);
            let secrets = caps.and_then(|c| c.secrets.as_ref());
            let required_secrets: Vec<String> = secrets
                .map(|s| {
                    s.declarations
                        .iter()
                        .filter(|d| d.required)
                        .map(|d| d.name.clone())
                        .collect()
                })
                .unwrap_or_default();

            roots.insert(
                pkg.manifest.id.clone(),
                PkgEntry {
                    dist_root,
                    supabase_required,
                    required_secrets,
                    declares_secrets: secrets.is_some(),
                },
            );
        }

        let mut ids: Vec<&str> = roots.keys().map(String::as_str).collect();
        ids.sort_unstable();
        if ids.is_empty() {
            info!(
                "[pkg_static] no serveable pkgs under {} — /pkgs/* will 404",
                dir.display()
            );
        } else {
            info!(
                "[pkg_static] serving {} pkg(s) from {}: {}",
                ids.len(),
                dir.display(),
                ids.join(", ")
            );
        }
        Self {
            roots,
            mounts: Arc::new(DashMap::new()),
        }
    }

    /// Resolve a per-mount token to its pkg id, sliding its idle expiry
    /// forward. `None` if the token is unknown or has gone idle (the stale
    /// entry is dropped). This is the whole credential for a `/__pkg/<token>/`
    /// request — the auth middleware calls it to let the request past the
    /// bearer/cookie gate that an opaque frame cannot satisfy.
    pub fn mount_pkg(&self, token: &str) -> Option<String> {
        let mut entry = self.mounts.get_mut(token)?;
        if Instant::now() >= entry.expires {
            drop(entry);
            self.mounts.remove(token);
            return None;
        }
        entry.expires = Instant::now() + MOUNT_IDLE_TTL;
        Some(entry.pkg_id.clone())
    }

    /// Drop a per-mount address. `pkg_content_revoke` calls this on iframe
    /// unmount; unknown tokens are a no-op (a double-revoke, or one for a
    /// mount that already idled out, is fine).
    pub fn revoke_mount(&self, token: &str) {
        self.mounts.remove(token);
    }

    /// Drop every mount minted by `minter` (a device id or principal id).
    /// Called when that device/person's access ends (a device revoke), so
    /// their package files stop being reachable at once instead of idling out.
    /// Returns how many were dropped. Unknown minter = 0, a no-op.
    ///
    /// The operator bearer is not rotated at runtime (a token change restarts
    /// the daemon, which drops this whole in-memory table), so there is nothing
    /// to hook for that case; device revoke is the one that needs this.
    pub fn revoke_mounts_for(&self, minter: &str) -> usize {
        let doomed: Vec<String> = self
            .mounts
            .iter()
            .filter(|e| e.value().minter.as_deref() == Some(minter))
            .map(|e| e.key().clone())
            .collect();
        let n = doomed.len();
        for token in doomed {
            self.mounts.remove(&token);
        }
        n
    }

    /// The tables a package declared it may touch (`permissions["sqlite.tables"]`,
    /// plus the deprecated api=1 `supabase.tables` alias), read from its manifest
    /// on disk, or `None` when the package is unknown, its manifest won't load, or
    /// it declares no `capabilities.sqlite`. The daemon's scoped `pkg_db_*` RPC
    /// uses this as the authorizer's allow-list — the same source and fail-closed
    /// shape the desktop command reads from the kernel, so a browser session
    /// enforces the identical scope.
    pub fn declared_sqlite_tables(&self, pkg_id: &str) -> Option<Vec<String>> {
        // `dist_root` is `<install_path>/dist`; the manifest sits beside it.
        let install = self.roots.get(pkg_id)?.dist_root.parent()?;
        let pkg = Package::load(install).ok()?;
        pkg.manifest.capabilities.as_ref()?.sqlite.as_ref()?;
        let perms = &pkg.manifest.permissions;
        let mut tables = perms.sqlite_tables.clone();
        tables.extend(perms.supabase_tables.iter().cloned());
        Some(tables)
    }

    /// Ids this service will serve. Used by tests and diagnostics.
    pub fn ids(&self) -> Vec<&str> {
        let mut ids: Vec<&str> = self.roots.keys().map(String::as_str).collect();
        ids.sort_unstable();
        ids
    }

    /// Serve `<dist_root>/<rest>`, or `index.html` when `rest` is empty.
    ///
    /// `pkg_id` is only ever a `HashMap` key — it is never joined onto a
    /// path — so a hostile id cannot escape anywhere. `rest` is the part that
    /// touches the filesystem and goes through [`safe_join`].
    pub async fn handle(&self, pkg_id: &str, rest: &str) -> Response<Body> {
        let Some(root) = self.roots.get(pkg_id).map(|e| &e.dist_root) else {
            return not_found();
        };

        let rel = rest.trim_start_matches('/');
        let rel = if rel.is_empty() { "index.html" } else { rel };

        let Some(file_path) = safe_join(root, rel) else {
            // 404, not 403: a traversal attempt learns nothing about which
            // paths exist.
            return not_found();
        };
        if !file_path.is_file() {
            return not_found();
        }

        let Ok(bytes) = fs::read(&file_path).await else {
            return not_found();
        };
        let mime = from_path(&file_path).first_or_octet_stream();
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            // The bytes are third-party pkg content; never let a browser
            // re-interpret a .txt as a script.
            .header("x-content-type-options", "nosniff")
            // Opaque wherever opened, even as a top-level tab (SVG/XML too).
            .header(header::CONTENT_SECURITY_POLICY, PKG_DOC_CSP)
            .body(Body::from(bytes))
            .unwrap_or_else(|_| not_found())
    }

    /// Serve `<dist_root>/<rest>` for a per-mount token, with the headers an
    /// opaque-origin frame needs: `Access-Control-Allow-Origin: *` (the frame's
    /// dynamic `import()` is a cross-origin request carrying `Origin: null`, and
    /// an ES-module fetch needs CORS), `Cache-Control: no-store` and
    /// `Referrer-Policy: no-referrer`. The token already gates access — an
    /// unknown or idled token 404s before any byte is read — so `*` is safe and
    /// no credential is involved. GET only (the router binds only GET).
    ///
    /// `token` is only ever a map key, never joined onto a path; `rest` is the
    /// filesystem part and goes through the same `safe_join` the bearer path
    /// uses, so a hostile `../` cannot leave the pkg's own `dist/`.
    pub async fn handle_mount(&self, token: &str, rest: &str) -> Response<Body> {
        let Some(pkg_id) = self.mount_pkg(token) else {
            return not_found();
        };
        let Some(root) = self.roots.get(&pkg_id).map(|e| &e.dist_root) else {
            return not_found();
        };

        let rel = rest.trim_start_matches('/');
        let rel = if rel.is_empty() { "index.html" } else { rel };
        let Some(file_path) = safe_join(root, rel) else {
            return not_found();
        };
        if !file_path.is_file() {
            return not_found();
        }
        let Ok(bytes) = fs::read(&file_path).await else {
            return not_found();
        };
        let mime = from_path(&file_path).first_or_octet_stream();
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .header("x-content-type-options", "nosniff")
            // Opaque wherever opened, even as a top-level tab (SVG/XML too).
            .header(header::CONTENT_SECURITY_POLICY, PKG_DOC_CSP)
            // A package's own files, fetched cross-origin from its opaque frame.
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| not_found())
    }

    /// The daemon's `pkg_content_html`: hand `<PkgIframeHost>` the entry
    /// document for `pkg_id` so an iframe pkg can mount in a browser session.
    ///
    /// # Why this inlines, when the module docs say a real browser needs none
    /// of the WebKitGTK workaround
    ///
    /// Different bug, same fix. `pkg_content` inlines because WebKitGTK will
    /// not fetch subresources from an `about:srcdoc` document. Here the
    /// document loads fine, but `/pkgs/:id/*` sits **inside** the daemon's
    /// auth layer and a browser attaches neither an `Authorization` header nor
    /// `?token=` to an iframe's *relative subresource* requests — so
    /// `./assets/app.js` would arrive bare and get a 401. Inlining means the
    /// bundle issues no subresource request at all, so there is nothing to
    /// authenticate. It is the only way to serve a normal multi-file Vite
    /// bundle here without minting a second credential the browser will
    /// replay (a cookie), which is a daemon-wide auth change and out of scope.
    ///
    /// What inlining does **not** cover: assets a stylesheet reaches through
    /// `url(...)`, `<img src>`, fonts, and dynamic `import()` targets. Those
    /// still resolve against `base_url` and still hit the 401. A pkg whose
    /// entry document is `index.html` + one JS chunk + one CSS chunk — which
    /// is the shape `docs/pkg-patterns` produces — is fully covered; one that
    /// loads an image at runtime will show a broken image.
    ///
    /// # Capability policy: omit the optional, refuse the required
    ///
    /// There is no vault here (`crate::secrets_env`), so `supabase` and
    /// `secrets` can never be resolved. One rule covers both:
    ///
    /// * declared and **required** → hard error naming the pkg and the
    ///   capability. Its manifest asked the host to refuse rather than mount
    ///   without the value; a daemon that mounted it anyway would produce the
    ///   blank, unexplained pane this is meant to avoid.
    /// * declared and **optional** → the field is omitted and a warning is
    ///   logged. This is exactly what the desktop does when the vault has no
    ///   keys for a non-required Supabase block: `supabase: null`, mount
    ///   proceeds, the pkg falls back.
    ///
    /// `sqlite` is a third case and is omitted unconditionally. `db_query` /
    /// `db_exec` DO work on the daemon (W2), but the frontend's own gate for
    /// `host.dbQuery` (`pkgDeclaresSqlite` in `pkg-iframe-host.tsx`) resolves
    /// the capability through `pkgKernelStatus()` + `pkgPreviewManifest()`,
    /// and the daemon serves neither. So the verb fails closed in the browser
    /// regardless of what this field says, and asserting `sqlite` here would
    /// only claim a capability the caller cannot use.
    ///
    /// # Blocking IO
    ///
    /// The reads are synchronous. This runs once per iframe mount against a
    /// handful of small local files, on the same disk `discover()` already
    /// walked synchronously at startup. Making it async would mean threading
    /// `tokio::fs` through `inline_subresources`, which is shared verbatim
    /// with the desktop path.
    pub fn mint_html(
        &self,
        pkg_id: &str,
        source: &str,
        minter: Option<&str>,
        principal: Option<&str>,
    ) -> Result<MintedPkgHtml, String> {
        let Some(entry) = self.roots.get(pkg_id) else {
            let known = self.ids();
            return Err(if known.is_empty() {
                format!(
                    "pkg `{pkg_id}` is not served by this daemon, and neither is any other: \
                     the daemon was started without a usable --pkgs-dir (or nothing under it \
                     declares an iframe route and ships a dist/). Check the [pkg_static] line \
                     in the daemon's startup log."
                )
            } else {
                format!(
                    "pkg `{pkg_id}` is not served by this daemon — it is not under --pkgs-dir, \
                     its manifest did not parse, or it declares no iframe route. Serving: {}",
                    known.join(", ")
                )
            });
        };

        if entry.supabase_required == Some(true) {
            return Err(format!(
                "pkg `{pkg_id}` declares capabilities.supabase with required:true, but the \
                 headless daemon has no Stronghold vault to resolve VITE_SUPABASE_URL / \
                 VITE_SUPABASE_ANON_KEY from — see crate::secrets_env for why there is none. \
                 Refusing the mount: `required` is the manifest asking the host not to run it \
                 half-configured. Run this pkg in the desktop app, or set required:false if it \
                 can work without Supabase."
            ));
        }
        if !entry.required_secrets.is_empty() {
            return Err(format!(
                "pkg `{pkg_id}` declares capabilities.secrets with required declaration(s): {}. \
                 The headless daemon has no vault (crate::secrets_env), so hostContext.secrets \
                 is omitted entirely and those values can never arrive. Refusing rather than \
                 mounting half-configured. Run this pkg in the desktop app.",
                entry.required_secrets.join(", ")
            ));
        }
        if entry.supabase_required == Some(false) {
            warn!(
                "[pkg_static] pkg `{pkg_id}` declares an optional capabilities.supabase; the \
                 daemon has no vault, so hostContext.supabase is omitted and the pkg must use \
                 its own fallback"
            );
        }
        if entry.declares_secrets {
            warn!(
                "[pkg_static] pkg `{pkg_id}` declares capabilities.secrets with no required \
                 entries; the daemon has no vault, so hostContext.secrets is omitted"
            );
        }

        // Manifest convention: `ui.routes[].source` is written `dist/index.html`
        // but `dist_root` already IS that directory. Same trim the desktop
        // `mint_html` does.
        let rel = source.trim_start_matches('/');
        let rel = rel.strip_prefix("dist/").unwrap_or(rel);
        let rel = if rel.is_empty() { "index.html" } else { rel };

        // Same traversal boundary the byte-serving path uses — a `source` is
        // caller-supplied and gets no more trust than a URL.
        let abs = safe_join(&entry.dist_root, rel).ok_or_else(|| {
            format!("pkg `{pkg_id}`: source `{source}` resolves outside the pkg's dist/")
        })?;
        if !abs.is_file() {
            return Err(format!(
                "pkg `{pkg_id}`: source `{source}` is not a file under its dist/"
            ));
        }
        let raw = std::fs::read_to_string(&abs)
            .map_err(|e| format!("pkg `{pkg_id}`: read {}: {e}", abs.display()))?;

        // Relative URLs in the document resolve against the document's OWN
        // directory, not the dist root — this is the nested-`dist/sub/index.html`
        // case `pkg_content` was fixed for. `dist_root` stays the traversal
        // boundary so a `../` can climb out of `sub/` but never out of the pkg.
        let resource_base = abs.parent().unwrap_or(entry.dist_root.as_path());
        // A per-mount random address, so the package's opaque-origin frame can
        // load its `dist/` files. The old `/pkgs/<id>/` base needed the
        // `ikenga_pkgs` cookie (or the bearer), which a frame sandboxed without
        // `allow-same-origin` cannot send on its subresource fetches (SameSite,
        // cross-origin, `Origin: null`) — so `import('app.js')` 401'd and the
        // package rendered blank. `/__pkg/<token>/…` is authorized by the token
        // alone, served with CORS, and resolves relative imports under the
        // pkg's dist. Random, unguessable, idle-expiring, dropped on revoke.
        let token = mount_token(principal);
        // Bound the table: drop the stalest mount if we're at the ceiling. A
        // normal session is far under it; this only catches a caller that mints
        // without ever unmounting.
        if self.mounts.len() >= MAX_MOUNTS {
            if let Some(stalest) = self
                .mounts
                .iter()
                .min_by_key(|e| e.value().expires)
                .map(|e| e.key().clone())
            {
                self.mounts.remove(&stalest);
            }
        }
        self.mounts.insert(
            token.clone(),
            Mount {
                pkg_id: pkg_id.to_string(),
                expires: Instant::now() + MOUNT_IDLE_TTL,
                minter: minter.map(str::to_string),
            },
        );
        let base_url = match resource_base.strip_prefix(&entry.dist_root) {
            Ok(sub) if !sub.as_os_str().is_empty() => {
                format!(
                    "/__pkg/{}/{}/",
                    token,
                    sub.to_string_lossy().replace('\\', "/")
                )
            }
            _ => format!("/__pkg/{token}/"),
        };

        let html = inline_subresources(&raw, resource_base, &entry.dist_root);
        let html = inject_base_href(&html, &base_url);
        // Same host shim + iyke bridge the desktop path injects, so a
        // browser-session package page gets theme, readiness and the iyke
        // bridge over postMessage now that it mounts opaque (the shared
        // frontend host sandboxes it `allow-scripts`, same as desktop). The
        // storage seed is empty here: the frontend fills it from the browser's
        // own storage and keeps the page's writes there
        // (`src/lib/pkg/pkg-storage-client.ts`).
        let html = crate::pkg_html::inject_host_bridges(&html, "{}");
        // Never log the full token / base_url — a per-mount address is a
        // credential. Log a short piece of the RANDOM part only: the token may
        // begin `<principal-uuid>_<random>`, and the leading characters would
        // then be the person's principal id, not something safe to log. A few
        // chars of the random suffix are enough to correlate a mount with a log.
        let random_part = token.rsplit('_').next().unwrap_or(&token);
        info!(
            "[pkg_static] mounted `{pkg_id}` ({rel}) at /__pkg/…{}…",
            &random_part[..random_part.len().min(6)]
        );
        Ok(MintedPkgHtml {
            html,
            base_url,
            token,
        })
    }
}

fn not_found() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from("Not Found"))
        .expect("static 404 response is well-formed")
}

/// Join `rel` under `root`, refusing anything that leaves it.
///
/// Two independent checks, because either alone has a hole:
///
/// 1. **Lexical** — only `Normal` components survive. `..`, a leading `/`,
///    and a Windows drive prefix are all rejected outright, so
///    `/pkgs/x/../../etc/passwd` never reaches the filesystem. (axum has
///    already percent-decoded the path, so `%2e%2e` arrives as `..` and is
///    caught here too.)
/// 2. **Canonical** — the result is canonicalised and must still be under
///    `root`, which catches a symlink *inside* the pkg pointing outside it.
///
/// Note the difference from [`super::static_files::SpaStaticService`]: there,
/// a failing `canonicalize()` silently skips the check. Here it returns
/// `None`. A path we cannot resolve is a path we do not serve.
fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(c) => out.push(c),
            // `./` is meaningless but harmless.
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    // `root` is where the folder really is. A link in it to another computer isn't asked.
    if leads_away(&out, root) {
        return None;
    }
    let canonical = out.canonicalize().ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    Some(canonical)
}

/// Pkg bytes are same-origin with the SPA (see the module docs), so a pkg
/// script fetched as a service worker would install under `/pkgs/<id>/` and
/// intercept that pkg's requests, credentials and all. No pkg is a worker:
/// the browser's `Service-Worker: script` fetch is refused outright.
fn refuse_service_worker(headers: &HeaderMap) -> Option<Response<Body>> {
    if !super::static_files::is_service_worker_fetch(headers) {
        return None;
    }
    Some(
        Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(Body::from("Forbidden"))
            .expect("static 403 response is well-formed"),
    )
}

/// `GET /pkgs/:id` — the pkg's `index.html`.
pub async fn pkg_static_root_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(pkg_id): AxumPath<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(refused) = refuse_service_worker(&headers) {
        return refused;
    }
    state.pkg_static.handle(&pkg_id, "").await
}

/// `GET /pkgs/:id/*path` — one file out of the pkg's `dist/`.
pub async fn pkg_static_file_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((pkg_id, path)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(refused) = refuse_service_worker(&headers) {
        return refused;
    }
    state.pkg_static.handle(&pkg_id, &path).await
}

/// `GET /__pkg/:token/` — the entry directory of a per-mount address. In
/// practice the entry document is the srcdoc itself, so this mostly serves
/// nothing; present so a bare base-url fetch resolves rather than 404-via-SPA.
pub async fn pkg_mount_root_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(token): AxumPath<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(refused) = refuse_service_worker(&headers) {
        return refused;
    }
    state.pkg_static.handle_mount(&token, "").await
}

/// `GET /__pkg/:token/*path` — a package's `dist/` file behind its per-mount
/// token, served with CORS so the package's opaque-origin frame can load it.
pub async fn pkg_mount_file_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((token, path)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(refused) = refuse_service_worker(&headers) {
        return refused;
    }
    state.pkg_static.handle_mount(&token, &path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Write a pkg directory that `discover` should accept.
    fn write_pkg(root: &Path, id: &str, with_dist: bool) -> PathBuf {
        write_pkg_with_caps(root, id, with_dist, None)
    }

    /// Same, with an optional `capabilities` block spliced in — the input to
    /// `mint_html`'s omit-the-optional / refuse-the-required policy.
    fn write_pkg_with_caps(
        root: &Path,
        id: &str,
        with_dist: bool,
        capabilities: Option<&str>,
    ) -> PathBuf {
        let dir = root.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let caps = capabilities
            .map(|c| format!(r#","capabilities":{c}"#))
            .unwrap_or_default();
        std::fs::write(
            dir.join("manifest.json"),
            format!(
                r#"{{"id":"{id}","name":"T","version":"0.1.0","ikenga_api":"1"{caps},
                    "ui":{{"routes":[{{"path":"/x","kind":"iframe","source":"dist/index.html"}}]}}}}"#
            ),
        )
        .unwrap();
        if with_dist {
            std::fs::create_dir_all(dir.join("dist")).unwrap();
            std::fs::write(dir.join("dist").join("index.html"), "<h1>hi</h1>").unwrap();
        }
        dir
    }

    #[test]
    fn discover_registers_only_serveable_pkgs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();

        write_pkg(root, "com.test.good", true);
        // Declares iframe routes but shipped no bundle.
        write_pkg(root, "com.test.nodist", false);
        // Installer scratch dir.
        let staging = root.join(".staging-com.test.good");
        std::fs::create_dir_all(staging.join("dist")).unwrap();
        std::fs::write(staging.join("manifest.json"), "{}").unwrap();
        // A directory that is not a pkg at all.
        std::fs::create_dir_all(root.join("random")).unwrap();
        // A loose file.
        std::fs::write(root.join("README.md"), "nope").unwrap();
        // Unparseable manifest.
        let broken = root.join("com.test.broken");
        std::fs::create_dir_all(broken.join("dist")).unwrap();
        std::fs::write(broken.join("manifest.json"), "{ not json").unwrap();
        // Valid manifest, but no iframe route → nothing to serve.
        let comp = root.join("com.test.component");
        std::fs::create_dir_all(comp.join("dist")).unwrap();
        std::fs::write(
            comp.join("manifest.json"),
            r#"{"id":"com.test.component","name":"C","version":"0.1.0","ikenga_api":"1",
               "ui":{"routes":[{"path":"/x","kind":"component","source":"X"}]}}"#,
        )
        .unwrap();

        let svc = PkgStaticService::discover(Some(root));
        assert_eq!(svc.ids(), vec!["com.test.good"]);
    }

    #[test]
    fn discover_without_pkgs_dir_is_empty() {
        assert!(PkgStaticService::discover(None).ids().is_empty());
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("nope");
        assert!(PkgStaticService::discover(Some(&missing)).ids().is_empty());
    }

    #[test]
    fn safe_join_rejects_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(root.join("index.html"), "ok").unwrap();

        assert!(safe_join(&root, "index.html").is_some());
        assert!(safe_join(&root, "./index.html").is_some());

        // The exact shape named in the security requirement.
        assert!(safe_join(&root, "../../etc/passwd").is_none());
        assert!(safe_join(&root, "..").is_none());
        assert!(safe_join(&root, "a/../../b").is_none());
        assert!(safe_join(&root, "/etc/passwd").is_none());
        // Unresolvable path: we refuse rather than skipping the check the way
        // SpaStaticService does.
        assert!(safe_join(&root, "does-not-exist.js").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn safe_join_rejects_symlink_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("dist");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let outside = tmp.path().join("secret.txt");
        std::fs::write(&outside, "s3cret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link.txt")).unwrap();

        // Purely lexical checks pass here — only canonicalisation catches it.
        assert!(safe_join(&root, "link.txt").is_none());
    }

    /// Routing-level, not handler-level. `handle()` passing tells you nothing
    /// about whether a request actually *reaches* it: `/*path` does not match
    /// an empty tail, so `/pkgs/:id/` used to fall through to the SPA
    /// fallback — outside the auth layer — and serve the shell's index.html
    /// unauthenticated. Only a test that goes through `create_router` catches
    /// that class of bug.
    #[tokio::test]
    async fn router_serves_every_url_form_and_requires_the_token() {
        use axum::body::Body as AxumBody;
        use axum::http::Request;
        use tower::ServiceExt;

        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.good", true);

        let config = crate::server::ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            static_dir: tmp.path().join("no-spa-here"),
            pkgs_dir: Some(tmp.path().to_path_buf()),
            data_dir: None,
            auth_token: Some("tok".into()),
            allowed_origins: vec![],
            idle_timeout_secs: None,
            executor_tier: crate::executor::ExecutorTier::T0,
        };
        let router = crate::server::create_router(
            config,
            Arc::new(crate::pty::PtyManager::new()),
            Arc::new(crate::engines::EngineRegistry::new()),
            None,
            None,
        );

        let get = |uri: &str, token: bool| {
            let mut req = Request::builder().uri(uri);
            if token {
                req = req.header("authorization", "Bearer tok");
            }
            router
                .clone()
                .oneshot(req.body(AxumBody::empty()).unwrap())
        };

        // All three URL forms must land on the pkg, not on the SPA fallback.
        for uri in [
            "/pkgs/com.test.good",
            "/pkgs/com.test.good/",
            "/pkgs/com.test.good/index.html",
        ] {
            let res = get(uri, true).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri} should serve the pkg");
            assert_eq!(
                res.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/html",
                "{uri} served the SPA fallback instead of the pkg"
            );

            // ...and every one of them must be behind the token.
            assert_eq!(
                get(uri, false).await.unwrap().status(),
                StatusCode::UNAUTHORIZED,
                "{uri} is reachable without the auth token"
            );
        }

        let res = get("/pkgs/com.test.good/../../etc/passwd", true)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        // plans/pwa S1: no pkg file installs as a service worker, even with a
        // valid credential, under every URL form.
        std::fs::write(
            tmp.path().join("com.test.good/dist/sw.js"),
            "self.onfetch=()=>{}",
        )
        .unwrap();
        for uri in [
            "/pkgs/com.test.good",
            "/pkgs/com.test.good/",
            "/pkgs/com.test.good/sw.js",
        ] {
            let req = Request::builder()
                .uri(uri)
                .header("authorization", "Bearer tok")
                .header("service-worker", "script")
                .body(AxumBody::empty())
                .unwrap();
            let res = router.clone().oneshot(req).await.unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "{uri} installed as a worker"
            );
        }
        assert_eq!(
            get("/pkgs/com.test.good/sw.js", true)
                .await
                .unwrap()
                .status(),
            StatusCode::OK,
            "the same file still loads as an ordinary script"
        );
    }

    #[tokio::test]
    async fn handle_serves_index_and_404s_the_rest() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.good", true);
        std::fs::write(
            tmp.path().join("com.test.good/dist/app.js"),
            "console.log(1)",
        )
        .unwrap();
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let res = svc.handle("com.test.good", "").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html"
        );

        let res = svc.handle("com.test.good", "app.js").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res
            .headers()
            .get(header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("javascript"));
        assert_eq!(res.headers().get("x-content-type-options").unwrap(), "nosniff");

        // Unknown pkg, unknown file, and traversal all look identical.
        assert_eq!(
            svc.handle("com.test.nope", "index.html").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            svc.handle("com.test.good", "missing.js").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            svc.handle("com.test.good", "../../etc/passwd").await.status(),
            StatusCode::NOT_FOUND
        );
    }

    // ── mint_html (W4) ────────────────────────────────────────────────────

    /// Write a realistic Vite-shaped bundle: entry document plus one JS chunk
    /// and one CSS chunk, both referenced relatively.
    fn write_bundle(dist: &Path, entry_rel: &str) {
        let entry = dist.join(entry_rel);
        std::fs::create_dir_all(entry.parent().unwrap().join("assets")).unwrap();
        std::fs::write(
            entry.parent().unwrap().join("assets/app.js"),
            "console.log('BUNDLE_BODY');",
        )
        .unwrap();
        std::fs::write(
            entry.parent().unwrap().join("assets/app.css"),
            "body{color:STYLE_BODY}",
        )
        .unwrap();
        std::fs::write(
            &entry,
            "<!doctype html><html><head>\
             <link rel=\"stylesheet\" href=\"./assets/app.css\">\
             </head><body>\
             <script type=\"module\" src=\"./assets/app.js\"></script>\
             </body></html>",
        )
        .unwrap();
    }

    /// The whole point of the arm: a normal multi-file bundle comes back as ONE
    /// document with no outstanding subresource request. Every un-inlined
    /// `src=`/`href=` would be a 401 in a browser, because a relative
    /// subresource fetch carries neither the bearer header nor `?token=`.
    #[test]
    fn mint_html_inlines_the_bundle_and_injects_the_base() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_pkg(tmp.path(), "com.test.good", true);
        write_bundle(&dir.join("dist"), "index.html");
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let out = svc
            .mint_html("com.test.good", "dist/index.html", None, None)
            .expect("mints");

        assert!(out.html.contains("BUNDLE_BODY"), "script not inlined: {}", out.html);
        assert!(out.html.contains("STYLE_BODY"), "stylesheet not inlined: {}", out.html);
        assert!(
            !out.html.contains("./assets/app.js") && !out.html.contains("./assets/app.css"),
            "a subresource ref survived and will 401 in a browser: {}",
            out.html
        );
        // The base href and base_url are now a per-mount address, not
        // `/pkgs/<id>/`: an opaque frame can't send the cookie that path needs,
        // so its files load from `/__pkg/<token>/` (CORS, token-authorized).
        let expected_base = format!("/__pkg/{}/", out.token);
        assert!(
            out.html
                .contains(&format!("<base href=\"{expected_base}\">")),
            "base href missing or not a per-mount address: {}",
            out.html
        );
        assert_eq!(out.base_url, expected_base);
        assert_eq!(
            out.token.len(),
            64,
            "token is a 256-bit hex per-mount token"
        );
        assert!(out.token.chars().all(|c| c.is_ascii_hexdigit()));
    }

    /// `source` is the manifest spelling (`dist/index.html`) but `dist_root`
    /// already IS that directory. Both spellings, and the empty one, must land
    /// on the same document.
    #[test]
    fn mint_html_accepts_every_source_spelling() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.good", true);
        let svc = PkgStaticService::discover(Some(tmp.path()));

        for source in ["dist/index.html", "index.html", "/dist/index.html", ""] {
            let out = svc
                .mint_html("com.test.good", source, None, None)
                .unwrap_or_else(|e| panic!("source {source:?} should mint: {e}"));
            assert!(out.html.contains("<h1>hi</h1>"), "source {source:?}");
        }
    }

    /// A route whose `source` is nested resolves its assets against its OWN
    /// directory, and `base_url` has to point there too or the un-inlined
    /// leftovers (images, fonts) resolve one directory too high.
    #[test]
    fn mint_html_nested_source_bases_on_its_own_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_pkg(tmp.path(), "com.test.good", true);
        write_bundle(&dir.join("dist"), "sub/index.html");
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let out = svc
            .mint_html("com.test.good", "dist/sub/index.html", None, None)
            .expect("mints");
        // A nested entry bases on its own directory under the per-mount address.
        assert_eq!(out.base_url, format!("/__pkg/{}/sub/", out.token));
        assert!(
            out.html.contains("BUNDLE_BODY"),
            "nested asset not inlined: {}",
            out.html
        );
    }

    /// The field names are hand-matched against `PkgContentHtmlHandle` in
    /// `src/lib/tauri-cmd.ts`, destructured in `pkg-iframe-host.tsx` as
    /// `handle.baseUrl`. snake_case would leave `baseUrl` undefined, and
    /// `if (!srcDoc || !baseUrl)` renders the loading state forever — a blank
    /// pane with nothing in any log. Also pins the omissions: `supabase` and
    /// `secrets` must be ABSENT, which the frontend reads as `?? null`.
    #[test]
    fn mint_html_wire_shape_matches_the_frontend() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.good", true);
        let svc = PkgStaticService::discover(Some(tmp.path()));
        let out = svc
            .mint_html("com.test.good", "dist/index.html", None, None)
            .unwrap();

        let wire = serde_json::to_value(&out).expect("serialize");
        let obj = wire.as_object().expect("object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["baseUrl", "html", "token"]);
        assert!(!obj.contains_key("supabase"), "supabase must be omitted, not null");
        assert!(!obj.contains_key("secrets"), "secrets must be omitted, not null");
    }

    /// A `required` host capability the daemon cannot resolve is a refusal
    /// with a named reason, never a mount. The error text is the only thing
    /// the user sees — `pkg-iframe-host.tsx` puts it straight into `setError`.
    #[test]
    fn mint_html_refuses_required_capabilities_it_cannot_resolve() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg_with_caps(
            tmp.path(),
            "com.test.supa",
            true,
            Some(r#"{"supabase":{"required":true}}"#),
        );
        write_pkg_with_caps(
            tmp.path(),
            "com.test.sec",
            true,
            Some(
                r#"{"secrets":{"declarations":[
                    {"name":"RESEND","vault_key":"RESEND_API_KEY","required":true}]}}"#,
            ),
        );
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let e = svc
            .mint_html("com.test.supa", "dist/index.html", None, None)
            .unwrap_err();
        assert!(e.contains("com.test.supa"), "{e}");
        assert!(e.contains("capabilities.supabase"), "{e}");

        let e = svc
            .mint_html("com.test.sec", "dist/index.html", None, None)
            .unwrap_err();
        assert!(e.contains("capabilities.secrets"), "{e}");
        assert!(e.contains("RESEND"), "error should name the declaration: {e}");
    }

    /// Optional capabilities are the desktop's own fallback path (`supabase:
    /// null`, mount proceeds), so they must NOT be an error here either —
    /// refusing them would kill pkgs that already know how to cope.
    #[test]
    fn mint_html_mounts_pkgs_whose_capabilities_are_optional() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg_with_caps(
            tmp.path(),
            "com.test.opt",
            true,
            Some(
                r#"{"supabase":{"required":false},
                    "secrets":{"declarations":[
                      {"name":"OPT","vault_key":"OPT_KEY","required":false}]}}"#,
            ),
        );
        let svc = PkgStaticService::discover(Some(tmp.path()));
        let out = svc
            .mint_html("com.test.opt", "dist/index.html", None, None)
            .expect("mounts");
        assert!(out.html.contains("<h1>hi</h1>"));
    }

    /// An unknown pkg must say what IS served rather than just "not found" —
    /// the overwhelmingly likely cause is a `--pkgs-dir` that does not contain
    /// what the operator thought it did.
    #[test]
    fn mint_html_unknown_pkg_names_what_is_served() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.good", true);
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let e = svc
            .mint_html("com.test.absent", "dist/index.html", None, None)
            .unwrap_err();
        assert!(e.contains("com.test.absent"), "{e}");
        assert!(e.contains("com.test.good"), "should list what it does serve: {e}");

        let empty = PkgStaticService::discover(None);
        let e = empty
            .mint_html("com.test.good", "dist/index.html", None, None)
            .unwrap_err();
        assert!(
            e.contains("--pkgs-dir"),
            "should name the missing flag: {e}"
        );
    }

    /// `source` is caller-supplied and gets exactly the traversal treatment a
    /// URL path does — it goes through the same `safe_join`.
    #[test]
    fn mint_html_refuses_a_source_that_escapes_dist() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_pkg(tmp.path(), "com.test.good", true);
        std::fs::write(dir.join("secret.txt"), "s3cret").unwrap();
        let svc = PkgStaticService::discover(Some(tmp.path()));

        for source in ["../secret.txt", "dist/../secret.txt", "/etc/passwd"] {
            let e = svc
                .mint_html("com.test.good", source, None, None)
                .unwrap_err_or_panic(source);
            assert!(!e.contains("s3cret"), "{source} leaked: {e}");
        }
    }

    /// Tiny helper so the loop above reads as an assertion rather than a match.
    trait UnwrapErrOrPanic {
        fn unwrap_err_or_panic(self, ctx: &str) -> String;
    }
    impl UnwrapErrOrPanic for Result<MintedPkgHtml, String> {
        fn unwrap_err_or_panic(self, ctx: &str) -> String {
            match self {
                Ok(_) => panic!("source {ctx:?} should NOT have minted"),
                Err(e) => e,
            }
        }
    }

    #[tokio::test]
    async fn per_mount_address_serves_only_its_pkg_and_revokes() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.a", true);
        write_pkg(tmp.path(), "com.test.b", true);
        // A file only package B has, to prove A's token cannot reach it.
        std::fs::write(tmp.path().join("com.test.b/dist/only-b.js"), "// b").unwrap();
        let svc = PkgStaticService::discover(Some(tmp.path()));

        let minted = svc
            .mint_html("com.test.a", "index.html", None, None)
            .unwrap();
        assert!(
            minted.base_url.starts_with("/__pkg/"),
            "base_url is a per-mount address"
        );
        let token = minted.token.clone();

        // Resolves to A, and serves A's file with the headers an opaque frame needs.
        assert_eq!(svc.mount_pkg(&token).as_deref(), Some("com.test.a"));
        let res = svc.handle_mount(&token, "index.html").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "*"
        );
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(
            res.headers().get(header::REFERRER_POLICY).unwrap(),
            "no-referrer"
        );
        // Opaque wherever opened (incl. as a top-level tab); `allow-forms` so a
        // form in the page can submit (it adds no same-origin reach).
        assert_eq!(
            res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            "sandbox allow-scripts allow-forms"
        );

        // Refusals: another pkg's file, a traversal, an unknown token.
        assert_eq!(
            svc.handle_mount(&token, "only-b.js").await.status(),
            StatusCode::NOT_FOUND,
            "A's token must not reach B's dist"
        );
        assert_eq!(
            svc.handle_mount(&token, "../../etc/passwd").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            svc.handle_mount("deadbeefdeadbeef", "index.html")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );

        // Revoked → the address is gone.
        svc.revoke_mount(&token);
        assert!(svc.mount_pkg(&token).is_none());
        assert_eq!(
            svc.handle_mount(&token, "index.html").await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn an_idle_mount_expires_and_is_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.a", true);
        let svc = PkgStaticService::discover(Some(tmp.path()));
        let token = svc
            .mint_html("com.test.a", "index.html", None, None)
            .unwrap()
            .token;
        // Force the mount idle by moving its expiry into the past.
        svc.mounts.get_mut(&token).unwrap().expires =
            std::time::Instant::now() - std::time::Duration::from_secs(1);
        assert!(
            svc.mount_pkg(&token).is_none(),
            "an idled mount must not resolve"
        );
        assert!(
            svc.mounts.get(&token).is_none(),
            "and the stale entry is dropped"
        );
    }

    #[test]
    fn revoke_mounts_for_drops_only_that_minters_addresses() {
        let tmp = tempfile::tempdir().unwrap();
        write_pkg(tmp.path(), "com.test.a", true);
        let svc = PkgStaticService::discover(Some(tmp.path()));
        let a1 = svc
            .mint_html("com.test.a", "index.html", Some("devA"), None)
            .unwrap()
            .token;
        let a2 = svc
            .mint_html("com.test.a", "index.html", Some("devA"), None)
            .unwrap()
            .token;
        let b1 = svc
            .mint_html("com.test.a", "index.html", Some("devB"), None)
            .unwrap()
            .token;
        assert_eq!(
            svc.revoke_mounts_for("devA"),
            2,
            "both of devA's mounts drop"
        );
        assert!(svc.mount_pkg(&a1).is_none());
        assert!(svc.mount_pkg(&a2).is_none());
        assert!(svc.mount_pkg(&b1).is_some(), "devB's mount survives");
        assert_eq!(
            svc.revoke_mounts_for("devA"),
            0,
            "a second revoke is a no-op"
        );
    }
}
