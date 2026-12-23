// Unsaved drafts kept through a restart, for the editors that ask for it
// (`keep` in use-text-document.ts). The editing store holds a draft while its
// editor is away; this copies the draft to local storage as well, and puts it
// back in the store when the file is next opened.
//
// A copy goes when its draft is saved, discarded or undone, wherever that
// happens: it follows the session in the store.

import { create } from 'zustand';
import { isDetachedWindow } from '@/lib/window/window-context';
import { forgetText, keepText, keptText, keptTextKeys } from '@/lib/work-lists/kept-text';
import { type StashedDraft, sessionKey, useEditingStore } from './editing-store';

interface Kept extends StashedDraft {
	path: string;
	paneId: string | null;
	/** When it was written. */
	at?: number;
}

const PREFIX = 'draft.';
const nameOf = (path: string, paneId: string | null) => `${PREFIX}${paneId ?? ''}|${path}`;

/** Drafts that couldn't be copied (storage is full or off): a restart loses them. */
export const useNotKept = create<Record<string, true>>(() => ({}));

const followed = new Map<string, string>();
const waiting = new Map<string, { value: Kept; timer: ReturnType<typeof setTimeout> }>();

function write(key: string, value: Kept) {
	stopWaiting(key);
	const ok = keepText(nameOf(value.path, value.paneId), { ...value, at: Date.now() });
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

/** Another draft of the same file: from an earlier run, or another window. */
export interface OtherDraft {
	name: string;
	at: number | null;
	draft: StashedDraft;
}

/** Drafts of `path` that no editor of this window holds, newest first. */
export function otherDrafts(path: string, paneId: string | null): OtherDraft[] {
	const { sessions } = useEditingStore.getState();
	const mine = sessionKey(path, paneId);
	return keptTextKeys(PREFIX)
		.filter((n) => n.endsWith(`|${path}`))
		.flatMap((name) => {
			const kept = keptText<Kept>(name);
			if (!isKept(kept) || kept.path !== path) return [];
			const key = sessionKey(path, kept.paneId);
			if (key === mine || sessions[key]) return [];
			const { draft, base, meta, at } = kept;
			return draft === base ? [] : [{ name, at: at ?? null, draft: { draft, base, meta } }];
		})
		.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** Whether a draft of `path` is kept from any pane, window or earlier run. */
export const hasKeptDraft = (path: string): boolean =>
	keptTextKeys(PREFIX).some((n) => n.endsWith(`|${path}`) && isKept(keptText<Kept>(n)));

export const forgetOtherDraft = (d: OtherDraft) => forgetText(d.name);

/** What is kept under this editor's name is about to be written over by a newer
 *  draft: give it a name of its own. */
function setAside(name: string, path: string, by: string | undefined) {
	const kept = keptText<Kept>(name);
	if (!isKept(kept) || kept.path !== path || kept.draft === by) return;
	const paneId = `aside-${kept.at ?? 0}-${Math.random().toString(36).slice(2, 8)}`;
	if (keepText(nameOf(path, paneId), { ...kept, paneId })) forgetText(name);
}

/** From here on this editor's draft is kept. One left by an earlier run goes
 *  into the store, where the editor claims it like any other: the newest that
 *  no other pane is editing now. */
export function followDraft(path: string, paneId: string | null): void {
	const key = sessionKey(path, paneId);
	const mine = nameOf(path, paneId);
	const known = followed.has(key);
	followed.set(key, mine);
	const { sessions, upsert } = useEditingStore.getState();
	if (sessions[key]?.stash || sessions[key]?.dirty) return;
	const away = Object.values(sessions).find((s) => s.path === path && s.stash && !s.mounted);
	if (away) {
		if (!known) setAside(mine, path, away.stash?.draft);
		return;
	}
	const names = keptTextKeys(PREFIX).filter((n) => n.endsWith(`|${path}`));
	const found = names
		.map((name) => ({ name, kept: keptText<Kept>(name) }))
		.sort(
			(a, b) =>
				(b.kept?.at ?? 0) - (a.kept?.at ?? 0) || Number(b.name === mine) - Number(a.name === mine)
		);
	for (const { name, kept } of found) {
		if (!isKept(kept) || kept.path !== path) continue;
		const from = sessionKey(path, kept.paneId);
		if (from !== key && sessions[from]) continue;
		if (name !== mine) setAside(mine, path, kept.draft);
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
	// A window of its own can close at any moment, and says nothing as it goes.
	if (isDetachedWindow()) {
		write(key, value);
		return;
	}
	waiting.set(key, { value, timer: setTimeout(() => write(key, value), 300) });
}

/**
 * The file at `path` moved to a window of its own, and its draft goes along: it
 * is in storage, where that window's editor finds it. Let go of it here, or
 * this older one would be shown when the file comes back.
 */
export function handOverDraft(path: string): void {
	const { sessions, remove } = useEditingStore.getState();
	for (const [key, s] of Object.entries(sessions)) {
		if (s.path !== path || s.mounted || !s.stash || !isDraftKept(key)) continue;
		// Under the name that window's editor writes to, so there is only one.
		const name = nameOf(path, s.paneId);
		const alone = nameOf(path, null);
		if (name !== alone) {
			if (!keepText(alone, { ...s.stash, path, paneId: null, at: Date.now() })) continue;
			forgetText(name);
		}
		followed.delete(key);
		remove(key);
	}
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
