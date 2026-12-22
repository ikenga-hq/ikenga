// What each part of Home shows, all of it about the active project except the
// schedules: those belong to the machine, no schedule source records a project.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { terminalOf } from '@/lib/queries/needs-you';
import { projectArtifactsQueryOptions } from '@/lib/queries/project-artifacts';
import { seatsQueryKey } from '@/lib/queries/seats';
import { queryKeys } from '@/lib/query-keys';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	type ArtifactRow,
	type ChiCacheRow,
	chiList,
	isRemoteWebSession,
	type NotificationRow,
	type SeatView,
} from '@/lib/tauri-cmd';
import { nextTodos, type TodoView, useProjectTodos } from '@/lib/work-lists/todos';
import { useAutomations } from '@/shell/automations/use-automations';
import type { AutomationRow } from '@/shell/automations/types';
import { engineRunsInTerminal } from '@/shell/companion/resolve-target';
import { atName, engineShort } from '@/shell/companion/seat-model';
import { terminalEngine, useSeatRoster } from '@/shell/companion/seat-roster';
import { sessionName } from '@/shell/companion/seat-sessions';
import { doingOf, type SessionDoing, taskOf } from '@/shell/companion/session-state';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { useBelongsToProject, useProjectSessions } from '@/shell/explorer/sections/sessions';
import { useAgentActivityStore } from '@/terminal/agent-activity';
import { useSessionLogStore } from '@/terminal/session-log';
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

export interface OpenSession {
	key: string;
	name: string;
	/** What it is about: your last instruction, else its title. */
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

const doingRank = { working: 0, silent: 1, starting: 2, open: 3, idle: 4, over: 5 } as const;

export interface Sessions {
	/** Working ones first. Those with a request waiting are not among them. */
	open: OpenSession[];
	/** Open, with a request waiting on you. */
	waiting: OpenSession[];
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
	const logs = useSessionLogStore((s) => s.byTerminal);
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
		const openTabs = agents.filter(
			(t) => isOpenTab(t) && doingOf(activity[t.id], now, seatOf.get(t.id)).kind !== 'over'
		);

		const asks = (t: TerminalTab) => waiting.has(t.id) || Boolean(t.permissionPending);
		const describe = (t: TerminalTab): OpenSession => {
			const name = nameOf(t.id);
			const engine = seatOf.get(t.id)?.engine_id ?? terminalEngine(t);
			return {
				key: t.id,
				name,
				about: taskOf(logs[t.id], t, name),
				engine: engine ? engineShort(engine) : (t.spec.wrap?.engine ?? 'claude'),
				doing: doingOf(activity[t.id], now, seatOf.get(t.id)),
				terminalId: t.id,
				conversationId: null,
			};
		};
		const open = openTabs.filter((t) => !asks(t)).map(describe);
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
				about: taskOf(logs[s.terminal_id], tab, atName(seat.name)),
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
				about: taskOf(logs[t.id], t, name),
				when: t.endedAt ? { ended: t.endedAt } : { started: t.createdAt },
				resume: { terminalId: t.id },
				ref: t.id,
			});
		}
		const at = (p: PastSession) => ('ended' in p.when ? p.when.ended : p.when.started);
		past.sort((a, b) => at(b) - at(a));

		return {
			open,
			waiting: openTabs.filter(asks).map(describe),
			total: openTabs.length + (runs?.length ?? 0),
			past,
			runs: partOf(runsQuery, runs),
			seats: { state: roster.state, error: roster.error },
			retrySeats: () => void queryClient.invalidateQueries({ queryKey: seatsQueryKey(projectId) }),
		};
	}, [
		roster,
		mine,
		activity,
		logs,
		needs,
		runs,
		runsQuery,
		now,
		projectId,
		queryClient,
		conversationsOn,
	]);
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

/** Under way first, then free to start, then waiting. */
export function useNextTodos(): Part<TodoView> {
	const list = useProjectTodos(useShellStore((s) => s.activeProjectId));
	const rows = useMemo(() => nextTodos(list.views), [list.views]);
	return {
		rows,
		// In a browser there is nothing to wait for; the section says where they are.
		state: isRemoteWebSession() ? 'ready' : list.state,
		error: list.problem,
		retry: list.retry,
	};
}

/** What runs on a clock, soonest known run first. */
export function useScheduled(): Part<AutomationRow> {
	const { rows, state, problems, refetch } = useAutomations();
	const scheduled = useMemo(
		() =>
			rows
				.filter((r) => r.cronWords)
				.sort((a, b) => (a.nextRunAtMs ?? Infinity) - (b.nextRunAtMs ?? Infinity)),
		[rows]
	);
	// Workflows aren't on a clock, so they are none of this part's.
	const problem = problems.find((p) => p.part !== 'workflows');
	return {
		rows: scheduled,
		// A part that couldn't be read is not "nothing scheduled".
		state: state === 'ready' && problem && scheduled.length === 0 ? 'failed' : state,
		error: problem ? `${problem.what}: ${problem.why}` : null,
		retry: refetch,
	};
}
