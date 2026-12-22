// docs/chat/spec.md §6.4: a reconnecting device gets every event once, in
// order, and a prompt it had to send twice carries the same `client_id`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./index', () => ({ transportToken: () => null, withShareQuery: (u: string) => u }));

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

const last = () => FakeSocket.all[FakeSocket.all.length - 1]!;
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

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('WebSocket', FakeSocket);
	FakeSocket.all = [];
	connectionStateStore.__reset();
	got = [];
	chat = new ChatWebSocketClient('s1', (m) => got.push(m));
	chat.connect();
	last().open();
});

afterEach(() => {
	chat.disconnect();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function reconnect() {
	last().drop();
	await vi.advanceTimersByTimeAsync(1000);
	last().open();
}

describe('ChatWebSocketClient', () => {
	it('asks for what came after the last event it handed on', async () => {
		expect(last().sent).toEqual([{ type: 'attach' }]);
		last().say(hello('e1'));
		last().say(event(1));
		last().say(event(2));
		await reconnect();
		expect(FakeSocket.all).toHaveLength(2);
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
		expect(last().sent).toEqual([{ type: 'attach' }]);
	});

	it('gives up on a conversation that is not there', async () => {
		last().drop(CHAT_CLOSE_NOT_FOUND);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.all).toHaveLength(1);
		expect(chat.connectionState).toBe('disconnected');
	});

	it('counts a running turn, whoever started it', () => {
		const turns = () => connectionStateStore.get().activeAgentTurns;
		last().say(hello('e1', 0, 'needs_you'));
		expect(turns()).toBe(1);
		last().say({ type: 'state', session: { state: 'idle' } });
		expect(turns()).toBe(0);
	});
});
