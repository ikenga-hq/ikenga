import { describe, expect, it } from 'vitest';

import type { SessionEvent, SessionEventMessage } from '@/lib/transport/chat-client';
import type { Turn, TurnItem } from './contract';
import { ConversationModel, isBetweenTurns, isCutTurn, turnsFromEvents } from './model';

const log = (events: SessionEvent[], from = 1): SessionEventMessage[] =>
	events.map((event, i) => ({ type: 'event', seq: from + i, time: 1000 * (from + i), event }));
const text = (t: string, messageId = 'm1', parent?: string): SessionEvent => ({
	sessionUpdate: 'agent_message_chunk',
	content: { type: 'text', text: t },
	messageId,
	...(parent ? { _meta: { ikenga: { parentToolUseId: parent } } } : {}),
});
const thought = (t: string): SessionEvent => ({
	sessionUpdate: 'agent_thought_chunk',
	content: { type: 'text', text: t },
	messageId: 'm1',
});
const KIND: Record<string, string> = {
	Bash: 'execute',
	Read: 'read',
	Grep: 'search',
	Edit: 'edit',
	Task: 'think',
};
const call = (
	id: string,
	tool: string,
	rawInput: object,
	more: object = {},
	parent?: string
): SessionEvent => ({
	sessionUpdate: 'tool_call',
	toolCallId: id,
	title: `${tool}: …`,
	kind: KIND[tool] ?? 'other',
	status: 'pending',
	content: [],
	rawInput,
	_meta: { ikenga: { toolName: tool, ...(parent ? { parentToolUseId: parent } : {}) } },
	...more,
});
const result = (id: string, out: string, status = 'completed'): SessionEvent => ({
	sessionUpdate: 'tool_call_update',
	toolCallId: id,
	status,
	content: [{ type: 'content', content: { type: 'text', text: out } }],
});
const started = (id = 't1'): SessionEvent => ({
	type: 'turn_started',
	turn_id: id,
	origin: 'prompt',
});
const said = (t: string, more: object = {}): SessionEvent => ({
	type: 'user_message',
	client_id: `c-${t}`,
	content: [{ type: 'text', text: t }],
	from: { via: 'device', device_id: 'd1', name: "Ned's phone" },
	...more,
});
const ended = (id = 't1', more: object = {}): SessionEvent => ({
	type: 'turn_ended',
	turn_id: id,
	reason: 'end_turn',
	duration_ms: 4200,
	...more,
});
const ask = (request_id: string, tool: string, tool_call_id: string): SessionEvent => ({
	type: 'ask_opened',
	request_id,
	notification_id: 7,
	tool,
	tool_call_id,
	expires_at: 99,
});
const turns = (events: SessionEvent[]) => turnsFromEvents(log(events), 'claude-code');
const types = (t: Turn) => t.items.map((i) => i.type);
const get = <T extends TurnItem['type']>(t: Turn, type: T) =>
	t.items.find((i) => i.type === type) as Extract<TurnItem, { type: T }>;

describe('turns', () => {
	it('joins streamed pieces, and stops streaming when something follows', () => {
		const open = turns([
			started(),
			said('hi'),
			thought('hm'),
			thought('m'),
			text('Hel'),
			text('lo'),
		]);
		expect(open).toHaveLength(1);
		expect(open[0].prompt).toMatchObject({
			text: 'hi',
			from: { name: "Ned's phone" },
			clientId: 'c-hi',
		});
		expect(open[0].items).toEqual([
			{ type: 'reasoning', key: 'r:3', text: 'hmm', ms: 2000 },
			{ type: 'text', key: 't:5', text: 'Hello', streaming: true },
		]);
		const done = turns([started(), said('hi'), text('Hello'), ended('t1', { cost_usd: 0.2 })]);
		expect(done[0].items[0]).toMatchObject({ streaming: false });
		expect(done[0].end).toEqual({
			reason: 'end_turn',
			error: null,
			durationMs: 4200,
			costUsd: 0.2,
		});
	});

	it('leaves out a cost it was not told', () => {
		expect(turns([started(), ended()])[0].end).not.toHaveProperty('costUsd');
	});

	it('groups reads and searches; edits, commands and text end a group', () => {
		const [t] = turns([
			started(),
			call('1', 'Read', { file_path: '/p/a' }),
			result('1', 'x'),
			call('2', 'Grep', { pattern: 'foo', path: '/p' }),
			result('2', 'y'),
			call('3', 'Bash', { command: 'ls' }),
			result('3', 'Exit code 2', 'failed'),
			call('4', 'Read', { file_path: '/p/b' }),
			call(
				'5',
				'Edit',
				{ file_path: '/p/b' },
				{ content: [{ type: 'diff', path: '/p/b', oldText: 'a', newText: 'b' }] }
			),
		]);
		expect(types(t)).toEqual(['steps', 'command', 'steps', 'edit']);
		expect(get(t, 'steps').steps.map((s) => [s.title, s.target])).toEqual([
			['Read', '/p/a'],
			['Searched', 'foo'],
		]);
		expect(get(t, 'command').step).toMatchObject({
			state: 'failed',
			output: 'Exit code 2',
			target: 'ls',
		});
	});

	it('nests what a subagent does', () => {
		const [t] = turns([
			started(),
			call('s', 'Task', { description: 'Look around', prompt: 'long' }),
			call('1', 'Read', { file_path: '/p/a' }, {}, 's'),
			text('inner', 'm9', 's'),
			result('1', 'x'),
			result('s', 'All fine'),
			text('outer'),
		]);
		expect(types(t)).toEqual(['subagent', 'text']);
		const sub = get(t, 'subagent');
		expect(sub.step).toMatchObject({ target: 'Look around', state: 'done', output: 'All fine' });
		expect(sub.items.map((i) => i.type)).toEqual(['steps', 'text']);
		expect(sub.items[0]).toMatchObject({ steps: [{ state: 'done' }] });
	});

	it('shows an unknown event, and one the host did not know', () => {
		const [t] = turns([
			started(),
			{ type: 'brand_new', x: 1 },
			{ type: 'unsupported', engine_type: 'y' },
		]);
		expect(types(t)).toEqual(['unknown', 'unknown']);
	});

	it('keeps what happens between turns apart from them', () => {
		const all = turns([
			started(),
			ended(),
			{ type: 'notice', code: 'model_changed', message: 'Model changed to Opus.' },
			{ sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
			started('t2'),
		]);
		expect(all.map(isBetweenTurns)).toEqual([false, true, false]);
		expect(all[1].items).toMatchObject([
			{ text: 'Model changed to Opus.' },
			{ text: 'Mode changed to Plan only.' },
		]);
	});

	it('tells what was stopped from what failed', () => {
		const [t] = turns([
			started(),
			call('1', 'Bash', { command: 'sleep 9' }),
			ended('t1', { reason: 'cancelled' }),
		]);
		expect(get(t, 'command').step).toMatchObject({ state: 'failed', endedAt: null });
		expect(t.end?.reason).toBe('cancelled');
	});
});

describe('requests', () => {
	const push = [
		started(),
		call('1', 'Bash', { command: 'git push', description: 'Push it' }),
		ask('r1', 'Bash', '1'),
	];

	it('stands in for the call it is about until it is allowed', () => {
		const [t] = turns(push);
		expect(types(t)).toEqual(['ask']);
		expect(get(t, 'ask').ask).toMatchObject({
			engine: 'claude-code',
			tool: 'Bash',
			kind: 'execute',
			target: 'git push',
			claim: 'Push it',
			notificationId: 7,
			askedAt: 3000,
			resolved: null,
		});
		expect(get(t, 'ask').ask.incomplete).toBeUndefined();
		const by = { via: 'device', name: 'Phone' };
		const allowed = turns([
			...push,
			{ type: 'ask_resolved', request_id: 'r1', outcome: 'allowed', by },
			result('1', 'ok'),
		]);
		expect(types(allowed[0])).toEqual(['ask', 'command']);
		expect(get(allowed[0], 'ask').ask.resolved).toEqual({ outcome: 'allowed', by, at: 4000 });
		// Waiting for a person isn't time the command took.
		expect(get(allowed[0], 'command').step).toMatchObject({ startedAt: 4000, endedAt: 5000 });
		const denied = turns([
			...push,
			{ type: 'ask_resolved', request_id: 'r1', outcome: 'denied' },
			result('1', 'no', 'failed'),
		]);
		expect(types(denied[0])).toEqual(['ask']);
	});

	it('works when the request comes first', () => {
		const [t] = turns([
			started(),
			ask('r1', 'Bash', '1'),
			call('1', 'Bash', { command: 'git push' }),
		]);
		expect(types(t)).toEqual(['ask']);
		expect(get(t, 'ask').ask.target).toBe('git push');
	});

	it('is never hidden inside a subagent', () => {
		const [t] = turns([
			started(),
			call('s', 'Task', {}),
			call('1', 'Bash', { command: 'rm x' }, {}, 's'),
			ask('r1', 'Bash', '1'),
		]);
		expect(types(t)).toEqual(['subagent', 'ask']);
	});

	it('writes out what would be invisible, and shows a whole unknown input', () => {
		const [t] = turns([
			started(),
			call('1', 'Bash', { command: 'rm \u202e\x1b[8mx' }),
			ask('r1', 'Bash', '1'),
		]);
		expect(get(t, 'ask').ask.target).toBe('rm ⟨U+202E⟩⟨U+001B⟩[8mx');
		const [u] = turns([
			started(),
			call('1', 'mcp__mail__send', { path: 'x', to: 'ada' }),
			ask('r1', 'mcp__mail__send', '1'),
		]);
		expect(get(u, 'ask').ask.target).toContain('"to": "ada"');
	});

	it('says when it is not all there', () => {
		const cut = call(
			'1',
			'Bash',
			{ command: 'x' },
			{ _meta: { ikenga: { toolName: 'Bash', truncated: true } } }
		);
		expect(get(turns([started(), cut, ask('r', 'Bash', '1')])[0], 'ask').ask.incomplete).toBe(true);
		expect(get(turns([ask('r', 'Bash', '1')])[0], 'ask').ask.incomplete).toBe(true);
	});

	it('keeps a question and its answer', () => {
		const questions = [{ question: 'Which?', options: [{ label: 'Red', description: 'r' }] }];
		const q = [started(), { type: 'question_opened', request_id: 'q1', questions }];
		expect(get(turns(q)[0], 'question').question).toMatchObject({
			resolved: null,
			questions: [{ multiSelect: false }],
		});
		const a = turns([
			...q,
			{
				type: 'question_resolved',
				request_id: 'q1',
				outcome: 'answered',
				answers: { 'Which?': 'Red' },
			},
		]);
		expect(get(a[0], 'question').question.resolved?.outcome).toBe('answered');
		expect(get(a[0], 'question').question.answers).toEqual({ 'Which?': 'Red' });
	});
});

describe('files', () => {
	const file = (path: string, id: string): SessionEvent => ({
		type: 'file',
		path,
		name: path.split('/').at(-1),
		mime: 'image/png',
		size: 5,
		tool_call_id: id,
	});
	it('collects what a command made after it, and gives an edit its file', () => {
		const [t] = turns([
			started(),
			call('1', 'Bash', { command: 'shoot' }),
			result('1', 'ok'),
			file('/p/a.png', '1'),
			file('/p/b.png', '1'),
			call('2', 'Edit', { file_path: '/p/c' }),
			result('2', 'ok'),
			file('/p/c', '2'),
		]);
		expect(types(t)).toEqual(['command', 'files', 'edit']);
		expect(get(t, 'files').files.map((f) => f.name)).toEqual(['a.png', 'b.png']);
		expect(get(t, 'edit').step.files[0]).toMatchObject({ path: '/p/c', attachmentId: null });
	});
	it('reads attachments of a prompt', () => {
		const content = [
			{
				type: 'attachment',
				id: 'x1',
				path: '/d/x1/a.pdf',
				name: 'a.pdf',
				mime: 'application/pdf',
				size: 9,
			},
			{ type: 'text', text: 'look' },
		];
		expect(turns([started(), said('', { content })])[0].prompt).toMatchObject({
			text: 'look',
			attachments: [{ attachmentId: 'x1', name: 'a.pdf', size: 9 }],
		});
	});
});

describe('pages', () => {
	const all = log([
		started('a'),
		said('one'),
		text('first'),
		ended('a'),
		started('b'),
		said('two'),
		call('1', 'Bash', { command: 'ls' }),
		text('sec'),
		text('ond'),
		result('1', 'x'),
		ended('b'),
		started('c'),
		said('three'),
		text('third', 'm3'),
		ended('c'),
	]);
	it('gives the same turns whichever way they arrive, and keeps those that did not change', () => {
		const whole = turnsFromEvents(all, 'claude-code');
		for (let cut = 1; cut < all.length; cut++) {
			const m = new ConversationModel('claude-code');
			m.push(all.slice(cut));
			const before = m.turns();
			m.prepend(all.slice(0, cut));
			const after = m.turns();
			expect(after).toEqual(whole);
			if (cut <= 11) expect(after.at(-1)).toBe(before.at(-1));
		}
	});
	it('marks a turn whose start is missing', () => {
		expect(isCutTurn(turnsFromEvents(all.slice(6), 'x')[0])).toBe(true);
	});
	it('changes only the turn and the items an event touched', () => {
		const m = new ConversationModel('x');
		m.push(all.slice(0, 8));
		const [a, b] = m.turns();
		m.push(all.slice(8, 9));
		const [a2, b2] = m.turns();
		expect(a2).toBe(a);
		expect(b2).not.toBe(b);
		expect(b2.items[0]).toBe(b.items[0]);
		expect(b2.items[1]).not.toBe(b.items[1]);
	});
	it('skips an event it already has', () => {
		const m = new ConversationModel('x');
		m.push(all);
		m.push(all.slice(3));
		expect(m.turns()).toHaveLength(3);
	});
});

describe('another engine', () => {
	const by = (id: string, engine: string) => ({ ...started(id), engine }) as SessionEvent;
	const change = (from: string, to: string): SessionEvent => ({
		type: 'engine_changed',
		engine: to,
		name: to,
		model: null,
		previous: { engine: from, name: from, model: null },
		message: `${to} answers from here.`,
	});
	const who = (t: Turn[]) => t.filter((x) => x.prompt).map((x) => x.engine);

	it('leaves each turn with whoever had it, and says where it changed', () => {
		const all = turns([
			started('a'),
			said('one'),
			ended('a'),
			change('claude-code', 'codex'),
			by('b', 'codex'),
			said('two'),
			ended('b'),
			change('codex', 'opencode'),
			by('c', 'opencode'),
			said('three'),
			ended('c'),
		]);
		expect(who(all)).toEqual(['claude-code', 'codex', 'opencode']);
		const notes = all.flatMap((t) => t.items).filter((i) => i.type === 'notice');
		expect(notes).toHaveLength(2);
	});

	it('knows it from a part that doesn’t hold the change', () => {
		const events = log([by('b', 'codex'), said('two'), ended('b')], 40);
		expect(who(turnsFromEvents(events, 'claude-code'))).toEqual(['codex']);
	});
});
