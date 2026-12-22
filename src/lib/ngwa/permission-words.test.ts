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
			['Reach a website', 'api.github.com'],
			['Reach any website', '*'],
			['Reach a website', '127.0.0.1:8080/x'],
			['Read a saved key, by name', 'GITHUB_TOKEN'],
		]);
	});

	it.each(['*', 'https://*', 'https://*/*', 'https://*/**', '*:*'])('%s is any website', (net) => {
		expect(manifestLines({ net: [net] })[0]?.says).toBe('Reach any website');
	});
	it('a wildcard inside one site is still one site', () => {
		expect(says(manifestLines({ net: ['https://*.github.com'] }))).toEqual([
			['Reach a website', '*.github.com'],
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
		expect(says(lines)).toEqual([['Reach a website', 'api.linear.app']]);
		expect(other).toBe(false);
	});

	it('a change that isn’t a permission is said, not passed over', () => {
		const a = JSON.stringify({ capabilities: null, permissions: {} });
		const b = JSON.stringify({
			capabilities: { webview: { child_webviews: true } },
			permissions: {},
		});
		expect(newlyAsked(a, b)).toEqual({ lines: [], other: true });
		// One that can't be read may hold anything.
		expect(newlyAsked(a, 'not json').other).toBe(true);
	});
});
