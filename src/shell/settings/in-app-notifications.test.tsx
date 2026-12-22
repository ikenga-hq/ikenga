import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ state: vi.fn(), mute: vi.fn(), unmute: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	notificationsMuteState: m.state,
	notificationsMuteKind: m.mute,
	notificationsUnmuteKind: m.unmute,
}));

import { MUTABLE_NOTIFICATION_KINDS } from '@/lib/queries/notifications';
import { InAppNotifications } from './in-app-notifications';

const show = () =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<InAppNotifications />
		</QueryClientProvider>
	);

beforeEach(() => {
	m.state.mockReset().mockResolvedValue({ muted: ['update'], mutable: [] });
	m.mute.mockReset().mockResolvedValue({ muted: ['update', 'invite'], mutable: [] });
	m.unmute.mockReset().mockResolvedValue({ muted: [], mutable: [] });
});
afterEach(cleanup);

it('has a switch for every kind that can be turned off, and none for the rest', async () => {
	show();
	const switches = await screen.findAllByRole('switch');
	expect(switches.map((s) => s.dataset.showKind).sort()).toEqual(
		[...MUTABLE_NOTIFICATION_KINDS].sort()
	);
	expect(screen.getByText('Always shown')).toBeTruthy();
	expect(screen.getByRole('switch', { name: 'Updates' }).getAttribute('aria-checked')).toBe(
		'false'
	);
	const invites = screen.getByRole('switch', { name: 'Invites' });
	// Saving reads the list again.
	m.state.mockResolvedValue({ muted: ['update', 'invite'], mutable: [] });
	fireEvent.click(invites);
	await waitFor(() => expect(invites.getAttribute('aria-checked')).toBe('false'));
	expect(m.mute).toHaveBeenCalledWith('invite');
});

it('says when it could not read or save, and shows no switches it is unsure of', async () => {
	m.state.mockRejectedValue(new Error('database is locked'));
	show();
	expect((await screen.findByRole('alert')).textContent).toContain('database is locked');
	expect(screen.queryByRole('switch')).toBeNull();
	cleanup();
	m.state.mockResolvedValue({ muted: [], mutable: [] });
	m.mute.mockRejectedValue(new Error('disk full'));
	show();
	fireEvent.click(await screen.findByRole('switch', { name: 'Updates' }));
	expect((await screen.findByRole('alert')).textContent).toContain('disk full');
	expect(screen.getByRole('switch', { name: 'Updates' }).getAttribute('aria-checked')).toBe('true');
});
