// Asks before a person closes tabs or panes: about edits that aren't saved, and
// about agents and commands that are still running. One question for all of it,
// and Cancel changes nothing. Wraps the pane store's close actions for the UI
// entry points: the tab strip, the menus, the address bar and the keys.
//
// Agent and iyke closes call the store directly: no one is there to answer. The
// store ends nothing that runs (`terminal/closing.ts`), and an editor that goes
// away keeps its draft, so those are safe without a question.
//
// Discard follows the close. The pane store refuses some closes (the last pane,
// a pinned tab); a session marked discarded for a close that never happened
// would hide live edits from this guard and from the reload prompt, and a later
// tab switch would drop them without asking. So a close that would be refused
// is not asked about at all.

import { dirtySessionKeys, useEditingStore } from '@/lib/editing/editing-store';
import { askClose, type CloseAsk } from './ask-close';
import { closeLeaf, closeTab, findLeaf } from './pane-reducer';
import { usePaneStore } from './pane-store';
import type { PaneNode, PaneView } from './types';

type Target = { path: string; paneId: string | null };

/** The tabs that edit a file: the viewer's editors, and the studio on one page. */
function edits(v: PaneView): v is Extract<PaneView, { path: string }> {
	return v.kind === 'artifact' || (v.kind === 'artifact-studio' && v.density !== 'grid');
}

function artifactTargets(paneId: string, views: PaneView[]): Target[] {
	const out: Target[] = [];
	for (const v of views) if (edits(v)) out.push({ path: v.path, paneId });
	return out;
}

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** The files with unsaved edits among `views` of a pane. */
export const unsavedIn = (paneId: string, views: PaneView[]): string[] =>
	dirtySessionKeys(artifactTargets(paneId, views)).map(
		(k) => useEditingStore.getState().sessions[k]?.path ?? ''
	);

interface Allowed {
	/** Session keys to discard once the close succeeds. */
	discard: string[];
	/** Terminals to end. */
	end: string[];
}

/**
 * Ask about `views` (tabs of pane `paneId`), which would leave the tree as
 * `after`. `null` when the person chose to change nothing.
 */
async function allowed(
	paneId: string,
	views: PaneView[],
	after: PaneNode
): Promise<Allowed | null> {
	const unsavedNow = () => dirtySessionKeys(artifactTargets(paneId, views));
	const running = views.some((v) => v.kind === 'terminal')
		? await (await import('@/terminal/closing')).leftRunningBy(views, after)
		: [];
	let problems: CloseAsk['problems'] = [];
	for (;;) {
		const keys = unsavedNow();
		if (keys.length === 0 && running.length === 0) return { discard: [], end: [] };
		const { sessions } = useEditingStore.getState();
		const nameOf = (key: string) => fileName(sessions[key]?.path ?? '');
		const answer = await askClose({
			tabs: views.length,
			unsaved: keys.map(nameOf),
			running,
			problems,
		});
		if (!answer) return null;
		const end = answer.running === 'end' ? running : [];
		if (keys.length === 0 || answer.unsaved === 'discard') return { discard: keys, end };
		const { saveSession } = await import('@/viewer/editing/save-session');
		problems = [];
		for (const key of keys) {
			const why = await saveSession(key);
			if (why) problems.push({ name: nameOf(key), why });
		}
		if (problems.length === 0) return { discard: [], end };
	}
}

/**
 * After a close: discard those of `keys` (sessions of pane `paneId`) whose
 * file no longer has a tab in that pane — the tabs that really closed. A tab
 * the store refused to close keeps its session, unsaved edits and all.
 */
function discardClosedSessions(paneId: string, keys: string[]): void {
	if (keys.length === 0) return;
	const leaf = findLeaf(usePaneStore.getState().root, paneId);
	const open = new Set<string>();
	for (const t of leaf?.tabs ?? []) if (edits(t)) open.add(t.path);
	const sessions = useEditingStore.getState().sessions;
	const closed = keys.filter((k) => {
		const s = sessions[k];
		return s !== undefined && !open.has(s.path);
	});
	if (closed.length > 0) useEditingStore.getState().discard(closed);
}

function afterTabs(paneId: string, views: readonly PaneView[]): PaneNode | null {
	let { root, focusedId } = usePaneStore.getState();
	let closed = 0;
	for (const v of views) {
		const idx = findLeaf(root, paneId)?.tabs.indexOf(v) ?? -1;
		const r = idx < 0 ? null : closeTab(root, paneId, idx, focusedId);
		if (!r?.ok) continue;
		closed++;
		({ root, focusedId } = r);
	}
	return closed > 0 ? root : null;
}

/** Close these tabs of a pane, after one question about all of them. */
export async function guardedCloseTabs(
	paneId: string,
	pick: (tab: PaneView, idx: number) => boolean
): Promise<void> {
	const views = findLeaf(usePaneStore.getState().root, paneId)?.tabs.filter(
		(t, i) => pick(t, i) && !t.pinned
	);
	// The store would refuse this close (the only tab of the only pane):
	// nothing to ask, nothing to discard.
	const after = views && afterTabs(paneId, views);
	if (!views || !after) return;
	const may = await allowed(paneId, views, after);
	if (!may) return;
	for (const v of views) {
		// The strip may have changed while the question was up.
		const idx = findLeaf(usePaneStore.getState().root, paneId)?.tabs.indexOf(v) ?? -1;
		if (idx >= 0) usePaneStore.getState().closeTab(paneId, idx, { end: may.end });
	}
	discardClosedSessions(paneId, may.discard);
}

export const guardedCloseTab = (paneId: string, tabIdx: number): Promise<void> =>
	guardedCloseTabs(paneId, (_, i) => i === tabIdx);

export async function guardedCloseActiveTab(): Promise<void> {
	const { root, focusedId } = usePaneStore.getState();
	const leaf = findLeaf(root, focusedId);
	if (leaf) await guardedCloseTab(leaf.id, leaf.activeTabIdx);
}

export async function guardedClosePane(paneId: string): Promise<void> {
	const { root, focusedId } = usePaneStore.getState();
	const leaf = findLeaf(root, paneId);
	const after = closeLeaf(root, paneId, focusedId);
	if (!leaf || !after.ok) return;
	const may = await allowed(paneId, leaf.tabs, after.root);
	if (!may) return;
	usePaneStore.getState().closePane(paneId, { end: may.end });
	discardClosedSessions(paneId, may.discard);
}

export async function guardedCloseFocusedPane(): Promise<void> {
	await guardedClosePane(usePaneStore.getState().focusedId);
}
