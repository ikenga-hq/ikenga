import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ retry: vi.fn(), caps: ['files', 'sessions'] as string[] }));
vi.mock('@/lib/transport', async (o) => ({
	...(await o<object>()),
	isRemoteWebSession: () => true,
}));
vi.mock('@/lib/transport/pty-socket', () => ({ retryPtySocket: h.retry }));
vi.mock('@/lib/access/client', async (o) => ({
	...(await o<object>()),
	accessStatus: async () => ({
		tier: 't0',
		store: 'ok',
		principal: { principalId: 'p', username: 'ned', isAdmin: false },
		credential: { via: 'device', deviceId: 'd', tier: 'view' },
		caps: h.caps,
		adminStrength: false,
		publicUrl: null,
		sharingEnabled: false,
		share: null,
	}),
}));

import { connectionStateStore } from '@/lib/transport/connection-state';
import { LostConnection, ViewOnlyBar } from './terminal-link';

beforeEach(() => connectionStateStore.__reset());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

it('counts down, tries at once when asked, and goes when it is back', () => {
	vi.useFakeTimers();
	render(<LostConnection ptyId="p1" name="@docs" />);
	expect(screen.queryByRole('status')).toBeNull();
	act(() => connectionStateStore.socketDisconnected('p1', 3, 8000));
	const said = () => screen.getByRole('status').textContent;
	expect(said()).toContain(`Lost the connection to ${window.location.hostname}`);
	expect(said()).toContain('@docs keeps running there.');
	expect(said()).toContain('Trying again in 8 s.');
	act(() => void vi.advanceTimersByTime(3000));
	expect(said()).toContain('Trying again in 5 s.');
	fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
	expect(h.retry).toHaveBeenCalledWith('p1');
	// Another terminal's trouble isn't this one's.
	act(() => connectionStateStore.socketConnected('p1'));
	act(() => connectionStateStore.socketDisconnected('p2', 1, 1000));
	expect(screen.queryByRole('status')).toBeNull();
});

const bar = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ViewOnlyBar />
		</QueryClientProvider>
	);

it('says so where this device may only look, and nothing where it may type', async () => {
	bar();
	expect((await screen.findByRole('status')).textContent).toMatch(
		/^You can watch this session, but not type in it\. .+\.$/
	);
	cleanup();
	h.caps = ['files', 'sessions', 'dispatch'];
	const { container } = bar();
	await act(async () => {});
	expect(container.textContent).toBe('');
});
