// The device page: what it may say when a list or a removal didn't work, and
// the two changes that could shut somebody out.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessDevicesList: vi.fn(),
	accessDeviceRevoke: vi.fn(),
	accessDeviceSetTier: vi.fn(),
	accessRoutingGet: vi.fn(),
	ptyDaemonInfo: vi.fn(),
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	ptyDaemonInfo: mocks.ptyDaemonInfo,
	isRemoteWebSession: () => false,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { AccessStatus, DeviceView } from '@/lib/access/client';

import { DevicesTab } from './devices';

const host: DeviceView = {
	deviceId: 'h',
	kind: 'host',
	name: 'atelier',
	platform: 'macos',
	tier: 'full',
	pairedAt: 1,
	lastSeenAt: null,
	lastSeenAddr: null,
	liveSockets: 5,
	thisDevice: true,
};
const phone: DeviceView = {
	...host,
	deviceId: 'p',
	kind: 'paired',
	name: 'Phone',
	platform: 'ios',
	tier: 'approve',
	lastSeenAt: Date.now() - 120_000,
	liveSockets: 1,
	thisDevice: false,
};
const status = (over: Partial<AccessStatus> = {}): AccessStatus => ({
	tier: 't0',
	store: 'ok',
	principal: { principalId: 'me', username: 'ada', isAdmin: false },
	credential: { via: 'operator', deviceId: 'h', tier: 'full' },
	caps: [],
	adminStrength: true,
	publicUrl: null,
	sharingEnabled: false,
	share: null,
	...over,
});

beforeEach(() => {
	mocks.accessStatus.mockResolvedValue(status());
	mocks.accessDevicesList.mockResolvedValue([host, phone]);
	mocks.accessRoutingGet.mockResolvedValue({ mode: 'any_approve', deviceId: null });
	mocks.ptyDaemonInfo.mockResolvedValue(null);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const removeDialog = async () => {
	fireEvent.click(await screen.findByRole('button', { name: 'Remove Phone' }));
	return screen.findByRole('dialog', { name: 'Remove Phone?' });
};

describe('the device list', () => {
	it('names each level in words, and counts connections', async () => {
		render(<DevicesTab />);
		const row = await screen.findByRole('row', { name: /Phone/ });
		expect(row.textContent).toContain('Watch, instruct and answer');
		expect(row.textContent).toContain('2 minutes ago');
		expect(row.textContent).toContain('1 connection');
		expect(screen.getByRole('row', { name: /atelier/ }).textContent).toContain('Fixed');
		expect(screen.getByText('This computer and Phone.')).toBeTruthy();
	});

	it('a failed read is never "no devices"', async () => {
		mocks.accessDevicesList.mockRejectedValue(new Error('store_unavailable: none'));
		render(<DevicesTab />);
		expect(await screen.findByText('Couldn’t load your devices')).toBeTruthy();
		expect(screen.queryByText('No other devices')).toBeNull();
		expect(
			(screen.getByRole('button', { name: 'Pair a device' }) as HTMLButtonElement).disabled
		).toBe(true);
	});

	it('a later failure keeps the list, says how old it is, and locks it', async () => {
		render(<DevicesTab />);
		await screen.findByRole('row', { name: /Phone/ });
		mocks.accessDevicesList.mockRejectedValue(new Error('Failed to fetch'));
		mocks.accessDeviceRevoke.mockResolvedValue({});
		// Any change reads the list again.
		mocks.accessDeviceSetTier.mockResolvedValue({});
		const dialog = await removeDialog();
		mocks.accessDeviceRevoke.mockRejectedValueOnce(new Error('forbidden: no'));
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect(await screen.findByText(/This list is from .* and can’t be changed now/)).toBeTruthy();
		expect(screen.getByText('Phone')).toBeTruthy();
	});

	it('a device below full control isn’t told there are no others', async () => {
		mocks.accessStatus.mockResolvedValue(
			status({ adminStrength: false, credential: { via: 'device', deviceId: 'p', tier: 'view' } })
		);
		mocks.accessDevicesList.mockResolvedValue([{ ...phone, tier: 'view', thisDevice: true }]);
		render(<DevicesTab />);
		expect(await screen.findByText('This device sees only itself')).toBeTruthy();
		expect(screen.queryByText('No other devices')).toBeNull();
		expect(screen.queryByRole('button', { name: /What Phone may do/ })).toBeNull();
	});
});

describe('removing a device', () => {
	it('starts on keeping it, and says what stops', async () => {
		render(<DevicesTab />);
		const dialog = await removeDialog();
		expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Keep it' }));
		expect(dialog.textContent).toContain('loses access at once');
		expect(dialog.textContent).toContain('There’s no undo');
		expect(dialog.textContent).not.toContain('only device that may answer');
	});

	it('a refusal says it still has access, and the row stays', async () => {
		mocks.accessDeviceRevoke.mockRejectedValue(new Error('forbidden: needs full'));
		render(<DevicesTab />);
		const dialog = await removeDialog();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect((await within(dialog).findByRole('alert')).textContent).toBe(
			'Phone still has access. Needs full.'
		);
		expect(screen.getByText('Phone')).toBeTruthy();
	});

	it('with no answer it claims neither', async () => {
		mocks.accessDeviceRevoke.mockRejectedValue(new Error('Failed to fetch'));
		render(<DevicesTab />);
		const dialog = await removeDialog();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		const said = (await within(dialog).findByRole('alert')).textContent;
		expect(said).toMatch(/^Couldn’t confirm this/);
		expect(said).not.toContain('still has access');
	});

	it('warns when nobody could answer requests afterwards', async () => {
		mocks.accessRoutingGet.mockResolvedValue({ mode: 'this_device', deviceId: 'p' });
		render(<DevicesTab />);
		expect((await removeDialog()).textContent).toContain('nobody can answer from Ikenga');
	});
});

describe('changing what a device may do', () => {
	const pick = async (name: RegExp) => {
		const button = await screen.findByRole('button', { name: /What Phone may do/ });
		fireEvent.keyDown(button, { key: 'Enter' });
		fireEvent.click(await screen.findByRole('menuitemradio', { name }));
	};

	it('asks before the device in use gives up full control', async () => {
		mocks.accessStatus.mockResolvedValue(
			status({ credential: { via: 'device', deviceId: 'p', tier: 'full' } })
		);
		mocks.accessDevicesList.mockResolvedValue([
			{ ...host, thisDevice: false },
			{ ...phone, tier: 'full', thisDevice: true },
		]);
		mocks.accessDeviceSetTier.mockResolvedValue({});
		render(<DevicesTab />);
		await pick(/^Watch See/);
		const dialog = await screen.findByRole('dialog');
		expect(dialog.textContent).toContain('It can’t give full control back to itself');
		expect(mocks.accessDeviceSetTier).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Change it' }));
		await waitFor(() => expect(mocks.accessDeviceSetTier).toHaveBeenCalledWith('p', 'view'));
	});

	it('changes another device at once', async () => {
		mocks.accessDeviceSetTier.mockResolvedValue({});
		render(<DevicesTab />);
		await pick(/^Watch and instruct/);
		await waitFor(() => expect(mocks.accessDeviceSetTier).toHaveBeenCalledWith('p', 'dispatch'));
	});
});
