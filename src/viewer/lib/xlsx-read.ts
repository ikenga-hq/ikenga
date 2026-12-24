// A workbook, opened a sheet at a time. For the worker, and for tests.

import * as XLSX from 'xlsx';

export type Row = Array<string | number | boolean | null>;

/** Read options: real dates (not serial numbers), and the number formats the
 *  workbook was saved with. Exported for the test. */
export const XLSX_READ_OPTS = { type: 'array', cellDates: true } as const;

/** Sheet → rows as the *formatted* text Excel shows (`raw: false` uses each
 *  cell's `w` field), so dates and currency read as they do in a spreadsheet. */
export function sheetRows(sheet: XLSX.WorkSheet): Row[] {
	return XLSX.utils.sheet_to_json(sheet, {
		header: 1,
		raw: false,
		defval: null,
	}) as Row[];
}

export const sheetNames = (bytes: Uint8Array): string[] =>
	XLSX.read(bytes, { type: 'array', bookSheets: true }).SheetNames;

/** The rows of the sheet at `index`, as text. */
export function readSheet(bytes: Uint8Array, index: number): Row[] {
	const book = XLSX.read(bytes, { ...XLSX_READ_OPTS, sheets: index });
	const sheet = book.Sheets[book.SheetNames[index]];
	return sheet ? sheetRows(sheet) : [];
}
