import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	sessionEvents: vi.fn(),
	sessionRename: vi.fn(),
	sessionArchive: vi.fn(),
	sessionDelete: vi.fn(),
	sessionOpenTerminal: vi.fn(),
	sessionTakeBack: vi.fn(),
	permissionDecide: vi.fn(),
}));
vi.mock('@/lib/transport/index', () => ({
	isTauri: () => false,
	transportToken: () => null,
	withShareQuery: (u: string) => u,
}));
vi.mock('@/lib/tauri-cmd', () => mocks);
vi.mock('@/lib/access/client', () => ({
	permissionDecide: mocks.permissionDecide,
	parseAccessError: (e: unknown) => ({
		code: null,
		message: e instanceof Error ? e.message : String(e),
	}),
}));

import type { Ask } from './contract';
import { sessionStore } from './session-store';
import { useSession } from './use-session';

class FakeSocket {
	static all: FakeSocket[] = [];
	static OPEN = 1;
	readyState = 0;
	onopen: (() => void) | null = null;
	onclose: ((e: { code: number; reason: string }) => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	sent: any[] = [];
	constructor() {
		FakeSocket.all.push(this);
	}
	send(raw: string) {
		this.sent.push(JSON.parse(raw));
	}
	close() {}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	drop(code = 1006) {
		this.readyState = 3;
		this.onclose?.({ code, reason: '' });
	}
	say(...messages: unknown[]) {
		for (const m of messages) this.onmessage?.({ data: JSON.stringify(m) });
	}
}
const socket = () => FakeSocket.all.at(-1)!;
const row = (more = {}) => ({
	id: 's',
	engine_id: 'claude-code',
	title: 'T',
	cwd: '/p',
	state: 'idle',
	...more,
});
const hello = (more = {}) => ({
	type: 'hello',
	epoch: 'e1',
	first_seq: 1,
	last_seq: 0,
	after_seq: 0,
	session: row(),
	turn_started_at: null,
	controller: 'conversation',
	capabilities: {},
	can: { send: true, set_mode: true, reason: null },
	...more,
});
const event = (seq: number, e: object) => ({ type: 'event', seq, time: seq, event: e });
const turn = (n: number, seq: number, text = `p${n}`) => [
	event(seq, { type: 'turn_started', turn_id: `t${n}` }),
	event(seq + 1, { type: 'user_message', client_id: `c${n}`, content: [{ type: 'text', text }] }),
	event(seq + 2, { type: 'turn_ended', turn_id: `t${n}`, reason: 'end_turn' }),
];
const settle = () => act(() => vi.advanceTimersByTimeAsync(50));
let n = 0;
const open = () => {
	const id = `s${n++}`;
	const hook = renderHook(() => useSession(id));
	act(() => socket().open());
	return { id, ...hook, view: () => hook.result.current };
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('WebSocket', FakeSocket);
	FakeSocket.all = [];
	for (const m of Object.values(mocks)) m.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
	cleanup();
	await vi.advanceTimersByTimeAsync(5000);
	vi.useRealTimers();
});

describe('useSession', () => {
	it('takes on what another engine can do when it gets the conversation', () => {
		const { view } = open();
		act(() => socket().say(hello({ capabilities: { modes: ['autoReview'] } })));
		act(() => view().actions.switchEngine('codex', null));
		expect(socket().sent.at(-1)).toEqual({ type: 'switch_engine', engine: 'codex' });
		const session = row({ engine_id: 'codex' });
		const state = { type: 'state', controller: 'conversation', turn_started_at: null, session };
		act(() => socket().say({ ...state, capabilities: { modes: ['plan'] } }));
		expect(view().session?.engine_id).toBe('codex');
		expect(view().capabilities?.modes).toEqual(['plan']);
	});

	it('shares one connection, and keeps it when a view is replaced', async () => {
		const a = open();
		const b = renderHook(() => useSession(a.id));
		act(() => socket().say(hello({ last_seq: 3 }), ...turn(1, 1)));
		await settle();
		expect(FakeSocket.all).toHaveLength(1);
		expect(b.result.current).toBe(a.view());
		expect(a.view().turns).toHaveLength(1);
		a.unmount();
		b.unmount();
		const c = renderHook(() => useSession(a.id));
		expect(FakeSocket.all).toHaveLength(1);
		expect(c.result.current.turns).toHaveLength(1);
	});

	it('says which terminal has it, and what a refusal to bring it back was', async () => {
		const { id, view } = open();
		const terminal = { terminal_id: 't', pty_id: 'p', since: 1, by: { via: 'operator' } };
		act(() => socket().say(hello()));
		expect(view().terminal).toBeNull();
		mocks.sessionOpenTerminal.mockResolvedValue(terminal);
		await act(async () => expect(await view().actions.openTerminal()).toBe(terminal));
		expect(mocks.sessionOpenTerminal).toHaveBeenCalledWith(id);
		const away = { session: row({ state: 'in_terminal' }), turn_started_at: null };
		act(() =>
			socket().say(event(1, { type: 'terminal_opened', message: 'Continued in a terminal.' }), {
				type: 'state',
				controller: 'terminal',
				terminal,
				...away,
			})
		);
		expect(view()).toMatchObject({ state: 'in_terminal', terminal });
		expect(view().turns[0].items[0]).toMatchObject({
			type: 'notice',
			code: 'terminal_opened',
			text: 'Continued in a terminal.',
		});
		mocks.sessionTakeBack.mockRejectedValue(
			new Error('session_take_back: terminal_running: Claude didn’t stop.')
		);
		await act(() => view().actions.takeBack());
		expect(mocks.sessionTakeBack).toHaveBeenCalledWith(id, true);
		expect(view().refused).toEqual({ code: 'terminal_running', message: 'Claude didn’t stop.' });
		act(() => socket().say({ type: 'state', controller: 'conversation', ...away, session: row() }));
		expect(view().terminal).toBeNull();
	});

	it('knows where else it goes, and that a command is no turn', () => {
		const { view } = open();
		const reach = {
			remote_control: { state: 'on', url: 'https://claude.ai/code/s1' },
			chrome: false,
		};
		act(() => socket().say(hello()));
		expect(view().reach).toBeNull();
		const commands = [{ name: 'compact', description: 'Free up context' }];
		act(() => socket().say({ type: 'commands', commands }));
		expect(view().commands).toEqual(commands);
		act(() => view().actions.send('/remote-control', []));
		const { client_id } = socket().sent.at(-1) as { client_id: string };
		expect(view().sending).toHaveLength(1);
		act(() =>
			socket().say(
				event(1, { type: 'notice', code: 'command', message: '/remote-control', client_id }),
				event(2, {
					type: 'notice',
					code: 'remote_control',
					message: 'It is on.',
					url: 'https://claude.ai/code/s1',
				}),
				{
					type: 'state',
					controller: 'conversation',
					session: row(),
					turn_started_at: null,
					reach,
				}
			)
		);
		expect(view().sending).toEqual([]);
		expect(view().reach).toEqual(reach);
		expect(view().turns[0].prompt).toBeNull();
		expect(view().turns[0].items).toMatchObject([
			{ code: 'command', text: '/remote-control', clientId: client_id },
			{ code: 'remote_control', url: 'https://claude.ai/code/s1' },
		]);
	});

	it('knows an empty conversation from one that is loading', () => {
		const { view } = open();
		// What the server says of a log with nothing in it.
		act(() => socket().say(hello({ first_seq: 0, last_seq: 0 })));
		expect(view()).toMatchObject({ turns: [], hasEarlier: false });
	});

	it('says history is still coming, then pages back', async () => {
		const { view } = open();
		act(() => socket().say(hello({ last_seq: 6, after_seq: 3 })));
		expect(view()).toMatchObject({ turns: [], hasEarlier: true });
		act(() => socket().say(...turn(2, 4)));
		await settle();
		expect(view()).toMatchObject({ hasEarlier: true });
		mocks.sessionEvents.mockResolvedValue({ epoch: 'e1', events: turn(1, 1) });
		await act(() => Promise.all([view().loadEarlier(), view().loadEarlier()]).then(() => {}));
		expect(mocks.sessionEvents).toHaveBeenCalledTimes(1);
		expect(mocks.sessionEvents.mock.calls[0][1]).toMatchObject({ beforeSeq: 4 });
		expect(view().turns.map((t) => t.id)).toEqual(['t1', 't2']);
		expect(view().hasEarlier).toBe(false);
	});

	it('clears on a reset', async () => {
		const { view } = open();
		act(() => socket().say(hello({ last_seq: 3 }), ...turn(1, 1)));
		await settle();
		act(() => socket().say({ type: 'reset', epoch: 'e2', after_seq: 0 }, ...turn(9, 1)));
		await settle();
		expect(view().turns.map((t) => t.id)).toEqual(['t9']);
	});

	it('fetches what an open request is about', async () => {
		const { view } = open();
		mocks.sessionEvents.mockResolvedValue({
			epoch: 'e1',
			events: [
				event(1, { type: 'turn_started', turn_id: 't' }),
				event(2, {
					sessionUpdate: 'tool_call',
					toolCallId: 'x',
					kind: 'execute',
					rawInput: { command: 'ls' },
					_meta: { ikenga: { toolName: 'Bash' } },
				}),
			],
		});
		act(() =>
			socket().say(
				hello({ last_seq: 3, after_seq: 2 }),
				event(3, { type: 'ask_opened', request_id: 'r', tool: 'Bash', tool_call_id: 'x' })
			)
		);
		await settle();
		expect(view().turns[0].items).toMatchObject([{ type: 'ask', ask: { target: 'ls' } }]);
	});

	it('shows a prompt as being sent until it is drawn or refused', async () => {
		const { view } = open();
		act(() => socket().say(hello()));
		act(() => view().actions.send('hey', []));
		const { client_id } = socket().sent.at(-1);
		expect(view().sending).toEqual([{ clientId: client_id, text: 'hey' }]);
		act(() => socket().say({ type: 'ack', re: 'prompt', client_id, status: 'running' }));
		expect(view().sending).toHaveLength(1);
		act(() => socket().say(event(1, { type: 'user_message', client_id, content: [] })));
		await settle();
		expect(view().sending).toEqual([]);
		act(() => view().actions.send('again', []));
		const second = socket().sent.at(-1).client_id;
		act(() =>
			socket().say({
				type: 'error',
				re: 'prompt',
				client_id: second,
				code: 'too_large',
				message: 'Too long.',
			})
		);
		expect(view()).toMatchObject({
			sending: [],
			refused: { code: 'too_large', message: 'Too long.' },
		});
		act(() => view().actions.stop());
		expect(view().refused).toBeNull();
		expect(socket().sent.at(-1)).toEqual({ type: 'cancel' });
	});

	it('gets the engine ready where one may send, and says nothing when it can’t', () => {
		const { view } = open();
		act(() => view().actions.prepare());
		act(() => socket().say(hello()));
		act(() => view().actions.prepare());
		expect(socket().sent.filter((m) => m.type === 'prepare')).toHaveLength(1);
		act(() => socket().say({ type: 'error', re: 'prepare', code: 'invalid_request' }));
		expect(view().refused).toBeNull();

		const other = open();
		const can = { send: false, set_mode: false, reason: 'view_only' };
		act(() => socket().say(hello({ can })));
		act(() => other.view().actions.prepare());
		expect(socket().sent.some((m) => m.type === 'prepare')).toBe(false);
	});

	it('never keeps a message written while not connected', () => {
		const { view } = open();
		act(() => socket().say(hello()));
		act(() => socket().drop());
		expect(view().problem).toMatchObject({ kind: 'reconnecting', attempt: 1 });
		act(() => view().actions.send('later', []));
		expect(view()).toMatchObject({ sending: [], refused: { code: 'not_connected' } });
		act(() => void vi.advanceTimersByTime(1000));
		act(() => socket().open());
		expect(socket().sent.map((m) => m.type)).toEqual(['attach']);
		expect(view().problem).toBeNull();
	});

	it('tells gone from refused', () => {
		const a = open();
		act(() => socket().say({ type: 'error', code: 'not_found', message: 'x' }));
		act(() => socket().drop(4404));
		expect(a.view().problem).toEqual({ kind: 'gone' });
		const b = open();
		act(() => socket().say({ type: 'error', code: 'unavailable', message: 'Off.' }));
		act(() => socket().drop(4404));
		expect(b.view().problem).toEqual({ kind: 'refused', message: 'Off.' });
	});

	it('says why this device may not', () => {
		const { view } = open();
		act(() => socket().say(hello({ can: { send: false, set_mode: false, reason: 'view_only' } })));
		act(() => view().actions.send('x', []));
		expect(view().refused?.code).toBe('view_only');
		expect(socket().sent).toHaveLength(1);
	});

	it('decides through permission_decide, and reports a refusal', async () => {
		const { view } = open();
		act(() => socket().say(hello()));
		const ask = { id: 'r', notificationId: 7 } as Ask;
		await act(() => view().actions.decide(ask, true));
		expect(mocks.permissionDecide).toHaveBeenCalledWith(7, 'allow_once');
		mocks.permissionDecide.mockRejectedValue(
			new Error('permission_decide: conflict: Already answered.')
		);
		await expect(view().actions.decide(ask, false)).rejects.toThrow(/^Already answered\.$/);
		expect(view().refused).toBeNull();
	});

	it('renames, and is gone once deleted', async () => {
		const { view } = open();
		act(() => socket().say(hello()));
		await act(() => view().actions.rename('New'));
		expect(view().session?.title).toBe('New');
		await act(() => view().actions.remove());
		expect(view().problem).toEqual({ kind: 'gone' });
	});

	/** A log of one-turn conversations: turn n is events 3n-2 to 3n. */
	const server = (turns: number) => {
		const all = Array.from({ length: turns }, (_, i) => turn(i + 1, i * 3 + 1)).flat();
		mocks.sessionEvents.mockImplementation(
			async (_: string, { beforeSeq = 1e9, limit = 200 } = {}) => ({
				epoch: 'e1',
				events: all.filter((e) => e.seq < beforeSeq).slice(-limit),
			})
		);
		return {
			/** What a device gets on connecting: the last `recent` events. */
			hello: (recent: number) => [
				hello({ last_seq: all.length, after_seq: all.length - recent }),
				...all.slice(-recent),
			],
		};
	};
	const ids = (turns: { id: string }[]) => turns.map((t) => t.id);

	it('goes to a message that is there without fetching, asked before it connected', async () => {
		const { view, id } = open();
		const { hello } = server(2);
		sessionStore(id).goTo(2, 'p1');
		act(() => socket().say(...hello(6)));
		await settle();
		expect(view()).toMatchObject({ past: null, goal: { key: 'p:t1', words: 'p1' } });
		expect(mocks.sessionEvents).not.toHaveBeenCalled();
		const first = view().goal!.n;
		act(() => sessionStore(id).goTo(2, 'p1'));
		expect(view().goal!.n).toBeGreaterThan(first);
	});

	it('goes far back in one page, and follows the newest all the while', async () => {
		const { view, id } = open();
		const { hello } = server(2000);
		act(() => socket().say(...hello(30)));
		await settle();
		await act(async () => sessionStore(id).goTo(302, 'p101'));
		expect(mocks.sessionEvents).toHaveBeenCalledTimes(1);
		expect(view().goal).toMatchObject({ key: 'p:t101' });
		const past = view().past!;
		expect(ids(past.turns)).toContain('t101');
		expect(past.turns.length).toBeLessThan(100);
		expect(past.hasEarlier).toBe(true);
		// `turns` is still the end, and grows.
		expect(view().turns).toHaveLength(10);
		act(() => socket().say(...turn(2001, 6001)));
		await settle();
		expect(view().turns).toHaveLength(11);
		expect(view().past).toBe(past);

		await act(() => past.loadLater());
		await act(() => view().past!.loadEarlier());
		const more = ids(view().past!.turns);
		expect(more.length).toBeGreaterThan(past.turns.length + 100);
		expect(new Set(more).size).toBe(more.length);
		act(() => view().past!.leave());
		expect(view().past).toBeNull();
		expect(view().turns).toHaveLength(11);
	});

	it('joins the newest messages once it reaches them', async () => {
		const { view, id } = open();
		const { hello } = server(200);
		act(() => socket().say(...hello(30)));
		await settle();
		await act(async () => sessionStore(id).goTo(302, 'p'));
		expect(view().past).not.toBeNull();
		await act(() => view().past!.loadLater());
		expect(view().past).toBeNull();
		const all = ids(view().turns);
		expect(all.at(-1)).toBe('t200');
		// No gap where they met.
		const from = Number(all.find((t) => t.startsWith('t'))!.slice(1));
		expect(all.filter((t) => t.startsWith('t'))).toEqual(
			Array.from({ length: 201 - from }, (_, i) => `t${from + i}`)
		);
	});

	it('comes back to the newest when a message is sent', async () => {
		const { view, id } = open();
		const { hello } = server(2000);
		act(() => socket().say(...hello(30)));
		await settle();
		await act(async () => sessionStore(id).goTo(2, 'p1'));
		expect(view().past).not.toBeNull();
		act(() => view().actions.send('hey', []));
		expect(view()).toMatchObject({ past: null, sending: [{ text: 'hey' }] });
	});

	it('says when a message can’t be loaded, and stays where it was', async () => {
		const { view, id } = open();
		const { hello } = server(2000);
		act(() => socket().say(...hello(30)));
		await settle();
		mocks.sessionEvents.mockRejectedValue(new Error('offline'));
		await act(async () => sessionStore(id).goTo(2, 'p1'));
		expect(view()).toMatchObject({ past: null, goal: null, refused: { code: 'not_loaded' } });
	});

	it('knows which row a streamed piece is in', async () => {
		const { view, id } = open();
		const piece = (seq: number, text: string) =>
			event(seq, {
				sessionUpdate: 'agent_message_chunk',
				messageId: 'm',
				content: { type: 'text', text },
			});
		act(() =>
			socket().say(
				hello({ last_seq: 4 }),
				event(1, { type: 'turn_started', turn_id: 't' }),
				piece(2, 'a'),
				piece(3, 'b'),
				piece(4, 'c')
			)
		);
		await settle();
		act(() => sessionStore(id).goTo(4, 'c'));
		expect(view().goal?.key).toBe('t:2');
		expect(view().turns[0].items[0].key).toBe('t:2');
	});
});
