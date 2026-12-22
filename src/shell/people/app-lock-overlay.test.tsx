// The lock screen: what it hides, what it says, and what it never shows.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppLockStatus } from '@/lib/tauri-cmd';

const mocks = vi.hoisted(() => ({
	appLockStatus: vi.fn(),
	appLockTouch: vi.fn(),
	appLockUnlock: vi.fn(),
	appLockUnlockBiometric: vi.fn(),
	onAppLockChanged: vi.fn(),
}));

vi.mock('@/lib/tauri-cmd', () => mocks);

import { AppLockOverlay } from './app-lock-overlay';
import { resetAppLockSyncForTests, useAppLockStore } from './app-lock-store';

function status(over: Partial<AppLockStatus> = {}): AppLockStatus {
	return {
		locked: true,
		reason: 'idle',
		lockedAtMs: 1,
		idleEnabled: true,
		idleMinutes: 15,
		method: 'pin',
		secretSet: true,
		biometric: { kind: 'none', label: '', available: false, reason: 'no prompt' },
		retryInMs: null,
		attemptsLeft: 3,
		host: 'ned-desktop',
		os: 'Linux 6.8.0',
		configPath: '/home/ned/.local/share/app.ikenga/app-lock.json',
		...over,
	};
}

let root: HTMLDivElement;

beforeEach(() => {
	resetAppLockSyncForTests();
	mocks.onAppLockChanged.mockResolvedValue(() => {});
	mocks.appLockTouch.mockResolvedValue(undefined);
	root = document.createElement('div');
	root.id = 'root';
	document.body.appendChild(root);
});

afterEach(() => {
	cleanup();
	root.remove();
	vi.clearAllMocks();
});

describe('AppLockOverlay', () => {
	it('renders nothing while unlocked', async () => {
		mocks.appLockStatus.mockResolvedValue(status({ locked: false, reason: null }));
		render(<AppLockOverlay />, { container: root });
		await waitFor(() => expect(mocks.appLockStatus).toHaveBeenCalled());
		expect(document.querySelector('[data-state="locked"]')).toBeNull();
		expect(root.hasAttribute('inert')).toBe(false);
	});

	it('covers the app with the data-state="locked" root and makes the app inert', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		render(<AppLockOverlay />, { container: root });
		const lock = await waitFor(() => {
			const el = document.querySelector('[data-state="locked"]');
			expect(el).not.toBeNull();
			return el as HTMLElement;
		});
		expect(root.contains(lock)).toBe(false);
		expect(root.hasAttribute('inert')).toBe(true);
		expect(screen.getByText('ned-desktop, after 15 minutes away')).toBeTruthy();
		// The recovery path lives in Profile › App lock, never on the lock itself.
		expect(screen.queryByText(/app-lock\.json/)).toBeNull();
	});

	it('shows the wrong-PIN line and stays locked', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		mocks.appLockUnlock.mockResolvedValue({
			ok: false,
			error: 'Wrong PIN. Two attempts left before a 30 s wait.',
			status: status({ attemptsLeft: 2 }),
		});
		render(<AppLockOverlay />, { container: root });
		const input = await screen.findByLabelText('PIN or passphrase');
		fireEvent.change(input, { target: { value: '0000' } });
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
		});
		expect(mocks.appLockUnlock).toHaveBeenCalledWith('0000');
		expect(
			await screen.findByText('That’s not the code. 2 more tries before you have to wait.')
		).toBeTruthy();
		expect(document.querySelector('[data-state="locked"]')).not.toBeNull();
	});

	it('unlocks with the right PIN and gives the app back', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		mocks.appLockUnlock.mockResolvedValue({
			ok: true,
			error: null,
			status: status({ locked: false, reason: null }),
		});
		render(<AppLockOverlay />, { container: root });
		const input = await screen.findByLabelText('PIN or passphrase');
		fireEvent.change(input, { target: { value: '1234' } });
		await act(async () => {
			fireEvent.submit(input.closest('form') as HTMLFormElement);
		});
		await waitFor(() => expect(document.querySelector('[data-state="locked"]')).toBeNull());
		expect(root.hasAttribute('inert')).toBe(false);
	});

	it('drops keys aimed outside the lock', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		render(<AppLockOverlay />, { container: root });
		await screen.findByLabelText('PIN or passphrase');
		const outside = document.createElement('button');
		root.appendChild(outside);
		const seen = vi.fn();
		window.addEventListener('keydown', seen);
		fireEvent.keyDown(outside, { key: 'k', metaKey: true });
		window.removeEventListener('keydown', seen);
		expect(seen).not.toHaveBeenCalled();
	});

	it('during a wait the field keeps focus, Unlock does nothing, and it is read out once', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		mocks.appLockUnlock.mockResolvedValue({
			ok: false,
			error: 'Wrong PIN. Wait 30 s before trying again.',
			status: status({ retryInMs: 30_000 }),
		});
		render(<AppLockOverlay />, { container: root });
		const input = await screen.findByLabelText('PIN or passphrase');
		fireEvent.change(input, { target: { value: '0000' } });
		await act(async () => {
			fireEvent.submit(input.closest('form') as HTMLFormElement);
		});
		expect(screen.getByRole('alert').textContent).toBe(
			'That’s not the code. Try again in 30 seconds.'
		);
		expect(document.activeElement).toBe(input);
		expect((input as HTMLInputElement).readOnly).toBe(true);
		fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
		expect(mocks.appLockUnlock).toHaveBeenCalledTimes(1);
	});

	it('"Forgot your code?" opens in place, gives no steps, and goes back', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		render(<AppLockOverlay />, { container: root });
		fireEvent.click(await screen.findByRole('button', { name: 'Forgot your code?' }));
		expect(screen.getByRole('dialog', { name: 'Forgot your code?' })).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back' }));
		expect(document.body.textContent).not.toMatch(/app-lock\.json|[Dd]elete|[Qq]uit/);
		expect(screen.queryByRole('link')).toBeNull();
		fireEvent.keyDown(screen.getByRole('button', { name: 'Back' }), { key: 'Escape' });
		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Forgot your code?' }))
		);
		expect(document.querySelector('[data-state="locked"]')).not.toBeNull();
	});

	it('hides everything beside the app too, and gives each back what it had', async () => {
		const open = document.body.appendChild(document.createElement('div'));
		const already = document.body.appendChild(document.createElement('div'));
		already.setAttribute('inert', '');
		mocks.appLockStatus.mockResolvedValue(status());
		render(<AppLockOverlay />, { container: root });
		await screen.findByLabelText('PIN or passphrase');
		const later = document.body.appendChild(document.createElement('div'));
		await waitFor(() => expect(later.hasAttribute('inert')).toBe(true));
		expect(open.hasAttribute('inert')).toBe(true);
		expect(document.querySelector('[data-app-lock]')?.hasAttribute('inert')).toBe(false);
		act(() => useAppLockStore.getState().setStatus(status({ locked: false, reason: null })));
		expect([root, open, already, later].map((el) => el.hasAttribute('inert'))).toEqual([
			false,
			false,
			true,
			false,
		]);
		for (const el of [open, already, later]) el.remove();
	});

	it('offers the system’s own unlock only where it works', async () => {
		const hello = { kind: 'windows-hello' as const, label: 'Windows Hello', reason: '' };
		mocks.appLockStatus.mockResolvedValue(status({ biometric: { ...hello, available: false } }));
		render(<AppLockOverlay />, { container: root });
		await screen.findByLabelText('PIN or passphrase');
		expect(screen.queryByRole('button', { name: /Windows Hello/ })).toBeNull();
		act(() =>
			useAppLockStore
				.getState()
				.setStatus(status({ method: 'os', biometric: { ...hello, available: true } }))
		);
		expect(screen.getByRole('button', { name: 'Use Windows Hello' })).toBeTruthy();
	});

	it('follows the store: an unlock from another window removes it', async () => {
		mocks.appLockStatus.mockResolvedValue(status());
		render(<AppLockOverlay />, { container: root });
		await screen.findByLabelText('PIN or passphrase');
		act(() => useAppLockStore.getState().setStatus(status({ locked: false, reason: null })));
		expect(document.querySelector('[data-state="locked"]')).toBeNull();
	});
});
