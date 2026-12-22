import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	remote: false,
	kv: null as string | null,
	fail: false,
	aside: [] as string[],
}));
vi.mock('@/lib/tauri-cmd', () => ({
	isRemoteWebSession: () => h.remote,
	settingsGet: async () => h.kv,
	settingsSet: async (key: string, v: string) => {
		if (h.fail) throw new Error('disk is full');
		if (key === 'artifacts.marks') h.kv = v;
		else h.aside.push(v);
	},
}));

import { markArtifact, moveMarks, resetMarksForTests, useArtifactMarks, withMarks } from './marks';

const stored = () => JSON.parse(h.kv ?? '{}');
beforeEach(() => {
	Object.assign(h, { remote: false, kv: null, fail: false, aside: [] });
	localStorage.clear();
	resetMarksForTests();
});

it('two changes at once are both kept', async () => {
	await Promise.all([
		markArtifact('/p/a.html', { starred: true }),
		markArtifact('/p/a.html', { kind: 'slides' }),
		markArtifact('/p/b.html', { starred: true }),
	]);
	expect(stored()).toEqual({
		'/p/a.html': { starred: true, kind: 'slides' },
		'/p/b.html': { starred: true },
	});
});

it('one that couldn’t be stored rejects, and doesn’t show', async () => {
	const { result } = renderHook(() => useArtifactMarks());
	h.fail = true;
	await expect(markArtifact('/p/a.html', { starred: true })).rejects.toThrow('disk is full');
	expect(result.current).toEqual({});
	h.fail = false;
	await markArtifact('/p/a.html', { starred: true });
	await waitFor(() => expect(result.current['/p/a.html']).toEqual({ starred: true }));
});

it('a rename or move carries them along, a folder’s contents too, and no neighbour', async () => {
	await markArtifact('/p/old/a.html', { starred: true });
	await markArtifact('/p/older.html', { starred: true });
	await moveMarks('/p/old', '/q/new');
	expect(Object.keys(stored())).toEqual(['/q/new/a.html', '/p/older.html']);
});

it('on Windows a renamed folder’s stars go along, however its path is spelled', async () => {
	// As the gallery has them: the project's folder, then what was found in it.
	await markArtifact('C:/p\\old\\a.html', { starred: true });
	await markArtifact('C:/p\\older.html', { starred: true });
	// As a rename answers.
	await moveMarks('C:/p\\old', '\\\\?\\C:\\p\\new');
	const rows = ['C:/p\\new\\a.html', 'C:/p\\older.html', 'C:/p\\old\\a.html'].map(
		(path) => ({ path, starred: false }) as never
	);
	expect(withMarks(rows, stored()).map((r) => r.starred)).toEqual([true, true, false]);
});

it('damaged marks are put aside before the first write, never lost', async () => {
	for (const damaged of ['{"/p/a.html":{"star', '[1]']) {
		Object.assign(h, { kv: damaged, fail: true, aside: [] });
		await expect(markArtifact('/p/b.html', { starred: true })).rejects.toThrow('disk is full');
		expect(h.kv).toBe(damaged);
		h.fail = false;
		await markArtifact('/p/b.html', { starred: true });
		await markArtifact('/p/c.html', { starred: true });
		expect(h.aside).toEqual([damaged]);
		expect(Object.keys(stored())).toEqual(['/p/b.html', '/p/c.html']);
	}
});

it('what the file says shows until it is changed here', () => {
	const row = { path: '/p/a.html', starred: true, kind: 'site' } as never;
	const seen = (mark: object) => withMarks([row], { '/p/a.html': mark })[0];
	expect(withMarks([row], {})[0]).toEqual(row);
	expect(seen({ starred: false })).toMatchObject({ starred: false, kind: 'site' });
	expect(seen({ kind: 'slides' })).toMatchObject({ starred: true, kind: 'slides' });
});

describe('in a browser', () => {
	it('they stay in that browser: a viewer may not change the app’s settings', async () => {
		h.remote = true;
		await markArtifact('/p/a.html', { starred: true });
		expect(h.kv).toBeNull();
		expect(localStorage.getItem('artifacts.marks')).toContain('/p/a.html');
	});
});
