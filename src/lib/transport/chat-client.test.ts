// docs/chat/spec.md §6.4: a reconnecting device gets every event once, in
// order, and a prompt it had to send twice carries the same `client_id`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ tauri: false }));
vi.mock('./index', () => ({
	isTauri: () => env.tauri,
	transportToken: () => null,
	withShareQuery: (u: string) => u,
}));
vi.mock('../tauri-cmd', () => ({
	sessionSocketOpen: (id: string, onFrame: (f: Frame) => void) => Desk.open(id, onFrame),
	sessionSocketSend: (id: string, message: string) => Desk.sent(id, message),
	sessionSocketClose: (id: string) => Desk.close(id),
}));

import type { SessionSocketFrame as Frame } from '../tauri-cmd';
import { CHAT_CLOSE_NOT_FOUND, type ChatServerMessage, ChatWebSocketClient } from './chat-client';
import { connectionStateStore } from './connection-state';

class FakeSocket {
	static all: FakeSocket[] = [];
	static OPEN = 1;
	readyState = 0;
	onopen: (() => void) | null = null;
	onclose: ((e?: { code: number; reason: string }) => void) | null = null;
	onerror: ((e: unknown) => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	sent: Record<string, unknown>[] = [];
	constructor(public url = '') {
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
	say(message: unknown) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
}

/** The desktop's three commands, one per connection. */
class Desk {
	static all: Desk[] = [];
	static closed: string[] = [];
	sent: Record<string, unknown>[] = [];
	id: string;
	private opened!: (id: string) => void;
	private refused!: (e: unknown) => void;
	readonly ready: Promise<string>;
	constructor(
		readonly sessionId: string,
		private readonly onFrame: (f: Frame) => void
	) {
		this.id = `socket-${Desk.all.push(this)}`;
		this.ready = new Promise((ok, no) => {
			this.opened = ok;
			this.refused = no;
		});
	}
	static open(id: string, onFrame: (f: Frame) => void) {
		return new Desk(id, onFrame).ready;
	}
	/** Slower the earlier it was sent, as `invoke` may be. */
	static async sent(id: string, message: string) {
		const desk = Desk.all.find((d) => d.id === id)!;
		if (desk.gone) throw new Error('session_socket_send: closed: This connection is closed.');
		await new Promise((r) => setTimeout(r, Math.max(1, 5 - desk.sent.length)));
		desk.sent.push(JSON.parse(message));
	}
	static async close(id: string) {
		Desk.all.find((d) => d.id === id)!.gone = true;
		Desk.closed.push(id);
	}
	gone = false;
	open() {
		this.opened(this.id);
	}
	refuse() {
		this.refused(new Error('no such command'));
	}
	drop(code = 1006) {
		this.gone = true;
		this.onFrame({ kind: 'close', code, reason: '' });
	}
	say(message: unknown) {
		this.onFrame({ kind: 'message', data: JSON.stringify(message) });
	}
}

type Line = FakeSocket | Desk;
const lines = (): Line[] => (env.tauri ? Desk.all : FakeSocket.all);
const last = () => lines()[lines().length - 1]!;
/** Let opening and sending finish: on the desktop both take a moment. */
const settle = () => vi.advanceTimersByTimeAsync(env.tauri ? 50 : 0);
const hello = (epoch: string, after_seq = 0, state = 'idle') => ({
	type: 'hello',
	epoch,
	after_seq,
	session: { state },
});
const event = (seq: number) => ({ type: 'event', seq, time: 0, event: { type: 'notice' } });

let got: ChatServerMessage[] = [];
let chat: ChatWebSocketClient;
const seqs = () => got.flatMap((m) => (m.type === 'event' ? [m.seq] : []));

async function start(tauri: boolean) {
	env.tauri = tauri;
	vi.useFakeTimers();
	vi.stubGlobal('WebSocket', FakeSocket);
	FakeSocket.all = [];
	Desk.all = [];
	Desk.closed = [];
	connectionStateStore.__reset();
	got = [];
	chat = new ChatWebSocketClient('s1', (m) => got.push(m));
	chat.connect();
	await settle();
	last().open();
	await settle();
}

afterEach(() => {
	chat.disconnect();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function reconnect() {
	last().drop();
	await vi.advanceTimersByTimeAsync(1000);
	last().open();
	await settle();
}

describe.each([
	{ over: 'the WebSocket', tauri: false },
	{ over: 'the desktop channel', tauri: true },
])('ChatWebSocketClient over $over', ({ tauri }) => {
	beforeEach(() => start(tauri));

	it('asks for what came after the last event it handed on', async () => {
		expect(last().sent).toEqual([{ type: 'attach' }]);
		last().say(hello('e1'));
		last().say(event(1));
		last().say(event(2));
		await reconnect();
		expect(lines()).toHaveLength(2);
		expect(last().sent[0]).toEqual({ type: 'attach', epoch: 'e1', after_seq: 2 });
		last().say(hello('e1', 2));
		last().say(event(2));
		last().say(event(3));
		expect(seqs()).toEqual([1, 2, 3]);
	});

	it('starts over on a reset', async () => {
		last().say(hello('e1'));
		last().say(event(1));
		await reconnect();
		last().say(hello('e2'));
		last().say({ type: 'reset', epoch: 'e2', after_seq: 0 });
		last().say(event(1));
		expect(seqs()).toEqual([1, 1]);
		await reconnect();
		expect(last().sent[0]).toEqual({ type: 'attach', epoch: 'e2', after_seq: 1 });
	});

	it('resends an unanswered prompt under the same id, an answered one never', async () => {
		const answered = chat.sendPrompt('one');
		const lost = chat.sendPrompt('two');
		last().say({ type: 'ack', re: 'prompt', client_id: answered, status: 'running' });
		await reconnect();
		const prompts = last().sent.filter((m) => m.type === 'prompt');
		expect(prompts).toEqual([
			{ type: 'prompt', client_id: lost, content: [{ type: 'text', text: 'two' }] },
		]);
		last().say({ type: 'error', re: 'prompt', client_id: lost, code: 'queue_full' });
		await reconnect();
		expect(last().sent.filter((m) => m.type === 'prompt')).toEqual([]);
	});

	it('does not keep a stop for later', async () => {
		last().drop();
		expect(chat.cancel()).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		last().open();
		await settle();
		expect(last().sent).toEqual([{ type: 'attach' }]);
	});

	it('gives up on a conversation that is not there', async () => {
		last().drop(CHAT_CLOSE_NOT_FOUND);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(lines()).toHaveLength(1);
		expect(chat.connectionState).toBe('disconnected');
	});

	it('counts a running turn, whoever started it', () => {
		const turns = () => connectionStateStore.get().activeAgentTurns;
		last().say(hello('e1', 0, 'needs_you'));
		expect(turns()).toBe(1);
		last().say({ type: 'state', session: { state: 'idle' } });
		expect(turns()).toBe(0);
	});

	it('sends in the order it was told', async () => {
		chat.sendPrompt('one', [], 'a');
		chat.cancel();
		await settle();
		expect(last().sent.map((m) => m.type)).toEqual(['attach', 'prompt', 'cancel']);
	});
});

describe('the desktop channel', () => {
	beforeEach(() => start(true));

	it('uses no WebSocket and says which conversation', () => {
		expect(FakeSocket.all).toHaveLength(0);
		expect(Desk.all.map((d) => d.sessionId)).toEqual(['s1']);
	});

	it('lets go of the connection when it leaves, after what it sent', async () => {
		chat.sendPrompt('one');
		chat.disconnect();
		await settle();
		expect(last().sent.map((m) => m.type)).toEqual(['attach', 'prompt']);
		expect(Desk.closed).toEqual(['socket-1']);
	});

	it('lets go of one that opens after it left', async () => {
		last().drop();
		await vi.advanceTimersByTimeAsync(1000);
		chat.disconnect();
		last().open();
		await settle();
		expect(Desk.closed).toEqual(['socket-1', 'socket-2']);
		expect(last().sent).toEqual([]);
	});

	it('reconnects when the host no longer has the connection', async () => {
		(last() as Desk).gone = true;
		const lost = chat.sendPrompt('one');
		await settle();
		expect(chat.connectionState).toBe('reconnecting');
		await vi.advanceTimersByTimeAsync(1000);
		last().open();
		await settle();
		expect(last().sent[1]).toMatchObject({ type: 'prompt', client_id: lost });
	});

	it('tries again when it could not be opened', async () => {
		last().drop();
		await vi.advanceTimersByTimeAsync(1000);
		(last() as Desk).refuse();
		await settle();
		expect(chat.connectionState).toBe('reconnecting');
	});
});
