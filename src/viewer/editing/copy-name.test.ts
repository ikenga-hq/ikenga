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

	const none = async (_: string, names: string[]) => names.map(() => null);

	it('takes the next number when a name is taken', async () => {
		const there = new Set(['/w/a.mine.ts', '/w/a.mine-2.ts']);
		const free = await freeCopyPath('/w/a.ts', 'mine', async (p) => there.has(p), none);
		expect(free).toEqual({ path: '/w/a.mine-3.ts', exposed: 'no' });
	});
});

describe('a file Git ignores', () => {
	const free = async () => false;
	const by =
		(...rules: RegExp[]) =>
		async (_: string, names: string[]) =>
			names.map((n) => rules.some((r) => r.test(n)));

	it.each([
		// .gitignore                      file            copy
		['.env.*', [/^\.env$/, /^\.env\./], '/w/.env', '/w/.env.mine'],
		['.env, *.local', [/^\.env$/, /\.local$/], '/w/.env', '/w/.env.mine.local'],
		['*.env', [/\.env$/], '/w/.env', '/w/mine.env'],
		['.env*.local', [/^\.env.*\.local$/], '/w/.env.local', '/w/.env.mine.local'],
		['*.pem', [/\.pem$/], '/w/key.pem', '/w/key.mine.pem'],
	])('%s: the copy is ignored too', async (_, rules, file, copy) => {
		expect(await freeCopyPath(file, 'mine', free, by(...rules))).toEqual({
			path: copy,
			exposed: 'no',
		});
	});

	it('keeps to such a name when the first is taken', async () => {
		const taken = async (p: string) => p === '/w/.env.mine.local';
		expect(await freeCopyPath('/w/.env', 'mine', taken, by(/^\.env$/, /\.local$/))).toEqual({
			path: '/w/.env.mine-2.local',
			exposed: 'no',
		});
	});

	it('says so when no name is, or when Git can’t tell', async () => {
		expect(await freeCopyPath('/w/.env', 'mine', free, by(/^\.env$/))).toEqual({
			path: '/w/.env.mine',
			exposed: 'yes',
		});
		const fails = async () => Promise.reject(new Error('dubious ownership'));
		expect((await freeCopyPath('/w/.env', 'mine', free, fails)).exposed).toBe('unknown');
	});

	it('that isn’t ignored gets the usual name', async () => {
		expect(await freeCopyPath('/w/a.ts', 'mine', free, by(/\.local$/))).toEqual({
			path: '/w/a.mine.ts',
			exposed: 'no',
		});
	});
});
