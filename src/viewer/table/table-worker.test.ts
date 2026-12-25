import { expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { AS_IT_IS } from './sheet';
import { type FromTable, tables } from './table-worker';

function talk() {
	const said: FromTable[] = [];
	const ask = tables((m) => said.push(m));
	return { said, ask, last: () => said[said.length - 1] };
}
const book = (sheets: Record<string, XLSX.WorkSheet>) => {
	const b = XLSX.utils.book_new();
	for (const [name, s] of Object.entries(sheets)) XLSX.utils.book_append_sheet(b, s, name);
	return new Uint8Array(XLSX.write(b, { type: 'array', bookType: 'xlsx', cellDates: true }));
};

it('a workbook’s cells are what Excel shows, sorted by what they are', async () => {
	const ws = XLSX.utils.sheet_add_aoa({}, [['When', 'Amount', 'Sum']], { origin: 'A3' });
	const day = (y: number) => ({ t: 'd', v: new Date(Date.UTC(y, 10, 20)), z: 'd mmm yyyy' }) as const;
	Object.assign(ws, {
		A4: day(2026),
		B4: { t: 'n', v: 1234.5, z: '#,##0.00' },
		A5: day(2025),
		B5: { t: 'n', v: 0.5, z: '0%' },
		C5: { t: 'n', f: 'A1+1' },
		'!ref': 'A3:C5',
	});
	const { ask, last } = talk();
	await ask({ open: { bytes: book({ S: ws, Empty: XLSX.utils.aoa_to_sheet([]) }) } });
	expect(last()).toEqual({ names: ['S', 'Empty'] });
	await ask({ view: 1, sheet: 0, look: { ...AS_IT_IS, sort: { col: 1, down: false } } });
	const m = last();
	if (!('first' in m)) throw new Error(JSON.stringify(m));
	// Rows keep Excel's numbers: the first two are empty.
	const at = (n: number) => m.first.find((r) => r.at === n)?.cells;
	expect(at(3)?.[0]).toContain('2026');
	expect(at(3)?.[1]).toBe('1,234.50');
	expect(at(4)?.[1]).toBe('50%');
	const places = m.first.map((r) => r.at);
	expect(places.indexOf(4)).toBeLessThan(places.indexOf(3));
	await ask({ view: 2, sheet: 1, look: AS_IT_IS });
	expect(last()).toMatchObject({ view: 2, info: { columns: [], total: 0 } });
});

it('one sheet that can’t be read is said of that sheet; a file that can’t, of the file', async () => {
	const { ask, last } = talk();
	await ask({ open: { bytes: Uint8Array.of(0x50, 0x4b, 3, 4, 1, 2) } });
	expect(last()).toHaveProperty('why');
	expect(last()).not.toHaveProperty('view');
	await ask({ view: 7, sheet: 0, look: AS_IT_IS });
	expect(last()).toMatchObject({ view: 7, why: expect.any(String) });
});

it('brings blocks, copies what is marked in the order shown, and ignores an earlier look', async () => {
	const text = `N;Note\n${Array.from({ length: 450 }, (_, i) => `${i};"a ""${i}""\nb"`).join('\n')}\n`;
	const { said, ask, last } = talk();
	await ask({ open: { text, tabs: false } });
	await ask({ view: 1, sheet: 0, look: { ...AS_IT_IS, sort: { col: 0, down: true } }, line: 4 });
	expect(last()).toMatchObject({ info: { total: 450, shown: 450, headed: true, goTo: 448 } });
	await ask({ view: 1, block: 2 });
	const m = last();
	expect('rows' in m && m.rows.map((r) => r.cells[0])).toEqual(Array.from({ length: 50 }, (_, i) => String(49 - i)));
	await ask({ view: 1, copy: { from: 0, to: 1, left: 0, right: 1 }, id: 5 });
	expect(last()).toMatchObject({ view: 1, copied: '449\t"a ""449""\nb"\n448\t"a ""448""\nb"' });
	await ask({ view: 1, copy: { from: 0, to: 0, left: 1, right: 1 }, id: 6 });
	expect(last()).toMatchObject({ view: 1, copied: 'a "449"\nb' });
	const n = said.length;
	await ask({ view: 0, block: 1 });
	expect(said).toHaveLength(n);
});
