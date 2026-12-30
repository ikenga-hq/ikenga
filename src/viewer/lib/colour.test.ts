// @vitest-environment node

import { expect, it } from 'vitest';
import { blocksOf, type Coloured, pieces } from './colour';
import { colour } from './colour-worker';

const whole = (text: string) => blocksOf(text).map((b) => b.text).join('\n');

it('blocks are the text, cut between lines, and know their place', () => {
	const lines = Array.from({ length: 1234 }, (_, i) => (i % 7 ? `line ${i}` : ''));
	const text = lines.join('\n');
	const blocks = blocksOf(text);
	expect(whole(text)).toBe(text);
	expect(blocks.length).toBeGreaterThan(5);
	for (const b of blocks) {
		expect(b.text.split('\n')).toEqual(lines.slice(b.line, b.line + b.lines));
		expect(b.text.endsWith('\n')).toBe(false);
	}
});

it.each([
	['', 1],
	['a', 1],
	['a\n', 1],
	['a\n\n', 2],
	['\n', 1],
	['\na', 2],
	['a\r\nb\r\n', 2],
	['\n'.repeat(5000), 5000],
])('%j has %i lines', (text, n) => {
	const blocks = blocksOf(text);
	expect(blocks.reduce((sum, b) => sum + b.lines, 0)).toBe(n);
	expect(whole(text)).toBe(text.replace(/\n$/, ''));
});

it('colours every block and changes no sign of it, going on where the last one ended', async () => {
	// A comment that begins in the first block and ends in the second.
	const filler = Array.from({ length: 250 }, (_, i) => `still a comment ${i} ü 🙂`).join('\r\n');
	const text = `const a = '<b>';\n\n/*\n${filler}\n*/\nexport const b = 1;\n`;
	const blocks = blocksOf(text);
	expect(blocks).toHaveLength(2);
	const got: Coloured[] = [];
	await colour({ blocks: blocks.map((b) => b.text), lang: 'ts', dark: true }, (c) => got.push(c));
	expect(got.map((c) => c.block)).toEqual([0, 1]);
	const drawn = blocks.map((b, i) => pieces(b.text, got[i]));
	expect(drawn.map((d) => d.map(([t]) => t).join(''))).toEqual(blocks.map((b) => b.text));
	const colourOf = (d: [string, string][], word: string) => d.find(([t]) => t.includes(word))?.[1];
	const comment = colourOf(drawn[0], 'still a comment 0');
	expect(comment).toMatch(/^color:#/);
	expect(colourOf(drawn[1], 'still a comment 249')).toBe(comment);
	expect(colourOf(drawn[1], 'export')).not.toBe(comment);
}, 30_000);

it('a language it has no colours for, and a line no one reads, stay plain', async () => {
	const got: Coloured[] = [];
	await colour({ blocks: ['x'], lang: 'text', dark: true }, (c) => got.push(c));
	expect(got).toEqual([]);
	const packed = `var a=1;${'f(1);'.repeat(5000)}`;
	await colour({ blocks: [packed], lang: 'js', dark: false }, (c) => got.push(c));
	expect(pieces(packed, got[0]).map(([t]) => t).join('')).toBe(packed);
	expect(got[0].runs.length).toBeLessThan(10);
}, 30_000);
