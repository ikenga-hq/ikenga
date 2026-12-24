// The Sessions section's rows: agents in terminals, conversations and plain
// shells in one list, in the order they matter. What a session is doing comes from
// `readSession`, like in the Chi sidebar, the tabs and Home, and what needs you
// from the list the title row counts, so none of them can disagree.

import { useMemo } from 'react';
import { SKIP } from '@/conversation/modes';
import { pathKey } from '@/lib/paths/spelling';
import { useNeedsYou } from '@/lib/queries/needs-you';
import type { SeatView } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { useNow } from '@/lib/use-now';
import { terminalEngine, useSeatRoster } from '@/shell/companion/seat-roster';
import { readSession, stateName } from '@/shell/companion/session-state';
import { conversationTitle } from '@/shell/conversations/store';
import { fileName } from '@/shell/search/match';
import { useAgentActivityStore } from '@/terminal/agent-activity';
import { asksNothing } from '@/terminal/claude-wrap';
import { useSessionLogStore } from '@/terminal/session-log';
import type { TerminalTab } from '@/terminal/session-store';
import { useTerminalTitles } from '@/terminal/use-terminal-titles';

export type SessionMark = 'waiting' | 'failed' | 'working' | 'done' | 'parked' | null;

export interface SessionItem {
	/** Stays the same for as long as the session does. */
	key: string;
	name: string;
	/** The one word at the end of the row; none for a shell that just runs. */
	word: string | null;
	mark: SessionMark;
	engine: string | null;
	/** It runs everything without asking: a conversation set to, in words, or a
	 *  terminal Ikenga started that way, as only a sign. */
	asksNothing: 'chosen' | 'started' | null;
	folder: string;
	of: { terminal: TerminalTab } | { conversation: SessionRow };
	/** Smaller comes first: what it is about, then where in that. */
	group: Group;
	rank: number;
}

/** In the order they are shown. */
export enum Group {
	NeedsYou,
	Failed,
	Working,
	Ready,
	Shell,
	Over,
}

export const isAgent = (t: TerminalTab) => Boolean(t.spec.wrap || t.claudeSessionId);

export const bySessionOrder = (a: SessionItem, b: SessionItem) =>
	a.group - b.group || a.rank - b.rank || (a.key < b.key ? -1 : 1);

const at = (time: string | null) => (time && Date.parse(time)) || 0;

/** Conversations without those that are in one of `tabs`: the host opened that
 *  terminal and said for which (`spec.conversationId`). */
export function withoutThoseInTerminals(
	conversations: readonly SessionRow[],
	tabs: readonly TerminalTab[]
): SessionRow[] {
	const taken = new Set(
		tabs
			.filter((t) => t.status === 'running' || t.status === 'spawning')
			.map((t) => t.spec.conversationId)
	);
	return conversations.filter((c) => c.state !== 'in_terminal' || !taken.has(c.id));
}

/** A tab's title says its folder and that it has ended. Here the row ends with the
 *  one, and the other is the project's own unless it says so. */
function inList(title: string, tab: TerminalTab, root: string | null): string {
	const own = root !== null && pathKey(tab.spec.cwd) === pathKey(root) ? fileName(root) : null;
	const parts = title.split(' · ').filter((p) => p !== 'exited' && p !== own);
	return parts.join(' · ') || title || 'Terminal';
}

/** Rows for some terminals and conversations, in the project whose folder is `root`. */
export function useSessionItems(
	root: string | null
): (tabs: readonly TerminalTab[], conversations: readonly SessionRow[]) => SessionItem[] {
	const { rows: needs } = useNeedsYou();
	const { seats } = useSeatRoster();
	const titleOf = useTerminalTitles();
	const activity = useAgentActivityStore((s) => s.byTerminal);
	const logs = useSessionLogStore((s) => s.byTerminal);
	const now = useNow(10_000);

	return useMemo(() => {
		const seatOf = new Map<string, SeatView>();
		for (const seat of seats) {
			const s = seat.session;
			if (s) seatOf.set(s.kind === 'terminal' ? s.terminal_id : s.run_id, seat);
		}

		const terminal = (tab: TerminalTab): SessionItem => {
			const seat = seatOf.get(tab.id);
			const name = seat ? `@${seat.name}` : inList(titleOf(tab.id)?.label ?? tab.title, tab, root);
			const over = tab.status === 'exited' || tab.status === 'error';
			const base = {
				key: tab.id,
				name,
				engine: seat?.engine_id ?? terminalEngine(tab),
				asksNothing:
					!over && tab.spec.wrap && asksNothing(tab.spec.wrap) ? ('started' as const) : null,
				folder: tab.spec.cwd,
				of: { terminal: tab },
			};
			if (!seat && !isAgent(tab) && !tab.spec.conversationId) {
				return over
					? { ...base, word: 'ended', mark: 'done', group: Group.Over, rank: -(tab.endedAt ?? 0) }
					: { ...base, word: null, mark: null, group: Group.Shell, rank: tab.createdAt };
			}
			const s = readSession({
				ref: tab.id,
				name,
				seat: over ? undefined : seat,
				over,
				needs,
				activity: activity[tab.id],
				log: logs[tab.id],
				tab,
				now,
			});
			if (s.requests[0]) {
				const rank = s.requests[0].createdAt;
				return { ...base, word: 'needs you', mark: 'waiting', group: Group.NeedsYou, rank };
			}
			if (s.failure) {
				const rank = -s.failure.createdAt;
				return { ...base, word: 'failed', mark: 'failed', group: Group.Failed, rank };
			}
			if (tab.status === 'error') {
				const word = tab.startError ? 'didn’t start' : 'out of reach';
				return { ...base, word, mark: 'failed', group: Group.Failed, rank: -(tab.endedAt ?? 0) };
			}
			if (over || s.doing.kind === 'over') {
				const word = tab.waits ? 'stopped' : 'ended';
				// Stopped by the restart, which left no time: the newest there is.
				const rank = tab.waits ? -Number.MAX_SAFE_INTEGER : -(tab.endedAt ?? 0);
				return { ...base, word, mark: 'done', group: Group.Over, rank };
			}
			const works = s.group === 'working' || s.doing.kind === 'starting';
			return {
				...base,
				word: stateName(s),
				mark: works ? 'working' : 'done',
				group: works ? Group.Working : Group.Ready,
				rank: tab.createdAt,
			};
		};

		const conversation = (row: SessionRow): SessionItem => {
			const seat = seatOf.get(row.id);
			const s = readSession({
				ref: row.id,
				name: conversationTitle(row),
				conversation: row,
				needs,
				activity: undefined,
				log: undefined,
				tab: undefined,
				now,
			});
			const base = {
				key: row.id,
				name: seat ? `@${seat.name}` : conversationTitle(row),
				engine: row.engine_id,
				asksNothing: row.mode === SKIP ? ('chosen' as const) : null,
				folder: row.cwd,
				of: { conversation: row },
			};
			const started = at(row.started_at);
			const last = -at(row.last_seen_at);
			if (s.requests.length > 0 || row.state === 'needs_you') {
				// Its request can arrive a moment after its state.
				const rank = s.requests[0]?.createdAt ?? Number.MAX_SAFE_INTEGER;
				return { ...base, word: 'needs you', mark: 'waiting', group: Group.NeedsYou, rank };
			}
			if (s.failure || row.state === 'failed' || row.state === 'interrupted') {
				const word = row.state === 'interrupted' ? 'interrupted' : 'failed';
				return { ...base, word, mark: 'failed', group: Group.Failed, rank: last };
			}
			if (row.state === 'parked') {
				return { ...base, word: 'parked', mark: 'parked', group: Group.Over, rank: last };
			}
			const works = s.group === 'working';
			return {
				...base,
				word: stateName(s),
				mark: works ? 'working' : 'done',
				group: works ? Group.Working : Group.Ready,
				rank: started,
			};
		};

		return (tabs, conversations) =>
			[...tabs.map(terminal), ...conversations.map(conversation)].sort(bySessionOrder);
	}, [seats, needs, titleOf, activity, logs, now, root]);
}

// ─── Rows that don't jump ────────────────────────────────────────────────────

export interface Listed<T> {
	/** In sight. */
	shown: T[];
	/** Behind "12 earlier". */
	earlier: T[];
	/** Keys of those that are no more, still in their place. */
	gone: ReadonlySet<string>;
}

/**
 * What to draw while someone points at the list, given what was drawn before: each
 * row where it was, with what it says now; one that is no more stays in its place;
 * new ones come last.
 */
export function holdPlaces<T extends { key: string }>(
	before: Listed<T>,
	now: Listed<T>
): Listed<T> {
	const all = new Map([...now.shown, ...now.earlier].map((r) => [r.key, r]));
	const gone = new Set<string>();
	const keep = (rows: readonly T[]) =>
		rows.map((r) => {
			const still = all.get(r.key);
			if (!still) gone.add(r.key);
			all.delete(r.key);
			return still ?? r;
		});
	const shown = keep(before.shown);
	const earlier = keep(before.earlier);
	return { shown: [...shown, ...all.values()], earlier, gone };
}
