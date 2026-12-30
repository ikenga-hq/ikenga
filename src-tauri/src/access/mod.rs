//! G-ACCESS — the access layer (`plans/shell-ux-rearchitecture/drafts/
//! access-schema.md`, FROZEN Round 60): capability vocabulary, principals
//! and credentials on T0 and T1, devices, the audit chain, and the
//! skeleton of every Part B command.
//!
//! WP-74a (this skeleton) owns:
//!
//! * [`caps`] — the one source of truth for caps / tiers / roles / arm
//!   classes (§1), rendered to `src/lib/access/caps.gen.ts` by [`caps_ts`];
//! * [`rpc_requirements`] — route → capability for every `rpc.rs` arm (§1.6),
//!   append-only for arm-adding WPs;
//! * [`ctx`] — [`AccessCtx`], built per request (§2.3);
//! * [`store`] + [`migrations`] — the access store and its `access`
//!   migration set (§2.5, §8.1, §8.2);
//! * [`devices`] + [`sockets`] — device records, the device credential, and
//!   revoke / tier-change immediacy (§3.8–§3.11);
//! * [`audit`] — the hash chain core (§6.1–§6.4);
//! * [`rpc`], [`ws`], [`http`] — the §9.1 arm surface, the WS frame checks
//!   and the public `/access/*` routes, registered skeleton-first (§9.2);
//! * `t1` (Linux) — the fills for WP-20's broker hooks (R-3, R-4, R-5,
//!   R-11).
//!
//! Stub modules later waves fill (§9.2): [`routing`] (WP-75), [`members`],
//! [`invites`], [`policy`], [`share`] (WP-76), and `audit::{list, export,
//! absorb, reseal}` (WP-77).
//!
//! WP-74b adds pairing: [`pairing`] (the registry, the `access_pair_*` arms
//! and the public endpoint bodies), [`spake`] (SPAKE2, key confirmation)
//! and [`fingerprint`] (the 4-word phrase).

pub mod agents;
pub mod ai_key;
pub mod audit;
pub mod caps;
pub mod caps_ts;
pub mod ctx;
pub mod devices;
pub mod file_links;
pub mod fingerprint;
pub mod http;
pub mod invites;
#[cfg(target_os = "linux")]
pub mod handover;
#[cfg(target_os = "linux")]
pub mod handover_child;
#[cfg(target_os = "linux")]
pub mod kept_files;
#[cfg(target_os = "linux")]
pub mod leaving;
pub mod members;
pub mod migrations;
pub mod org;
pub mod overview;
pub mod pairing;
mod passes;
pub mod services;
#[cfg(target_os = "linux")]
pub mod people;
pub mod policy;
pub mod routing;
pub mod rpc;
pub mod rpc_requirements;
pub mod share;
pub mod sockets;
pub mod spake;
pub mod spending;
pub mod store;
#[cfg(test)]
mod t0_tests;
#[cfg(target_os = "linux")]
pub mod t1;
pub mod ws;

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

pub use caps::{ArmClass, Cap, CapSet, Requirement, Role, Tier};
pub use ctx::{AccessCtx, HostIdentity, RequestMeta, ShareCtx, Via};
pub use store::{AccessStore, StoreTier};

use crate::executor::PrincipalId;

/// The closed error-code set (§9.1 "Errors"). RPC `error` strings are
/// `<code>: <message>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    Unauthenticated,
    Forbidden,
    NotFound,
    Conflict,
    Gone,
    Expired,
    Throttled,
    InvalidRequest,
    RoutingRefused,
    OwnerApprovalRequired,
    AnswerInTerminal,
    RequiresT1,
    ServedByBroker,
    AuditUnavailable,
    StoreUnavailable,
    Internal,
    /// Sharing a key with everyone needs a spending limit first.
    LimitNeeded,
    // Why an AI key isn't taken (`ai_key`).
    SubscriptionToken,
    AdminKey,
    NotAKey,
    Refused,
    Unreachable,
}

impl Code {
    pub const fn as_str(self) -> &'static str {
        match self {
            Code::Unauthenticated => "unauthenticated",
            Code::Forbidden => "forbidden",
            Code::NotFound => "not_found",
            Code::Conflict => "conflict",
            Code::Gone => "gone",
            Code::Expired => "expired",
            Code::Throttled => "throttled",
            Code::InvalidRequest => "invalid_request",
            Code::RoutingRefused => "routing_refused",
            Code::OwnerApprovalRequired => "owner_approval_required",
            Code::AnswerInTerminal => "answer_in_terminal",
            Code::RequiresT1 => "requires_t1",
            Code::ServedByBroker => "served_by_broker",
            Code::AuditUnavailable => "audit_unavailable",
            Code::StoreUnavailable => "store_unavailable",
            Code::Internal => "internal",
            Code::LimitNeeded => "limit_needed",
            Code::SubscriptionToken => "subscription_token",
            Code::AdminKey => "admin_key",
            Code::NotAKey => "not_a_key",
            Code::Refused => "refused",
            Code::Unreachable => "unreachable",
        }
    }

    /// The HTTP status a non-RPC endpoint answers with.
    pub fn status(self) -> axum::http::StatusCode {
        use axum::http::StatusCode as S;
        match self {
            Code::Unauthenticated | Code::Expired => S::UNAUTHORIZED,
            Code::Forbidden
            | Code::RoutingRefused
            | Code::OwnerApprovalRequired
            | Code::RequiresT1 => S::FORBIDDEN,
            Code::NotFound | Code::ServedByBroker => S::NOT_FOUND,
            Code::Conflict | Code::AnswerInTerminal | Code::LimitNeeded => S::CONFLICT,
            Code::Gone => S::GONE,
            Code::Throttled => S::TOO_MANY_REQUESTS,
            Code::InvalidRequest
            | Code::SubscriptionToken
            | Code::AdminKey
            | Code::NotAKey
            | Code::Refused => S::BAD_REQUEST,
            Code::Unreachable => S::BAD_GATEWAY,
            Code::AuditUnavailable | Code::StoreUnavailable => S::SERVICE_UNAVAILABLE,
            Code::Internal => S::INTERNAL_SERVER_ERROR,
        }
    }
}

/// An access-layer refusal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessError {
    pub code: Code,
    pub message: String,
}

impl AccessError {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn internal(e: impl std::fmt::Display) -> Self {
        tracing::error!("access: {e}");
        Self::new(
            Code::Internal,
            "the access store failed; see the server log",
        )
    }

    pub fn forbidden_admin() -> Self {
        Self::new(
            Code::Forbidden,
            "needs a password session, the host, or a full device (admin_strength)",
        )
    }

    pub fn missing(caps: CapSet) -> Self {
        Self::new(Code::Forbidden, format!("missing={}", caps.to_header()))
    }

    pub fn class(class: ArmClass) -> Self {
        Self::new(Code::Forbidden, format!("class={class}"))
    }

    /// A §9.2 stub: the arm is registered; its body lands with `wp`.
    pub fn not_implemented(wp: &str) -> Self {
        Self::new(Code::Internal, format!("not implemented ({wp})"))
    }

    pub fn store_unavailable() -> Self {
        Self::new(
            Code::StoreUnavailable,
            "no access store: the daemon runs without --data-dir (or the store failed to open)",
        )
    }
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for AccessError {}

/// The Part B daemon flags the access layer reads (§10.1): every one
/// defaults off or unlimited. Parsed by `ikenga-server`'s clap and carried on
/// `server::T1ServeOptions` beside WP-20's `--insecure-cookie` (reused, R-9:
/// read by every tier).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessOptions {
    /// `--public-url` / `IKENGA_PUBLIC_URL`: the pairing / invite link base
    /// (§3.3 rule 1).
    pub public_url: Option<String>,
    /// `--insecure-cookie`: drop `Secure` from the device cookie too (§3.8).
    pub insecure_cookie: bool,
    /// `--max-accounts N` (P-27): caps every account-creation path. `None`
    /// is unlimited.
    pub max_accounts: Option<u32>,
    /// `--invite-ttl DAYS`: the invite token TTL, 7 by default, at most 30
    /// (P-15).
    pub invite_ttl_days: u32,
    /// `--member-invites-create-accounts` (§4.4, N-11 / DEC-85): off by
    /// default.
    pub member_invites_create_accounts: bool,
    /// `--file-links` / `IKENGA_FILE_LINKS` (box-files WP-15, 06-file-links
    /// §7.1): outside links to one file. Off by default; it gates creating a
    /// link and (WP-16) every `/s/*` answer. T1 only.
    pub file_links: bool,
    /// `--read-only`, a principal child only: its account's access has ended,
    /// and it is here for the people a project was shared with.
    pub read_only: bool,
}

impl Default for AccessOptions {
    fn default() -> Self {
        Self {
            public_url: None,
            insecure_cookie: false,
            max_accounts: None,
            invite_ttl_days: DEFAULT_INVITE_TTL_DAYS,
            member_invites_create_accounts: false,
            file_links: false,
            read_only: false,
        }
    }
}

/// Set by the T1 broker on a call **it** makes to a principal child (an
/// `internal` arm, §9.1 — WP-76's `share_project_info` /
/// `notifications_record_access` callers), never on a relayed request: the
/// proxy strips every client `x-ikenga-*` header and adds only its narrowing
/// set. Without it a per-child-token request is [`Via::Relayed`], which no
/// `internal` arm accepts — fail closed, whatever the relay's caps.
pub const INTERNAL_CALL_HEADER: &str = "x-ikenga-internal-call";

/// Set only by the T1 broker when the principal is an admin (the broker strips
/// every client `x-ikenga-*` header). Lives here, not in `server::broker`,
/// because that module is Linux-only and this one builds on every platform.
pub const ADMIN_HEADER: &str = "x-ikenga-admin";

/// The requesting device's name, percent-encoded, for the child to attribute
/// what it did in a conversation. Set only by the broker, like the rest.
pub const DEVICE_NAME_HEADER: &str = "x-ikenga-device-name";

pub const DEFAULT_INVITE_TTL_DAYS: u32 = 7;
pub const MAX_INVITE_TTL_DAYS: u32 = 30;

/// What keeps the desktop's daemon alive besides PTYs and sockets (§2.5,
/// review M-3): open pairing sessions (WP-74b) and open relay asks (WP-75)
/// each hold one of these while they are pending. The idle watcher in
/// `run_server` adds [`keepalive_count`] to its activity check.
static KEEPALIVE: AtomicUsize = AtomicUsize::new(0);

/// Held while something pending must keep the daemon from idling out.
#[derive(Debug)]
pub struct KeepAlive(());

impl KeepAlive {
    pub fn hold() -> Self {
        KEEPALIVE.fetch_add(1, Ordering::SeqCst);
        KeepAlive(())
    }
}

impl Drop for KeepAlive {
    fn drop(&mut self) {
        KEEPALIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn keepalive_count() -> usize {
    KEEPALIVE.load(Ordering::SeqCst)
}

/// Which single-tenant daemon this is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonMode {
    /// The T0 daemon: opens `<data-dir>/access.db`, owns pairing.
    T0,
    /// A T1 principal child (§1.7, review C-22): no access store, no
    /// synthetic owner, every `access_*` arm → `served_by_broker`, caps only
    /// from `X-Ikenga-Caps`.
    PrincipalChild,
}

/// The T0 daemon's (or a principal child's) access state. Attached to the
/// router through an `Extension` layer, **not** an `AppState` field (X-2).
pub struct DaemonAccess {
    pub mode: DaemonMode,
    store: Option<AccessStore>,
    /// The synthetic owner (§2.1) — or, with no store, an ephemeral id that
    /// names nothing persistent.
    owner: PrincipalId,
    pub host: HostIdentity,
    pub sockets: Arc<sockets::Registry>,
    pub seen: devices::SeenGate,
    pub options: AccessOptions,
    /// Open pairing sessions (§3.1, WP-74b). Only used with a store.
    pub pairing: Arc<pairing::Registry>,
}

impl std::fmt::Debug for DaemonAccess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DaemonAccess")
            .field("mode", &self.mode)
            .field("store", &self.store)
            .finish()
    }
}

impl DaemonAccess {
    fn build(mode: DaemonMode, store: Option<AccessStore>, options: AccessOptions) -> Arc<Self> {
        let owner = store
            .as_ref()
            .and_then(|s| s.meta().owner_principal_id)
            .unwrap_or_else(PrincipalId::new_v7);
        let registry = pairing::Registry::new();
        registry.set_on_awaiting(crate::server::push::pairing_hook());
        if let Some(store) = &store {
            pairing::spawn_sweeper(&registry, store.clone());
        }
        Arc::new(Self {
            mode,
            store,
            owner,
            host: HostIdentity::detect(),
            sockets: sockets::Registry::new(),
            seen: devices::SeenGate::default(),
            options,
            pairing: registry,
        })
    }

    /// The public `/access/pair/*` endpoints' state: T0 with a store only
    /// (a principal child never pairs; no store, no pairing).
    pub fn pairing_host(&self) -> Option<http::PairingHost> {
        if self.mode != DaemonMode::T0 {
            return None;
        }
        self.store.as_ref().map(|store| http::PairingHost {
            registry: self.pairing.clone(),
            store: store.clone(),
            tier: StoreTier::T0,
            insecure_cookie: self.options.insecure_cookie,
        })
    }

    /// T0 boot (§2.5): open, migrate and verify `<data-dir>/access.db`. With
    /// no `--data-dir` — or a store that refuses to open (a newer schema, a
    /// T1 store) — the daemon still serves, but every store-backed access
    /// arm answers `store_unavailable` and pairing is off.
    ///
    /// `pa_db` is `run_server`'s own `<data-dir>/ikenga.db` handle (the one
    /// its router serves): the decide core and the relay share it, so the
    /// daemon keeps one writer pool (review WP75-R9).
    pub async fn boot_t0(
        data_dir: Option<&Path>,
        pa_db: Option<Arc<crate::db::PaDb>>,
        options: AccessOptions,
    ) -> Arc<Self> {
        let host = HostIdentity::detect();
        let store = match data_dir {
            None => None,
            Some(dir) => match AccessStore::open_t0(dir, &host).await {
                Ok(s) => {
                    // WP-75: the decide core and the ask relay over this
                    // daemon's `ikenga.db` and chain (§5.5).
                    if let Some(rt) = Self::daemon_routing(&s, pa_db) {
                        crate::server::shared::notifications::routing::install_daemon(rt);
                    }
                    Some(s)
                }
                Err(e) => {
                    tracing::error!(
                        "access store {} unavailable: {e:#} — pairing is off",
                        AccessStore::t0_path(dir).display()
                    );
                    None
                }
            },
        };
        Self::build(DaemonMode::T0, store, options)
    }

    /// The routing runtime `boot_t0` installs: over exactly the `pa_db`
    /// handle it was given (`run_server`'s), never a second `PaDb` (review
    /// WP75-R9). `None` (routing off) without one.
    fn daemon_routing(
        store: &AccessStore,
        pa_db: Option<Arc<crate::db::PaDb>>,
    ) -> Option<crate::server::shared::notifications::routing::DaemonRouting> {
        match pa_db {
            Some(db) => Some(
                crate::server::shared::notifications::routing::DaemonRouting::new(
                    store.clone(),
                    db,
                ),
            ),
            None => {
                tracing::warn!("no ikenga.db handle: permission routing (the ask relay) is off");
                None
            }
        }
    }

    /// A T1 principal child: never opens or creates `access.db` (A-32).
    pub fn principal_child(options: AccessOptions) -> Arc<Self> {
        Self::build(DaemonMode::PrincipalChild, None, options)
    }

    /// No store (routers built without `run_server`, e.g. tests).
    pub fn unavailable() -> Arc<Self> {
        Self::build(DaemonMode::T0, None, AccessOptions::default())
    }

    #[cfg(test)]
    pub fn with_store(store: AccessStore) -> Arc<Self> {
        Self::build(DaemonMode::T0, Some(store), AccessOptions::default())
    }

    pub fn store(&self) -> Option<&AccessStore> {
        self.store.as_ref()
    }

    pub fn owner(&self) -> PrincipalId {
        self.owner
    }

    /// The T0 operator bearer → synthetic owner, host device, `full` (§2.3).
    /// `approve` only if [`routing::routing_ok`] (§5.1; the host device
    /// satisfies a T0 `this_device` preference).
    pub async fn operator_ctx(&self, meta: RequestMeta) -> AccessCtx {
        let device_id = self.store().and_then(|s| s.meta().host_device_id.clone());
        let routing_ok = routing::routing_ok(self.store(), &self.owner, device_id.as_deref()).await;
        let context = caps::RoleContext::OwnWorkspace;
        AccessCtx {
            principal_id: self.owner,
            via: Via::Operator,
            device_id,
            tier: Tier::Full,
            share: None,
            share_headers: false,
            caps: caps::effective(context, Tier::Full, CapSet::ALL, routing_ok),
            admin_strength: true,
            is_admin: true,
            meta: RequestMeta {
                routing_withheld_approve: ctx::routing_withheld_approve(
                    context,
                    Tier::Full,
                    CapSet::ALL,
                    routing_ok,
                ),
                device_name: Some(self.host.device_name()),
                ..meta
            },
        }
    }

    /// A T0 device grant → the row's principal and tier (§2.3).
    pub async fn device_ctx(&self, row: &devices::DeviceRow, meta: RequestMeta) -> AccessCtx {
        let via = Via::Device {
            device_id: row.device_id.clone(),
        };
        let principal_id = row.principal_id.parse().unwrap_or(self.owner);
        let routing_ok =
            routing::routing_ok(self.store(), &principal_id, Some(&row.device_id)).await;
        AccessCtx {
            principal_id,
            admin_strength: AccessCtx::admin_strength_of(&via, row.tier),
            is_admin: principal_id == self.owner,
            via,
            device_id: Some(row.device_id.clone()),
            tier: row.tier,
            share: None,
            share_headers: false,
            // Own workspace (T0 has one principal): role = Owner, so the
            // tier decides (§1.4), and routing (§5.1) gates `approve`.
            caps: caps::effective(
                caps::RoleContext::OwnWorkspace,
                row.tier,
                CapSet::ALL,
                routing_ok,
            ),
            meta: RequestMeta {
                routing_withheld_approve: ctx::routing_withheld_approve(
                    caps::RoleContext::OwnWorkspace,
                    row.tier,
                    CapSet::ALL,
                    routing_ok,
                ),
                device_name: Some(row.name.clone()),
                ..meta
            },
        }
    }

    /// A per-child-token request on a T1 principal child (§1.7): caps only
    /// from `X-Ikenga-Caps` (absent → none), share headers parsed for
    /// narrowing. `X-Ikenga-Principal` is attribution only. The broker's own
    /// call ([`INTERNAL_CALL_HEADER`], and no caps header — a relay always
    /// carries one) is [`Via::ChildToken`]; anything else is a relayed
    /// principal request, [`Via::Relayed`].
    pub fn child_ctx(&self, headers: &axum::http::HeaderMap, meta: RequestMeta) -> AccessCtx {
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let caps = header("x-ikenga-caps")
            .map(|v| CapSet::parse_header(&v))
            .unwrap_or(CapSet::EMPTY);
        let principal_id = header("x-ikenga-principal")
            .and_then(|v| v.parse().ok())
            .unwrap_or(self.owner);
        let broker_call = header(INTERNAL_CALL_HEADER).as_deref() == Some("1")
            && !headers.contains_key("x-ikenga-caps");
        let is_admin = header(ADMIN_HEADER).as_deref() == Some("1");
        AccessCtx {
            principal_id,
            via: if broker_call {
                Via::ChildToken
            } else {
                Via::Relayed
            },
            device_id: None,
            tier: if caps == CapSet::ALL {
                Tier::Full
            } else {
                Tier::View
            },
            share: share::from_child_headers(headers),
            share_headers: share::any_share_header(headers),
            caps,
            admin_strength: false,
            is_admin,
            meta: RequestMeta {
                device_name: header(DEVICE_NAME_HEADER).map(|n| {
                    percent_encoding::percent_decode_str(&n)
                        .decode_utf8_lossy()
                        .into_owned()
                }),
                owner_off: self.options.read_only,
                ..meta
            },
        }
    }
}

/// §1.6 rules 2–4 for one requirement: the class first, then the caps.
pub fn check(ctx: &AccessCtx, req: Requirement) -> Result<(), AccessError> {
    // An ended account's own requests: there are none any more.
    if ctx.meta.owner_off && ctx.share.is_none() && ctx.via != Via::ChildToken {
        return Err(owner_off());
    }
    match req.class {
        ArmClass::Operator if !ctx.is_operator() => return Err(AccessError::class(req.class)),
        ArmClass::Internal
            if !(ctx.via == Via::ChildToken && ctx.share.is_none() && !ctx.share_headers) =>
        {
            return Err(AccessError::class(req.class))
        }
        ArmClass::Owner if ctx.share.is_some() => return Err(AccessError::class(req.class)),
        _ => {}
    }
    let missing = ctx.caps.missing(req.caps);
    if !missing.is_empty() {
        // §5.1 / A-23 (WP-75): `approve` the tier and role hold but the
        // routing preference removed is `routing_refused`, not `forbidden`.
        if missing == CapSet::of(&[Cap::Approve]) && ctx.meta.routing_withheld_approve {
            return Err(AccessError::new(
                Code::RoutingRefused,
                "permission asks are answered on another device (this device only)",
            ));
        }
        return Err(AccessError::missing(missing));
    }
    Ok(())
}

/// Authorize one RPC `cmd` (§1.7): the same check on the T0 daemon, the T1
/// broker (before proxying) and the T1 child (caps from the header).
pub fn authorize(ctx: &AccessCtx, cmd: &str) -> Result<(), AccessError> {
    if ctx.meta.owner_off && ctx.share.is_some() && !owner_off_allows(cmd) {
        return Err(owner_off());
    }
    check(ctx, rpc_requirements::requirement(cmd))
}

fn owner_off() -> AccessError {
    AccessError::new(
        Code::Forbidden,
        "this project can only be read for now: its owner no longer has access to this server",
    )
}

/// Whether somebody a project is shared with may still call `cmd` once its
/// owner's access has ended (`access::people`): reading, by name. A command
/// that isn't listed is refused, so a new one is closed until somebody has
/// looked at it.
pub fn owner_off_allows(cmd: &str) -> bool {
    // The person's own arms, that a page sends with a project open. What
    // changes the project's people, rules or links is not among them.
    if rpc_requirements::requirement(cmd).class == ArmClass::Access {
        return !OWNER_OFF_CLOSED.contains(&cmd);
    }
    OWNER_OFF_READS.contains(&cmd)
}

const OWNER_OFF_CLOSED: &[&str] = &[
    "access_file_link_admin_revoke",
    "access_file_link_create",
    "access_file_link_revoke",
    "access_invite_issue",
    "access_invite_revoke",
    "access_member_remove",
    "access_member_restore",
    "access_member_set_role",
    "access_people_end",
    "access_people_files",
    "access_people_files_delete",
    "access_people_files_keep",
    "access_people_handover",
    "access_people_handover_cancel",
    "access_people_handover_keep",
    "access_people_handover_look",
    "access_people_handover_start",
    "access_people_leaving",
    "access_people_leaving_add",
    "access_people_leaving_answer",
    "access_people_leaving_remove",
    "access_people_list",
    "access_people_offer_answer",
    "access_people_offers",
    "access_people_restore",
    "access_policy_set_cell",
    "access_policy_set_owner_approval",
];

const OWNER_OFF_READS: &[&str] = &[
    "action_git_branch",
    "actions_read_files",
    "actions_trust_status",
    "atelier_file_read",
    "changes_commit_progress",
    "changes_commits_since",
    "changes_copies",
    "changes_file",
    "changes_history",
    "changes_last_by",
    "changes_show_commit",
    "changes_version",
    "changes_view",
    "chi_list",
    "chi_status",
    "claude_list_sessions",
    "claude_read_jsonl",
    "claude_session_list",
    "claude_store_list",
    "comment_get",
    "comment_list",
    "fs_exists",
    "fs_ignored",
    "fs_kind",
    "fs_list",
    "fs_mime",
    "fs_read",
    "fs_search",
    "fs_search_text",
    "fs_stat",
    "git_status",
    "list_all_skill_actions",
    "list_skill_actions",
    "notifications_list",
    "notifications_unread_count",
    "oba_dependents",
    "oba_missing_requires",
    "pkg_content_html",
    "pkg_content_revoke",
    "pkg_health_scan",
    "pkg_is_trusted_for_elevated",
    "pkg_kernel_status",
    "pkg_preview_manifest",
    "pkg_settings_get",
    "pkg_trust_list",
    "pkg_trust_list_pending",
    "project_artifacts_scan",
    "project_artifacts_walk",
    "project_get_active",
    "project_inventory",
    "project_list",
    "project_skills_list",
    "session_events",
    "session_get",
    "session_list",
    "session_search",
    "settings_get",
    "settings_read_file",
    "studio_message_list",
    "studio_thread_get",
    "studio_thread_list_recent",
    "viewer_serve",
    "viewer_stop",
];

/// The arms the T1 broker serves itself and a principal child refuses
/// (`served_by_broker`): every `access_*` arm, and `server_health`, which
/// describes the whole box and is only meaningful where the whole box is
/// visible.
pub fn is_broker_arm(cmd: &str) -> bool {
    cmd.starts_with("access_")
        || matches!(
            cmd,
            "server_health"
                | "outbox_approvals_status"
                | "spending_overview"
                | "spending_set_limit"
                | "spending_answer"
                | "ai_accounts"
                | "ai_key_test"
                | "ai_key_share"
                | "ai_key_change"
                | "ai_key_stop"
                | "ai_account_default"
                | "services"
                | "service_key_test"
                | "service_connect"
                | "service_disconnect"
                | "service_repos"
                | "service_give"
                | "service_end"
                | "service_ask"
                | "service_request"
                | "service_answer"
        )
}

/// The requirement of a non-RPC protected route (§1.6 "Non-RPC routes");
/// `None` for `/api/rpc`, which is checked per command.
pub fn route_requirement(path: &str) -> Option<Requirement> {
    // In-app updates (WP-P9) restart the daemon: the same class as
    // `/api/shutdown`. A paired device of any tier is refused.
    if matches!(
        path,
        "/api/shutdown"
            | "/api/server/update"
            | "/api/server/update/apply"
            | "/api/server/update/check"
    ) {
        Some(Requirement::operator())
    } else if matches!(path, "/api/backup/export" | "/api/backup/import") {
        Some(Requirement::owner(&[Cap::Settings]))
    } else if path == "/api/fs/download" {
        // Same requirement as the `fs_read` arm it serves (`rpc_requirements`).
        Some(Requirement::shared(&[Cap::Files]))
    } else if path.starts_with("/api/sessions/") {
        // Attachments: reading. Adding and taking back need more, which the
        // route checks by method (`server::session_files`).
        Some(Requirement::shared(&[Cap::Sessions]))
    } else if path.starts_with("/ws/pty/") {
        Some(Requirement::owner(&[Cap::Sessions]))
    } else if path.starts_with("/ws/chat/") {
        Some(Requirement::shared(&[Cap::Sessions]))
    } else if path == "/ws/fs" {
        Some(Requirement::shared(&[Cap::Files]))
    } else if path == "/ws/events" {
        // The attach needs no cap: each topic is then gated by its read
        // arm's requirement (`server::events_ws`). `owner`: events are about
        // the caller's own state, never a share's.
        Some(Requirement::owner(&[]))
    } else if path.starts_with("/pkgs/") || path == "/pkgs" {
        Some(Requirement::shared(&[Cap::Files]))
    } else if path.starts_with("/__viewer/") || path == "/__viewer" {
        Some(Requirement::shared(&[Cap::Files]))
    } else if path == crate::server::push::outbox::EVENTS_PATH
        || path == audit::child::EVENTS_PATH
        || path == audit::child::ACK_PATH
        || path == crate::server::file_link_read::READ_PATH
        || path == crate::server::spending_channel::EVENTS_PATH
        || path == crate::server::spending_channel::OUTCOME_PATH
        || path == crate::server::access_part::PART_PATH
    {
        // plans/pwa S2 §10: the broker's push long-poll, broker → child only.
        // box-files WP-16: an outside link's bytes, broker → child only.
        Some(Requirement::internal())
    } else {
        None
    }
}

/// What the `rpc_handler` pre-hook decided (§9.2).
pub enum PreHook {
    /// Serve the arm with the router's state.
    Proceed,
    /// Serve the arm with this narrowed `AppState` clone (share mode,
    /// §4.5.4 — WP-76 builds it in `share::prehook`).
    Narrowed(Arc<crate::server::AppState>),
    /// The access layer answered (a refusal, or a share-mode reroute such as
    /// `actions_*` → `share::actions_dispatch`).
    Answered(crate::server::rpc::RpcResponse),
}

/// The `rpc_handler` pre-hook (§9.2): authorize, then (share mode) narrow.
pub async fn rpc_prehook(
    state: &Arc<crate::server::AppState>,
    ctx: Option<&AccessCtx>,
    cmd: &str,
    args: &serde_json::Value,
) -> PreHook {
    let Some(ctx) = ctx else {
        return PreHook::Answered(rpc::error_response(&AccessError::new(
            Code::Unauthenticated,
            "no access context",
        )));
    };
    if let Err(e) = authorize(ctx, cmd) {
        // A-23: a refused decision is audited `permission.refused` (WP-75).
        crate::server::shared::notifications::routing::audit_prehook_refusal(ctx, cmd, &e).await;
        return PreHook::Answered(rpc::error_response(&e));
    }
    // WP-76: the two `internal` arms read the child's own `ikenga.db`, so
    // they are served here, with the router's `AppState` (§4.5.4, §7.3).
    if let Some(res) = share::internal(state, ctx, cmd, args).await {
        return PreHook::Answered(res);
    }
    match &ctx.share {
        None => PreHook::Proceed,
        Some(share) => share::prehook(state, ctx, share, cmd, args).await,
    }
}

/// The `rpc_handler` post-hook (§9.2): share filtering (WP-76) and the
/// permission-row annotation (WP-75's `routing::annotate`, the one copy).
pub fn postfilter(
    ctx: Option<&AccessCtx>,
    cmd: &str,
    mut res: crate::server::rpc::RpcResponse,
) -> crate::server::rpc::RpcResponse {
    let Some(ctx) = ctx else { return res };
    if let Some(data) = res.data.as_mut() {
        if let Some(share) = &ctx.share {
            share::filter(ctx, share, cmd, data);
        }
        if cmd == "notifications_list" {
            crate::server::shared::notifications::routing::annotate(ctx, data);
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(via: Via, tier: Tier) -> AccessCtx {
        let is_admin = matches!(via, Via::Operator);
        AccessCtx {
            principal_id: PrincipalId::new_v7(),
            admin_strength: AccessCtx::admin_strength_of(&via, tier),
            is_admin,
            via,
            device_id: None,
            tier,
            share: None,
            share_headers: false,
            caps: tier.caps(),
            meta: RequestMeta::default(),
        }
    }

    fn device(tier: Tier) -> AccessCtx {
        ctx(
            Via::Device {
                device_id: "d".into(),
            },
            tier,
        )
    }

    /// Review WP78a-R4 (WP75-R9): `boot_t0` installs a routing runtime
    /// over exactly the `pa_db` handle `run_server` passed it — the same
    /// `Arc`, so the daemon keeps one writer pool — and none without one.
    #[tokio::test]
    async fn boot_t0_routes_over_the_servers_db_handle() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::db::PaDb::new(tmp.path().join("ikenga.db")));
        let store = AccessStore::memory_t0().await;
        let rt = DaemonAccess::daemon_routing(&store, Some(db.clone())).unwrap();
        assert!(Arc::ptr_eq(&rt.db, &db));
        assert!(DaemonAccess::daemon_routing(&store, None).is_none());
    }

    #[test]
    fn class_then_caps() {
        let op = ctx(Via::Operator, Tier::Full);
        for cmd in [
            "pty_write",
            "db_exec",
            "permission_relay_put",
            "access_status",
        ] {
            assert!(authorize(&op, cmd).is_ok(), "{cmd}");
        }
        assert_eq!(
            authorize(&op, "share_project_info").unwrap_err().message,
            "class=internal"
        );
        // WP-P9: only the broker's own internal call may count terminals.
        for c in [&op, &device(Tier::Full)] {
            assert_eq!(
                authorize(c, "server_open_terminals").unwrap_err().message,
                "class=internal"
            );
        }

        let phone = device(Tier::Dispatch);
        assert!(authorize(&phone, "pty_write").is_ok());
        assert!(authorize(&phone, "fs_write").is_ok());
        let e = authorize(&phone, "pa_actions_commit").unwrap_err();
        assert_eq!(
            (e.code, e.message.as_str()),
            (Code::Forbidden, "missing=approve")
        );
        assert_eq!(
            authorize(&phone, "permission_relay_take")
                .unwrap_err()
                .message,
            "class=operator"
        );
        let view = device(Tier::View);
        assert_eq!(
            authorize(&view, "pty_write").unwrap_err().message,
            "missing=dispatch"
        );
        assert!(authorize(&view, "fs_read").is_ok());
        // §1.6 rule 2: unmapped → owner, all seven.
        assert_eq!(
            authorize(&device(Tier::Approve), "brand_new_cmd")
                .unwrap_err()
                .code,
            Code::Forbidden
        );
        assert!(authorize(&device(Tier::Full), "brand_new_cmd").is_ok());
    }

    /// Everything a teammate reaches with only `files` and `sessions` is
    /// either named as a read or known to be more than one; what the owner's
    /// absence leaves open is exactly the first list.
    #[test]
    fn with_the_owner_off_only_the_named_reads_are_left() {
        // They change something, or show what is the person's own to decide.
        const NOT_READS: &[&str] = &[
            "comment_create",
            "comment_delete",
            "comment_set_status",
            "pa_actions_list",
            "pin_screenshot_write",
            "pkg_activity_bar_set_badge",
        ];
        let reading = CapSet::of(&[Cap::Files, Cap::Sessions]);
        let mut teammate = AccessCtx {
            share: Some(ShareCtx {
                project_key: "o/p".into(),
                project_id: "p".into(),
                member_principal_id: Some("m".into()),
                member_device_id: None,
                role: Some(Role::Operator),
                artifact_path: None,
                owner_approval: false,
            }),
            // As if nothing had narrowed them.
            caps: CapSet::ALL,
            ..ctx(
                Via::Session {
                    session_id: "s".into(),
                },
                Tier::Full,
            )
        };
        teammate.meta.owner_off = true;
        for (cmd, req) in rpc_requirements::RPC_REQUIREMENTS {
            let reads = req.class == ArmClass::Shared && reading.missing(req.caps).is_empty();
            if reads {
                assert_ne!(
                    OWNER_OFF_READS.contains(cmd),
                    NOT_READS.contains(cmd),
                    "{cmd}: say whether it only reads"
                );
            } else {
                assert!(!OWNER_OFF_READS.contains(cmd), "{cmd}");
            }
            let open = match req.class {
                ArmClass::Access => !OWNER_OFF_CLOSED.contains(cmd),
                _ => OWNER_OFF_READS.contains(cmd),
            };
            assert_eq!(authorize(&teammate, cmd).is_ok(), open, "{cmd}");
        }
        assert!(authorize(&teammate, "brand_new_cmd").is_err());

        // The person's own requests, which their child would only see if
        // something else had gone wrong: none.
        let mut own = ctx(Via::Relayed, Tier::Full);
        own.meta.owner_off = true;
        for cmd in ["fs_read", "session_list", "pty_spawn", "app_lock_status"] {
            assert!(authorize(&own, cmd).is_err(), "{cmd}");
        }
        assert!(check(&own, Requirement::shared(&[Cap::Files])).is_err());
    }

    /// WP-18b part c: the Ọba git / npx installers and updaters write into the
    /// signed-in account's own Ngwa vault by spawning git / npx as that account.
    /// They are `owner`-class `install`: a share member (any role, any caps)
    /// reaches the Owner's child but never the Owner's vault; a device needs the
    /// `full` tier (`install` ∉ view / dispatch / approve); the Owner's own
    /// session (the password session, the T0 host bearer, a `full` device) may.
    #[test]
    fn oba_installers_are_owner_install() {
        const ARMS: [&str; 8] = [
            "oba_install_git",
            "oba_install_npx",
            "oba_install_bundle",
            "oba_install_with_deps",
            "oba_update",
            "oba_auto_update_all",
            "oba_resolve_source",
            "oba_check_update",
        ];
        let share = |role: Role| AccessCtx {
            share: Some(ShareCtx {
                project_key: "o/p".into(),
                project_id: "p".into(),
                member_principal_id: Some("m".into()),
                member_device_id: None,
                role: Some(role),
                artifact_path: None,
                owner_approval: false,
            }),
            share_headers: true,
            caps: CapSet::ALL,
            ..ctx(Via::Relayed, Tier::View)
        };
        let op = ctx(Via::Operator, Tier::Full);
        for cmd in ARMS {
            let req = rpc_requirements::requirement(cmd);
            assert_eq!(req.class, ArmClass::Owner, "{cmd}");
            assert_eq!(req.caps, CapSet::of(&[Cap::Install]), "{cmd}");
            // The Owner's own session and a full-tier device.
            assert!(authorize(&op, cmd).is_ok(), "{cmd}");
            assert!(authorize(&device(Tier::Full), cmd).is_ok(), "{cmd}");
            // A device below full lacks `install`.
            for tier in [Tier::View, Tier::Dispatch, Tier::Approve] {
                assert_eq!(
                    authorize(&device(tier), cmd).unwrap_err().message,
                    "missing=install",
                    "{cmd} @ {tier}"
                );
            }
            // A share member is refused on class, whatever the role.
            for role in [Role::Operator, Role::Reviewer, Role::Guest] {
                assert_eq!(
                    authorize(&share(role), cmd).unwrap_err().message,
                    "class=owner",
                    "{cmd} via a {role} share"
                );
            }
        }
        // `oba_install_local` stays desktop-only: no arm, so no row.
        assert!(!rpc_requirements::is_mapped("oba_install_local"));
    }

    /// §4.5.3 / review F-4: an `internal` arm is refused on a child request
    /// carrying **any** `X-Ikenga-Share-*` header, even one that doesn't
    /// parse into a share (no `X-Ikenga-Share-Project`).
    #[test]
    fn internal_arms_refuse_any_share_header() {
        let child = DaemonAccess::principal_child(AccessOptions::default());
        let mut broker = axum::http::HeaderMap::new();
        broker.insert(INTERNAL_CALL_HEADER, "1".parse().unwrap());
        let plain = child.child_ctx(&broker, RequestMeta::default());
        assert_eq!(plain.via, Via::ChildToken);
        assert!(authorize(&plain, "share_project_info").is_ok());
        assert!(authorize(&plain, "server_open_terminals").is_ok());
        assert!(authorize(&plain, "file_link_resolve").is_ok());
        for name in ["x-ikenga-share-principal", "x-ikenga-share-role"] {
            let mut h = broker.clone();
            h.insert(name, "x".parse().unwrap());
            let c = child.child_ctx(&h, RequestMeta::default());
            assert!(c.share.is_none(), "{name} alone selects no share");
            assert!(c.share_headers);
            assert_eq!(
                authorize(&c, "share_project_info").unwrap_err().message,
                "class=internal",
                "{name}"
            );
            // box-files WP-15: a share header never reaches the link resolve.
            assert_eq!(
                authorize(&c, "file_link_resolve").unwrap_err().message,
                "class=internal",
                "{name}"
            );
        }
    }

    /// Handover lead L74-3: a per-child-token request the broker relayed is
    /// a non-granting context of its own ([`Via::Relayed`]), never the
    /// broker's internal one — with no caps header (a broker without the
    /// narrower), with empty caps, with full caps, or with the internal-call
    /// marker beside a caps header (a relay always carries one).
    #[test]
    fn a_relayed_request_never_reaches_an_internal_arm() {
        let child = DaemonAccess::principal_child(AccessOptions::default());
        let cases: [&[(&str, &str)]; 6] = [
            &[],
            &[("x-ikenga-caps", "")],
            &[("x-ikenga-caps", "files,sessions,dispatch,approve,manage")],
            &[(INTERNAL_CALL_HEADER, "1"), ("x-ikenga-caps", "")],
            &[(INTERNAL_CALL_HEADER, "true")],
            &[(INTERNAL_CALL_HEADER, "")],
        ];
        for headers in cases {
            let mut h = axum::http::HeaderMap::new();
            for (k, v) in headers {
                h.insert(*k, v.parse().unwrap());
            }
            let c = child.child_ctx(&h, RequestMeta::default());
            assert_eq!(c.via, Via::Relayed, "{headers:?}");
            for cmd in [
                "share_project_info",
                "handover_projects",
                "handover_export",
                "handover_import",
                "handover_forget",
                "notifications_record_access",
                "server_open_terminals",
                "file_link_resolve",
            ] {
                assert_eq!(
                    authorize(&c, cmd).unwrap_err().message,
                    "class=internal",
                    "{cmd} {headers:?}"
                );
            }
        }
    }

    #[test]
    fn owner_class_is_never_reachable_through_a_share() {
        let mut c = ctx(Via::ChildToken, Tier::Full);
        c.caps = CapSet::ALL;
        c.share = Some(ShareCtx {
            project_key: "o/p".into(),
            project_id: "p".into(),
            member_principal_id: None,
            member_device_id: None,
            role: Some(Role::Operator),
            artifact_path: None,
            owner_approval: true,
        });
        assert_eq!(authorize(&c, "db_exec").unwrap_err().message, "class=owner");
        assert!(authorize(&c, "fs_read").is_ok());
        assert_eq!(
            authorize(&c, "share_project_info").unwrap_err().message,
            "class=internal",
            "internal arms refuse any share header"
        );
        c.share = None;
        assert!(authorize(&c, "share_project_info").is_ok());
    }

    /// A share member (any role, owner approval or not) is refused the Ngwa
    /// snapshot, which carries the Owner's transcript usage; the Owner's own
    /// principal is not.
    #[test]
    fn a_share_member_cannot_read_the_owners_ngwa_snapshot_usage() {
        let mut c = ctx(Via::ChildToken, Tier::Full);
        c.caps = CapSet::ALL;
        assert!(authorize(&c, "ngwa_snapshot").is_ok(), "the owner reads it");
        for role in [Role::Operator, Role::Reviewer, Role::Guest] {
            c.share = Some(ShareCtx {
                project_key: "o/p".into(),
                project_id: "p".into(),
                member_principal_id: None,
                member_device_id: None,
                role: Some(role),
                artifact_path: None,
                owner_approval: true,
            });
            assert_eq!(
                authorize(&c, "ngwa_snapshot").unwrap_err().message,
                "class=owner",
                "{role:?}"
            );
        }
    }

    #[test]
    fn route_requirements_cover_the_protected_routes() {
        for p in [
            "/api/shutdown",
            "/api/server/update",
            "/api/server/update/apply",
            "/api/server/update/check",
        ] {
            assert_eq!(
                route_requirement(p).unwrap().class,
                ArmClass::Operator,
                "{p}"
            );
        }
        for p in ["/api/backup/export", "/api/backup/import"] {
            let req = route_requirement(p).unwrap();
            assert_eq!(req.class, ArmClass::Owner, "{p}");
            assert_eq!(req.caps, CapSet::of(&[Cap::Settings]), "{p}");
        }
        let dl = route_requirement("/api/fs/download").unwrap();
        assert_eq!(dl.class, ArmClass::Shared);
        assert_eq!(dl.caps, CapSet::of(&[Cap::Files]));
        assert_eq!(dl, rpc_requirements::requirement("fs_read"));
        assert_eq!(
            route_requirement("/ws/pty/abc").unwrap().caps,
            CapSet::of(&[Cap::Sessions])
        );
        assert_eq!(
            route_requirement("/ws/fs").unwrap().caps,
            CapSet::of(&[Cap::Files])
        );
        assert_eq!(
            route_requirement("/ws/events").unwrap(),
            Requirement::owner(&[])
        );
        assert_eq!(
            route_requirement("/pkgs/x/index.html").unwrap().class,
            ArmClass::Shared
        );
        assert_eq!(
            route_requirement("/__viewer/tok/index.html").unwrap().class,
            ArmClass::Shared
        );
        let files = route_requirement("/api/sessions/s1/attachments/a1").unwrap();
        assert_eq!(files.class, ArmClass::Shared);
        assert_eq!(files.caps, CapSet::of(&[Cap::Sessions]));
        assert!(route_requirement("/api/rpc").is_none());
        assert_eq!(
            route_requirement("/internal/push/events").unwrap().class,
            ArmClass::Internal
        );
    }

    /// A-32: a principal child has no store and answers access arms with
    /// `served_by_broker`; its caps come only from the header.
    #[test]
    fn a_principal_child_has_no_store_and_header_caps_only() {
        let child = DaemonAccess::principal_child(AccessOptions::default());
        assert!(child.store().is_none());
        let none = child.child_ctx(&axum::http::HeaderMap::new(), RequestMeta::default());
        assert_eq!(none.caps, CapSet::EMPTY);
        let mut h = axum::http::HeaderMap::new();
        h.insert("x-ikenga-caps", "files,sessions,bogus".parse().unwrap());
        let some = child.child_ctx(&h, RequestMeta::default());
        assert_eq!(some.caps, CapSet::of(&[Cap::Files, Cap::Sessions]));
        assert!(!some.admin_strength);
    }

    #[test]
    fn error_strings_are_code_colon_message() {
        assert_eq!(
            AccessError::missing(CapSet::of(&[Cap::Dispatch])).to_string(),
            "forbidden: missing=dispatch"
        );
        assert_eq!(
            AccessError::not_implemented("WP-75").to_string(),
            "internal: not implemented (WP-75)"
        );
    }

    #[test]
    fn keepalive_counts_holds() {
        let before = keepalive_count();
        let a = KeepAlive::hold();
        let b = KeepAlive::hold();
        assert_eq!(keepalive_count(), before + 2);
        drop((a, b));
        assert_eq!(keepalive_count(), before);
    }

    #[tokio::test]
    async fn t0_owner_device_is_admin() {
        let access = DaemonAccess::boot_t0(None, None, AccessOptions::default()).await;
        let owner = access.owner;
        let row = devices::DeviceRow {
            device_id: "dev-owner".into(),
            principal_id: owner.to_string(),
            kind: "phone".into(),
            name: "owner phone".into(),
            platform: None,
            tier: Tier::Full,
            grant_epoch: 0,
            paired_at: 0,
            last_seen_at: None,
            last_seen_addr: None,
            secret_rotated_at: None,
            revoked_at: None,
        };
        let ctx = access.device_ctx(&row, RequestMeta::default()).await;
        assert!(ctx.is_admin, "T0 owner device must be admin");

        let other_id = PrincipalId::new_v7();
        let non_owner_row = devices::DeviceRow {
            device_id: "dev-other".into(),
            principal_id: other_id.to_string(),
            kind: "phone".into(),
            name: "other phone".into(),
            platform: None,
            tier: Tier::Full,
            grant_epoch: 0,
            paired_at: 0,
            last_seen_at: None,
            last_seen_addr: None,
            secret_rotated_at: None,
            revoked_at: None,
        };
        let non_owner_ctx = access
            .device_ctx(&non_owner_row, RequestMeta::default())
            .await;
        assert!(
            !non_owner_ctx.is_admin,
            "non-owner device must not be admin"
        );
    }
}
