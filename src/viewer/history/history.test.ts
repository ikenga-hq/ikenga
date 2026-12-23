import { describe, expect, it } from 'vitest';
import type { FileHistory, FileVersion } from '@/lib/tauri-cmd';
import { compare, ROWS_MAX } from './compare';
import { authorsOf, fromRoot, rowsOf } from './versions';

const commit = (oid: string, at: number, author = 'Ada'): FileVersion => ({
	oid,
	path: 'a.ts',
	was: null,
	author,
	at,
	subject: oid,
	kind: 'edited',
});
const page = (p: Partial<FileHistory>): FileHistory => ({
	repo: 'yes',
	versions: [],
	more: false,
	uncommitted: false,
	copies: [],
	...p,
});
const copy = (id: string, at: number) => ({ id, at, why: 'revert' as const, who: [] });

describe('the rows of a history', () => {
	it('puts copies between the commits by time, and leaves the commits as git has them', () => {
		const rows = rowsOf(
			[
				// The second commit's clock was wrong.
				page({
					versions: [commit('c', 30), commit('b', 50)],
					copies: [copy('y', 40), copy('x', 5)],
				}),
				page({ versions: [commit('a', 10, 'Grace')] }),
			],
			{ base: 'b', draft: 'd', meta: { eol: '\n', bom: false } }
		);
		expect(rows.map((r) => r.id)).toEqual([
			'now',
			'edit',
			'copy:y',
			'commit:c',
			'commit:b',
			'commit:a',
			'copy:x',
		]);
		expect(authorsOf(rows)).toEqual(['Ada', 'Grace']);
	});

	it('knows a file of the project however its path is spelled', () => {
		expect(fromRoot('/w/shop/src/a b.ts', '/w/shop/')).toBe('src/a b.ts');
		expect(fromRoot('/w/shop2/a.ts', '/w/shop')).toBeNull();
		expect(fromRoot('/w/shop', '/w/shop')).toBeNull();
		expect(fromRoot('/a.ts', '/')).toBe('a.ts');
		expect(fromRoot('\\\\?\\c:\\Shop\\Src\\a.ts', 'C:/Shop')).toBe('Src/a.ts');
		expect(fromRoot('/w/a.ts', null)).toBeNull();
	});
});

describe('comparing two texts', () => {
	it('gives each place its rows, numbered as the side they are on', async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
		const after = [...lines];
		after.splice(4, 1, 'new', 'newer');
		after.push('end');
		const r = await compare(lines.join('\n'), after.join('\n'));
		expect(r).toMatchObject({ added: 4, removed: 2, clipped: false });
		expect(r?.parts).toHaveLength(2);
		expect(r?.parts[0]?.map((x) => `${x.mark}${x.n} ${x.text}`)).toEqual([
			' 2 l2',
			' 3 l3',
			' 4 l4',
			'-5 l5',
			'+5 new',
			'+6 newer',
			' 7 l6',
			' 8 l7',
			' 9 l8',
		]);
	});

	it('says nothing of equal ones, and stops at what can be shown', async () => {
		expect((await compare('a\n', 'a\n'))?.parts).toEqual([]);
		const many = Array.from({ length: ROWS_MAX + 9 }, (_, i) => `${i}\n`).join('');
		const r = await compare('', many);
		expect(r?.parts.flat()).toHaveLength(ROWS_MAX);
		expect(r).toMatchObject({ clipped: true, added: ROWS_MAX + 9 });
	});
});
