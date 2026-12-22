// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

import { bestOf, hitsIn, markFound } from './found';

afterEach(() => vi.unstubAllGlobals());

const marked = (text: string, query: string) =>
	hitsIn(text, query).map((h) => text.slice(h.start, h.end));

it('finds what the server finds, in any script', () => {
	expect(marked('The LogIn page', 'login')).toEqual(['LogIn']);
	expect(marked('Ụlọ ọrụ, cafe\u0301!', 'ulo cafe')).toEqual(['Ụlọ', 'cafe\u0301']);
	expect(marked('café CAFÉ cafe', 'café')).toEqual(['café', 'CAFÉ']);
	expect(marked('修正登录重定向', '登录')).toEqual(['登录']);
	expect(marked('η οδός', 'ΟΔΟΣ')).toEqual(['οδός']);
	expect(marked('anything', '  ')).toEqual([]);
});

it('looks at where the words are together', () => {
	const text = `page ${'x '.repeat(100)} login page`;
	const hits = hitsIn(text, 'login page');
	expect(text.slice(hits[bestOf(hits)].start)).toBe('login page');
});

it('marks words that run across formatting', () => {
	const marks = new Map<string, unknown>();
	class Highlight {
		ranges: Range[];
		constructor(...ranges: Range[]) {
			this.ranges = ranges;
		}
	}
	vi.stubGlobal('Highlight', Highlight);
	vi.stubGlobal('CSS', { highlights: marks });
	const row = document.createElement('div');
	row.innerHTML = '<p>The <b>log</b>in page</p>';
	document.body.append(row);
	expect(markFound(row, 'login')?.toString()).toBe('login');
	expect((marks.get('tl-found') as Highlight).ranges.map(String)).toEqual(['login']);
	expect(markFound(row, 'absent')).toBeNull();
});
