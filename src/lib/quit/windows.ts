// Unsaved edits in the other windows. Each window keeps its own, so the main
// window asks them all before the app goes, and has them saved.

import { dirtyKeys, useEditingStore } from '@/lib/editing/editing-store';
import { isDraftKept } from '@/lib/editing/kept-drafts';
import { listWindows } from '@/lib/tauri-cmd';
import { emit, listen } from '@/lib/transport';
import { windowLabel } from '@/lib/window/window-context';

const TO = 'quit://to-windows';
const FROM = 'quit://from-window';
/** A window that is there answers at once. Saving takes as long as the disk. */
const LOOK_MS = 1500;
const SAVE_MS = 15_000;

export interface NotSaved {
	name: string;
	why: string;
}

interface Request {
	id: string;
	save: boolean;
}

interface Answer {
	id: string;
	label: string;
	/** Path by path. */
	unsaved: string[];
	lost: string[];
	problems: NotSaved[];
}

export interface OtherWindows {
	unsaved: string[];
	/** Those of them whose draft no restart would bring back. */
	lost: string[];
	problems: NotSaved[];
	/** A window didn't answer: what it holds isn't known. */
	silent: boolean;
}

export const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;

const pathOf = (key: string) => useEditingStore.getState().sessions[key]?.path ?? '';

export const unsavedHere = (): string[] => dirtyKeys().map(pathOf);

/** Those of them that no restart would bring back. */
export const lostHere = (): string[] =>
	dirtyKeys()
		.filter((k) => !isDraftKept(k))
		.map(pathOf);

/** Save what this window hasn't. What couldn't be is told with its reason. */
export async function saveHere(): Promise<NotSaved[]> {
	const { saveSession } = await import('@/viewer/editing/save-session');
	const problems: NotSaved[] = [];
	for (const key of dirtyKeys()) {
		const name = fileName(pathOf(key));
		const why = await saveSession(key).catch((e) => (e instanceof Error ? e.message : String(e)));
		if (why) problems.push({ name, why });
	}
	return problems;
}

/** In a window of its own: answer the main window. */
export function answerMainWindow(): void {
	void listen<Request>(TO, async ({ payload }) => {
		const problems = payload.save ? await saveHere() : [];
		const answer: Answer = {
			id: payload.id,
			label: windowLabel(),
			unsaved: unsavedHere(),
			lost: lostHere(),
			problems,
		};
		await emit(FROM, answer);
	}).catch(() => {});
}

export async function askOtherWindows(save: boolean): Promise<OtherWindows> {
	const others = (await listWindows()).map((w) => w.label).filter((l) => l !== windowLabel());
	const out: OtherWindows = { unsaved: [], lost: [], problems: [], silent: false };
	if (others.length === 0) return out;
	const id = crypto.randomUUID();
	const waiting = new Set(others);
	let done = () => {};
	const all = new Promise<void>((resolve) => {
		done = resolve;
	});
	const off = await listen<Answer>(FROM, ({ payload }) => {
		if (payload.id !== id || !waiting.delete(payload.label)) return;
		out.unsaved.push(...payload.unsaved);
		out.lost.push(...payload.lost);
		out.problems.push(...payload.problems);
		if (waiting.size === 0) done();
	});
	try {
		await emit(TO, { id, save } satisfies Request);
		await Promise.race([
			all,
			new Promise((resolve) => setTimeout(resolve, save ? SAVE_MS : LOOK_MS)),
		]);
	} finally {
		off();
	}
	out.silent = waiting.size > 0;
	return out;
}
