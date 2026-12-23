import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	anyDirtySession,
	dirtySessionKeys,
	sessionKey,
	useEditingStore,
} from '@/lib/editing/editing-store';
import type { CloseAnswer, CloseAsk } from './ask-close';
import { findLeaf, makeLeaf } from './pane-reducer';
import { usePaneStore } from './pane-store';
import type { PaneView } from './types';
import {
	guardedCloseActiveTab,
	guardedClosePane,
	guardedCloseTab,
	guardedCloseTabs,
} from './unsaved-guard';

const askMock = vi.hoisted(() => vi.fn<(a: CloseAsk) => Promise<CloseAnswer | null>>());
const saveMock = vi.hoisted(() => vi.fn<(key: string) => Promise<string | null>>());
const runningMock = vi.hoisted(() => vi.fn<(views: readonly PaneView[]) => Promise<string[]>>());
vi.mock('./ask-close', () => ({ askClose: askMock }));
vi.mock('@/viewer/editing/save-session', () => ({ saveSession: saveMock }));
vi.mock('@/terminal/closing', () => ({ leftRunningBy: runningMock, settleClosed: settledMock }));
const settledMock = vi.hoisted(() =>
	vi.fn(async (_views: readonly PaneView[], _end: ReadonlySet<string>) => ({
		running: [],
		ended: [],
		failed: [],
	}))
);
const DISCARD: CloseAnswer = { unsaved: 'discard', running: 'keep' };
const SAVE: CloseAnswer = { unsaved: 'save', running: 'keep' };

function setup() {
	const root = makeLeaf({ kind: 'artifact', path: '/w/a.md' });
	usePaneStore.getState().hydrate({ root, focusedId: root.id, closedHistory: [] });
	usePaneStore.getState().addTab(root.id, { kind: 'artifact', path: '/w/b.md' });
	return root.id;
}

function tabs(paneId: string) {
	const r = usePaneStore.getState().root;
	return r.type === 'leaf' && r.id === paneId
		? r.tabs.map((t) => (t.kind === 'artifact' ? t.path : t.kind))
		: [];
}

beforeEach(() => {
	askMock.mockReset().mockResolvedValue(null);
	saveMock.mockReset().mockResolvedValue(null);
	runningMock.mockReset().mockResolvedValue([]);
	settledMock.mockClear();
	useEditingStore.setState({ sessions: {} });
});

describe('unsaved-changes guard', () => {
	it('closes a clean tab without asking', async () => {
		const pane = setup();
		await guardedCloseTab(pane, 0);
		expect(askMock).not.toHaveBeenCalled();
		expect(tabs(pane)).toEqual(['/w/b.md']);
	});

	it('asks before closing a tab with unsaved edits; declining keeps it', async () => {
		const pane = setup();
		useEditingStore.getState().upsert(sessionKey('/w/a.md', pane), {
			path: '/w/a.md',
			paneId: pane,
			mounted: true,
			editing: true,
			dirty: true,
		});
		askMock.mockResolvedValueOnce(null);
		await guardedCloseTab(pane, 0);
		expect(askMock).toHaveBeenCalledTimes(1);
		expect(askMock.mock.calls[0]?.[0]).toMatchObject({ tabs: 1, unsaved: ['a.md'], running: [] });
		expect(tabs(pane)).toEqual(['/w/a.md', '/w/b.md']);
	});

	it('confirming discards the session and closes the tab', async () => {
		const pane = setup();
		const key = sessionKey('/w/a.md', pane);
		useEditingStore
			.getState()
			.upsert(key, { path: '/w/a.md', paneId: pane, mounted: true, dirty: true });
		askMock.mockResolvedValueOnce(DISCARD);
		await guardedCloseTab(pane, 0);
		expect(tabs(pane)).toEqual(['/w/b.md']);
		expect(useEditingStore.getState().sessions[key]?.discarded).toBe(true);
	});

	it('a stashed draft (tab not active) also counts as unsaved', async () => {
		const pane = setup();
		// A second pane, so closing this one is a close the store allows.
		usePaneStore.getState().splitPane(pane, 'horizontal');
		useEditingStore.getState().upsert(sessionKey('/w/a.md', pane), {
			path: '/w/a.md',
			paneId: pane,
			mounted: false,
			dirty: true,
			stash: { draft: 'x', base: 'y', meta: { eol: '\n', bom: false } },
		});
		await guardedClosePane(pane);
		expect(askMock).toHaveBeenCalledTimes(1);
		expect(findLeaf(usePaneStore.getState().root, pane)?.tabs.length).toBe(2);
		// Confirming closes the pane, then discards the stash.
		askMock.mockResolvedValueOnce(DISCARD);
		await guardedClosePane(pane);
		expect(findLeaf(usePaneStore.getState().root, pane)).toBeNull();
		expect(dirtySessionKeys([{ path: '/w/a.md', paneId: pane }])).toEqual([]);
	});

	it('the active-tab close (⌘W) is guarded too', async () => {
		const pane = setup(); // b.md is active
		useEditingStore.getState().upsert(sessionKey('/w/b.md', pane), {
			path: '/w/b.md',
			paneId: pane,
			mounted: true,
			dirty: true,
		});
		await guardedCloseActiveTab();
		expect(askMock).toHaveBeenCalledTimes(1);
		expect(tabs(pane)).toEqual(['/w/a.md', '/w/b.md']);
	});

	// Regression: Discard used to mark the session discarded *before* the
	// close ran. The store refuses some closes; the session then stayed
	// "discarded" with live edits in it, invisible to this guard and to the
	// reload prompt, and a later tab switch dropped the draft without asking.
	describe('a close the store refuses discards nothing', () => {
		function single() {
			const root = makeLeaf({ kind: 'artifact', path: '/w/notes.md' });
			usePaneStore.getState().hydrate({ root, focusedId: root.id, closedHistory: [] });
			const key = sessionKey('/w/notes.md', root.id);
			useEditingStore.getState().upsert(key, {
				path: '/w/notes.md',
				paneId: root.id,
				mounted: true,
				editing: true,
				dirty: true,
			});
			return { pane: root.id, key };
		}

		function expectStillGuarded(pane: string, key: string) {
			expect(useEditingStore.getState().sessions[key]?.discarded).toBeFalsy();
			expect(dirtySessionKeys([{ path: '/w/notes.md', paneId: pane }])).toEqual([key]);
			expect(anyDirtySession()).toBe(true);
		}

		it('the only tab of the only pane closes too, so it asks', async () => {
			const { pane, key } = single();
			await guardedCloseActiveTab();
			expect(askMock).toHaveBeenCalledTimes(1);
			expect(tabs(pane)).toEqual(['/w/notes.md']);
			expectStillGuarded(pane, key);
			askMock.mockResolvedValueOnce(DISCARD);
			await guardedCloseActiveTab();
			expect(tabs(pane)).toEqual(['new']);
			expect(anyDirtySession()).toBe(false);
		});

		it('closing the last pane: no prompt, session intact', async () => {
			const { pane, key } = single();
			askMock.mockResolvedValue(DISCARD);
			await guardedClosePane(pane);
			expect(askMock).not.toHaveBeenCalled();
			expectStillGuarded(pane, key);
		});

		it('a pinned tab (⌘W): no prompt, session intact', async () => {
			const pane = setup();
			const key = sessionKey('/w/b.md', pane);
			useEditingStore
				.getState()
				.upsert(key, { path: '/w/b.md', paneId: pane, mounted: true, dirty: true });
			usePaneStore.getState().toggleTabPinned(pane, 1);
			askMock.mockResolvedValue(DISCARD);
			await guardedCloseActiveTab();
			expect(askMock).not.toHaveBeenCalled();
			expect(tabs(pane)).toEqual(expect.arrayContaining(['/w/a.md', '/w/b.md']));
			expect(useEditingStore.getState().sessions[key]?.discarded).toBeFalsy();
			expect(anyDirtySession()).toBe(true);
		});
	});
});

it('asks about a page with unsaved edits in the studio', async () => {
	const pane = setup();
	usePaneStore
		.getState()
		.addTab(pane, { kind: 'artifact-studio', path: '/w/c.html', density: 'loupe' });
	useEditingStore.getState().upsert(sessionKey('/w/c.html', pane), {
		path: '/w/c.html',
		paneId: pane,
		mounted: true,
		dirty: true,
	});
	askMock.mockResolvedValueOnce(null);
	await guardedCloseTab(pane, 2);
	expect(askMock.mock.calls[0]?.[0].unsaved).toEqual(['c.html']);
	expect(tabs(pane)).toHaveLength(3);
});

describe('one question for everything', () => {
	const dirty = (pane: string, path: string) =>
		useEditingStore
			.getState()
			.upsert(sessionKey(path, pane), { path, paneId: pane, mounted: true, dirty: true });
	/** a.md and b.md unsaved, and a terminal that runs something. */
	function busy() {
		const pane = setup();
		dirty(pane, '/w/a.md');
		dirty(pane, '/w/b.md');
		usePaneStore.getState().addTab(pane, { kind: 'terminal', sessionId: 't1' });
		usePaneStore.getState().splitPane(pane, 'horizontal');
		runningMock.mockResolvedValue(['t1']);
		return pane;
	}
	const count = (pane: string) => findLeaf(usePaneStore.getState().root, pane)?.tabs.length ?? 0;

	it('lists what is unsaved and what runs, once; Cancel changes nothing', async () => {
		const pane = busy();
		const before = usePaneStore.getState().root;
		await guardedClosePane(pane);
		expect(askMock).toHaveBeenCalledTimes(1);
		expect(askMock.mock.calls[0]?.[0]).toEqual({
			tabs: 3,
			unsaved: ['a.md', 'b.md'],
			running: ['t1'],
			problems: [],
		});
		expect(usePaneStore.getState().root).toBe(before);
		expect(saveMock).not.toHaveBeenCalled();
		expect(settledMock).not.toHaveBeenCalled();
		expect(anyDirtySession()).toBe(true);
	});

	it('asks once for "close others" as well, and passes on what to end', async () => {
		const pane = busy();
		askMock.mockResolvedValueOnce({ unsaved: 'discard', running: 'end' });
		await guardedCloseTabs(pane, (t) => t.kind !== 'artifact' || t.path !== '/w/a.md');
		expect(askMock).toHaveBeenCalledTimes(1);
		expect(count(pane)).toBe(1);
		await vi.waitFor(() => expect(settledMock).toHaveBeenCalledTimes(1));
		expect([...(settledMock.mock.calls[0]?.[1] ?? [])]).toEqual(['t1']);
		// Only what closed lost its edits.
		expect(useEditingStore.getState().sessions[sessionKey('/w/a.md', pane)]?.dirty).toBe(true);
	});

	it('ends nothing unless that was chosen', async () => {
		const pane = busy();
		askMock.mockResolvedValueOnce(DISCARD);
		await guardedClosePane(pane);
		expect(count(pane)).toBe(0);
		await vi.waitFor(() => expect(settledMock).toHaveBeenCalledTimes(1));
		expect([...(settledMock.mock.calls[0]?.[1] ?? [])]).toEqual([]);
	});

	it('saves, then closes', async () => {
		const pane = setup();
		dirty(pane, '/w/a.md');
		askMock.mockResolvedValueOnce(SAVE);
		await guardedCloseTab(pane, 0);
		expect(saveMock).toHaveBeenCalledWith(sessionKey('/w/a.md', pane));
		expect(tabs(pane)).toEqual(['/w/b.md']);
	});

	it('closes nothing when a save fails, and says why', async () => {
		const pane = busy();
		askMock.mockResolvedValueOnce(SAVE);
		saveMock.mockImplementation(async (key) => (key.endsWith('b.md') ? 'The disk is full.' : null));
		await guardedClosePane(pane);
		expect(askMock).toHaveBeenCalledTimes(2);
		expect(askMock.mock.calls[1]?.[0].problems).toEqual([
			{ name: 'b.md', why: 'The disk is full.' },
		]);
		expect(count(pane)).toBe(3);
		expect(settledMock).not.toHaveBeenCalled();
	});
});
