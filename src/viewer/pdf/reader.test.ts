import { expect, it, vi } from 'vitest';

vi.mock('react-pdf', () => ({ Page: () => null, pdfjs: {} }));
import { lacksPicture, said } from './reader';
import type { Find } from './use-find';

const match = { page: 1, parts: [], x: 0, y: 0 };
const find = (state: Find['state'], n: number, at: number, more: Partial<Find> = {}): Find => ({
	state,
	matches: Array(n).fill(match),
	at,
	pages: 40,
	done: state === 'done',
	text: true,
	...more,
});

it.each<[string, Find]>([
	['', find('idle', 0, -1)],
	['Looking, page 40 of 300', find('looking', 0, -1)],
	['12 so far, page 40 of 300', find('looking', 12, -1)],
	['3 of 12 so far, page 40 of 300', find('looking', 12, 2)],
	['1 of 12 up to page 40', find('stopped', 12, 0)],
	['Nothing found up to page 40', find('stopped', 0, -1)],
	['12 of 12', find('done', 12, 11)],
	['1 of the first 10,000', find('done', 10_000, 0)],
	['Not found', find('done', 0, -1)],
	['No text to find: the pages are pictures', find('done', 0, -1, { text: false })],
])('says “%s”', (words, f) => {
	expect(said(f, 300)).toBe(words);
});

it('a picture that came to nothing is missed; other things are not', () => {
	const page = (objs: [string, unknown][], commonObjs: [string, unknown][] = []) => ({
		objs: new Map(objs),
		commonObjs: new Map(commonObjs),
	});
	expect(lacksPicture(page([['img_p0_1', {}]], [['g_d0_f1', null]]))).toBe(false);
	expect(
		lacksPicture(
			page([
				['img_p0_1', {}],
				['img_p0_2', null],
			])
		)
	).toBe(true);
	expect(lacksPicture(page([], [['g_d0_img_p0_1', null]]))).toBe(true);
});
