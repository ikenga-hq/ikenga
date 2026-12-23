import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionKey, useEditingStore } from './editing-store';
import {
	followDraft,
	forgetOtherDraft,
	handOverDraft,
	keepDraft,
	otherDrafts,
	useNotKept,
} from './kept-drafts';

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

it('goes along to another window, and comes back as that window left it', () => {
	typed();
	store().upsert(KEY, { path: PATH, paneId: 'p1', mounted: false, stash: draft });
	handOverDraft(PATH);
	expect(store().sessions).toEqual({});
	expect(kept()).toHaveLength(1);
	expect(kept()).toEqual([`ikenga.unsaved.draft.|${PATH}`]);
	// What the other window does: it claims the draft, and types on.
	const newer = { ...draft, draft: 'mine, and more' };
	followDraft(PATH, null);
	store().claimStash(sessionKey(PATH, null), PATH, null);
	keepDraft(PATH, null, newer);
	vi.advanceTimersByTime(300);
	// It closes, and nothing of its page is left here.
	useEditingStore.setState({ sessions: {} }, false);
	localStorage.setItem(
		`ikenga.unsaved.draft.|${PATH}`,
		JSON.stringify({ ...newer, path: PATH, paneId: null, at: 2 })
	);
	followDraft(PATH, 'p1');
	expect(store().claimStash(KEY, PATH, 'p1')).toEqual(newer);
});

it('stays here when storage has no copy of it', () => {
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
		throw new Error('full');
	});
	typed();
	store().upsert(KEY, { path: PATH, paneId: 'p1', mounted: false, stash: draft });
	handOverDraft(PATH);
	expect(store().sessions[KEY]?.stash).toEqual(draft);
});

it('of two copies the newest is shown', () => {
	const put = (pane: string, text: string, at?: number) =>
		localStorage.setItem(
			`ikenga.unsaved.draft.${pane}|${PATH}`,
			JSON.stringify({ ...draft, draft: text, path: PATH, paneId: pane || null, at })
		);
	put('p1', 'older', 1);
	put('', 'newer', 2);
	followDraft(PATH, 'p1');
	expect(store().claimStash(KEY, PATH, 'p1')?.draft).toBe('newer');
	// The older one is offered, also after typing on, and until it is let go.
	keepDraft(PATH, 'p1', { ...draft, draft: 'newer still' });
	vi.advanceTimersByTime(300);
	const others = otherDrafts(PATH, 'p1');
	expect(others.map((o) => [o.draft.draft, o.at])).toEqual([['older', 1]]);
	forgetOtherDraft(others[0] as (typeof others)[number]);
	expect(otherDrafts(PATH, 'p1')).toEqual([]);
	expect(kept()).toHaveLength(1);
});
