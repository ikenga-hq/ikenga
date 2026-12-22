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
import { NewRunScreen } from './new-run';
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
const VIEW = status(['files', 'sessions']);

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

describe('NewRunScreen', () => {
	it('starts in the active project, asks for no mode, and hands over the run', async () => {
		const onStarted = vi.fn();
		render(<NewRunScreen status={DISPATCH} onBack={() => {}} onStarted={onStarted} />);
		const engine = (await screen.findByRole('combobox', { name: 'Engine' })) as HTMLSelectElement;
		await waitFor(() => expect(engine.value).toBe('claude-code'));
		expect(engine.options).toHaveLength(1);
		const project = screen.getByRole('combobox', { name: 'Project' }) as HTMLSelectElement;
		await waitFor(() => expect(project.value).toBe('p1'));
		expect(project.options).toHaveLength(2);
		expect(screen.getByText(/can't ask you for permission/)).toBeTruthy();
		await userEvent.type(screen.getByRole('textbox', { name: 'Prompt' }), 'Tidy up');
		await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
		await waitFor(() => expect(onStarted).toHaveBeenCalledWith('r2'));
		expect(cmd.chiRun.mock.calls).toEqual([
			[{ engineId: 'claude-code', prompt: 'Tidy up', cwd: '/w/shop' }],
		]);
	});

	it('shows a start failure and stays on the form', async () => {
		cmd.chiRun.mockResolvedValue({ run_id: 'r2', status: 'failed', error: 'no claude' });
		const onStarted = vi.fn();
		render(<NewRunScreen status={DISPATCH} onBack={() => {}} onStarted={onStarted} />);
		await userEvent.type(await screen.findByRole('textbox', { name: 'Prompt' }), 'x');
		await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
		expect((await screen.findByRole('alert')).textContent).toBe('no claude');
		expect(onStarted).not.toHaveBeenCalled();
	});

	it('is off, with the reason, for a view-only device', async () => {
		access.accessStatus.mockResolvedValue(VIEW);
		render(<RemoteClient />);
		const button = (await screen.findByRole('button', { name: 'New run' })) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.parentElement?.textContent).not.toBe('New run');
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
