import { describe, expect, it } from 'vitest';

import { fileKey, type Here, placeOf } from './place';

const linux: Here = { cwd: '/home/ada/site', wsl: null, roots: ['/home/ada/shop'] };
const windows: Here = { cwd: 'C:\\Users\\ada\\site', wsl: null, roots: ['D:/Work/shop'] };
const wsl = (distro: string | null, roots: string[] = []): Here => ({
	cwd: '/home/ada/site',
	wsl: { distro, record: '/home/ada/.claude/projects/p/s.jsonl' },
	roots,
});
const at = (path: string, here: Here) => placeOf(path, here).path;

describe('where a file of a record is', () => {
	it('is as it is on this computer', () => {
		expect(at('/home/ada/site/a b.ts', linux)).toBe('/home/ada/site/a b.ts');
		expect(at('src/a.ts', linux)).toBe('/home/ada/site/src/a.ts');
		expect(at('/home/ada/shop/x:y?.ts', linux)).toBe('/home/ada/shop/x:y?.ts');
		expect(at('C:\\Users\\Ada\\site\\a.ts', windows)).toBe('C:\\Users\\Ada\\site\\a.ts');
		expect(at('d:\\work\\shop\\a.ts', windows)).toBe('d:\\work\\shop\\a.ts');
	});

	it('is through the share for one inside WSL', () => {
		expect(placeOf('/home/ada/site/src/a.ts', wsl('Ubuntu'))).toEqual({
			path: '\\\\wsl.localhost\\Ubuntu\\home\\ada\\site\\src\\a.ts',
			inWsl: true,
		});
		const shop = wsl('Ubuntu', ['\\\\wsl$\\ubuntu\\srv\\shop', 'C:\\work']);
		expect(at('/srv/shop/a.ts', shop)).toBe('\\\\wsl.localhost\\Ubuntu\\srv\\shop\\a.ts');
		expect(placeOf('/mnt/c/work/a.ts', shop)).toEqual({ path: 'C:\\work\\a.ts', inWsl: false });
		// A conversation has its folder as Windows spells it.
		const conversation = { cwd: '\\\\wsl.localhost\\Debian\\home\\ada', wsl: null, roots: [] };
		expect(at('/home/ada/a.ts', conversation)).toBe('\\\\wsl.localhost\\Debian\\home\\ada\\a.ts');
	});

	// The person began it there. What may be opened, the list of folders says as always.
	it('is anywhere on the disk for a session that works in all of it', () => {
		expect(at('/etc/hosts', { ...linux, cwd: '/' })).toBe('/etc/hosts');
		const all = { ...windows, cwd: 'C:\\' };
		expect(at('C:\\Windows\\win.ini', all)).toBe('C:\\Windows\\win.ini');
		expect(at('D:\\a.txt', all)).toBeNull();
		expect(at('\\\\evil\\share\\a.ts', all)).toBeNull();
		expect(at('/etc/hosts', { ...wsl('Ubuntu'), cwd: '/' })).toBe(
			'\\\\wsl.localhost\\Ubuntu\\etc\\hosts'
		);
	});

	it('is nowhere for what lies elsewhere or is odd', () => {
		for (const [path, here] of [
			['/etc/passwd', linux],
			['/home/ada/site2/a.ts', linux],
			['/home/ada/site/../../../etc/passwd', linux],
			['../x', linux],
			['', linux],
			['/home/ada/site/a\nb', linux],
			['\\\\evil\\share\\a.ts', linux],
			['\\\\evil\\share\\a.ts', windows],
			['//evil/share/a.ts', windows],
			['\\\\?\\UNC\\evil\\share\\a.ts', windows],
			['C:\\Users\\ada\\site\\..\\..\\x', windows],
			['C:\\Users\\ada\\site\\a.ts:hidden', windows],
			['C:\\Users\\ada\\site\\NUL', windows],
			['C:\\Users\\ada\\site\\con.txt', windows],
			['C:\\Users\\ada\\site\\a.ts.', windows],
			['/etc/passwd', wsl('Ubuntu')],
			['/home/ada/site/..\\..\\x', wsl('Ubuntu')],
			['/home/ada/site/a:b', wsl('Ubuntu')],
			['//evil/share/a.ts', wsl('Ubuntu')],
			['/home/ada/site/a.ts', wsl(null)],
			['/home/ada/site/a.ts', wsl('-x')],
			['/home/ada/site/a.ts', wsl('..\\..\\evil')],
		] as [string, Here][]) {
			expect(at(path, here), path).toBeNull();
		}
	});

	it('is in a network folder where the person works in one', () => {
		const here = { cwd: '\\\\nas\\team\\site', wsl: null, roots: [] };
		expect(at('\\\\nas\\team\\site\\a.ts', here)).toBe('\\\\nas\\team\\site\\a.ts');
		expect(at('\\\\nas2\\team\\site\\a.ts', here)).toBeNull();
	});
});

it('knows one file by its names', () => {
	expect(fileKey('./src//a.ts', '/w')).toBe(fileKey('/w/src/a.ts', '/w'));
	expect(fileKey('C:\\W\\a.ts', 'c:/w')).toBe(fileKey('a.ts', 'C:\\w'));
	expect(fileKey('/w/A.ts', '/w')).not.toBe(fileKey('/w/a.ts', '/w'));
});
