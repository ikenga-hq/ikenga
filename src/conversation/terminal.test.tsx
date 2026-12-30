// Moving a conversation to a terminal and back (docs/chat/spec.md §8).

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ view: null as unknown }));
vi.mock('./use-session', () => ({ useSession: () => mocks.view }));
vi.mock('./session-files', () => ({
	uploadAttachment: vi.fn(),
	removeAttachment: vi.fn(),
	readSessionFile: vi.fn(),
	attachmentUrl: () => '',
}));

import type { SessionTerminal } from '@/lib/transport/chat-client';
import type { SessionView } from './contract';
import { Conversation } from './conversation';
import { terminalOffer } from './terminal';

const terminal: SessionTerminal = {
	terminal_id: 't1',
	pty_id: 'p1',
	since: Date.now(),
	by: { via: 'device', name: 'Ned’s laptop' },
};
const openTerminal = vi.fn();
const takeBack = vi.fn();
const view = (more: Partial<SessionView> = {}, session = {}) =>
	({
		session: {
			id: 's',
			engine_id: 'claude-code',
			title: 'Fix it',
			cwd: '/p',
			mode: 'default',
			model: null,
			archived_at: null,
			...session,
		},
		state: 'idle',
		terminal: null,
		turns: [
			{
				id: 't',
				prompt: { text: 'x', attachments: [], from: null, at: 1, clientId: null },
				items: [],
				startedAt: 1,
				end: { reason: 'end_turn', error: null, durationMs: 1 },
			},
		],
		queue: [],
		held: null,
		sending: [],
		refused: null,
		problem: null,
		hasEarlier: false,
		capabilities: { open_in_terminal: true, set_model: true, modes: ['plan', 'default'] },
		can: { send: true, set_mode: true, reason: null },
		actions: { openTerminal, takeBack, prepare: vi.fn() },
		...more,
	}) as unknown as SessionView;
const away = (more: Partial<SessionView> = {}) => view({ state: 'in_terminal', terminal, ...more });
const button = (name: string) => screen.getByRole('button', { name });
const none = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();

beforeEach(() => {
	openTerminal.mockReset().mockResolvedValue(terminal);
	takeBack.mockReset().mockResolvedValue(undefined);
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
});
afterEach(cleanup);

describe('going to a terminal', () => {
	it('says first whose rules apply there, then shows the terminal', async () => {
		mocks.view = view();
		const show = vi.fn();
		render(<Conversation sessionId="s" onShowTerminal={show} />);
		fireEvent.click(button('Open in terminal'));
		expect(openTerminal).not.toHaveBeenCalled();
		const dialog = screen.getByRole('dialog');
		expect(dialog.textContent).toContain('own permission rules apply, not Ikenga’s');
		fireEvent.click(button('Stay here'));
		expect(openTerminal).not.toHaveBeenCalled();
		fireEvent.click(button('Open in terminal'));
		const buttons = screen.getAllByRole('button', { name: 'Open in terminal' });
		fireEvent.click(buttons.at(-1)!);
		await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
		expect(show.mock.calls[0][0]).toBe(terminal);
	});

	it('warns that OpenCode acts there without asking, and that waiting messages wait', () => {
		const queue = [
			{ client_id: 'a', text: 'one' },
			{ client_id: 'b', text: 'two' },
		];
		mocks.view = view({ queue, held: 'cancelled' }, { engine_id: 'opencode', mode: 'plan' });
		render(<Conversation sessionId="s" onShowTerminal={vi.fn()} />);
		fireEvent.click(button('Open in terminal'));
		const { textContent } = screen.getByRole('dialog');
		expect(textContent).toContain('without asking');
		expect(textContent).toContain('Plan only doesn’t apply there');
		expect(textContent).toContain('Your 2 waiting messages stay here');
	});

	it('says what Codex may do there without asking', () => {
		mocks.view = view({}, { engine_id: 'codex' });
		render(<Conversation sessionId="s" onShowTerminal={vi.fn()} />);
		fireEvent.click(button('Open in terminal'));
		expect(screen.getByRole('dialog').textContent).toContain('not change files or use the network');
	});

	it('shows nothing when it is refused', async () => {
		openTerminal.mockResolvedValue(null);
		mocks.view = view();
		const show = vi.fn();
		render(<Conversation sessionId="s" onShowTerminal={show} />);
		fireEvent.click(button('Open in terminal'));
		fireEvent.click(screen.getAllByRole('button', { name: 'Open in terminal' }).at(-1)!);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(show).not.toHaveBeenCalled();
	});

	it('is not offered on a phone, or for an engine that can’t', () => {
		mocks.view = view();
		render(<Conversation sessionId="s" touch />);
		none('Open in terminal');
		cleanup();
		mocks.view = view({
			capabilities: { open_in_terminal: false, set_model: true, modes: [] },
		} as never);
		render(<Conversation sessionId="s" onShowTerminal={vi.fn()} />);
		none('Open in terminal');
	});

	it.each([
		[{ state: 'running' as const }, 'Available when Claude finishes'],
		[{ turns: [] }, 'Available after the first message'],
		[{ can: { send: false, set_mode: false, reason: 'view_only' as const } }, 'only read'],
		[{ problem: { kind: 'offline' as const } }, 'Not connected'],
	])('says why not just now', (over, why) => {
		expect(terminalOffer(view(over))?.blocked).toContain(why);
	});
	it('is offered for one that began in a terminal and has no message yet', () => {
		const between = { ...view().turns[0], prompt: null };
		expect(terminalOffer(view({ turns: [between] }))).toEqual({ blocked: null });
	});
});

describe('while it is there', () => {
	it('says where, shows it again, and ends it only after asking', () => {
		mocks.view = away();
		const show = vi.fn();
		render(<Conversation sessionId="s" onShowTerminal={show} />);
		expect(screen.queryByRole('combobox')).toBeNull();
		expect(screen.getByRole('note').textContent).toContain('Ned’s laptop');
		none('Open in terminal');
		fireEvent.click(button('Show terminal'));
		expect(show).toHaveBeenCalledWith(terminal, expect.objectContaining({ id: 's' }));

		fireEvent.click(button('Continue here'));
		expect(screen.getByRole('dialog').textContent).toContain('still running');
		expect(takeBack).not.toHaveBeenCalled();
		fireEvent.click(button('Leave it running'));
		expect(takeBack).not.toHaveBeenCalled();
		fireEvent.click(button('Continue here'));
		fireEvent.click(button('End it and continue here'));
		expect(takeBack).toHaveBeenCalledTimes(1);
	});

	it('can be brought back from a phone, which has no terminal to show', () => {
		mocks.view = away();
		render(<Conversation sessionId="s" touch />);
		none('Show terminal');
		expect(button('Continue here')).toBeTruthy();
	});

	it('is honest about a terminal that nobody can see any more', () => {
		mocks.view = away({ terminal: { ...terminal, pty_id: null } });
		render(<Conversation sessionId="s" onShowTerminal={vi.fn()} />);
		none('Show terminal');
		expect(screen.getByRole('note').textContent).toContain('still running in it');
	});

	it('says why it couldn’t be brought back', () => {
		mocks.view = away({ refused: { code: 'terminal_running', message: 'Claude didn’t stop.' } });
		render(<Conversation sessionId="s" />);
		expect(screen.getByRole('alert').textContent).toBe('Claude didn’t stop.');
	});

	it('leaves someone who can only read without a way to end it', () => {
		mocks.view = away({ can: { send: false, set_mode: false, reason: 'view_only' } });
		render(<Conversation sessionId="s" onShowTerminal={vi.fn()} />);
		none('Continue here');
		expect(screen.getByText('In a terminal')).toBeTruthy();
	});
});
