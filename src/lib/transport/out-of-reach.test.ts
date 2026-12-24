import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ browser: true }));
vi.mock('.', () => ({ isBrowserHost: () => h.browser }));

import { connectionStateStore } from './connection-state';
import { isOutOfReach, useReach } from './out-of-reach';

const online = (is: boolean) => {
	vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(is);
	window.dispatchEvent(new Event(is ? 'online' : 'offline'));
};

beforeEach(() => {
	vi.useFakeTimers({ now: 1_000_000 });
	h.browser = true;
});
afterEach(() => {
	online(true);
	connectionStateStore.__reset();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it('the server is out of reach once the drop lasts, since it began, until it is back', () => {
	connectionStateStore.socketDisconnected('events', 1, 1000);
	expect(isOutOfReach()).toBe(false);
	vi.advanceTimersByTime(1_000);
	connectionStateStore.socketDisconnected('events', 2, 2000);
	expect(isOutOfReach()).toBe(false);
	vi.advanceTimersByTime(600);
	expect(useReach.getState().since).toBe(1_000_000);
	connectionStateStore.socketConnected('events');
	expect(isOutOfReach()).toBe(false);
});

it('a hiccup, and one terminal that is gone, switch nothing off', () => {
	connectionStateStore.socketDisconnected('events', 1, 1000);
	vi.advanceTimersByTime(500);
	connectionStateStore.socketConnected('events');
	connectionStateStore.socketDisconnected('pty-1', 1, 1000);
	vi.advanceTimersByTime(60_000);
	expect(isOutOfReach()).toBe(false);
});

it('this device being offline is the same', () => {
	online(false);
	vi.advanceTimersByTime(2_000);
	expect(useReach.getState().since).toBe(1_000_000);
	online(true);
	expect(isOutOfReach()).toBe(false);
});

it('never in the desktop app: its files are its own', () => {
	h.browser = false;
	online(false);
	connectionStateStore.socketDisconnected('events', 1, 1000);
	vi.advanceTimersByTime(60_000);
	expect(isOutOfReach()).toBe(false);
});
