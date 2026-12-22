import { describe, expect, it } from 'vitest';
import { fileName, folderIn, marked, orderFiles, rank, readSearchText, scoreOf } from './match';

const labels = (text: string, ...items: string[]) =>
	rank(
		items.map((label) => ({ label })),
		text
	).map((i) => i.label);

describe('readSearchText()', () => {
	it('takes a leading >, @ or / as "only these", and nothing later on', () => {
		expect(readSearchText('> split')).toEqual({ only: 'actions', text: 'split' });
		expect(readSearchText('@review')).toEqual({ only: 'sessions', text: 'review' });
		expect(readSearchText(' /round.ts')).toEqual({ only: 'files', text: 'round.ts' });
		expect(readSearchText('src/round')).toEqual({ only: null, text: 'src/round' });
		expect(readSearchText('   ')).toEqual({ only: null, text: '' });
	});
});

describe('rank()', () => {
	it('puts starts before word starts before middles, and drops the rest', () => {
		expect(labels('split', 'Resplit', 'Undo split', 'Split right', 'Close')).toEqual([
			'Split right',
			'Undo split',
			'Resplit',
		]);
	});
	it('needs every word, in any order', () => {
		expect(labels('right split', 'Split right', 'Split down')).toEqual(['Split right']);
	});
	it('finds a name by its initials, and by words that are not shown', () => {
		expect(scoreOf('nct', 'New Claude terminal')).toBeGreaterThan(0);
		expect(scoreOf('dark', 'Theme', 'light dark')).toBeGreaterThan(0);
		expect(scoreOf('dark', 'Theme')).toBe(0);
	});
	it('a later word start counts even when the first find is mid-word', () => {
		expect(scoreOf('art', 'start art')).toBe(scoreOf('art', 'smart art'));
		expect(scoreOf('art', 'start art')).toBeGreaterThan(scoreOf('art', 'start'));
	});
	it('text with no letters is matched as it is, never as a pattern', () => {
		expect(labels('.*', 'anything')).toEqual([]);
	});
});

describe('marked()', () => {
	it('cuts text at the matches', () => {
		expect(marked('q3-splits', 'split')).toEqual([
			{ text: 'q3-', hit: false },
			{ text: 'split', hit: true },
			{ text: 's', hit: false },
		]);
	});
	it('marks a file name only where the whole text is', () => {
		expect(marked('a b.md', 'b a', true).some((p) => p.hit)).toBe(false);
	});
	it('leaves text alone when lower-casing changes its length', () => {
		expect(marked('İstanbul', 'stan')).toEqual([{ text: 'İstanbul', hit: false }]);
	});
});

describe('files', () => {
	it('reads both kinds of slash', () => {
		expect(fileName('C:\\code\\app\\src\\round.ts')).toBe('round.ts');
		expect(folderIn('C:\\code\\app\\src\\round.ts', 'C:\\code\\app\\')).toBe('src');
		expect(folderIn('/code/app/round.ts', '/code/app')).toBe('');
		expect(folderIn('/code/app2/x.ts', '/code/app')).toBe('/code/app2');
	});
	it('orders without dropping anything the search found', () => {
		const found = ['/p/a/b/resplit.ts', '/p/a/split.ts', '/p/split.ts', '/p/odd'];
		expect(orderFiles(found, 'split')).toEqual([
			'/p/split.ts',
			'/p/a/split.ts',
			'/p/a/b/resplit.ts',
			'/p/odd',
		]);
	});
});
