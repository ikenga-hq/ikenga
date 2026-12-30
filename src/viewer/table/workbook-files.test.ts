// Files as other programs write them: `real.xlsx` and `mac-days.xlsx` by openpyxl, which works
// no sums out, `script.xls` by xlwt, the rest by LibreOffice. What is expected is what was put into them.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readSheet, sheetNames } from './workbook';

const file = (name: string) => new Uint8Array(readFileSync(`src/viewer/table/fixtures/${name}`));

const paid = (sums: [string, string]) => [
	['Day', 'When', 'Share', 'Amount', 'Sum', 'Name', 'Due'],
	['2025-12-24', '2025-12-24 18:30', '12.5%', '-1,234.50', sums[0], 'Zoë €', '07.01.2026'],
	['2024-02-29', '2024-02-29 00:00', '100.0%', '0.00', sums[1], 'Łódź', '31.12.1999'],
	[],
	[],
	['', '', 'alone'],
	[],
	['TRUE'],
];

describe('workbooks other programs wrote', () => {
	it.each([
		['real.xlsx', ['=D2*2', '=D3*2']],
		['worked-out.xlsx', ['-2469', '0']],
		['old.xls', ['-2469', '0']],
	] as const)('%s: days, percent, sums and gaps', (name, sums) => {
		const bytes = file(name);
		expect(sheetNames(bytes)).toEqual(['Paid', 'Notes', 'Empty']);
		const { rows, known } = readSheet(bytes, 0);
		expect(rows).toEqual(paid([...sums]));
		expect(known?.(1, 0)).toEqual({ n: Date.UTC(2025, 11, 24), day: true });
		expect(known?.(2, 0)).toEqual({ n: Date.UTC(2024, 1, 29), day: true });
		// A time is a part of a day, which LibreOffice writes with fewer digits.
		const when = known?.(1, 1);
		expect(when?.day).toBe(true);
		expect(Math.abs((when?.n ?? 0) - Date.UTC(2025, 11, 24, 18, 30))).toBeLessThan(5);
		expect(known?.(1, 2)).toEqual({ n: 0.125, day: false });
		expect(known?.(1, 3)).toEqual({ n: -1234.5, day: false });
		// One sheet at a time, whichever it is.
		expect(readSheet(bytes, 1).rows).toEqual([[], ['', 'second sheet']]);
		expect(readSheet(bytes, 2).rows).toEqual([]);
	});

	it('shows a day as an old workbook written by a script has it', () => {
		const { rows, known } = readSheet(file('script.xls'), 0);
		expect(rows).toEqual([
			['Due', 'At', 'Share'],
			['24.12.2025', '2025-12-24 02:30', '12.5%'],
		]);
		expect(known?.(1, 0)).toEqual({ n: Date.UTC(2025, 11, 24), day: true });
	});

	it('counts days as the first Macs did where a workbook says so', () => {
		const { rows, known } = readSheet(file('mac-days.xlsx'), 0);
		expect(rows).toEqual([['2025-12-24']]);
		expect(known?.(0, 0)).toEqual({ n: Date.UTC(2025, 11, 24), day: true });
	});

	// The window asks for another app then, and knows it only by this word.
	it.each(['locked.xlsx', 'locked.xls'])('%s: says that it wants a password', (name) => {
		expect(() => sheetNames(file(name))).toThrow(/password/i);
		expect(() => readSheet(file(name), 0)).toThrow(/password/i);
	});
});
