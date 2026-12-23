import { describe, expect, it } from 'vitest';
import {
	canListAll,
	lineFromText,
	manifestLines,
	newlyAsked,
	notAskedFor,
	permissionLines,
} from './permission-words';

const says = (ls: { says: string; exact: string }[]) => ls.map((l) => [l.says, l.exact]);

describe('what a package may do, in words', () => {
	it('says each kind, with exactly what beside it', () => {
		expect(
			says(
				permissionLines({
					shell_execute: ['git'],
					fs_write_outside_sandbox: ['~/Downloads'],
					net: ['https://api.github.com/**', '*', 'http://127.0.0.1:8080/x'],
					vault_keys: ['GITHUB_TOKEN'],
				})
			)
		).toEqual([
			['Run a program on this computer', 'git'],
			['Write files outside its own folder', '~/Downloads'],
			['Says it uses a website', 'api.github.com'],
			['Says it uses websites', 'any'],
			['Says it uses a website', '127.0.0.1:8080/x'],
			['Read a saved key, by name', 'GITHUB_TOKEN'],
		]);
	});

	it.each(['*', 'https://*', 'https://*/*', 'https://*/**', '*:*'])('%s is any website', (net) => {
		expect(manifestLines({ net: [net] })[0]?.says).toBe('Says it uses websites');
	});
	it('a wildcard inside one site is still one site', () => {
		expect(says(manifestLines({ net: ['https://*.github.com'] }))).toEqual([
			['Says it uses a website', '*.github.com'],
		]);
	});

	it('says what it doesn’t ask for only when none of that kind is declared', () => {
		const lines = permissionLines({
			shell_execute: [],
			fs_write_outside_sandbox: [],
			net: ['a.com'],
			vault_keys: ['K'],
		});
		expect(notAskedFor(lines)).toBe(
			'It does not ask to run programs or to write files outside its own folder.'
		);
		expect(notAskedFor([...lines, lineFromText('shell:exec · git')])).toBe(
			'It does not ask to write files outside its own folder.'
		);
		expect(
			notAskedFor([...lines, lineFromText('shell:exec · git'), lineFromText('fs:write · /var/log')])
		).toBeNull();
	});

	it('its own folder is not “outside its own folder”, and nothing declared is left out', () => {
		expect(
			says(
				manifestLines({
					'fs.write': ['$pkg_data/**', '$home/out'],
					'fs.read': ['$pkg_data/x'],
					notify: ['*'],
					'something.new': ['x'],
				})
			)
		).toEqual([
			['Write files in its own folder', '$pkg_data/**'],
			['Write files outside its own folder', '$home/out'],
			['Read files in its own folder', '$pkg_data/x'],
			['Show you notifications', '*'],
			['Something else: something.new', 'x'],
		]);
	});

	it('knows when a declared list can’t be shown in full', () => {
		expect(canListAll(undefined)).toBe(true);
		expect(canListAll({})).toBe(true);
		expect(canListAll({ net: ['a.com'], 'some.new': ['x'] })).toBe(true);
		for (const odd of [null, [], 'x', { net: 'a.com' }, { net: [1] }, { net: [''] }]) {
			expect(canListAll(odd)).toBe(false);
		}
	});

	it('an update shows only what is new', () => {
		const caps = (permissions: object, capabilities: unknown = null) =>
			JSON.stringify({ capabilities, permissions });
		const { lines, other } = newlyAsked(
			caps({ net: ['https://a.com'], 'vault.keys': ['K'] }),
			caps({ net: ['https://a.com', 'https://api.linear.app'], 'vault.keys': ['K'] })
		);
		expect(says(lines)).toEqual([['Says it uses a website', 'api.linear.app']]);
		expect(other).toBe(false);
	});

	it.each([
		['an empty entry', { net: ['a.com', ''] }],
		['a value of another shape', { net: ['a.com'], 'fs.write': '/etc' }],
	])('an update with %s is not “nothing new”', (_what, permissions) => {
		const of = (p: object) => JSON.stringify({ capabilities: null, permissions: p });
		expect(newlyAsked(of({ net: ['a.com'] }), of(permissions))).toEqual({
			lines: [],
			other: true,
			fewer: false,
		});
	});

	it('says an update asks for less only when it does', () => {
		const of = (p: object) => JSON.stringify({ capabilities: null, permissions: p });
		expect(newlyAsked(of({ net: ['a.com', 'b.com'] }), of({ net: ['a.com'] })).fewer).toBe(true);
		expect(newlyAsked(of({ net: ['a.com'] }), of({ net: ['a.com'] })).fewer).toBe(false);
	});

	it.each([
		'$pkg_data/../..',
		'$pkg_data/../../**',
		'$pkg_data\\..\\x',
		'$pkg_data/a/../../b',
	])('%s climbs out of its own folder', (path) => {
		expect(says(manifestLines({ 'fs.write': [path], 'fs.read': [path] }))).toEqual([
			['Write files outside its own folder', path],
			['Read files outside its own folder', path],
		]);
	});

	it('a name with dots in it stays inside', () => {
		expect(manifestLines({ 'fs.write': ['$pkg_data/a..b/**'] })[0]?.says).toBe(
			'Write files in its own folder'
		);
	});

	it('a change that isn’t a permission is said, not passed over', () => {
		const a = JSON.stringify({ capabilities: null, permissions: {} });
		const b = JSON.stringify({
			capabilities: { webview: { child_webviews: true } },
			permissions: {},
		});
		expect(newlyAsked(a, b)).toEqual({ lines: [], other: true, fewer: false });
		// One that can't be read may hold anything.
		expect(newlyAsked(a, 'not json').other).toBe(true);
	});
});
