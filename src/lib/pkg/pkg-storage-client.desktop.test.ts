import { expect, it, vi } from 'vitest';

vi.mock('@/lib/transport', () => ({ isBrowserHost: () => false }));
vi.mock('@/lib/tauri-cmd', () => ({
	pkgStorageReadAll: vi.fn(),
	pkgStorageSet: vi.fn(),
	pkgStorageRemove: vi.fn(),
	pkgStorageClear: vi.fn(),
	pkgStorageSeedMissing: vi.fn(),
}));

import { pkgStorageSet } from '@/lib/tauri-cmd';
import { storeSet } from './pkg-storage-client';

it('writes one package’s changes in the order they were made, also after a failure', async () => {
	const stored: string[] = [];
	// The first is slow, the second fails: the third must still come last.
	const delays: Record<string, number> = { a: 20, b: 5, c: 0 };
	vi.mocked(pkgStorageSet).mockImplementation(async (_pkg, _key, value) => {
		await new Promise((r) => setTimeout(r, delays[value]));
		if (value === 'b') throw new Error('busy');
		stored.push(value);
	});
	const all = await Promise.allSettled(['a', 'b', 'c'].map((v) => storeSet('com.x', 'draft', v)));
	expect(all.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
	expect(stored).toEqual(['a', 'c']);
});
