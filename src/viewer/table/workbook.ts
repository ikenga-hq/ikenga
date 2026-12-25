// A workbook, opened a sheet at a time.

import * as XLSX from 'xlsx';
import type { Cells } from './sheet';
import type { Known } from './values';

type Cell = XLSX.CellObject | undefined;
/** Days as days, and cells by place. */
const OPTS = { type: 'array', cellDates: true, dense: true } as const;

export const sheetNames = (bytes: Uint8Array): string[] =>
	XLSX.read(bytes, { type: 'array', bookSheets: true }).SheetNames;

/** What Excel shows in it. */
function textOf(cell: Cell): string {
	if (!cell) return '';
	// A sum that was never worked out: written by a program that isn't Excel.
	if (cell.v === undefined) return cell.f ? `=${cell.f}` : '';
	return XLSX.utils.format_cell(cell);
}

function knownOf(cell: Cell): Known | null {
	if (cell?.t === 'n' && typeof cell.v === 'number') return { n: cell.v, day: false };
	if (cell?.v instanceof Date) return { n: cell.v.getTime(), day: true };
	return null;
}

/** The sheet at `index`, from A1 to the last cell that has something in it. */
export function readSheet(bytes: Uint8Array, index: number): Cells {
	const book = XLSX.read(bytes, { ...OPTS, sheets: index });
	// `dense`: the sheet is a list of rows itself.
	const data = (book.Sheets[book.SheetNames[index]] ?? []) as unknown as Cell[][];
	const rows: string[][] = [];
	let filled = 0;
	for (let r = 0; r < data.length; r++) {
		const row = Array.from(data[r] ?? [], textOf);
		while (row.length > 0 && row[row.length - 1] === '') row.pop();
		rows.push(row);
		if (row.length > 0) filled = rows.length;
	}
	rows.length = filled;
	return { rows, known: (r, c) => knownOf(data[r]?.[c]), usual: '.' };
}
