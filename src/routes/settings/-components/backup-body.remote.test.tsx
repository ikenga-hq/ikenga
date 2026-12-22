// Gap audit rank 18 — backup export / restore are unserved by the daemon. A
// browser session reads "Not available on this server yet" for those two
// controls and keeps the served local-backups list.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	remote: false,
	backupList: vi.fn(async () => [] as unknown[]),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => h.remote,
	backupList: h.backupList,
}));
vi.mock('@/shell/backup/restore-wizard', () => ({ RestoreWizard: () => null }));

import { BackupSectionBody } from './backup-body';

function renderBody() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<BackupSectionBody />
		</QueryClientProvider>
	);
}

afterEach(() => {
	cleanup();
	h.remote = false;
	h.backupList.mockClear();
});

describe('BackupSectionBody (gap rank 18)', () => {
	it('replaces the controls with the honest reason in a remote session', () => {
		h.remote = true;
		renderBody();
		expect(screen.getByTestId('backup-unavailable').textContent).toContain(
			'Not available on this server yet'
		);
		expect(screen.queryByRole('button', { name: /Back up/ })).toBeNull();
		expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
	});

	it('keeps the served list in a remote session', async () => {
		h.remote = true;
		renderBody();
		expect(screen.getByText('Backups')).toBeTruthy();
		await waitFor(() => expect(h.backupList).toHaveBeenCalled());
	});

	it('offers both on the desktop', () => {
		renderBody();
		expect(screen.getByRole('button', { name: /Back up/ })).toBeTruthy();
		expect(screen.getByRole('button', { name: /Restore/ })).toBeTruthy();
	});
});

describe('the list of backups', () => {
	const backup = (path: string, created_at: string, more = {}) => ({
		path,
		created_at,
		size_bytes: 412 * 1024 * 1024,
		schema_version: 1,
		has_secrets: true,
		pkg_count: 11,
		path_mode: 'raw',
		...more,
	});

	it('a list that couldn’t be read never says there are none', async () => {
		h.backupList.mockRejectedValue(new Error('permission denied'));
		renderBody();
		expect((await screen.findByRole('alert')).textContent).toMatch(
			/Couldn’t list your backups.*permission denied/
		);
		expect(screen.queryByText('No backups yet')).toBeNull();
		h.backupList.mockResolvedValue([]);
		screen.getByRole('button', { name: 'Try again' }).click();
		expect(await screen.findByText('No backups yet')).toBeTruthy();
	});

	it('puts the newest first and says which file can’t be read', async () => {
		h.backupList.mockResolvedValue([
			backup('/b/broken.ikbak', ''),
			backup('/b/old.ikbak', '2026-12-02T09:12:00Z', { has_secrets: false }),
			backup('/b/new.ikbak', '2026-12-19T18:04:00Z'),
		]);
		renderBody();
		await screen.findByText('/b/new.ikbak');
		const text = document.body.textContent ?? '';
		expect(text.indexOf('/b/new.ikbak')).toBeLessThan(text.indexOf('/b/old.ikbak'));
		expect(text).toContain('412.0 MB, with secrets, 11 packages');
		expect(text).toMatch(/broken\.ikbakCouldn’t read this file/);
		expect(document.querySelector('[data-last-backup]')?.textContent).toMatch(/19/);
	});
});
