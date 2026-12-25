// A workbook, opened a sheet at a time.

import * as XLSX from 'xlsx';
import type { Cells } from './sheet';
import type { Known } from './values';

type Cell = XLSX.CellObject | undefined;
/** Days as days, and cells by place. Each keeps its format, which an old `.xls` has apart
 *  from its text; and one with nothing in it but a sum is there too. */
const OPTS = {
	type: 'array',
	cellDates: true,
	dense: true,
	cellNF: true,
	sheetStubs: true,
} as const;

export const sheetNames = (bytes: Uint8Array): string[] =>
	XLSX.read(bytes, { type: 'array', bookSheets: true }).SheetNames;

/** What Excel shows in it. */
function textOf(cell: Cell): string {
	if (!cell) return '';
	// A sum that was never worked out: written by a program that isn't Excel. The reader
	// gives it a 0, which nobody calculated.
	if (cell.t === 'z' || cell.v === undefined) return cell.f ? `=${cell.f}` : '';
	return cell.v instanceof Date ? dayText(cell, cell.v) : XLSX.utils.format_cell(cell);
}

/** Formats that Excel shows as the person's region writes days. The library takes them to be
 *  American, so 4 March would be `3/4/26`: here they are what nobody can misread. */
const REGIONAL: Record<string, string> = {
	'm/d/yy': 'yyyy-mm-dd',
	'm/d/yy h:mm': 'yyyy-mm-dd hh:mm',
};
function dayText(cell: XLSX.CellObject, v: Date): string {
	const own = String(cell.z ?? 'm/d/yy');
	const z = REGIONAL[own];
	if (!z && cell.w !== undefined) return cell.w;
	// It gives up on a plain dot (`dd.mm.yyyy`), unless that is before parts of a second.
	return XLSX.utils.format_cell({ t: 'd', v, z: z ?? own.replace(/(?<!\\|s)\.(?!0)/gi, '\\.') });
}

function knownOf(cell: Cell): Known | null {
	if (cell?.t === 'n' && typeof cell.v === 'number') return { n: cell.v, day: false };
	if (cell?.v instanceof Date) return { n: cell.v.getTime(), day: true };
	return null;
}

/** The sheet at `index`, from A1 to the last cell that has something in it. */
export function readSheet(bytes: Uint8Array, index: number): Cells {
	const book = XLSX.read(bytes, { ...OPTS, sheets: index });
	const data: Cell[][] = book.Sheets[book.SheetNames[index]]?.['!data'] ?? [];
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
