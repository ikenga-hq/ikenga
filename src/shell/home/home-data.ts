// What each part of Home shows, all of it about the active project except the
// schedules: those belong to the machine, no schedule source records a project.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { listTodos, type Todo } from '@/lib/iyke/memory';
import { terminalOf } from '@/lib/queries/needs-you';
import { projectArtifactsQueryOptions } from '@/lib/queries/project-artifacts';
import { seatsQueryKey } from '@/lib/queries/seats';
import { queryKeys } from '@/lib/query-keys';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	type ArtifactRow,
	type ChiCacheRow,
	chiList,
	type NotificationRow,
	type SeatView,
} from '@/lib/tauri-cmd';
import { useAutomations } from '@/shell/automations/use-automations';
import type { AutomationRow } from '@/shell/automations/types';
import { engineRunsInTerminal } from '@/shell/companion/resolve-target';
import { atName, engineShort } from '@/shell/companion/seat-model';
import { terminalEngine, useSeatRoster } from '@/shell/companion/seat-roster';
import { sessionName } from '@/shell/companion/seat-sessions';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { useBelongsToProject, useProjectSessions } from '@/shell/explorer/sections/sessions';
import { type AgentActivity, useAgentActivityStore } from '@/terminal/agent-activity';
import { canResumeTab, type TerminalTab } from '@/terminal/session-store';

/** One part of Home: its rows, and whether to believe them. */
export interface Part<T> {
	rows: T[];
	state: 'loading' | 'failed' | 'ready';
	error: string | null;
	retry: () => void;
}

function partOf<T>(
	query: { isError: boolean; error: unknown; refetch: () => unknown },
	rows: T[] | undefined
): Part<T> {
	return {
		rows: rows ?? [],
		// Rows already read stay up while a re-read fails.
		state: rows ? 'ready' : query.isError ? 'failed' : 'loading',
		error: query.isError
			? query.error instanceof Error
				? query.error.message
				: String(query.error)
			: null,
		retry: () => void query.refetch(),
	};
}

// ─── Sessions ───────────────────────────────────────────────────────────────

/** With no word from an agent for this long outside a tool, "working" is a
 *  guess: an interrupted turn never reports its end. */
export const QUIET_AFTER_MS = 10 * 60_000;

export type SessionDoing =
	| { kind: 'working'; tool: string | null; since: number }
	/** Its turn is over: the prompt is yours. */
	| { kind: 'idle'; since: number }
	/** It was working and has gone silent. */
	| { kind: 'silent'; since: number }
	/** Open, and this engine doesn't say what it is doing. */
	| { kind: 'open' };

export function doingOf(activity: AgentActivity | undefined, now: number): SessionDoing {
	if (!activity || activity.state === 'ended') return { kind: 'open' };
	if (activity.state === 'idle') return { kind: 'idle', since: activity.since };
	if (!activity.tool && now - activity.heardAt > QUIET_AFTER_MS) {
		return { kind: 'silent', since: activity.heardAt };
	}
	return { kind: 'working', tool: activity.tool, since: activity.since };
}

export interface OpenSession {
	key: string;
	name: string;
	/** What it is about, when its title says more than its name. */
	about: string | null;
	engine: string;
	doing: SessionDoing;
	/** Terminal to open, or `null` for a run with no terminal. */
	terminalId: string | null;
	/** Conversation to open, when the run is one. */
	conversationId: string | null;
}

export interface PastSession {
	key: string;
	name: string;
	about: string | null;
	/** When it ended; `started` when only that is known. */
	when: { ended: number } | { started: number };
	resume: { seat: SeatView } | { terminalId: string };
	/** Its last figures are filed under this. */
	ref: string | null;
}

const isAgentTab = (t: TerminalTab) => Boolean(t.spec.wrap || t.claudeSessionId);
const isOpenTab = (t: TerminalTab) => t.status === 'running' || t.status === 'spawning';

/** A title worth repeating: not the bare program or the seat's own name. */
function aboutOf(tab: TerminalTab, name: string): string | null {
	const title = tab.title.trim();
	const dull = new Set([name, tab.spec.cmd[0], tab.spec.wrap?.engine, 'claude', 'shell', 'Claude']);
	return title && !dull.has(title) ? title : null;
}

const doingRank = { working: 0, silent: 1, open: 2, idle: 3 } as const;

export interface Sessions {
	/** Working ones first. Those with a request waiting are not among them. */
	open: OpenSession[];
	/** Everything open, the ones waiting on you included. */
	total: number;
	/** Newest first; only what can really be resumed. */
	past: PastSession[];
	runs: Part<ChiCacheRow>;
	seats: { state: 'loading' | 'error' | 'ready'; error: string | null };
	retrySeats: () => void;
}

/** Runs have no change event; a finished one leaves within this. */
const RUNS_POLL_MS = 15_000;

export function useSessions(needs: readonly NotificationRow[], now: number): Sessions {
	const queryClient = useQueryClient();
	const projectId = useShellStore((s) => s.activeProjectId);
	const { mine } = useProjectSessions(projectId);
	const isMine = useBelongsToProject(projectId);
	const roster = useSeatRoster();
	const conversationsOn = useConversationsEnabled();
	const activity = useAgentActivityStore((s) => s.byTerminal);
	const runsQuery = useQuery({
		queryKey: queryKeys.home.runs(),
		queryFn: () => chiList(null, 200),
		refetchInterval: RUNS_POLL_MS,
	});
	const runs = useMemo(
		() =>
			runsQuery.data?.filter(
				(r) => (r.status === 'running' || r.status === 'queued') && r.cwd && isMine(r.cwd)
			),
		[runsQuery.data, isMine]
	);

	return useMemo(() => {
		const seatOf = new Map<string, SeatView>();
		for (const seat of roster.seats) {
			const s = seat.session;
			if (s) seatOf.set(s.kind === 'terminal' ? s.terminal_id : s.run_id, seat);
		}
		const nameOf = (id: string) => {
			const seat = seatOf.get(id);
			return seat ? atName(seat.name) : sessionName(id);
		};
		const waiting = new Set(needs.map(terminalOf));
		// A seat's terminal is an agent's however it was started.
		const agents = mine.filter((t) => isAgentTab(t) || seatOf.has(t.id));
		const openTabs = agents.filter((t) => isOpenTab(t) && activity[t.id]?.state !== 'ended');

		const open: OpenSession[] = openTabs
			.filter((t) => !waiting.has(t.id) && !t.permissionPending)
			.map((t) => {
				const name = nameOf(t.id);
				const engine = seatOf.get(t.id)?.engine_id ?? terminalEngine(t);
				return {
					key: t.id,
					name,
					about: aboutOf(t, name),
					engine: engine ? engineShort(engine) : (t.spec.wrap?.engine ?? 'claude'),
					doing: doingOf(activity[t.id], now),
					terminalId: t.id,
					conversationId: null,
				};
			});
		for (const r of runs ?? []) {
			const since = Date.parse(r.started_at ?? '');
			const conversation = conversationsOn && r.owner === 'conversation';
			// Nobody knows an unseated conversation by its number: its title names it.
			const titled = conversation && !seatOf.has(r.run_id);
			open.push({
				key: r.run_id,
				name: titled ? r.brief || 'New conversation' : nameOf(r.run_id),
				about: titled ? null : (r.brief ?? null),
				engine: engineShort(r.engine_id),
				doing:
					r.status === 'running' && Number.isFinite(since)
						? { kind: 'working', tool: null, since }
						: { kind: 'open' },
				terminalId: null,
				conversationId: conversation ? r.run_id : null,
			});
		}
		open.sort((a, b) => doingRank[a.doing.kind] - doingRank[b.doing.kind]);

		const past: PastSession[] = [];
		const seated = new Set<string>();
		for (const seat of roster.seats) {
			const s = seat.session;
			if (seat.status !== 'vacant' || s?.kind !== 'terminal') continue;
			seated.add(s.terminal_id);
			// A seat with no terminal to resume in needs an instruction first.
			if (!seat.resume.resumable || !engineRunsInTerminal(seat.engine_id)) continue;
			const tab = mine.find((t) => t.id === s.terminal_id);
			past.push({
				key: `seat:${seat.id}`,
				name: atName(seat.name),
				about: tab ? aboutOf(tab, atName(seat.name)) : null,
				when: { ended: tab?.endedAt ?? seat.last_active_at },
				resume: { seat },
				ref: s.terminal_id,
			});
		}
		for (const t of agents) {
			if (isOpenTab(t) || seated.has(t.id) || !canResumeTab(t)) continue;
			const name = nameOf(t.id);
			past.push({
				key: t.id,
				name,
				about: aboutOf(t, name),
				when: t.endedAt ? { ended: t.endedAt } : { started: t.createdAt },
				resume: { terminalId: t.id },
				ref: t.id,
			});
		}
		const at = (p: PastSession) => ('ended' in p.when ? p.when.ended : p.when.started);
		past.sort((a, b) => at(b) - at(a));

		return {
			open,
			total: openTabs.length + (runs?.length ?? 0),
			past,
			runs: partOf(runsQuery, runs),
			seats: { state: roster.state, error: roster.error },
			retrySeats: () => void queryClient.invalidateQueries({ queryKey: seatsQueryKey(projectId) }),
		};
	}, [roster, mine, activity, needs, runs, runsQuery, now, projectId, queryClient, conversationsOn]);
}

// ─── The rest ───────────────────────────────────────────────────────────────

function startOfToday(now: number): number {
	const d = new Date(now);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Artifacts written since midnight, newest first. */
export function useCameOutToday(now: number): Part<ArtifactRow> {
	const root = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.root_path ?? null
	);
	const query = useQuery({
		...projectArtifactsQueryOptions(root),
		enabled: root !== null,
		// The walk has no change event.
		refetchInterval: 60_000,
	});
	const midnight = startOfToday(now);
	const rows = useMemo(() => {
		if (root === null) return [];
		// The query keeps the last project's rows while this one's load.
		if (query.isPlaceholderData || !query.data) return undefined;
		return query.data.rows
			.filter((r) => r.modified_at >= midnight)
			.sort((a, b) => b.modified_at - a.modified_at);
	}, [root, query.isPlaceholderData, query.data, midnight]);
	return partOf(query, rows);
}

const TODO_RANK: Partial<Record<Todo['status'], number>> = { in_progress: 0, open: 1, blocked: 2 };

export function useNextTodos(): Part<Todo> & { queryKey: readonly unknown[] } {
	const projectId = useShellStore((s) => s.activeProjectId);
	const queryKey = queryKeys.home.todos(projectId);
	const query = useQuery({
		queryKey,
		queryFn: async () => (await listTodos({ scope: `project:${projectId}` }))?.todos ?? [],
		staleTime: 15_000,
		// Agents add these too, and nothing announces it.
		refetchInterval: 60_000,
	});
	const rows = useMemo(
		() =>
			query.data
				?.filter((t) => TODO_RANK[t.status] !== undefined)
				.sort((a, b) => TODO_RANK[a.status]! - TODO_RANK[b.status]!),
		[query.data]
	);
	return { ...partOf(query, rows), queryKey };
}

/** What runs on a clock, soonest known run first. */
export function useScheduled(): Part<AutomationRow> {
	const { rows, isLoading, error, refetch } = useAutomations();
	const scheduled = useMemo(
		() =>
			rows
				.filter((r) => r.cronWords)
				.sort((a, b) => (a.nextRunAtMs ?? Infinity) - (b.nextRunAtMs ?? Infinity)),
		[rows]
	);
	return partOf(
		{ isError: Boolean(error), error, refetch },
		isLoading || error ? undefined : scheduled
	);
}
