// An exited Claude tab offers to go back to its conversation. "Restart the
// session" used to be the only button, and it dropped the conversation.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/transport/sql-shim', () => ({
	default: {
		load: async () => {
			throw new Error('sql disabled in tests');
		},
	},
}));
vi.mock('@/lib/tauri-cmd', () => ({
	ptyTerminalList: vi.fn().mockResolvedValue([]),
	settingsGet: vi.fn().mockResolvedValue(null),
	// Never settles: these tests look at what a click asks for, not at a PTY.
	ptySpawn: vi.fn(() => new Promise(() => {})),
	ptyListen: vi.fn().mockResolvedValue(() => {}),
	ptyKill: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./xterm-host', () => ({ XTermHost: () => null }));

import { useTerminalStore, type TerminalTab } from './session-store';
import { SingleTerminal } from './single-terminal';

function exitedTab(over: Partial<TerminalTab> = {}): void {
	useTerminalStore.setState({
		activeId: 't1',
		tabs: [
			{
				id: 't1',
				title: 'claude',
				spec: { cwd: '/p', cmd: ['claude'], wrap: { engine: 'claude' } },
				claudeSessionId: null,
				lastClaudeSessionId: 'sess-1',
				ptyId: null,
				status: 'exited',
				exitCode: 0,
				createdAt: 1,
				owner: { kind: 'sidepane' },
				...over,
			},
		],
	});
}
const tab = () => useTerminalStore.getState().tabs[0];

beforeEach(() => useTerminalStore.setState({ tabs: [], activeId: null }));
afterEach(cleanup);

describe.each([
	['exited', { status: 'exited' as const }],
	['failed to start', { status: 'error' as const }],
	['lost', { status: 'error' as const, mode: 'persistent' as const }],
])('a Claude tab that %s', (_name, over) => {
	it('resumes its conversation from the button', () => {
		exitedTab(over);
		render(<SingleTerminal sessionId="t1" />);
		fireEvent.click(screen.getByRole('button', { name: 'Resume the conversation' }));
		expect(tab()).toMatchObject({ status: 'spawning', claudeSessionId: 'sess-1' });
	});

	it('starts over only from the link that says so', () => {
		exitedTab(over);
		render(<SingleTerminal sessionId="t1" />);
		fireEvent.click(screen.getByRole('button', { name: 'start a new conversation' }));
		expect(tab()).toMatchObject({ status: 'spawning', claudeSessionId: null });
	});
});

it('a tab with no conversation keeps the single Restart', () => {
	exitedTab({ spec: { cwd: '/p', cmd: ['bash'] }, lastClaudeSessionId: null });
	render(<SingleTerminal sessionId="t1" />);
	expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Restart the session']);
});
