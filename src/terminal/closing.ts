// What becomes of a terminal when its last tab closes.
//
// Closing never ends an agent or a command that is running, whoever closed the
// tab: a person, a key, an agent over the bridge. It goes on out of sight and
// is listed under "Running, not open here". Only a person's "End it" ends one
// (`end` below). A shell at its prompt ends with its tab.
//
// The record of one that is over stays while its tab can be reopened, so that
// says it has ended and offers what can still be done.

import { findLeaf } from '@/lib/panes/pane-reducer';
import type { PaneNode, PaneView } from '@/lib/panes/types';
import { disposePty, getPty } from './pty-registry';
import { putAway } from './put-away';
import { isPutAway, openTabPty, type TerminalTab, useTerminalStore } from './session-store';
import { type Listed, listTerminals, standingOf } from './standing';

export interface CloseOutcome {
	/** Out of sight, and still running. */
	running: string[];
	ended: string[];
	/** Asked to end, and it couldn't be. It is still running. */
	failed: string[];
}

export const terminalTab = (id: string): TerminalTab | undefined =>
	useTerminalStore.getState().tabs.find((t) => t.id === id);

function eachView(node: PaneNode, fn: (v: PaneView) => void): void {
	if (node.type === 'leaf') for (const t of node.tabs) fn(t);
	else for (const c of node.children) eachView(c, fn);
}

/** Whether the studio shows this terminal: it owns it then. A studio that only
 *  sends its comments to a session names that in `attachedTerminalId` too. */
function inStudio(root: PaneNode, { id, owner }: TerminalTab): boolean {
	if (owner.kind !== 'studio') return false;
	return (
		findLeaf(root, owner.paneId)?.tabs.some(
			(v) => v.kind === 'artifact-studio' && v.attachedTerminalId === id
		) ?? false
	);
}

export interface Places {
	root: PaneNode;
	/** Tabs parked in the Companion. */
	parked: readonly PaneView[];
	/** Surfaces shown in a window of their own. */
	detached: Readonly<Record<string, string>>;
}

/** Whether a tab, the studio, the Companion or another window shows it. */
export function shownIds(
	{ root, parked, detached }: Places,
	tabs: readonly TerminalTab[]
): Set<string> {
	const ids = new Set<string>();
	const add = (v: PaneView) => {
		if (v.kind === 'terminal') ids.add(v.sessionId);
	};
	eachView(root, add);
	parked.forEach(add);
	for (const t of tabs) {
		if ((t.ptyId && detached[`terminal:${t.ptyId}`]) || inStudio(root, t)) ids.add(t.id);
	}
	return ids;
}

async function places(): Promise<Places & { closed: readonly PaneView[] }> {
	const [{ usePaneStore }, { useCompanionStore }, { useDetachedSurfaces }] = await Promise.all([
		import('@/lib/panes/pane-store'),
		import('@/shell/companion/companion-store'),
		import('@/lib/window/detached-surfaces'),
	]);
	const { root, closedHistory } = usePaneStore.getState();
	return {
		root,
		closed: closedHistory,
		parked: useCompanionStore.getState().tabs,
		detached: useDetachedSurfaces.getState().surfaceToWindow,
	};
}

const isShown = async (id: string) =>
	shownIds(await places(), useTerminalStore.getState().tabs).has(id);

/** What runs, or `null` when that couldn't be read. */
export async function readListed(): Promise<Listed | null> {
	try {
		return await listTerminals();
	} catch {
		return null;
	}
}

/** Of these views, the terminals that closing them would leave running. */
export async function leftRunningBy(
	views: readonly PaneView[],
	rootAfter: PaneNode
): Promise<string[]> {
	const ids = new Set(views.flatMap((v) => (v.kind === 'terminal' ? [v.sessionId] : [])));
	if (ids.size === 0) return [];
	const shown = shownIds(
		{ ...(await places()), root: rootAfter },
		useTerminalStore.getState().tabs
	);
	const tabs = [...ids].filter((id) => !shown.has(id)).flatMap((id) => terminalTab(id) ?? []);
	if (tabs.every((t) => standingOf(t, null) !== 'busy')) return [];
	const listed = await readListed();
	return tabs.filter((t) => standingOf(t, listed) === 'busy').map((t) => t.id);
}

/** End a terminal's process. Rejects when that couldn't be asked. */
export async function endTerminal(id: string): Promise<void> {
	const tab = terminalTab(id);
	// One that hasn't been looked at since a reload has to be attached first.
	const pty = getPty(id) ?? (tab?.ptyId ? await openTabPty(tab) : null);
	if (pty) await pty.kill();
	else disposePty(id); // Still starting: it is ended as it arrives.
	const s = useTerminalStore.getState();
	if (!pty || pty.exited) s.setStatus(id, 'exited', pty?.exitCode ?? null);
}

/** Close the books on terminals whose tabs just closed. */
export async function settleClosed(
	views: readonly PaneView[],
	end: ReadonlySet<string>
): Promise<CloseOutcome> {
	const out: CloseOutcome = { running: [], ended: [], failed: [] };
	const store = () => useTerminalStore.getState();
	const ids = new Set(views.flatMap((v) => (v.kind === 'terminal' ? [v.sessionId] : [])));
	// A studio that showed one hands it back.
	const { root } = await places();
	for (const v of views) {
		if (v.kind !== 'artifact-studio' || !v.attachedTerminalId) continue;
		const tab = terminalTab(v.attachedTerminalId);
		if (tab?.owner.kind !== 'studio' || inStudio(root, tab)) continue;
		store().detachFromStudio(tab.id);
		ids.add(tab.id);
	}
	let listed: Listed | null | undefined;
	for (const id of ids) {
		if (await isShown(id)) continue;
		const tab = terminalTab(id);
		if (!tab) {
			disposePty(id);
			continue;
		}
		store().setClosed(id, true);
		let standing = standingOf(tab, null);
		if (standing === 'busy' && !end.has(id)) {
			if (listed === undefined) listed = await readListed();
			standing = standingOf(terminalTab(id) ?? tab, listed);
		}
		if (standing === 'over') {
			putAway(id);
			continue;
		}
		const asked = end.has(id) && standing !== 'hosted';
		// It may have been opened again while this was being found out.
		if (asked || (standing === 'idle' && !(await isShown(id)))) {
			try {
				await endTerminal(id);
				putAway(id);
				out.ended.push(id);
			} catch (e) {
				console.warn('[terminal/closing] could not end', id, e);
				out.failed.push(id);
			}
			continue;
		}
		out.running.push(id);
	}
	await forgetEnded();
	return out;
}

/** Drop the records of closed terminals that are over and can't be reopened. */
export async function forgetEnded(): Promise<void> {
	const { tabs, remove } = useTerminalStore.getState();
	const over = tabs.filter(isPutAway);
	if (over.length === 0) return;
	const at = await places();
	const keep = shownIds(at, tabs);
	for (const v of at.closed) if (v.kind === 'terminal') keep.add(v.sessionId);
	for (const t of over) if (!keep.has(t.id)) remove(t.id);
}

// One that goes on out of sight ends some day.
useTerminalStore.subscribe((now, before) => {
	if (now.tabs === before.tabs) return;
	const ended = now.tabs.some(
		(t) =>
			t.closed &&
			t.status === 'exited' &&
			before.tabs.find((b) => b.id === t.id)?.status === 'running'
	);
	if (ended) void forgetEnded();
});
