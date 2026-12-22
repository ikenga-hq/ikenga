// Who has a to-do. It is only a name on it, written by whoever gave it out, so
// it is matched to a seat when one goes by that name and shown as is when not.

import { useCallback, useMemo } from 'react';
import type { Todo } from '@/lib/iyke/memory';
import { useShellStore } from '@/lib/shell/shell-store';
import { projectScope, type TodoView } from '@/lib/work-lists/todos';
import { isPerson, writerName } from '@/lib/work-lists/words';
import { atName } from '@/shell/companion/seat-model';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { type SessionState, useSessionStates } from '@/shell/companion/session-state';

export interface Who {
	/** "you", "@lead", a name with no seat, or `null` for nobody. */
	name: string | null;
	/** What its seat is doing; `null` when it isn't one of this project's. */
	doing: SessionState | null;
}

const bare = (name: string) => name.trim().replace(/^@/, '').toLowerCase();

export function useWho(): {
	of: (todo: Todo) => Who;
	/** Who it can be given to, besides you and nobody. */
	seats: string[];
} {
	const projectId = useShellStore((s) => s.activeProjectId);
	const roster = useSeatRoster();
	const states = useSessionStates(roster);
	const of = useCallback(
		(todo: Todo): Who => {
			const name = writerName(todo.assignee);
			if (!name || isPerson(name)) return { name, doing: null };
			// Seats belong to a project; the same name elsewhere is someone else.
			const seat =
				todo.scope === projectScope(projectId)
					? roster.seats.find((s) => bare(s.name) === bare(name))
					: undefined;
			return seat
				? { name: atName(seat.name), doing: states.of(`seat:${seat.id}`) }
				: { name, doing: null };
		},
		[projectId, roster.seats, states]
	);
	const seats = useMemo(() => roster.seats.map((s) => atName(s.name)), [roster.seats]);
	return { of, seats };
}

/** The holder is stopped until you answer it. */
export const needsYou = (v: TodoView, who: Who) =>
	v.group !== 'closed' && who.doing !== null && who.doing.requests.length > 0;

/** The second line of a to-do's row. */
export function todoLine(v: TodoView, who: Who): string {
	const { todo } = v;
	const has =
		who.name === null ? 'Nobody has it' : who.name === 'you' ? 'You have it' : `${who.name} has it`;
	const parts = [has];
	if (needsYou(v, who)) parts.push('Waits for your answer');
	else if (v.waitsFor) parts.push(`Waits for “${v.waitsFor.title}”`);
	else if (v.waitsForUnknown && v.group === 'blocked') {
		parts.push('Waits for a to-do that isn’t in this list');
	} else if (v.group === 'in_progress' && who.doing?.group === 'working') {
		parts[0] = `${has}, working now`;
	}
	if (v.holdsUp > 0) {
		parts.push(v.holdsUp === 1 ? 'One to-do waits for this' : `${v.holdsUp} to-dos wait for this`);
	}
	const from = writerName(todo.created_by);
	if (from && from !== 'you' && from !== who.name && who.name === 'you') {
		parts[0] = `From ${from}, for you`;
	}
	return parts.join('. ');
}
