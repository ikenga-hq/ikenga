import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FromTable, ToTable } from './table-worker';
import { useTable } from './use-table';

/** A worker that answers when the test says so. */
class Slow {
	static last: Slow;
	static fails = false;
	asked: ToTable[] = [];
	onmessage: ((e: { data: FromTable }) => void) | null = null;
	onerror: ((e: { message: string }) => void) | null = null;
	constructor() {
		Slow.last = this;
		if (Slow.fails) queueMicrotask(() => this.onerror?.({ message: '' }));
	}
	postMessage(m: ToTable) {
		this.asked.push(m);
	}
	terminate() {}
	say(data: FromTable) {
		act(() => this.onmessage?.({ data }));
	}
	/** The looks asked for. */
	get looks() {
		return this.asked.filter((m) => 'look' in m);
	}
	/** Answers the `i`th look with rows named after it. */
	answer(i: number, shown = 1000) {
		const { view, sheet } = this.looks[i];
		const info = { columns: [], headed: true, total: 1000, shown, goTo: null };
		this.say({ view, info, first: [{ at: 1, cells: [`look ${i} of ${sheet}`] }] });
	}
}
const SOURCE = { bytes: Uint8Array.of(1) };

beforeEach(() => {
	Slow.fails = false;
	vi.stubGlobal('Worker', Slow);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function opened() {
	const { result, rerender } = renderHook(({ source }) => useTable(source), {
		initialProps: { source: SOURCE },
	});
	const w = Slow.last;
	w.say({ names: ['May', 'June', 'July'] });
	w.answer(0);
	const first = () => result.current.shown?.blocks.get(0)?.[0].cells[0];
	return { result, rerender, w, first };
}

it('rows of another sheet never stand under this one’s name', () => {
	const { result, w, first } = opened();
	act(() => result.current.need(200, 300));
	act(() => result.current.pick(1));
	expect(result.current.shown).toBeNull();
	w.say({ view: w.looks[0].view, block: 1, rows: [] });
	act(() => result.current.pick(2));
	w.answer(1);
	expect(result.current.shown).toBeNull();
	w.answer(2);
	expect(first()).toBe('look 2 of 2');
	// Away and back: only the latest look counts.
	act(() => result.current.pick(0));
	act(() => result.current.pick(1));
	act(() => result.current.pick(0));
	w.answer(3);
	w.answer(4);
	expect(result.current.shown).toBeNull();
	w.answer(5);
	expect(first()).toBe('look 5 of 0');
});

it('while another order is made the rows stay, with the order they are in', () => {
	const { result, w, first } = opened();
	act(() => result.current.change({ sort: { col: 1, down: false } }));
	act(() => result.current.change({ filter: 'x' }));
	expect(first()).toBe('look 0 of 0');
	expect(result.current.shown?.look).toMatchObject({ sort: null, filter: '' });
	w.answer(1);
	expect(first()).toBe('look 0 of 0');
	w.answer(2);
	expect(first()).toBe('look 2 of 0');
	expect(result.current.shown?.look).toMatchObject({ sort: { col: 1 }, filter: 'x' });
	expect(result.current.busy).toBe(false);
});

it('copies from the rows that are drawn, or nothing', async () => {
	const { result, rerender, w } = opened();
	const area = { from: 0, to: 1, left: 0, right: 0 };
	const copies = (x: Slow) => x.asked.filter((m) => 'copy' in m);
	const { view } = w.looks[0];
	const [one, two] = [result.current.copy(area), result.current.copy(area)];
	const ids = copies(w).map((m) => m.id);
	w.say({ view, copied: 'second', id: ids[1] });
	w.say({ view, copied: 'first', id: ids[0] });
	expect(await Promise.all([one, two])).toEqual(['first', 'second']);

	// While another order is made, the old rows are on the screen.
	const before = result.current.copy(area);
	act(() => result.current.change({ sort: { col: 0, down: false } }));
	expect(await before).toBeNull();
	expect(await result.current.copy(area)).toBeNull();
	expect(copies(w)).toHaveLength(3);
	w.answer(1);
	const after = result.current.copy(area);
	expect(copies(w).at(-1)?.view).toBe(w.looks[1].view);

	// Another sheet, another reading of the file, and a reader that stops.
	act(() => result.current.pick(1));
	expect(await after).toBeNull();
	expect(await result.current.copy(area)).toBeNull();
	w.answer(2);
	const reread = result.current.copy(area);
	rerender({ source: { bytes: Uint8Array.of(2) } });
	expect(await reread).toBeNull();
	expect(await result.current.copy(area)).toBeNull();
	const next = Slow.last;
	next.say({ names: ['May', 'June'] });
	next.answer(0);
	const last = result.current.copy(area);
	act(() => next.onerror?.({ message: 'gone' }));
	expect(await last).toBeNull();
});

it('asks for a block once, and again when it was let go', () => {
	const { result, w } = opened();
	const blocks = () => w.asked.filter((m) => 'block' in m).map((m) => 'block' in m && m.block);
	act(() => result.current.need(0, 450));
	act(() => result.current.need(190, 5000));
	expect(blocks()).toEqual([1, 2, 3, 4]);
	const { view } = w.looks[0];
	for (let b = 1; b < 60; b++) w.say({ view, block: b, rows: [] });
	expect(result.current.shown?.blocks.size).toBe(40);
	act(() => result.current.need(0, 100));
	expect(blocks()).toEqual([1, 2, 3, 4, 0]);
});

it('a sheet that can’t be read leaves the others', () => {
	const { result, w, first } = opened();
	act(() => result.current.pick(1));
	act(() => result.current.pick(2));
	// Late, and about one no longer looked at.
	w.say({ why: 'odd', view: w.looks[1].view });
	expect(result.current.sheetWhy).toBeNull();
	w.say({ why: 'odd', view: w.looks[2].view });
	expect(result.current).toMatchObject({ sheetWhy: 'odd', why: null });
	act(() => result.current.pick(0));
	w.answer(3);
	expect(result.current.sheetWhy).toBeNull();
	expect(first()).toBe('look 3 of 0');
	w.say({ why: 'all of it' });
	expect(result.current.why).toBe('all of it');
});

it('the same file read again keeps its sheet, order and filter', () => {
	const { result, rerender, first } = opened();
	act(() => result.current.pick(1));
	act(() => result.current.change({ sort: { col: 2, down: true }, filter: 'x' }));
	rerender({ source: { bytes: Uint8Array.of(2) } });
	const w = Slow.last;
	w.say({ names: ['May', 'June'] });
	expect(w.looks[0]).toMatchObject({ sheet: 1, look: { sort: { col: 2, down: true }, filter: 'x' } });
	w.answer(0);
	expect(first()).toBe('look 0 of 1');
	rerender({ source: { bytes: Uint8Array.of(3) } });
	Slow.last.say({ names: ['May'] });
	expect(Slow.last.looks[0]).toMatchObject({ sheet: 0, look: { sort: null, filter: '' } });
});

it.each(['doesn’t start', 'isn’t there'])('where a worker %s, the window reads it', async (how) => {
	if (how === 'isn’t there') vi.stubGlobal('Worker', undefined);
	Slow.fails = true;
	const source = { text: 'Name,Share\nA,2\nB,1\n', tabs: false };
	const { result } = renderHook(() => useTable(source));
	await waitFor(() => expect(result.current.shown?.info.total).toBe(2));
	act(() => result.current.change({ sort: { col: 1, down: false } }));
	await waitFor(() => expect(result.current.shown?.blocks.get(0)?.[0].cells[0]).toBe('B'));
});

it('a reader that stops says nothing about the file, and can be started again', () => {
	const { result, w, first } = opened();
	act(() => w.onerror?.({ message: 'out of memory' }));
	expect(result.current).toMatchObject({ why: 'out of memory', stopped: true });
	act(() => result.current.again());
	expect(Slow.last).not.toBe(w);
	Slow.last.say({ names: ['May'] });
	Slow.last.answer(0);
	expect(result.current).toMatchObject({ why: null, stopped: false });
	expect(first()).toBe('look 0 of 0');
});
