import { expect, it } from 'vitest';
import { AS_IT_IS, letters, type Look, Sheet } from './sheet';
import { dayOf, dayOrderOf, decimalOf, keyOf, numberOf } from './values';

const column = (cells: string[], usual: '.' | ',' = '.') =>
	new Sheet({ rows: [['Name', 'V'], ...cells.map((c, i) => [`r${i}`, c])], usual });
const sorted = (s: Sheet, down = false, read: Look['read'] = {}) =>
	Array.from(s.order({ ...AS_IT_IS, sort: { col: 1, down }, read }), (r) => s.cells.rows[r][1] ?? '');

it.each<[string, '.' | ',', number | null]>([
	['1,234.56', '.', 1234.56],
	['1.234,56', ',', 1234.56],
	['1 234,56', ',', 1234.56],
	['1\u202f234,5', ',', 1234.5],
	['1’234.50', '.', 1234.5],
	['12,34,567', '.', null],
	['€ 1.234,50', ',', 1234.5],
	['12.00 EUR', '.', 12],
	['USD 12', '.', 12],
	['-$5.10', '.', -5.1],
	['($5.10)', '.', -5.1],
	['5.10-', '.', -5.1],
	['−3', '.', -3],
	['45 %', '.', 45],
	['.5', '.', 0.5],
	['1e3', '.', 1000],
	['1.5E-3', '.', 0.0015],
	['0', '.', 0],
	['ABC123', '.', null],
	['12a', '.', null],
	['1.2.3', '.', null],
	['12345678901234567890', '.', null],
	['', '.', null],
])('%j is a number', (text, decimal, n) => {
	expect(numberOf(text, decimal)).toBe(n);
});

it('sorts numbers as numbers in either way of writing, and empty cells last both ways', () => {
	const en = column(['1,234.56', '99.5', '', '1,000,000', '-3', 'n/a', '100', '7', '12', '30']);
	expect(sorted(en)).toEqual(['-3', '7', '12', '30', '99.5', '100', '1,234.56', '1,000,000', 'n/a', '']);
	expect(sorted(en, true)).toEqual(['1,000,000', '1,234.56', '100', '99.5', '30', '12', '7', '-3', 'n/a', '']);
	expect(sorted(column(['1.234,56', '99,5', '1.000.000', '2.000']))).toEqual(['99,5', '1.234,56', '2.000', '1.000.000']);
	expect(sorted(column(['1.234,56', '1,234.57', '5']))).toEqual(['5', '1.234,56', '1,234.57']);
});

it('says so when it can’t tell, and takes a word for it', () => {
	const s = column(['1.234', '900', '2']);
	const [, v] = s.columnsFor(true);
	expect(v).toMatchObject({ kind: 'number', decimal: '.', unsure: '1.234' });
	expect(sorted(s)).toEqual(['1.234', '2', '900']);
	expect(sorted(s, false, { 1: { decimal: ',' } })).toEqual(['2', '900', '1.234']);
	// With `;` between the cells a comma is the likelier one.
	expect(column(['1.234', '900', '2'], ',').columnsFor(true)[1].decimal).toBe(',');
	// Settled by the column itself, or by another one.
	expect(column(['1.234', '2,5']).columnsFor(true)[1]).toMatchObject({ decimal: ',', unsure: null });
	const two = new Sheet({ rows: [['a', 'b'], ['1.234', '7,5'], ['5.678', '8,5']], usual: '.' });
	expect(two.columnsFor(true)[0]).toMatchObject({ decimal: ',', unsure: null });
});

it('sorts days, whichever stands first', () => {
	expect(sorted(column(['2026-12-01', '2025-01-31', '2026-02-10']))).toEqual(['2025-01-31', '2026-02-10', '2026-12-01']);
	expect(sorted(column(['2026-12-10', '2026-12-9 10:30', '2026-12-9 9:30']))).toEqual(['2026-12-9 9:30', '2026-12-9 10:30', '2026-12-10']);
	expect(column(['12/2/123', '1/2/3']).columnsFor(true)[1].kind).toBe('text');
	expect(sorted(column(['03.04.2026', '01.12.2025', '02.04.2026']))).toEqual(['01.12.2025', '02.04.2026', '03.04.2026']);
	expect(sorted(column(['12/31/2025', '02/03/2026', '01/04/2026']))).toEqual(['12/31/2025', '01/04/2026', '02/03/2026']);
	const s = column(['03/04/2026', '05/01/2026']);
	expect(s.columnsFor(true)[1]).toMatchObject({ kind: 'day', order: 'day', unsure: '03/04/2026' });
	expect(sorted(s)).toEqual(['05/01/2026', '03/04/2026']);
	expect(sorted(s, false, { 1: { order: 'month' } })).toEqual(['03/04/2026', '05/01/2026']);
	expect(keyOf('31/02/x', { kind: 'day', order: 'day', decimal: '.' })).toBeNull();
});

it('words by the alphabet, numbers inside them by size, equal ones as in the file', () => {
	const s = column(['Track 10', 'track 2', 'Émile', 'Eze', '', 'Track 2']);
	expect(sorted(s)).toEqual(['Émile', 'Eze', 'track 2', 'Track 2', 'Track 10', '']);
	expect(sorted(s, true)).toEqual(['Track 10', 'track 2', 'Track 2', 'Eze', 'Émile', '']);
	expect([...s.order(AS_IT_IS)]).toEqual([1, 2, 3, 4, 5, 6]);
});

it('a filter keeps rows that have every word somewhere, in the order asked for', () => {
	const rows = [['Release', 'Payee', 'Share'], ['Yaba', 'A. Okoro', '50'], ['Harmattan', 'A. OKORO', '7'], ['Yaba', 'J. Bello', '9']];
	const s = new Sheet({ rows, usual: '.' });
	const order = (look: Partial<Look>) => [...s.order({ ...AS_IT_IS, ...look })];
	expect(order({ filter: ' okoro ' })).toEqual([1, 2]);
	expect(order({ filter: 'okoro yaba' })).toEqual([1]);
	expect(order({ filter: 'okoro', sort: { col: 2, down: false } })).toEqual([2, 1]);
	expect(order({ filter: 'release' })).toEqual([]);
	expect(order({ filter: 'release', heading: false })).toEqual([0]);
	expect(order({ sort: { col: 9, down: false } })).toEqual([1, 2, 3]);
	expect(rows[1]).toEqual(['Yaba', 'A. Okoro', '50']);
});

it('tells a heading from a first row', () => {
	const headed = (...rows: string[][]) => new Sheet({ rows, usual: '.' }).headed;
	expect(headed(['Name', 'Share'], ['A', '1'])).toBe(true);
	expect(headed(['A', '1'], ['B', '2'])).toBe(false);
	expect(headed(['Statement', '', '', ''], ['Name', 'a', 'b', 'c'])).toBe(false);
	expect(headed(['Name'])).toBe(false);
	const s = new Sheet({ rows: [['A', '1'], ['B', '2', 'x']], usual: '.' });
	expect(s.columnsFor(false).map((c) => c.name)).toEqual(['A', 'B', 'C']);
	expect([25, 26, 701, 702].map(letters)).toEqual(['Z', 'AA', 'ZZ', 'AAA']);
});

it('finds the row of a line, past cells with line ends in them', () => {
	const s = new Sheet({ rows: [['a'], ['x\ny\nz'], ['b']], usual: '.' });
	expect([1, 2, 4, 5, 99].map((l) => s.rowOfLine(l))).toEqual([0, 1, 1, 2, 2]);
});

it.each<[string, ReturnType<typeof decimalOf>]>([
	['1.234.567', ','],
	['1,234,567', '.'],
	['1.234', '?'],
	['1,5', ','],
	['0.123', '.'],
	['1.5e3', '.'],
	['12', null],
	['1.2.3', null],
	['1.10.4', null],
	['192.168.1.1', null],
	['1,2,3', null],
])('%j votes for %j', (cell, vote) => {
	expect(decimalOf(cell)).toBe(vote);
});

it('versions beside it don’t change how a number is read', () => {
	const rows = [['Version', 'Plays'], ['1.2.3', '1,234'], ['1.10.4', '999'], ['10.100.200', '12,500'], ['1.9.0', '5']];
	const s = new Sheet({ rows, usual: '.' });
	const plays = s.columnsFor(true)[1];
	expect(plays).toMatchObject({ kind: 'number', unsure: '1,234' });
	expect(s.columnsFor(true)[0].kind).toBe('text');
	const order = (col: number, read: Look['read'] = {}) =>
		Array.from(s.order({ ...AS_IT_IS, sort: { col, down: false }, read }), (r) => rows[r][col]);
	expect(order(0)).toEqual(['1.2.3', '1.9.0', '1.10.4', '10.100.200']);
	expect(order(1)).toEqual(['5', '999', '1,234', '12,500']);
});

it.each([
	['versions', ['1.2.10', '1.10.12', '2.1.10', '10.1.10.25', '10.12.11.5']],
	['versions with two signs each', ['1.2.26', '1.2.27', '1.10.26']],
	['addresses', ['10.0.0.9', '10.0.0.10', '192.168.1.1', '192.168.10.1']],
	['times', ['9:05', '9:30', '12:30', '23:10']],
	['ranges', ['1-2', '1-10', '2-3', '10-11']],
	['phone numbers', ['+234 803 123 4567', '+234 803 123 4568', '+2348031234569']],
	['phone numbers with a nought', ['020 123 456', '020 123 457', '0803 123 4567', '0803-123-4568']],
	['IBANs', ['DE89 3704 0044 0532 0130 00', 'GB29 NWBK 6016 1331 9268 19']],
	['postcodes', ['01067', '02625', '10115', '99084']],
	['barcodes', ['0123456789012', '5901234123457', '9783161484100']],
	['days without a year', ['12 DEC', '13 DEC']],
	['card numbers', ['1234 5678 9012 3456', '1234 5678 9012 3457']],
])('%s are words, and in order', (_, cells) => {
	const s = column([...cells].reverse());
	expect(s.columnsFor(true)[1]).toMatchObject({ kind: 'text', unsure: null });
	expect(sorted(s)).toEqual(cells);
});

it('a nought in front doesn’t make a column of amounts words', () => {
	expect(sorted(column(['007', '-5', '1.5', '10']))).toEqual(['-5', '1.5', '007', '10']);
});

it.each<[string, string | null]>([
	['2026-12-01T10:30:15.123Z', '2026-12-01T10:30:15.000Z'],
	['2026-12-01 10:30:15+02:00', '2026-12-01T08:30:15.000Z'],
	['2026-12-01 10:30 UTC', '2026-12-01T10:30:00.000Z'],
	['1/2/2026 3:04 PM', '2026-02-01T15:04:00.000Z'],
	['1/2/2026, 12:04 AM', '2026-02-01T00:04:00.000Z'],
	['1/2/26', '2026-02-01T00:00:00.000Z'],
	['01.02.26', '2026-02-01T00:00:00.000Z'],
	['1.2.2026', '2026-02-01T00:00:00.000Z'],
	['1.2.26', null],
	['1-2-26', null],
	['31/02/2026', null],
	['01.02.2026.5', null],
	['01.02.26-3', null],
	['2026-12-01-7', null],
	['123-45-6789', null],
])('%j is the day %j', (cell, iso) => {
	const t = dayOf(cell, 'day');
	expect(t === null ? null : new Date(t).toISOString()).toBe(iso);
});

it('which stands first, day or month', () => {
	const says = ['31/12/2026', '12/31/2026', '03/04/2026', '03.04.2026', '04/04/2026', '2026-04-03'];
	expect(says.map(dayOrderOf)).toEqual(['day', 'month', '?', 'day', null, null]);
});
