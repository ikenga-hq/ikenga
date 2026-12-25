import { expect, it } from 'vitest';
import {
	findAll,
	lookFor,
	markParts,
	matchesOn,
	MOST,
	type PageText,
	type Progress,
	readPage,
} from './find';

const piece = (str: string, hasEOL = false, x = 0, y = 0) => ({
	str,
	hasEOL,
	transform: [1, 0, 0, 1, x, y],
});
const page = (...pieces: object[]) => readPage(pieces);
/** What is found, as the parts of the pieces. */
function found(text: PageText, words: string): string[] {
	const re = lookFor(words);
	if (!re) return [];
	return matchesOn(1, text, re).map((m) =>
		m.parts.map((p) => text.pieces[p.item]?.str.slice(p.from, p.to)).join('|')
	);
}

it('finds without case and accents, and marks the signs that are there', () => {
	const t = page(piece('MÜNZE, Mu\u0308nze und münze; İzmir'));
	expect(found(t, 'munze')).toEqual(['MÜNZE', 'Mu\u0308nze', 'münze']);
	expect(found(t, 'Mü')).toEqual(['MÜ', 'Mu', 'mü']);
	expect(found(t, 'zmir')).toEqual(['zmir']);
	expect(found(page(piece('ﬁnal o\u00adffer')), 'final offer')).toEqual(['ﬁnal o\u00adffer']);
});

it('finds across pieces and lines, and words that a line’s end broke', () => {
	const t = page(
		piece('Royalty state', false, 40, 700),
		piece('ment', true),
		{ type: 'x' },
		piece('for  La-', true),
		piece('gos and Port', true),
		piece('Harcourt, well-', true),
		piece('Known')
	);
	expect(found(t, 'royalty statement for lagos')).toEqual(['Royalty state|ment|for  La|gos']);
	expect(found(t, 'port harcourt')).toEqual(['Port|Harcourt']);
	expect(found(t, 'well-known')).toEqual([]);
	expect(found(t, 'well- known')).toEqual(['well-|Known']);
	expect(found(page(piece('a well-', true), piece('known')), 'well-known')).toEqual(['well|known']);
	expect(matchesOn(3, t, lookFor('state') as RegExp)[0]).toMatchObject({ page: 3, x: 40, y: 700 });
});

it('signs with a meaning elsewhere are only signs; nothing is nothing', () => {
	const t = page(piece('a.b (c) [d] $5.00 a*b'));
	for (const w of ['.', '(c)', '[d]', '$5.00', 'a*b'])
		expect(found(t, w).length).toBeGreaterThan(0);
	expect(found(t, '.')).toHaveLength(2);
	for (const w of ['', '   ', '\u00ad']) expect(lookFor(w)).toBeNull();
});

it('the text stays text when it is marked', () => {
	const text = 'a <img src="x"> & b';
	expect(
		markParts(text, [
			{ from: 3, to: 6, now: false },
			{ from: 18, to: 19, now: true },
		])
	).toBe('a &lt;<mark>img</mark> src=&quot;x&quot;&gt; &amp; <mark data-now="">b</mark>');
});

it('goes through all pages, over one that can’t be read, and says how far it is', async () => {
	const said: Progress[] = [];
	const textOf = async (n: number) => {
		if (n === 2) throw new Error('broken page');
		return page(piece(n % 2 ? 'Lagos and Lagos' : 'Accra'));
	};
	const go = new AbortController();
	await findAll(9, textOf, lookFor('lagos') as RegExp, (p) => said.push(p), go.signal);
	expect(said[0]).toMatchObject({ pages: 1, done: false });
	expect(said.at(-1)).toMatchObject({ pages: 9, done: true, text: true });
	expect(said.at(-1)?.matches.map((m) => m.page)).toEqual([1, 1, 3, 3, 5, 5, 7, 7, 9, 9]);
	expect(said[0].matches).toHaveLength(2);
});

it('stops when told, and after enough', async () => {
	const stop = new AbortController();
	let read = 0;
	const said: Progress[] = [];
	const textOf = async () => {
		if (++read === 5) stop.abort();
		return page(piece('x'));
	};
	await findAll(100, textOf, lookFor('y') as RegExp, (p) => said.push(p), stop.signal);
	expect(read).toBe(5);
	expect(said).toEqual([]);
	const many = page(piece('a'.repeat(4000)));
	await findAll(
		100,
		async () => many,
		lookFor('a') as RegExp,
		(p) => said.push(p),
		new AbortController().signal
	);
	expect(said.at(-1)).toMatchObject({ done: true, pages: 3 });
	expect(said.at(-1)?.matches).toHaveLength(MOST);
});
