import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { useWorkbook } from './use-workbook';
import type { FromWorkbook, ToWorkbook } from './xlsx-worker';

/** A worker that answers when the test says so. */
class Slow {
	static last: Slow;
	static fails = false;
	asked: ToWorkbook[] = [];
	onmessage: ((e: { data: FromWorkbook }) => void) | null = null;
	onerror: ((e: { message: string }) => void) | null = null;
	constructor() {
		Slow.last = this;
		if (Slow.fails) queueMicrotask(() => this.onerror?.({ message: '' }));
	}
	postMessage(m: ToWorkbook) {
		this.asked.push(m);
	}
	terminate() {}
	say(data: FromWorkbook) {
		act(() => this.onmessage?.({ data }));
	}
}
const BYTES = Uint8Array.of(1);
const part = (sheet: number, from: number, n = 2000, total = 5000): FromWorkbook => ({
	sheet,
	from,
	total,
	rows: Array.from({ length: n }, (_, i) => [`${sheet}:${from + i}`]),
});
const sheets = (w: Slow) => w.asked.filter((m) => 'sheet' in m);

beforeEach(() => {
	Slow.fails = false;
	vi.stubGlobal('Worker', Slow);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function opened() {
	const { result } = renderHook(() => useWorkbook(BYTES));
	const w = Slow.last;
	w.say({ names: ['May', 'June', 'July'] });
	w.say(part(0, 0));
	const rows = () => {
		const t = result.current.table;
		return t && 'rows' in t ? t.rows.map((r) => r[0]) : null;
	};
	return { result, w, rows };
}

it('“Show more” twice asks once, and no row comes twice', () => {
	const { result, w, rows } = opened();
	act(() => {
		result.current.more();
		result.current.more();
	});
	expect(sheets(w)).toHaveLength(2);
	expect(result.current.asking).toBe(true);
	w.say(part(0, 2000));
	// As if it had been asked twice after all.
	w.say(part(0, 2000));
	expect(rows()).toHaveLength(4000);
	expect(new Set(rows()).size).toBe(4000);
	act(() => result.current.more());
	w.say(part(0, 4000, 1000));
	expect(rows()?.at(-1)).toBe('0:4999');
	act(() => result.current.more());
	expect(sheets(w)).toHaveLength(3);
});

it('rows of another sheet never stand under this one’s name', () => {
	const { result, w, rows } = opened();
	act(() => result.current.more());
	act(() => result.current.pick(1));
	w.say(part(0, 2000));
	expect(result.current.table).toBeNull();
	act(() => result.current.pick(2));
	w.say(part(1, 0, 3, 3));
	expect(result.current.table).toBeNull();
	w.say(part(2, 0, 3, 3));
	expect(rows()).toEqual(['2:0', '2:1', '2:2']);

	// Away and back: both answers for the first are the same rows.
	act(() => result.current.pick(0));
	act(() => result.current.pick(1));
	act(() => result.current.pick(0));
	w.say(part(0, 0));
	w.say(part(1, 0, 3, 3));
	w.say(part(0, 0));
	expect(rows()).toHaveLength(2000);
	expect(rows()?.[0]).toBe('0:0');
});

it('a sheet that can’t be read leaves the others', () => {
	const { result, w, rows } = opened();
	act(() => result.current.pick(1));
	act(() => result.current.pick(2));
	// Late, and about one no longer looked at.
	w.say({ why: 'odd', sheet: 1 });
	expect(result.current.table).toBeNull();
	w.say({ why: 'odd', sheet: 2 });
	expect(result.current.table).toEqual({ why: 'odd' });
	expect(result.current.why).toBeNull();
	act(() => result.current.pick(0));
	w.say(part(0, 0));
	expect(rows()).toHaveLength(2000);
	w.say({ why: 'all of it' });
	expect(result.current.why).toBe('all of it');
});

const real = () => {
	const book = XLSX.utils.book_new();
	for (const n of ['May', 'June']) {
		XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[n]]), n);
	}
	return new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
};

it.each(['doesn’t start', 'isn’t there'])('where a worker %s, the window reads it', async (how) => {
	if (how === 'isn’t there') vi.stubGlobal('Worker', undefined);
	Slow.fails = true;
	const bytes = real();
	const { result } = renderHook(() => useWorkbook(bytes));
	await waitFor(() => expect(result.current.table).toEqual({ rows: [['May']], total: 1 }));
	expect(result.current).toMatchObject({ names: ['May', 'June'], why: null });
	act(() => result.current.pick(1));
	await waitFor(() => expect(result.current.table).toEqual({ rows: [['June']], total: 1 }));
});

it('a reader that stops says nothing about the file, and can be started again', () => {
	const { result, w, rows } = opened();
	act(() => w.onerror?.({ message: 'out of memory' }));
	expect(result.current).toMatchObject({ why: 'out of memory', stopped: true });
	act(() => result.current.again());
	expect(Slow.last).not.toBe(w);
	Slow.last.say({ names: ['May'] });
	Slow.last.say(part(0, 0, 3, 3));
	expect(result.current).toMatchObject({ why: null, stopped: false });
	expect(rows()).toHaveLength(3);
});
