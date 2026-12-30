// WP-40b — maps a `NotificationRow.action` (WP-40's producer-authored JSON,
// `{ kind, ...params }`, see `src-tauri/src/notifications/producers.rs` and
// `NotificationAction` in `src/lib/tauri-cmd.ts`) to the button(s) a
// row renders, in the Needs you panel and in All activity. Toasts (`components/ui/floating-toast-chip.tsx`) are
// text-only transient copies and carry no action. The action is narrowed at
// runtime with WP-40's `asKnownNotificationAction` (an ACP
// `permission.decide` becomes `open.thread`), and a hooks-gate
// Allow / Deny is offered only while the ask is live (`isPermissionAskLive`).
// WP-75 (G-ACCESS §5.5): every decision goes through `permission_decide`
// (hook and ACP asks alike), and an ask routed to another device (§5.1)
// offers no Allow / Deny here (`hostDecideBlock`).
//
// Deep-link fidelity notes (best-effort — no dedicated routes exist yet for
// some targets; see the WP-40b PR body):
//   - `open.terminal` / `open.thread` open a terminal pane keyed by the
//     given session/thread id, the same `addTab({ kind: 'terminal',
//     sessionId })` call the Explorer's Sessions section already uses
//     (`src/shell/explorer/sections/sessions.tsx`) — there is no separate
//     "open a chat thread" pane kind in this tree yet.
//   - `open.chi_run` has no run-detail route (WP-42 owns `/automations`'s
//     real run-history view and hasn't landed); it falls back to
//     `/automations?view=runs`, the same redirect target `/agent-runs`
//     already resolves to.
//   - `open.release_notes` falls back to `/settings/about` (WP-41's
//     release-notes sheet hasn't landed).
//   - `invite` ships no producer yet (D-05's people surface doesn't exist),
//     so its button is a guess: `/settings/people`.

import {
	accessRoutingGet,
	accessStatus,
	type PermissionDecision,
	parseAccessError,
	permissionDecide,
} from '@/lib/access/client';
import { iykeFetch } from '@/lib/iyke/client';
import { decideHookGateRemote } from '@/lib/iyke/terminal-hooks';
import { asKnownNotificationAction } from '@/lib/notifications/action-kind';
import { usePaneStore } from '@/lib/panes/pane-store';
import { GITHUB_ROUTE, serviceAskOf } from '@/lib/services';
import { leadsToSpending, SPENDING_ROUTE } from '@/lib/spending';
import { type NotificationRow, notificationsList } from '@/lib/tauri-cmd';
import { isRemoteWebSession } from '@/lib/transport';
import { notificationFix } from '@/lib/wsl-health/copy';
import { cachedWslHealth } from '@/lib/wsl-health/query';
import { useWslHealthUi } from '@/lib/wsl-health/store';
import { normalizeWslDistro } from '@/lib/wsl-health/tabs';
import { openConversation, openRunConversation } from '@/shell/conversations/open';
import { conversationsEnabled } from '@/shell/conversations/store';

// Duplicated from `src/shell/status-bar.tsx`'s `NGWA_LINKS` rather than
// imported: this module is reached from the popover, and `status-bar.tsx`
// pulls in the popover — importing `NGWA_LINKS` here
// would close that loop into a real import cycle. Two route strings, kept in
// sync by hand.
const NGWA_UPDATES_ROUTE = '/packages?filter=updates';
const NGWA_VIOLATIONS_ROUTE = '/packages?filter=review';
/** Where the WSL health row (and its fixes) lives (WP-2, D-2). */
const WSL_HEALTH_ROUTE = '/settings/terminal?show=wsl-health';

export interface NotificationActionButton {
	/** What it means, for keys and tests: labels are words and change. */
	id: 'allow' | 'deny' | 'fix' | 'open';
	label: string;
	variant: 'primary' | 'ghost';
	/** A decision resolves to why it was refused, or `null` once it is taken. */
	// biome-ignore lint/suspicious/noConfusingVoidType: openers return nothing, decisions return their refusal
	run: () => void | Promise<string | null>;
}

function navigate(path: string): void {
	usePaneStore.getState().navigateFocused(path);
}

/** "Open terminal", or nothing when the row names none. */
function openTerminalButton(terminalId: string | null): NotificationActionButton[] {
	return terminalId
		? [
				{
					id: 'open',
					label: 'Open terminal',
					variant: 'ghost',
					run: () => openTerminalPane(terminalId),
				},
			]
		: [];
}

function openTerminalPane(sessionId: string): void {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'terminal', sessionId });
}

/** Nothing while conversations are off: the row then only says what it said
 *  before they existed. */
function openConversationButton(
	sessionId: string,
	label = 'Open conversation'
): NotificationActionButton[] {
	if (!conversationsEnabled()) return [];
	return [
		{
			id: 'open',
			label,
			variant: label === 'Answer' ? 'primary' : 'ghost',
			run: () => openConversation(sessionId),
		},
	];
}

/** What a decision that reached no live ask reads as (review WP78a-R5). */
export const ASK_ALREADY_OVER = 'This ask is already over';

/**
 * The pre-WP-75 path for the held hooks gate — the fallback when the decide
 * core can't take the row (an older backend, or the row not recorded yet).
 * Checked (review WP75-R10): resolves to `null` when the gate took the
 * decision, else the refusal message (or {@link ASK_ALREADY_OVER} when no
 * held gate took it), so a refused decision never looks answered. A `routing_refused` reply re-reads the host's routing and names
 * where the ask is answered (§5.7).
 */
export async function postHookDecision(
	requestId: string,
	decision: 'approved' | 'denied'
): Promise<string | null> {
	// A browser has no iyke bridge: a daemon terminal's gate is answered through
	// the daemon's own arm, which is `approve`-gated (so the routing preference
	// applies) and single-use.
	if (isRemoteWebSession()) {
		try {
			return (await decideHookGateRemote(requestId, decision)) ? null : ASK_ALREADY_OVER;
		} catch (e) {
			const { code, message } = parseAccessError(e);
			if (code === 'routing_refused') return (await refreshHostDecideBlock()) ?? message;
			return message || 'The decision was refused';
		}
	}
	let res: Response;
	try {
		res = await iykeFetch('/iyke/hooks/decision', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ requestId, decision }),
		});
	} catch (e) {
		return `Couldn't reach the permission gate: ${e instanceof Error ? e.message : String(e)}`;
	}
	if (res.ok) {
		// A 2xx with `gated: false` took nothing: the hold was already over
		// (answered, timed out as deny) — never presented as answered
		// (review WP78a-R5). No body / no flag: an older backend, answered.
		try {
			const body = (await res.json()) as { gated?: unknown };
			if (body?.gated === false) return ASK_ALREADY_OVER;
		} catch {
			// No JSON body.
		}
		return null;
	}
	let raw = '';
	try {
		const body = (await res.json()) as { error?: unknown };
		if (typeof body?.error === 'string') raw = body.error;
	} catch {
		// Not JSON: the status line below says what happened.
	}
	const { code, message } = parseAccessError(raw || `HTTP ${res.status}`);
	if (code === 'routing_refused') return (await refreshHostDecideBlock()) ?? message;
	return message || `The decision was refused (HTTP ${res.status})`;
}

/** The open `permission` row a held gate was recorded as
 *  (`permission:hook:<requestId>`), or `null`. */
export async function hookRowId(requestId: string): Promise<number | null> {
	try {
		const rows = await notificationsList({ kinds: ['permission'], limit: 200 });
		const key = `permission:hook:${requestId}`;
		return rows.find((r) => r.dedupeKey === key && r.resolvedAt == null)?.id ?? null;
	} catch {
		return null;
	}
}

/**
 * Decide a held hooks-gate ask by its request id (the Companion's permission
 * cards, the home "Waiting on you" tile): through `permission_decide` when
 * its row is recorded (§5.5), else the checked hooks route. Resolves to the
 * refusal message, or `null` when decided.
 */
export async function decideHookRequest(
	requestId: string,
	decision: 'approved' | 'denied'
): Promise<string | null> {
	const rowId = await hookRowId(requestId);
	if (rowId != null) {
		return decidePermissionRow(rowId, decision === 'denied' ? 'deny' : 'allow_once', requestId);
	}
	return postHookDecision(requestId, decision);
}

// ── G-ACCESS §5.5 / §5.7 (WP-75): one decide core ──────────────────────────

/**
 * Refusals the decide core made on purpose (§9.1 codes). Never worked around
 * by the hooks fallback: a `routing_refused` ask stays for the device it is
 * routed to (§5.1), a timed-out one stays denied (§5.6).
 */
const FINAL_DECIDE_CODES = new Set([
	'routing_refused',
	'owner_approval_required',
	'forbidden',
	'conflict',
	'answer_in_terminal',
	'invalid_request',
]);

/**
 * Decide a `permission` row through `permission_decide` (served in-process
 * on the desktop, §5.5): hook and ACP asks alike, capped by the routing
 * preference, attributed and audited. `hookRequestId` enables the
 * `/iyke/hooks/decision` fallback for a hooks-gate row the core could not
 * take. Resolves to the refusal message, or `null` when decided.
 */
export async function decidePermissionRow(
	rowId: number,
	decision: PermissionDecision,
	hookRequestId?: string
): Promise<string | null> {
	try {
		await permissionDecide(rowId, decision);
		return null;
	} catch (e) {
		const { code, message } = parseAccessError(e);
		if (code === 'routing_refused') void refreshHostDecideBlock();
		if (hookRequestId && (code === null || !FINAL_DECIDE_CODES.has(code))) {
			return postHookDecision(hookRequestId, decision === 'deny' ? 'denied' : 'approved');
		}
		return message;
	}
}

let hostBlock: string | null = null;

/**
 * Why THIS desktop may not answer its own asks right now (`waiting_on:
 * 'device'`, §5.7), or `null`. Set by {@link refreshHostDecideBlock}; read by
 * {@link notificationActionButtons} so a routed-away ask offers no dead
 * Allow / Deny.
 */
export function hostDecideBlock(): string | null {
	return hostBlock;
}

export function setHostDecideBlock(reason: string | null): void {
	hostBlock = reason;
}

/**
 * Re-read the host's routing (§5.1): the operator's effective caps already
 * apply the preference, so a store-backed status without `approve` means the
 * asks are answered on another device. No store → no preference → unblocked.
 */
export async function refreshHostDecideBlock(): Promise<string | null> {
	try {
		const status = await accessStatus();
		if (!status || status.store === 'none' || status.caps.includes('approve')) {
			hostBlock = null;
			return hostBlock;
		}
		const routing = (await accessRoutingGet()) as { deviceName?: string | null };
		hostBlock = routing.deviceName
			? `Answer on ${routing.deviceName} (this device only)`
			: 'Answered on the device chosen for asks (this device only)';
	} catch {
		// Unknown: leave the last answer; the daemon decides either way.
	}
	return hostBlock;
}

/** How long a Claude Code ACP round-trip waits (`PERMISSION_TIMEOUT_SECS`,
 *  `engines/claude_code/server.rs`) plus the same slack as the hooks gate. */
export const ACP_ASK_ANSWERABLE_MS = 310_000;

/**
 * How long a held hooks-gate ask can possibly still be answerable, from its
 * row's `createdAt`: the backend parks the `PermissionRequest` reply for
 * `GATE_HOLD_SECS` (5 min, `src-tauri/src/server/shared/hook_settings.rs`)
 * and curl gives up at 310 s. Past this the gate has let go (with
 * nothing decided) even if the row never got its `resolvedAt` — e.g. the app quit
 * mid-hold. A little slack for clock skew between the DB write and render.
 */
export const HOOK_GATE_ANSWERABLE_MS = 320_000;

/** How long the backend itself holds a request before it stops waiting
 *  (`GATE_HOLD_SECS`, `PERMISSION_TIMEOUT_SECS`): the two above minus slack. */
export const ASK_HOLD_MS = 300_000;

/**
 * When an answerable request stops waiting here, or `null` for
 * a row nobody can answer here (one asked in a terminal waits for ever).
 */
export function askDeadline(row: NotificationRow): number | null {
	if (row.kind !== 'permission' || row.resolvedAt != null) return null;
	const action = asKnownNotificationAction(row.action);
	if (action?.kind !== 'permission.decide' && action?.kind !== 'open.thread') return null;
	const expires = (action as { expiresAtMs?: unknown }).expiresAtMs;
	return typeof expires === 'number' ? expires : row.createdAt + ASK_HOLD_MS;
}

/** What happens to a request nobody answers in time. One from a terminal goes
 *  back to that terminal's own question; a conversation or an engine thread
 *  takes it as Deny. */
export function askAfterDeadline(row: NotificationRow): 'terminal' | 'deny' {
	const relay = relayed(row);
	if (relay) return relay.key?.startsWith('permission:hook:') ? 'terminal' : 'deny';
	const action = asKnownNotificationAction(row.action);
	return action?.kind === 'permission.decide' && action.via !== 'session' ? 'terminal' : 'deny';
}

/** A request a desktop mirrored to its server: `key` is the desktop's own key
 *  for it, which says what kind it is. `null` for any other row. */
function relayed(row: NotificationRow): { key?: string; expiresAtMs?: number } | null {
	const a = row.action as Record<string, unknown> | null;
	if (a?.kind !== 'permission.decide' || a.via !== 'relay') return null;
	return {
		key: typeof a.key === 'string' ? a.key : undefined,
		expiresAtMs: typeof a.expiresAtMs === 'number' ? a.expiresAtMs : undefined,
	};
}

/** Why a daemon-served row isn't this viewer's to answer (`can_decide`,
 *  G-ACCESS §5.7), or `null`. Desktop rows carry no verdict. */
function viewerBlock(row: NotificationRow, hostReason: string | null): string | null {
	if (row.can_decide !== false) return null;
	switch (row.waiting_on) {
		case 'owner':
			return 'Waiting for the owner of this project to answer';
		case 'approve':
			return "This device isn't allowed to answer requests";
		default:
			return hostReason ?? 'Answered on the device chosen for asks (this device only)';
	}
}

/**
 * Whether a hooks-gate `permission.decide` row can still take Allow / Deny.
 * `resolvedAt` is authoritative (WP-40 sets it when the human decides, the
 * gate times out, or the ask is otherwise over). A row from an older backend
 * without the field falls back to its read state — the gate marks its row
 * read when the ask ends. Either way an ask older than the hold window has
 * expired. A conversation's ask (`via: 'session'`) and a mirrored one
 * (`via: 'relay'`) name their own deadline.
 */
export function isPermissionAskLive(row: NotificationRow, now: number = Date.now()): boolean {
	if (row.resolvedAt != null) return false;
	if (row.resolvedAt === undefined && row.readAt != null) return false;
	const action = asKnownNotificationAction(row.action);
	if (action?.kind === 'permission.decide' && action.via === 'session') {
		return now < action.expiresAtMs;
	}
	const mirrored = relayed(row)?.expiresAtMs;
	if (mirrored !== undefined) return now < mirrored;
	return now - row.createdAt < HOOK_GATE_ANSWERABLE_MS;
}

/**
 * Why this row's live ask offers no Allow / Deny here (§5.7: "Answer on
 * ned-desktop (this device only)"), or `null`. Only a still-answerable
 * permission ask — a held hooks gate or an ACP round-trip — is routed away;
 * an expired or resolved one is just over.
 */
export function notificationBlockedReason(
	row: NotificationRow,
	now: number = Date.now(),
	hostReason: string | null = hostDecideBlock()
): string | null {
	const block = viewerBlock(row, hostReason) ?? hostReason;
	if (!block || row.kind !== 'permission') return null;
	const action = asKnownNotificationAction(row.action);
	if (action?.kind === 'permission.decide') return isPermissionAskLive(row, now) ? block : null;
	if (action?.kind === 'open.thread') {
		return row.resolvedAt == null && now - row.createdAt < ACP_ASK_ANSWERABLE_MS ? block : null;
	}
	return null;
}

export function notificationActionButtons(
	row: NotificationRow,
	now: number = Date.now(),
	hostReason: string | null = hostDecideBlock()
): NotificationActionButton[] {
	// A request to spend more is answered by `SpendAnswer`, with an amount: a
	// plain Allow would not say how much.
	if (leadsToSpending(row)) {
		return [
			{
				id: 'open',
				label: 'See spending',
				variant: 'ghost',
				run: () => navigate(SPENDING_ROUTE),
			},
		];
	}
	// One about GitHub is answered by `ServiceAnswer`, under all of what it is.
	if (serviceAskOf(row)) {
		return [
			{ id: 'open', label: 'Open GitHub', variant: 'ghost', run: () => navigate(GITHUB_ROUTE) },
		];
	}
	const block = viewerBlock(row, hostReason) ?? hostReason;
	const action = asKnownNotificationAction(row.action);
	const invite: NotificationActionButton[] =
		row.kind === 'invite'
			? [
					{
						id: 'open',
						label: 'Open People',
						variant: 'ghost',
						run: () => navigate('/settings/members'),
					},
				]
			: [];
	if (!action) return invite;

	switch (action.kind) {
		case 'permission.decide': {
			// Resolved or expired: the decision is over, never offer a dead
			// Allow / Deny. Fall back to opening the terminal that asked.
			const open =
				action.via === 'session'
					? openConversationButton(action.sessionId)
					: openTerminalButton(action.terminalId);
			// Routed to another device (§5.1): no dead Allow / Deny here either.
			if (!isPermissionAskLive(row, now) || block) return open;
			// Only the hooks gate has a second way to be answered.
			const requestId = action.via === 'hooks' ? action.requestId : undefined;
			return [
				{
					id: 'allow',
					label: 'Allow once',
					variant: 'primary',
					run: () => decidePermissionRow(row.id, 'allow_once', requestId),
				},
				{
					id: 'deny',
					label: 'Deny',
					variant: 'ghost',
					run: () => decidePermissionRow(row.id, 'deny', requestId),
				},
				...open,
			];
		}
		case 'open.session':
			// A question in a conversation is answered there.
			return openConversationButton(
				action.sessionId,
				row.resolvedAt == null && now < action.expiresAtMs ? 'Answer' : undefined
			);
		case 'open.terminal': {
			const [open] = openTerminalButton(action.terminalId ?? action.sessionId);
			if (!open) return [];
			return [row.resolvedAt == null ? { ...open, label: 'Answer in terminal' } : open];
		}
		case 'open.thread': {
			// An ACP ask: the thread's own dialog answers it, and since WP-75
			// so does `permission_decide` (§5.5) while the round-trip waits.
			const { threadId } = action;
			const open: NotificationActionButton[] = threadId
				? [
						{
							id: 'open',
							label: 'Open thread',
							variant: 'ghost',
							run: () => openTerminalPane(threadId),
						},
					]
				: [];
			const live =
				row.kind === 'permission' &&
				row.resolvedAt == null &&
				now - row.createdAt < ACP_ASK_ANSWERABLE_MS;
			if (!live || block) return open;
			return [
				{
					id: 'allow',
					label: 'Allow once',
					variant: 'primary',
					run: () => decidePermissionRow(row.id, 'allow_once'),
				},
				{
					id: 'deny',
					label: 'Deny',
					variant: 'ghost',
					run: () => decidePermissionRow(row.id, 'deny'),
				},
				...open,
			];
		}
		case 'open.chi_run': {
			const label = action.status === 'failed' ? 'Open log' : 'Open artifact';
			const { runId } = action;
			return [
				{
					id: 'open',
					label,
					variant: 'ghost',
					run: () => {
						const toRuns = () => navigate('/automations?view=runs');
						if (!conversationsEnabled()) return toRuns();
						// A run that is a conversation opens as one.
						void openRunConversation(runId).then((opened) => {
							if (!opened) toRuns();
						});
					},
				},
			];
		}
		case 'open.release_notes':
			return [
				{
					id: 'open',
					label: 'Release notes',
					variant: 'ghost',
					run: () => navigate('/settings/about'),
				},
			];
		case 'open.pkg_updates':
			return [
				{
					id: 'open',
					label: 'View update',
					variant: 'ghost',
					run: () => navigate(NGWA_UPDATES_ROUTE),
				},
			];
		case 'open.violations':
			return [
				{
					id: 'open',
					label: 'Review',
					variant: 'primary',
					run: () => navigate(NGWA_VIOLATIONS_ROUTE),
				},
			];
		case 'fix.wsl_network': {
			// honest-failure-states WP-2. A resolved row is a past episode:
			// WSL came back, no fix to offer. The fix goes through the shared
			// flow (lazy: it pulls in the terminal store), which confirms the
			// disruptive ones first and relaunches sessions after (D-5).
			const details: NotificationActionButton = {
				id: 'open',
				label: 'Details',
				variant: 'ghost',
				run: () => navigate(WSL_HEALTH_ROUTE),
			};
			if (row.resolvedAt != null) return [];
			// Same primary as the banner / Settings row (D-6: NAT once a
			// restart has failed this episode).
			const key = normalizeWslDistro(action.distro);
			const fix = notificationFix(action.state, {
				health: cachedWslHealth(key),
				restartTried: useWslHealthUi.getState().restartTried[key] ?? false,
			});
			if (!fix) return [details];
			const distro = key;
			return [
				{
					id: 'fix',
					label: fix.label,
					variant: 'primary',
					run: () =>
						void import('@/lib/wsl-health/fix-flow').then((m) =>
							m.requestWslFix(fix.action, distro)
						),
				},
				details,
			];
		}
		default:
			return invite;
	}
}
