// A pad is written by the person and by agents at once. What must hold: no
// text typed here is ever lost, and none of theirs is replaced unseen.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScratchpadChangedEvent, ScratchpadReadResponse } from '@/lib/iyke/memory';

const S = 'project:p';
const N = 'notes';

/** The bridge, with its rule: a write names the version it was typed over. */
const h = vi.hoisted(() => ({
	pad: null as null | { body: string; updated_at: number; updated_by: string | null },
	version: 100,
	down: null as null | Error,
	gate: null as null | Promise<void>,
	writes: [] as string[],
	tell: (_: unknown) => {},
}));

vi.mock('@/lib/iyke/memory', async (orig) => {
	const real = await orig<typeof import('@/lib/iyke/memory')>();
	const read = (): ScratchpadReadResponse | null =>
		h.pad && { id: 'x', scope: S, name: N, ...h.pad };
	const check = (readAt: number) => {
		if (h.down) throw h.down;
		if ((h.pad?.updated_at ?? 0) !== readAt) throw new real.ChangedError('changed', read());
	};
	return {
		...real,
		listenScratchpadChanges: async (cb: (e: ScratchpadChangedEvent) => void) => {
			h.tell = cb as never;
			return () => {};
		},
		readScratchpad: async () => {
			if (h.down) throw h.down;
			return read();
		},
		writeScratchpad: async (_n: string, body: string, _s: string, readAt: number) => {
			await h.gate;
			check(readAt);
			h.writes.push(body);
			h.pad = { body, updated_at: ++h.version, updated_by: 'you' };
			return { id: 'x', scope: S, updated_at: h.version };
		},
		deleteScratchpad: async (_n: string, _s: string, readAt: number) => {
			check(readAt);
			h.pad = null;
			return { ok: true };
		},
	};
});

import {
	addedAtEnd,
	hasKeptPad,
	keepBoth,
	openPad,
	padKey,
	removePad,
	resetPadsForTests,
	resolvePad,
	SAVE_AFTER_MS,
	savePad,
	typeInPad,
	usePadStore,
} from './scratchpads';

const K = padKey(S, N);
const doc = () => usePadStore.getState().docs[K]!;
const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms = SAVE_AFTER_MS) => vi.advanceTimersByTimeAsync(ms);

async function agentWrites(body: string | null, by: string | null = '@scout') {
	h.version++;
	h.pad = body === null ? null : { body, updated_at: h.version, updated_by: by };
	h.tell({ scope: S, name: N, action: 'write', updated_at: h.version });
	await settle();
}
async function open() {
	const close = openPad(S, N);
	await settle();
	return close;
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	Object.assign(h, { pad: { body: 'one', updated_at: 100, updated_by: null }, version: 100 });
	Object.assign(h, { down: null, gate: null, writes: [] });
});
afterEach(() => {
	resetPadsForTests();
	vi.useRealTimers();
});

describe('typing', () => {
	it('saves by itself after a second, once, with the last text', async () => {
		await open();
		typeInPad(K, 'one t');
		typeInPad(K, 'one two');
		expect(h.writes).toEqual([]);
		await wait();
		expect(h.writes).toEqual(['one two']);
		expect(doc().save.kind).toBe('saved');
		expect(hasKeptPad(S, N)).toBe(false);
	});

	it('what is typed while a save runs is saved after it', async () => {
		await open();
		let release = () => {};
		h.gate = new Promise((r) => {
			release = r;
		});
		typeInPad(K, 'a');
		await wait();
		typeInPad(K, 'ab');
		h.gate = null;
		release();
		await wait();
		expect(h.writes).toEqual(['a', 'ab']);
		expect(doc().save.kind).toBe('saved');
	});

	it('closing the tab saves first', async () => {
		const close = await open();
		typeInPad(K, 'typed just before closing');
		close();
		await settle();
		expect(h.pad?.body).toBe('typed just before closing');
		expect(usePadStore.getState().docs[K]).toBeUndefined();
	});

	it('two tabs are one document', async () => {
		await open();
		const second = await open();
		typeInPad(K, 'both see this');
		second();
		expect(doc().text).toBe('both see this');
		await wait();
		expect(h.writes).toEqual(['both see this']);
	});
});

it('one that doesn’t exist yet opens empty, and is stored when written in', async () => {
	h.pad = null;
	const close = await open();
	expect(doc()).toMatchObject({ load: 'ready', text: '', version: 0 });
	await wait(60_000);
	expect(h.writes).toEqual([]);
	h.down = new Error('down');
	typeInPad(K, 'first words');
	close();
	await settle();
	h.down = null;
	await open();
	expect(doc().conflict).toBeNull();
	await wait();
	expect(h.writes).toEqual(['first words']);
	// Deleted later, it says so instead of opening empty.
	await agentWrites(null);
	expect(doc().load).toBe('missing');
});

describe('a failed save', () => {
	it('keeps the text, says why, and tries again by itself', async () => {
		await open();
		h.down = new Error('Failed to fetch');
		typeInPad(K, 'precious');
		await wait();
		expect(doc().text).toBe('precious');
		expect(doc().save).toEqual({
			kind: 'failed',
			why: 'Ikenga’s local service didn’t answer.',
		});
		h.down = null;
		await wait(10_000);
		expect(h.pad?.body).toBe('precious');
	});

	it('survives closing the tab and coming back', async () => {
		const close = await open();
		h.down = new Error('down');
		typeInPad(K, 'precious');
		close();
		await settle();
		expect(hasKeptPad(S, N)).toBe(true);
		h.down = null;
		await open();
		expect(doc().text).toBe('precious');
		await wait();
		expect(h.pad?.body).toBe('precious');
		expect(hasKeptPad(S, N)).toBe(false);
	});

	it('kept text meets a pad that changed since: the person chooses', async () => {
		const close = await open();
		h.down = new Error('down');
		typeInPad(K, 'mine');
		close();
		await settle();
		h.down = null;
		h.pad = { body: 'theirs', updated_at: ++h.version, updated_by: '@scout' };
		await open();
		expect(doc().text).toBe('mine');
		expect(doc().conflict?.theirs?.body).toBe('theirs');
		await wait(60_000);
		expect(h.writes).toEqual([]);
	});
});

describe('an agent writes at the same time', () => {
	it('with nothing typed here, its text just shows', async () => {
		await open();
		await agentWrites('one\nmore');
		expect(doc()).toMatchObject({ text: 'one\nmore', updatedBy: '@scout', conflict: null });
	});

	it('with something typed, both stay and nothing is saved until you choose', async () => {
		await open();
		typeInPad(K, 'one, mine');
		await agentWrites('one\nfound it');
		await wait(60_000);
		expect(h.writes).toEqual([]);
		expect(h.pad?.body).toBe('one\nfound it');
		expect(doc().text).toBe('one, mine');
		typeInPad(K, 'one, mine and more');
		await wait(60_000);
		expect(h.writes).toEqual([]);

		resolvePad(K, 'both');
		await settle();
		expect(h.pad?.body).toBe('one, mine and more\nfound it');
		expect(doc().conflict).toBeNull();
	});

	it('is noticed by the save itself when no event came', async () => {
		await open();
		h.pad = { body: 'theirs', updated_at: ++h.version, updated_by: '@scout' };
		typeInPad(K, 'mine');
		await wait();
		expect(h.pad.body).toBe('theirs');
		expect(doc().conflict?.theirs?.body).toBe('theirs');
	});

	it.each([
		['mine', 'mine'],
		['theirs', 'theirs'],
	] as const)('keep %s stores that one', async (choice, body) => {
		await open();
		typeInPad(K, 'mine');
		await agentWrites('theirs');
		resolvePad(K, choice);
		await settle();
		expect(h.pad?.body).toBe(body);
		expect(doc().text).toBe(body);
		expect(hasKeptPad(S, N)).toBe(false);
	});

	it('writing again before you chose brings the newer text, not a silent win', async () => {
		await open();
		typeInPad(K, 'mine');
		await agentWrites('theirs');
		h.pad = { body: 'theirs 2', updated_at: ++h.version, updated_by: '@scout' };
		resolvePad(K, 'mine');
		await settle();
		expect(h.pad.body).toBe('theirs 2');
		expect(doc().conflict?.theirs?.body).toBe('theirs 2');
		expect(doc().text).toBe('mine');
	});

	it('the same text from both is no conflict', async () => {
		await open();
		typeInPad(K, 'same');
		await agentWrites('same');
		expect(doc()).toMatchObject({ conflict: null, save: { kind: 'saved' } });
	});
});

describe('deleting', () => {
	it('deleted while typing: the text stays, and can be stored again', async () => {
		await open();
		typeInPad(K, 'mine');
		await agentWrites(null);
		expect(doc().conflict).toEqual({ theirs: null });
		resolvePad(K, 'mine');
		await settle();
		expect(h.pad?.body).toBe('mine');
	});

	it('is refused when it changed since you saw it, and shows the change', async () => {
		await open();
		h.pad = { body: 'new words', updated_at: ++h.version, updated_by: '@scout' };
		await expect(removePad(S, N, 100)).rejects.toThrow('changed');
		expect(h.pad.body).toBe('new words');
		expect(doc().text).toBe('new words');
	});

	it('your own save on its way is part of what you saw', async () => {
		await open();
		typeInPad(K, 'last words');
		const saving = savePad(K);
		await removePad(S, N, 100);
		await saving;
		expect(h.pad).toBeNull();
		expect(doc().load).toBe('missing');
	});
});

it('keep both adds only the new lines when that is all they did', () => {
	expect(keepBoth('a', 'a mine', 'a\nb')).toBe('a mine\nb');
	expect(keepBoth('a', 'mine', 'rewritten')).toBe('mine\nrewritten');
	expect(keepBoth('', '', 'theirs')).toBe('theirs');
	expect(addedAtEnd('a', 'a\nb')).toBe('\nb');
	expect(addedAtEnd('a', 'b')).toBeNull();
});
