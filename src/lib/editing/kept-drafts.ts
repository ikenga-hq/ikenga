// Unsaved drafts kept through a restart, for the editors that ask for it
// (`keep` in use-text-document.ts). The editing store holds a draft while its
// editor is away; this copies the draft to local storage as well, and puts it
// back in the store when the file is next opened.
//
// A copy goes when its draft is saved, discarded or undone, wherever that
// happens: it follows the session in the store.

import { create } from 'zustand';
import { forgetText, keepText, keptText, keptTextKeys } from '@/lib/work-lists/kept-text';
import { type StashedDraft, sessionKey, useEditingStore } from './editing-store';

interface Kept extends StashedDraft {
	path: string;
	paneId: string | null;
}

const PREFIX = 'draft.';
const nameOf = (path: string, paneId: string | null) => `${PREFIX}${paneId ?? ''}|${path}`;

/** Drafts that couldn't be copied (storage is full or off): a restart loses them. */
export const useNotKept = create<Record<string, true>>(() => ({}));

const followed = new Map<string, string>();
const waiting = new Map<string, { value: Kept; timer: ReturnType<typeof setTimeout> }>();

function write(key: string, value: Kept) {
	stopWaiting(key);
	const ok = keepText(nameOf(value.path, value.paneId), value);
	const { [key]: was, ...rest } = useNotKept.getState();
	if (!ok) useNotKept.setState({ [key]: true });
	else if (was) useNotKept.setState(rest, true);
}

function stopWaiting(key: string) {
	clearTimeout(waiting.get(key)?.timer);
	waiting.delete(key);
}

function drop(key: string) {
	stopWaiting(key);
	const name = followed.get(key);
	if (name) forgetText(name);
	const { [key]: was, ...rest } = useNotKept.getState();
	if (was) useNotKept.setState(rest, true);
}

useEditingStore.subscribe((now, before) => {
	for (const key of followed.keys()) {
		const s = now.sessions[key];
		const was = before.sessions[key];
		if (s === was) continue;
		if (!s || s.discarded) drop(key);
		else if (s.stash) write(key, { ...s.stash, path: s.path, paneId: s.paneId });
		else if (!s.dirty && was && (was.dirty || was.stash)) drop(key);
	}
});

const isKept = (v: Kept | null): v is Kept =>
	typeof v?.draft === 'string' && typeof v.base === 'string' && typeof v.meta?.eol === 'string';

/** From here on this editor's draft is kept. One left by an earlier run goes
 *  into the store, where the editor claims it like any other: this pane's
 *  first, else one from a pane that isn't editing the file now. */
export function followDraft(path: string, paneId: string | null): void {
	const key = sessionKey(path, paneId);
	followed.set(key, nameOf(path, paneId));
	const { sessions, upsert } = useEditingStore.getState();
	if (Object.values(sessions).some((s) => s.path === path && s.stash && !s.mounted)) return;
	if (sessions[key]?.stash || sessions[key]?.dirty) return;
	const mine = nameOf(path, paneId);
	const names = keptTextKeys(PREFIX).filter((n) => n.endsWith(`|${path}`));
	for (const name of names.sort((a, b) => Number(b === mine) - Number(a === mine))) {
		const kept = keptText<Kept>(name);
		if (!isKept(kept) || kept.path !== path) continue;
		const from = sessionKey(path, kept.paneId);
		if (from !== key && sessions[from]) continue;
		followed.set(from, name);
		upsert(from, {
			path,
			paneId: kept.paneId,
			mounted: false,
			dirty: true,
			stash: { draft: kept.draft, base: kept.base, meta: kept.meta },
		});
		return;
	}
}

/** The draft as typed so far. Written shortly after, or as the page goes. */
export function keepDraft(path: string, paneId: string | null, draft: StashedDraft): void {
	const key = sessionKey(path, paneId);
	stopWaiting(key);
	const value = { ...draft, path, paneId };
	waiting.set(key, { value, timer: setTimeout(() => write(key, value), 300) });
}

/** Whether a restart brings this session's draft back. Writes what waits. */
export function isDraftKept(key: string): boolean {
	const next = waiting.get(key);
	if (next) write(key, next.value);
	const name = followed.get(key);
	return !!name && !useNotKept.getState()[key] && isKept(keptText<Kept>(name));
}

if (typeof window !== 'undefined') {
	window.addEventListener('pagehide', () => {
		for (const [key, { value }] of [...waiting]) write(key, value);
	});
}
