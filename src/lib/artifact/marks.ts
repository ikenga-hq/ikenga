// Stars and kinds set by the person, kept in the app and never in the file: a
// star can't clash with an agent that is writing the page, and works for
// someone who may only look. A star or kind the file itself carries still
// shows, until it is changed here.
//
// They belong to a path. Renaming or moving in Ikenga carries them along
// (`moveMarks`); a rename made elsewhere loses them.
//
// Where they are stored is this module's business alone. The desktop keeps them
// in its settings; a browser, whose viewer may not change those, keeps its own.

import { useEffect } from 'react';
import { create } from 'zustand';
import { type ArtifactRow, isRemoteWebSession, settingsGet, settingsSet } from '@/lib/tauri-cmd';

export interface Mark {
	starred?: boolean;
	kind?: string;
}
export type Marks = Readonly<Record<string, Mark>>;

const KEY = 'artifacts.marks';

const disk = {
	read: async () => (isRemoteWebSession() ? localStorage.getItem(KEY) : settingsGet(KEY)),
	write: async (raw: string) => {
		if (isRemoteWebSession()) localStorage.setItem(KEY, raw);
		else await settingsSet(KEY, raw);
	},
};

function parse(raw: string | null): Marks {
	try {
		const v: unknown = raw ? JSON.parse(raw) : null;
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Marks) : {};
	} catch {
		return {};
	}
}

const useStore = create<{ marks: Marks }>(() => ({ marks: {} }));
let loading: Promise<void> | null = null;
/** Changes run one after the other, each on what is stored at its turn. */
let queue: Promise<unknown> = Promise.resolve();

const load = () => {
	loading ??= disk
		.read()
		.then((raw) => useStore.setState({ marks: parse(raw) }))
		// Unread, they simply don't show; the next mount tries again.
		.catch(() => {
			loading = null;
		});
	return loading;
};

export function useArtifactMarks(): Marks {
	useEffect(() => void load(), []);
	return useStore((s) => s.marks);
}

/** Rejects when it couldn't be stored; nothing changes on screen then. */
function change(edit: (marks: Marks) => Marks): Promise<void> {
	const turn = queue.then(async () => {
		const before = parse(await disk.read());
		const after = edit(before);
		if (after === before) return;
		await disk.write(JSON.stringify(after));
		useStore.setState({ marks: after });
	});
	queue = turn.catch(() => {});
	return turn;
}

export const markArtifact = (path: string, mark: Mark) =>
	change((marks) => ({ ...marks, [path]: { ...marks[path], ...mark } }));

/** `from` was renamed or moved to `to`: it, and everything under it. */
export const moveMarks = (from: string, to: string) =>
	change((marks) => {
		const moved = Object.entries(marks).map(([path, mark]) =>
			path === from || path.startsWith(`${from}/`)
				? ([to + path.slice(from.length), mark] as const)
				: ([path, mark] as const)
		);
		return moved.some(([path], i) => path !== Object.keys(marks)[i])
			? Object.fromEntries(moved)
			: marks;
	});

export function withMarks(rows: ArtifactRow[], marks: Marks): ArtifactRow[] {
	return rows.map((r) => {
		const mark = marks[r.path];
		return mark ? { ...r, starred: mark.starred ?? r.starred, kind: mark.kind ?? r.kind } : r;
	});
}

export function resetMarksForTests(): void {
	loading = null;
	queue = Promise.resolve();
	useStore.setState({ marks: {} });
}
