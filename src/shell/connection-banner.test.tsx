// The connection line: what it says in each state, and that it never says more
// than this browser knows.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const browser = vi.hoisted(() => ({ on: true }));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isBrowserHost: () => browser.on,
}));

import { connectionStateStore } from '@/lib/transport/connection-state';
import { ConnectionBanner, LONG_MS, wasRunning } from './connection-banner';

beforeEach(() => {
	vi.useFakeTimers();
	browser.on = true;
	connectionStateStore.__reset();
});
afterEach(() => {
	cleanup();
	connectionStateStore.__reset();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const line = () => screen.queryByTestId('connection-banner');
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const online = (on: boolean) => {
	vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(on);
	act(() => void window.dispatchEvent(new Event(on ? 'online' : 'offline')));
};

describe('ConnectionBanner', () => {
	it('is silent while connected, and for a blink', () => {
		render(<ConnectionBanner />);
		expect(line()).toBeNull();
		act(() => connectionStateStore.socketDisconnected('events', 1, 1000));
		pass(1000);
		expect(line()).toBeNull();
		act(() => connectionStateStore.socketConnected('events'));
		pass(5000);
		expect(line()).toBeNull();
	});

	it('counts what was running, and doesn’t say it still is', () => {
		expect(wasRunning({ activeTerminals: 0, activeAgentTurns: 0 })).toBe('');
		expect(wasRunning({ activeTerminals: 1, activeAgentTurns: 0 })).toBe('1 terminal was running.');
		expect(wasRunning({ activeTerminals: 2, activeAgentTurns: 1 })).toBe(
			'2 terminals and 1 agent were running.'
		);
	});

	it('reconnecting, then not reached for a minute; only the words are read out', () => {
		render(<ConnectionBanner />);
		act(() => {
			connectionStateStore.terminalOpened('t');
			connectionStateStore.socketDisconnected('t', 3, 8000);
		});
		pass(3000);
		expect(line()?.textContent).toMatch(
			/^Reconnecting\. 1 terminal was running\. Trying again in 5 s\./
		);
		expect(screen.getByRole('status').textContent).toBe('Reconnecting. 1 terminal was running.');
		act(() => connectionStateStore.socketDisconnected('t', 7, 16_000));
		pass(LONG_MS);
		expect(line()?.textContent).toMatch(
			/Couldn’t reach localhost\. It may be off or asleep\. This screen is from /
		);
	});

	it('Try now: one try at a time, however often it is pressed', () => {
		const retry = vi.fn(() => true);
		connectionStateStore.onRetryNow('events', retry);
		render(<ConnectionBanner />);
		retry.mockClear();
		pass(4000);
		act(() => connectionStateStore.socketDisconnected('events', 5, 16_000));
		pass(2000);
		for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
		expect(retry).toHaveBeenCalledTimes(1);
		expect(line()?.textContent).toContain('Trying again now.');
		pass(3100);
		fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
		expect(retry).toHaveBeenCalledTimes(2);
	});

	it('offline says so at once, and tries again when the network is back', () => {
		const retry = vi.fn(() => true);
		connectionStateStore.onRetryNow('events', retry);
		render(<ConnectionBanner />);
		retry.mockClear();
		pass(4000);
		online(false);
		expect(line()?.textContent).toMatch(/^You’re offline\./);
		expect(screen.queryByRole('button')).toBeNull();
		online(true);
		expect(line()).toBeNull();
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it('the desktop app doesn’t need a network', () => {
		browser.on = false;
		render(<ConnectionBanner />);
		online(false);
		expect(line()).toBeNull();
	});

	it('in the desktop app it names the part that keeps terminals, never an address', () => {
		browser.on = false;
		const retry = vi.fn(() => true);
		render(<ConnectionBanner />);
		connectionStateStore.onRetryNow('t', retry);
		act(() => {
			connectionStateStore.terminalOpened('t');
			connectionStateStore.socketDisconnected('t', 3, 8000);
		});
		pass(3000);
		expect(line()?.textContent).toMatch(
			/^Reconnecting to your terminals\. 1 terminal was running\. Trying again in 5 s\.Try now/
		);
		act(() => connectionStateStore.socketDisconnected('t', 7, 90_000));
		pass(LONG_MS);
		expect(line()?.textContent).toMatch(
			/^Couldn’t reach the part of Ikenga that keeps terminals running in the background\. What your terminals show is from .* Trying again in \d+ s\./
		);
		expect(line()?.textContent).not.toMatch(/localhost|asleep|\boff\b/);
		retry.mockClear();
		fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it('4403 says the access changed; 4401 leaves it to the sign-in page', () => {
		render(<ConnectionBanner />);
		act(() => connectionStateStore.accessLost('caps_changed'));
		expect(line()?.getAttribute('data-state')).toBe('connection-access-changed');
		act(() => connectionStateStore.socketConnected('t'));
		expect(line()).toBeNull();
		act(() => connectionStateStore.accessLost('revoked', 'device_revoked'));
		expect(line()).toBeNull();
	});
});
