// Scratchpads: the one read of the list, and the one copy of each open pad.
//
// A pad open in two tabs is one document here, so the tabs can't fight. Typing
// saves after a second. Every save names the version it was typed over: if an
// agent wrote meanwhile, nothing is stored, both texts stay, and the person
// chooses. Closing the tab saves first; what can't be saved is kept.

import { type QueryClient, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';
import {
	BridgeError,
	ChangedError,
	deleteScratchpad,
	listenScratchpadChanges,
	listScratchpads,
	PERSON,
	readScratchpad,
	type ScratchpadListEntry,
	type ScratchpadReadResponse,
	writeScratchpad,
} from '@/lib/iyke/memory';
import { forgetText, keepText, keptText } from './kept-text';
import { errorText } from './words';

// ─── The list ───────────────────────────────────────────────────────────────

const ROOT = ['work-lists', 'scratchpads'] as const;

export function scratchpadsQueryOptions(scope: string) {
	return queryOptions({
		queryKey: [...ROOT, scope] as const,
		queryFn: async (): Promise<ScratchpadListEntry[]> =>
			(await listScratchpads(scope))?.scratchpads ?? [],
		staleTime: 15_000,
		refetchInterval: 60_000,
	});
}

export const invalidateScratchpads = (qc: QueryClient, scope: string) =>
	qc.invalidateQueries({ queryKey: [...ROOT, scope] });

export interface ScratchpadList {
	pads: ScratchpadListEntry[];
	state: 'loading' | 'failed' | 'ready';
	problem: string | null;
	readAt: number;
	retry: () => void;
}

const NONE: ScratchpadListEntry[] = [];

export function useScratchpadList(scope: string): ScratchpadList {
	const qc = useQueryClient();
	useEffect(() => {
		let stop: (() => void) | undefined;
		let over = false;
		listenScratchpadChanges((e) => {
			if (e.scope === scope) void invalidateScratchpads(qc, scope);
		})
			.then((fn) => {
				if (over) fn();
				else stop = fn;
			})
			.catch(() => {});
		return () => {
			over = true;
			stop?.();
		};
	}, [qc, scope]);
	const query = useQuery(scratchpadsQueryOptions(scope));
	return {
		pads: query.data ?? NONE,
		state: query.data ? 'ready' : query.isError ? 'failed' : 'loading',
		problem: query.isError ? errorText(query.error) : null,
		readAt: query.dataUpdatedAt,
		retry: () => void query.refetch(),
	};
}

/** The bridge's own rule for a name (`validate_name`). */
export const PAD_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;

// ─── One pad ────────────────────────────────────────────────────────────────

export type PadSave =
	{ kind: 'saved' } | { kind: 'waiting' } | { kind: 'saving' } | { kind: 'failed'; why: string };

export interface PadDoc {
	scope: string;
	name: string;
	load: 'loading' | 'failed' | 'ready' | 'missing';
	loadError: string | null;
	/** The stored text this one was typed over, and its version; `0` when
	 *  nothing is stored yet (a seat's own pad opens before it exists). */
	base: string;
	version: number;
	updatedBy: string | null;
	text: string;
	save: PadSave;
	/** Someone else wrote (or, `theirs: null`, deleted it) while there was
	 *  unsaved text. Nothing is saved until the person chooses. */
	conflict: { theirs: ScratchpadReadResponse | null } | null;
}

export const padKey = (scope: string, name: string) => `${scope}\n${name}`;
export const isUnsaved = (d: PadDoc) => d.load === 'ready' && d.text !== d.base;

interface Kept {
	text: string;
	base: string;
	version: number;
}
const keptKey = (key: string) => `pad.${key}`;
export const hasKeptPad = (scope: string, name: string) =>
	keptText<Kept>(keptKey(padKey(scope, name))) !== null;

export const SAVE_AFTER_MS = 1_000;
const RETRY_AFTER_MS = 10_000;

interface PadStore {
	docs: Record<string, PadDoc>;
}
export const usePadStore = create<PadStore>(() => ({ docs: {} }));

const holders = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Changed while a save was running: read again once it is done. */
const stale = new Set<string>();
let stopListening: Promise<() => void> | null = null;

const get = (key: string): PadDoc | undefined => usePadStore.getState().docs[key];

function put(key: string, change: Partial<PadDoc>): void {
	usePadStore.setState((s) => {
		const doc = s.docs[key];
		return doc ? { docs: { ...s.docs, [key]: { ...doc, ...change } } } : s;
	});
	const doc = get(key);
	if (doc?.load !== 'ready') return;
	if (isUnsaved(doc)) {
		keepText(keptKey(key), { text: doc.text, base: doc.base, version: doc.version });
	} else forgetText(keptKey(key));
}

function drop(key: string): void {
	clearTimeout(timers.get(key));
	timers.delete(key);
	stale.delete(key);
	usePadStore.setState((s) => {
		const { [key]: _, ...docs } = s.docs;
		return { docs };
	});
}

function schedule(key: string, after = SAVE_AFTER_MS): void {
	clearTimeout(timers.get(key));
	timers.set(
		key,
		setTimeout(() => {
			timers.delete(key);
			void savePad(key);
		}, after)
	);
}

const stored = (r: ScratchpadReadResponse) => ({
	base: r.body,
	version: r.updated_at,
	updatedBy: r.updated_by ?? null,
});

/** Take in what is stored now, without losing what is typed. */
function meet(key: string, theirs: ScratchpadReadResponse | null): void {
	const doc = get(key);
	if (!doc) return;
	if (!theirs) {
		if (isUnsaved(doc)) {
			clearTimeout(timers.get(key));
			put(key, { conflict: { theirs: null }, save: { kind: 'waiting' } });
		} else put(key, { load: 'missing', conflict: null });
		return;
	}
	if (doc.load === 'ready' && theirs.updated_at === doc.version && !doc.conflict) return;
	if (!isUnsaved(doc) || theirs.body === doc.text) {
		put(key, {
			...stored(theirs),
			text: theirs.body,
			load: 'ready',
			save: { kind: 'saved' },
			conflict: null,
		});
		return;
	}
	if (theirs.body === doc.base) {
		put(key, { ...stored(theirs), conflict: null });
		schedule(key);
		return;
	}
	clearTimeout(timers.get(key));
	put(key, { conflict: { theirs }, save: { kind: 'waiting' } });
}

async function loadPad(key: string): Promise<void> {
	const doc = get(key);
	if (!doc) return;
	put(key, { load: 'loading', loadError: null });
	try {
		const res = await readScratchpad(doc.name, doc.scope);
		if (!get(key)) return;
		const kept = keptText<Kept>(keptKey(key));
		if (kept && res?.body !== kept.text) {
			// Typed last time and never stored. It meets what is stored now.
			put(key, { ...kept, load: 'ready', conflict: null, save: { kind: 'waiting' } });
			if ((res?.updated_at ?? 0) === kept.version) {
				put(key, { updatedBy: res?.updated_by ?? null });
				schedule(key);
			} else meet(key, res);
			return;
		}
		// Never seen stored: an empty one, stored when something is written.
		if (!res) put(key, { load: doc.version === 0 ? 'ready' : 'missing' });
		else {
			put(key, {
				...stored(res),
				text: res.body,
				load: 'ready',
				save: { kind: 'saved' },
				conflict: null,
			});
		}
	} catch (e) {
		put(key, { load: 'failed', loadError: errorText(e) });
	}
}

async function rereadPad(key: string): Promise<void> {
	const doc = get(key);
	if (!doc || doc.load === 'loading') return;
	if (doc.save.kind === 'saving') {
		stale.add(key);
		return;
	}
	if (doc.load !== 'ready') return loadPad(key);
	try {
		const res = await readScratchpad(doc.name, doc.scope);
		const now = get(key);
		// A save started meanwhile: this answer may be from before it.
		if (now?.save.kind === 'saving') stale.add(key);
		else if (now && now.version !== doc.version) void rereadPad(key);
		else meet(key, res);
	} catch {
		// The next save checks the version, so an unread change can't be lost.
	}
}

export async function savePad(key: string): Promise<void> {
	const doc = get(key);
	if (!doc || doc.conflict || doc.save.kind === 'saving') return;
	clearTimeout(timers.get(key));
	if (!isUnsaved(doc)) {
		if (doc.load === 'ready') put(key, { save: { kind: 'saved' } });
		return;
	}
	const sent = doc.text;
	put(key, { save: { kind: 'saving' } });
	try {
		const res = await writeScratchpad(doc.name, sent, doc.scope, doc.version);
		put(key, { base: sent, version: res.updated_at, updatedBy: PERSON, save: { kind: 'saved' } });
		const now = get(key);
		if (now && isUnsaved(now)) {
			put(key, { save: { kind: 'waiting' } });
			schedule(key);
		}
	} catch (e) {
		if (e instanceof ChangedError) {
			put(key, { save: { kind: 'waiting' } });
			meet(key, e.current as ScratchpadReadResponse | null);
		} else {
			put(key, { save: { kind: 'failed', why: errorText(e) } });
			// The bridge refusing the text itself won't change its mind.
			if (!(e instanceof BridgeError && e.status < 500)) schedule(key, RETRY_AFTER_MS);
		}
	}
	if (stale.delete(key)) void rereadPad(key);
	if (!holders.get(key)) settle(key);
}

/** Nobody shows it any more: let go of it, once nothing is unsaved. */
function settle(key: string): void {
	const doc = get(key);
	if (!doc || doc.save.kind === 'saving') return;
	// Unsaved text is in `kept-text` by now, and meets the pad when it opens.
	if (!isUnsaved(doc) || doc.conflict || doc.save.kind === 'failed') drop(key);
}

export function openPad(scope: string, name: string): () => void {
	const key = padKey(scope, name);
	holders.set(key, (holders.get(key) ?? 0) + 1);
	if (!get(key)) {
		usePadStore.setState((s) => ({
			docs: {
				...s.docs,
				[key]: {
					scope,
					name,
					load: 'loading',
					loadError: null,
					base: '',
					version: 0,
					updatedBy: null,
					text: '',
					save: { kind: 'saved' },
					conflict: null,
				},
			},
		}));
		void loadPad(key);
	}
	stopListening ??= listenScratchpadChanges((e) => {
		const doc = get(padKey(e.scope, e.name));
		if (!doc || (e.updated_at !== undefined && e.updated_at === doc.version)) return;
		void rereadPad(padKey(e.scope, e.name));
	}).catch(() => () => {});
	return () => {
		const left = (holders.get(key) ?? 1) - 1;
		if (left > 0) {
			holders.set(key, left);
			return;
		}
		holders.delete(key);
		void savePad(key).then(() => {
			if (!holders.get(key)) settle(key);
		});
		if (holders.size === 0) {
			void stopListening?.then((stop) => stop());
			stopListening = null;
		}
	};
}

export const retryLoad = (key: string) => loadPad(key);

export function typeInPad(key: string, text: string): void {
	const doc = get(key);
	if (doc?.load !== 'ready') return;
	put(key, { text });
	if (doc.conflict || doc.save.kind === 'saving') return;
	put(key, { save: { kind: 'waiting' } });
	schedule(key);
}

/** The lines someone added at the end, when that is all they did. */
export function addedAtEnd(base: string, theirs: string): string | null {
	return theirs.length > base.length && theirs.startsWith(base) ? theirs.slice(base.length) : null;
}

/** Both texts: theirs under yours, or just their new lines when they only added. */
export function keepBoth(base: string, mine: string, theirs: string): string {
	const added = (base && addedAtEnd(base, theirs)) || theirs;
	const joined = mine === '' || mine.endsWith('\n') || added.startsWith('\n');
	return mine + (joined ? '' : '\n') + added;
}

export function resolvePad(key: string, choice: 'both' | 'mine' | 'theirs'): void {
	const doc = get(key);
	if (!doc?.conflict) return;
	const { theirs } = doc.conflict;
	if (!theirs) {
		if (choice === 'theirs') {
			put(key, { text: doc.base, conflict: null });
			put(key, { load: 'missing' });
			return;
		}
		// Deleted: stored again as a new one.
		put(key, { base: '', version: 0, conflict: null });
		if (doc.text === '') put(key, { load: 'missing' });
		else void savePad(key);
		return;
	}
	const text =
		choice === 'theirs'
			? theirs.body
			: choice === 'mine'
				? doc.text
				: keepBoth(doc.base, doc.text, theirs.body);
	put(key, { ...stored(theirs), text, conflict: null, save: { kind: 'saved' } });
	void savePad(key);
}

/** Make an empty one. Throws `ChangedError` when the name is taken. */
export async function createPad(scope: string, name: string): Promise<void> {
	await writeScratchpad(name, '', scope, 0);
}

function saveDone(key: string): Promise<void> {
	return new Promise((resolve) => {
		const saving = () => get(key)?.save.kind === 'saving';
		if (!saving()) return resolve();
		const stop = usePadStore.subscribe(() => {
			if (saving()) return;
			stop();
			resolve();
		});
	});
}

/** Delete the version the person saw. Throws `ChangedError` when it changed. */
export async function removePad(scope: string, name: string, readAt: number): Promise<void> {
	const key = padKey(scope, name);
	clearTimeout(timers.get(key));
	// The person's own last save, still on its way, is part of what they saw.
	await saveDone(key);
	const live = get(key);
	const seen = live?.updatedBy === PERSON ? live.version : readAt;
	try {
		await deleteScratchpad(name, scope, seen);
	} catch (e) {
		if (e instanceof ChangedError) meet(key, e.current as ScratchpadReadResponse | null);
		const kept = get(key);
		if (kept && isUnsaved(kept) && !kept.conflict) schedule(key);
		throw e;
	}
	forgetText(keptKey(key));
	const doc = get(key);
	if (doc) {
		put(key, { text: doc.base, conflict: null });
		put(key, { load: 'missing' });
	}
}

export function resetPadsForTests(): void {
	for (const t of timers.values()) clearTimeout(t);
	timers.clear();
	holders.clear();
	stale.clear();
	stopListening = null;
	usePadStore.setState({ docs: {} });
}
