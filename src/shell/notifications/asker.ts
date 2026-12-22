// Who a "Needs you" row is about: the seat holding its session, else the
// session's own name, else the engine. Seats are per project and the list
// spans all of them, so each project with a waiting row is looked up.

import { useQueries } from '@tanstack/react-query';
import { useMemo } from 'react';
import { sessionOf } from '@/lib/queries/needs-you';
import { seatsQueryOptions } from '@/lib/queries/seats';
import { useShellStore } from '@/lib/shell/shell-store';
import type { NotificationRow } from '@/lib/tauri-cmd';
import { sessionName } from '@/shell/companion/seat-sessions';
import { useTerminalStore } from '@/terminal/session-store';

export type AskerOf = (row: NotificationRow) => string;

export function useAskerNames(rows: readonly NotificationRow[]): AskerOf {
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const tabs = useTerminalStore((s) => s.tabs);
	const projectIds = useMemo(() => {
		const ids = new Set<string>();
		for (const row of rows) {
			if (row.kind !== 'permission' || !sessionOf(row)) continue;
			const id = row.projectId ?? activeProjectId;
			if (id) ids.add(id);
		}
		return [...ids].sort();
	}, [rows, activeProjectId]);
	const rosters = useQueries({ queries: projectIds.map((id) => seatsQueryOptions(id)) });

	const seatBySession = new Map<string, string>();
	for (const roster of rosters) {
		for (const seat of roster.data ?? []) {
			const s = seat.session;
			if (s) seatBySession.set(s.kind === 'terminal' ? s.terminal_id : s.run_id, `@${seat.name}`);
		}
	}
	return (row) => {
		const session = sessionOf(row);
		if (!session) return 'Claude';
		const seat = seatBySession.get(session);
		if (seat) return seat;
		return tabs.some((t) => t.id === session) ? sessionName(session) : 'Claude';
	};
}
