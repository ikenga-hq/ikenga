import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tauri-cmd', () => ({ fsRename: vi.fn() }));

import { mainOf, swapWithMain } from './make-main';

describe('mainOf', () => {
	it('finds the main version whichever side it is on', () => {
		expect(mainOf('/p/foo.html', '/p/foo-v2.html')).toBe('/p/foo.html');
		expect(mainOf('/p/foo_3.html', '/p/foo.html')).toBe('/p/foo.html');
		expect(mainOf('/p/foo.html', '/p/foo/dark.html')).toBe('/p/foo.html');
	});

	it('is null when neither side is the main version of the other', () => {
		expect(mainOf('/p/foo-v2.html', '/p/foo-v3.html')).toBeNull();
		expect(mainOf('/p/index.html', '/p/foo-v2.html')).toBeNull();
		expect(mainOf('/p/foo.html', '/p/foo-v2.md')).toBeNull();
		expect(mainOf('/p/foo.html', '/p/foo.html')).toBeNull();
	});
});

/** An in-memory disk with `fs_rename`'s rules. `fail` rejects the nth calls. */
function disk(files: Record<string, string>, fail: number[] = []) {
	const state = { ...files };
	let n = 0;
	const rename = vi.fn(async (from: string, toName: string, toDir?: string) => {
		n += 1;
		if (fail.includes(n)) throw new Error(`rename ${n} failed`);
		const to = `${toDir ?? from.slice(0, from.lastIndexOf('/'))}/${toName}`;
		if (!(from in state)) throw new Error(`missing: ${from}`);
		if (to in state) throw new Error(`destination exists: ${to}`);
		state[to] = state[from];
		delete state[from];
		return to;
	});
	return { state, rename };
}

const FILES = { '/p/foo.html': 'main', '/p/foo-v2.html': 'v2' };

it('on Windows, in whichever way the paths are spelled', async () => {
	expect(mainOf('C:/p\\foo.html', 'C:/p\\foo-v2.html')).toBe('C:/p\\foo.html');
	expect(mainOf('C:/p\\foo\\dark.html', 'C:\\p\\foo.html')).toBe('C:\\p\\foo.html');
	expect(mainOf('C:/p\\a\\foo.html', 'C:/p\\b\\foo-v2.html')).toBeNull();
	const calls: unknown[][] = [];
	await swapWithMain('C:/p\\foo-v2.html', 'C:/p\\foo.html', async (from, name, dir) => {
		calls.push([from, name.replace(/\d+$/, 'N'), dir]);
		return `C:\\p\\${name}`;
	});
	expect(calls).toEqual([
		['C:/p\\foo.html', '.foo.html.swap-N', undefined],
		['C:/p\\foo-v2.html', 'foo.html', undefined],
		[expect.stringMatching(/^C:\\p\\\.foo\.html\.swap-\d+$/), 'foo-v2.html', undefined],
	]);
});

describe('swapWithMain', () => {
	it('swaps the two names and leaves nothing else behind', async () => {
		const d = disk(FILES);
		await swapWithMain('/p/foo-v2.html', '/p/foo.html', d.rename);
		expect(d.state).toEqual({ '/p/foo.html': 'v2', '/p/foo-v2.html': 'main' });
	});

	it('swaps across folders for the older foo/<version>.html layout', async () => {
		const d = disk({ '/p/foo.html': 'main', '/p/foo/dark.html': 'dark' });
		await swapWithMain('/p/foo/dark.html', '/p/foo.html', d.rename);
		expect(d.state).toEqual({ '/p/foo.html': 'dark', '/p/foo/dark.html': 'main' });
	});

	it.each([1, 2, 3])('puts both names back when rename %i fails', async (step) => {
		const d = disk(FILES, [step]);
		await expect(swapWithMain('/p/foo-v2.html', '/p/foo.html', d.rename)).rejects.toThrow(
			`rename ${step} failed`
		);
		expect(d.state).toEqual(FILES);
	});

	it('says where the files are when putting them back fails as well', async () => {
		const one = disk(FILES, [2, 3]);
		await expect(swapWithMain('/p/foo-v2.html', '/p/foo.html', one.rename)).rejects.toThrow(
			/could not be put back.*“foo\.html” is now at \/p\/\.foo\.html\.swap-\d+\.$/
		);
		const both = disk(FILES, [3, 4]);
		await expect(swapWithMain('/p/foo-v2.html', '/p/foo.html', both.rename)).rejects.toThrow(
			/“foo\.html” is now at \/p\/\.foo\.html\.swap-\d+; “foo-v2\.html” is now at \/p\/foo\.html\.$/
		);
	});
});
