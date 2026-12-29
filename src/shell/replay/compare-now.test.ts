import { expect, it } from 'vitest';

import { against } from './compare-now';

const after = (over: object) => ({ path: '/w/a', whole: null, parts: [], ...over });

it('compares the whole file where it is known', async () => {
	expect(await against(after({ whole: 'a\nb\n' }), 'a\r\nb\r\n')).toEqual({ kind: 'same' });
	expect(await against(after({ whole: 'a\nb\n' }), 'a\nc\nd\n')).toMatchObject({
		kind: 'changed',
		diff: { added: 2, removed: 1 },
	});
	expect(await against(after({ whole: 'a' }), null)).toEqual({ kind: 'gone' });
	expect(await against(undefined, 'a')).toEqual({ kind: 'unknown' });
	expect(await against(after({}), 'a')).toEqual({ kind: 'unknown' });
});

it('looks for each piece where only what changed is known', async () => {
	// Two places of one patch, joined, as the log has them.
	const parts = [
		{ was: 'one\nold\ntwo\nthree\nolder\n', is: 'one\nnew\nmore\ntwo\nthree\nnewer\n' },
	];
	const now = 'x\none\nnew\nmore\ntwo\n\nmuch else\n\nthree\nnewest\n';
	expect(await against(after({ parts }), now)).toEqual({
		kind: 'parts',
		removed: 2,
		pieces: [
			{ text: 'new\nmore', line: 3 },
			{ text: 'newer', line: null },
		],
	});
	const inLine = [{ was: 'two', is: '2' }];
	expect(await against(after({ parts: inLine }), 'one\nsay 2 now')).toMatchObject({
		pieces: [{ text: '2', line: 2 }],
	});
	const gone = [{ was: 'a\nb\n', is: 'a\n' }];
	expect(await against(after({ parts: gone }), 'a')).toMatchObject({ pieces: [], removed: 1 });
});
