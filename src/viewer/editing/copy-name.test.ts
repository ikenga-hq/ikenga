import { describe, expect, it } from 'vitest';
import { copyPath, freeCopyPath, tagOf } from './copy-name';

describe('the name of the other version', () => {
	it.each([
		['/w/round.ts', '/w/round.mine.ts'],
		['/w/round.test.ts', '/w/round.test.mine.ts'],
		['/w/page.d.ts', '/w/page.d.mine.ts'],
		['/w/my notes.md', '/w/my notes.mine.md'],
		['C:\\w.x\\round.ts', 'C:\\w.x\\round.mine.ts'],
		['/w.x/Makefile', '/w.x/Makefile.mine'],
		['/w/.env', '/w/.env.mine'],
		['/w/.env.local', '/w/.env.local.mine'],
		['/w/.gitignore', '/w/.gitignore.mine'],
		// Compiled, run or loaded for being there.
		['/w/round.go', '/w/round.go.mine'],
		['/w/migrations/0004_add.sql', '/w/migrations/0004_add.sql.mine'],
		['/w/main.tf', '/w/main.tf.mine'],
		['/w/test_round.py', '/w/test_round.py.mine'],
		['/w/round.py', '/w/round.mine.py'],
		['/w/.github/workflows/ci.yml', '/w/.github/workflows/ci.yml.mine'],
		['/w/ci.yml', '/w/ci.mine.yml'],
	])('%s', (path, copy) => {
		expect(copyPath(path, 'mine')).toBe(copy);
	});

	it('names who it is by, never "mine" for someone else’s', () => {
		expect(tagOf('@review')).toBe('review');
		expect(tagOf('A session that ended')).toBe('a-session-that-ended');
		expect(tagOf('../../etc')).toBe('etc');
		expect(tagOf('@Mine')).toBe('theirs');
		expect(tagOf(null)).toBe('theirs');
	});

	it('takes the next number when a name is taken', async () => {
		const there = new Set(['/w/a.mine.ts', '/w/a.mine-2.ts']);
		const free = await freeCopyPath('/w/a.ts', 'mine', async (p) => there.has(p));
		expect(free).toBe('/w/a.mine-3.ts');
	});
});
