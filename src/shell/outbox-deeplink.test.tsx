// The Outbox page says where its package stands, and never "not installed"
// when it only couldn't find out.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ remote: false, status: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => m.remote,
	pkgKernelStatus: m.status,
}));

import { usePaneStore } from '@/lib/panes/pane-store';
import { OutboundDeepLink } from './outbox-deeplink';

const ID = 'com.ikenga.outbound';
const kernel = (enabled: boolean | null, paths: string[] = []) => ({
	installed: enabled === null ? [] : [{ id: ID, enabled }],
	registries: { ui_routes: { entries: paths.map((path) => ({ pkg_id: ID, path })) } },
	api_version: 5,
});
const go = vi.fn();
function mount() {
	const client = new QueryClient();
	render(
		<QueryClientProvider client={client}>
			<OutboundDeepLink view="approvals" title="Outbox" />
		</QueryClientProvider>
	);
}
beforeEach(() => {
	m.remote = false;
	m.status.mockReset();
	go.mockReset();
	usePaneStore.setState({ navigateFocused: go });
});
afterEach(cleanup);

it('a failed read says so and can be tried again', async () => {
	m.status.mockRejectedValueOnce(new Error('kernel is busy'));
	mount();
	expect(await screen.findByText('Couldn’t read whether the Outbox is installed')).toBeTruthy();
	expect(screen.getByText(/kernel is busy/)).toBeTruthy();
	expect(screen.queryByText(/isn’t installed/)).toBeNull();
	m.status.mockResolvedValue(kernel(true, ['/', '/approvals']));
	await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
	await waitFor(() => expect(go).toHaveBeenCalledWith(`/pkg/${ID}/approvals`));
});

it('while it looks, it claims nothing', () => {
	m.status.mockReturnValue(new Promise(() => {}));
	mount();
	expect(screen.getByText('Reading the Outbox…')).toBeTruthy();
	expect(screen.queryByText(/installed/)).toBeNull();
});

it.each([
	[null, 'The Outbox isn’t installed', '/ngwa/store'],
	[false, 'The Outbox is turned off', '/ngwa/installed'],
	[true, 'The Outbox is installed, but it isn’t running', '/ngwa/installed'],
] as const)('installed and enabled: %s', async (enabled, title, path) => {
	m.status.mockResolvedValue(kernel(enabled));
	mount();
	expect(await screen.findByText(title)).toBeTruthy();
	await userEvent.click(screen.getByRole('button'));
	expect(go).toHaveBeenCalledWith(path);
});

it('opens the package’s first page when it has no such one', async () => {
	m.status.mockResolvedValue(kernel(true, ['/']));
	mount();
	await waitFor(() => expect(go).toHaveBeenCalledWith(`/pkg/${ID}/`));
});

it('on a server the viewer can’t install it, so there is no button', async () => {
	m.remote = true;
	m.status.mockResolvedValue(kernel(null));
	mount();
	expect(await screen.findByText('The Outbox isn’t installed on this server')).toBeTruthy();
	expect(screen.queryByRole('button')).toBeNull();
});
