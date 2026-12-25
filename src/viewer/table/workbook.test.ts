import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { readSheet, sheetNames } from './workbook';

// It comes from its makers' own server, not from npm. Where that can't be reached, an old
// version from npm may be installed instead, and that one keeps its cells elsewhere.
it('the spreadsheet library is the one the project names', () => {
	const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
	expect(dependencies.xlsx).toContain(`xlsx-${XLSX.version}.tgz`);
});

it('reads the cells of a sheet, and days as days in any time zone', () => {
	const sheet = XLSX.utils.aoa_to_sheet([
		['Day', 'Paid'],
		[46015, true],
		[46015.75, -5.25],
		[],
		['x'],
	]);
	(sheet.A2 as XLSX.CellObject).z = 'yyyy-mm-dd';
	(sheet.A3 as XLSX.CellObject).z = 'yyyy-mm-dd hh:mm';
	const book = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(book, sheet, 'May');
	const bytes = new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
	expect(sheetNames(bytes)).toEqual(['May']);
	const { rows, known } = readSheet(bytes, 0);
	expect(rows).toEqual([
		['Day', 'Paid'],
		['2025-12-24', 'TRUE'],
		['2025-12-24 18:00', '-5.25'],
		[],
		['x'],
	]);
	expect(known?.(1, 0)).toEqual({ n: Date.UTC(2025, 11, 24), day: true });
	expect(known?.(2, 0)).toEqual({ n: Date.UTC(2025, 11, 24, 18), day: true });
	expect(known?.(2, 1)).toEqual({ n: -5.25, day: false });
});
