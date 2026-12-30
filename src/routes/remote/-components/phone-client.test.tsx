// The phone with conversations on: the three tabs, the open conversation in
// the address, answering from the inbox, and a tap on a notification.

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	AskCardProps,
	ConversationProps,
	NewConversationProps,
} from '@/conversation/contract';
import type { AccessStatus } from '@/lib/access/client';

const cmd = vi.hoisted(() => ({
	settingsReadFile: vi.fn(),
	sessionList: vi.fn(),
	sessionEvents: vi.fn(),
	sessionSearch: vi.fn(),
	chiList: vi.fn(async (): Promise<unknown[]> => []),
	ptyTerminalList: vi.fn(async (): Promise<unknown[]> => []),
	ptyForegroundSnapshot: vi.fn(async () => ({})),
	notificationsList: vi.fn(),
	paActionsList: vi.fn(async (): Promise<unknown[]> => []),
	projectList: vi.fn(async (): Promise<unknown[]> => []),
	projectArtifactsWalk: vi.fn(async (): Promise<unknown[]> => []),
	spendingAnswer: vi.fn(async () => {}),
	serviceRequest: vi.fn(),
	serviceAnswer: vi.fn(async () => null),
}));
const access = vi.hoisted(() => ({ accessStatus: vi.fn(), permissionDecide: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));
vi.mock('@/lib/access/client', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/access/client')>()),
	...access,
}));
vi.mock('@/lib/iyke/terminal-hooks', () => ({ fetchStatuslineSnapshots: async () => ({}) }));
vi.mock('@/conversation/conversation', () => ({
	Conversation: ({ sessionId, onBack, onGone }: ConversationProps) => (
		<section aria-label={`conversation ${sessionId}`}>
			<button type="button" onClick={onBack}>
				Back
			</button>
			<button type="button" onClick={onGone}>
				Gone
			</button>
		</section>
	),
}));
vi.mock('@/conversation/new-conversation', () => ({
	NewConversation: ({ onCreated }: NewConversationProps) => (
		<button type="button" onClick={() => onCreated('s9')}>
			Start
		</button>
	),
}));
vi.mock('@/conversation/ask-card', () => ({
	AskCard: ({ ask, blocked, onDecide }: AskCardProps) => (
		<div data-testid="ask">
			<code>{ask.target}</code>
			{blocked ?? (
				<button type="button" onClick={() => void onDecide(true)}>
					Allow once
				</button>
			)}
		</div>
	),
}));

import { sessionStore } from '@/conversation/session-store';
import { PUSH_OPEN_STORAGE_KEY } from '@/lib/pwa/deeplink-capture';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { RemoteClient } from './remote-client';

const status = (caps: AccessStatus['caps']): AccessStatus => ({
	tier: 't0',
	store: 'ok',
	principal: { principalId: 'p', username: 'ada', isAdmin: false },
	credential: { via: 'device', deviceId: 'd', tier: 'approve' as never },
	caps,
	adminStrength: false,
	publicUrl: null,
	sharingEnabled: false,
	share: null,
});
const FULL = { ...status(['files', 'sessions', 'dispatch', 'approve']) };
FULL.credential.tier = 'dispatch';

const now = Date.now();
const ask = {
	id: 41,
	kind: 'permission',
	title: 'Claude wants to use Bash',
	body: 'git push · Fix login · shop',
	action: {
		kind: 'permission.decide',
		via: 'session',
		requestId: 'r1',
		sessionId: 's1',
		expiresAtMs: now + 60_000,
	},
	source: 'conversation',
	dedupeKey: 'permission:session:s1:r1',
	count: 1,
	createdAt: now,
	updatedAt: now,
	readAt: null,
	resolvedAt: null,
	can_decide: true,
	waiting_on: null,
};
const session = {
	id: 's1',
	engine_id: 'claude-code',
	title: 'Fix login',
	cwd: '/w/shop',
	project_id: null,
	model: null,
	mode: 'default',
	state: 'needs_you',
	error: null,
	started_at: null,
	last_seen_at: new Date(now).toISOString(),
	archived_at: null,
};

beforeEach(() => {
	window.history.replaceState(null, '', '/remote');
	sessionStorage.clear();
	resetConversationsForTests({ enabled: true });
	cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: { conversations: true } } });
	cmd.sessionList.mockResolvedValue([session]);
	cmd.chiList.mockResolvedValue([]);
	cmd.sessionSearch.mockReset().mockResolvedValue({ titles: [], found: [], next: null });
	cmd.sessionEvents.mockReset().mockResolvedValue({
		cwd: '/w/shop',
		epoch: 'e',
		events: [
			{
				seq: 1,
				event: {
					sessionUpdate: 'tool_call',
					toolCallId: 't1',
					kind: 'execute',
					rawInput: { command: 'git push --force-with-lease' },
				},
			},
			{ seq: 2, event: { type: 'ask_opened', request_id: 'r1', tool: 'Bash', tool_call_id: 't1' } },
		],
	});
	cmd.notificationsList.mockImplementation(async ({ kinds }: { kinds: string[] }) =>
		kinds.includes('permission') ? [ask] : []
	);
	access.accessStatus.mockResolvedValue(FULL);
	access.permissionDecide.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => {
	cleanup();
	resetConversationsForTests();
});

const tab = (name: RegExp) => screen.findByRole('tab', { name });

describe('the phone with conversations on', () => {
	it('shows the whole command in Needs you and answers it there', async () => {
		render(<RemoteClient />);
		const card = await screen.findByTestId('ask');
		expect(card.textContent).toContain('git push --force-with-lease');
		expect((await tab(/Needs you/)).textContent).toContain('1');
		await userEvent.click(within(card).getByRole('button', { name: 'Allow once' }));
		expect(access.permissionDecide).toHaveBeenCalledWith(41, 'allow_once');
	});

	it('answers a request to spend more, by an amount', async () => {
		const spend = {
			...ask,
			kind: 'system',
			title: '@nightly reached its $25 limit',
			body: null,
			action: { kind: 'spending.decide', requestId: 'sp-1', limitUsd: 25 },
			dedupeKey: 'spending:sp-1',
		};
		const serve = (row: object) =>
			cmd.notificationsList.mockImplementation(async ({ kinds }: { kinds: string[] }) =>
				kinds.includes('system') ? [row] : []
			);
		serve(spend);
		const { unmount } = render(<RemoteClient />);
		expect(await screen.findByText('@nightly reached its $25 limit')).toBeTruthy();
		await userEvent.click(screen.getByRole('button', { name: 'Allow $5 more this month' }));
		expect(cmd.spendingAnswer).toHaveBeenCalledWith('sp-1', { kind: 'allow', extra_usd: 5 });
		expect(access.permissionDecide).not.toHaveBeenCalled();
		unmount();
		serve({ ...spend, can_decide: false });
		render(<RemoteClient />);
		expect(await screen.findByText('Waiting for the owner to answer.')).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Allow|Keep it/ })).toBeNull();
	});

	it('answers a request about GitHub, after showing all of it', async () => {
		cmd.serviceRequest.mockResolvedValue({
			id: 'a1',
			kind: 'use',
			state: 'waiting',
			agent_name: '@scout',
			repo: 'kola-studio/kola-web',
			method: 'DELETE',
			path: '/repos/kola-studio/kola-web/git/refs/heads/old',
			body: null,
			deletes: true,
			can_answer: true,
			can_always: false,
		});
		cmd.notificationsList.mockImplementation(async ({ kinds }: { kinds: string[] }) =>
			kinds.includes('system')
				? [
						{
							...ask,
							kind: 'system',
							title: '@scout wants to delete the branch old',
							body: null,
							action: { kind: 'service.decide', requestId: 'a1', requestKind: 'use' },
							dedupeKey: 'service:a1',
						},
					]
				: []
		);
		render(<RemoteClient />);
		expect(await screen.findByText('@scout wants to delete the branch old')).toBeTruthy();
		await screen.findByText('DELETE /repos/kola-studio/kola-web/git/refs/heads/old');
		expect(screen.getByText(/can’t be brought back/)).toBeTruthy();
		await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
		expect(cmd.serviceAnswer).toHaveBeenCalledWith('a1', 'deny');
		expect(access.permissionDecide).not.toHaveBeenCalled();
	});

	it('says why when this device may not answer', async () => {
		cmd.notificationsList.mockResolvedValue([{ ...ask, can_decide: false, waiting_on: 'owner' }]);
		render(<RemoteClient />);
		expect((await screen.findByTestId('ask')).textContent).toContain('Waiting on the Owner');
	});

	it('keeps the open conversation in the address, and Back returns to the list', async () => {
		render(<RemoteClient />);
		await userEvent.click(await tab(/Chats/));
		await userEvent.click(await screen.findByRole('button', { name: /Fix login/ }));
		expect(await screen.findByLabelText('conversation s1')).toBeTruthy();
		expect(window.location.search).toBe('?session=s1');
		await userEvent.click(screen.getByRole('button', { name: 'Back' }));
		await waitFor(() => expect(window.location.search).toBe(''));
		expect((await tab(/Chats/)).getAttribute('aria-selected')).toBe('true');
	});

	it('opens straight at a conversation, with the list behind it', async () => {
		window.history.replaceState(null, '', '/remote?session=s1');
		render(<RemoteClient />);
		await userEvent.click(
			within(await screen.findByLabelText('conversation s1')).getByRole('button', { name: 'Back' })
		);
		expect((await tab(/Chats/)).getAttribute('aria-selected')).toBe('true');
	});

	it('leaves a conversation that is gone', async () => {
		window.history.replaceState(null, '', '/remote?session=s1');
		render(<RemoteClient />);
		await userEvent.click(await screen.findByRole('button', { name: 'Gone' }));
		expect(await tab(/Chats/)).toBeTruthy();
		expect(window.location.search).toBe('');
	});

	it.each([
		['open', null],
		['already answered', now],
	])('a tap on an approval opens its conversation (%s)', async (_, resolvedAt) => {
		cmd.notificationsList.mockResolvedValue([{ ...ask, resolvedAt }]);
		sessionStorage.setItem(PUSH_OPEN_STORAGE_KEY, JSON.stringify({ k: 'permission', r: 'n:41' }));
		render(<RemoteClient />);
		expect(await screen.findByLabelText('conversation s1')).toBeTruthy();
		expect(window.location.search).toBe('?session=s1');
	});

	it('starts a session, and Back then skips the form', async () => {
		render(<RemoteClient />);
		await userEvent.click(await screen.findByRole('button', { name: 'New' }));
		await userEvent.click(await screen.findByRole('button', { name: 'Start' }));
		expect(await screen.findByLabelText('conversation s9')).toBeTruthy();
		await userEvent.click(screen.getByRole('button', { name: 'Back' }));
		expect(await tab(/Needs you/)).toBeTruthy();
	});

	it('still reaches terminals, runs, sending, the tool feed and forgetting', async () => {
		cmd.ptyTerminalList.mockResolvedValue([
			{ terminal_id: 't', pty_id: 'p', label: 'api', title: '', argv: ['bash'], status: 'running' },
		]);
		cmd.chiList.mockResolvedValue([
			{ run_id: 's1', engine_id: 'claude-code', status: 'awaiting_auth', owner: 'conversation' },
			{ run_id: 'r7', engine_id: 'codex', status: 'done', brief: 'nightly', owner: 'cli' },
		]);
		render(<RemoteClient />);
		await userEvent.click(await tab(/Chats/));
		const others = await screen.findByRole('region', { name: 'Terminals and runs' });
		// The conversation is not listed a second time as a run.
		expect(within(others).getAllByRole('listitem')).toHaveLength(2);
		await userEvent.click(screen.getByRole('button', { name: 'More' }));
		expect(await screen.findByRole('form', { name: 'Dispatch' })).toBeTruthy();
		expect(screen.getByRole('button', { name: 'New run' })).toBeTruthy();
		expect(screen.getByText(/Tool calls stay on the computer/)).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Forget this device' })).toBeTruthy();
	});

	it('finds what was said, opens it there, and Back returns to the results', async () => {
		const old = { ...session, id: 's7', title: 'Old redirect', archived_at: 1, state: 'parked' };
		const line = [{ text: 'It ' }, { text: 'loops', hit: true }];
		cmd.sessionSearch.mockResolvedValue({
			titles: [old],
			found: [{ ...session, matches: [{ seq: 42, time: now, from: 'engine', line }], more: false }],
			next: null,
		});
		cmd.chiList.mockResolvedValue([
			{ run_id: 'u1', external_id: 'u1', engine_id: 'claude-code', status: 'done', brief: 'loops' },
			{ run_id: 'u2', external_id: 'u2', engine_id: 'claude-code', status: 'done', brief: 'tax' },
		]);
		const goTo = vi.spyOn(sessionStore('s1'), 'goTo');
		render(<RemoteClient />);
		await userEvent.click(await tab(/Chats/));
		const box = await screen.findByRole('searchbox', { name: 'Search sessions and messages' });
		await userEvent.type(box, 'loops');
		const messages = await screen.findByRole('region', { name: 'Messages' });
		expect(within(messages).getByText(/^Claude in Fix login/)).toBeTruthy();
		expect(screen.getByRole('button', { name: /Old redirect.*Archived/ })).toBeTruthy();
		// A Claude session in a terminal, by its name.
		const others = screen.getByRole('region', { name: 'Terminals and runs' });
		await waitFor(() => expect(within(others).getAllByRole('listitem')).toHaveLength(1));
		await userEvent.click(within(messages).getByRole('button', { name: /It loops/ }));
		expect(await screen.findByLabelText('conversation s1')).toBeTruthy();
		expect(goTo).toHaveBeenCalledWith(42, 'loops');
		await userEvent.click(screen.getByRole('button', { name: 'Back' }));
		expect(await screen.findByRole('region', { name: 'Messages' })).toBeTruthy();
		expect(screen.getByRole('searchbox')).toHaveProperty('value', 'loops');
	});

	it('is the single screen it was while they are off', async () => {
		resetConversationsForTests();
		cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: {} } });
		render(<RemoteClient />);
		expect(await screen.findByRole('region', { name: 'Permission inbox' })).toBeTruthy();
		expect(screen.queryByRole('tab')).toBeNull();
		expect(cmd.sessionEvents).not.toHaveBeenCalled();
	});
});
