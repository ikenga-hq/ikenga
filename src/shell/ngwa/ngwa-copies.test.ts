import { diffLines } from 'diff';
import { describe, expect, it } from 'vitest';
import { alignLines } from './ngwa-copies';

const align = (a: string, b: string) => alignLines(diffLines(a, b));
const texts = (ls: { text: string; changed: boolean }[]) =>
	ls.map((l) => (l.changed ? `*${l.text}` : l.text));

describe('two copies side by side', () => {
	it('a line that changed sits beside what it became, and counts once', () => {
		const { left, right, differ } = align('a\nb\nc\n', 'a\nB\nc\n');
		expect(texts(left)).toEqual(['a', '*b', 'c']);
		expect(texts(right)).toEqual(['a', '*B', 'c']);
		expect(differ).toBe(1);
	});

	it('a line only one has leaves a gap, and the rest stay level', () => {
		const { left, right, differ } = align('a\nc\n', 'a\nb1\nb2\nc\n');
		expect(texts(left)).toEqual(['a', '*', '*', 'c']);
		expect(texts(right)).toEqual(['a', '*b1', '*b2', 'c']);
		// A gap has no line number; the line after it keeps its own.
		expect(left.map((l) => l.n)).toEqual([1, null, null, 2]);
		expect(right.map((l) => l.n)).toEqual([1, 2, 3, 4]);
		expect(differ).toBe(2);
	});

	it('the same text has no differences', () => {
		expect(align('a\nb\n', 'a\nb\n').differ).toBe(0);
	});
});
