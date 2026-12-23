import { describe, expect, it } from 'vitest';
import { closeMatches, editDistance, inProject } from './close-matches';

it.each([
	['round', 'round', 0],
	['ruond', 'round', 1],
	['rond', 'round', 1],
	['', 'abc', 3],
	['kitten', 'sitting', 3],
])('%s → %s takes %i', (a, b, n) => expect(editDistance(a, b)).toBe(n));

describe('close matches', () => {
	const all = [
		'/p/src/splits/round.ts',
		'/p/src/splits/round.test.ts',
		'/p/src/old/round.ts',
		'/p/src/splits/index.ts',
		'/p/src/splits/around-the-world.ts',
		'/p/README.md',
	];
	it('finds the file that was meant, then its neighbours', () => {
		expect(closeMatches('/p/src/splits/ruond.ts', all)).toEqual([
			'/p/src/splits/round.ts',
			'/p/src/old/round.ts',
			'/p/src/splits/round.test.ts',
		]);
	});
	it('finds a file that is in another folder, in whatever case', () => {
		expect(closeMatches('/p/readme.md', all)).toEqual(['/p/README.md']);
		expect(closeMatches('/p/docs/README.md', all)).toEqual(['/p/README.md']);
	});
	it('says nothing rather than something far off', () => {
		expect(closeMatches('/p/src/tax.ts', all)).toEqual([]);
		// One letter of a short name is a third of it.
		expect(closeMatches('/p/a.ts', ['/p/xyz.ts'])).toEqual([]);
	});
	it('takes the best few', () => {
		const many = Array.from({ length: 9 }, (_, i) => `/p/${i}/page.ts`);
		expect(closeMatches('/p/pgae.ts', many)).toHaveLength(5);
	});
	it('names a dot file by what comes after its dot', () => {
		expect(closeMatches('/p/.evn', ['/p/.env', '/p/.git'])).toEqual(['/p/.env']);
	});
});

it.each([
	['src/a.ts', '/p/shop/', '/p/shop/src/a.ts'],
	['./a.ts', '/p', '/p/a.ts'],
	['/x/a.ts', '/p', '/x/a.ts'],
	['~/a.ts', '/p', '~/a.ts'],
	['C:\\x\\a.ts', '/p', 'C:\\x\\a.ts'],
	['https://a.b/c', '/p', 'https://a.b/c'],
	['ikenga://artifact/x', '/p', 'ikenga://artifact/x'],
	['a.ts', null, 'a.ts'],
])('%s in %s is %s', (path, root, full) => expect(inProject(path, root)).toBe(full));
