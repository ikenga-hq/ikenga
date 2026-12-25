// A table being looked at. It is kept by a worker, whose answers can come late: one
// counts only when it is about what is looked at now.

import { useCallback, useEffect, useRef, useState } from 'react';
import { AS_IT_IS, type Look } from './sheet';
import {
	type Area,
	BLOCK,
	type FromTable,
	type Row,
	type Source,
	type TableInfo,
	type ToTable,
	tables,
} from './table-worker';

/** Blocks of rows kept beside the ones in sight. */
const KEEP = 40;

/** What is drawn: it stays until the next is there, and says itself what it is. */
export interface Shown {
	view: number;
	sheet: number;
	look: Look;
	info: TableInfo;
	blocks: Map<number, Row[]>;
}

export interface Table {
	names: string[] | null;
	/** It can't be opened; `stopped` when that is about the reader, not the file. */
	why: string | null;
	stopped: boolean;
	sheet: number;
	/** As asked for; `shown.look` is what is drawn. */
	look: Look;
	/** `null` while the sheet opens. */
	shown: Shown | null;
	/** This sheet can't be read. */
	sheetWhy: string | null;
	busy: boolean;
}

const CLOSED: Table = {
	names: null,
	why: null,
	stopped: false,
	sheet: 0,
	look: AS_IT_IS,
	shown: null,
	sheetWhy: null,
	busy: true,
};

export interface OpenTable extends Table {
	pick: (sheet: number) => void;
	change: (look: Partial<Look>) => void;
	/** Rows `from` to `to` will be drawn. */
	need: (from: number, to: number) => void;
	/** What is marked in the rows drawn; `null` when they are no longer the table's. */
	copy: (area: Area) => Promise<string | null>;
	/** From the start. */
	again: () => void;
}

export function useTable(source: Source, line?: number): OpenTable {
	const [table, setTable] = useState(CLOSED);
	// As it is at this moment, for a second click before the first is drawn.
	const now = useRef(CLOSED);
	const view = useRef(0);
	const send = useRef<(m: ToTable) => void>(() => {});
	const asked = useRef(new Set<number>());
	const copying = useRef(new Map<number, (text: string | null) => void>());
	const copies = useRef(0);
	const goTo = useRef(line);
	const [turn, setTurn] = useState(0);
	const again = useCallback(() => setTurn((n) => n + 1), []);

	const put = useCallback((next: Partial<Table>) => {
		now.current = { ...now.current, ...next };
		setTable(now.current);
	}, []);
	/** The worker won't answer about an earlier look any more. */
	const dropCopies = useCallback(() => {
		for (const done of copying.current.values()) done(null);
		copying.current.clear();
	}, []);
	const ask = useCallback(() => {
		dropCopies();
		const { sheet, look } = now.current;
		view.current++;
		put({ busy: true, sheetWhy: null });
		send.current({ view: view.current, sheet, look, line: goTo.current });
	}, [put, dropCopies]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `turn` opens it again
	useEffect(() => {
		// Another reading of the same file keeps its place, its order and its filter.
		put({ names: null, why: null, stopped: false, busy: true });
		const hear = (m: FromTable) => {
			const { sheet, look, shown } = now.current;
			if ('names' in m) {
				if (m.names.length === 0) return put({ why: 'no sheets' });
				const there = sheet < m.names.length;
				put({ names: m.names, ...(there ? {} : { sheet: 0, look: AS_IT_IS, shown: null }) });
				ask();
			} else if (m.view === undefined) {
				if ('why' in m) put({ why: m.why });
			} else if (m.view !== view.current) {
				return;
			} else if ('why' in m) {
				dropCopies();
				put({ sheetWhy: m.why, shown: null, busy: false });
			} else if ('info' in m) {
				goTo.current = undefined;
				asked.current = new Set([0]);
				const blocks = new Map([[0, m.first]]);
				put({ shown: { view: m.view, sheet, look, info: m.info, blocks }, busy: false });
			} else if ('copied' in m) {
				copying.current.get(m.id)?.(m.copied);
				copying.current.delete(m.id);
			} else if (shown) {
				const blocks = new Map(shown.blocks).set(m.block, m.rows);
				for (const b of blocks.keys()) {
					if (blocks.size <= KEEP) break;
					blocks.delete(b);
					asked.current.delete(b);
				}
				put({ shown: { ...shown, blocks } });
			}
		};
		const reader = openReader(hear, (why) => {
			dropCopies();
			put({ why, stopped: true });
		});
		send.current = reader.send;
		reader.send({ open: source });
		return () => {
			reader.close();
			// What is still drawn is of the reading before.
			view.current++;
			dropCopies();
		};
	}, [source, put, ask, dropCopies, turn]);

	const pick = useCallback(
		(sheet: number) => {
			if (sheet === now.current.sheet) return;
			put({ sheet, look: AS_IT_IS, shown: null });
			ask();
		},
		[put, ask]
	);
	const change = useCallback(
		(look: Partial<Look>) => {
			put({ look: { ...now.current.look, ...look } });
			if (now.current.names) ask();
		},
		[put, ask]
	);
	const need = useCallback((from: number, to: number) => {
		const { shown } = now.current;
		if (!shown || shown.view !== view.current) return;
		const end = Math.min(to, shown.info.shown);
		for (let b = Math.floor(from / BLOCK); b * BLOCK < end; b++) {
			if (asked.current.has(b)) continue;
			asked.current.add(b);
			send.current({ view: shown.view, block: b });
		}
	}, []);
	const copy = useCallback(
		(area: Area) =>
			new Promise<string | null>((done) => {
				const { shown } = now.current;
				// The places marked are those of the rows drawn, never of the next order.
				if (!shown || shown.view !== view.current) return done(null);
				const id = ++copies.current;
				copying.current.set(id, done);
				send.current({ view: shown.view, copy: area, id });
			}),
		[]
	);
	return { ...table, pick, change, need, copy, again };
}

/** The worker; or the window itself, where a worker doesn't start. */
function openReader(hear: (m: FromTable) => void, stopped: (why: string) => void) {
	let open = true;
	let spoken = false;
	const asked: ToTable[] = [];
	const say = (m: FromTable) => {
		spoken = true;
		if (open) hear(m);
	};
	let worker: Worker | null = null;
	let here: ((m: ToTable) => void) | null = null;
	// It holds the window while it reads, so first let what is there be drawn.
	const later = (m: ToTable) => setTimeout(() => open && here?.(m), 50);
	const stayHere = () => {
		worker?.terminate();
		worker = null;
		here = tables(say);
		asked.forEach(later);
	};
	try {
		worker = new Worker(new URL('./table-worker.ts', import.meta.url), { type: 'module' });
		worker.onmessage = (e: MessageEvent<FromTable>) => say(e.data);
		worker.onerror = (e) => {
			if (!spoken) stayHere();
			else if (open) stopped(e.message || 'the reader stopped');
		};
	} catch {
		stayHere();
	}
	return {
		send: (m: ToTable) => {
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
