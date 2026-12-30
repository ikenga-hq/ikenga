import { describe, expect, it } from 'vitest';

import { asks, keyChangeWords, runWords, seen, sends } from './actions-words';

const plain = (text: string) =>
	seen(text)
		.map((s) => ('text' in s ? s.text : `<${s.sign}>`))
		.join('');

describe('what a backup’s command is shown as', () => {
	it('hides nothing', () => {
		for (const [text, shown] of [
			['ls -la', 'ls -la'],
			['ls\nrm -rf ~', 'ls<new line>rm -rf ~'],
			['ls\r\nrm', 'ls<new line>rm'],
			['ls\rrm', 'ls<U+000D>rm'],
			[`ls${' '.repeat(300)}; rm`, 'ls<300 spaces>; rm'],
			['a\tb', 'a<tab>b'],
			['a\u202Eb\u2066c\u200Bd\u00ADe\uFEFFf', 'a<U+202E>b<U+2066>c<U+200B>d<U+00AD>e<U+FEFF>f'],
			['a\u00A0b\u3000c', 'a<U+00A0>b<U+3000>c'],
			['a\u{E0041}b\u3164c\u2028d', 'a<U+E0041>b<U+3164>c<U+2028>d'],
			['\u001b[2Kls', '<U+001B>[2Kls'],
			['écho “ü” 日本 🎉', 'écho “ü” 日本 🎉'],
			['', ''],
		] as const) {
			expect(plain(text)).toBe(shown);
		}
	});

	it('says what each kind does', () => {
		expect(runWords({ kind: 'chi', target: 'active', prompt: 'x' })).toEqual({
			does: 'Tells the agent you are talking to',
			what: 'x',
		});
		expect(runWords({ kind: 'iyke', route: '/a' }).what).toBe('GET /a');
		expect(asks({ kind: 'shell', command: 'x' })).toBe(false);
		expect(asks({ kind: 'skill', skill: 'x' })).toBeNull();
	});

	it('says when an address gets something along', () => {
		const open = (url: string) =>
			sends({ run: { kind: 'open', url } } as unknown as Parameters<typeof sends>[0]);
		expect(open('https://x.example/?q={{selection}}')).toBe(true);
		expect(open('https://x.example')).toBe(false);
		expect(open('/files?path={{file.path}}')).toBe(false);
	});

	it('names keys as a person does', () => {
		const key = { key: 'mod+w', when: null, platform: null, everywhere: false } as const;
		const change = { ...key, command: 'pane.close', name: null, instead_of: null };
		expect(keyChangeWords({ ...change, removes: true })).toMatch(/: no longer Close/i);
		expect(
			keyChangeWords({
				...change,
				name: 'Site',
				instead_of: 'Mine',
				removes: false,
				everywhere: true,
			})
		).toMatch(/also when Ikenga isn’t in front: Site \(now: Mine\)$/);
	});
});
