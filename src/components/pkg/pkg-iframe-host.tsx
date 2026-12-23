// Host-side wrapper for an iframe-mounted MCP App package.
//
// On mount: calls pkg_content_html() which reads the iframe entry HTML from
// the pkg's dist/, mints a per-iframe access token, and injects a
// `<base href>` pointing at `http://127.0.0.1:<port>/<pkgId>/<token>/`. The
// HTML is assigned to `<iframe srcdoc>` so the iframe document inherits the
// parent origin (works around https://github.com/tauri-apps/tauri/issues/12767
// — WebKitGTK refuses to render iframe documents loaded from non-https
// origins, including Tauri's own custom protocols, even though subresource
// fetches succeed). Subresource loads (`./app.js`, CSS, images) still go
// through the existing axum content server via the injected base href.
//
// Once the iframe loads, we construct an AppBridge with the iframe's
// contentWindow as the postMessage transport, install a tools/call handler
// that forwards to pkg_mcp_call, and send the initial McpUiHostContext
// (theme + CSS variables + royaltiAuth token).
//
// On theme change: pushes ui/notifications/host-context-changed so the
// iframe re-renders with the new mode/styles.
//
// On unmount: tears down the AppBridge and calls pkg_content_revoke to drop
// the token.
//
// Downloads and external links: the sandbox deliberately has no
// `allow-downloads` / `allow-popups` (MCP Apps model; widening it would let a
// pkg skip the host's checks and escape the sandbox in a popup). In a browser
// session a pkg's open-link / download-file requests are mediated by the host
// instead — see `host-mediated.ts`.
//
// Sandbox: `allow-scripts allow-forms`, never `allow-same-origin`. The frame has an opaque origin, so a package
// page cannot read `window.parent` or reach the Tauri command surface, and one
// package cannot reach another's frame. Everything the package needs from the
// shell flows over postMessage: the AppBridge data wire (its transport posts
// with `'*'` and authenticates incoming messages by source window, not origin),
// plus the host shim the content server injects for theme, readiness, idle-lock
// activity and CSP reporting. The host authenticates every message from a frame
// by `e.source === iframe.contentWindow`; a package id inside a message is never
// trusted. Same containment as the artifact renderer
// (src/viewer/renderers/html-frame.tsx). CSP is enforced on the
// subresource-server response, not via the iframe sandbox attribute.
//
// Strict-mode safety per feedback_react_listener_strict_mode.md — bridge
// instance is keyed by ref and torn down + recreated cleanly on each effect
// run; no useRef-mount-guard + cancelled-flag combination.

import type { OperatorIdentity } from '@ikenga/contract/host-context';
import type { HostRefusalReason } from '@ikenga/contract/rpc';
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import { useEffect, useRef, useState } from 'react';
import { hostDownloadFile, hostOpenLink, type PkgLinkContext } from './host-mediated';
import { confirmPkgSend } from './pkg-send-confirm';
import { blockedAgentName, readableAgentTargets, stillReadableAgent } from './send-to-agent';
import {
	draftActionErrorMessage,
	paActionPatchFromArgs,
	paDraftSeenFromArgs,
	rejectReasonFromArgs,
} from './host-pa-actions';
import { registerIykeIframe } from '@/lib/iyke/iframe-registry';
import { usePkgLifecycle } from '@/lib/pkgs/lifecycle';
import {
	blockedInfoFromViolation,
	HANDSHAKE_AFTER_LOAD_GRACE_MS,
	HANDSHAKE_OVERLAY_TIMEOUT_MS,
	isBlockingViolation,
	type PkgBlockedInfo,
} from '@/lib/pkg/pkg-view-state';
import {
	IFRAME_POOL_ENABLED,
	type PoolRect,
	poolSurfaceKey,
	useIframePool,
} from '@/lib/panes/iframe-pool';
import { findLeaf, tabUid } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { mintPkgToken } from '@/lib/pkg/auth-token';
import { ensurePkgStorageCarryover } from '@/lib/pkg/storage-carryover';
import {
	safeSeedJson,
	storeClear,
	storeReadAll,
	storeRemove,
	storeSet,
} from '@/lib/pkg/pkg-storage-client';
import { buildHostContext, type HostActiveProject, type TasksRoster } from '@/lib/pkg/host-context';
import { type PkgMenuItem, usePkgMenuStore } from '@/lib/pkg/pkg-menu-store';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	agentOpsDeleteJob,
	agentOpsListJobs,
	agentOpsRunNow,
	agentOpsSetEnabled,
	agentOpsTailRun,
	agentOpsUpsertJob,
	isRemoteWebSession,
	osUsername,
	paActionsCommit,
	paActionsList,
	paActionsReject,
	paActionsRetry,
	paActionsUpdate,
	pkgActivityBarSetBadge,
	pkgContentHtml,
	pkgContentRevoke,
	pkgFetch,
	pkgInvoke,
	pkgIsTrustedForElevated,
	pkgKernelStatus,
	pkgMcpCall,
	pkgPreviewManifest,
	pkgSidecarCall,
	pkgDbExec,
	pkgDbQuery,
	pkgStudioRequestProjectAccess,
	pkgSupervisorRestart,
	type PkgTrustReview,
	pkgTrustApprove,
	pkgSendToAgent,
	pkgTrustListPending,
	type SqlValue,
	skillRosterRead,
} from '@/lib/tauri-cmd';
import { currentShare, isBrowserHost, isTauri, listen, type UnlistenFn } from '@/lib/transport';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import { isUnavailableOnServer } from '@/lib/transport/unavailable';
import {
	isNotificationPermissionGranted,
	requestNotificationPermission,
	sendNotification,
} from '@/lib/transport/shims';
import { usePaneScope } from '@/shell/panes/pane-scope';
import {
	PkgBlockedState,
	PkgConsentState,
	PkgCrashedState,
	PkgLoadingState,
	PkgSidecarDownStrip,
} from './pkg-view-states';

// Tauri event payload emitted by `Kernel::reload_pkg`. The FE only cares about
// `pkg_id` for the host filter; `version` + `registries` are useful for debug
// logging during dev loops.
interface PkgReloadedEvent {
	pkg_id: string;
	version: string;
	registries: string[];
}

interface PkgIframeHostProps {
	pkgId: string;
	/** Manifest's `ui.routes[].source` (e.g. `dist/index.html`). The pkg-content
	 *  URL is `<base>/<source>` where `<base>` already includes the trailing
	 *  slash. */
	source: string;
	/** Optional callback invoked when `ui/initialize` round-trips, useful for
	 *  smoke tests asserting the protocol path lit up. */
	onInitialized?: () => void;
	/** Pooled-surface reload trigger (see `iframe-pool.ts`'s `PoolSurface.refreshTick`).
	 *  Only set by `<PkgIframeLayer>` for pooled surfaces; undefined for the
	 *  inline (pool-off / no-pane-scope) path, which already gets a real
	 *  remount from `PaneBody`'s `refreshTick`-keyed key. Bumping this value
	 *  re-runs the Step-1 fetch effect exactly like the dev-mode `reloadKey`
	 *  does — it's the mechanism that makes the toolbar refresh button
	 *  actually reboot a pooled pkg iframe instead of being a no-op. */
	refreshTick?: number;
	/** The pkg sub-route this pane is mounted at (catch-all `routePath`, e.g.
	 *  `/runs` or `/`). Injected into the frame as `window.__ikengaPkgRoute` so a
	 *  package can pick its initial sub-view — the opaque-origin frame can no
	 *  longer read `window.parent.location.pathname`. */
	route?: string;
}

// The `<html>` attributes the package document mirrors for theming. Pushed to
// the opaque-origin frame over postMessage (it can no longer read the shell's
// `<html>` itself); the injected host shim applies them. Kept in sync with the
// shim's own list in `pkg_content::HOST_SHIM_JS`.
const APPEARANCE_ATTRS = [
	'data-theme',
	'data-mode',
	'data-density',
	'data-workspace',
	'data-tint-strength',
] as const;

/** Post the shell's current appearance to a package frame. No-op if the frame
 *  window is gone. Uses `'*'` because the frame's origin is `"null"`; the shim
 *  authenticates the message by `e.source === window.parent`. */
function postThemeToFrame(iframe: HTMLIFrameElement | null): void {
	const cw = iframe?.contentWindow;
	if (!cw) return;
	const root = document.documentElement;
	const attrs: Record<string, string> = {};
	for (const k of APPEARANCE_ATTRS) {
		const v = root.getAttribute(k);
		if (v != null) attrs[k] = v;
	}
	try {
		cw.postMessage({ __ikenga_pkg_theme: attrs }, '*');
	} catch {
		// frame detached mid-teardown
	}
}

const PKG_STORAGE_SYNC_EVENT = 'ikenga:pkg-storage-sync';
let pkgHostInstanceCounter = 0;

const HOST_INFO = { name: 'ikenga-desktop', version: '0.1.0' };
const HOST_CAPABILITIES = {
	openLinks: {},
	serverTools: {},
	logging: {},
} as const;
// A browser session also mediates downloads (see `host-mediated.ts`).
const BROWSER_HOST_CAPABILITIES = { ...HOST_CAPABILITIES, downloadFile: {} } as const;
const hostCapabilities = () => (isBrowserHost() ? BROWSER_HOST_CAPABILITIES : HOST_CAPABILITIES);

// Result shape an MCP-style CallTool handler must return. AppBridge's
// `oncalltool` typing is wide; we narrow to what we actually emit so the
// host dispatcher branches stay readable.
interface HostCallResult {
	content: Array<{ type: 'text'; text: string }>;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

// Shell-side dispatcher for `host.*` tools. Runs before any pkg MCP
// lookup. Recognized names today:
//
// - `host.pkgSidecarCall({ sidecar, args, stdin?, timeoutSecs? })` —
//   invokes one of the calling pkg's declared sidecars via Tauri's
//   `pkg_sidecar_call`. The sidecar's stdout is parsed as JSON when
//   possible and returned as `structuredContent` so callers can pick up
//   structured results (success flags, durationMs, payload). Falls back
//   to wrapping raw stdout when the sidecar emits non-JSON.
// - `host.navigate({ path })` — navigates the focused pane to the given
//   route path. Mirrors the `hostNavigate` shape used by older pkgs.
//
// Anything else under `host.*` returns an MCP-protocol error (isError:
// true) so the iframe's error handling fires. We intentionally do NOT
// fall through to pkg_mcp_call for unknown host.* names — that would
// make typo'd tool names look like missing-MCP-server failures, which
// is harder to debug.

// `host.*` verbs are dispatched FE-side before the kernel's IPC boundary, so
// the kernel's scope enforcement (RpcErrorCode.scope_denied) never runs for
// them. Verbs that touch a sensitive capability must therefore check the
// calling pkg's declared scope here. Manifest permissions are shaped as
// `{ <resource>: [<action>, …] }` (contract/src/manifest.ts), so `engine:invoke`
// is `permissions.engine` containing `'invoke'`.
//
// Every check below is tri-state: `granted`, `denied` (the manifest was read
// and doesn't declare it), or `unavailable` (the kernel / manifest read
// failed, so we couldn't tell). Both non-granted outcomes refuse the call,
// still fail-closed, and both carry a `HostRefusalReason` from
// `@ikenga/contract/rpc`: `'scope-denied'` for a confirmed denial and
// `'check-unavailable'` when the check couldn't run, so a pkg isn't told
// "scope not declared" because of a transient kernel error. Pkgs map either
// to its RPC code with `hostRefusalCode()`. See `capRefusal`.
export type CapCheck =
	| { kind: 'granted' }
	| { kind: 'denied' }
	| { kind: 'unavailable'; detail: string };

const GRANTED: CapCheck = { kind: 'granted' };
const DENIED: CapCheck = { kind: 'denied' };

type PkgManifestLike = Awaited<ReturnType<typeof pkgPreviewManifest>>;

/** Read the calling pkg's manifest and apply `pred`. A pkg the kernel does
 *  not list is `denied` (positive evidence: it declares nothing); a failed
 *  kernel or manifest read is `unavailable`. */
async function checkPkgManifest(
	pkgId: string,
	label: string,
	pred: (manifest: PkgManifestLike) => boolean
): Promise<CapCheck> {
	let manifest: PkgManifestLike;
	try {
		const status = await pkgKernelStatus();
		const entry = status.installed.find((p) => p.id === pkgId);
		if (!entry) return DENIED;
		manifest = await pkgPreviewManifest(entry.install_path);
	} catch (e) {
		console.warn(`[pkg-host] ${label} check for ${pkgId} failed:`, e);
		return { kind: 'unavailable', detail: (e as Error)?.message ?? String(e) };
	}
	return pred(manifest) ? GRANTED : DENIED;
}

// The context the link handler needs for this package: its display name (for
// the rate-limit notice) and its id (the rate-limit key). Read from the
// kernel/manifest, never from the frame; the id stands in for the name if the
// manifest can't be read.
async function pkgLinkContext(pkgId: string): Promise<PkgLinkContext> {
	try {
		const status = await pkgKernelStatus();
		const entry = status.installed.find((p) => p.id === pkgId);
		if (!entry) return { pkgId, pkgName: pkgId };
		const manifest = await pkgPreviewManifest(entry.install_path);
		const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : pkgId;
		return { pkgId, pkgName: name };
	} catch (e) {
		console.warn(`[pkg-host] link context for ${pkgId} failed:`, e);
		return { pkgId, pkgName: pkgId };
	}
}

async function pkgDeclaresScope(
	pkgId: string,
	resource: string,
	action: string
): Promise<CapCheck> {
	return checkPkgManifest(pkgId, `scope ${resource}:${action}`, (manifest) => {
		const actions = (manifest.permissions as Record<string, unknown> | undefined)?.[resource];
		return Array.isArray(actions) && actions.includes(action);
	});
}

/** Message for a check that couldn't run. Never phrased as a denial. */
function capUnavailableText(verb: string, detail: string): string {
	return `${verb}: couldn't check the pkg's declared capabilities (${detail}). This is not a denial; try again`;
}

/** The refusal for a non-granted check. Each verb keeps its existing message
 *  text (older pkgs match on it); the structured content carries the
 *  contract's `reason` — `'scope-denied'` or `'check-unavailable'`. */
function capRefusal(verb: string, check: CapCheck, deniedText: string): HostCallResult {
	if (check.kind === 'unavailable') {
		return errResult(capUnavailableText(verb, check.detail), 'check-unavailable');
	}
	return errResult(`${verb}: ${deniedText}`, 'scope-denied');
}

/** A confirmed scope denial for the verbs whose envelope has always been
 *  `{ ok: false, reason }` with no `error` field (`host.notify`,
 *  `host.sendToActiveSession`, the draft verbs). */
function scopeDeniedResult(text: string): HostCallResult {
	return {
		content: [{ type: 'text', text }],
		isError: true,
		structuredContent: { ok: false, reason: 'scope-denied' satisfies HostRefusalReason },
	};
}

// Per-pkg rate limit for `host.notify` (WP-26). An OS notification reaches
// the user outside the shell window — exactly the property that makes a
// spammed one so much worse than a spammed in-pane toast: it can't be
// ignored by looking away, and a user who gets buried by a chatty pkg learns
// to dismiss Ikenga's notifications on sight, which quietly disables the
// real ones (e.g. the meetings nudge this verb exists for, WP-15). 3 per
// rolling 60s per pkg leaves room for a legitimate retry without allowing a
// runaway loop to become a denial-of-attention. In-memory only — resets on
// reload, which is fine since a reload already interrupts whatever loop
// would have been spamming.
const NOTIFY_RATE_LIMIT = 3;
const NOTIFY_RATE_WINDOW_MS = 60_000;
const notifyTimestamps = new Map<string, number[]>();

function notifyRateLimited(pkgId: string): boolean {
	const now = Date.now();
	const recent = (notifyTimestamps.get(pkgId) ?? []).filter((t) => now - t < NOTIFY_RATE_WINDOW_MS);
	if (recent.length >= NOTIFY_RATE_LIMIT) {
		notifyTimestamps.set(pkgId, recent);
		return true;
	}
	recent.push(now);
	notifyTimestamps.set(pkgId, recent);
	return false;
}

// Whether the pkg declared `capabilities.sqlite` (opt-in to reading the local
// `ikenga.db`). Gates `host.dbQuery`. Same manifest-lookup shape as
// `pkgDeclaresScope`; tri-state (see `CapCheck`).
async function pkgDeclaresSqlite(pkgId: string): Promise<CapCheck> {
	return checkPkgManifest(pkgId, 'sqlite capability', (manifest) => {
		const caps = manifest.capabilities as Record<string, unknown> | undefined;
		return !!caps?.sqlite;
	});
}

// Whether the pkg declared `capabilities.agentOps` (opt-in to the privileged
// `host.agentOps.*` verbs — run-now / enable-disable / list-jobs that reach the
// always-on cron daemon + read its config/state files). Gates all three verbs.
// Same manifest-lookup shape as `pkgDeclaresSqlite`; tri-state (see `CapCheck`).
async function pkgDeclaresAgentOps(pkgId: string): Promise<CapCheck> {
	return checkPkgManifest(pkgId, 'agentOps capability', (manifest) => {
		const caps = manifest.capabilities as Record<string, unknown> | undefined;
		return !!caps?.agentOps;
	});
}

// Whether the pkg declared `capabilities.http` (opt-in to the mediated
// `host.fetch` proxy — ADR-017, TRUSTED-only). Presence is the gate; the URL
// allowlist is `permissions.net` and the auth wiring lives in the manifest, all
// enforced Rust-side in `pkg_fetch`. This FE check is fail-fast UX only — a
// hostile iframe skips it and still hits the authoritative Rust gate. Same
// manifest-lookup shape as `pkgDeclaresSqlite`; tri-state (see `CapCheck`).
async function pkgDeclaresHttp(pkgId: string): Promise<CapCheck> {
	return checkPkgManifest(pkgId, 'http capability', (manifest) => {
		const caps = manifest.capabilities as Record<string, unknown> | undefined;
		return !!caps?.http;
	});
}

// Whether the pkg declared `capabilities.invoke` AND lists `command` in its
// `capabilities.invoke.commands` allowlist (ADR-017 D-06, TRUSTED-only). The
// allowlist is invoke's OWN field (not permissions["shell.execute"]). Glob-
// matches `command` against the declared entries. Rust re-checks (trust + the
// same allowlist) — this is fail-fast UX only. Tri-state (see `CapCheck`).
async function pkgDeclaresInvoke(pkgId: string, command: string): Promise<CapCheck> {
	return checkPkgManifest(pkgId, 'invoke capability', (manifest) => {
		const caps = manifest.capabilities as Record<string, unknown> | undefined;
		const invoke = caps?.invoke as { commands?: unknown } | undefined;
		if (!invoke) return false;
		const commands = Array.isArray(invoke.commands)
			? invoke.commands.filter((c): c is string => typeof c === 'string')
			: [];
		return commands.some((glob) => globMatch(glob, command));
	});
}

// Minimal glob match (`*` any-sequence, `?` one-char) mirroring the Rust
// `glob::Pattern` surface used by `check_shell_execute`. Advisory only — the
// Rust gate is authoritative. A pattern with no wildcards is an exact match.
function globMatch(glob: string, name: string): boolean {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
	return re.test(name);
}

// The tables a pkg declared it may touch via `permissions['sqlite.tables']`.
// Used to scope `host.dbExec` writes to the pkg's own tables. Same
// manifest-lookup shape as `pkgDeclaresSqlite`. An unreadable manifest is
// `{ unavailable }` (the caller refuses, saying the check could not run).
async function pkgSqliteTables(pkgId: string): Promise<string[] | { unavailable: string }> {
	let tables: string[] = [];
	const check = await checkPkgManifest(pkgId, 'sqlite.tables', (manifest) => {
		const perms = manifest.permissions as Record<string, unknown> | undefined;
		const declared = perms?.['sqlite.tables'];
		tables = Array.isArray(declared)
			? declared.filter((t): t is string => typeof t === 'string')
			: [];
		return true;
	});
	return check.kind === 'unavailable' ? { unavailable: check.detail } : tables;
}

// Best-effort target-table extraction from a single write statement, for the
// `host.dbExec` table-scope guard. Matches the leading `INSERT INTO <t>` /
// `UPDATE <t>` / `DELETE FROM <t>`, stripping optional quoting. This is
// defense-in-depth over a single-user local ikenga.db (the SQL is
// pkg-author-controlled, not attacker-supplied) — not a hard security
// boundary. Returns null when no table can be identified, which the caller
// treats as a rejection.
function writeTargetTable(sql: string): string | null {
	const m =
		/^\s*insert\s+(?:or\s+\w+\s+)?into\s+["'`[]?(\w+)/i.exec(sql) ??
		/^\s*update\s+["'`[]?(\w+)/i.exec(sql) ??
		/^\s*delete\s+from\s+["'`[]?(\w+)/i.exec(sql);
	return m ? m[1] : null;
}

// Snapshot the shell's active project for `hostContext.royaltiSuite.activeProject`.
// Reads the store synchronously (like `usePkgMenuStore.getState()` at the mount
// site) so the value can be sampled inside event handlers / effect bodies
// without adding a reactive dependency. `root` is null for the seed Default
// project; the whole snapshot is null when no project is active.
function activeProjectSnapshot(): HostActiveProject | null {
	const s = useShellStore.getState();
	if (!s.activeProjectId) return null;
	const p = s.projects.find((pr) => pr.id === s.activeProjectId);
	return {
		id: s.activeProjectId,
		name: p?.display_name ?? s.activeProjectId,
		root: p?.root_path ?? null,
	};
}

// Best-effort source-table extraction from a read statement (SELECT/WITH), the
// read-path analogue of `writeTargetTable`. Collects every table named after a
// FROM/JOIN keyword (stripping optional quoting) and excludes CTE names
// introduced by a leading WITH (`<name> AS (…)`), which resolve to inline
// subqueries rather than real tables. A subquery source (`FROM (SELECT …)`) is
// skipped at its outer FROM but its inner FROM/JOIN tables are still picked up
// by the same global scan. Defense-in-depth over a single-user local
// ikenga.db (pkg-author-controlled SQL, not attacker input) — not a hard
// boundary; a comma-join (`FROM a, b`) captures only the first table, matching
// `writeTargetTable`'s single-statement simplicity. Exported for unit tests.
// Returns distinct table names in first-seen order.
export function readSourceTables(sql: string): string[] {
	const cteNames = new Set<string>();
	for (const m of sql.matchAll(/(\w+)\s+as\s*\(/gi)) {
		cteNames.add(m[1].toLowerCase());
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const m of sql.matchAll(/\b(?:from|join)\s+["'`[]?(\w+)/gi)) {
		const table = m[1];
		const key = table.toLowerCase();
		if (cteNames.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push(table);
	}
	return out;
}

// Shared table-scope gate for the `host.db*` verbs: every table a statement
// touches must appear in the pkg's declared `permissions['sqlite.tables']`.
// Returns an error message (without the verb prefix) for the first out-of-scope
// table, or `null` when all are allowed. Reused by both `host.dbQuery` (reads,
// via `readSourceTables`) and `host.dbExec` (writes, via `writeTargetTable`) so
// the scope check lives in exactly one place. Defense-in-depth over a
// single-user local ikenga.db, not a hard boundary.
async function checkSqliteTableScope(
	verb: string,
	pkgId: string,
	targets: string[]
): Promise<HostCallResult | null> {
	const allowed = await pkgSqliteTables(pkgId);
	if (!Array.isArray(allowed)) {
		return errResult(capUnavailableText(verb, allowed.unavailable), 'check-unavailable');
	}
	for (const t of targets) {
		if (!allowed.includes(t)) {
			return errResult(
				`${verb}: table '${t}' not in the pkg's declared sqlite.tables`,
				'scope-denied'
			);
		}
	}
	return null;
}

/** The error suffix for a host verb the headless daemon does not serve to a
 *  browser session (matches `host.pkgSidecarCall`'s wording). */
export const NOT_IN_BROWSER = 'not available in the browser yet';

/** Moved to `@/lib/transport/unavailable`; re-exported for existing callers. */
export { isUnavailableOnServer };

// Exported for unit tests (the verb's scope-gate + confirm + decline
// branches). Not part of the pkg-facing API — callers go through the
// AppBridge `oncalltool` path below.
export async function dispatchHostCall(
	pkgId: string,
	name: string,
	rawArgs: unknown
): Promise<HostCallResult> {
	const args = (rawArgs ?? {}) as Record<string, unknown>;

	if (name === 'host.pkgSidecarCall') {
		const sidecar = typeof args.sidecar === 'string' ? args.sidecar : null;
		if (!sidecar) {
			return errResult('host.pkgSidecarCall: missing required `sidecar` argument');
		}
		const callArgs = Array.isArray(args.args)
			? args.args.filter((a): a is string => typeof a === 'string')
			: [];
		const stdin = typeof args.stdin === 'string' ? args.stdin : undefined;
		const timeoutSecs = typeof args.timeoutSecs === 'number' ? args.timeoutSecs : undefined;

		let result: Awaited<ReturnType<typeof pkgSidecarCall>>;
		try {
			result = await pkgSidecarCall(pkgId, sidecar, callArgs, {
				stdin,
				timeoutSecs,
			});
		} catch (e) {
			const msg = (e as Error)?.message ?? String(e);
			return errResult(
				`host.pkgSidecarCall: ${isUnavailableOnServer(msg) ? 'not available in the browser yet' : msg}`
			);
		}

		if (!result.ok) {
			return {
				content: [
					{
						type: 'text',
						text: result.error ?? `sidecar ${sidecar} failed`,
					},
				],
				isError: true,
				structuredContent: {
					ok: false,
					error: result.error ?? null,
					stdout: result.stdout ?? null,
					stderr: result.stderr ?? null,
					exit_code: result.exit_code,
					timed_out: result.timed_out,
				},
			};
		}

		// Sidecars that follow the `pa-actions` convention emit one structured
		// JSON object per run on stdout. Try to parse so callers get the
		// typed payload; if the sidecar emits raw text, surface that
		// verbatim so debugging is still possible.
		let structured: Record<string, unknown>;
		const rawStdout = result.stdout ?? '';
		const lastLine = rawStdout
			.split('\n')
			.map((l) => l.trim())
			.filter(Boolean)
			.pop();
		try {
			structured = lastLine
				? (JSON.parse(lastLine) as Record<string, unknown>)
				: { ok: true, stdout: rawStdout };
		} catch {
			structured = { ok: true, stdout: rawStdout, stderr: result.stderr ?? '' };
		}
		return {
			content: [{ type: 'text', text: rawStdout }],
			structuredContent: structured,
		};
	}

	if (name === 'host.dbQuery') {
		// Read-path bridge (WP-04): lets an iframe pkg read the local `ikenga.db`
		// via the host's `db_query` Tauri command instead of an in-iframe
		// supabase-js client. `host.*` verbs bypass the kernel's scope
		// enforcement, so every guard happens here and fails closed — the same
		// guard stack `host.dbExec` runs, mirrored for reads:
		//   1. statement allowlist — only SELECT/WITH reads. `db_query` ALSO
		//      enforces this Rust-side (it runs on the read-only reader pool),
		//      but the FE check keeps the error close to the caller.
		//   2. `capabilities.sqlite` opt-in (same gate as `host.dbExec`).
		//   3. table-scope — every table the SELECT reads must be in the pkg's
		//      declared `permissions['sqlite.tables']` (see `readSourceTables`).
		//      Defense-in-depth over a single-user local ikenga.db, not a hard
		//      boundary.
		const sql = typeof args.sql === 'string' ? args.sql : null;
		if (!sql) {
			return errResult('host.dbQuery: missing required `sql` argument');
		}
		if (!/^\s*(select|with)\b/i.test(sql)) {
			return errResult('host.dbQuery: only SELECT/WITH read queries are allowed');
		}
		const sqliteCap = await pkgDeclaresSqlite(pkgId);
		if (sqliteCap.kind !== 'granted') {
			return capRefusal('host.dbQuery', sqliteCap, "pkg lacks the 'sqlite' capability");
		}
		const readTargets = readSourceTables(sql);
		if (readTargets.length === 0) {
			return errResult('host.dbQuery: could not identify the source table(s)');
		}
		const readScopeErr = await checkSqliteTableScope('host.dbQuery', pkgId, readTargets);
		if (readScopeErr) return readScopeErr;
		const params = Array.isArray(args.params) ? (args.params as SqlValue[]) : [];
		try {
			const rows = await pkgDbQuery(pkgId, sql, params);
			return {
				content: [{ type: 'text', text: `${rows.length} row(s)` }],
				structuredContent: { ok: true, rows },
			};
		} catch (e) {
			return errResult(`host.dbQuery failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.dbExec') {
		// Write-path bridge (local-store write-path WP): lets an iframe pkg write
		// to the local `ikenga.db` via the host's `db_exec` Tauri command, so the last
		// supabase-js dependency (the tasks status-update write) can be removed.
		// `host.*` verbs bypass the kernel's scope enforcement, so every guard
		// happens here and fails closed:
		//   1. statement allowlist — only INSERT/UPDATE/DELETE; SELECT/WITH belong
		//      on `host.dbQuery`, and DDL/ATTACH/PRAGMA/VACUUM are rejected.
		//   2. `capabilities.sqlite` opt-in (same gate as `host.dbQuery`).
		//   3. table-scope — the statement's target table must be in the pkg's
		//      declared `permissions['sqlite.tables']`. Defense-in-depth over a
		//      single-user local ikenga.db (see `writeTargetTable`), not a hard boundary.
		const sql = typeof args.sql === 'string' ? args.sql : null;
		if (!sql) {
			return errResult('host.dbExec: missing required `sql` argument');
		}
		if (!/^\s*(insert|update|delete)\b/i.test(sql)) {
			return errResult('host.dbExec: only INSERT/UPDATE/DELETE write statements are allowed');
		}
		const sqliteCap = await pkgDeclaresSqlite(pkgId);
		if (sqliteCap.kind !== 'granted') {
			return capRefusal('host.dbExec', sqliteCap, "pkg lacks the 'sqlite' capability");
		}
		const target = writeTargetTable(sql);
		if (!target) {
			return errResult('host.dbExec: could not identify the target table');
		}
		const writeScopeErr = await checkSqliteTableScope('host.dbExec', pkgId, [target]);
		if (writeScopeErr) return writeScopeErr;
		const params = Array.isArray(args.params) ? (args.params as SqlValue[]) : [];
		try {
			await pkgDbExec(pkgId, sql, params);
			return {
				content: [{ type: 'text', text: 'ok' }],
				structuredContent: { ok: true },
			};
		} catch (e) {
			return errResult(`host.dbExec failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.navigate') {
		const path = typeof args.path === 'string' ? args.path : null;
		if (!path) {
			return errResult('host.navigate: missing required `path` argument');
		}
		try {
			usePaneStore.getState().navigateFocused(path);
		} catch (e) {
			return errResult(`host.navigate failed: ${(e as Error).message ?? String(e)}`);
		}
		return {
			content: [{ type: 'text', text: 'navigated' }],
			structuredContent: { ok: true, path },
		};
	}

	// host.openFolder() — Studio's per-folder trust seam (WP-04). Pops the
	// native folder picker, then hands the chosen path to the shell-side trust
	// command (`pkg_studio_request_project_access`), which grants once-per-folder
	// (constant-time re-hit) or pops the trust prompt. Returns `{ granted, path }`
	// so the iframe can proceed only on a real grant. Cancelling the picker is a
	// soft no-op (`ok: false, cancelled: true`), never an error.
	if (name === 'host.openFolder') {
		let picked: string | null;
		try {
			const res = await openDialog({ directory: true, multiple: false });
			picked = typeof res === 'string' ? res : null;
		} catch (e) {
			return errResult(`host.openFolder failed: ${(e as Error).message ?? String(e)}`);
		}
		if (!picked) {
			return {
				content: [{ type: 'text', text: 'folder pick cancelled' }],
				structuredContent: { ok: false, cancelled: true, granted: false },
			};
		}
		try {
			const { granted } = await pkgStudioRequestProjectAccess(picked);
			return {
				content: [
					{
						type: 'text',
						text: granted ? `granted: ${picked}` : `denied: ${picked}`,
					},
				],
				structuredContent: { ok: true, granted, path: picked },
			};
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			return errResult(
				`host.openFolder failed: ${isUnavailableOnServer(msg) ? NOT_IN_BROWSER : msg}`
			);
		}
	}

	// host.pkg.setMenu({ items: [{id, label, icon?, badge?}] }) — pkg publishes
	// its current sidebar items to the shell. Shell renders them in the App-mode
	// sidebar when the focused pane is this pkg's route. Item clicks update the
	// active feature, which is re-emitted to the iframe via hostContext so the
	// pkg can swap its internal view.
	if (name === 'host.pkg.setMenu') {
		const rawItems = Array.isArray(args.items) ? args.items : [];
		const items: PkgMenuItem[] = [];
		for (const it of rawItems) {
			if (!it || typeof it !== 'object') continue;
			const obj = it as Record<string, unknown>;
			if (typeof obj.id !== 'string') continue;
			// Segmented view-switcher item (the locked `list-kanban-switch`
			// pattern): no top-level label; validated `options` are the mini-items.
			if (obj.kind === 'seg') {
				const rawOpts = Array.isArray(obj.options) ? obj.options : [];
				const options: NonNullable<PkgMenuItem['options']> = [];
				for (const o of rawOpts) {
					if (!o || typeof o !== 'object') continue;
					const opt = o as Record<string, unknown>;
					if (typeof opt.id !== 'string' || typeof opt.label !== 'string') continue;
					options.push({
						id: opt.id,
						label: opt.label,
						active: typeof opt.active === 'boolean' ? opt.active : undefined,
					});
				}
				if (options.length === 0) continue;
				items.push({
					id: obj.id,
					label: typeof obj.label === 'string' ? obj.label : '',
					kind: 'seg',
					options,
					section: typeof obj.section === 'string' ? obj.section : null,
					disabled: obj.disabled === true,
				});
				continue;
			}
			if (typeof obj.label !== 'string') continue;
			const item: PkgMenuItem = {
				id: obj.id,
				label: obj.label,
				icon: typeof obj.icon === 'string' ? obj.icon : null,
				badge: typeof obj.badge === 'string' || typeof obj.badge === 'number' ? obj.badge : null,
				section: typeof obj.section === 'string' ? obj.section : null,
				disabled: obj.disabled === true,
				active: typeof obj.active === 'boolean' ? obj.active : undefined,
			};
			// `subtitle` is presence-sensitive (see PkgMenuItem): an absent key is a
			// plain nav row, `null` is a header with no meta line. Only carry the key
			// through when the pkg actually published it — normalising it to `null`
			// unconditionally would turn every row into a header.
			if ('subtitle' in obj) {
				item.subtitle = typeof obj.subtitle === 'string' ? obj.subtitle : null;
			}
			items.push(item);
		}
		usePkgMenuStore.getState().setMenu(pkgId, items);
		// If the pkg hasn't been told an active feature yet, seed it to the
		// first item so the pkg has a sensible default to render before any
		// click happens. The pkg can override this at any time by sending its
		// own preferred default in the menu order. Seg containers are skipped —
		// their id is never a feature; only their options' ids are.
		const current = usePkgMenuStore.getState().activeFeatures[pkgId];
		const firstSelectable = items.find((i) => i.kind !== 'seg');
		if (!current && firstSelectable) {
			usePkgMenuStore.getState().setActiveFeature(pkgId, firstSelectable.id);
		}
		return {
			content: [{ type: 'text', text: `menu set: ${items.length} items` }],
			structuredContent: { ok: true, count: items.length },
		};
	}

	// host.pkg.setBadge({ dot?, count?, tooltip? } | null) — WP-11. A pkg pushes
	// (or clears, with `null`/no args) its own activity-bar status badge, e.g.
	// the git pkg's dirty/ahead-behind dot. Applies to this pkg's own rail icon
	// only — there's no cross-pkg badge write. Errors (e.g. the pkg has no rail
	// entry) surface as `ok: false` rather than throwing; the pkg-iframe-host
	// bridge dispatcher expects every handler to resolve.
	if (name === 'host.pkg.setBadge') {
		const raw = args.badge ?? args;
		let badge: { dot: boolean; count?: number | null; tooltip?: string | null } | null = null;
		if (raw && typeof raw === 'object') {
			const obj = raw as Record<string, unknown>;
			badge = {
				dot: obj.dot === true,
				count: typeof obj.count === 'number' ? obj.count : null,
				tooltip: typeof obj.tooltip === 'string' ? obj.tooltip : null,
			};
		}
		try {
			await pkgActivityBarSetBadge(pkgId, badge);
		} catch (e) {
			return errResult(`host.pkg.setBadge failed: ${(e as Error).message ?? String(e)}`);
		}
		return {
			content: [{ type: 'text', text: badge ? 'badge set' : 'badge cleared' }],
			structuredContent: { ok: true },
		};
	}

	// host.notify({ title, body? }) — WP-26. Raises an OS notification for the
	// pkg — the one out-of-pane signal that reaches the user while the shell
	// isn't focused, unlike `host.pkg.setBadge` above (an activity-bar dot,
	// invisible off-screen). First consumer is the meetings nudge (WP-15),
	// which must reach someone mid-call — exactly when Ikenga is not on
	// screen. Gated on `permissions.notify` containing `'send'`, mirroring the
	// `engine:invoke` shape `pkgDeclaresScope` already checks elsewhere in this
	// file (host.* verbs bypass kernel scope enforcement, so the check happens
	// here and fails closed). Rate-limited per pkg via `notifyRateLimited` so
	// a pkg can't turn a legitimate nudge into a denial-of-attention loop.
	if (name === 'host.notify') {
		const title = typeof args.title === 'string' ? args.title.trim() : '';
		if (!title) {
			return errResult('host.notify: missing required `title` argument');
		}
		const body = typeof args.body === 'string' ? args.body : undefined;
		const notifyScope = await pkgDeclaresScope(pkgId, 'notify', 'send');
		if (notifyScope.kind === 'unavailable') {
			return capRefusal('host.notify', notifyScope, '');
		}
		if (notifyScope.kind === 'denied') {
			return scopeDeniedResult("host.notify: pkg lacks the 'notify:send' scope");
		}
		if (notifyRateLimited(pkgId)) {
			return {
				content: [
					{ type: 'text', text: 'host.notify: rate limit exceeded (3 notifications per 60s)' },
				],
				isError: true,
				structuredContent: { ok: false, reason: 'rate-limited' },
			};
		}
		try {
			let granted = await isNotificationPermissionGranted();
			if (!granted) {
				granted = (await requestNotificationPermission()) === 'granted';
			}
			// A browser tab without OS permission still delivers: `sendNotification`
			// falls back to an in-app toast.
			if (!granted && !isBrowserHost()) {
				return {
					content: [{ type: 'text', text: 'host.notify: OS notification permission not granted' }],
					isError: true,
					structuredContent: { ok: false, reason: 'permission-denied' },
				};
			}
			await sendNotification({ title, body });
		} catch (e) {
			return errResult(`host.notify failed: ${(e as Error).message ?? String(e)}`);
		}
		return {
			content: [{ type: 'text', text: 'notification sent' }],
			structuredContent: { ok: true },
		};
	}

	// ─── host.sendToActiveSession — send prompt into active session (Issue #127) ───
	if (name === 'host.sendToActiveSession') {
		const prompt =
			typeof args.prompt === 'string'
				? args.prompt
				: typeof args.text === 'string'
					? args.text
					: null;
		if (!prompt) {
			return errResult('host.sendToActiveSession: missing required `prompt` or `text` argument');
		}

		const engineScope = await pkgDeclaresScope(pkgId, 'engine', 'invoke');
		if (engineScope.kind === 'unavailable') {
			return capRefusal('host.sendToActiveSession', engineScope, '');
		}
		if (engineScope.kind === 'denied') {
			return scopeDeniedResult("host.sendToActiveSession: pkg lacks the 'engine:invoke' scope");
		}

		try {
			// Choose by what is RUNNING, not by which tab is focused: a prompt may
			// only be typed into a live agent Ikenga can read (Claude, Codex, Gemini,
			// OpenCode), never a shell (where it would run as a command) or an agent
			// whose asking-state can't be told. The focused terminal is only a default
			// the person can change.
			const focusedView = usePaneStore.getState().focusedView();
			const preferredSessionId =
				focusedView && focusedView.kind === 'terminal' ? focusedView.sessionId : null;
			const targets = await readableAgentTargets(preferredSessionId);
			const blockedAgent = targets.length === 0 ? await blockedAgentName(preferredSessionId) : null;
			const { pkgName } = await pkgLinkContext(pkgId);

			// The host can type safely only on the desktop (the daemon has no
			// agent-typing command yet) and only a single line (a multi-line prompt
			// is flattened by the safe-typing path, losing its meaning). Otherwise
			// the dialog offers Copy. A running agent is also required.
			const canSend = !isBrowserHost() && !prompt.includes('\n') && targets.length > 0;

			// Nothing is typed without the person's own click in this dialog.
			const decision = await confirmPkgSend({
				pkgId,
				pkgName,
				prompt,
				targets,
				blockedAgent,
				canSend,
			});
			if (decision.action === 'cancel') {
				// With no agent to send to, the package still learns `no-active-session`
				// (the dialog only offered Copy); a real agent that the person declined
				// is `cancelled`.
				const reason = targets.length > 0 ? 'cancelled' : 'no-active-session';
				return {
					content: [
						{
							type: 'text',
							text:
								reason === 'cancelled'
									? 'host.sendToActiveSession: cancelled'
									: 'host.sendToActiveSession: no active session',
						},
					],
					structuredContent: { ok: false, reason },
				};
			}
			if (decision.action === 'copy') {
				return {
					content: [
						{
							type: 'text',
							text: 'Copied the prompt to the clipboard; it was not sent to an agent.',
						},
					],
					structuredContent: { ok: false, reason: 'copied-to-clipboard' },
				};
			}

			// Re-read the chosen terminal's foreground right before typing — it must
			// still be a readable agent, or the keystrokes could land in a shell.
			const { target } = decision;
			if (!(await stillReadableAgent(target.ptyId))) {
				return {
					content: [
						{
							type: 'text',
							text: 'host.sendToActiveSession: that session is no longer a readable agent',
						},
					],
					structuredContent: { ok: false, reason: 'session-changed' },
				};
			}

			// The one host command: it types via shared/terminal_say, which presses
			// Enter only once the line stands alone in the agent's input box and
			// nothing is being asked — so it can never answer an open permission
			// request. It re-reads the live foreground and only types a readable
			// agent (never a shell), so this is authoritative.
			const result = await pkgSendToAgent({ prompt, preferredPtyId: target.ptyId });
			if (result.sent) {
				return {
					content: [{ type: 'text', text: `prompt sent to ${target.title}` }],
					structuredContent: { ok: true, threadId: target.sessionId },
				};
			}
			// Not sent: keep the text for the person (clipboard) and tell the
			// package why, in the host's words.
			const why = result.reason ?? 'It could not be sent.';
			try {
				await navigator.clipboard?.writeText(prompt);
			} catch {
				// Best effort; the message still explains what happened.
			}
			return {
				content: [{ type: 'text', text: `${why} The prompt was copied to the clipboard instead.` }],
				structuredContent: { ok: false, reason: 'not-sent', message: why },
			};
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			return errResult(`host.sendToActiveSession failed: ${msg}`);
		}
	}

	// ─── approve-gate verbs (host.paActions.*) — WP-18a + outbox redesign ───────
	// Thin wrappers over the tested `pa_actions_*` Rust commands, for the
	// com.ikenga.outbound pkg — the one Outbox queue since the shell approve-gate
	// panel was retired (plans/outbox-redesign D-01, frozen shell ↔ pkg contract
	// G-CONTRACT). The pkg never gets raw write access to pa_action_drafts —
	// merge/fold/commit/event/wake/normalisation stay Rust-owned. Every verb is
	// gated on the `engine:invoke` scope `host.sendToActiveSession` uses (host.*
	// verbs bypass kernel scope enforcement, so the check happens here and fails
	// closed). The bridge helper resolves only when `structuredContent.ok ===
	// true`; a failure carries `ok: false`, the raw `error` (share refusals keep
	// their `<code>: ` prefix, e.g. `draft_changed: …`) and `message`, the same
	// text as a sentence a person can read (`draftActionErrorMessage`).
	//
	//   list({ status? })            → { ok, rows: PaActionDraftRow[], inShare }
	//   update({ draftId, patch })   → { ok }   patch: contract keys only, typed
	//   commit({ draftId, seen? })   → { ok }   seen: the row shown (share binding)
	//   reject({ draftId, reason? }) → { ok }
	//   retry({ draftId })           → { ok }
	//
	// Everything goes through the `paActions*` wrappers, so inside a share the
	// request rides the share transport and the box broker gates it (Operator
	// role, per-person outreach rows, the ledger approval on commit).
	if (name.startsWith('host.paActions.')) {
		const verb = name.slice('host.paActions.'.length);
		if (!['list', 'update', 'commit', 'reject', 'retry'].includes(verb)) {
			return errResult(`unknown host tool: ${name}`);
		}
		const draftId = typeof args.draftId === 'string' && args.draftId ? args.draftId : null;
		if (verb !== 'list' && !draftId) {
			return errResult(`${name}: missing required \`draftId\` argument`);
		}
		if (verb === 'list' && args.status !== undefined && args.status !== null) {
			if (typeof args.status !== 'string') {
				return errResult(`${name}: \`status\` must be a string`);
			}
		}
		// Argument shapes are checked before the scope so a malformed call never
		// reaches the kernel, mirroring the draftId check above.
		let patch: Parameters<typeof paActionsUpdate>[1] | undefined;
		let seen: Parameters<typeof paActionsCommit>[1];
		let reason: string | undefined;
		if (verb === 'update') {
			const p = paActionPatchFromArgs(args.patch);
			if (!p.ok) return errResult(`${name}: ${p.error}`);
			patch = p.value;
		} else if (verb === 'commit') {
			const p = paDraftSeenFromArgs(args.seen);
			if (!p.ok) return errResult(`${name}: ${p.error}`);
			seen = p.value;
		} else if (verb === 'reject') {
			const p = rejectReasonFromArgs(args.reason);
			if (!p.ok) return errResult(`${name}: ${p.error}`);
			reason = p.value;
		}
		const engineScope = await pkgDeclaresScope(pkgId, 'engine', 'invoke');
		if (engineScope.kind === 'unavailable') {
			return capRefusal(name, engineScope, '');
		}
		if (engineScope.kind === 'denied') {
			return scopeDeniedResult(`${name}: pkg lacks the 'engine:invoke' scope`);
		}
		try {
			if (verb === 'list') {
				const status = typeof args.status === 'string' ? args.status : undefined;
				const rows = await paActionsList(status);
				return {
					content: [{ type: 'text', text: `${rows.length} draft(s)` }],
					structuredContent: { ok: true, rows, inShare: currentShare() !== null },
				};
			}
			const id = draftId as string;
			if (verb === 'commit') {
				// Outside a share `seen` is not needed; it is passed only when given.
				await (seen ? paActionsCommit(id, seen) : paActionsCommit(id));
			} else if (verb === 'reject') {
				await (reason ? paActionsReject(id, reason) : paActionsReject(id));
			} else if (verb === 'retry') {
				await paActionsRetry(id);
			} else {
				await paActionsUpdate(id, patch as NonNullable<typeof patch>);
			}
			return {
				content: [{ type: 'text', text: `${verb} ${id}` }],
				structuredContent: { ok: true },
			};
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			return {
				content: [{ type: 'text', text: `${name} failed: ${msg}` }],
				isError: true,
				structuredContent: { ok: false, error: msg, message: draftActionErrorMessage(e) },
			};
		}
	}

	// ─── agent-ops host bridge (WP-09 / G-TRIGGER) ──────────────────────────────
	// The privileged hops the agent-ops iframe can't make: trigger a run on the
	// always-on cron daemon, flip a job's enabled flag, read the daemon's
	// config + state files. All gated on `capabilities.agentOps` (host.* verbs
	// bypass kernel scope enforcement, so the check happens here, fails closed).
	// The Rust commands always resolve a structured `{ ok, ... }` payload (typed
	// `code` on failure), which we pass through verbatim as structuredContent so
	// the pkg branches on `ok` — a daemon-down / disabled result is NOT a call
	// error, only gate/arg/exception failures use the isError envelope.
	if (name === 'host.agentOps.runNow') {
		const jobId = typeof args.jobId === 'string' ? args.jobId : null;
		if (!jobId) {
			return errResult('host.agentOps.runNow: missing required `jobId` argument');
		}
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal('host.agentOps.runNow', agentOpsCap, "pkg lacks the 'agentOps' capability");
		}
		try {
			const res = (await agentOpsRunNow(jobId)) as Record<string, unknown>;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok ? `triggered ${jobId}` : `run-now: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			return errResult(
				`host.agentOps.runNow failed: ${isUnavailableOnServer(msg) ? NOT_IN_BROWSER : msg}`
			);
		}
	}

	if (name === 'host.agentOps.tailRun') {
		const jobId = typeof args.jobId === 'string' ? args.jobId : null;
		if (!jobId) {
			return errResult('host.agentOps.tailRun: missing required `jobId` argument');
		}
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal(
				'host.agentOps.tailRun',
				agentOpsCap,
				"pkg lacks the 'agentOps' capability"
			);
		}
		try {
			const offset = typeof args.offset === 'number' ? args.offset : undefined;
			const res = (await agentOpsTailRun(jobId, offset)) as unknown as Record<string, unknown>;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok
							? `tail ${jobId} @${res?.nextOffset ?? 0}`
							: `tail-run: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			return errResult(`host.agentOps.tailRun failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.agentOps.setEnabled') {
		const jobId = typeof args.jobId === 'string' ? args.jobId : null;
		if (!jobId) {
			return errResult('host.agentOps.setEnabled: missing required `jobId` argument');
		}
		if (typeof args.enabled !== 'boolean') {
			return errResult('host.agentOps.setEnabled: missing required boolean `enabled` argument');
		}
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal(
				'host.agentOps.setEnabled',
				agentOpsCap,
				"pkg lacks the 'agentOps' capability"
			);
		}
		try {
			const res = (await agentOpsSetEnabled(jobId, args.enabled)) as Record<string, unknown>;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok
							? `${jobId} enabled=${args.enabled}`
							: `setEnabled: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			return errResult(`host.agentOps.setEnabled failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.agentOps.listJobs') {
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal(
				'host.agentOps.listJobs',
				agentOpsCap,
				"pkg lacks the 'agentOps' capability"
			);
		}
		try {
			const res = (await agentOpsListJobs()) as Record<string, unknown>;
			const jobs = Array.isArray(res?.jobs) ? res.jobs.length : 0;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok ? `${jobs} job(s)` : `listJobs: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			return errResult(`host.agentOps.listJobs failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.agentOps.upsertJob') {
		const job = args.job && typeof args.job === 'object' ? args.job : null;
		if (!job) {
			return errResult('host.agentOps.upsertJob: missing required `job` object');
		}
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal(
				'host.agentOps.upsertJob',
				agentOpsCap,
				"pkg lacks the 'agentOps' capability"
			);
		}
		try {
			const res = (await agentOpsUpsertJob(job)) as Record<string, unknown>;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok ? `upserted ${res.jobId}` : `upsertJob: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			return errResult(`host.agentOps.upsertJob failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	if (name === 'host.agentOps.deleteJob') {
		const jobId = typeof args.jobId === 'string' ? args.jobId : null;
		if (!jobId) {
			return errResult('host.agentOps.deleteJob: missing required `jobId` argument');
		}
		const agentOpsCap = await pkgDeclaresAgentOps(pkgId);
		if (agentOpsCap.kind !== 'granted') {
			return capRefusal(
				'host.agentOps.deleteJob',
				agentOpsCap,
				"pkg lacks the 'agentOps' capability"
			);
		}
		try {
			const res = (await agentOpsDeleteJob(jobId)) as Record<string, unknown>;
			return {
				content: [
					{
						type: 'text',
						text: res?.ok ? `deleted ${jobId}` : `deleteJob: ${res?.error ?? 'failed'}`,
					},
				],
				structuredContent: res,
			};
		} catch (e) {
			return errResult(`host.agentOps.deleteJob failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	// ── host.fetch — mediated outbound HTTP proxy (ADR-017, WP-04) ──────────
	// TRUSTED-only. The shell makes the request + attaches auth from Stronghold;
	// the credential NEVER enters the iframe. The FE branch is THIN — it
	// validates arg shape + does the fail-fast capability/trust pre-check, then
	// forwards to `pkg_fetch` which does ALL enforcement Rust-side (URL allowlist,
	// SSRF guard, redirect handling, size cap, credential injection). A hostile
	// iframe that skips these FE checks still hits the authoritative Rust gate.
	if (name === 'host.fetch') {
		const url = typeof args.url === 'string' ? args.url : null;
		if (!url) {
			return errResult('host.fetch: missing required `url` argument');
		}
		// Browser session (gap audit rank 22): `pkg_fetch` is not served, and
		// the served `pkg_is_trusted_for_elevated` always answers false there —
		// which surfaced as a misleading "not trusted" refusal. Say what's true.
		if (isRemoteWebSession()) {
			return errResult(`host.fetch: ${NOT_IN_BROWSER}`);
		}
		// Gate FE-side as `pkgDeclaresCapability('http') && pkgIsTrustedForElevated`
		// (fail-fast UX; the Rust command re-checks both server-side).
		const httpCap = await pkgDeclaresHttp(pkgId);
		if (httpCap.kind !== 'granted') {
			return capRefusal('host.fetch', httpCap, "pkg lacks the 'http' capability");
		}
		if (!(await pkgIsTrustedForElevated(pkgId))) {
			return errResult('host.fetch: pkg is not trusted for elevated capabilities');
		}
		try {
			const res = await pkgFetch(pkgId, {
				url,
				method: typeof args.method === 'string' ? args.method : undefined,
				headers: isStringRecord(args.headers) ? args.headers : undefined,
				body:
					typeof args.body === 'string' || (args.body !== null && typeof args.body === 'object')
						? (args.body as string | Record<string, unknown> | unknown[])
						: undefined,
				timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
			});
			return {
				content: [
					{
						type: 'text',
						text: res.ok ? `${res.status} ${url}` : `host.fetch: ${res.reason ?? 'failed'}`,
					},
				],
				structuredContent: res as unknown as Record<string, unknown>,
				isError: res.ok === false,
			};
		} catch (e) {
			return errResult(`host.fetch failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	// ── host.invoke — scoped named-command passthrough (ADR-017, WP-05) ─────
	// TRUSTED-only. Runs a small allowlist of NAMED commands from
	// `capabilities.invoke.commands` (D-06: invoke's OWN field, not
	// permissions["shell.execute"]). NOT a general shell. Rust re-checks trust +
	// the allowlist; the FE checks are fail-fast UX only.
	if (name === 'host.invoke') {
		const command = typeof args.command === 'string' ? args.command : null;
		if (!command) {
			return errResult('host.invoke: missing required `command` argument');
		}
		// Browser session (gap audit rank 22): see host.fetch above.
		if (isRemoteWebSession()) {
			return errResult(`host.invoke: ${NOT_IN_BROWSER}`);
		}
		const invokeCap = await pkgDeclaresInvoke(pkgId, command);
		if (invokeCap.kind !== 'granted') {
			return capRefusal(
				'host.invoke',
				invokeCap,
				`'${command}' not in the pkg's capabilities.invoke.commands`
			);
		}
		if (!(await pkgIsTrustedForElevated(pkgId))) {
			return errResult('host.invoke: pkg is not trusted for elevated capabilities');
		}
		const invokeArgs = Array.isArray(args.args)
			? args.args.filter((a): a is string => typeof a === 'string')
			: [];
		try {
			const res = await pkgInvoke(pkgId, command, invokeArgs);
			return {
				content: [
					{
						type: 'text',
						text: res.ok
							? `ok (exit ${res.exitCode ?? 0})`
							: `host.invoke: ${res.error ?? 'failed'}`,
					},
				],
				structuredContent: res as unknown as Record<string, unknown>,
				isError: res.ok === false,
			};
		} catch (e) {
			return errResult(`host.invoke failed: ${(e as Error).message ?? String(e)}`);
		}
	}

	return errResult(`unknown host tool: ${name}`);
}

/** Narrow an unknown value to a `Record<string, string>` (all string values).
 *  Used by `host.fetch` to accept only string→string header maps. */
function isStringRecord(v: unknown): v is Record<string, string> {
	if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
	return Object.values(v as Record<string, unknown>).every((x) => typeof x === 'string');
}

/** `reason` is additive: set only on capability refusals (the contract's
 *  `HostRefusalReason`); other failures keep their exact shape. */
function errResult(message: string, reason?: HostRefusalReason): HostCallResult {
	return {
		content: [{ type: 'text', text: message }],
		isError: true,
		structuredContent: reason
			? { ok: false, error: message, reason }
			: { ok: false, error: message },
	};
}

// The real iframe + AppBridge renderer. When the pool is ON this is mounted
// ONCE per surface inside `<PkgIframeLayer>` (outside the pane tree) and floated
// over the claiming placeholder's rect, so it survives every pane-layer
// unmount. When the pool is OFF (or there's no pane scope — e.g. the smoke
// route) it's rendered inline by the `PkgIframeHost` wrapper below, exactly as
// before. All the host-context re-emit machinery (theme observer, project
// switch, roster/operator, active-feature) lives here and keeps firing for
// pooled surfaces because this component stays mounted for the surface's life.
export function PkgIframeHostInner({
	pkgId,
	source,
	route,
	onInitialized,
	refreshTick,
}: PkgIframeHostProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	// The pkg sub-route this pane mounted at (e.g. `/runs`), captured in a ref so
	// the fetch effect can read the latest without a reload on every sub-route
	// change. The opaque frame can't read `window.parent.location`, so the shell
	// injects this as `window.__ikengaPkgRoute` for packages that deep-link a
	// sub-view (e.g. agent-ops /schedule vs /runs).
	const routeRef = useRef(route);
	routeRef.current = route;
	const [srcDoc, setSrcDoc] = useState<string | null>(null);
	const [baseUrl, setBaseUrl] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [tokenForRevoke, setTokenForRevoke] = useState<string | null>(null);
	// Dev-mode: `Kernel::reload_pkg` emits a `pkg-reloaded` Tauri event after
	// the kernel finishes re-registering. Bumping this counter re-runs the
	// fetch effect below, which mints a fresh token + new srcDoc; that in turn
	// re-runs the bridge effect because srcDoc is in its dep array. Net effect:
	// the iframe remounts cleanly without us tearing down the React tree.
	const [reloadKey, setReloadKey] = useState(0);
	// ── WP-45 · D-08 pkg-view states ─────────────────────────────────────
	// `handshakeDone` flips when the AppBridge fires `initialized` (the view
	// answered `ui/initialize`) — drives the `pkg-loading` overlay's step
	// list. `handshakeTimedOut` lets the overlay step aside after
	// HANDSHAKE_OVERLAY_TIMEOUT_MS so a view that never initialises renders
	// exactly as it did before (not a crash). `blocked` is set by the CSP
	// listener (Step 2b); `pendingReview` by the consent probe on error.
	const [handshakeDone, setHandshakeDone] = useState(false);
	const [handshakeTimedOut, setHandshakeTimedOut] = useState(false);
	const [blocked, setBlocked] = useState<PkgBlockedInfo | null>(null);
	const [pendingReview, setPendingReview] = useState<PkgTrustReview | null>(null);
	const [consentBusy, setConsentBusy] = useState(false);
	const [consentError, setConsentError] = useState<string | null>(null);
	const [sidecarRestarting, setSidecarRestarting] = useState(false);
	// Ref guard so a double click on Allow can't send two approvals while
	// the first is in flight (state lags a render behind).
	const consentBusyRef = useRef(false);
	// "Boot window closed" — the view initialised OR the loading overlay
	// stepped aside (load grace / timeout). Readable from the CSP listener
	// without re-subscribing it on every flip; a script violation only takes
	// the view down while this is false (`isBlockingViolation`).
	const handshakeDoneRef = useRef(false);
	// Supervised-sidecar status (`pkg://lifecycle`, emitted by
	// `pkg/lifecycle.rs`). Pkgs with no long-lived sidecar never leave
	// `booting`, so only an `error` shows the strip. Browser builds have no
	// lifecycle channel — pass null so the hook never calls `listen()`.
	const sidecar = usePkgLifecycle(isTauri() ? pkgId : null);
	const reloadView = () => setReloadKey((k) => k + 1);
	const bridgeRef = useRef<AppBridge | null>(null);
	// We mint the auth token once per mount and reuse it across re-renders.
	const authTokenRef = useRef<string>('');
	// Stable id for this host instance, so the cross-pane storage relay can tell
	// a write it originated from one it should push into its own frame.
	const hostInstanceId = useRef(++pkgHostInstanceCounter).current;
	// Resolved by the host when the pkg declared `capabilities.supabase`.
	// Stored in a ref so theme-flip rebuilds reuse the same value without
	// forcing the bridge to reconnect.
	const supabaseConfigRef = useRef<{ url: string; anonKey: string } | null>(null);
	// Resolved named secrets (ADR-017) when the pkg declared
	// `capabilities.secrets` AND is trusted-for-elevated. Same ref pattern as
	// supabase so theme-flip / host-context-changed re-emits carry the values
	// without a bridge reconnect; a vault edit re-resolves on the next mount.
	const secretsConfigRef = useRef<{
		values: Record<string, string>;
		missing: string[];
	} | null>(null);

	// Appearance reactivity (theme / mode / tint / workspace) is handled by a
	// MutationObserver on the <html> data-* attributes in Step 3 below, NOT by
	// subscribing to store fields. Reason: `mode:'system'` resolves to light|
	// dark on OS `prefers-color-scheme` flips WITHOUT any store value changing —
	// only the resolved `<html data-mode>` attribute flips. Observing the DOM
	// (the same :root `cssVariablesSnapshot()` reads) catches every case.

	// Active suite-feature for this pkg — driven by the shell sidebar via
	// `usePkgMenuStore.setActiveFeature`. We push it into hostContext so the
	// iframe can swap its mounted view in response.
	const activeFeature = usePkgMenuStore((s) => s.activeFeatures[pkgId]);

	// Active project — a project switch re-reads the roster file and re-pushes
	// hostContext so the Tasks pkg receives the new project's roster (WP-16b) and
	// every pkg receives the new `royaltiSuite.activeProject` (WP-10). Select the
	// individual primitive fields (id / name / root_path) rather than the whole
	// object so unrelated project field changes don't spuriously re-render, and
	// so a project switch that keeps `root_path` null (Default → another rootless
	// project) still re-emits via the widened `activeProjectId` dependency.
	// `activeProjectId` / `activeProjectName` are subscribed purely as reactive
	// triggers so the Step-3 re-emit effect re-runs on a project switch (the
	// snapshot value itself is sampled via `activeProjectSnapshot()` at emit
	// time). `activeProjectRoot` additionally drives the roster-fetch effect.
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const activeProjectName = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.display_name ?? null
	);
	const activeProjectRoot = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.root_path ?? null
	);

	// The resolved roster for the active project, read from disk and cached in a
	// ref so theme/appearance re-emits don't trigger a fresh file read. Updated
	// only when `activeProjectRoot` changes (project switch) or on first mount.
	// `null` means "absent or malformed — use static fallback".
	const rosterRef = useRef<TasksRoster | null>(null);
	// Bumped each time the roster fetch RESOLVES. The Step-3 re-emit keys on
	// this (not on the project id) so a project switch pushes the NEW project's
	// roster — keying on the id alone re-emitted before the async read landed,
	// delivering the previous project's roster (caught in WP-16b live-verify).
	const [rosterGen, setRosterGen] = useState(0);

	// Operator identity for `hostContext.operator`: the onboarding display name
	// (`useShellStore().userName`), falling back to the OS username via the
	// `os_username` Tauri command when unset. `undefined` means UNKNOWN — never
	// fabricate a default identity (per the schema's fail-safe contract).
	// Resolved async (the OS-username lookup is a Tauri command) and cached in
	// a ref like supabase/secrets so appearance re-emits reuse it without
	// re-resolving; the Step-3 re-emit keys on `operatorGen` for the same
	// reason `rosterGen` exists — a plain dep on `userName` would re-push
	// before the async fallback resolved.
	const operatorRef = useRef<OperatorIdentity | undefined>(undefined);
	const [operatorGen, setOperatorGen] = useState(0);
	const userName = useShellStore((s) => s.userName);

	// Stabilize onInitialized via ref so effect deps stay constant. Without
	// this, every parent re-render recreates the callback → effect re-runs →
	// bridge is torn down + reattached, and we miss the iframe's initialize.
	const onInitializedRef = useRef(onInitialized);
	useEffect(() => {
		onInitializedRef.current = onInitialized;
	}, [onInitialized]);

	// Roster fetch: read .atelier/skill-tasks/roster.json from the active
	// project root whenever the project switches (or on first mount). Parses
	// and validates the JSON; invalid/absent → rosterRef stays null so the
	// Tasks pkg falls back to its static defaults. The shell passes the roster
	// through verbatim without transformation, as required by §Roster-config.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			let next: TasksRoster | null = null;
			try {
				const raw = await skillRosterRead(activeProjectRoot);
				if (cancelled) return;
				if (raw) {
					const parsed = JSON.parse(raw) as unknown;
					// Validate: both arrays must be present and non-empty.
					const obj = parsed as Record<string, unknown>;
					if (
						obj &&
						typeof obj === 'object' &&
						Array.isArray(obj.humans) &&
						obj.humans.length > 0 &&
						Array.isArray(obj.agents) &&
						obj.agents.length > 0
					) {
						next = parsed as TasksRoster;
					}
				}
			} catch {
				// fall through with next = null (absent/malformed → static fallback)
			}
			if (cancelled) return;
			rosterRef.current = next;
			// Signal the Step-3 re-emit that a (possibly changed) roster is ready.
			setRosterGen((g) => g + 1);
		})();
		return () => {
			cancelled = true;
		};
	}, [activeProjectRoot]);

	// Operator resolution: onboarding `userName` if set, else the OS username.
	// Re-resolves whenever `userName` changes (e.g. the user fills it in from
	// onboarding after a pkg pane is already mounted).
	useEffect(() => {
		let cancelled = false;
		(async () => {
			const trimmed = userName.trim();
			let id = trimmed;
			if (!id) {
				try {
					id = (await osUsername()).trim();
				} catch {
					id = '';
				}
			}
			if (cancelled) return;
			operatorRef.current = id ? { id } : undefined;
			setOperatorGen((g) => g + 1);
		})();
		return () => {
			cancelled = true;
		};
	}, [userName]);

	// Step 1: read the iframe HTML + mint a subresource token (per-mount).
	// `reloadKey` is included so the dev-mode `pkg-reloaded` event re-runs
	// this effect — the manifest may have changed `ui.routes[].source` or
	// any other surface that affects the pkg-content output. `refreshTick` is
	// included for the same reason: it's the pooled surface's mirror of the
	// owning pane's `refreshTicks[paneId]` (see `iframe-pool.ts`), bumped by
	// the toolbar refresh button. For a pooled pkg pane this component stays
	// mounted across a refresh (the in-pane placeholder reclaims the SAME
	// live surface rather than orphaning it), so without `refreshTick` here
	// "refresh" would be a silent no-op — the fetch effect below is the only
	// thing that actually tears down the old token/bridge and stands up a new
	// one.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey/refreshTick are trigger-only deps (not read in the body) — bumping either must re-run this effect to refetch + remint, which is the whole point.
	useEffect(() => {
		let dropped = false;
		authTokenRef.current = mintPkgToken();
		// WP-45: every (re)load starts from `pkg-loading` — clears a prior
		// crash / block so "Reload view" actually leaves those states.
		setError(null);
		setBlocked(null);
		setPendingReview(null);
		setHandshakeDone(false);
		setHandshakeTimedOut(false);
		handshakeDoneRef.current = false;
		consentBusyRef.current = false;
		(async () => {
			try {
				// One-time carry-over of saved package state into the host store. The
				// page is filled from that store, so it has to be there first.
				await ensurePkgStorageCarryover();
				if (dropped) return;
				const handle = await pkgContentHtml(pkgId, source);
				if (dropped) {
					// Effect re-ran before we got the HTML back; drop this one.
					await pkgContentRevoke(handle.token).catch(() => {});
					return;
				}
				supabaseConfigRef.current = handle.supabase ?? null;
				secretsConfigRef.current = handle.secrets ?? null;
				setTokenForRevoke(handle.token);
				setBaseUrl(handle.baseUrl);
				// Seed the page's synthetic localStorage before its code runs. On
				// desktop the content server already baked the seed from the SQLite
				// store. In a browser session the daemon has no per-package store, so
				// it baked an empty placeholder — fill it here from the host page's
				// own localStorage (the storage client's browser backend), escaped
				// the same way, so a browser-session package keeps its saved state.
				let html = handle.html;
				if (isBrowserHost()) {
					try {
						const seed = await storeReadAll(pkgId);
						if (!dropped) {
							// A FUNCTION replacement: a string replacement would treat `$&`,
							// `$'`, `` $` `` and `$n` in the seeded value as pattern refs
							// (safeSeedJson escapes `<>&` and the line separators, not `$`),
							// so a stored value containing `$'` would splice the rest of the
							// page into the script. A replacer function's return is inserted
							// verbatim, with no `$` substitution.
							const seedScript = `window.__ikengaPkgStorageSeed=${safeSeedJson(seed)}`;
							html = html.replace('window.__ikengaPkgStorageSeed={}', () => seedScript);
						}
					} catch {
						// leave the empty placeholder; the page starts with no stored keys
					}
					if (dropped) {
						await pkgContentRevoke(handle.token).catch(() => {});
						return;
					}
				}
				// Tell the frame which sub-route it mounted at. The opaque origin
				// blocks `window.parent.location`, so a package that keys its initial
				// view off the path (agent-ops /schedule vs /runs) reads this global
				// instead. Injected right after <head>, before the package bundle at
				// the bottom of <body> runs. `<` escaped so a value can't close the
				// tag (routePath is shell-controlled, but escape regardless).
				const routeLit = JSON.stringify(routeRef.current ?? '/').replace(/</g, '\\u003c');
				const routeScript = `<script>window.__ikengaPkgRoute=${routeLit};</script>`;
				html = html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${routeScript}`);
				setSrcDoc(html);
			} catch (e) {
				if (!dropped) setError((e as Error).message ?? String(e));
			}
		})();
		return () => {
			dropped = true;
			// Token revoke handled by the unmount-only effect below so the order is
			// bridge-teardown → revoke. If we revoked here, an in-flight bridge
			// request could 404 mid-teardown.
		};
	}, [pkgId, source, reloadKey, refreshTick]);

	// Step 1c: register the iframe with the iyke iframe registry, keyed by
	// pkg id (the pkg route catch-all has no real pane id — see
	// routes/pkg/$pkgId/$.tsx). The iyke bridge resolves `--pane <pkgId>`
	// directly and maps pane-leaf ids showing a /pkg/<pkgId>/ route to this
	// registration. Because srcdoc iframes are same-origin and never send the
	// iyke `hello`, the bridge serves dom/click/type/wait for this
	// registration host-side against contentDocument (no postMessage bridge
	// needed), and `{__iyke:true, kind:'state'}` postMessages from the pkg
	// land in `reg.state` for `iyke iframe-state`. If the same pkg is mounted
	// in two panes the last mount wins — acceptable for a debug surface.
	useEffect(() => {
		const el = iframeRef.current;
		if (!el || !srcDoc) return;
		return registerIykeIframe(pkgId, el, 'pkg-iframe');
	}, [srcDoc, pkgId]);

	// Step 1b (dev-mode): listen for `Kernel::reload_pkg` events and bump the
	// reload counter when our pkg id matches. Only one listener per host
	// instance — the event channel is global, the filter happens in JS.
	useEffect(() => {
		// `ikenga dev` hot-reload is a native-shell concept and there is no
		// browser counterpart. Without this guard `listen()` reaches straight
		// into `__TAURI_INTERNALS__` and rejects, and because nothing awaits
		// the promise that surfaces as an unhandled rejection on EVERY pkg
		// pane mount in a remote session. Same guard as
		// `lib/window/detached-surfaces.ts` and `lib/use-screenshot-listener.ts`.
		if (!isTauri()) return;
		let unlisten: UnlistenFn | null = null;
		let cancelled = false;
		listen<PkgReloadedEvent>('pkg-reloaded', (ev) => {
			if (cancelled) return;
			if (ev.payload?.pkg_id !== pkgId) return;
			setReloadKey((k) => k + 1);
		})
			.then((fn) => {
				if (cancelled) {
					fn();
					return;
				}
				unlisten = fn;
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, [pkgId]);

	// Step 2: connect AppBridge once the iframe is loaded.
	useEffect(() => {
		if (!srcDoc) return;
		const iframe = iframeRef.current;
		if (!iframe) return;

		let bridge: AppBridge | null = null;
		let teardown: (() => void) | null = null;
		// Race-safety state (per effect instance):
		// - `didConnect` makes onLoad idempotent: WebKit fires `load`
		//   synchronously as `srcDoc` is assigned during React commit AND we
		//   also invoke onLoad ourselves on a readyState==='complete' doc, so
		//   without this guard a single effect could build two bridges (two
		//   live `message` listeners). Guarantee: at most one bridge per effect.
		// - `connectPromise` captures the in-flight `bridge.connect(transport)`.
		//   `connect()` calls `transport.start()` (which does the
		//   `window.addEventListener('message', …)`) ASYNCHRONOUSLY, so a
		//   teardown that runs before `start()` and calls `bridge.close()`
		//   (removeEventListener) is a no-op and orphans the listener. Teardown
		//   therefore chains the close AFTER connect settles.
		// - `disposed` short-circuits the connect-failure `setError` once the
		//   effect has already been cleaned up.
		let didConnect = false;
		let connectPromise: Promise<unknown> | null = null;
		let disposed = false;

		const onLoad = () => {
			if (didConnect) return;
			if (!iframe.contentWindow) return;
			didConnect = true;
			const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow);
			bridge = new AppBridge(null, HOST_INFO, hostCapabilities(), {
				hostContext: buildHostContext({
					pkgId,
					authToken: authTokenRef.current,
					supabase: supabaseConfigRef.current,
					secrets: secretsConfigRef.current,
					operator: operatorRef.current,
					suite: {
						activeFeature: usePkgMenuStore.getState().activeFeatures[pkgId],
						activeProject: activeProjectSnapshot(),
						// Inject the roster at connect time so the first
						// `onContextChange` the pkg receives already carries it.
						// rosterRef.current is populated by the roster-fetch effect
						// that runs before this bridge-connect effect (Step 1 deps
						// fire before Step 2 because srcDoc gates Step 2).
						...(rosterRef.current ? { tasksRoster: rosterRef.current } : {}),
					},
				}),
			});
			bridge.oncalltool = (async (params) => {
				// host.* tools are dispatched by the shell directly, *before*
				// any pkg-MCP-server lookup. This is the path pkg iframes use to
				// invoke their declared sidecars, navigate the focused pane, and
				// surface notifications back to the shell. Without this branch
				// every host.* call would fall through to pkg_mcp_call and fail
				// for pkgs that don't ship an MCP server (which is most of them).
				if (params.name.startsWith('host.')) {
					return await dispatchHostCall(pkgId, params.name, params.arguments ?? {});
				}
				let result: Awaited<ReturnType<typeof pkgMcpCall>>;
				try {
					result = await pkgMcpCall(pkgId, params.name, params.arguments ?? {});
				} catch (e) {
					const msg = (e as Error)?.message ?? String(e);
					return {
						content: [
							{
								type: 'text' as const,
								text: isUnavailableOnServer(msg) ? 'not available in the browser yet' : msg,
							},
						],
						isError: true,
					};
				}
				if (!result.ok) {
					// The MCP call failed at the host; surface as an MCP-level tool
					// error so the iframe can render appropriately.
					return {
						content: [
							{
								type: 'text' as const,
								text: result.error ?? 'unknown error',
							},
						],
						isError: true,
					};
				}
				// Pass the sidecar's tool-call result through verbatim so callers
				// see both `content[]` and `structuredContent` (the wrapper UI
				// relies on the latter). Fall back to an empty content array if
				// a sidecar returns nothing — the AppBridge schema requires
				// `content` to be present.
				const tr = (result.result as Record<string, unknown> | null | undefined) ?? {};
				return {
					...tr,
					content: Array.isArray((tr as { content?: unknown }).content)
						? (tr as { content: unknown[] }).content
						: [],
				};
				// The CallToolResult union is more specific than what we can
				// statically prove from a runtime JSON value; trust the sidecar
				// here and cast at the boundary.
			}) as AppBridge['oncalltool'];
			if (isBrowserHost()) {
				// The sandbox has no allow-popups / allow-downloads (see the header
				// note), so a pkg's link or export goes through the host.
				bridge.onopenlink = async (params) => hostOpenLink(params.url, await pkgLinkContext(pkgId));
				bridge.ondownloadfile = async (params) =>
					hostDownloadFile(params.contents, await pkgLinkContext(pkgId));
			}
			bridge.addEventListener('initialized', () => {
				handshakeDoneRef.current = true;
				setHandshakeDone(true);
				onInitializedRef.current?.();
			});
			bridgeRef.current = bridge;
			// The frame is opaque-origin and cannot read the shell's `<html>`
			// to mirror the theme, so push it over postMessage now (and again on
			// every change, in the Step-3 repush effect). The injected host shim
			// applies it to the package document.
			postThemeToFrame(iframe);
			// Capture the connect promise so teardown can close AFTER it settles
			// (see the state comment above). The separate `.catch` surfaces a
			// connect failure without producing an unhandled rejection on this
			// branch; teardown attaches its own settled-handler to the same
			// promise independently.
			connectPromise = bridge.connect(transport);
			connectPromise.catch((e: unknown) => {
				if (disposed) return;
				setError(`bridge connect failed: ${(e as Error).message ?? String(e)}`);
			});
		};

		// Attach the host side of the AppBridge transport as early as possible.
		// `onLoad()` only installs a `window` message listener and never posts
		// into the frame until the view sends `ui/initialize`, so it is safe to
		// run before the frame finishes parsing — and it must, because the
		// opaque frame's view script may send `ui/initialize` as soon as its
		// module evaluates, and postMessage is not buffered: if the host is not
		// already listening the handshake is lost and times out. `onLoad` is
		// idempotent via `didConnect`, so the `load`/`ready` triggers below are
		// harmless redundancy.
		onLoad();

		// WebKit fires `load` synchronously when srcDoc is assigned during
		// React's commit phase, and the frame is opaque so we cannot read
		// `contentDocument.readyState`. The injected host shim posts
		// `{__ikenga_pkg:'ready'}` once it is live, and replies 'ready' to a
		// `probe` we post now; either rebuilds the bridge only if the eager
		// `onLoad()` above somehow did not (contentWindow briefly absent).
		const onReadyMessage = (e: MessageEvent) => {
			if (e.source !== iframe.contentWindow) return;
			const d = e.data as { __ikenga_pkg?: string } | null;
			if (d && d.__ikenga_pkg === 'ready') onLoad();
		};
		window.addEventListener('message', onReadyMessage);
		iframe.addEventListener('load', onLoad);
		// Nudge the shim in case it was already live before this effect ran.
		try {
			iframe.contentWindow?.postMessage({ __ikenga_host: 'probe' }, '*');
		} catch {
			// contentWindow not ready yet; the 'load' listener and the shim's
			// own unsolicited 'ready' still cover it.
		}
		teardown = () => {
			// Remove the stale listeners FIRST so the next srcDoc assignment
			// can't retrigger this effect's onLoad after teardown.
			iframe.removeEventListener('load', onLoad);
			window.removeEventListener('message', onReadyMessage);
			disposed = true;
			// Closing the bridge tears down the postMessage transport and
			// unhooks the window `message` listener. But `connect()` adds that
			// listener asynchronously inside `transport.start()`: a `close()`
			// that runs before `start()` is a no-op and orphans the listener.
			// So chain the close AFTER the connect promise settles when one is
			// in flight; only then is the listener guaranteed to exist and be
			// removed. Trailing `.catch` keeps the settled-handler chain from
			// raising an unhandled rejection.
			const b = bridge;
			const closeBridge = () => {
				try {
					b?.close();
				} catch {
					// best-effort
				}
			};
			if (connectPromise) {
				connectPromise.then(closeBridge, closeBridge).catch(() => {});
			} else {
				closeBridge();
			}
			bridgeRef.current = null;
		};

		return () => {
			teardown?.();
		};
	}, [srcDoc, pkgId]);

	// Step 2b (WP-45, `pkg-blocked`): the package frame is opaque-origin, so the
	// host can no longer read its `contentDocument` to observe CSP violations
	// directly. The injected host shim listens for `securitypolicyviolation` on
	// the package document and forwards each one over postMessage; we match it
	// by source window (the frame's origin is `"null"`). A navigation-directive
	// violation, or a script block before the view initialised, replaces the
	// view with `pkg-blocked`; resource-level violations are logged and the view
	// keeps running (`isBlockingViolation`).
	useEffect(() => {
		if (!srcDoc) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		const onMessage = (e: MessageEvent) => {
			if (e.source !== iframe.contentWindow) return;
			const d = e.data as {
				__ikenga_pkg?: string;
				violatedDirective?: string;
				blockedURI?: string;
				disposition?: string;
			} | null;
			if (!d || d.__ikenga_pkg !== 'csp') return;
			const v = {
				violatedDirective: d.violatedDirective ?? '',
				blockedURI: d.blockedURI ?? '',
				disposition: d.disposition ?? 'enforce',
			} as SecurityPolicyViolationEvent;
			const info = blockedInfoFromViolation(v);
			if (isBlockingViolation(v, handshakeDoneRef.current)) {
				setBlocked(info);
			} else {
				console.warn(`[pkg-host] ${pkgId} CSP ${info.scope} blocked ${info.target}`);
			}
		};
		window.addEventListener('message', onMessage);
		return () => {
			window.removeEventListener('message', onMessage);
		};
	}, [srcDoc, pkgId]);

	// External links. The sandbox has no allow-popups and the opaque origin
	// stops a package reaching `window.parent` to ask the host, so the injected
	// shim redefines `window.open` to post the URL here instead. The host
	// validates it (http/https/mailto only) and opens it in the user's browser —
	// on desktop via the Tauri shell opener, in a browser session via a real
	// `window.open` from the shell page (not the sandboxed frame). Matched by
	// source window, never by anything the message carries.
	useEffect(() => {
		if (!srcDoc) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		const onMessage = (e: MessageEvent) => {
			if (e.source !== iframe.contentWindow) return;
			const d = e.data as { __ikenga_pkg?: string; url?: unknown } | null;
			if (d?.__ikenga_pkg !== 'openlink') return;
			const url = typeof d.url === 'string' ? d.url : '';
			if (!url) return;
			void (async () => hostOpenLink(url, await pkgLinkContext(pkgId)))();
		};
		window.addEventListener('message', onMessage);
		return () => {
			window.removeEventListener('message', onMessage);
		};
	}, [srcDoc, pkgId]);

	// Step 2e: persist the package's synthetic-localStorage writes, and relay
	// each write to the package's OTHER open panes. The opaque frame's own
	// localStorage throws, so the injected shim backs it with the host store
	// and posts each write here. Matched by source window (the frame's origin
	// is "null"); `pkgId` is the host's own value for this frame, never anything
	// the message carries, so a page can only ever write its own store.
	// Persistence goes through the storage client (SQLite on desktop, the host
	// page's own localStorage in a browser session); it is immediate per write
	// (no debounce), so a page closed right after typing does not lose its last
	// write. The cross-pane relay rides a window CustomEvent tagged with this
	// host instance, so the originating pane does not echo to itself.
	useEffect(() => {
		if (!srcDoc) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		const myOrigin = hostInstanceId;
		const onMessage = (e: MessageEvent) => {
			if (e.source !== iframe.contentWindow) return;
			const d = e.data as {
				__ikenga_pkg_storage?: { op?: string; key?: string; value?: string };
			} | null;
			const s = d?.__ikenga_pkg_storage;
			if (!s) return;
			const failed = (e: unknown) =>
				console.warn(`[pkg-host] ${pkgId}: a change to its saved state was not stored:`, e);
			if (s.op === 'set' && typeof s.key === 'string' && typeof s.value === 'string') {
				void storeSet(pkgId, s.key, s.value).catch(failed);
			} else if (s.op === 'remove' && typeof s.key === 'string') {
				void storeRemove(pkgId, s.key).catch(failed);
			} else if (s.op === 'clear') {
				void storeClear(pkgId).catch(failed);
			}
			window.dispatchEvent(
				new CustomEvent(PKG_STORAGE_SYNC_EVENT, {
					detail: { pkgId, origin: myOrigin, op: s.op, key: s.key, value: s.value },
				})
			);
		};
		// Relay a sibling pane's write into this frame (never one we originated).
		const onSync = (e: Event) => {
			const detail = (e as CustomEvent).detail as {
				pkgId?: string;
				origin?: number;
				op?: string;
				key?: string;
				value?: string;
			} | null;
			if (!detail || detail.pkgId !== pkgId || detail.origin === myOrigin) return;
			try {
				iframe.contentWindow?.postMessage(
					{ __ikenga_pkg_storage_sync: { op: detail.op, key: detail.key, value: detail.value } },
					'*'
				);
			} catch {
				// frame gone
			}
		};
		window.addEventListener('message', onMessage);
		window.addEventListener(PKG_STORAGE_SYNC_EVENT, onSync);
		return () => {
			window.removeEventListener('message', onMessage);
			window.removeEventListener(PKG_STORAGE_SYNC_EVENT, onSync);
		};
	}, [srcDoc, pkgId, hostInstanceId]);

	// Step 2c (WP-45, `pkg-loading`): let the handshake overlay step aside
	// if the view never answers `ui/initialize` — after a short grace once
	// the iframe has loaded (a view that renders without the AppBridge is
	// not held behind an opaque, input-blocking overlay), and in any case
	// after HANDSHAKE_OVERLAY_TIMEOUT_MS. Stepping aside also closes the
	// boot window for the CSP listener.
	useEffect(() => {
		if (!srcDoc || handshakeDone) return;
		const stepAside = () => {
			handshakeDoneRef.current = true;
			setHandshakeTimedOut(true);
		};
		const t = setTimeout(stepAside, HANDSHAKE_OVERLAY_TIMEOUT_MS);
		let grace: ReturnType<typeof setTimeout> | null = null;
		const iframe = iframeRef.current;
		const onLoad = () => {
			if (grace === null) grace = setTimeout(stepAside, HANDSHAKE_AFTER_LOAD_GRACE_MS);
		};
		iframe?.addEventListener('load', onLoad);
		return () => {
			clearTimeout(t);
			if (grace !== null) clearTimeout(grace);
			iframe?.removeEventListener('load', onLoad);
		};
	}, [srcDoc, handshakeDone]);

	// Step 2d (WP-45, `pkg-consent`): a load failure may be the kernel
	// holding the pkg for a capability review (`pkg_trust_list_pending`).
	// Probed only on error so a healthy mount costs no extra IPC.
	useEffect(() => {
		if (!error) return;
		let cancelled = false;
		pkgTrustListPending()
			.then((rows) => {
				if (cancelled) return;
				setPendingReview(rows.find((r) => r.pkg_id === pkgId) ?? null);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [error, pkgId]);

	// Step 3: push host-context-changed when the resolved appearance flips
	// (theme / mode / tint / workspace) or the active suite-feature changes.
	// The pkg's onhostcontextchanged handler re-applies the `--color-*` palette
	// and reads `royaltiSuite.activeFeature` to swap its internal view.
	// biome-ignore lint/correctness/useExhaustiveDependencies: rosterGen/operatorGen re-push after the roster/operator fetch resolves (values read from rosterRef/operatorRef); activeProjectId/Name re-push on a project switch (activeProject itself is rebuilt each render, so it can't be a stable dep — its primitive sources stand in).
	useEffect(() => {
		const repush = () => {
			// Theme rides a separate postMessage channel (the shim applies it to
			// the package document) and must fire even before the AppBridge
			// handshake completes, so do it before the bridge-null guard.
			postThemeToFrame(iframeRef.current);
			const bridge = bridgeRef.current;
			if (!bridge) return;
			try {
				// `ui/notifications/host-context-changed` params ARE the host context
				// (McpUiHostContext) — NOT wrapped in `{ hostContext }`. The wrapped
				// shape silently type-checks (passthrough) but lands the app's
				// `onhostcontextchanged(ctx)` with `ctx = { hostContext: {...} }`, so
				// `ctx.royaltiSuite.activeFeature` reads undefined and the pkg never
				// swaps its view on a live sidebar click (it only updated on remount,
				// where `getHostContext()` returns the un-nested constructor value).
				// Pass the context directly so init and change agree on shape.
				bridge.sendHostContextChange(
					buildHostContext({
						pkgId,
						authToken: authTokenRef.current,
						supabase: supabaseConfigRef.current,
						secrets: secretsConfigRef.current,
						operator: operatorRef.current,
						suite: {
							activeFeature,
							// Re-emitted on project switch via the widened effect deps
							// (`activeProjectId` / `activeProjectName`) so pkgs receive the
							// new project even when `root_path` stays null. Sampled fresh
							// via `activeProjectSnapshot()` so it stays out of the dep array.
							activeProject: activeProjectSnapshot(),
							// Include the current roster so project switches that update
							// rosterRef (via the roster-fetch effect) are delivered here.
							// rosterRef is a stable ref — reads always see the latest value
							// without appearing in the dep array (avoids double-emits).
							...(rosterRef.current ? { tasksRoster: rosterRef.current } : {}),
						},
					})
				);
			} catch {
				// The bridge may not be initialized yet — the initial hostContext we
				// passed to the constructor will reflect the current state anyway.
			}
		};

		// Push immediately for the current activeFeature value.
		repush();

		// …then re-push on any appearance change. `installIkengaDomSync` writes
		// the resolved theme/mode/tint/workspace to these <html> attributes —
		// including OS `prefers-color-scheme` flips under `mode:'system'`, which
		// change no store value. Observing the DOM is the authoritative trigger
		// and stays in sync with `cssVariablesSnapshot()`, which reads this :root.
		const observer = new MutationObserver(repush);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['data-mode', 'data-theme', 'data-tint-strength', 'data-workspace'],
		});
		return () => observer.disconnect();
		// `rosterGen` (bumped when the roster-fetch effect RESOLVES) re-pushes the
		// new project's roster after the async read lands (keying on the project id
		// alone fired before the read and delivered the previous roster).
		// `operatorGen` is the same pattern for the operator-identity resolution.
		// The `activeProjectId` / `activeProjectName` deps additionally re-push the
		// widened `royaltiSuite.activeProject` on every project switch — including
		// one that keeps `root_path` null, which wouldn't bump `rosterGen`.
	}, [pkgId, activeFeature, rosterGen, operatorGen, activeProjectId, activeProjectName]);

	// Step 3b: relay the pkg's long-lived MCP server notifications into the
	// iframe. The Rust supervisor's read-loop emits `pkg-mcp-notification`
	// { pkg_id, method, params } for every `notifications/message`
	// (logging/message) frame the server streams — Studio tunnels its
	// render/progress + render/done events through that path. We forward the
	// matching-pkg frame straight onto the AppBridge notification wire so the
	// iframe learns of completion without polling.
	//
	// Pass `params` through VERBATIM (no `{ params }` re-wrap). The exact
	// double-wrap bug bit host-context-changed once (see Step 3): the app's
	// notification handler reads `params` fields directly, so a wrapper lands
	// them one level too deep and the handler silently reads `undefined`.
	useEffect(() => {
		let unlisten: UnlistenFn | null = null;
		let cancelled = false;
		listen<{ pkg_id: string; method: string; params?: unknown }>('pkg-mcp-notification', (evt) => {
			if (evt.payload.pkg_id !== pkgId) return;
			const bridge = bridgeRef.current;
			if (!bridge) return;
			try {
				// `method` is `notifications/message` (LoggingMessageNotification),
				// which is a member of the AppBridge notification union; `params`
				// is the server's original logging params (`{ level, logger, data }`).
				// Cast at the boundary — the runtime JSON is broader than what we
				// can statically prove from an `unknown` Tauri payload.
				void bridge.notification({
					method: evt.payload.method,
					params: evt.payload.params,
				} as Parameters<AppBridge['notification']>[0]);
			} catch {
				// Bridge may be mid-teardown; the iframe still has the poll fallback.
			}
		})
			.then((un) => {
				if (cancelled) {
					un();
				} else {
					unlisten = un;
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, [pkgId]);

	// There is deliberately no "Step 3c" sidecar relay here. `manifest.sidecars[]`
	// entries are NOT supervised (`src-tauri/src/pkg/registries/sidecars.rs` only
	// resolves their bin paths) and `host.pkgSidecarCall` spawns a fresh one-shot
	// process per call, so no `host.*` verb ever reaches the lazy-spawn
	// `pkg_sidecar_rpc_send` path that emits `pkg://sidecar/{pkgId}/{name}/message`.
	// A pkg wanting push (the `com.ikenga.git` watcher) declares a `manifest.mcp[]`
	// entry with `lifecycle: "long-lived"` and sends `notifications/message` —
	// which Step 3b above already relays. See `@ikenga/contract/app-bridge`.

	// Step 4: revoke the content token on full unmount.
	useEffect(() => {
		return () => {
			const t = tokenForRevoke;
			if (t) {
				pkgContentRevoke(t).catch(() => {});
			}
		};
	}, [tokenForRevoke]);

	const onAllowConsent = () => {
		if (consentBusyRef.current) return;
		consentBusyRef.current = true;
		setConsentBusy(true);
		setConsentError(null);
		pkgTrustApprove(pkgId)
			.then(reloadView)
			.catch((e) => setConsentError((e as Error).message ?? String(e)))
			.finally(() => {
				consentBusyRef.current = false;
				setConsentBusy(false);
			});
	};

	const onRestartSidecar = () => {
		setSidecarRestarting(true);
		pkgSupervisorRestart(pkgId)
			.catch((e) => console.warn(`[pkg-host] restart sidecar for ${pkgId} failed:`, e))
			.finally(() => setSidecarRestarting(false));
	};

	// State precedence (D-08): consent > blocked > crashed > loading > view.
	if (error && pendingReview) {
		return (
			<PkgConsentState
				pkgId={pkgId}
				review={pendingReview}
				onAllow={onAllowConsent}
				busy={consentBusy}
				error={consentError}
			/>
		);
	}

	// Iframe blocks are CSP violations from the package's own policy (the
	// shell injects none), which no host-side grant can lift — so no Allow
	// host… / trust sheet here; the state's action is Reload view.
	if (blocked) {
		return <PkgBlockedState pkgId={pkgId} blocked={blocked} onReload={reloadView} />;
	}

	if (error) {
		return <PkgCrashedState pkgId={pkgId} source={source} error={error} onReload={reloadView} />;
	}

	if (!srcDoc || !baseUrl) {
		return <PkgLoadingState pkgId={pkgId} source={source} phase="fetch" />;
	}

	// Use srcDoc (not src=) per Tauri #12767: WebKitGTK refuses to render
	// iframe DOC loads from any non-https origin (custom protocol or http
	// loopback). srcdoc inherits the parent origin so the doc loads. The
	// earlier concern about subresource fetches from about:srcdoc not firing
	// is mitigated by `absolutize_relative_urls` server-side: every script
	// and link in the html has a fully-qualified `http://127.0.0.1:<port>/...`
	// URL, so WebKit doesn't need to honour `<base href>` for srcdoc.
	return (
		<div
			data-iframe-host={pkgId}
			data-state="pkg-view"
			style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}
		>
			{sidecar.kind === 'error' && (
				<PkgSidecarDownStrip
					reason={sidecar.reason}
					onRestart={onRestartSidecar}
					busy={sidecarRestarting}
				/>
			)}
			<div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}>
				<iframe
					ref={iframeRef}
					srcDoc={srcDoc}
					data-pkg-id={pkgId}
					// Opaque origin: unwalkable by the DOM-to-PNG screenshot path, so it
					// renders itself and the host stands the result in (see
					// `capture-frames.ts` + `pkg/frame-capture-responder.ts`).
					data-capturable-frame="true"
					className="w-full h-full border-0"
					style={{ flex: 1, minHeight: 0 }}
					// `allow-forms` lets a form inside the page submit (by button and
					// by Enter) — in Chromium/WebView2 a submit is blocked BEFORE the
					// `submit` event without it, so React onSubmit never fires and forms
					// are dead. It does NOT add `allow-same-origin`, so the frame stays
					// opaque; a form can only do what the page already can (navigate its
					// own frame, reach any site). Mirrored in `PKG_DOC_CSP` on the daemon
					// so the served document's own sandbox (intersected with this one)
					// permits it too.
					sandbox="allow-scripts allow-forms"
					title={`Package ${pkgId}`}
				/>
				{!handshakeDone && !handshakeTimedOut && (
					<PkgLoadingState pkgId={pkgId} source={source} phase="handshake" overlay />
				)}
			</div>
		</div>
	);
}

// ─── Pool placeholder (default path when pooling is on) ──────────────────────
//
// Reads a DOM rect in viewport-client coords, rounded. Mirrors
// pkg-webview-host's `measureRect` (the native-webview precedent for floating a
// surface over a DOM rect). Returns null before layout (zero size).
function rectFromEl(el: HTMLElement): PoolRect | null {
	const r = el.getBoundingClientRect();
	if (r.width <= 0 || r.height <= 0) return null;
	return {
		x: Math.round(r.left),
		y: Math.round(r.top),
		w: Math.round(r.width),
		h: Math.round(r.height),
	};
}

function rectsEqual(a: PoolRect | null, b: PoolRect | null): boolean {
	if (!a || !b) return a === b;
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// Occupies the pane's content slot but renders NOTHING itself — the real
// `<iframe>` for this surface lives in `<PkgIframeLayer>` and floats over the
// rect this placeholder measures. On mount it claims a surface (keyed by the
// pane's active-tab uid) and starts reporting its rect; on unmount it only
// RELEASES the claim — it never tears the iframe down. That release-not-destroy
// is the whole point: a tab switch / reorder / split unmounts this placeholder
// but the pooled iframe (and its JS heap) lives on for instant reclaim.
function PkgIframeSurface({
	pkgId,
	source,
	paneId,
}: {
	pkgId: string;
	source: string;
	paneId: string;
}) {
	const ref = useRef<HTMLDivElement>(null);

	// This placeholder is only ever rendered as its pane's *active* tab (panes
	// render only the active tab), so the pane's active tab IS the view that
	// owns this instance — resolve its stable identity from the store the same
	// way route-view.tsx does, rather than threading a tabId prop through the
	// route resolver we don't control. Falls back to `paneId` if the lookup is
	// momentarily empty so the key stays defined.
	const tabId = usePaneStore((s) => {
		const leaf = findLeaf(s.root, paneId);
		const active = leaf?.tabs[leaf.activeTabIdx];
		return active ? tabUid(active) : null;
	});
	const surfaceKey = poolSurfaceKey(pkgId, source, tabId ?? paneId);
	// The toolbar refresh button bumps `refreshTicks[paneId]`, which (via
	// `PaneBody`'s key in pane.tsx) remounts THIS placeholder — but
	// `surfaceKey` deliberately excludes it (identity stays
	// `pkgId::source::tabUid` so the reclaim below finds the SAME live
	// surface rather than orphaning it). Read the current tick at mount time
	// and carry it into the claim so the pool layer can thread it into the
	// pooled `PkgIframeHostInner` as a reload trigger — that's what makes
	// "refresh" on a pooled pkg pane actually reboot the iframe instead of
	// being a no-op.
	const refreshTick = usePaneStore((s) => s.refreshTicks[paneId] ?? 0);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const pool = useIframePool.getState();
		let last = rectFromEl(el);
		pool.claim(surfaceKey, {
			pkgId,
			source,
			paneId,
			tabUid: tabId ?? paneId,
			rect: last,
			refreshTick,
		});

		// rAF-coalesced rect reporting. A pooled iframe is positioned absolutely
		// over this rect, so we must catch not just size changes (ResizeObserver)
		// but position shifts from ancestor layout (panel resize, sidebar toggle,
		// dock changes, split) and scrolling — hence the extra window/scroll/
		// pane-store triggers. All funnel through one rAF flush that pushes only
		// on an actual change.
		let raf: number | null = null;
		const flush = () => {
			raf = null;
			const next = rectFromEl(el);
			if (!next || rectsEqual(next, last)) return;
			last = next;
			useIframePool.getState().updateRect(surfaceKey, next);
		};
		const schedule = () => {
			if (raf === null && typeof requestAnimationFrame === 'function') {
				raf = requestAnimationFrame(flush);
			}
		};

		let ro: ResizeObserver | null = null;
		if (typeof ResizeObserver !== 'undefined') {
			ro = new ResizeObserver(schedule);
			ro.observe(el);
		}
		window.addEventListener('resize', schedule);
		// Capture-phase so scrolls in any ancestor scroll container re-measure.
		window.addEventListener('scroll', schedule, true);
		const unsubStore = usePaneStore.subscribe(schedule);
		// Ensure at least one post-layout measure lands even if nothing else fires.
		schedule();

		return () => {
			if (raf !== null) cancelAnimationFrame(raf);
			ro?.disconnect();
			window.removeEventListener('resize', schedule);
			window.removeEventListener('scroll', schedule, true);
			unsubStore();
			// Release — NOT destroy. The layer keeps the iframe alive (hidden) for
			// reclaim; LRU/orphan eviction in the store decides when it truly dies.
			useIframePool.getState().release(surfaceKey);
		};
	}, [surfaceKey, pkgId, source, paneId, tabId, refreshTick]);

	// Empty measuring surface. `relative` + full-size so getBoundingClientRect
	// returns the exact content slot the layer floats the iframe over.
	return (
		<div
			ref={ref}
			data-pkg-iframe-surface={pkgId}
			style={{ position: 'relative', width: '100%', height: '100%' }}
		/>
	);
}

// Public entry the route resolvers mount. Chooses the pooled placeholder when
// pooling is enabled AND we're inside a pane (have a pane scope); otherwise
// renders the iframe inline — the untouched legacy path and a true fallback for
// the smoke route (no pane scope) and the `localStorage.ikenga.iframePool=0`
// override.
export function PkgIframeHost(props: PkgIframeHostProps) {
	const paneId = usePaneScope();
	if (IFRAME_POOL_ENABLED && paneId) {
		return <PkgIframeSurface pkgId={props.pkgId} source={props.source} paneId={paneId} />;
	}
	return <PkgIframeHostInner {...props} />;
}
