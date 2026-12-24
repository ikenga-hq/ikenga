// Gap audit rank 8 (UI half): in a browser session the local-viewer-server menu
// rows are not offered; on the desktop they are.

import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ remote: false }));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => h.remote,
}));

import type { ResolvedMenuRow } from '@/shell/menu/resolve';
import { dropRemoteHiddenRows } from './remote-menu-rows';

afterEach(() => {
	h.remote = false;
});

describe('dropRemoteHiddenRows (gap rank 8)', () => {
	const item = (id: string) => ({ kind: 'item', id }) as unknown as ResolvedMenuRow;
	const sep = { kind: 'separator' } as ResolvedMenuRow;
	const rows = [
		item('pane.back'),
		sep,
		item('viewer.open-in-browser'),
		item('viewer.copy-url'),
		sep,
		item('pane.close'),
	];

	it('hides Open in browser / Copy viewer URL and the separator they strand', () => {
		h.remote = true;
		const ids = dropRemoteHiddenRows(rows).map((r) => (r.kind === 'item' ? r.id : '—'));
		expect(ids).toEqual(['pane.back', '—', 'pane.close']);
	});

	it('leaves the desktop menu untouched', () => {
		expect(dropRemoteHiddenRows(rows)).toBe(rows);
	});
});
