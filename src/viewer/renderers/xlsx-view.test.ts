import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { readSheet, sheetRows, XLSX_READ_OPTS } from '../lib/xlsx-read';
import { type FromWorkbook, workbook } from '../lib/xlsx-worker';
import { CSV_ROW_CAP } from './csv-view';
import { rowCapNote } from './xlsx-view';

describe('xlsx formatting', () => {
	it('shows dates and formatted numbers as text, not serials', () => {
		const ws = XLSX.utils.aoa_to_sheet([['when', 'amount']]);
		ws['A2'] = { t: 'd', v: new Date(Date.UTC(2026, 10, 20)), z: 'yyyy-mm-dd' };
		ws['B2'] = { t: 'n', v: 1234.5, z: '#,##0.00' };
		ws['!ref'] = 'A1:B2';
		const bytes = XLSX.write(
			{ SheetNames: ['S'], Sheets: { S: ws } },
			{ type: 'array', bookType: 'xlsx', cellDates: true }
		);
		const wb = XLSX.read(new Uint8Array(bytes), XLSX_READ_OPTS);
		const rows = sheetRows(wb.Sheets['S']!);
		expect(rows[1]![0]).toContain('2026');
		expect(rows[1]![1]).toBe('1,234.50');
	});
});

describe('rowCapNote', () => {
	it('is null when everything fits', () => {
		expect(rowCapNote(10, CSV_ROW_CAP)).toBeNull();
		expect(rowCapNote(CSV_ROW_CAP, CSV_ROW_CAP)).toBeNull();
	});
	it('names the cap and the total when truncated', () => {
		const note = rowCapNote(100_000, CSV_ROW_CAP)!;
		expect(note).toContain('First');
		expect(note).toContain(CSV_ROW_CAP.toLocaleString());
		expect(note).toContain((100_000).toLocaleString());
	});
});

it('opens one sheet at a time, brings its rows in parts, and says when it can’t', () => {
	const book = XLSX.utils.book_new();
	for (const name of ['A', 'B']) {
		const rows = Array.from({ length: 5 }, (_, i) => [`${name}${i}`]);
		XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
	}
	const bytes = new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
	expect(readSheet(bytes, 1)[0]).toEqual(['B0']);

	const said: FromWorkbook[] = [];
	const ask = workbook((m) => said.push(m));
	ask({ bytes });
	ask({ sheet: 1, from: 0, count: 2 });
	ask({ sheet: 1, from: 4, count: 2 });
	ask({ bytes: Uint8Array.of(0x50, 0x4b, 3, 4, 1, 2) });
	expect(said[0]).toEqual({ names: ['A', 'B'] });
	expect(said[1]).toEqual({ sheet: 1, from: 0, total: 5, rows: [['B0'], ['B1']] });
	expect(said[2]).toEqual({ sheet: 1, from: 4, total: 5, rows: [['B4']] });
	expect(said[3]).toHaveProperty('why');
	expect(said[3]).not.toHaveProperty('sheet');
	ask({ sheet: 1, from: 0, count: 2 });
	expect(said[4]).toMatchObject({ why: expect.any(String), sheet: 1 });
});
