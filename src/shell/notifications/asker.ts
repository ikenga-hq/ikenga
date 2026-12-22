// Who a "Needs you" row is about: the seat holding its terminal, else the
// session's own name, else the engine. Seats are per project and the list
// spans all of them, so each project with a waiting row is looked up.

import { useQueries } from '@tanstack/react-query';
import { useMemo } from 'react';
import { terminalOf } from '@/lib/queries/needs-you';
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
			if (row.kind !== 'permission' || !terminalOf(row)) continue;
			const id = row.projectId ?? activeProjectId;
			if (id) ids.add(id);
		}
		return [...ids].sort();
	}, [rows, activeProjectId]);
	const rosters = useQueries({ queries: projectIds.map((id) => seatsQueryOptions(id)) });

	const seatByTerminal = new Map<string, string>();
	for (const roster of rosters) {
		for (const seat of roster.data ?? []) {
			if (seat.session?.kind === 'terminal') {
				seatByTerminal.set(seat.session.terminal_id, `@${seat.name}`);
			}
		}
	}
	return (row) => {
		const terminal = terminalOf(row);
		if (!terminal) return 'Claude';
		const seat = seatByTerminal.get(terminal);
		if (seat) return seat;
		return tabs.some((t) => t.id === terminal) ? sessionName(terminal) : 'Claude';
	};
}
