import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionKey, useEditingStore } from './editing-store';
import { followDraft, keepDraft, useNotKept } from './kept-drafts';

const PATH = '/w/a.html';
const KEY = sessionKey(PATH, 'p1');
const draft = { draft: 'mine', base: 'base', meta: { eol: '\n' as const, bom: false } };
const store = () => useEditingStore.getState();
const kept = () => Object.keys(localStorage);

beforeEach(() => {
	vi.useFakeTimers();
	useEditingStore.setState({ sessions: {} });
	localStorage.clear();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function typed() {
	followDraft(PATH, 'p1');
	store().upsert(KEY, { path: PATH, paneId: 'p1', mounted: true, editing: true, dirty: true });
	keepDraft(PATH, 'p1', draft);
	vi.advanceTimersByTime(300);
}

it('is there after a restart, in this pane or another', () => {
	typed();
	const stored = { ...localStorage };
	for (const pane of ['p1', 'p2']) {
		useEditingStore.setState({ sessions: {} });
		localStorage.clear();
		for (const [k, v] of Object.entries(stored)) localStorage.setItem(k, v as string);
		followDraft(PATH, pane);
		expect(store().claimStash(sessionKey(PATH, pane), PATH, pane)).toEqual(draft);
		expect(kept()).toEqual([`ikenga.unsaved.draft.${pane}|${PATH}`]);
	}
});

it('goes when the draft is saved, or discarded, also while its editor is away', () => {
	typed();
	store().upsert(KEY, { path: PATH, paneId: 'p1', dirty: false });
	expect(kept()).toEqual([]);

	typed();
	store().discard([KEY]);
	expect(kept()).toEqual([]);

	useEditingStore.setState({ sessions: {} });
	typed();
	store().upsert(KEY, { path: PATH, paneId: 'p1', mounted: false, stash: draft });
	expect(kept()).toHaveLength(1);
	store().discard([KEY]);
	expect(kept()).toEqual([]);
});

it('closing at once still keeps the last keystrokes', () => {
	followDraft(PATH, 'p1');
	keepDraft(PATH, 'p1', draft);
	window.dispatchEvent(new Event('pagehide'));
	expect(kept()).toHaveLength(1);
});

it('says so when there is no room', () => {
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
		throw new Error('quota');
	});
	typed();
	expect(useNotKept.getState()[KEY]).toBe(true);
	vi.restoreAllMocks();
	keepDraft(PATH, 'p1', draft);
	vi.advanceTimersByTime(300);
	expect(useNotKept.getState()[KEY]).toBeUndefined();
});
