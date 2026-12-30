//! Share confinement (G-ACCESS §4.5, WP-76): the **broker's** share
//! selection and the **child's** confinement of a share request.
//!
//! Broker side (T1, Linux):
//!
//! * [`broker_select`] — §4.5.2: the membership a request selects
//!   (`X-Ikenga-Share` / `?share=`), its role context and ceiling for §1.4,
//!   and the Owner whose child the request is routed into. A selection that
//!   names no active membership is `not_found` (no existence oracle); an
//!   expired one is `403` (`expired: …`). `access::t1` calls it once per
//!   request / WS handshake and turns the result into the
//!   `X-Ikenga-Share-*` headers ([`to_child_headers`]) and the proxy target.
//! * [`OwnerCalls`] / [`install_broker_host`] — the broker's handle on the
//!   Owner's child (the `internal` arms `share_project_info` and
//!   `notifications_record_access`, sent with
//!   [`super::INTERNAL_CALL_HEADER`]) and on its socket registry, installed
//!   once at broker boot (`server::broker::proxy::ShareChildCalls`).
//!
//! Child side (every daemon; only a T1 principal child ever sees a share):
//!
//! * [`prehook`] — the `rpc_handler` pre-hook for a share request: resolve
//!   the shared project's root from this child's own `ikenga.db`, then serve
//!   the arm on a cloned `AppState` whose `path_guard` is
//!   [narrowed](crate::server::AppState) to the project root (or the one
//!   artifact) and whose actions manager is rebuilt on that guard
//!   ([`actions_dispatch`]'s per-request manager, review M-7) — or refuse /
//!   answer it here (personal settings scope, a foreign comment, a
//!   transcript whose `cwd` is outside the share);
//! * [`filter`] — the post-hook: list filtering to the shared project and,
//!   for a Reviewer, cost stripping (§4.5.4, P-36);
//! * [`chat_cwd`], [`fs_watch_root`] — the `/ws/chat` `Prompt { cwd }` and
//!   `/ws/fs` watch-root confinement (A-36), from the root cache the
//!   pre-hook and [`internal`] keep;
//! * [`run_env`] — no vault env in share-originated runs (§4.5.1, N-10);
//! * [`internal`] — the two `internal` arms, served with the child's
//!   `AppState` (`share_project_info`, `notifications_record_access`).
//!
//! [`from_child_headers`] / [`to_child_headers`] (WP-74a) are the two ends
//! of the broker → child narrowing headers (§4.5.3); the child reads them
//! only on per-child-token requests.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

use axum::http::HeaderMap;
use serde_json::{json, Value};

use super::caps::Role;
#[cfg(target_os = "linux")]
use super::caps::{CapSet, RoleContext};
use super::ctx::{AccessCtx, ShareCtx};
use super::{AccessError, AccessOptions, Code, PreHook};
use crate::executor::PrincipalId;
use crate::server::rpc::RpcResponse;

/// Whether `headers` carry any `X-Ikenga-Share-*` header (§4.5.3: an
/// `internal` arm is accepted only when none is present).
pub fn any_share_header(headers: &HeaderMap) -> bool {
    headers
        .keys()
        .any(|k| k.as_str().starts_with("x-ikenga-share-"))
}

/// `X-Ikenga-Share-*` → [`ShareCtx`] (§4.5.3). `None` when the request
/// carries no `X-Ikenga-Share-Project`. Narrowing only — never a grant.
pub fn from_child_headers(headers: &HeaderMap) -> Option<ShareCtx> {
    let h = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
            .filter(|s| !s.is_empty())
    };
    let project_id = h("x-ikenga-share-project")?;
    let member = h("x-ikenga-share-principal");
    let device = h("x-ikenga-share-device").filter(|d| d != "-");
    Some(ShareCtx {
        project_key: format!(
            "{}/{}",
            h("x-ikenga-principal").unwrap_or_default(),
            project_id
        ),
        project_id,
        member_principal_id: member,
        member_device_id: device,
        role: h("x-ikenga-share-role").and_then(|r| Role::parse(&r)),
        artifact_path: h("x-ikenga-share-artifact"),
        owner_approval: h("x-ikenga-share-policy").as_deref() == Some("owner-approval"),
    })
}

/// [`ShareCtx`] → the `X-Ikenga-Share-*` headers the broker sets (§4.5.3);
/// the inverse of [`from_child_headers`]. `X-Ikenga-Principal` (the Owner,
/// the proxy target) is set by the proxy itself.
pub fn to_child_headers(share: &ShareCtx) -> Vec<(&'static str, String)> {
    let mut out = vec![("x-ikenga-share-project", share.project_id.clone())];
    if let Some(m) = &share.member_principal_id {
        out.push(("x-ikenga-share-principal", m.clone()));
    }
    out.push((
        "x-ikenga-share-device",
        share.member_device_id.clone().unwrap_or_else(|| "-".into()),
    ));
    if let Some(r) = share.role {
        out.push(("x-ikenga-share-role", r.as_str().to_string()));
    }
    if let Some(a) = &share.artifact_path {
        out.push(("x-ikenga-share-artifact", a.clone()));
    }
    if share.owner_approval {
        out.push(("x-ikenga-share-policy", "owner-approval".into()));
    }
    out
}

/// The share a client request selects (§4.5.2): `X-Ikenga-Share:
/// <owner>/<project>` on HTTP, `?share=<owner>/<project>` on a WebSocket
/// (it only selects; the credential authenticates). `None` = own workspace.
pub fn selected(parts: &axum::http::request::Parts) -> Option<String> {
    if let Some(v) = parts
        .headers
        .get("x-ikenga-share")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
    {
        return Some(v.to_string());
    }
    parts.uri.query().and_then(|q| {
        q.split('&').find_map(|p| {
            let (k, v) = p.split_once('=')?;
            let k = percent_encoding::percent_decode_str(k).decode_utf8_lossy();
            (k == "share" && !v.is_empty()).then(|| {
                percent_encoding::percent_decode_str(v)
                    .decode_utf8_lossy()
                    .into_owned()
            })
        })
    })
}

// ─── shared helpers ──────────────────────────────────────────────────────────

/// A boxed `Send` future (the [`OwnerCalls`] trait is object-safe).
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Unix ms now.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// §4.2: an artifact path is relative to the project root and normalized —
/// no `..`, no `.`, no absolute path, no backslash, no NUL, no empty
/// segment. Returns the normalized `a/b/c` spelling. The child still
/// confirms it at use (canonicalized under the root, so a symlink can't
/// escape: [`share_target`]).
pub fn normalize_artifact_path(raw: &str) -> Result<String, AccessError> {
    let bad = |why: &str| AccessError::new(Code::InvalidRequest, format!("artifactPath {why}"));
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(bad("is required for artifact scope"));
    }
    if raw.len() > 1024 {
        return Err(bad("is too long"));
    }
    if raw.contains('\\') || raw.contains('\0') {
        return Err(bad("may not contain a backslash or NUL"));
    }
    let path = Path::new(raw);
    if path.is_absolute() || raw.starts_with('/') {
        return Err(bad("must be relative to the project root"));
    }
    let mut parts = Vec::new();
    for c in path.components() {
        match c {
            Component::Normal(s) => {
                parts.push(s.to_str().ok_or_else(|| bad("must be UTF-8"))?.to_string())
            }
            Component::CurDir => {}
            _ => return Err(bad("may not contain `..`")),
        }
    }
    if parts.is_empty() {
        return Err(bad("names no file"));
    }
    Ok(parts.join("/"))
}

/// `<owner_principal_id>/<project_id>` → its two halves, validated: a
/// lowercase UUID and a non-empty project slug with no `/`.
pub fn split_project_key(key: &str) -> Option<(PrincipalId, String)> {
    let (owner, project) = key.split_once('/')?;
    if project.is_empty() || project.contains('/') || owner != owner.to_ascii_lowercase() {
        return None;
    }
    Some((owner.parse().ok()?, project.to_string()))
}

/// Whether `path` lies under (or is) `base`, comparing canonical forms when
/// they resolve and the lexical form otherwise. Used to filter rows a child
/// reports (session cwds, comment paths), never to admit a write — writes
/// go through the narrowed `PathGuard`.
pub fn is_under(path: &str, base: &Path) -> bool {
    if path.is_empty() {
        return false;
    }
    let p = Path::new(path);
    if !p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    let p = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    p.starts_with(base)
}

// ─── the broker's handle on owner children ───────────────────────────────────

/// What the broker does on a principal's child on the access layer's behalf
/// (installed once at broker boot; `server::broker::proxy::ShareChildCalls`).
pub trait OwnerCalls: Send + Sync {
    /// Call an `internal` arm on `owner`'s child (spawning it lazily): a
    /// broker-originated request with [`super::INTERNAL_CALL_HEADER`], no
    /// caps header and no share header (§4.5.3). The child's `error` string
    /// (`<code>: <message>`) comes back as an [`AccessError`].
    fn call<'a>(
        &'a self,
        owner: PrincipalId,
        cmd: &'a str,
        args: Value,
    ) -> BoxFuture<'a, Result<Value, AccessError>>;

    /// Close every open socket of `principal` with 4403 (caps changed): a
    /// membership's role, scope, expiry or project policy moved, so the
    /// member reconnects and the broker recomputes its caps (§1.4).
    fn close_principal(&self, principal: PrincipalId) -> usize;
}

/// The broker's access-layer handles beyond `Env` (§4.5, §7): the Part B
/// flags and the [`OwnerCalls`].
pub struct BrokerHost {
    pub options: AccessOptions,
    pub calls: Arc<dyn OwnerCalls>,
}

static BROKER_HOST: OnceLock<BrokerHost> = OnceLock::new();

/// Install the broker host (once, at broker boot). A second call is ignored.
pub fn install_broker_host(host: BrokerHost) {
    let _ = BROKER_HOST.set(host);
}

/// The installed broker host, `None` outside a T1 broker.
pub fn broker_host() -> Option<&'static BrokerHost> {
    BROKER_HOST.get()
}

/// Broker boot (T1, WP-76): install the [`BrokerHost`], start the
/// membership expiry sweeper (§4.2: an expired member's sockets close
/// within ≤2 s), and build the invite-accept host (§7.3) the public
/// `/access/invite/*` routes serve against.
#[cfg(target_os = "linux")]
pub fn install_t1(
    t1: &Arc<super::t1::T1Access>,
    calls: Arc<dyn OwnerCalls>,
    provisioner: crate::server::operator::provision::Provisioner,
    children: Arc<crate::server::broker::children::Children>,
    reaper: Arc<dyn crate::server::operator::provision::UidReaper>,
    places: crate::server::operator::leaving::Places,
) -> Arc<super::invites::InviteHost> {
    let people = Arc::new(super::people::People {
        store: t1.store.clone(),
        provisioner: provisioner.clone(),
        children,
        reaper,
        places,
        everyone_keys: crate::secrets_env::list_keys,
        calls: calls.clone(),
        pairing: t1.pairing.clone(),
        turn: Default::default(),
        desk: Default::default(),
    });
    if t1.people.set(people.clone()).is_ok() {
        tokio::spawn(async move {
            if let Err(e) = people.finish().await {
                tracing::warn!("people: finishing an ending: {e}");
            }
            if let Err(e) = people.finish_handovers().await {
                tracing::warn!("people: finishing a hand-over: {e}");
            }
            if let Err(e) = people.finish_files().await {
                tracing::warn!("people: deleting files: {e}");
            }
            people.watch_files().await;
        });
    }
    install_broker_host(BrokerHost {
        options: t1.options.clone(),
        calls: calls.clone(),
    });
    super::members::spawn_expiry_sweeper(t1.store.clone(), calls.clone());
    Arc::new(super::invites::InviteHost {
        store: t1.store.clone(),
        options: t1.options.clone(),
        provisioner,
        calls: Some(calls),
        throttle: Default::default(),
    })
}

/// `share_project_info` on the Owner's child, decoded (§4.5.4): the
/// broker's validation of a `projectId` and its display-name cache.
pub async fn owner_project_info(
    calls: &dyn OwnerCalls,
    owner: PrincipalId,
    project_id: &str,
) -> Result<ProjectInfo, AccessError> {
    let v = calls
        .call(
            owner,
            "share_project_info",
            json!({ "projectId": project_id }),
        )
        .await?;
    let name = v
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(project_id)
        .to_string();
    let root = v
        .get("root")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(ProjectInfo { name, root })
}

/// `share_project_info`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectInfo {
    pub name: String,
    pub root: String,
}

// ─── broker: share selection (§4.5.2) ────────────────────────────────────────

/// A share the broker selected for one request (§4.5.2 steps 2–3).
#[cfg(target_os = "linux")]
#[derive(Debug, Clone)]
pub struct BrokerShare {
    /// What the child is told (§4.5.3) — and the broker's `AccessCtx.share`.
    pub share: ShareCtx,
    /// `role_caps` for §1.4: the membership's role, the project's
    /// override-applied row and the artifact grant.
    pub context: RoleContext,
    /// §1.4 `share_ceiling` (all seven unless the share narrows further).
    pub ceiling: CapSet,
    /// The Owner's access has ended (`access::people`): reading only.
    pub owner_off: bool,
    /// The project's Owner: the request is routed into **their** child.
    pub owner: crate::executor::Principal,
}

/// How often the broker writes a member's `last_active_at` (≤1/min, §8.2).
pub const LAST_ACTIVE_EVERY_MS: i64 = 60_000;

/// The broker's share selection (§4.5.2): resolve the membership the
/// request [selects](selected) for `ctx`'s principal, or `Ok(None)` for an
/// own-workspace request. Called once per request / WS handshake by
/// `access::t1::T1Access::access_ctx`.
///
/// * a malformed selector, an unknown project, no active membership, or an
///   Owner whose account is gone or disabled → `not_found` (the same answer
///   for each, so membership is no existence oracle). An Owner whose access
///   was ended from the People page is the exception: the project stays, for
///   reading only (`access::people`);
/// * an expired membership → `forbidden` with an `expired:` message (§4.2:
///   "the membership is refused (`403 expired`)" — `Code::Expired` would be
///   a 401, which a browser reads as "sign in again");
/// * selecting your own project is `not_found`: your own workspace needs no
///   share.
#[cfg(target_os = "linux")]
pub async fn broker_select(
    t1: &super::t1::T1Access,
    ctx: &crate::server::auth::PrincipalCtx,
    parts: &axum::http::request::Parts,
) -> Result<Option<BrokerShare>, AccessError> {
    let Some(selector) = selected(parts) else {
        return Ok(None);
    };
    let share = select_membership(
        &t1.pool,
        &selector,
        ctx.principal.id,
        ctx.via.device_id(),
        now_ms(),
    )
    .await?;
    // Warm the Owner's child's root cache on a WebSocket handshake: the
    // child's `/ws/chat` / `/ws/fs` hooks are synchronous and confine from
    // that cache (best effort — the child fails closed without it).
    if parts.uri.path().starts_with("/ws/") {
        if let Some(host) = broker_host() {
            let _ = owner_project_info(&*host.calls, share.owner.id, &share.share.project_id).await;
        }
    }
    Ok(Some(share))
}

/// `(id, role, scope_kind, artifact_path, expires_at, last_active_at)`.
#[cfg(target_os = "linux")]
type Membership = (
    i64,
    String,
    String,
    Option<String>,
    Option<i64>,
    Option<i64>,
);

#[cfg(target_os = "linux")]
async fn membership(
    conn: &mut sqlx::SqliteConnection,
    project_key: &str,
    member: PrincipalId,
) -> Result<Option<Membership>, AccessError> {
    sqlx::query_as(
        "SELECT id, role, scope_kind, artifact_path, expires_at, last_active_at \
             FROM project_members \
             WHERE project_key = ? AND member_principal_id = ? AND removed_at IS NULL",
    )
    .bind(project_key)
    .bind(member.to_string())
    .fetch_optional(conn)
    .await
    .map_err(AccessError::internal)
}

/// [`broker_select`]'s store half (testable without a request).
#[cfg(target_os = "linux")]
pub async fn select_membership(
    pool: &sqlx::SqlitePool,
    selector: &str,
    member: PrincipalId,
    member_device: Option<&str>,
    now: i64,
) -> Result<BrokerShare, AccessError> {
    use crate::server::operator::accounts;
    let not_found = || AccessError::new(Code::NotFound, "no such shared project");
    let (mut owner_id, mut project_id) = split_project_key(selector).ok_or_else(not_found)?;
    if owner_id == member {
        return Err(not_found());
    }
    let mut project_key = format!("{owner_id}/{project_id}");
    let mut conn = pool.acquire().await.map_err(AccessError::internal)?;
    let mut row = membership(&mut conn, &project_key, member).await?;
    if row.is_none() {
        // What they have open may still say the old owner's name.
        let moved = super::handover::moved_to(&mut conn, owner_id, &project_id)
            .await
            .map_err(AccessError::internal)?;
        if let Some((owner, project)) = moved {
            (owner_id, project_id) = (owner, project);
            project_key = format!("{owner_id}/{project_id}");
            row = membership(&mut conn, &project_key, member).await?;
        }
    }
    let Some((id, role, scope_kind, artifact_path, expires_at, last_active)) = row else {
        return Err(not_found());
    };
    if expires_at.is_some_and(|e| e <= now) {
        return Err(AccessError::new(
            Code::Forbidden,
            "expired: your access to this shared project has expired",
        ));
    }
    let Some(owner) = accounts::by_id(&mut conn, owner_id)
        .await
        .map_err(AccessError::internal)?
    else {
        return Err(not_found());
    };
    let owner_off = owner.is_disabled();
    if owner_off
        && !super::people::is_ended(&mut conn, &owner)
            .await
            .map_err(AccessError::internal)?
    {
        return Err(not_found());
    }
    let role = Role::parse(&role)
        .filter(|r| *r != Role::Owner)
        .ok_or_else(not_found)?;
    let row_caps = super::policy::effective_row(&mut conn, &project_key, role).await?;
    let owner_approval = super::policy::owner_approval_required(&mut conn, &project_key).await?;
    if last_active.map_or(true, |t| now - t >= LAST_ACTIVE_EVERY_MS) {
        // Best effort: a busy store never fails the request over this.
        let _ = sqlx::query("UPDATE project_members SET last_active_at = ? WHERE id = ?")
            .bind(now)
            .bind(id)
            .execute(&mut *conn)
            .await;
    }
    let artifact_scope = scope_kind == "artifact";
    Ok(BrokerShare {
        share: ShareCtx {
            project_key,
            project_id,
            member_principal_id: Some(member.to_string()),
            member_device_id: member_device.map(str::to_string),
            role: Some(role),
            artifact_path: if artifact_scope { artifact_path } else { None },
            owner_approval,
        },
        context: RoleContext::Share {
            role,
            row: row_caps,
            artifact_scope,
        },
        ceiling: if owner_off {
            CapSet::of(&[super::Cap::Files, super::Cap::Sessions])
        } else {
            CapSet::ALL
        },
        owner_off,
        owner: owner.principal(),
    })
}

// ─── child: the shared project's root ───────────────────────────────────────

/// A shared project as this child resolves it from its own `ikenga.db`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareRoot {
    /// Canonical project root.
    pub root: PathBuf,
    pub name: String,
}

/// project id → its resolved root, refreshed by every share pre-hook and
/// every `share_project_info`. The synchronous WS hooks ([`chat_cwd`],
/// [`fs_watch_root`]) read it; a miss fails closed.
static ROOTS: LazyLock<Mutex<HashMap<String, ShareRoot>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn remember_root(project_id: &str, root: &ShareRoot) {
    ROOTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(project_id.to_string(), root.clone());
}

/// The cached root of `project_id`, if this child resolved it.
pub fn cached_root(project_id: &str) -> Option<ShareRoot> {
    ROOTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(project_id)
        .cloned()
}

/// Resolve `project_id` against this child's `ikenga.db` (§4.5.4: the child
/// resolves the root itself, because it owns that database). An unknown,
/// archived or rootless project — or a root that no longer resolves — is
/// `not_found`.
pub async fn resolve_root(
    state: &crate::server::AppState,
    project_id: &str,
) -> Result<ShareRoot, AccessError> {
    let not_found = || AccessError::new(Code::NotFound, "no such project");
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::NotFound, "this workspace has no project store"))?;
    let pool = db
        .ensure_reader_pool()
        .await
        .map_err(AccessError::internal)?;
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT display_name, root_path FROM projects WHERE id = ? AND archived_at IS NULL",
    )
    .bind(project_id)
    .fetch_optional(&pool)
    .await
    .map_err(AccessError::internal)?;
    let (name, root) = row.ok_or_else(not_found)?;
    let root = root
        .filter(|r| !r.trim().is_empty())
        .ok_or_else(not_found)?;
    let root = Path::new(&root).canonicalize().map_err(|_| not_found())?;
    if !root.is_dir() {
        return Err(not_found());
    }
    let resolved = ShareRoot { root, name };
    remember_root(project_id, &resolved);
    Ok(resolved)
}

/// What a share request is confined to (§4.5.4): the project root, or for
/// artifact scope the one file (canonical, and inside the root — a symlink
/// that points out of the project is `not_found`).
pub fn share_target(share: &ShareCtx, root: &ShareRoot) -> Result<PathBuf, AccessError> {
    let Some(raw) = share.artifact_path.as_deref() else {
        return Ok(root.root.clone());
    };
    let rel = normalize_artifact_path(raw)?;
    let not_found = || AccessError::new(Code::NotFound, "the shared artifact is gone");
    let file = root
        .root
        .join(rel)
        .canonicalize()
        .map_err(|_| not_found())?;
    if !file.starts_with(&root.root) || !file.is_file() {
        return Err(not_found());
    }
    Ok(file)
}

/// The directory a share request's runs and watches are confined to: the
/// project root, or the shared artifact's parent directory.
fn share_dir(share: &ShareCtx, root: &ShareRoot) -> Result<PathBuf, AccessError> {
    let target = share_target(share, root)?;
    Ok(if target.is_file() {
        target.parent().map(Path::to_path_buf).unwrap_or(target)
    } else {
        target
    })
}

fn forbidden(msg: impl Into<String>) -> AccessError {
    AccessError::new(Code::Forbidden, msg)
}

fn answer(e: AccessError) -> PreHook {
    PreHook::Answered(super::rpc::error_response(&e))
}

// ─── child: the rpc pre-hook ────────────────────────────────────────────────

/// `permission` notification ids per shared project, snapshotted by the
/// pre-hook of a share's `notifications_list` for its post-filter
/// (`shell_notifications.project_id` isn't part of the row the arm
/// returns). A row raised after the snapshot is simply left out until the
/// next poll: fail closed.
static PERMISSION_IDS: LazyLock<Mutex<HashMap<String, HashSet<i64>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Arms that name a project by id and must name the shared one.
const PROJECT_ID_ARMS: &[&str] = &[
    "actions_read_files",
    "actions_trust_status",
    "actions_write",
    "keybindings_write",
    "settings_read_file",
    "settings_write_field",
];

/// `actions_*` arms rerouted onto a per-request actions manager.
const ACTIONS_ARMS: &[&str] = &[
    "actions_read_files",
    "actions_trust_status",
    "actions_write",
    "keybindings_write",
];

fn str_arg<'a>(args: &'a Value, names: &[&str]) -> Option<&'a str> {
    names
        .iter()
        .find_map(|n| args.get(*n).and_then(Value::as_str))
}

/// The share-mode pre-hook (§4.5.4, wired by WP-74a at the head of
/// `rpc_handler`; the arm's class and caps were already checked). Resolves
/// the shared project, applies the per-arm rules, and serves the arm on a
/// narrowed `AppState` clone.
pub async fn prehook(
    state: &Arc<crate::server::AppState>,
    ctx: &AccessCtx,
    share: &ShareCtx,
    cmd: &str,
    args: &Value,
) -> PreHook {
    match prehook_inner(state, ctx, share, cmd, args).await {
        Ok(p) => p,
        Err(e) => answer(e),
    }
}

async fn prehook_inner(
    state: &Arc<crate::server::AppState>,
    ctx: &AccessCtx,
    share: &ShareCtx,
    cmd: &str,
    args: &Value,
) -> Result<PreHook, AccessError> {
    let root = resolve_root(state, &share.project_id).await?;
    let target = share_target(share, &root)?;

    if PROJECT_ID_ARMS.contains(&cmd)
        && str_arg(args, &["projectId", "project_id"]) != Some(share.project_id.as_str())
    {
        return Err(forbidden(
            "a shared project request must name the shared project (projectId)",
        ));
    }
    match cmd {
        // P-23: the legacy key/value settings and the personal scope are the
        // Owner's own; a share writes (and reads) project scope only.
        "settings_get" | "settings_set" => {
            return Err(forbidden(
                "personal settings are not shared (project scope only)",
            ))
        }
        "settings_read_file" => {
            if str_arg(args, &["scope"]).unwrap_or("project") != "project" {
                return Err(forbidden(
                    "personal settings are not shared (project scope only)",
                ));
            }
        }
        "settings_write_field" | "actions_write" | "keybindings_write" => {
            if str_arg(args, &["scope"]) != Some("project") {
                return Err(forbidden("a share writes project scope only"));
            }
        }
        "project_get_active" => return project_row(state, &share.project_id).await,
        c if c == "git_status" || c.starts_with("changes_") || c.starts_with("page_copy_") => {
            // One shared file is not the project's history. The path guard
            // refuses every folder too; this says so before any is looked at.
            if share.artifact_path.is_some() {
                return Err(forbidden("this project's changes are not shared with you"));
            }
            if let Some(pid) = str_arg(args, &["projectId", "project_id"]) {
                if pid != share.project_id.as_str() {
                    return Err(forbidden(
                        "a shared project request must name the shared project (projectId)",
                    ));
                }
            }
        }
        "claude_read_jsonl" => transcript_check(state, args, &target).await?,
        "comment_create" => return comment_create(state, ctx, share, args, &target).await,
        "comment_set_status" | "comment_delete" | "comment_record_routing" => {
            comment_owned(state, share, args, &target, cmd != "comment_record_routing").await?
        }
        "notifications_unread_count" => return unread_count(state, &share.project_id).await,
        "notifications_list" => snapshot_permission_ids(state, &share.project_id).await?,
        "studio_thread_get_or_create" => {
            let folder = str_arg(args, &["folderPath", "folder_path"]).unwrap_or_default();
            if !is_under(folder, &target) {
                return Err(forbidden("outside the shared project"));
            }
        }
        // Review WP76-R1: the arms keyed by a studio thread id are confined
        // by the thread's own folder, not by the id being unguessable.
        "studio_message_list" | "studio_message_append" => {
            studio_thread_check(state, args, &target).await?
        }
        // Review WP76-R2: `install` under a share reaches the shared
        // project's scope only — never `workspace` (the Owner's ~/.claude,
        // ~/.claude.json) or another project — and only for the Claude
        // engine, whose project-scope files all live under the project root
        // (the other engines' hook / MCP homes are user-level files).
        "claude_primitive_enable_for"
        | "claude_primitive_disable_for"
        | "claude_primitive_remove_for" => install_scope_check(share, args)?,
        // Review WP76-R9: a member's comment never carries a screenshot
        // (`comment_create` drops it), so nothing is written into the
        // Owner's data dir; the composer gets no path back.
        "pin_screenshot_write" => return Ok(PreHook::Answered(RpcResponse::success(Value::Null))),
        _ => {}
    }
    let mut narrowed = narrowed_state(state, &root, &target, ACTIONS_ARMS.contains(&cmd))?;
    if share.artifact_path.is_some() {
        // WP-12: an artifact-scope share may also READ the folder that holds
        // the shared file (sibling css / images, `viewer_serve`): only the
        // files directly in it when that folder is the project root, nothing
        // when it is a home directory (`PathGuard::with_sibling_reads`).
        let projects = crate::server::viewer::project_roots(state).await;
        let home = state.home.as_ref().and_then(|h| h.canonicalize().ok());
        let mut s = (*narrowed).clone();
        s.path_guard = s
            .path_guard
            .with_sibling_reads(&projects, home.as_deref());
        narrowed = Arc::new(s);
    }
    Ok(PreHook::Narrowed(narrowed))
}

/// The cloned `AppState` a share request runs on: its `path_guard`
/// narrowed to `target` (`PathGuard::narrowed_to`), with a member's
/// relative paths joined to the shared project root (an artifact path is
/// project-relative, so `notes.md` names the shared file) and — for the
/// `actions_*` arms, whose manager captured the router's guard when it was
/// built — a per-request actions manager on that narrowed guard, with no
/// personal home (§4.5.4 "Paths the cloned guard does not reach").
fn narrowed_state(
    state: &Arc<crate::server::AppState>,
    root: &ShareRoot,
    target: &Path,
    rebuild_actions: bool,
) -> Result<Arc<crate::server::AppState>, AccessError> {
    let mut s = (**state).clone();
    s.path_guard = state
        .path_guard
        .narrowed_to(target)
        .and_then(|g| g.with_share_root(&root.root))
        .map_err(|e| AccessError::new(Code::NotFound, e))?;
    if rebuild_actions {
        s.actions = actions_manager(&s);
    }
    Ok(Arc::new(s))
}

/// [`narrowed_state`]'s actions manager: the router's trust record, no
/// personal home (a directory that never exists, inside the reserved data
/// dir), and every project root checked against the narrowed guard.
fn actions_manager(
    narrowed: &crate::server::AppState,
) -> Option<Arc<crate::server::shared::actions::ActionsManager>> {
    use crate::server::shared::actions::ActionsManager;
    let db = narrowed.pa_db.clone()?;
    let data_dir = narrowed.config.data_dir.clone()?;
    narrowed.actions.as_ref()?;
    let guard = narrowed.path_guard.clone();
    let no_home = data_dir.join("share-no-personal-home");
    Some(Arc::new(
        ActionsManager::with_notifier(None, db, &data_dir, no_home).with_root_guard(Arc::new(
            move |root: &Path| {
                guard.check_maybe_missing(root).map_err(|e| {
                    format!(
                        "the project root is outside the shared project: {} ({e})",
                        root.display()
                    )
                })
            },
        )),
    ))
}

/// Share-mode `actions_*` dispatch on a narrowed guard (review M-7). The
/// pre-hook does this by serving the arm on [`narrowed_state`]'s per-request
/// manager; this entry point is kept for callers that hold no `AppState`
/// and refuses them.
pub async fn actions_dispatch(
    _ctx: &AccessCtx,
    _share: &ShareCtx,
    cmd: &str,
    _args: &Value,
) -> Result<Value, AccessError> {
    Err(AccessError::new(
        Code::Internal,
        format!("{cmd} under a share is served through the rpc pre-hook"),
    ))
}

/// `project_get_active` under a share: the shared project, whatever the
/// Owner has active.
async fn project_row(
    state: &crate::server::AppState,
    project_id: &str,
) -> Result<PreHook, AccessError> {
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::NotFound, "no such project"))?;
    let pool = db.ensure_pool().await.map_err(AccessError::internal)?;
    let projects = crate::server::shared::projects::list_projects(&pool, false)
        .await
        .map_err(AccessError::internal)?;
    let p = projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or_else(|| AccessError::new(Code::NotFound, "no such project"))?;
    Ok(PreHook::Answered(RpcResponse::success(p)))
}

/// `studio_message_list` / `studio_message_append` under a share: the
/// thread's `folder_path` must lie under the share, else `not_found` (no
/// existence oracle for the Owner's other threads).
async fn studio_thread_check(
    state: &crate::server::AppState,
    args: &Value,
    target: &Path,
) -> Result<(), AccessError> {
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::NotFound, "no such thread in the shared project"))?;
    thread_in_share(db, args, target).await
}

async fn thread_in_share(
    db: &crate::db::PaDb,
    args: &Value,
    target: &Path,
) -> Result<(), AccessError> {
    let not_found = || AccessError::new(Code::NotFound, "no such thread in the shared project");
    let id = str_arg(args, &["threadId", "thread_id"])
        .filter(|id| !id.is_empty())
        .ok_or_else(not_found)?;
    let thread = crate::server::shared::studio_threads::thread_get(db, id.to_string())
        .await
        .map_err(|_| not_found())?;
    if is_under(&thread.folder_path, target) {
        Ok(())
    } else {
        Err(not_found())
    }
}

/// The one store scope a share may install into: `project:<shared id>`, on
/// a project-scoped share, for the Claude engine.
fn install_scope_check(share: &ShareCtx, args: &Value) -> Result<(), AccessError> {
    if share.artifact_path.is_some() {
        return Err(forbidden(
            "an artifact share can't install into the project",
        ));
    }
    if str_arg(args, &["scope"]) != Some(format!("project:{}", share.project_id).as_str()) {
        return Err(forbidden(
            "a share installs into the shared project's scope only",
        ));
    }
    if str_arg(args, &["engine"]) != Some("claude") {
        return Err(forbidden(
            "a share installs for the Claude engine only (other engines keep user-level files)",
        ));
    }
    Ok(())
}

/// `claude_read_jsonl` under a share (§4.5.4): the transcript's recorded
/// `cwd` must lie under the share, else `not_found`.
async fn transcript_check(
    state: &crate::server::AppState,
    args: &Value,
    target: &Path,
) -> Result<(), AccessError> {
    use crate::server::shared::claude_sessions;
    let not_found = || AccessError::new(Code::NotFound, "no such session in the shared project");
    let session_id = str_arg(args, &["sessionId", "session_id"])
        .ok_or_else(not_found)?
        .to_string();
    let home = state.home.clone().ok_or_else(not_found)?;
    let root = claude_sessions::projects_root_in(&home);
    let events =
        tokio::task::spawn_blocking(move || claude_sessions::read_session(&root, &session_id))
            .await
            .map_err(AccessError::internal)?
            .map_err(|_| not_found())?;
    let events = serde_json::to_value(events).map_err(AccessError::internal)?;
    let cwd = events.as_array().and_then(|a| {
        a.iter()
            .find_map(|e| e.get("cwd").and_then(Value::as_str).map(str::to_string))
    });
    match cwd {
        Some(c) if is_under(&c, target) => Ok(()),
        _ => Err(not_found()),
    }
}

/// `comment_create` under a share: the artifact must be inside the share,
/// and `author_principal_id` is the member (`X-Ikenga-Share-Principal`).
async fn comment_create(
    state: &crate::server::AppState,
    ctx: &AccessCtx,
    share: &ShareCtx,
    args: &Value,
    target: &Path,
) -> Result<PreHook, AccessError> {
    let path = str_arg(args, &["artifactPath", "artifact_path"]).unwrap_or_default();
    if !is_under(path, target) {
        return Err(forbidden(
            "the comment's artifact is outside the shared project",
        ));
    }
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::Internal, "no project store"))?;
    let text = |n: &[&str]| str_arg(args, n).map(str::to_string);
    let num = |n: &[&str]| n.iter().find_map(|k| args.get(*k).and_then(Value::as_f64));
    // A member can't attach a screenshot path: it would name a file the
    // pre-hook never confined.
    let author = share
        .member_principal_id
        .clone()
        .unwrap_or_else(|| ctx.principal_id.to_string());
    let c = crate::server::shared::comments::create_as(
        db,
        Some(author),
        path.to_string(),
        text(&["selector"]).unwrap_or_default(),
        text(&["text"]).unwrap_or_default(),
        None,
        num(&["positionX", "position_x"]),
        num(&["positionY", "position_y"]),
    )
    .await
    .map_err(|e| AccessError::new(Code::InvalidRequest, e))?;
    Ok(PreHook::Answered(RpcResponse::success(c)))
}

/// `comment_set_status` / `comment_delete` (`own = true`) and
/// `comment_record_routing` under a share: the row must be inside the share,
/// and a non-Owner may change only their own rows (§4.5.4; the comparison is
/// narrowing only — it can refuse, never grant).
async fn comment_owned(
    state: &crate::server::AppState,
    share: &ShareCtx,
    args: &Value,
    target: &Path,
    own: bool,
) -> Result<(), AccessError> {
    let not_found = || AccessError::new(Code::NotFound, "no such comment");
    let id = args
        .get("id")
        .and_then(Value::as_i64)
        .ok_or_else(not_found)?;
    let db = state.pa_db.as_ref().ok_or_else(not_found)?;
    let (path, author) = crate::server::shared::comments::path_and_author(db, id)
        .await
        .map_err(AccessError::internal)?
        .ok_or_else(not_found)?;
    if !is_under(&path, target) {
        return Err(not_found());
    }
    if own && (author.is_none() || author != share.member_principal_id) {
        return Err(forbidden("you can change only your own comments"));
    }
    Ok(())
}

/// The shared project's unresolved `permission` rows, unread (§5.7).
async fn unread_count(
    state: &crate::server::AppState,
    project_id: &str,
) -> Result<PreHook, AccessError> {
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::Internal, "no project store"))?;
    let pool = db
        .ensure_reader_pool()
        .await
        .map_err(AccessError::internal)?;
    let (unread, pending): (i64, i64) = sqlx::query_as(
        "SELECT \
           COALESCE(SUM(CASE WHEN read_at IS NULL AND resolved_at IS NULL THEN 1 ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END), 0) \
         FROM shell_notifications WHERE kind = 'permission' AND project_id = ? \
           AND COALESCE(dedupe_key, '') NOT LIKE 'permission:terminal:%'",
    )
    .bind(project_id)
    .fetch_one(&pool)
    .await
    .map_err(AccessError::internal)?;
    let mut by_kind = serde_json::Map::new();
    if unread > 0 {
        by_kind.insert("permission".into(), json!(unread));
    }
    Ok(PreHook::Answered(RpcResponse::success(json!({
        "total": unread,
        "byKind": by_kind,
        "pendingPermissions": pending,
        // A share sees only permission rows, so these are all that wait.
        "needsYou": pending,
    }))))
}

async fn snapshot_permission_ids(
    state: &crate::server::AppState,
    project_id: &str,
) -> Result<(), AccessError> {
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::Internal, "no project store"))?;
    let pool = db
        .ensure_reader_pool()
        .await
        .map_err(AccessError::internal)?;
    let ids: Vec<i64> = sqlx::query_scalar(
        // Not a prompt in one of the Owner's terminals: only the Owner can answer it.
        "SELECT id FROM shell_notifications WHERE kind = 'permission' AND project_id = ? \
           AND COALESCE(dedupe_key, '') NOT LIKE 'permission:terminal:%'",
    )
    .bind(project_id)
    .fetch_all(&pool)
    .await
    .map_err(AccessError::internal)?;
    PERMISSION_IDS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(project_id.to_string(), ids.into_iter().collect());
    Ok(())
}

// ─── child: the post-hook filter ────────────────────────────────────────────

/// Row fields that carry a row's working directory / path.
const PATH_FIELDS: &[&str] = &[
    "cwd",
    "projectDir",
    "project_dir",
    "projectPath",
    "project_path",
    "folderPath",
    "folder_path",
    "artifactPath",
    "artifact_path",
    "rootPath",
    "root_path",
];

/// Whether a link path (a dependent: a symlink into the store) sits under
/// `base`. The link itself is not followed — its parent is canonicalized.
fn link_under(path: &str, base: &Path) -> bool {
    let p = Path::new(path);
    if !p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) => parent
            .canonicalize()
            .unwrap_or_else(|_| parent.to_path_buf())
            .join(name)
            .starts_with(base),
        _ => false,
    }
}

fn row_under(row: &Value, base: &Path) -> bool {
    PATH_FIELDS.iter().any(|f| {
        row.get(*f)
            .and_then(Value::as_str)
            .is_some_and(|p| is_under(p, base))
    })
}

/// Whether a `cost*` / `*_cost*` / `*Cost*` / `usage` key (§4.5.4, P-36).
pub fn is_cost_key(k: &str) -> bool {
    k.starts_with("cost") || k.contains("_cost") || k.contains("Cost") || k == "usage"
}

/// Remove every cost key, recursively (a Reviewer share: "No cost figures").
pub fn strip_costs(v: &mut Value) {
    match v {
        Value::Object(map) => {
            map.retain(|k, _| !is_cost_key(k));
            for child in map.values_mut() {
                strip_costs(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(strip_costs),
        _ => {}
    }
}

/// Whether `cmd` is a `sessions`-cap read whose result a Reviewer share
/// gets without cost fields.
fn is_session_read(cmd: &str) -> bool {
    ["chi_", "claude_", "session_", "studio_", "agent_ops_"]
        .iter()
        .any(|p| cmd.starts_with(p))
}

/// The share-mode post-hook (§4.5.4 table): list results narrowed to the
/// shared project, single rows outside it dropped (`null`), and for a
/// Reviewer every cost field removed. Without a resolved root every list is
/// emptied (fail closed).
pub fn filter(_ctx: &AccessCtx, share: &ShareCtx, cmd: &str, data: &mut Value) {
    let base = cached_root(&share.project_id).and_then(|r| share_target(share, &r).ok());
    let keep = |row: &Value| base.as_deref().is_some_and(|b| row_under(row, b));
    match cmd {
        "project_list" => retain(data, |row| {
            row.get("id").and_then(Value::as_str) == Some(share.project_id.as_str())
        }),
        "notifications_list" => {
            let ids = PERMISSION_IDS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&share.project_id)
                .cloned()
                .unwrap_or_default();
            retain(data, |row| {
                row.get("kind").and_then(Value::as_str) == Some("permission")
                    && row
                        .get("id")
                        .and_then(Value::as_i64)
                        .is_some_and(|id| ids.contains(&id))
                    && row
                        .get("projectId")
                        .and_then(Value::as_str)
                        .map_or(true, |p| p == share.project_id)
            })
        }
        "chi_list"
        | "session_list"
        | "studio_thread_list_recent"
        | "comment_list" => retain(data, keep),
        "session_search" => {
            for key in ["titles", "found"] {
                if let Some(rows) = data.get_mut(key) {
                    retain(rows, &keep);
                }
            }
        }
        "comment_get" | "chi_status" | "session_get" | "session_events" | "studio_thread_get" => {
            if !keep(data) {
                *data = Value::Null;
            }
        }
        // Review WP76-R2: the Owner's other scopes and paths stay hidden.
        "claude_store_list" => {
            let shared = format!("project:{}", share.project_id);
            if let Value::Array(rows) = data {
                for row in rows.iter_mut() {
                    if let Some(Value::Array(scopes)) = row.get_mut("enabledIn") {
                        scopes.retain(|s| s.as_str() == Some(shared.as_str()));
                    }
                }
            }
        }
        "oba_dependents" => {
            if let Value::Array(paths) = data {
                paths.retain(|p| {
                    p.as_str()
                        .zip(base.as_deref())
                        .is_some_and(|(p, b)| link_under(p, b))
                });
            }
        }
        _ => {}
    }
    if share.role == Some(Role::Reviewer) && is_session_read(cmd) {
        strip_costs(data);
    }
}

/// Keep the array entries `keep` admits (a list arm's `data` is an array,
/// or an object holding one under a list-ish key).
fn retain(data: &mut Value, keep: impl Fn(&Value) -> bool) {
    match data {
        Value::Array(rows) => rows.retain(|r| keep(r)),
        Value::Object(map) => {
            for key in [
                "items",
                "rows",
                "sessions",
                "threads",
                "runs",
                "notifications",
            ] {
                if let Some(Value::Array(rows)) = map.get_mut(key) {
                    rows.retain(|r| keep(r));
                }
            }
        }
        _ => {}
    }
}

// ─── child: WS hooks ────────────────────────────────────────────────────────

fn share_base(share: &ShareCtx, file_ok: bool) -> Result<PathBuf, AccessError> {
    let root = cached_root(&share.project_id).ok_or_else(|| {
        forbidden("the shared project isn't resolved on this server yet — reopen it")
    })?;
    if file_ok {
        share_target(share, &root)
    } else {
        share_dir(share, &root)
    }
}

/// `/ws/chat` `Prompt { cwd }` under a share (§4.5.4, A-36): no `cwd` runs
/// at the share's directory; a `cwd` under it runs there (canonical); any
/// other is refused. Own-workspace requests pass `cwd` through unchanged.
pub fn chat_cwd(ctx: &AccessCtx, cwd: Option<String>) -> Result<Option<String>, AccessError> {
    let Some(share) = &ctx.share else {
        return Ok(cwd);
    };
    // Review WP76-R9: an artifact share confines to one file, and a run
    // can't be confined to a file — its cwd would hold every sibling.
    if share.artifact_path.is_some() {
        return Err(forbidden(
            "an artifact share can't start runs — ask for project access",
        ));
    }
    let base = share_base(share, false)?;
    match cwd {
        None => Ok(Some(base.to_string_lossy().into_owned())),
        Some(c) => {
            let canonical = Path::new(&c)
                .canonicalize()
                .map_err(|_| forbidden("the run's directory is outside the shared project"))?;
            if canonical.starts_with(&base) {
                Ok(Some(canonical.to_string_lossy().into_owned()))
            } else {
                Err(forbidden(
                    "the run's directory is outside the shared project",
                ))
            }
        }
    }
}

/// `/ws/chat` outbound events under a share (§4.5.4 "chat usage/cost events
/// dropped" for a Reviewer; review WP76-R5). Returns whether to send the
/// event. A file outside the shared project is not shown, and an attachment's
/// `path` becomes its name: a member reads it by id, and where the Owner's
/// server keeps it is not theirs to know. For a Reviewer share, `usage` updates are dropped and every cost
/// key is stripped from the rest. Own workspace and other roles: unchanged.
/// WP-75 wires it at the `chat_ws` send site (§10.4 hand-off).
pub fn chat_event(ctx: &AccessCtx, event: &mut Value) -> bool {
    let Some(share) = &ctx.share else {
        return true;
    };
    if event["type"] == "file" {
        let inside = share_base(share, true).is_ok_and(|base| {
            event["path"]
                .as_str()
                .is_some_and(|path| is_under(path, &base))
        });
        if !inside {
            return false;
        }
    }
    for list in ["content", "attachments"] {
        let blocks = event.get_mut(list).and_then(Value::as_array_mut);
        for block in blocks.into_iter().flatten() {
            if block["type"] == "attachment" {
                block["path"] = block["name"].clone();
            }
        }
    }
    if share.role != Some(Role::Reviewer) {
        return true;
    }
    let update = event.pointer("/params/update").unwrap_or(&*event);
    let tag = ["sessionUpdate", "kind", "type"]
        .iter()
        .find_map(|k| update.get(*k).and_then(Value::as_str));
    if tag.is_some_and(|t| t == "usage_update" || t == "usage" || t.contains("cost")) {
        return false;
    }
    strip_costs(event);
    true
}

/// Share-originated runs get no Ikenga vault env (§4.5.1, N-10): returns
/// whether the run may receive vault injection. The daemon's chat engines
/// inject none today (the `/ws/chat` hook logs the refusal), and
/// `secrets_env`'s `IKENGA_SECRET_*` values are RPC-only — `pty`'s
/// host-only filter keeps them out of every child process.
pub fn run_env(ctx: &AccessCtx) -> bool {
    ctx.share.is_none()
}

/// `/ws/fs` watch roots under a share (A-36): the root must resolve inside
/// the share (the project tree, or exactly the shared artifact). Own
/// workspace: unchanged.
pub fn fs_watch_root(ctx: &AccessCtx, root: &str) -> Result<(), AccessError> {
    let Some(share) = &ctx.share else {
        return Ok(());
    };
    let base = share_base(share, true)?;
    let canonical = Path::new(root)
        .canonicalize()
        .map_err(|_| forbidden("the watch root is outside the shared project"))?;
    let admitted = if base.is_file() {
        canonical == base
    } else {
        canonical.starts_with(&base)
    };
    if admitted {
        Ok(())
    } else {
        Err(forbidden("the watch root is outside the shared project"))
    }
}

// ─── child: the internal arms ───────────────────────────────────────────────

/// The two `internal` arms (§9.1), served with the child's `AppState` (the
/// `rpc_handler` pre-hook answers them; the arm's class was already
/// checked: broker → child only). `None` for any other command.
pub async fn internal(
    state: &crate::server::AppState,
    ctx: &AccessCtx,
    cmd: &str,
    args: &Value,
) -> Option<RpcResponse> {
    let r = match cmd {
        "share_project_info" => internal_project_info(state, args).await,
        "notifications_record_access" => internal_record_access(state, ctx, args).await,
        #[cfg(target_os = "linux")]
        _ => super::handover_child::answer(state, cmd, args).await?,
        #[cfg(not(target_os = "linux"))]
        _ => return None,
    };
    Some(match r {
        Ok(v) => RpcResponse::success(v),
        Err(e) => super::rpc::error_response(&e),
    })
}

/// Why a project with no folder can't be shared (gap audit 2026-10-06 rank
/// 2). §4.5.4 confines every share request to the project root
/// (`PathGuard::narrowed_to(project_root | artifact_path)`), so a project
/// with no root — the built-in Default, whose row is seeded with
/// `root_path NULL` — has nothing to confine a member to. Widening it to the
/// Owner's home would hand members the Owner's dotfiles and engine logins,
/// which §4.4 / N-10 keep out of every share. The Members tab disables
/// "Share kola" on such a project with the same reason.
pub const NO_FOLDER_TO_SHARE: &str =
    "this project has no folder, so it can't be shared. Open a folder as a project and share that";

/// `share_project_info {projectId}` → `{root, name}`; unknown → `not_found`.
///
/// An active project that exists but has no folder is `invalid_request`
/// ([`NO_FOLDER_TO_SHARE`]) rather than `not_found`, so the Owner who tries
/// to invite to it (the Default project, most often) learns why. This arm
/// is `internal`: only the broker calls it (§4.5.3), on behalf of the Owner
/// or one of the project's Operators, who already know the project exists —
/// it is no existence oracle. The share pre-hook's own [`resolve_root`]
/// keeps answering a uniform `not_found`.
async fn internal_project_info(
    state: &crate::server::AppState,
    args: &Value,
) -> Result<Value, AccessError> {
    let project_id = str_arg(args, &["projectId", "project_id"])
        .filter(|p| !p.is_empty())
        .ok_or_else(|| AccessError::new(Code::InvalidRequest, "`projectId` is required"))?;
    match resolve_root(state, project_id).await {
        Ok(r) => Ok(json!({ "root": r.root.to_string_lossy(), "name": r.name })),
        Err(e) if e.code == Code::NotFound && is_rootless(state, project_id).await => {
            Err(AccessError::new(Code::InvalidRequest, NO_FOLDER_TO_SHARE))
        }
        Err(e) => Err(e),
    }
}

/// Whether `project_id` is an active project row whose `root_path` is unset
/// or blank. Any failure to answer reads as "no" (the caller then keeps its
/// `not_found`).
async fn is_rootless(state: &crate::server::AppState, project_id: &str) -> bool {
    let Some(db) = state.pa_db.as_ref() else {
        return false;
    };
    let Ok(pool) = db.ensure_reader_pool().await else {
        return false;
    };
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT root_path FROM projects WHERE id = ? AND archived_at IS NULL")
            .bind(project_id)
            .fetch_optional(&pool)
            .await
            .unwrap_or(None);
    match row {
        Some((None,)) => true,
        Some((Some(root),)) => root.trim().is_empty(),
        None => false,
    }
}

/// Where a first-open notification goes: the Links panel (WP-17), which sits
/// in the Profile tab of Settings → People.
pub const LINKS_PANEL_ROUTE: &str = "/settings/profile";

/// `notifications_record_access {kind:'invite'|'link', title, body}` → `{id}`:
/// the first `invite` producer (§7.3). `kind: "link"` (box-files WP-18, §8.3)
/// is the first-open notice of an outside link: it records the same
/// `invite` notification kind (O-5: no new kind, so no mute or FE change)
/// and its action opens the Links panel.
async fn internal_record_access(
    state: &crate::server::AppState,
    _ctx: &AccessCtx,
    args: &Value,
) -> Result<Value, AccessError> {
    use crate::server::shared::notifications::{
        record, Coalesce, NewNotification, NotificationKind,
    };
    let route = match str_arg(args, &["kind"]) {
        Some("invite") => "/settings/members",
        Some("link") => LINKS_PANEL_ROUTE,
        _ => {
            return Err(AccessError::new(
                Code::InvalidRequest,
                "kind must be `invite` or `link`",
            ))
        }
    };
    let title = str_arg(args, &["title"])
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| AccessError::new(Code::InvalidRequest, "`title` is required"))?;
    let clamp = |s: &str| s.chars().take(200).collect::<String>();
    let db = state
        .pa_db
        .as_ref()
        .ok_or_else(|| AccessError::new(Code::Internal, "no project store"))?;
    let pool = db.ensure_pool().await.map_err(AccessError::internal)?;
    let out = record(
        &pool,
        NewNotification {
            kind: NotificationKind::Invite,
            title: clamp(title),
            body: str_arg(args, &["body"]).map(clamp),
            action: Some(json!({ "type": "route", "to": route })),
            source: "access".into(),
            dedupe_key: None,
            coalesce: Coalesce::Never,
        },
    )
    .await
    .map_err(AccessError::internal)?;
    Ok(json!({ "id": out.notification().map(|n| n.id) }))
}

/// `share_project_info` reached through `access::rpc::dispatch` (no
/// `AppState`): the `rpc_handler` pre-hook serves it ([`internal`]), so
/// this path only answers a caller that bypassed it.
pub fn project_info(_ctx: &AccessCtx, _args: &Value) -> Result<Value, AccessError> {
    Err(AccessError::new(
        Code::Internal,
        "share_project_info is served by the rpc pre-hook",
    ))
}

/// `notifications_record_access` reached without an `AppState`: see
/// [`project_info`].
pub fn record_access(_ctx: &AccessCtx, _args: &Value) -> Result<Value, AccessError> {
    Err(AccessError::new(
        Code::Internal,
        "notifications_record_access is served by the rpc pre-hook",
    ))
}

/// How long a cached root is trusted without a refresh is unbounded: every
/// share RPC re-resolves it. Exposed for tests.
#[cfg(test)]
pub(crate) fn forget_root(project_id: &str) {
    ROOTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(project_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_headers_parse_and_absent_means_none() {
        assert!(from_child_headers(&HeaderMap::new()).is_none());
        let mut h = HeaderMap::new();
        for (k, v) in [
            ("x-ikenga-principal", "owner"),
            ("x-ikenga-share-project", "royalti-co"),
            ("x-ikenga-share-principal", "ada"),
            ("x-ikenga-share-device", "-"),
            ("x-ikenga-share-role", "reviewer"),
            ("x-ikenga-share-policy", "owner-approval"),
        ] {
            h.insert(k, v.parse().unwrap());
        }
        let s = from_child_headers(&h).unwrap();
        assert_eq!(s.project_key, "owner/royalti-co");
        assert_eq!(s.member_device_id, None);
        assert_eq!(s.role, Some(Role::Reviewer));
        assert!(s.owner_approval);
        assert!(s.artifact_path.is_none());
    }

    /// The broker's headers parse back into the same share (§4.5.3).
    #[test]
    fn to_child_headers_round_trips() {
        let share = ShareCtx {
            project_key: "owner/royalti-co".into(),
            project_id: "royalti-co".into(),
            member_principal_id: Some("ada".into()),
            member_device_id: None,
            role: Some(Role::Guest),
            artifact_path: Some("docs/brief.md".into()),
            owner_approval: false,
        };
        let mut h = HeaderMap::new();
        h.insert("x-ikenga-principal", "owner".parse().unwrap());
        for (k, v) in to_child_headers(&share) {
            h.insert(k, v.parse().unwrap());
        }
        assert_eq!(from_child_headers(&h), Some(share));
        assert!(any_share_header(&h));
    }

    #[test]
    fn a_share_is_selected_by_header_or_query() {
        let parts = |uri: &str, header: Option<&str>| {
            let mut b = axum::http::Request::builder().uri(uri);
            if let Some(v) = header {
                b = b.header("x-ikenga-share", v);
            }
            b.body(()).unwrap().into_parts().0
        };
        assert_eq!(selected(&parts("/api/rpc", None)), None);
        assert_eq!(
            selected(&parts("/api/rpc", Some("o/p"))).as_deref(),
            Some("o/p")
        );
        assert_eq!(
            selected(&parts("/ws/chat/x?cols=1&share=o%2Fp", None)).as_deref(),
            Some("o/p")
        );
        assert_eq!(selected(&parts("/ws/chat/x?share=", None)), None);
    }

    #[test]
    fn artifact_paths_are_normalized_relative_paths() {
        assert_eq!(
            normalize_artifact_path("./plans//board.html").unwrap(),
            "plans/board.html"
        );
        for bad in ["", "/etc/passwd", "../x", "a/../../b", "a\\b", "."] {
            assert!(normalize_artifact_path(bad).is_err(), "{bad:?}");
        }
        let owner = PrincipalId::new_v7();
        assert_eq!(
            split_project_key(&format!("{owner}/royalti-co")),
            Some((owner, "royalti-co".into()))
        );
        for bad in ["o/p", "x", &format!("{owner}/"), &format!("{owner}/a/b")] {
            assert!(split_project_key(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn reviewer_reads_lose_every_cost_field() {
        let mut v = json!({"runs": [{"id": 1, "costUsd": 1.2, "total_cost_usd": 3,
            "usage": {"in": 1}, "brief": "x", "nested": {"cost": 2, "ok": true}}]});
        strip_costs(&mut v);
        assert_eq!(
            v,
            json!({"runs": [{"id": 1, "brief": "x", "nested": {"ok": true}}]})
        );
    }

    fn share_ctx(project_id: &str, role: Role, artifact: Option<&str>) -> AccessCtx {
        AccessCtx {
            principal_id: PrincipalId::new_v7(),
            via: super::super::Via::Relayed,
            device_id: None,
            tier: super::super::Tier::View,
            share: Some(ShareCtx {
                project_key: format!("o/{project_id}"),
                project_id: project_id.into(),
                member_principal_id: Some("m".into()),
                member_device_id: None,
                role: Some(role),
                artifact_path: artifact.map(str::to_string),
                owner_approval: true,
            }),
            share_headers: true,
            caps: super::super::CapSet::ALL,
            admin_strength: false,
            is_admin: false,
            meta: Default::default(),
        }
    }

    /// A-36: under a share, `/ws/chat` cwds and `/ws/fs` watch roots outside
    /// the share are refused; an unresolved share fails closed.
    #[test]
    fn ws_hooks_confine_to_the_share() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let project = root.join("proj");
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::write(project.join("docs/brief.md"), "x").unwrap();
        std::fs::create_dir_all(root.join("other")).unwrap();
        let id = format!("ws-hooks-{}", PrincipalId::new_v7());
        let ctx = share_ctx(&id, Role::Operator, None);
        assert_eq!(
            chat_cwd(&ctx, None).unwrap_err().code,
            Code::Forbidden,
            "unresolved: fail closed"
        );
        remember_root(
            &id,
            &ShareRoot {
                root: project.clone(),
                name: "P".into(),
            },
        );
        let s = |p: &Path| p.to_string_lossy().into_owned();
        assert_eq!(chat_cwd(&ctx, None).unwrap(), Some(s(&project)));
        assert_eq!(
            chat_cwd(&ctx, Some(s(&project.join("docs")))).unwrap(),
            Some(s(&project.join("docs")))
        );
        assert!(chat_cwd(&ctx, Some(s(&root.join("other")))).is_err());
        assert!(chat_cwd(&ctx, Some(format!("{}/../other", s(&project)))).is_err());
        assert!(fs_watch_root(&ctx, &s(&project.join("docs"))).is_ok());
        assert!(fs_watch_root(&ctx, &s(&root.join("other"))).is_err());

        let guest = share_ctx(&id, Role::Guest, Some("docs/brief.md"));
        assert!(fs_watch_root(&guest, &s(&project.join("docs/brief.md"))).is_ok());
        assert!(fs_watch_root(&guest, &s(&project.join("docs"))).is_err());
        // WP76-R9: a run can't be confined to one file — refused.
        assert_eq!(chat_cwd(&guest, None).unwrap_err().code, Code::Forbidden);
        let artifact_operator = share_ctx(&id, Role::Operator, Some("docs/brief.md"));
        assert!(chat_cwd(&artifact_operator, Some(s(&project.join("docs")))).is_err());
        assert!(
            !run_env(&ctx),
            "N-10: no vault env in share-originated runs"
        );
        forget_root(&id);

        let own = AccessCtx { share: None, ..ctx };
        assert_eq!(
            chat_cwd(&own, Some("/anywhere".into())).unwrap(),
            Some("/anywhere".into())
        );
        assert!(fs_watch_root(&own, "/anywhere").is_ok());
        assert!(run_env(&own));
    }

    /// WP76-R1: the arms keyed by a studio thread id are confined by the
    /// thread's folder — a thread outside the share is `not_found`.
    #[tokio::test]
    async fn studio_threads_outside_the_share_are_not_found() {
        use crate::server::shared::studio_threads;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let project = root.join("proj");
        std::fs::create_dir_all(project.join("deck")).unwrap();
        std::fs::create_dir_all(root.join("other")).unwrap();
        let db = crate::db::PaDb::new(root.join("ikenga.db"));
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let inside = studio_threads::thread_get_or_create(&db, s(&project.join("deck")))
            .await
            .unwrap();
        let outside = studio_threads::thread_get_or_create(&db, s(&root.join("other")))
            .await
            .unwrap();
        thread_in_share(&db, &json!({ "threadId": inside.id }), &project)
            .await
            .unwrap();
        for args in [
            json!({ "threadId": outside.id }),
            json!({ "thread_id": outside.id }),
            json!({ "threadId": "no-such-thread" }),
            json!({}),
        ] {
            assert_eq!(
                thread_in_share(&db, &args, &project)
                    .await
                    .unwrap_err()
                    .code,
                Code::NotFound,
                "{args}"
            );
        }
    }

    /// WP76-R2: under a share `install` reaches `project:<shared>` for the
    /// Claude engine only; the store listing hides the Owner's other scopes
    /// and dependents outside the share.
    #[test]
    fn install_under_a_share_stays_in_the_shared_scope() {
        let ctx = share_ctx("royalti-co", Role::Operator, None);
        let share = ctx.share.clone().unwrap();
        let ok = json!({"engine": "claude", "kind": "skill", "name": "x", "scope": "project:royalti-co"});
        install_scope_check(&share, &ok).unwrap();
        for scope in ["workspace", "project:other", "project:royalti-co/../x", ""] {
            let args = json!({"engine": "claude", "kind": "hook", "name": "x", "scope": scope});
            assert_eq!(
                install_scope_check(&share, &args).unwrap_err().code,
                Code::Forbidden,
                "{scope}"
            );
        }
        let codex =
            json!({"engine": "codex", "kind": "mcp", "name": "x", "scope": "project:royalti-co"});
        assert!(install_scope_check(&share, &codex).is_err());
        let artifact = share_ctx("royalti-co", Role::Operator, Some("a.md"));
        assert!(install_scope_check(artifact.share.as_ref().unwrap(), &ok).is_err());

        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().canonicalize().unwrap().join("proj");
        std::fs::create_dir_all(project.join(".claude/skills")).unwrap();
        let id = format!("store-{}", PrincipalId::new_v7());
        remember_root(
            &id,
            &ShareRoot {
                root: project.clone(),
                name: "P".into(),
            },
        );
        let ctx = share_ctx(&id, Role::Operator, None);
        let share = ctx.share.clone().unwrap();
        let mut list = json!([
            {"name": "x", "enabledIn": ["workspace", format!("project:{id}"), "project:other"]},
            {"name": "y", "enabledIn": ["workspace"]}
        ]);
        filter(&ctx, &share, "claude_store_list", &mut list);
        assert_eq!(list[0]["enabledIn"], json!([format!("project:{id}")]));
        assert_eq!(list[1]["enabledIn"], json!([]));
        // A dependent is a symlink into the store: judged by where the link
        // sits, not where it points.
        let store = tmp.path().join("store-skill");
        std::fs::create_dir_all(&store).unwrap();
        let link = project.join(".claude/skills/x");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&store, &link).unwrap();
        let mut deps = json!([
            link.to_string_lossy(),
            "/home/owner/.claude/skills/x",
            "/elsewhere/proj/.claude/skills/x"
        ]);
        filter(&ctx, &share, "oba_dependents", &mut deps);
        assert_eq!(deps, json!([link.to_string_lossy()]));
        forget_root(&id);
    }

    /// WP76-R5: a Reviewer share's chat socket loses usage updates and cost
    /// keys; other roles and your own workspace are unchanged.
    #[test]
    fn reviewer_chat_events_lose_usage_and_cost() {
        let reviewer = share_ctx("p", Role::Reviewer, None);
        let envelope = |update: Value| {
            json!({"jsonrpc": "2.0", "method": "session/update",
                   "params": {"thread_id": "t", "update": update}})
        };
        let mut usage = envelope(json!({"sessionUpdate": "usage_update", "used": 10}));
        assert!(!chat_event(&reviewer, &mut usage));
        let mut done = envelope(json!({"kind": "done", "usage": {"in": 1},
            "totalCostUsd": 0.2, "stopReason": "end_turn"}));
        assert!(chat_event(&reviewer, &mut done));
        assert_eq!(
            done["params"]["update"],
            json!({"kind": "done", "stopReason": "end_turn"})
        );
        let mut text = envelope(json!({"sessionUpdate": "agent_message_chunk", "content": "hi"}));
        let before = text.clone();
        assert!(chat_event(&reviewer, &mut text));
        assert_eq!(text, before);
        let operator = share_ctx("p", Role::Operator, None);
        let mut usage = envelope(json!({"sessionUpdate": "usage_update"}));
        assert!(chat_event(&operator, &mut usage));
        let own = AccessCtx {
            share: None,
            ..reviewer
        };
        let mut usage = envelope(json!({"sessionUpdate": "usage_update"}));
        assert!(chat_event(&own, &mut usage));
    }

    /// §4.2: an artifact symlinked out of the project is `not_found`.
    #[cfg(unix)]
    #[test]
    fn a_shared_artifact_cannot_escape_through_a_symlink() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let project = root.join("proj");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(root.join("outside.md"), "x").unwrap();
        std::os::unix::fs::symlink(root.join("outside.md"), project.join("link.md")).unwrap();
        let r = ShareRoot {
            root: project.clone(),
            name: "P".into(),
        };
        let ctx = share_ctx("p", Role::Guest, Some("link.md"));
        assert_eq!(
            share_target(ctx.share.as_ref().unwrap(), &r)
                .unwrap_err()
                .code,
            Code::NotFound
        );
    }

    #[test]
    fn the_post_filter_keeps_the_shared_project_only() {
        let id = format!("filter-{}", PrincipalId::new_v7());
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().canonicalize().unwrap();
        remember_root(
            &id,
            &ShareRoot {
                root: project.clone(),
                name: "P".into(),
            },
        );
        let ctx = share_ctx(&id, Role::Reviewer, None);
        let share = ctx.share.clone().unwrap();
        let mut list = json!([{"id": id}, {"id": "other"}]);
        filter(&ctx, &share, "project_list", &mut list);
        assert_eq!(list, json!([{"id": id}]));
        let inside = project.join("x").to_string_lossy().into_owned();
        let mut sessions = json!([
            {"sessionId": "a", "projectDir": inside, "costUsd": 1},
            {"sessionId": "b", "projectDir": "/elsewhere"},
            {"sessionId": "c"}
        ]);
        filter(&ctx, &share, "chi_list", &mut sessions);
        assert_eq!(sessions, json!([{"sessionId": "a", "projectDir": inside}]));
        let mut notes = json!([{"id": 7, "kind": "permission"}, {"id": 8, "kind": "update"}]);
        PERMISSION_IDS
            .lock()
            .unwrap()
            .insert(id.clone(), [7].into_iter().collect());
        filter(&ctx, &share, "notifications_list", &mut notes);
        assert_eq!(notes, json!([{"id": 7, "kind": "permission"}]));
        forget_root(&id);
        let mut gone = json!([{"sessionId": "a", "projectDir": inside}]);
        filter(&ctx, &share, "chi_list", &mut gone);
        assert_eq!(gone, json!([]), "no resolved root: fail closed");
    }

    /// A-20: a share request never reaches an owner- or operator-class arm,
    /// whatever its caps — one check per mapped arm.
    #[test]
    fn a_share_never_reaches_owner_or_operator_arms() {
        use super::super::{authorize, rpc_requirements::RPC_REQUIREMENTS, ArmClass};
        let ctx = share_ctx("p", Role::Operator, None);
        let mut checked = 0;
        for (cmd, req) in RPC_REQUIREMENTS {
            if matches!(
                req.class,
                ArmClass::Owner | ArmClass::Operator | ArmClass::Internal
            ) {
                assert!(
                    authorize(&ctx, cmd).is_err(),
                    "{cmd} reached through a share"
                );
                checked += 1;
            }
        }
        assert!(checked > 50, "{checked}");
        assert!(authorize(&ctx, "fs_read").is_ok());
        assert!(authorize(&ctx, "brand_new_unmapped_cmd").is_err());
    }

    /// §4.5.2 against a real `accounts.db`: membership, expiry (403), an
    /// unknown project and a disabled Owner (404), the override-applied row.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_broker_selects_only_active_memberships() {
        use crate::server::operator::{open_accounts, test_support::temp_root, Opener};
        let (_tmp, root) = temp_root();
        let pool = open_accounts(&root, Opener::Broker).await.unwrap();
        let store = super::super::AccessStore::attach_t1(pool.clone())
            .await
            .unwrap();
        let mut ids = Vec::new();
        for (name, uid) in [("ned", 20001), ("ada", 20002)] {
            let id = PrincipalId::new_v7();
            sqlx::query(
                "INSERT INTO accounts (principal_id, username, unix_name, unix_uid, unix_gid, \
                 home, shell, is_admin, session_epoch, adopted, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, '/h', '/bin/sh', 0, 0, 0, 0, 0)",
            )
            .bind(id.to_string())
            .bind(name)
            .bind(format!("ik-{name}"))
            .bind(uid)
            .bind(uid)
            .execute(&pool)
            .await
            .unwrap();
            ids.push(id);
        }
        let (owner, ada) = (ids[0], ids[1]);
        let key = format!("{owner}/royalti-co");
        let now = now_ms();
        assert_eq!(
            select_membership(&pool, &key, ada, None, now)
                .await
                .unwrap_err()
                .code,
            Code::NotFound
        );
        crate::access::members::tests::add(
            &store,
            &key,
            &ada.to_string(),
            "reviewer",
            None,
            Some(now + 60_000),
        )
        .await;
        crate::access::policy::set_cell(
            &store,
            &crate::access::policy::tests::session(owner),
            &key,
            Role::Reviewer,
            super::super::Cap::Dispatch,
            true,
        )
        .await
        .unwrap();
        let s = select_membership(&pool, &key, ada, Some("dev-1"), now)
            .await
            .unwrap();
        assert_eq!(s.owner.id, owner);
        assert_eq!(s.share.role, Some(Role::Reviewer));
        assert_eq!(s.share.member_device_id.as_deref(), Some("dev-1"));
        assert!(s.share.owner_approval, "default on");
        match s.context {
            RoleContext::Share {
                row,
                artifact_scope,
                ..
            } => {
                assert!(row.contains(super::super::Cap::Dispatch) && !artifact_scope);
                assert!(!row.contains(super::super::Cap::Secrets));
            }
            other => panic!("{other:?}"),
        }
        let e = select_membership(&pool, &key, ada, None, now + 120_000)
            .await
            .unwrap_err();
        assert_eq!(e.code, Code::Forbidden);
        assert!(e.message.starts_with("expired"));
        assert_eq!(
            select_membership(&pool, &key, owner, None, now)
                .await
                .unwrap_err()
                .code,
            Code::NotFound,
            "your own project needs no share"
        );
        sqlx::query("UPDATE accounts SET disabled_at = 1 WHERE principal_id = ?")
            .bind(owner.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            select_membership(&pool, &key, ada, None, now)
                .await
                .unwrap_err()
                .code,
            Code::NotFound
        );
    }
}
