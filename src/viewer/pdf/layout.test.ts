import { expect, it } from 'vitest';
import { EDGE, GAP, layOut, pageAt } from './layout';

it('pages stand one under the other, each as large as it is', () => {
	const sizes = new Map([
		[1, { width: 100, height: 200 }],
		[3, { width: 300, height: 50 }],
	]);
	const l = layOut(4, sizes, 2);
	expect(l.tops).toEqual([EDGE, 428, 840, 952, 1364]);
	expect(l.width).toBe(600 + 2 * EDGE);
	expect(l.height).toBe(1364 - GAP + EDGE);
	expect([-5, 0, 427, 428, 951, 952, 1e6].map((y) => pageAt(l, y))).toEqual([1, 1, 1, 2, 3, 4, 4]);
});
