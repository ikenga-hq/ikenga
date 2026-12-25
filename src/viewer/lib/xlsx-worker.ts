// Opens a workbook away from the window: a large one takes seconds.

import { type Row, readSheet, sheetNames } from './xlsx-read';

export type ToWorkbook = { bytes: Uint8Array } | { sheet: number; from: number; count: number };
export type FromWorkbook =
	| { names: string[] }
	| { sheet: number; from: number; total: number; rows: Row[] }
	/** Of one sheet, or of the workbook. */
	| { why: string; sheet?: number };

/** What was asked, and what is said to it. */
export function workbook(say: (m: FromWorkbook) => void): (m: ToWorkbook) => void {
	let bytes = new Uint8Array();
	// The one looked at: going through all of them must not keep all of them.
	let open: { sheet: number; rows: Row[] } | null = null;
	return (m) => {
		try {
			if ('bytes' in m) {
				bytes = m.bytes as Uint8Array<ArrayBuffer>;
				open = null;
				say({ names: sheetNames(bytes) });
				return;
			}
			if (open?.sheet !== m.sheet) open = { sheet: m.sheet, rows: readSheet(bytes, m.sheet) };
			const rows = open.rows.slice(m.from, m.from + m.count);
			say({ sheet: m.sheet, from: m.from, total: open.rows.length, rows });
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			say('sheet' in m ? { why, sheet: m.sheet } : { why });
		}
	};
}

if (typeof document === 'undefined') {
	const page = globalThis as unknown as Pick<Worker, 'postMessage' | 'onmessage'>;
	const answer = workbook((m) => page.postMessage(m));
	page.onmessage = (e: MessageEvent<ToWorkbook>) => answer(e.data);
}
