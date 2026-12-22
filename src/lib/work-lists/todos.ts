// To-dos: the one read of them. Home, the sidebar and the page all come here,
// so a to-do can't be open in one place and done in another.

import {
	type QueryClient,
	queryOptions,
	useQueries,
	useQuery,
	useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { listenTodoChanges, listTodos, type Todo, type TodoStatus } from '@/lib/iyke/memory';
import { isRemoteWebSession } from '@/lib/transport';
import { errorText } from './words';

export const projectScope = (projectId: string) => `project:${projectId}`;

const ROOT = ['work-lists', 'todos'] as const;

export function todosQueryOptions(scope: string) {
	return queryOptions({
		queryKey: [...ROOT, scope] as const,
		queryFn: async (): Promise<Todo[]> => (await listTodos({ scope }))?.todos ?? [],
		staleTime: 15_000,
		// Every change is announced; this only heals a missed one.
		refetchInterval: 60_000,
	});
}

export const invalidateTodos = (qc: QueryClient, scope?: string) =>
	qc.invalidateQueries({ queryKey: scope ? [...ROOT, scope] : ROOT });

/** Reads again when anyone, an agent or another window, changes a to-do. */
function useTodoEvents() {
	const qc = useQueryClient();
	useEffect(() => {
		let stop: (() => void) | undefined;
		let over = false;
		listenTodoChanges(({ scope }) => void invalidateTodos(qc, scope))
			.then((fn) => {
				if (over) fn();
				else stop = fn;
			})
			// No events here: the interval still reads.
			.catch(() => {});
		return () => {
			over = true;
			stop?.();
		};
	}, [qc]);
}

export type TodoGroup = 'blocked' | 'in_progress' | 'open' | 'closed';

export interface TodoView {
	todo: Todo;
	group: TodoGroup;
	/** The unfinished to-do this one waits for. */
	waitsFor: Todo | null;
	/** It waits for one that isn't in this list, so nobody here can say if that is done. */
	waitsForUnknown: boolean;
	/** Unfinished to-dos that wait for this one. */
	holdsUp: number;
}

const isClosed = (t: Todo) => t.status === 'done' || t.status === 'cancelled';

function groupOf(todo: Todo, waits: boolean): TodoGroup {
	if (isClosed(todo)) return 'closed';
	if (todo.status === 'in_progress') return 'in_progress';
	// Agents order work by what waits for what, and leave the status "open".
	if (todo.status === 'blocked' || waits) return 'blocked';
	// A status this app doesn't know is still something to do.
	return 'open';
}

/** Latest change first. */
export function readTodos(todos: readonly Todo[]): TodoView[] {
	const byId = new Map(todos.map((t) => [t.id, t]));
	const holdsUp = new Map<string, number>();
	for (const t of todos) {
		if (t.blocker_id && !isClosed(t)) {
			holdsUp.set(t.blocker_id, (holdsUp.get(t.blocker_id) ?? 0) + 1);
		}
	}
	return todos
		.map((todo): TodoView => {
			const blocker = todo.blocker_id ? byId.get(todo.blocker_id) : undefined;
			const waitsFor = blocker && !isClosed(blocker) ? blocker : null;
			return {
				todo,
				group: groupOf(todo, waitsFor !== null),
				waitsFor,
				waitsForUnknown: Boolean(todo.blocker_id) && !blocker,
				holdsUp: isClosed(todo) ? 0 : (holdsUp.get(todo.id) ?? 0),
			};
		})
		.sort((a, b) => b.todo.updated_at - a.todo.updated_at);
}

/** What to do next: under way, then free to start, then waiting. */
const NEXT: readonly TodoGroup[] = ['in_progress', 'open', 'blocked'];
export const nextTodos = (views: readonly TodoView[]) =>
	NEXT.flatMap((g) => views.filter((v) => v.group === g));

export interface TodoList {
	views: TodoView[];
	/** `failed` only when there is nothing to show; see `problem`. */
	state: 'loading' | 'failed' | 'ready';
	/** What couldn't be read, if anything. With rows, they are the last good ones. */
	problem: string | null;
	/** Names of the lists that couldn't be read, when some could. */
	missing: string[];
	/** When the oldest list on screen was read. */
	readAt: number;
	retry: () => void;
}

/** The to-dos of one project. */
export function useProjectTodos(projectId: string): TodoList {
	useTodoEvents();
	const query = useQuery({
		...todosQueryOptions(projectScope(projectId)),
		// The desktop app keeps them; a browser has nothing to ask.
		enabled: !isRemoteWebSession(),
	});
	const views = useMemo(() => readTodos(query.data ?? []), [query.data]);
	return {
		views,
		state: query.data ? 'ready' : query.isError ? 'failed' : 'loading',
		problem: query.isError ? errorText(query.error) : null,
		missing: [],
		readAt: query.dataUpdatedAt,
		retry: () => void query.refetch(),
	};
}

/** Several lists as one. One that fails is named; the others still show. */
export function useTodoLists(scopes: readonly { scope: string; name: string }[]): TodoList {
	useTodoEvents();
	const results = useQueries({ queries: scopes.map((s) => todosQueryOptions(s.scope)) });
	const read = results.filter((r) => r.data);
	const failed = results.filter((r) => r.isError);
	const stamp = results.map((r) => r.dataUpdatedAt).join();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `stamp` changes with the data
	const views = useMemo(() => readTodos(results.flatMap((r) => r.data ?? [])), [stamp]);
	return {
		views,
		state:
			read.length > 0 && read.length + failed.length >= results.length
				? 'ready'
				: failed.length === results.length
					? 'failed'
					: 'loading',
		problem: failed[0] ? errorText(failed[0].error) : null,
		missing: scopes.filter((_, i) => results[i]?.isError && !results[i]?.data).map((s) => s.name),
		readAt: Math.min(...read.map((r) => r.dataUpdatedAt)),
		retry: () => {
			for (const r of results) if (r.isError || !r.data) void r.refetch();
		},
	};
}

export const STATUS_WORD: Record<TodoStatus, string> = {
	open: 'Open',
	in_progress: 'In progress',
	blocked: 'Blocked',
	done: 'Done',
	cancelled: 'Cancelled',
};
export const statusWord = (s: string) => STATUS_WORD[s as TodoStatus] ?? s;
