import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({ sessionContinue: vi.fn(), sessionList: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));

import { findLeaf, makeLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { SessionRow, SessionTerminal } from '@/lib/transport/chat-client';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';

import { ContinueHere } from './continue-here';
import { resetConversationsForTests } from './store';
import { showConversationTerminal } from './terminal';

const show = (over: Partial<TerminalTab>) => {
	const tab = {
		id: 't1',
		title: 'claude',
		spec: { cwd: '/p', cmd: ['claude'], wrap: { engine: 'claude' } },
		claudeSessionId: null,
		lastClaudeSessionId: 'c1',
		status: 'running',
		...over,
	} as TerminalTab;
	useTerminalStore.setState({ tabs: [tab], activeId: 't1' });
	render(<ContinueHere sessionId="t1" />);
};
const button = () => screen.queryByRole('button', { name: 'Continue here' });
const tabs = () => {
	const { root, focusedId } = usePaneStore.getState();
	return findLeaf(root, focusedId)?.tabs ?? [];
};

beforeEach(() => {
	const root = makeLeaf({ kind: 'route', path: '/' });
	usePaneStore.setState({ root, focusedId: root.id, closedHistory: [], history: {} });
	resetConversationsForTests({ enabled: true, loaded: true });
	cmd.sessionList.mockReset().mockResolvedValue([]);
	cmd.sessionContinue.mockReset().mockResolvedValue({ id: 's9' });
});
afterEach(() => {
	cleanup();
	resetConversationsForTests();
});

it('continues what Claude has left, by the id its hooks gave', async () => {
	show({});
	fireEvent.click(button()!);
	await waitFor(() => expect(tabs().at(-1)).toEqual({ kind: 'conversation', sessionId: 's9' }));
	expect(cmd.sessionContinue).toHaveBeenCalledWith('c1');
});

it.each([
	['while Claude is running', { claudeSessionId: 'c1' }],
	['without an id', { lastClaudeSessionId: null }],
	['for a plain shell', { spec: { cwd: '/p', cmd: ['bash'] } }],
	['for another engine', { spec: { cwd: '/p', cmd: ['x'], wrap: { engine: 'codex' as const } } }],
	['for a terminal a conversation is in', { spec: { cwd: '/p', cmd: ['x'], conversationId: 's' } }],
])('is not offered %s', (_when, over) => {
	show(over as Partial<TerminalTab>);
	expect(button()).toBeNull();
});

it('is not offered while conversations are off', () => {
	resetConversationsForTests({ enabled: false });
	show({});
	expect(button()).toBeNull();
});

it('says why it was refused, in a sentence', async () => {
	cmd.sessionContinue.mockRejectedValue(
		new Error('session_continue: terminal_running: Claude is still running in the terminal.')
	);
	show({});
	fireEvent.click(button()!);
	const said = await screen.findByRole('alert');
	expect(said.textContent).toBe('Claude is still running in the terminal.');
});

it('gives the terminal a conversation moved to one tab', () => {
	const terminal: SessionTerminal = {
		terminal_id: 't7',
		pty_id: 'p7',
		since: 1,
		by: { via: 'operator' },
	};
	const session = { id: 's1', title: 'Fix it', cwd: '/p', engine_id: 'opencode' } as SessionRow;
	showConversationTerminal({ ...terminal, pty_id: null }, session);
	expect(tabs()).toHaveLength(1);
	showConversationTerminal(terminal, session);
	showConversationTerminal(terminal, session);
	expect(tabs().slice(1)).toEqual([{ kind: 'terminal', sessionId: 't7' }]);
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === 't7');
	expect(tab).toMatchObject({
		ptyId: 'p7',
		title: 'Fix it (terminal)',
		spec: { conversationId: 's1' },
	});
});
