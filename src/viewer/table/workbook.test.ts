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

it.each([
	// Excel's own first choice for a day, shown there as the person's region writes it.
	['m/d/yy', '2026-03-04'],
	['m/d/yy h:mm', '2026-03-04 15:05'],
	// With plain dots, as many programs write them.
	['dd.mm.yyyy', '04.03.2026'],
	['d. mmmm yyyy', '4. March 2026'],
	['dd\\.mm\\.yy', '04.03.26'],
	['dd/mm/yyyy', '04/03/2026'],
	['h:mm:ss', '15:05:00'],
])('a day in the format %s is %s', (z, shown) => {
	const sheet = XLSX.utils.aoa_to_sheet([[46085 + (15 * 60 + 5) / 1440]]);
	(sheet.A1 as XLSX.CellObject).z = z;
	const book = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(book, sheet, 'May');
	for (const bookType of ['xlsx', 'biff8'] as const) {
		const bytes = new Uint8Array(XLSX.write(book, { type: 'array', bookType }));
		expect(readSheet(bytes, 0).rows, bookType).toEqual([[shown]]);
	}
});
