import { expect, it } from 'vitest';
import { jsonProblem, LongNumber, parseJson } from './json-problem';

const PACKAGE = `{
  "name": "royalti-co",
  "private": true,
  "scripts": {
    "test": "bun test"
    "dev": "bun dev"
  }
}
`;

it.each<[string, string, number]>([
	['needs a comma at its end', PACKAGE, 5],
	['needs a comma', '[1 2]', 1],
	['has a comma too many, before the }', '{\n"a": 1,\n}', 2],
	['has a comma too many', '[1,,2]', 1],
	['has a comment, and JSON can’t have any', '{\n// why\n"a": 1}', 2],
	['has a comment, and JSON can’t have any', '{"a": /* why */ 1}', 1],
	['has single quotes, and JSON needs double ones: "', "{\n'a': 1}", 2],
	['has curly quotes, and JSON needs straight ones: "', '{"a": “b”}', 1],
	['needs double quotes around the name a', '{a: 1}', 1],
	['needs a colon after "a"', '{"a" 1}', 1],
	['has a text without its closing quote', '{\n"a": "b\n}', 2],
	['has one backslash where JSON needs two', '{"p": "C:\\Work"}', 1],
	['has a \\u without its four digits. For a plain backslash, write two', '{"p": "C:\\users"}', 1],
	['has a tab inside a text. Write \\t instead', '["a\tb"]', 1],
	['opens a { that is never closed', '[\n{"a": 1\n', 2],
	['has a ], but the { of line 1 is still open', '{"a": 1\n]', 2],
	['has more after the end', '{}\n{}', 2],
	['says True. Write it as true', '{"a": True}', 1],
	['says None. Write it as null', '[None]', 1],
	['has 012, which isn’t a number as JSON writes them', '[012]', 1],
	['has .5, which isn’t a number as JSON writes them', '[.5]', 1],
	['has abc where a value should be. If it’s a text, it needs double quotes', '{"a": abc}', 1],
	['has a } where a value should be', '{"a": }', 1],
	['has a =, and JSON doesn’t', '{"a": 1 = 2}', 1],
])('“line … %s”', (says, text, line) => {
	const p = jsonProblem(text);
	expect(p).toMatchObject({ says: `line ${line} ${says}`, line });
	expect(p?.says).not.toMatch(/position|token|parse/i);
	expect(() => JSON.parse(text)).toThrow();
});

it('an empty file, and the place in the line', () => {
	expect(jsonProblem(' \n')?.says).toBe('there is nothing in it');
	expect(jsonProblem('{\n  "a": tru\n}')).toMatchObject({ line: 2, col: 8 });
	expect(jsonProblem('[1', { firstLine: 7 })?.line).toBe(7);
});

it('settings files may have comments and a last comma, but nothing else', () => {
	const text = '// for all\n{\n"a": [1, 2,], /* b */\n}\n';
	expect(jsonProblem(text, { relaxed: true })).toBeNull();
	expect(jsonProblem(text)?.line).toBe(1);
	expect(jsonProblem('{"a": 1,,}', { relaxed: true })?.says).toContain('comma too many');
	expect(jsonProblem('{,}', { relaxed: true })?.says).toContain('comma too many');
	expect(jsonProblem('{ /* a', { relaxed: true })?.says).toContain('never ends');
});

it('finds something wrong exactly when the browser does', () => {
	const seeds = [PACKAGE, '{"a":[1,-2.5e3,"x\\n\\u00e9",{"b":null}],"c":{},"d":[]}', '[[],[[]],"",0,true]', '"a"', '12'];
	const signs = [...'{}[]",:\\/ \n\t0129.-+eEtrufalsn\'“#', ''];
	let state = 7;
	const random = (n: number) => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return Math.floor((state / 2147483648) * n);
	};
	for (let round = 0; round < 40_000; round++) {
		let text = seeds[random(seeds.length)];
		for (let k = random(3); k >= 0; k--) {
			const at = random(text.length + 1);
			text = text.slice(0, at) + signs[random(signs.length)] + text.slice(at + random(2));
		}
		let fine = true;
		try {
			JSON.parse(text);
		} catch {
			fine = false;
		}
		const p = jsonProblem(text);
		if ((p === null) !== fine) throw new Error(`${JSON.stringify(text)}: ${p?.says}`);
		if (p) expect(p.line).toBeLessThanOrEqual(text.split('\n').length);
	}
});

it('numbers keep every digit', () => {
	const text = '{"id": 12345678901234567890, "s": "12345678901234567890", "n": 1.5, "deep": [-9007199254740993, 1234567890123456]}';
	const v = parseJson(text) as { id: LongNumber; s: string; n: number; deep: unknown[] };
	expect(v.id).toEqual(new LongNumber('12345678901234567890'));
	expect(v.s).toBe('12345678901234567890');
	expect(v.n).toBe(1.5);
	expect(v.deep).toEqual([new LongNumber('-9007199254740993'), 1234567890123456]);
	expect(parseJson('{"a\\"1": [1]}')).toEqual({ 'a"1': [1] });
});

it.each([
	['a picture in it', 'A'.repeat(20_000_000)],
	['many escapes in it', '\\n\\"'.repeat(3_000_000)],
	['backslashes at its end', '\\\\'.repeat(1_000_000)],
])('a very long text with %s', (_, long) => {
	const v = parseJson(`{"a": "${long}", "id": 12345678901234567890, "b": "1234567890123456789"}`);
	expect(v).toMatchObject({ id: new LongNumber('12345678901234567890'), b: '1234567890123456789' });
	expect((v as { a: string }).a).toBe(JSON.parse(`"${long}"`));
	expect(jsonProblem(`["${long}" 1]`)?.says).toBe('line 1 needs a comma');
}, 30_000);
