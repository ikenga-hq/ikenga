import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ view: null as unknown }));
vi.mock('./use-session', () => ({ useSession: () => mocks.view }));
vi.mock('./composer', () => ({ Composer: () => <textarea aria-label="Message" /> }));
vi.mock('./file-viewer', () => ({
	FileViewer: ({ files, index }: { files: { name: string }[]; index: number }) => (
		<div role="dialog">{files[index].name}</div>
	),
}));

import { runCommand } from '@/lib/keymap/commands';
import type { SessionView } from './contract';
import { Conversation } from './conversation';

const file = (name: string, attachmentId: string | null) => ({
	attachmentId,
	path: `/p/${name}`,
	name,
	mime: 'application/pdf',
	size: 5,
});
const stop = vi.fn();
const view = (more: Partial<SessionView> = {}) =>
	({
		session: { id: 's', engine_id: 'claude-code', title: 'Fix it', cwd: '/p', archived_at: null },
		state: 'running',
		turns: [
			{
				id: 't',
				prompt: {
					text: 'x',
					attachments: [file('sent.pdf', 'a1')],
					from: null,
					at: 1,
					clientId: null,
				},
				items: [{ type: 'files', key: 'f', files: [file('made.pdf', null)] }],
				startedAt: 1,
				end: { reason: 'end_turn', error: null, durationMs: 1, totalUsd: 0.5 },
			},
		],
		queue: [],
		held: null,
		sending: [],
		refused: null,
		problem: null,
		hasEarlier: false,
		can: { send: true, set_mode: true, reason: null },
		actions: { stop },
		...more,
	}) as unknown as SessionView;

beforeEach(() => {
	stop.mockReset();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			disconnect() {}
		}
	);
});
afterEach(cleanup);

it('opens a project file beside it, and an attachment over it', async () => {
	mocks.view = view();
	const beside = vi.fn();
	render(<Conversation sessionId="s" onOpenFiles={beside} />);
	fireEvent.click(screen.getByRole('button', { name: 'Open made.pdf' }));
	expect(beside).toHaveBeenCalledTimes(1);
	fireEvent.click(screen.getByRole('button', { name: /Open sent.pdf/ }));
	expect(beside).toHaveBeenCalledTimes(1);
	expect((await screen.findByRole('dialog')).textContent).toBe('sent.pdf');
	// The keys are the viewer's now.
	screen.getByLabelText('Message').focus();
	runCommand({ command: 'conversation.stop', source: 'key' });
	expect(stop).not.toHaveBeenCalled();
});

it('stops once for one press, with the message box in focus', () => {
	mocks.view = view();
	render(<Conversation sessionId="s" />);
	screen.getByLabelText('Message').focus();
	runCommand({ command: 'conversation.stop', source: 'key' });
	expect(stop).toHaveBeenCalledTimes(1);
});

it('says when it is gone, with a way out and nothing left of it to use', () => {
	mocks.view = view({ problem: { kind: 'gone' } });
	const leave = vi.fn();
	render(<Conversation sessionId="s" onGone={leave} />);
	expect(screen.queryByText('$0.50')).toBeNull();
	expect(screen.queryByLabelText('Message')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Conversation actions' })).toBeNull();
	expect(leave).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole('button', { name: 'Close' }));
	expect(leave).toHaveBeenCalledTimes(1);
});

it('says what it runs on, by the engine’s name, and nothing where nobody was asked', () => {
	const on = (account?: 'shared' | 'own' | null, engine_id = 'claude-code') => {
		const v = view();
		mocks.view = { ...v, session: { ...v.session, account, engine_id } };
		const { container, unmount } = render(<Conversation sessionId="s" />);
		const words = container.querySelector('.tl-ti p')?.textContent;
		unmount();
		return words;
	};
	expect(on('shared')).toBe('Claude, shared key, p');
	expect(on('own')).toBe('Claude, own sign-in, p');
	expect(on(null)).toBe('Claude, p');
	expect(on()).toBe('Claude, p');
	// Another engine that has it now uses neither account.
	expect(on('shared', 'codex')).toBe('Codex, p');
});
