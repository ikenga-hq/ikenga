import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ caps: ['files', 'sessions'] as string[] }));
vi.mock('@/lib/transport', async (o) => ({
	...(await o<object>()),
	isRemoteWebSession: () => true,
}));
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
import type { TerminalTab } from './session-store';
import { LostConnection, ViewOnlyBar } from './terminal-link';
import { OverNotice } from './terminal-over';

beforeEach(() => connectionStateStore.__reset());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

it('says what a lost connection means for this terminal, and leaves the rest to the line', () => {
	vi.useFakeTimers();
	render(<LostConnection ptyId="p1" name="@docs" />);
	act(() => connectionStateStore.socketDisconnected('p1', 1, 8000));
	act(() => void vi.advanceTimersByTime(1400));
	expect(screen.queryByRole('status')).toBeNull();
	act(() => void vi.advanceTimersByTime(200));
	expect(screen.getByRole('status').textContent).toBe(
		'Losing the connection doesn’t stop @docs. You can’t type here until it is back.'
	);
	expect(screen.queryByRole('button')).toBeNull();
	// Another terminal's trouble isn't this one's.
	act(() => connectionStateStore.socketConnected('p1'));
	act(() => connectionStateStore.socketDisconnected('p2', 1, 1000));
	act(() => void vi.advanceTimersByTime(5000));
	expect(screen.queryByRole('status')).toBeNull();
	// Nor one that isn't tried any more: the pane itself says that.
	act(() => connectionStateStore.socketDisconnected('p1', 11, 0));
	act(() => void vi.advanceTimersByTime(5000));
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

it('one that gave up may still run: a reload is offered before starting another', () => {
	const tab = {
		id: 't',
		title: 'claude',
		spec: { cwd: '/p', cmd: ['claude'], wrap: { engine: 'claude' } },
		ptyId: null,
		status: 'error',
		exitCode: null,
		createdAt: 1,
		owner: { kind: 'sidepane' },
	} as TerminalTab;
	render(
		<OverNotice over={{ kind: 'gone' }} tab={tab} name="@docs" resume={() => {}} fresh={() => {}} />
	);
	expect(screen.getByRole('alert').textContent).toContain('reloading brings it back');
	expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
		'Reload',
		'Resume @docs',
		'Start fresh',
	]);
});
