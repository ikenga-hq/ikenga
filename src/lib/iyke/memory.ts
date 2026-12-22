// Thin client for the iyke memory endpoints (Phase 1 of
// projects-first-class). Same bearer-token contract as the MCP server —
// goes through iykeFetch so the FE shares one auth + transport path
// with every other caller.

import { listen, type UnlistenFn } from '@/lib/transport';

import { iykeFetch } from './client';

/** How the app signs what the person writes. Agents sign as their seat. */
export const PERSON = 'you';

/** The bridge answered, and said no. */
export class BridgeError extends Error {
	constructor(
		readonly status: number,
		readonly text: string
	) {
		super(text || `The local bridge answered ${status}`);
		this.name = 'BridgeError';
	}
}

/** Somebody else changed it first: nothing was written. */
export class ChangedError<T> extends BridgeError {
	constructor(
		text: string,
		/** What is stored now; `null` when it was deleted. */
		readonly current: T | null
	) {
		super(409, text);
		this.name = 'ChangedError';
	}
}

async function refusal(res: Response): Promise<BridgeError> {
	const text = await res.text();
	if (res.status === 409) {
		try {
			const body = JSON.parse(text) as { error?: string; message?: string; current?: unknown };
			if (body.error === 'changed') {
				return new ChangedError(body.message ?? 'It changed', body.current ?? null);
			}
		} catch {
			// Not the bridge's own refusal: reported as it came.
		}
	}
	return new BridgeError(res.status, text);
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
	const res = await iykeFetch(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw await refusal(res);
	return (await res.json()) as T;
}

async function getJson<T>(path: string, params?: Record<string, unknown>): Promise<T> {
	const qs = new URLSearchParams();
	if (params) {
		for (const [k, v] of Object.entries(params)) {
			if (v === undefined || v === null || v === '') continue;
			qs.set(k, String(v));
		}
	}
	const q = qs.toString();
	const res = await iykeFetch(`${path}${q ? `?${q}` : ''}`);
	if (!res.ok) {
		if (res.status === 404) {
			return null as unknown as T;
		}
		throw await refusal(res);
	}
	return (await res.json()) as T;
}

// ── Scratchpads ──────────────────────────────────────────────────────

export interface ScratchpadListEntry {
	id: string;
	name: string;
	updated_at: number;
	/** Who last wrote it, by their own word; `null` when they didn't say. */
	updated_by?: string | null;
	preview: string;
}
export interface ScratchpadListResponse {
	scope: string;
	scratchpads: ScratchpadListEntry[];
}
export interface ScratchpadChangedEvent {
	scope: string;
	name: string;
	action: 'write' | 'append' | 'delete';
	updated_at?: number;
	by?: string | null;
}

export interface ScratchpadReadResponse {
	id: string;
	scope: string;
	name: string;
	body: string;
	updated_at: number;
	updated_by?: string | null;
}

export function listenScratchpadChanges(
	callback: (payload: ScratchpadChangedEvent) => void
): Promise<UnlistenFn> {
	return listen<ScratchpadChangedEvent>('iyke://scratchpad-changed', (event) =>
		callback(event.payload)
	);
}

export function listScratchpads(scope?: string) {
	return getJson<ScratchpadListResponse>('/iyke/scratchpad/list', { scope });
}
export function readScratchpad(name: string, scope?: string) {
	return getJson<ScratchpadReadResponse | null>('/iyke/scratchpad/read', { scope, name });
}
/** Save what the person wrote. `readAt` is the version it was written over
 *  (`0`: there was none); if that is no longer the stored one, nothing is
 *  written and this throws `ChangedError`. */
export function writeScratchpad(name: string, body: string, scope: string, readAt: number) {
	return postJson<{ id: string; scope: string; updated_at: number }>('/iyke/scratchpad/write', {
		scope,
		name,
		body,
		by: PERSON,
		if_updated_at: readAt,
	});
}
/** Throws `ChangedError` when it changed since `readAt`. */
export function deleteScratchpad(name: string, scope: string, readAt: number) {
	return postJson<{ ok: boolean }>('/iyke/scratchpad/delete', {
		scope,
		name,
		by: PERSON,
		if_updated_at: readAt,
	});
}

// ── Todos ────────────────────────────────────────────────────────────

export type TodoStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'cancelled';

export interface Todo {
	id: string;
	scope: string;
	title: string;
	body: string | null;
	status: TodoStatus;
	tags: string[];
	blocker_id: string | null;
	assignee: string | null;
	created_at: number;
	updated_at: number;
	completed_at: number | null;
	/** By their own word; `null` when they didn't say. */
	created_by?: string | null;
	updated_by?: string | null;
}

/** What a change to a to-do can set. An empty string clears notes and assignee. */
export type TodoPatch = Partial<Pick<Todo, 'status' | 'title' | 'tags'>> & {
	body?: string;
	assignee?: string;
};

export interface TodoChangedEvent {
	scope: string;
	id: string;
	action: 'create' | 'update';
}

export function listenTodoChanges(
	callback: (payload: TodoChangedEvent) => void
): Promise<UnlistenFn> {
	return listen<TodoChangedEvent>('iyke://todo-changed', (event) => callback(event.payload));
}

export interface TodoListResponse {
	scope: string;
	todos: Todo[];
}

export function listTodos(opts?: {
	scope?: string;
	status?: TodoStatus;
	tag?: string;
	assignee?: string;
}) {
	return getJson<TodoListResponse>('/iyke/todo/list', opts);
}

export function createTodo(args: { scope: string; title: string; assignee?: string }) {
	return postJson<{ id: string; scope: string; created_at: number }>('/iyke/todo/create', {
		...args,
		by: PERSON,
	});
}

/** Change a to-do the person is looking at. `seen` is that to-do: if a field
 *  being set is no longer what they saw, nothing is written and this throws
 *  `ChangedError`. Other fields may have moved on. */
export function updateTodo(seen: Todo, patch: TodoPatch) {
	const expect = Object.fromEntries(
		Object.keys(patch).map((k) => [k, seen[k as keyof TodoPatch] ?? null])
	);
	return postJson<{ id: string; updated_at: number }>('/iyke/todo/update', {
		id: seen.id,
		...patch,
		by: PERSON,
		expect,
	});
}

// ── Timers ───────────────────────────────────────────────────────────

export type TimerStatus = 'pending' | 'fired' | 'cancelled';

export interface Timer {
	id: string;
	scope: string;
	fire_at: number;
	agent_id: string | null;
	title: string;
	body: string | null;
	status: TimerStatus;
	created_at: number;
	fired_at: number | null;
}

export function listTimers(opts?: { scope?: string; status?: TimerStatus }) {
	return getJson<{ scope: string; timers: Timer[] }>('/iyke/timer/list', opts);
}

export function scheduleTimer(args: {
	scope?: string;
	title: string;
	body?: string;
	agent_id?: string;
	fire_at?: number;
	delay_ms?: number;
}) {
	return postJson<{ id: string; scope: string; fire_at: number; agent_id: string | null }>(
		'/iyke/timer/schedule',
		{
			scope: args.scope ?? null,
			title: args.title,
			body: args.body ?? null,
			agent_id: args.agent_id ?? null,
			fire_at: args.fire_at ?? null,
			delay_ms: args.delay_ms ?? null,
		}
	);
}

export function cancelTimer(id: string) {
	return postJson<{ cancelled: boolean }>('/iyke/timer/cancel', { id });
}
