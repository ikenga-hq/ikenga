import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./pkg-storage-client', () => ({ storeSeedMissing: vi.fn() }));

import { storeSeedMissing } from './pkg-storage-client';
import { __resetCarryover, ensurePkgStorageCarryover } from './storage-carryover';

const seed = vi.mocked(storeSeedMissing);
const DONE = 'ikenga.pkgStorageCarryover.v1';

beforeEach(() => {
	localStorage.clear();
	__resetCarryover();
	seed.mockReset().mockResolvedValue(1);
	vi.spyOn(console, 'info').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('carrying saved package state over', () => {
	it('is through only once every package has its state', async () => {
		localStorage.setItem('ikenga-tasks-view', 'board');
		let arrived = () => {};
		seed.mockReturnValue(new Promise((ok) => (arrived = () => ok(1))));
		let through = false;
		const done = ensurePkgStorageCarryover().then(() => (through = true));
		// A second page opened meanwhile waits for the same run.
		const second = ensurePkgStorageCarryover();
		await new Promise((r) => setTimeout(r, 0));
		expect(through).toBe(false);
		expect(localStorage.getItem(DONE)).toBeNull();
		arrived();
		await Promise.all([done, second]);
		expect(seed).toHaveBeenCalledTimes(1);
		expect(seed).toHaveBeenCalledWith('com.ikenga.tasks', { 'ikenga-tasks-view': 'board' });
		expect(localStorage.getItem(DONE)).not.toBeNull();
	});

	it('tries again after a failure, and never fails the page', async () => {
		localStorage.setItem('ikenga-tasks-view', 'board');
		localStorage.setItem('studio:draft', 'my work');
		seed.mockImplementation(async (id) => {
			if (id === 'com.ikenga.studio') throw new Error('database is locked');
			return 1;
		});
		await expect(ensurePkgStorageCarryover()).resolves.toBeUndefined();
		expect(localStorage.getItem(DONE)).toBeNull();

		__resetCarryover();
		seed.mockResolvedValue(1);
		await ensurePkgStorageCarryover();
		expect(seed).toHaveBeenLastCalledWith('com.ikenga.studio', { 'studio:draft': 'my work' });
		expect(localStorage.getItem(DONE)).not.toBeNull();
	});
});
