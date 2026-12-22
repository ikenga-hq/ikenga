// Turning the lock on, changing it and taking it off: what is said when it
// didn't work, and the steps for a forgotten code.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	appLockStatus: vi.fn(),
	appLockTouch: vi.fn(async () => {}),
	appLockLock: vi.fn(),
	appLockConfigure: vi.fn(),
	appLockSetSecret: vi.fn(),
	appLockClearSecret: vi.fn(),
	onAppLockChanged: vi.fn(async () => () => {}),
	copyText: vi.fn(async (_: string) => true),
}));
vi.mock('@/lib/tauri-cmd', () => mocks);
vi.mock('@/lib/clipboard', () => ({ copyText: mocks.copyText }));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isBrowserHost: () => browser,
}));

import type { AppLockStatus } from '@/lib/tauri-cmd';

import { AppLockBlock } from './app-lock-settings';
import { resetAppLockSyncForTests } from './app-lock-store';

let browser = false;
const PATH = '/data/app.ikenga/app-lock.json';
const status = (over: Partial<AppLockStatus> = {}): AppLockStatus => ({
	locked: false,
	reason: null,
	lockedAtMs: null,
	idleEnabled: true,
	idleMinutes: 15,
	method: 'pin',
	secretSet: true,
	biometric: { kind: 'none', label: '', available: false, reason: '' },
	retryInMs: null,
	attemptsLeft: 3,
	host: 'atelier',
	os: 'macOS',
	configPath: PATH,
	...over,
});
const off = () => status({ secretSet: false, idleEnabled: false });

vi.stubGlobal(
	'ResizeObserver',
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
);
beforeEach(() => {
	browser = false;
	resetAppLockSyncForTests();
	mocks.appLockStatus.mockResolvedValue(status());
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const type = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('turning the lock on', () => {
	const open = async () => {
		mocks.appLockStatus.mockResolvedValue(off());
		render(<AppLockBlock />);
		fireEvent.click(await screen.findByRole('button', { name: 'Turn on…' }));
		return screen.findByRole('dialog', { name: 'Turn on app lock' });
	};

	it('needs the same code twice, then sets it', async () => {
		const dialog = await open();
		type('PIN or passphrase', '2468');
		type('Type it again', '2469');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
		expect(screen.getByRole('alert').textContent).toMatch(/These don’t match/);
		expect(document.activeElement).toBe(screen.getByLabelText('Type it again'));
		expect(mocks.appLockSetSecret).not.toHaveBeenCalled();
		type('Type it again', '2468');
		mocks.appLockSetSecret.mockResolvedValue(status({ idleEnabled: false }));
		fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
		await waitFor(() => expect(mocks.appLockSetSecret).toHaveBeenCalledWith('2468', null));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(screen.getByText('On')).toBeTruthy();
		expect(screen.getByText(/Locks only when you choose Lock now/)).toBeTruthy();
	});

	it('a failure says the lock isn’t on', async () => {
		const dialog = await open();
		type('PIN or passphrase', '2468');
		type('Type it again', '2468');
		mocks.appLockSetSecret.mockRejectedValue(new Error('No space left.'));
		fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
		expect((await screen.findByRole('alert')).textContent).toBe(
			'The lock isn’t on. No space left.'
		);
	});

	it('copies the steps, never the code', async () => {
		const dialog = await open();
		type('PIN or passphrase', '2468');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Copy the steps' }));
		expect(await within(dialog).findByRole('button', { name: 'Steps copied' })).toBeTruthy();
		const copied = mocks.copyText.mock.calls[0]![0];
		expect(copied).toContain(`Delete this file: ${PATH}`);
		expect(copied).toContain('docs/forgotten-app-lock.md');
		expect(copied).not.toContain('2468');
	});
});

describe('changing and removing the code', () => {
	it('a wrong current code is said so, and the lock stays on', async () => {
		render(<AppLockBlock />);
		fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
		const dialog = await screen.findByRole('dialog', { name: /turn off app lock/ });
		type('Current code', '1111');
		mocks.appLockClearSecret.mockRejectedValue(
			new Error('Wrong PIN. Two attempts left before a 30 s wait.')
		);
		fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
		expect((await screen.findByRole('alert')).textContent).toBe(
			'That’s not your current code. 2 more tries before you have to wait. The lock is still on.'
		);
		mocks.appLockClearSecret.mockRejectedValue(
			new Error('Wrong PIN. Wait 5 min before trying again.')
		);
		type('Current code', '1112');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
		await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Wait 5 min before/));
	});

	it('sends the current code with the new one', async () => {
		render(<AppLockBlock />);
		fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
		type('Current code', '1111');
		type('New PIN or passphrase', '2468');
		type('Type it again', '2468');
		mocks.appLockSetSecret.mockResolvedValue(status());
		fireEvent.click(screen.getByRole('button', { name: 'Change code' }));
		await waitFor(() => expect(mocks.appLockSetSecret).toHaveBeenCalledWith('2468', '1111'));
	});
});

describe('the rows', () => {
	it('a bad number of minutes goes back to the one in use', async () => {
		render(<AppLockBlock />);
		const field = (await screen.findByLabelText('minutes')) as HTMLInputElement;
		fireEvent.change(field, { target: { value: '0' } });
		fireEvent.blur(field);
		expect(screen.getByRole('alert').textContent).toMatch(/It’s still 15/);
		expect(field.value).toBe('15');
		expect(mocks.appLockConfigure).not.toHaveBeenCalled();
	});

	it('says who the lock is for, here and on a server', async () => {
		render(<AppLockBlock />);
		const here = (await screen.findByText(/walks up to this computer/)).textContent;
		for (const words of [
			'programs that run on it',
			'aren’t encrypted',
			'paired phone keeps',
			'Notifications still show their text while Ikenga is locked',
		]) {
			expect(here).toContain(words);
		}
		cleanup();
		browser = true;
		render(<AppLockBlock />);
		const there = (await screen.findByText(/locked in every browser/)).textContent;
		expect(there).not.toContain('paired phone keeps');
		// There a push has no text to show, and terminal output is held.
		expect(there).not.toContain('Notifications');
		expect(screen.getByText(/can take the lock off/)).toBeTruthy();
	});

	it('an unread state is never shown as off', async () => {
		mocks.appLockStatus.mockRejectedValue(new Error('no'));
		render(<AppLockBlock />);
		expect(await screen.findByText('App lock isn’t available here')).toBeTruthy();
		expect(screen.queryByText('Off')).toBeNull();
	});
});
