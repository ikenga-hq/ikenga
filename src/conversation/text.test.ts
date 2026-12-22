import { expect, it } from 'vitest';
import { duration, exactText, money, plainOutput, shortPath } from './text';

it('strips terminal codes from output', () => {
	expect(plainOutput('\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07\r\nnext\x08')).toBe(
		'red link\nnext'
	);
	expect(plainOutput('10%\r50%\r100%\ndone')).toBe('100%\ndone');
	expect(plainOutput('a\tb')).toBe('a\tb');
	expect(plainOutput('\x9b2Jx\x1bPsecret\x1b\\y')).toBe('xy');
});
it('writes out hidden characters', () => {
	expect(exactText('a\u200bb\r')).toBe('a⟨U+200B⟩b⟨U+000D⟩');
});
it('says times and money plainly', () => {
	expect([40, 400, 1400, 3000, 12_400, 60_000, 161_000, 3_900_000].map(duration)).toEqual([
		'0 s',
		'0.4 s',
		'1.4 s',
		'3 s',
		'12 s',
		'1 min',
		'2 min 41 s',
		'1 h 5 min',
	]);
	expect([0, 0.001, 0.382].map(money)).toEqual(['$0.00', 'less than $0.01', '$0.38']);
});
it('shortens a path inside the project only', () => {
	expect(shortPath('/p/a/b.ts', '/p/')).toBe('a/b.ts');
	expect(shortPath('/pp/a', '/p')).toBe('/pp/a');
});
