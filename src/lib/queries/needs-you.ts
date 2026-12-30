// What needs you: the one list every surface reads.
//
// Rust owns the rule (`NEEDS_YOU`, `server/shared/notifications/mod.rs`):
// a request or system problem until it is over, a failed run, blocked action
// or invite until it is dismissed. This hook reads that list and derives the
// count from the very rows it returns, so a badge can't say three while the
// panel shows two. Don't filter or count notifications anywhere else.
//
// A request to spend more is a `system` row, a kind that can be muted. A
// conversation is stopped until somebody answers it, so it is read on its own,
// muted or not.

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { notificationsListQueryOptions } from '@/lib/queries/notifications';
import { spendAskOf } from '@/lib/spending';
import {
	type NotificationAsk,
	type NotificationKind,
	type NotificationRow,
	notificationsList,
} from '@/lib/tauri-cmd';

/** Far above what one person can have waiting; the badge says "99+" long before. */
const NEEDS_YOU_LIMIT = 500;

const FILTER = { needsYou: true, limit: NEEDS_YOU_LIMIT };

/** Open requests to spend more, whatever is muted. */
export async function openSpendRequests(): Promise<NotificationRow[]> {
	const rows = await notificationsList({ ...FILTER, kinds: ['system'], includeMuted: true });
	return rows.filter((r) => spendAskOf(r) !== null);
}

async function readNeedsYou(): Promise<NotificationRow[]> {
	const [rows, spending] = await Promise.all([notificationsList(FILTER), openSpendRequests()]);
	const listed = new Set(rows.map((r) => r.id));
	return [...rows, ...spending.filter((r) => !listed.has(r.id))];
}

export function needsYouQueryOptions() {
	return {
		...notificationsListQueryOptions(FILTER),
		queryFn: readNeedsYou,
		// Every change arrives as an event; this only heals a missed one.
		refetchInterval: 60_000,
	};
}

/** Requests first (something is stopped until you answer), then the machine's
 *  own problems, then what already ended badly, then invites. */
const RANK: Partial<Record<NotificationKind, number>> = {
	permission: 0,
	system: 1,
	run_failed: 2,
	violation: 2,
	invite: 3,
};

/** Most urgent first; within a group, the longest wait first. */
export function orderNeedsYou(rows: readonly NotificationRow[]): NotificationRow[] {
	const rank = (r: NotificationRow) => RANK[r.kind] ?? 9;
	return [...rows].sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt || a.id - b.id);
}

export interface NeedsYou {
	rows: NotificationRow[];
	/** `rows.length`, every project. */
	count: number;
	/** `failed` with rows means the last good list is still shown. */
	state: 'loading' | 'failed' | 'ready';
	error: string | null;
	refetch: () => void;
}

const NONE: NotificationRow[] = [];

export function useNeedsYou(): NeedsYou {
	const query = useQuery(needsYouQueryOptions());
	const rows = useMemo(() => (query.data ? orderNeedsYou(query.data) : NONE), [query.data]);
	const error = query.error
		? query.error instanceof Error
			? query.error.message
			: String(query.error)
		: null;
	return {
		rows,
		count: rows.length,
		state: query.isError ? 'failed' : query.data ? 'ready' : 'loading',
		error,
		refetch: () => void query.refetch(),
	};
}

/** The button's words. A list that couldn't be read is never "nothing". */
export function needsYouLabel({ count, state }: Pick<NeedsYou, 'count' | 'state'>): string {
	if (count > 0) return count === 1 ? '1 needs you' : `${count > 99 ? '99+' : count} need you`;
	if (state === 'loading') return 'Checking…';
	if (state === 'failed') return "Can't check";
	return 'Nothing waiting';
}

/** The whole request behind a `permission` row, when its row carries one. */
export function askOf(row: NotificationRow): NotificationAsk | null {
	const ask = (row.action as { ask?: unknown } | null)?.ask;
	if (!ask || typeof ask !== 'object') return null;
	const a = ask as Partial<NotificationAsk>;
	return {
		tool: typeof a.tool === 'string' ? a.tool : null,
		text: typeof a.text === 'string' ? a.text : '',
		clipped: a.clipped === true,
		says: typeof a.says === 'string' && a.says ? a.says : null,
		cwd: typeof a.cwd === 'string' && a.cwd ? a.cwd : null,
	};
}

/** The terminal (tab id) a row came from, when it names one. */
export function terminalOf(row: NotificationRow): string | null {
	const id = (row.action as { terminalId?: unknown } | null)?.terminalId;
	return typeof id === 'string' && id ? id : null;
}

/** The session a request came from: its terminal, or its conversation. */
export function sessionOf(row: NotificationRow): string | null {
	const a = row.action as { kind?: unknown; via?: unknown; sessionId?: unknown } | null;
	const inConversation =
		a?.kind === 'open.session' || (a?.kind === 'permission.decide' && a.via === 'session');
	return inConversation && typeof a?.sessionId === 'string' ? a.sessionId : terminalOf(row);
}

/** What the asker wants, as the rest of a sentence that starts with its name. */
export function requestSentence(row: NotificationRow): string {
	if ((row.action as { kind?: unknown } | null)?.kind === 'open.terminal') {
		return 'is asking in its terminal';
	}
	const tool = askOf(row)?.tool ?? null;
	switch (tool) {
		case null:
			return 'is asking for permission';
		case 'Bash':
		case 'PowerShell':
			return 'wants to run a command';
		case 'Edit':
		case 'MultiEdit':
		case 'NotebookEdit':
			return 'wants to change a file';
		case 'Write':
			return 'wants to write a file';
		case 'Read':
			return 'wants to read a file';
		case 'WebFetch':
			return 'wants to open a web page';
		case 'WebSearch':
			return 'wants to search the web';
		case 'AskUserQuestion':
			return 'has a question';
		default:
			return `wants to use ${tool}`;
	}
}
