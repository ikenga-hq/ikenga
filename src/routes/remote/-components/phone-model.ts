// What the phone's three tabs show (docs/chat/spec.md §9.4), worked out from
// the lists the server already has. Pure, so it is tested without a screen.

import type { Ask } from '@/conversation/contract';
import { asKnownNotificationAction } from '@/lib/notifications/action-kind';
import { isSessionId } from '@/lib/panes/pane-address';
import { formatRelativeTime } from '@/lib/relative-time';
import type { ChiCacheRow, NotificationRow, Project } from '@/lib/tauri-cmd';
import type { SessionEventMessage, SessionRow } from '@/lib/transport/chat-client';
import { inProject, isUnder } from '@/shell/conversations/store';

// ─── The address ─────────────────────────────────────────────────────────────

/** The conversation the page's address names, if any. */
export function sessionInUrl(search: string): string | null {
	const id = new URLSearchParams(search).get('session');
	return isSessionId(id) ? id : null;
}

export function remoteUrl(sessionId: string | null): string {
	return sessionId ? `/remote?session=${encodeURIComponent(sessionId)}` : '/remote';
}

/** Where a phone's page belongs, whatever address it was opened at. Only an
 *  address that is already the phone's keeps its conversation. */
export function remoteBootUrl(loc: Pick<Location, 'pathname' | 'search'>): string {
	const own = /^\/remote\/?$/.test(loc.pathname);
	return remoteUrl(own ? sessionInUrl(loc.search) : null);
}

// ─── Approvals ───────────────────────────────────────────────────────────────

const TOOL_KIND: Record<string, string> = {
	Bash: 'execute',
	BashOutput: 'execute',
	Edit: 'edit',
	MultiEdit: 'edit',
	NotebookEdit: 'edit',
	Write: 'edit',
	Read: 'read',
	Glob: 'search',
	Grep: 'search',
	WebFetch: 'fetch',
	WebSearch: 'fetch',
};

const kindOf = (tool: string) => TOOL_KIND[tool] ?? 'other';

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/** An approval asked in a terminal. `null` when the row doesn't carry the
 *  whole of what it asks for: the card must not show a part as if it were
 *  all. */
export function askFromHookRow(row: NotificationRow): Ask | null {
	const action = asKnownNotificationAction(row.action);
	if (action?.kind !== 'permission.decide' || action.via !== 'hooks') return null;
	const target = text(action.target);
	if (!action.tool || !target) return null;
	return {
		id: action.requestId,
		notificationId: row.id,
		askedAt: row.createdAt,
		expiresAt: null,
		resolved: null,
		engine: 'claude-code',
		tool: action.tool,
		kind: kindOf(action.tool),
		target,
		claim: null,
		diffs: [],
	};
}

/** The conversation a notification is about. */
export function rowSessionId(row: NotificationRow): string | null {
	const action = asKnownNotificationAction(row.action);
	if (action?.kind === 'open.session') return action.sessionId;
	return action?.kind === 'permission.decide' && action.via === 'session' ? action.sessionId : null;
}

/** What `requestId` asks for, from the conversation's own events. `null`: not
 *  in these events, or too long to have been kept whole. */
export function askFromEvents(
	events: readonly SessionEventMessage[],
	requestId: string,
	engine: string,
	cwd: string | null = null
): Ask | null {
	const asked = events.find(
		(e) => e.event.type === 'ask_opened' && e.event.request_id === requestId
	);
	const opened = asked?.event;
	const call = events.find(
		(e) =>
			e.event.sessionUpdate === 'tool_call' &&
			opened?.tool_call_id !== undefined &&
			e.event.toolCallId === opened.tool_call_id
	)?.event;
	if (!opened || !call) return null;
	const meta = (call._meta as { ikenga?: { truncated?: boolean } } | undefined)?.ikenga;
	if (meta?.truncated) return null;
	const input = (call.rawInput ?? {}) as Record<string, unknown>;
	const tool = String(opened.tool ?? '');
	const target =
		text(input.command) ??
		text(input.file_path) ??
		text(input.notebook_path) ??
		text(input.path) ??
		text(input.url) ??
		// A tool Ikenga doesn't know: everything it was given.
		(Object.keys(input).length > 0 ? JSON.stringify(input, null, 2) : null);
	const diffs = (Array.isArray(call.content) ? call.content : []).flatMap((c) =>
		c?.type === 'diff' && typeof c.path === 'string'
			? [{ path: c.path, oldText: c.oldText ?? null, newText: String(c.newText ?? '') }]
			: []
	);
	return {
		id: requestId,
		notificationId: typeof opened.notification_id === 'number' ? opened.notification_id : null,
		askedAt: asked?.time ?? null,
		cwd,
		expiresAt: typeof opened.expires_at === 'number' ? opened.expires_at : null,
		resolved: null,
		engine,
		tool,
		kind: text(call.kind) ?? kindOf(tool),
		target,
		claim: text(input.description),
		diffs,
	};
}

// ─── Needs you ───────────────────────────────────────────────────────────────

/** A failure older than this is in Chats, not in front of you. */
const FAILURE_DAYS = 3;

export interface NeedsYou {
	/** Approvals and questions still open, oldest first: longest wait on top. */
	asks: NotificationRow[];
	failedSessions: SessionRow[];
	/** `run_failed` notifications not dismissed yet. */
	failedRuns: NotificationRow[];
	/** Drafts waiting in the Outbox. */
	drafts: number;
	count: number;
}

export function needsYou(input: {
	asks: readonly NotificationRow[];
	sessions: readonly SessionRow[];
	failedRuns: readonly NotificationRow[];
	drafts: number;
	now?: number;
}): NeedsYou {
	const now = input.now ?? Date.now();
	const since = now - FAILURE_DAYS * 86_400_000;
	const asks = input.asks
		.filter((r) => {
			if (r.resolvedAt != null) return false;
			const action = asKnownNotificationAction(r.action);
			return action && 'expiresAtMs' in action ? now < action.expiresAtMs : true;
		})
		.sort((a, b) => a.createdAt - b.createdAt);
	const failedSessions = input.sessions.filter(
		(s) =>
			(s.state === 'failed' || s.state === 'interrupted') &&
			(Date.parse(s.last_seen_at ?? '') || now) > since
	);
	const ids = new Set(input.sessions.map((s) => s.id));
	const failedRuns = input.failedRuns.filter((r) => {
		const action = asKnownNotificationAction(r.action);
		// A conversation that failed is listed once, as itself.
		const isSession = action?.kind === 'open.chi_run' && ids.has(action.runId);
		return r.kind === 'run_failed' && r.readAt == null && !isSession && r.updatedAt > since;
	});
	return {
		asks,
		failedSessions,
		failedRuns,
		drafts: input.drafts,
		count: asks.length + failedSessions.length + failedRuns.length + (input.drafts > 0 ? 1 : 0),
	};
}

// ─── Chats and projects ──────────────────────────────────────────────────────

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function projectName(
	row: Pick<SessionRow, 'project_id' | 'cwd'>,
	projects: readonly Project[]
): string {
	return projects.find((p) => inProject(row, p))?.display_name ?? baseName(row.cwd);
}

/** The line under a session's title. */
export function sessionLine(row: SessionRow): string {
	switch (row.state) {
		case 'needs_you':
			return 'Needs you';
		case 'starting':
		case 'running':
			return 'Working';
		case 'failed':
			return row.error ? `Failed: ${row.error}` : 'Failed';
		case 'interrupted':
			return 'Interrupted';
		case 'parked':
			return 'Parked';
		case 'in_terminal':
			return 'Open in a terminal';
		default:
			return 'Ready';
	}
}

export function sessionTime(row: SessionRow, now = Date.now()): string {
	const at = Date.parse(row.last_seen_at ?? row.started_at ?? '');
	return Number.isFinite(at) ? formatRelativeTime(at, now) : '';
}

/** Every word typed must be in the title, the project, the engine or the state. */
export function matchesSearch(haystack: string, query: string): boolean {
	const hay = haystack.toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/)
		.every((w) => hay.includes(w));
}

/** "1 working, 1 needs you", or what is there when nothing is going on. */
export function sessionSummary(rows: readonly SessionRow[]): string {
	const count = (...states: SessionRow['state'][]) =>
		rows.filter((r) => states.includes(r.state)).length;
	const parts = [
		[count('starting', 'running'), 'working'],
		[count('needs_you'), 'needs you'],
		[count('failed', 'interrupted'), 'failed'],
	].flatMap(([n, word]) => (n ? [`${n} ${word}`] : []));
	if (parts.length > 0) return parts.join(', ');
	if (rows.length === 0) return 'No sessions';
	return `Nothing running, ${rows.length} session${rows.length === 1 ? '' : 's'}`;
}

/** A project's latest one-off runs. Conversations are counted above them. */
export function projectRuns(
	runs: readonly ChiCacheRow[],
	project: Pick<Project, 'root_path'>,
	conversations: ReadonlySet<string>
): ChiCacheRow[] {
	return runs
		.filter((r) => !conversations.has(r.run_id) && isUnder(r.cwd, project.root_path))
		.slice(0, 2);
}
