// Changing a to-do the person is looking at: one path for Home, the sidebar and
// the page. It says what it saw, so an agent's change in between is never
// written over, and a refusal says how the to-do stands now.

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { ChangedError, type Todo, type TodoPatch, updateTodo } from '@/lib/iyke/memory';
import { toast } from '@/lib/toast';
import { invalidateTodos, statusWord } from '@/lib/work-lists/todos';
import { errorText, writerName } from '@/lib/work-lists/words';

/** "@docs changed it to blocked." */
export function changedText(now: Todo | null, field: 'status' | 'assignee' = 'status'): string {
	if (!now) return 'It was removed meanwhile.';
	const who = writerName(now.updated_by);
	const by = !who || who === 'you' ? 'It was changed' : `${who} changed it`;
	return field === 'status'
		? `${by} to “${statusWord(now.status).toLowerCase()}” meanwhile.`
		: `${by} meanwhile: ${now.assignee ? `${writerName(now.assignee)} has it` : 'nobody has it'}.`;
}

const DOING: Record<string, string> = {
	done: 'mark it done',
	cancelled: 'cancel it',
	open: 'reopen it',
	in_progress: 'start it',
	blocked: 'mark it blocked',
};

export interface TodoChanges {
	/** Sets status or holder. Resolves to whether it was stored. */
	change: (seen: Todo, patch: Pick<TodoPatch, 'status' | 'assignee'>) => Promise<boolean>;
	/** Why the last change of this one didn't go through. */
	problemOf: (id: string) => { text: string; again: () => void } | null;
	busy: (id: string) => boolean;
}

export function useTodoChanges(): TodoChanges {
	const qc = useQueryClient();
	const [problems, setProblems] = useState<Record<string, { text: string; again: () => void }>>({});
	const [running, setRunning] = useState<ReadonlySet<string>>(new Set());

	const change: TodoChanges['change'] = useCallback(
		async (seen, patch) => {
			const { id } = seen;
			setProblems(({ [id]: _, ...rest }) => rest);
			setRunning((s) => new Set(s).add(id));
			try {
				await updateTodo(seen, patch);
				if (patch.status === 'done' || patch.status === 'cancelled') {
					const status = patch.status;
					toast({
						label: `${status === 'done' ? 'Done' : 'Cancelled'}: ${seen.title}`,
						action: {
							label: 'Undo',
							run: () => void change({ ...seen, status }, { status: seen.status }),
						},
					});
				}
				return true;
			} catch (e) {
				const doing = patch.status ? DOING[patch.status] : 'give it out';
				if (e instanceof ChangedError) {
					const now = e.current as Todo | null;
					// Someone else did the same thing: that is what was asked for.
					if (patch.status && now?.status === patch.status) return true;
					// Its row is about to move or go, so this is said where it stays put.
					toast({
						label: `“${seen.title}”: couldn’t ${doing}. ${changedText(now, patch.status ? 'status' : 'assignee')}`,
						variant: 'error',
						...(now && {
							// Having been told how it stands, pressing this means it.
							action: { label: 'Do it anyway', run: () => void change(now, patch) },
						}),
					});
				} else {
					setProblems((p) => ({
						...p,
						[id]: {
							text: `Couldn’t ${doing}. ${errorText(e)}`,
							again: () => void change(seen, patch),
						},
					}));
				}
				return false;
			} finally {
				setRunning((s) => {
					const next = new Set(s);
					next.delete(id);
					return next;
				});
				await invalidateTodos(qc, seen.scope);
			}
		},
		[qc]
	);
	return {
		change,
		problemOf: (id) => problems[id] ?? null,
		busy: (id) => running.has(id),
	};
}
