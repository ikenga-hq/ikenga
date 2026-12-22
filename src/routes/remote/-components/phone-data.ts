// What the three-tab phone client reads beyond the sessions and approvals
// `useRemoteData` already polls: failed runs, waiting drafts, projects, and
// the full text of an approval asked in a conversation.

import { useEffect, useRef, useState } from 'react';

import type { Ask } from '@/conversation/contract';
import { asKnownNotificationAction } from '@/lib/notifications/action-kind';
import {
	type ArtifactRow,
	type ChiCacheRow,
	chiList,
	type NotificationRow,
	notificationsList,
	paActionsList,
	type Project,
	projectArtifactsWalk,
	projectList,
	sessionEvents,
} from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';

import { askFromEvents, askFromHookRow } from './phone-model';

const POLL_MS = 10_000;
const RUNS = 50;

export interface PhoneData {
	runs: ChiCacheRow[];
	failedRuns: NotificationRow[];
	drafts: number;
	refresh: () => void;
}

export function usePhoneData(): PhoneData {
	const [data, setData] = useState<Omit<PhoneData, 'refresh'>>({
		runs: [],
		failedRuns: [],
		drafts: 0,
	});
	const [tick, setTick] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` asks for a fresh read.
	useEffect(() => {
		let live = true;
		const load = async () => {
			if (document.hidden) return;
			const [runs, failedRuns, drafts] = await Promise.all([
				chiList(null, RUNS).catch(() => null),
				notificationsList({ kinds: ['run_failed'], limit: 20 }).catch(() => null),
				paActionsList().catch(() => null),
			]);
			if (!live) return;
			// What couldn't be read stays as it was, rather than looking done.
			setData((d) => ({
				runs: runs ?? d.runs,
				failedRuns: failedRuns ?? d.failedRuns,
				drafts: drafts
					? drafts.filter((x) => ['awaiting', 'edited', 'failed'].includes(x.status)).length
					: d.drafts,
			}));
		};
		void load();
		const t = setInterval(() => void load(), POLL_MS);
		return () => {
			live = false;
			clearInterval(t);
		};
	}, [tick]);
	const refresh = useRef(() => setTick((t) => t + 1)).current;
	return { ...data, refresh };
}

/** Every run and terminal session the server lists, for looking one up by
 *  name. Read once, when `wanted`; the newest 200 are all it gives. */
export function useAllRuns(wanted: boolean): ChiCacheRow[] {
	const [rows, setRows] = useState<ChiCacheRow[]>([]);
	useEffect(() => {
		if (!wanted) return;
		let live = true;
		chiList(null, 200)
			.then((r) => live && setRows(r))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [wanted]);
	return rows;
}

/** Projects with a folder; `null` until read. */
export function useProjects(): Project[] | null {
	const [projects, setProjects] = useState<Project[] | null>(null);
	useEffect(() => {
		let live = true;
		projectList()
			.then((list) => live && setProjects(list.filter((p) => p.archived_at == null)))
			.catch(() => live && setProjects([]));
		return () => {
			live = false;
		};
	}, []);
	return projects;
}

/** The newest artifact of each project, by project id. */
export function useLatestArtifacts(
	projects: readonly Project[] | null
): Record<string, ArtifactRow | null> {
	const [latest, setLatest] = useState<Record<string, ArtifactRow | null>>({});
	useEffect(() => {
		let live = true;
		void (async () => {
			// One at a time: each walks a folder on the server.
			for (const p of projects ?? []) {
				if (!p.root_path) continue;
				const rows = await projectArtifactsWalk(p.root_path).catch(() => []);
				if (!live) return;
				const newest = [...rows].sort((a, b) => b.modified_at - a.modified_at)[0] ?? null;
				setLatest((l) => ({ ...l, [p.id]: newest }));
			}
		})();
		return () => {
			live = false;
		};
	}, [projects]);
	return latest;
}

/** `unknown`: what it asks for can't be shown whole here. */
export type AskDetail = Ask | 'loading' | 'unknown';

const PAGES = 5;

async function findAsk(sessionId: string, requestId: string, engine: string): Promise<Ask | null> {
	let events: Awaited<ReturnType<typeof sessionEvents>>['events'] = [];
	for (let page = 0; page < PAGES; page++) {
		const before = events[0]?.seq;
		const got = await sessionEvents(sessionId, before ? { beforeSeq: before } : undefined);
		if (got.events.length === 0) break;
		events = [...got.events, ...events];
		const ask = askFromEvents(events, requestId, engine, got.cwd);
		if (ask) return ask;
	}
	return null;
}

/** The whole of what each open approval asks for, by notification id. A
 *  conversation's is read from its events once; a failed read is tried again
 *  when the list next changes. */
export function useAskDetails(
	rows: readonly NotificationRow[],
	sessions: readonly SessionRow[]
): Map<number, AskDetail> {
	const [found, setFound] = useState<Map<number, AskDetail>>(new Map());
	const asked = useRef(new Set<number>());
	useEffect(() => {
		for (const row of rows) {
			const action = asKnownNotificationAction(row.action);
			if (action?.kind !== 'permission.decide' || action.via !== 'session') continue;
			if (asked.current.has(row.id)) continue;
			asked.current.add(row.id);
			const engine = sessions.find((s) => s.id === action.sessionId)?.engine_id ?? 'claude-code';
			findAsk(action.sessionId, action.requestId, engine)
				.then((ask) => setFound((m) => new Map(m).set(row.id, ask ?? 'unknown')))
				.catch(() => {
					asked.current.delete(row.id);
					setFound((m) => new Map(m).set(row.id, 'unknown'));
				});
		}
	}, [rows, sessions]);
	return new Map(
		rows.map((row) => {
			const action = asKnownNotificationAction(row.action);
			const inSession = action?.kind === 'permission.decide' && action.via === 'session';
			const detail: AskDetail = inSession
				? (found.get(row.id) ?? 'loading')
				: (askFromHookRow(row) ?? 'unknown');
			return [row.id, detail] as const;
		})
	);
}
