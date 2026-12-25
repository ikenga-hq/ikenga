// Keeps a table and answers for the part of it that is looked at, away from the window:
// a large one takes seconds.

import { parseTable } from './parse';
import { type Cells, type Column, type Look, Sheet } from './sheet';

export type Source = { text: string; tabs: boolean } | { bytes: Uint8Array };

/** Rows brought at a time. */
export const BLOCK = 200;

export interface Row {
	/** Its place in the file, from 0. */
	at: number;
	cells: string[];
}

export interface Area {
	from: number;
	to: number;
	left: number;
	right: number;
}

/** `view` names one look at one sheet; what is asked about an earlier one is dropped. */
export type ToTable =
	| { open: Source }
	| { view: number; sheet: number; look: Look; line?: number }
	| { view: number; block: number }
	| { view: number; copy: Area; id: number };

export interface TableInfo {
	columns: Column[];
	headed: boolean;
	/** Rows of the sheet, the heading not counted. */
	total: number;
	/** Those that are shown. */
	shown: number;
	/** The row asked for by its line, among those shown. */
	goTo: number | null;
}

export type FromTable =
	| { names: string[] }
	| { view: number; info: TableInfo; first: Row[] }
	| { view: number; block: number; rows: Row[] }
	| { view: number; copied: string; id: number }
	/** Of one look, or of the whole file. */
	| { why: string; view?: number };

/** A cell as a spreadsheet takes it from the clipboard. */
const pasted = (cell: string) => (/["\t\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell);

/** What was asked, and what is said to it. */
export function tables(say: (m: FromTable) => void): (m: ToTable) => Promise<void> {
	let read: ((index: number) => Cells) | null = null;
	// The one looked at: going through all of them must not keep all of them.
	let open: { index: number; sheet: Sheet } | null = null;
	let now: { view: number; sheet: Sheet; order: Uint32Array } | null = null;
	const rows = (from: number, to: number): Row[] =>
		Array.from(now?.order.subarray(from, to) ?? [], (at) => ({
			at,
			cells: now?.sheet.cells.rows[at] ?? [],
		}));

	const answer = async (m: ToTable) => {
		if ('open' in m) {
			const { open: source } = m;
			open = null;
			now = null;
			if ('text' in source) {
				read = () => {
					const { rows, separator } = parseTable(source.text, source.tabs);
					return { rows, usual: separator === ';' ? ',' : '.' };
				};
				say({ names: [''] });
				return;
			}
			const { readSheet, sheetNames } = await import('./workbook');
			read = (i) => readSheet(source.bytes, i);
			say({ names: sheetNames(source.bytes) });
		} else if ('look' in m) {
			const { view, look, line } = m;
			if (!read) return;
			if (open?.index !== m.sheet) {
				open = null;
				open = { index: m.sheet, sheet: new Sheet(read(m.sheet)) };
			}
			const { sheet } = open;
			const headed = look.heading ?? sheet.headed;
			now = { view, sheet, order: sheet.order(look) };
			const at = line === undefined ? -1 : now.order.indexOf(sheet.rowOfLine(line));
			const info: TableInfo = {
				columns: sheet.columnsFor(headed).map((c, i) => ({ ...c, ...look.read[i] })),
				headed,
				total: Math.max(0, sheet.cells.rows.length - (headed ? 1 : 0)),
				shown: now.order.length,
				goTo: at === -1 ? null : at,
			};
			say({ view, info, first: rows(0, BLOCK) });
		} else if (now?.view !== m.view) {
			return;
		} else if ('block' in m) {
			say({ ...m, rows: rows(m.block * BLOCK, (m.block + 1) * BLOCK) });
		} else {
			const { from, to, left, right } = m.copy;
			const lines = rows(from, to + 1).map((r) =>
				Array.from({ length: right - left + 1 }, (_, i) => r.cells[left + i] ?? '')
			);
			const one = lines.length === 1 && left === right;
			const copied = one ? lines[0][0] : lines.map((l) => l.map(pasted).join('\t')).join('\n');
			say({ view: m.view, copied, id: m.id });
		}
	};
	// One after the other: opening a workbook waits for its reader to load.
	let last = Promise.resolve();
	return (m) => {
		last = last
			.then(() => answer(m))
			.catch((e) => {
				const why = e instanceof Error ? e.message : String(e);
				say('view' in m ? { why, view: m.view } : { why });
			});
		return last;
	};
}

if (typeof document === 'undefined') {
	const page = globalThis as unknown as Pick<Worker, 'postMessage' | 'onmessage'>;
	const answer = tables((m) => page.postMessage(m));
	page.onmessage = (e: MessageEvent<ToTable>) => void answer(e.data);
}
