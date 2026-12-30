import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ask-card', () => ({
	AskCard: ({ ask, blocked }: { ask: { target: string }; blocked: string | null }) => (
		<section>{`ask ${ask.target} ${blocked}`}</section>
	),
}));

import type { SessionEvent } from '@/lib/transport/chat-client';
import { spoken, whatToSay } from './announce';
import type { SessionView, Turn } from './contract';
import { failureOf } from './items';
import { turnsFromEvents } from './model';
import { blocksOf } from './reply';
import { ShowSpending } from './spending';
import { Timeline } from './timeline';

const turnsOf = (events: SessionEvent[]) =>
	turnsFromEvents(
		events.map((event, i) => ({ type: 'event', seq: i + 1, time: i * 1000 + 1, event })),
		'claude-code'
	);
const started: SessionEvent = { type: 'turn_started', turn_id: 't' };
const text = (t: string, messageId = 'm'): SessionEvent => ({
	sessionUpdate: 'agent_message_chunk',
	content: { type: 'text', text: t },
	messageId,
});
const call = (id: string, toolName: string, kind: string, rawInput: object): SessionEvent => ({
	sessionUpdate: 'tool_call',
	toolCallId: id,
	kind,
	title: toolName,
	content: [],
	rawInput,
	_meta: { ikenga: { toolName } },
});
const result = (id: string, out: string, status = 'completed'): SessionEvent => ({
	sessionUpdate: 'tool_call_update',
	toolCallId: id,
	status,
	content: [{ type: 'content', content: { type: 'text', text: out } }],
});
const send = vi.fn();
const view = (turns: Turn[], more: Partial<SessionView> = {}): SessionView =>
	({
		session: { id: 's', engine_id: 'claude-code', cwd: '/p' },
		state: 'idle',
		turns,
		queue: [],
		held: null,
		sending: [],
		refused: null,
		problem: null,
		hasEarlier: false,
		loadEarlier: async () => {},
		can: { send: true, set_mode: true, reason: null },
		actions: { send },
		...more,
	}) as unknown as SessionView;
const show = (events: SessionEvent[], more?: Partial<SessionView>) =>
	render(<Timeline view={view(turnsOf(events), more)} touch={false} onOpenFiles={() => {}} />);

beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			disconnect() {}
		}
	);
	send.mockReset();
});
afterEach(cleanup);

describe('Timeline', () => {
	it('shows links with their host, and no script, HTML or web image', () => {
		const { container } = show([
			started,
			text(
				'[docs](https://evil.example/x) [no](javascript:alert(1)) <img src=x onerror=1> ![pic](https://track.example/p.png)'
			),
		]);
		const links = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
		expect(links).toEqual(['https://evil.example/x']);
		expect(screen.getByText(/\(evil\.example\)/)).toBeTruthy();
		expect(container.querySelector('img')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Load image' }));
		const img = container.querySelector('img');
		expect(img?.getAttribute('src')).toBe('https://track.example/p.png');
		expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
	});

	it('opens a group with a failure in it, and a failed command says how', () => {
		show([
			started,
			call('1', 'Read', 'read', { file_path: '/p/a.ts' }),
			result('1', 'x'),
			call('2', 'Grep', 'search', { pattern: 'q' }),
			result('2', 'broke', 'failed'),
			call('3', 'Bash', 'execute', { command: 'make' }),
			result('3', 'Exit code 2\noops', 'failed'),
		]);
		expect(screen.getByRole('button', { name: /2 steps/ }).getAttribute('aria-expanded')).toBe(
			'true'
		);
		expect(screen.getByText('broke')).toBeTruthy();
		expect(screen.getByText('a.ts')).toBeTruthy();
		expect(screen.getByText(/^Failed, exit 2/)).toBeTruthy();
	});

	it('says why someone cannot answer, and when a request is not whole', () => {
		const cut = {
			...call('1', 'Bash', 'execute', { command: 'x' }),
			_meta: { ikenga: { toolName: 'Bash', truncated: true } },
		};
		show(
			[
				started,
				cut,
				{ type: 'ask_opened', request_id: 'r', notification_id: 1, tool_call_id: '1' },
			],
			{
				can: { send: true, set_mode: false, reason: null },
			}
		);
		expect(screen.getByText(/can send messages but not approve/)).toBeTruthy();
		expect(screen.getByText(/not all of the request/)).toBeTruthy();
	});

	it('offers a way on after a failure, only on the newest turn', () => {
		const failed = (id: string): SessionEvent[] => [
			{ type: 'turn_started', turn_id: id },
			{ type: 'user_message', content: [{ type: 'text', text: `do ${id}` }] },
			{ type: 'turn_ended', turn_id: id, reason: 'error', error: 'boom' },
		];
		show([...failed('a'), ...failed('b')], { state: 'failed' });
		const again = screen.getAllByRole('button', { name: 'Send it again' });
		expect(again).toHaveLength(1);
		fireEvent.click(again[0]);
		expect(send).toHaveBeenCalledWith('do b', []);
	});

	it('goes to what was looked for once, and gives it the focus', () => {
		const events = [started, text('First.', 'a'), text('The **log**in page.', 'b')];
		const turns = turnsOf(events);
		const goal = { key: 't:3', words: 'LOGIN page', n: 1e6 };
		const { container, rerender } = render(
			<Timeline view={view(turns, { goal })} touch={false} onOpenFiles={() => {}} />
		);
		const row = container.querySelector<HTMLElement>('[data-found]')!;
		expect(row.textContent).toBe('The login page.');
		expect(document.activeElement).toBe(row);
		act(() => row.blur());
		expect(container.querySelector('[data-found]')).toBeNull();
		rerender(<Timeline view={view([...turns], { goal })} touch={false} onOpenFiles={() => {}} />);
		expect(document.activeElement).not.toBe(row);
	});

	it('an older part shows nothing of now, and offers the way back', () => {
		const leave = vi.fn();
		const loadLater = vi.fn(async () => {});
		const old = turnsOf([
			started,
			{ type: 'user_message', content: [{ type: 'text', text: 'long ago' }] },
			{ type: 'ask_opened', request_id: 'r', notification_id: 1, tool_call_id: '1' },
		]);
		const past = {
			turns: old,
			hasEarlier: false,
			loadEarlier: async () => {},
			loadLater,
			leave,
		};
		show([started, text('newest')], { past, state: 'running' });
		expect(screen.getByText('long ago')).toBeTruthy();
		expect(screen.getByText(/Jump to the latest messages to see whether/)).toBeTruthy();
		expect(document.querySelector('.tl-flow')!.textContent).not.toMatch(/newest|thinking/);
		// Its end is on screen, so what follows is fetched.
		expect(loadLater).toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Jump to latest' }));
		expect(leave).toHaveBeenCalled();
	});

	it('leaves out a cost it was not given', () => {
		show([started, { type: 'turn_ended', turn_id: 't', reason: 'end_turn', duration_ms: 2000 }]);
		expect(screen.getByText('Finished').parentElement?.textContent).toBe('Finished in 2 s');
	});
});

describe('words', () => {
	it('cuts Markdown only where a block has ended', () => {
		for (const s of [
			'a\n\nb',
			'```\na\n\nb\n```\n\nc',
			'- a\n\n- b\n\n  more\n\nc',
			'1. a\n\n2. b',
		]) {
			expect(blocksOf(s).join('\n').replace(/\s+/g, ' ')).toBe(s.replace(/\s+/g, ' '));
		}
		expect(blocksOf('a\n\nb')).toHaveLength(2);
		expect(blocksOf('```\na\n\nb\n```\n\nc')).toHaveLength(2);
		expect(blocksOf('- a\n\n- b\n\n  more\n\nc')).toHaveLength(2);
		expect(blocksOf('see [x]\n\n[x]: http://y')).toHaveLength(1);
	});

	it('reads out whole paragraphs once', () => {
		const heard = { said: new Map() };
		const say = (events: SessionEvent[]) => whatToSay(turnsOf(events), 'claude-code', heard);
		expect(say([started, text('Half a')])).toEqual([]);
		expect(say([started, text('Half a **line**.\n\nNext')])).toEqual(['Half a line.']);
		expect(
			say([
				started,
				text('Half a **line**.\n\nNext one.'),
				{ type: 'turn_ended', turn_id: 't', reason: 'end_turn', duration_ms: 3000 },
			])
		).toEqual(['Next one.', 'Finished in 3 s.']);
	});

	it('does not spell out code', () => {
		expect(spoken('Do `x`:\n```ts\nlet a;\n```\n[here](http://y)')).toBe('Do x: Code block. here');
	});

	it('says that a spending limit stopped it, with the way to Spending', () => {
		const seeSpending = vi.fn();
		const stopped = turnsOf([
			started,
			{ type: 'turn_ended', turn_id: 't', reason: 'end_turn', duration_ms: 1 },
			{ type: 'notice', code: 'spending_limit', message: 'This agent reached its limit.' },
		]);
		render(
			<ShowSpending value={seeSpending}>
				<Timeline view={view(stopped)} touch={false} onOpenFiles={() => {}} />
			</ShowSpending>
		);
		expect(screen.getByText('This agent reached its limit.')).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: 'See spending' }));
		expect(seeSpending).toHaveBeenCalledTimes(1);
	});

	it('names what went wrong', () => {
		const why = (reason: string, error: string | null) =>
			failureOf({ reason, error, durationMs: null } as NonNullable<Turn['end']>, 'codex')?.title;
		expect(why('error', 'usage limit reached')).toBe('Codex reached its usage limit');
		expect(why('error', 'Please run /login')).toBe('Codex isn’t signed in');
		expect(why('error', 'x')).toBe('Codex stopped with an error');
		expect(why('interrupted', null)).toBe('Codex stopped unexpectedly');
		expect(why('end_turn', null)).toBeUndefined();
	});

	it('says of the shared key what its owner has to do, not to sign in', () => {
		const why = (error: string, shared: boolean) =>
			failureOf({ reason: 'error', error, durationMs: null }, 'claude-code', shared);
		const reached =
			'API Error: 402 @nightly has reached its spending limit for this month ($25.00).';
		const limit = why(`${reached} The owner has been asked for more.`, true);
		expect(limit?.title).toBe('A spending limit stopped this');
		expect(limit?.code).toBe('spending_limit');
		expect(limit?.body).toMatch(/^The owner was asked/);
		expect(why(`${reached} The owner is keeping the limit until next month.`, true)?.body).toMatch(
			/^The owner is keeping the limit/
		);
		expect(why('What is left of the spending limit is set aside for answers.', true)?.title).toBe(
			'The rest of a spending limit is in use'
		);
		// Not being able to check a limit isn't a limit that was reached.
		expect(why("Ikenga couldn't check the spending limit.", true)?.title).toBe(
			'Claude stopped with an error'
		);
		expect(why("This can't use the shared Claude key any more.", true)?.title).toBe(
			'The shared key can’t be used here now'
		);
		expect(why('API Error: 401 authentication_error', true)?.title).toBe(
			'The shared key can’t be used here now'
		);
		expect(why('API Error: 401 authentication_error', false)?.title).toBe('Claude isn’t signed in');
		const codex = failureOf(
			{
				reason: 'error',
				error: "This can't use the shared OpenAI key any more.",
				durationMs: null,
			},
			'codex',
			true
		);
		expect(codex?.body).toMatch(/OpenAI turned it down.* your own Codex sign-in/);
	});
});
