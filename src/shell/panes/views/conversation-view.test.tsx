// The way to Replay from a conversation's pane (what it shows: `src/shell/replay`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ConversationProps } from '@/conversation/contract';

const m = vi.hoisted(() => ({ on: true, list: vi.fn(), page: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	sessionList: m.list,
	conversationReplayPage: m.page,
}));
vi.mock('@/shell/conversations/store', async (orig) => ({
	...(await orig<typeof import('@/shell/conversations/store')>()),
	useConversationsEnabled: () => m.on,
}));
vi.mock('@/shell/conversations/sync', () => ({ useConversationSync: () => {} }));
vi.mock('@/terminal/single-terminal', () => ({ createClaudeTerminalSession: () => 't' }));
vi.mock('@/conversation/conversation', () => ({
	Conversation: ({ onReplay }: ConversationProps) => (
		<div className="tl-head">
			<textarea aria-label="Message" defaultValue="half a sentence" />
			{onReplay && (
				<button type="button" onClick={onReplay}>
					Replay
				</button>
			)}
		</div>
	),
}));

import { __resetShareModeForTests, setShareMode } from '@/lib/transport';

import ConversationPaneView from './conversation-view';

const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ConversationPaneView paneId="p" sessionId="c1" />
		</QueryClientProvider>
	);
const replay = () => screen.queryByRole('region', { name: 'Replay' });

beforeEach(() => {
	m.on = true;
	m.list.mockResolvedValue([]);
	m.page.mockResolvedValue({
		status: 'ok',
		entries: [],
		next: 0,
		size: 0,
		restarted: false,
		beginsLater: false,
		keptDays: 30,
		epoch: 'e',
	});
});
afterEach(() => {
	cleanup();
	__resetShareModeForTests();
	m.page.mockClear();
});

it('goes to Replay and back, and what was being written is still there', async () => {
	show();
	fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'nearly done' } });
	fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
	expect(replay()).toBeTruthy();
	await waitFor(() => expect(m.page).toHaveBeenCalledWith('c1', 0));
	fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }));
	expect(replay()).toBeNull();
	expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('nearly done');
});

it('works while conversations are off', () => {
	m.on = false;
	show();
	expect(screen.getByRole('button', { name: 'Open Settings' })).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
	expect(replay()).toBeTruthy();
});

it('isn’t there for somebody the project is shared with', () => {
	setShareMode({
		projectKey: '11111111-2222-4333-8444-555555555555/p',
		projectId: 'p',
		projectName: 'Site',
		ownerUsername: 'ada',
		role: 'operator',
		scope: 'project',
	});
	for (const on of [true, false]) {
		m.on = on;
		show();
		expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull();
		cleanup();
	}
	expect(m.page).not.toHaveBeenCalled();
});
