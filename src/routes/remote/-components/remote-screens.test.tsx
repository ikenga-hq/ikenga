// The remote client's own screens: a run opened from a notification tap, the
// new-run form, and a session row that can't be read.

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessStatus } from '@/lib/access/client';

const cmd = vi.hoisted(() => ({
	chiRun: vi.fn(),
	chiCancel: vi.fn(),
	chiStatus: vi.fn(),
	chiList: vi.fn(),
	ptyTerminalList: vi.fn(async () => []),
	ptyForegroundSnapshot: vi.fn(async () => ({})),
	notificationsList: vi.fn(async () => []),
	detectAgents: vi.fn(),
	projectList: vi.fn(),
	projectGetActive: vi.fn(),
}));
const access = vi.hoisted(() => ({ accessStatus: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));
vi.mock('@/lib/access/client', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/access/client')>()),
	...access,
}));
vi.mock('@/lib/iyke/terminal-hooks', () => ({ fetchStatuslineSnapshots: async () => ({}) }));

import { PUSH_OPEN_STORAGE_KEY } from '@/lib/pwa/deeplink-capture';
import { RemoteClient, SessionItem } from './remote-client';

const status = (caps: AccessStatus['caps']): AccessStatus => ({
	tier: 't0',
	store: 'ok',
	principal: { principalId: 'p', username: 'ada', isAdmin: false },
	credential: {
		via: 'device',
		deviceId: 'd',
		tier: caps.includes('dispatch') ? 'dispatch' : 'view',
	},
	caps,
	adminStrength: false,
	publicUrl: null,
	sharingEnabled: false,
	share: null,
});
const DISPATCH = status(['files', 'sessions', 'dispatch']);

beforeEach(() => {
	window.history.replaceState(null, '', '/remote');
	sessionStorage.clear();
	access.accessStatus.mockResolvedValue(DISPATCH);
	cmd.chiRun.mockReset().mockResolvedValue({ run_id: 'r2', status: 'running' });
	cmd.chiCancel.mockReset().mockResolvedValue({ run_id: 'r1', status: 'cancelled' });
	cmd.chiStatus.mockReset().mockResolvedValue({ run_id: 'r1', status: 'done', output: 'All good' });
	cmd.chiList
		.mockReset()
		.mockResolvedValue([
			{ run_id: 'r1', engine_id: 'codex', status: 'done', external_id: null, brief: 'nightly' },
		]);
	cmd.detectAgents.mockReset().mockResolvedValue([
		{ id: 'claude-code', display: 'Claude Code', found: true, auth_status: 'signed_in' },
		{ id: 'gemini', display: 'Gemini', found: true, auth_status: 'signed_in' },
	]);
	cmd.projectList.mockReset().mockResolvedValue([
		{ id: 'p1', display_name: 'Shop', root_path: '/w/shop' },
		{ id: 'p2', display_name: 'No folder', root_path: null },
	]);
	cmd.projectGetActive.mockReset().mockResolvedValue({ id: 'p1' });
});
afterEach(cleanup);

describe('notification tap on a run', () => {
	it('opens that run, and back returns to the sessions', async () => {
		sessionStorage.setItem(
			PUSH_OPEN_STORAGE_KEY,
			JSON.stringify({ k: 'run_finished', r: 'run:r1' })
		);
		render(<RemoteClient />);
		expect(await screen.findByText('All good')).toBeTruthy();
		expect(cmd.chiStatus).toHaveBeenCalledWith('r1');
		await userEvent.click(screen.getByRole('button', { name: 'Back to sessions' }));
		expect(await screen.findByRole('region', { name: 'Sessions' })).toBeTruthy();
	});

	it('says a run is stuck on a permission and can stop it', async () => {
		cmd.chiStatus.mockResolvedValue({ run_id: 'r1', status: 'awaiting_auth' });
		sessionStorage.setItem(PUSH_OPEN_STORAGE_KEY, JSON.stringify({ k: 'run_failed', r: 'run:r1' }));
		render(<RemoteClient />);
		expect(await screen.findByText(/asked for permission/)).toBeTruthy();
		await userEvent.click(screen.getByRole('button', { name: 'Stop run' }));
		expect(cmd.chiCancel).toHaveBeenCalledWith('r1');
	});
});

describe('SessionItem', () => {
	it('says why instead of opening a conversation it cannot name', async () => {
		const onOpen = vi.fn();
		render(
			<SessionItem
				row={{
					id: 'pty:1',
					label: 'bash',
					detail: 'terminal',
					tone: 'live',
					target: null,
					conversation: { reason: 'No agent is running in this terminal.' },
				}}
				onOpen={onOpen}
			/>
		);
		await act(() => userEvent.click(screen.getByRole('button')));
		expect(screen.getByText('No agent is running in this terminal.')).toBeTruthy();
		expect(onOpen).not.toHaveBeenCalled();
	});
});
