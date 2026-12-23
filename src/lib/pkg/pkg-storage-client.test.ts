import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The browser backend of the storage client: the host page's own localStorage,
// one blob per (account, package), scoped to the signed-in principal.

vi.mock('@/lib/transport', () => ({ isBrowserHost: () => true }));

let principalId: string | null = 'alice';
vi.mock('@/lib/transport/t1-session', () => ({
	currentPrincipal: () => (principalId ? { principal_id: principalId, username: principalId } : null),
}));

// Desktop commands — never reached in browser mode, but imported by the module.
vi.mock('@/lib/tauri-cmd', () => ({
	pkgStorageReadAll: vi.fn(),
	pkgStorageSet: vi.fn(),
	pkgStorageRemove: vi.fn(),
	pkgStorageClear: vi.fn(),
	pkgStorageSeedMissing: vi.fn(),
}));

import {
	MAX_TOTAL_UNITS,
	safeSeedJson,
	storeClear,
	storeReadAll,
	storeRemove,
	storeSeedMissing,
	storeSet,
} from './pkg-storage-client';

const PKG = 'com.example.app';

beforeEach(() => {
	localStorage.clear();
	principalId = 'alice';
});
afterEach(() => localStorage.clear());

describe('browser storage backend', () => {
	it('round-trips a value and reads it back', async () => {
		await storeSet(PKG, 'view', 'inbox');
		expect(await storeReadAll(PKG)).toEqual({ view: 'inbox' });
	});

	it('keeps each account and package separate', async () => {
		await storeSet(PKG, 'view', 'alice-value');
		principalId = 'bob';
		expect(await storeReadAll(PKG)).toEqual({});
		await storeSet(PKG, 'view', 'bob-value');
		principalId = 'alice';
		expect(await storeReadAll(PKG)).toEqual({ view: 'alice-value' });
		expect(await storeReadAll('com.other.pkg')).toEqual({});
	});

	it('removes and clears only its own data', async () => {
		await storeSet(PKG, 'a', '1');
		await storeSet(PKG, 'b', '2');
		await storeRemove(PKG, 'a');
		expect(await storeReadAll(PKG)).toEqual({ b: '2' });
		await storeClear(PKG);
		expect(await storeReadAll(PKG)).toEqual({});
	});

	it('rejects a value over the per-value cap', async () => {
		await expect(storeSet(PKG, 'big', 'x'.repeat(MAX_TOTAL_UNITS + 1))).rejects.toThrow(/quota/i);
	});

	it('seeds only missing keys, never overwriting newer state', async () => {
		await storeSet(PKG, 'view', 'current');
		const taken = await storeSeedMissing(PKG, { view: 'old', theme: 'dark' });
		expect(taken).toBe(1);
		expect(await storeReadAll(PKG)).toEqual({ view: 'current', theme: 'dark' });
	});

	it('handles arbitrary key and value bytes without a delimiter clash', async () => {
		await storeSet(PKG, 'a.b:c/d', 'x.y:z');
		await storeSet(PKG, 'studio:draft:x', '</script>\u2028value');
		const all = await storeReadAll(PKG);
		expect(all['a.b:c/d']).toBe('x.y:z');
		expect(all['studio:draft:x']).toBe('</script>\u2028value');
	});
});

describe('safeSeedJson', () => {
	it('escapes characters that could end the script or break the string', () => {
		const s = safeSeedJson({ k: '</script><!--\u2028\u2029&<>' });
		expect(s).not.toContain('</script>');
		expect(s).not.toContain('\u2028');
		expect(s).not.toContain('\u2029');
		// and it parses back to the original value
		expect(JSON.parse(s)).toEqual({ k: '</script><!--\u2028\u2029&<>' });
	});
});
