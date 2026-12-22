// A terminal the conversation host opened: this app shows it, and never
// starts it again (docs/chat/spec.md §8).

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	ptyTerminalList: vi.fn(),
	ptySpawn: vi.fn(),
	ptyKill: vi.fn(),
	ptyDaemonInfo: vi.fn(),
	ptyAttachBegin: vi.fn(async () => null),
	ptyAttachArm: vi.fn(),
	ptyListen: vi.fn(async () => () => {}),
	settingsGet: vi.fn(async (): Promise<string | null> => 'true'),
}));
vi.mock('@/lib/tauri-cmd', () => cmd);
vi.mock('@/lib/transport/sql-shim', () => ({
	default: {
		load: async () => {
			throw new Error('sql disabled in tests');
		},
	},
}));
vi.mock('./xterm-host', () => ({ XTermHost: () => <p>the screen</p> }));
const openConversation = vi.hoisted(() => vi.fn());
vi.mock('@/shell/conversations/open', () => ({ openConversation }));

import { Pty, resetDaemonInfoCache } from './pty-bridge';
import { disposePty } from './pty-registry';
import { canResumeTab, openTabPty, useTerminalStore } from './session-store';
import { SingleTerminal } from './single-terminal';

const spec = { cwd: '/p', cmd: ['claude-code'], conversationId: 's1' };
const tab = () => useTerminalStore.getState().tabs[0];

beforeEach(() => {
	localStorage.clear();
	resetDaemonInfoCache();
	for (const f of [cmd.ptySpawn, cmd.ptyKill, openConversation]) f.mockReset();
	cmd.ptyDaemonInfo.mockReset().mockResolvedValue(null);
	cmd.ptyTerminalList.mockReset().mockResolvedValue([]);
	useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });
});
afterEach(() => {
	cleanup();
	disposePty('t1');
});

it('attaches to it, and only lets go when its tab closes', async () => {
	useTerminalStore.getState().showHosted('t1', 'p1', spec, 'Fix it');
	useTerminalStore.getState().showHosted('t1', 'p1', spec, 'Fix it');
	expect(useTerminalStore.getState().tabs).toHaveLength(1);
	const pty = await openTabPty(tab());
	expect(pty.id).toBe('p1');
	expect(cmd.ptySpawn).not.toHaveBeenCalled();
	await pty.dispose();
	expect(cmd.ptyKill).not.toHaveBeenCalled();
});

it('is found in the app itself when there is a daemon too', async () => {
	cmd.ptyDaemonInfo.mockResolvedValue({ available: true, httpUrl: 'http://x', wsUrl: 'ws://x' });
	cmd.ptyTerminalList.mockResolvedValue([{ pty_id: 'p1' }]);
	const asked = vi.fn();
	vi.stubGlobal('fetch', asked);
	const pty = await Pty.attach('p1', 'x');
	expect(pty.mode).toBe('ephemeral');
	expect(asked).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
});

it('is never started again, by a restart or by anybody', async () => {
	const saved = {
		id: 't1',
		title: 'Fix it',
		spec,
		ptyId: null,
		status: 'exited',
		wasRunning: true,
	};
	localStorage.setItem(
		'terminal.tabs',
		JSON.stringify([{ ...saved, exitCode: null, createdAt: 1 }])
	);
	await useTerminalStore.getState().rehydrateFromDb();
	expect(tab().status).toBe('exited');
	expect(canResumeTab({ ...tab(), lastClaudeSessionId: 'x' })).toBe(false);
	await expect(openTabPty(tab())).rejects.toThrow('closed');
	expect(cmd.ptySpawn).not.toHaveBeenCalled();

	render(<SingleTerminal sessionId="t1" />);
	expect(screen.queryByRole('button', { name: /restart|resume/i })).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Open the conversation' }));
	await waitFor(() => expect(openConversation).toHaveBeenCalledWith('s1'));
});

it('comes back after a reload while it is still running', async () => {
	const saved = {
		id: 't1',
		title: 'Fix it',
		spec,
		ptyId: null,
		status: 'exited',
		wasRunning: true,
	};
	localStorage.setItem(
		'terminal.tabs',
		JSON.stringify([{ ...saved, exitCode: null, createdAt: 1 }])
	);
	cmd.ptyTerminalList.mockResolvedValue([{ terminal_id: 't1', pty_id: 'p1' }]);
	await useTerminalStore.getState().rehydrateFromDb();
	expect(tab()).toMatchObject({ status: 'running', ptyId: 'p1' });
});
