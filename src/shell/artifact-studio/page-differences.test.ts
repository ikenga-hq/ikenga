import { expect, it } from 'vitest';
import { differencesOf } from './page-differences';

const page = (body: string, head = '') =>
	`<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const texts = (a: string, b: string) => differencesOf(page(a), page(b)).texts;

it('names what changed, and what it is under', () => {
	const at = (h: string, p: string) =>
		`<h1>${h}</h1><p>Checked at 14:02</p><h2>Releases</h2><p>${p}</p>`;
	expect(texts(at('Splits needing review', 'Six'), at('Splits to check', 'Seven'))).toEqual([
		{
			part: 'Heading',
			under: null,
			left: 'Splits needing review',
			right: 'Splits to check',
			kind: 'changed',
		},
		{ part: 'Paragraph', under: 'Releases', left: 'Six', right: 'Seven', kind: 'changed' },
	]);
});

it('added, taken out, and moved', () => {
	const list = (...items: string[]) => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
	expect(
		texts(list('Rounding', 'Conflict'), list('Rounding', 'New one', 'Conflict'))
	).toMatchObject([{ kind: 'right', right: 'New one', left: null }]);
	expect(
		texts(list('Rounding', 'Old one', 'Conflict'), list('Rounding', 'Conflict'))
	).toMatchObject([{ kind: 'left', left: 'Old one', right: null }]);
	expect(
		texts(list('Rounding', 'Missing', 'Conflict'), list('Missing', 'Rounding', 'Conflict'))
	).toMatchObject([{ kind: 'moved', part: 'List item' }]);
	// The same words twice: which one moved is a guess, so it isn't called that.
	const twice = texts(list('0', 'A', '0', 'B'), list('A', '0', 'B', '0'));
	expect(twice.every((d) => d.kind !== 'moved' || d.left !== '0')).toBe(true);
});

it('a sentence with bold words in it is one text', () => {
	expect(
		texts('<p>There are <b>9</b> missing</p>', '<p>There are <b>4</b> missing</p>')
	).toMatchObject([
		{ part: 'Paragraph', left: 'There are 9 missing', right: 'There are 4 missing' },
	]);
	expect(
		texts('<div>Loose <div>Inner</div> tail</div>', '<div>Loose <div>Inner</div> end</div>')
	).toMatchObject([{ part: 'Text', left: 'tail', right: 'end' }]);
});

it('says what else differs, and never "nothing" when something does', () => {
	const css = (c: string) => page('<p>a</p>', `<style>p{color:${c}}</style>`);
	expect(differencesOf(css('red'), css('blue'))).toEqual({
		texts: [],
		tooDifferent: null,
		also: ['Styles'],
	});
	const js = (n: number) => page(`<p>a</p><script>draw(${n})</script>`);
	expect(differencesOf(js(1), js(2))).toEqual({ texts: [], tooDifferent: null, also: ['Scripts'] });
	expect(differencesOf(page('<img src="a.png">'), page('<img src="b.png">')).also).toEqual([
		'Pictures',
	]);
	expect(differencesOf(page('<p id="a">a</p>'), page('<p id="b">a</p>')).also).toEqual(['Markup']);
	expect(differencesOf(page('<p>a</p>'), page('<p>a</p>'))).toEqual({
		texts: [],
		tooDifferent: null,
		also: [],
	});
});

it('gives up on two that share nothing, and still says what it knows', () => {
	const cells = (of: string) =>
		page(
			`<table>${Array.from({ length: 8_000 }, (_, i) => `<tr><td>${of}${i}</td></tr>`).join('')}</table>`,
			`<style>p{content:'${of}'}</style>`
		);
	const [a, b] = [cells('a'), cells('b')];
	expect(differencesOf(a, b)).toEqual({
		texts: [],
		tooDifferent: { left: 8_000, right: 8_000 },
		also: ['Styles'],
	});
	// As many texts, but few that differ: listed.
	expect(differencesOf(a, a.replace('>a5<', '>x<')).texts).toHaveLength(1);
}, 60_000);
