// A workbook being looked at: which sheet, and the rows of it that are here. It is
// read by a worker, whose answers can come late: one counts only when it is about the
// sheet looked at now, and goes on exactly where the rows end.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Row } from './xlsx-read';
import { type FromWorkbook, type ToWorkbook, workbook } from './xlsx-worker';

/** Rows brought at a time. */
const STEP = 2000;

export type Table = { rows: Row[]; total: number } | { why: string };

export interface Book {
	names: string[] | null;
	/** The whole of it can't be opened. */
	why: string | null;
	/** `why` is about the reader, not about the file. */
	stopped: boolean;
	sheet: number;
	/** `null` while the sheet opens. */
	table: Table | null;
	/** More rows are on their way. */
	asking: boolean;
}

const CLOSED: Book = { names: null, why: null, stopped: false, sheet: 0, table: null, asking: false };

/** The book after an answer; the same one when it is about something else by now. */
export function told(book: Book, m: FromWorkbook): Book {
	if ('names' in m) {
		if (book.names) return book;
		return m.names.length ? { ...book, names: m.names, asking: true } : { ...book, why: 'no sheets' };
	}
	if ('why' in m) {
		if (m.sheet === undefined) return { ...book, why: m.why };
		return m.sheet === book.sheet ? { ...book, table: { why: m.why }, asking: false } : book;
	}
	const rows = book.table && 'rows' in book.table ? book.table.rows : [];
	if (m.sheet !== book.sheet || m.from !== rows.length || !book.asking) return book;
	return { ...book, asking: false, table: { total: m.total, rows: [...rows, ...m.rows] } };
}

export interface OpenBook extends Book {
	pick: (sheet: number) => void;
	more: () => void;
	/** From the start. */
	again: () => void;
}

export function useWorkbook(bytes: Uint8Array): OpenBook {
	const [book, setBook] = useState(CLOSED);
	// As it is at this moment, for a second click before the first is drawn.
	const now = useRef(CLOSED);
	const send = useRef<(m: ToWorkbook) => void>(() => {});
	const put = useCallback((next: Book) => {
		if (next === now.current) return;
		now.current = next;
		setBook(next);
	}, []);

	const [turn, setTurn] = useState(0);
	const again = useCallback(() => setTurn((n) => n + 1), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `turn` opens it again
	useEffect(() => {
		put({ ...CLOSED });
		const hear = (m: FromWorkbook) => {
			const first = now.current.names === null;
			put(told(now.current, m));
			if (first && 'names' in m && m.names.length) send.current({ sheet: 0, from: 0, count: STEP });
		};
		const reader = openReader(hear, (why) => put({ ...now.current, why, stopped: true }));
		send.current = reader.send;
		reader.send({ bytes });
		return reader.close;
	}, [bytes, put, turn]);

	const pick = useCallback(
		(sheet: number) => {
			if (sheet === now.current.sheet) return;
			put({ ...now.current, sheet, table: null, asking: true });
			send.current({ sheet, from: 0, count: STEP });
		},
		[put]
	);
	const more = useCallback(() => {
		const { table, asking, sheet } = now.current;
		if (asking || !table || !('rows' in table) || table.rows.length >= table.total) return;
		put({ ...now.current, asking: true });
		send.current({ sheet, from: table.rows.length, count: STEP });
	}, [put]);
	return { ...book, pick, more, again };
}

/** The worker; or the window itself, where a worker doesn't start. */
function openReader(hear: (m: FromWorkbook) => void, stopped: (why: string) => void) {
	let open = true;
	let spoken = false;
	const asked: ToWorkbook[] = [];
	const say = (m: FromWorkbook) => {
		spoken = true;
		if (open) hear(m);
	};
	let worker: Worker | null = null;
	let here: ((m: ToWorkbook) => void) | null = null;
	// It holds the window while it reads, so first let what is there be drawn.
	const later = (m: ToWorkbook) => setTimeout(() => open && here?.(m), 50);
	const stayHere = () => {
		worker?.terminate();
		worker = null;
		here = workbook(say);
		asked.forEach(later);
	};
	try {
		worker = new Worker(new URL('./xlsx-worker.ts', import.meta.url), { type: 'module' });
		worker.onmessage = (e: MessageEvent<FromWorkbook>) => say(e.data);
		worker.onerror = (e) => {
			if (!spoken) stayHere();
			else if (open) stopped(e.message || 'the reader stopped');
		};
	} catch {
		stayHere();
	}
	return {
		send: (m: ToWorkbook) => {
			if (!spoken) asked.push(m);
			if (worker) worker.postMessage(m);
			else later(m);
		},
		close: () => {
			open = false;
			worker?.terminate();
		},
	};
}
