import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	size: vi.fn(),
	links: vi.fn(),
	scan: vi.fn(),
	remove: vi.fn(),
	copies: vi.fn(),
	deleteLeft: vi.fn(),
	list: vi.fn(),
	deleteSome: vi.fn(),
	confirm: vi.fn(async () => true),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	dataHealthDbSize: h.size,
	dataHealthScan: h.links,
	pkgHealthScan: h.scan,
	pkgHealthRemove: h.remove,
	changesCopiesEverywhere: h.copies,
	changesDeleteLeftCopies: h.deleteLeft,
	changesCopies: h.list,
	changesDeleteCopies: h.deleteSome,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: h.confirm }));
vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

import { DataHealthSection, databaseText } from './data-health';

const issue = (id: string, kind: string) => ({
	id,
	install_path: '',
	enabled: false,
	issue: { kind, table: 'pkg_settings' },
	detail: '',
});
const mount = () =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<DataHealthSection />
		</QueryClientProvider>
	);

beforeEach(() => {
	h.size.mockResolvedValue({
		db_path: '/d/ikenga.db',
		db_bytes: 2048,
		wal_bytes: 0,
		shm_bytes: null,
	});
	h.copies.mockResolvedValue([]);
	h.links.mockResolvedValue([]);
	h.scan.mockResolvedValue([]);
	h.remove.mockReset().mockResolvedValue({ removed_rows: 1, retired: [] });
	h.confirm.mockClear();
});
afterEach(cleanup);

describe('saved copies', () => {
	const here = { root: '/p/shop', gone: false, copies: 2, bytes: 2048 };
	const gone = { root: '/p/old', gone: true, copies: 1, bytes: 1024 };

	const days = { keepDays: 60 };

	it('counts every folder’s, says when they go, and deletes those whose folder is gone', async () => {
		h.copies.mockResolvedValue([
			{ ...here, ...days },
			{ ...gone, ...days },
		]);
		mount();
		expect(
			await screen.findByText('3 saved copies, 3 KB. They are deleted by themselves after 60 days.')
		).toBeTruthy();
		h.confirm.mockResolvedValueOnce(false);
		const button = screen.getByRole('button', { name: 'Delete the saved copies from /p/old' });
		await userEvent.click(button);
		expect(h.deleteLeft).not.toHaveBeenCalled();
		h.deleteLeft.mockImplementation(async () => h.copies.mockResolvedValue([here]));
		await userEvent.click(button);
		expect(h.confirm).toHaveBeenLastCalledWith(
			expect.stringContaining('can’t be undone'),
			expect.objectContaining({ title: 'Delete its 1 saved copy?' })
		);
		await waitFor(() => expect(h.deleteLeft).toHaveBeenCalledWith('/p/old'));
		// An older host doesn't say when.
		expect(await screen.findByText('2 saved copies, 2 KB.')).toBeTruthy();
	});

	it('shows a folder’s copies, and deletes one or all of them', async () => {
		h.copies.mockResolvedValue([here]);
		const row = (id: string, file: string) => ({ id, at: Date.now(), files: [file], bytes: 9 });
		h.list.mockResolvedValue([row('c1', 'src/a.ts'), row('c2', 'b.ts')]);
		h.deleteSome.mockResolvedValue([]);
		mount();
		await userEvent.click(
			await screen.findByRole('button', { name: 'Show the saved copies from /p/shop' })
		);
		await userEvent.click(
			await screen.findByRole('button', { name: 'Delete the copy of src/a.ts' })
		);
		await waitFor(() => expect(h.deleteSome).toHaveBeenLastCalledWith('/p/shop', ['c1']));
		await userEvent.click(
			screen.getByRole('button', { name: 'Delete the saved copies from /p/shop' })
		);
		await waitFor(() => expect(h.deleteSome).toHaveBeenLastCalledWith('/p/shop', ['c1', 'c2']));
	});
});

describe('data health', () => {
	it('a missing database is said, not shown as zero', () => {
		expect(databaseText({ db_bytes: null, wal_bytes: null })).toBe('There’s no database file yet.');
		expect(databaseText({ db_bytes: 2048, wal_bytes: 1024 })).toBe(
			'2.0 KB, plus 1.0 KB of recent changes'
		);
	});

	it('clears what removed packages left, and nothing else', async () => {
		h.scan.mockResolvedValue([
			issue('com.x.gone', 'orphan_row'),
			issue('com.x.gone', 'orphan_row'),
			issue('com.x.broken', 'manifest_missing'),
		]);
		mount();
		expect(await screen.findByText('2 records from com.x.gone')).toBeTruthy();
		h.scan.mockResolvedValue([issue('com.x.broken', 'manifest_missing')]);
		await userEvent.click(screen.getByRole('button', { name: 'Clear…' }));
		expect(h.confirm).toHaveBeenCalledOnce();
		await waitFor(() => expect(screen.getByText('Nothing left behind.')).toBeTruthy());
		expect(h.remove.mock.calls).toEqual([['com.x.gone']]);
	});

	it('a failed check says so on its own row', async () => {
		h.scan.mockRejectedValue(new Error('locked'));
		mount();
		expect(await screen.findByText('Couldn’t check: locked')).toBeTruthy();
		expect(screen.queryByText('Nothing left behind.')).toBeNull();
		expect(await screen.findByText('None.')).toBeTruthy();
	});

	it('a server that keeps no install records says it didn’t check', async () => {
		h.scan.mockResolvedValue([issue('', 'records_unavailable')]);
		mount();
		expect(await screen.findByText('Not checked here.')).toBeTruthy();
	});
});
