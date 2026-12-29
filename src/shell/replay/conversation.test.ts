// The steps of a conversation, from what the reader answers for the true logs of all three engines
// (`claude_sessions/replay/conversation_tests.rs`).

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { ReplayBy, ReplayEntry, ReplayPage } from '@/lib/tauri-cmd';

import {
	AGENT,
	agentOf,
	Entries,
	isFailed,
	isIn,
	lastOf,
	passes,
	type Raw,
	type Step,
	stepsOf,
	unasked,
	whoWords,
	wordsOf,
} from './model';

const FILES = 'src-tauri/src/server/shared/testdata/conversation-logs';
const answers = (engine: string) =>
	JSON.parse(readFileSync(`${FILES}/${engine}.answers.json`, 'utf8')) as { page: ReplayPage };

function steps(entries: readonly ReplayEntry[]): Step[] {
	const all = new Entries();
	all.add(entries);
	return stepsOf(all.all);
}
const words = (all: Step[], engine = 'Claude') =>
	all.map((s) => {
		const w = wordsOf(s, '/home/ada/site', false, engine);
		const lines = w.added + w.removed > 0 ? ` +${w.added} -${w.removed}` : '';
		return [w.title, w.sub].filter(Boolean).join(' | ') + lines;
	});

let off = 0;
const next = () => {
	off += 10;
	return off;
};
type NoAt<T> = T extends unknown ? Omit<T, 'off' | 'part' | 'at'> : never;
const e = (what: NoAt<ReplayEntry>) =>
	({ ...what, off: next(), part: 0, at: '2026-01-01T10:00:00Z' }) as ReplayEntry;
const call = (id: string, act = 'run', target = 'ls', parent: string | null = null) =>
	e({
		kind: 'call',
		id,
		name: 'Bash',
		act,
		target,
		note: '',
		added: 0,
		removed: 0,
		parent,
	} as NoAt<ReplayEntry>);
const done = (id: string, ok = true) =>
	e({ kind: 'result', id, ok, denied: false, exit: null, added: 0, removed: 0, files: 0, why: '' });
const asked = (id: string, of: string) => e({ kind: 'asked', id, call: of, name: 'Bash' });
const answered = (id: string, outcome: string, by: ReplayBy | null = null) =>
	e({ kind: 'answered', id, outcome, by });

const piece = (text: string, message = 'm') => e({ kind: 'piece', text, message });

describe('the true logs', () => {
	for (const [engine, name] of [
		['claude-code', 'Claude'],
		['opencode', 'OpenCode'],
		['codex', 'Codex'],
	]) {
		it(`are told in words: ${name}`, () => {
			const all = steps(answers(engine).page.entries);
			const told = words(all, name);
			const has = (...some: string[]) => {
				const at = told.indexOf(some[0]);
				expect(told.slice(at, at + some.length)).toEqual(some);
			};
			has('Finished | Hello from the scripted model.');
			has('You refused a command | touch denied.txt');
			expect(told.some((t) => t.startsWith('Not allowed: touch denied.txt'))).toBe(true);
			expect(told.some((t) => t.startsWith('echo out; echo err >&2; exit 3 failed'))).toBe(true);
			has('Wrote index.html | index.html +3 -0', 'You allowed a change | index.html, once');
			has('Edited index.html | index.html +1 -1', 'You allowed a change | index.html, once');
			has(`${name} asked: Which colour? | Answered`);
			expect(told.some((t) => /^touch skipped\.txt \| Nobody was asked/.test(t))).toBe(true);
			has('Nobody allowed a command | touch never.txt, it was over before anyone answered');
			has('It was stopped');
			expect(told.some((t) => t.startsWith('Not allowed: touch killed.txt'))).toBe(true);
			expect(told.join()).not.toContain('\u001b');
			has('It went on in a terminal | What was said there isn’t saved here');
			has(
				'Nobody allowed a command | touch killed.txt, Ikenga stopped before anyone answered',
				'It was cut short | The server stopped during this turn.'
			);
			expect(told.join()).not.toContain('undefined');
			if (name !== 'Codex') {
				expect(told.some((t) => /by-agent\.txt.*asked by another agent$/.test(t))).toBe(true);
				// What it did isn't a step of this one.
				expect(told.some((t) => t.startsWith('touch by-agent.txt'))).toBe(false);
			}
			expect(all.filter((s) => passes(s, 'asked')).length).toBeGreaterThan(6);
			expect(all.filter(isFailed)).toHaveLength(1);
		});
	}
});

describe('who allowed what', () => {
	const one = (outcome: string, by: ReplayBy | null) =>
		words(steps([call('c'), asked('r', 'c'), answered('r', outcome, by)]))[1];

	it('is never more than the log says', () => {
		expect(one('allowed', { name: 'Pixel 8', owner: true })).toBe(
			'You allowed a command | ls, once'
		);
		expect(one('allowed', { name: 'x', owner: false })).toBe(
			'Somebody else allowed a command | ls, once'
		);
		expect(one('denied', { name: 'x', owner: null })).toBe('A command was refused | ls');
		expect(one('expired', null)).toBe('Nobody allowed a command | ls, nobody answered in time');
		expect(whoWords({ name: 'Pixel 8', owner: true })).toBe('You, on Pixel 8');
		expect(whoWords({ name: 'Pixel 8', owner: false })).toBe(
			'Somebody you share the project with, on Pixel 8'
		);
		expect(whoWords({ name: 'Pixel 8', owner: null })).toBe(
			'From Pixel 8. Whether that was you isn’t in the log'
		);
		expect(whoWords(null)).toBe('The log doesn’t say who');
	});

	it('doesn’t count the wait for an answer as time it ran', () => {
		const at = (s: number, e: ReplayEntry) => ({ ...e, at: new Date(s * 1000).toISOString() });
		const all = steps([
			at(0, call('c')),
			at(0, asked('r', 'c')),
			at(100, answered('r', 'allowed')),
			at(104, done('c')),
		]);
		expect(words(all)[0]).toBe('ls | 4 seconds');
	});

	it('goes with its call, not with what stands beside it', () => {
		const all = steps([
			call('a', 'run', 'one'),
			call('b', 'run', 'two'),
			asked('rb', 'b'),
			asked('ra', 'a'),
			answered('ra', 'denied', { name: null, owner: true }),
			answered('rb', 'allowed', { name: null, owner: true }),
			done('b'),
			done('a', false),
		]);
		expect(words(all)).toEqual([
			'Not allowed: one',
			'two',
			'You allowed a command | two, once',
			'You refused a command | one',
		]);
	});

	it('says that nobody was asked only of what could have needed it', () => {
		const of = (act: string, mode: string | null) => {
			const all = steps([e({ kind: 'turn', mode }), call('c', act), done('c')]);
			return unasked(all[0]?.raw as Raw);
		};
		expect(of('run', 'bypassPermissions')).toBe(
			'Ikenga wasn’t asked about this. “Skip all permissions” was on.'
		);
		expect(of('edit', 'auto')).toBe('Ikenga wasn’t asked about this. “Accept edits” was on.');
		expect(of('run', 'default')).toBe('Ikenga wasn’t asked about this.');
		expect(of('web', null)).toBe('Ikenga wasn’t asked about this.');
		for (const act of ['read', 'search', 'agent', 'other']) expect(of(act, null)).toBeNull();
		// Somebody was, whatever they said; and in a Claude record nothing is known of it.
		const was = steps([call('c'), asked('r', 'c'), answered('r', 'allowed'), done('c')]);
		expect(unasked(was[0]?.raw as Raw)).toBeNull();
	});

	it('takes the mode of the moment, also when it changes in between', () => {
		const all = steps([
			e({ kind: 'turn', mode: 'default' }),
			call('a'),
			e({ kind: 'mode', mode: 'bypassPermissions' }),
			call('b'),
			done('a'),
			done('b'),
		]);
		expect(all.map((s) => unasked(s.raw)?.includes('Skip all') ?? null)).toEqual([
			false,
			null,
			true,
		]);
	});
});

describe('a message in pieces', () => {
	it('is one step, and a later piece doesn’t give it another name', () => {
		const all = new Entries();
		const first = piece('The new ');
		all.add([call('t'), first, done('t')]);
		const key = stepsOf(all.all)[1]?.key;
		const last = piece('headline');
		all.add([last]);
		const now = stepsOf(all.all);
		expect(now).toHaveLength(2);
		expect(now[1]).toMatchObject({ key, raw: { text: 'The new headline' } });
		expect(lastOf(now[1]?.raw as Raw)).toBe(last.off);
		for (const at of [first.off, last.off]) expect(isIn(now[1] as Step, new Set([at]))).toBe(true);
		all.add([e({ kind: 'ended', reason: 'end_turn', text: '' })]);
		expect(words(stepsOf(all.all))[1]).toBe('Finished | The new headline');
	});

	it('is put together in one go, however many there are', () => {
		const many = Array.from({ length: 40_000 }, () => piece('word '));
		const began = performance.now();
		const all = steps(many);
		const last = many.at(-1)?.off ?? 0;
		expect(all).toHaveLength(1);
		expect(lastOf(all[0]?.raw as Raw)).toBe(last);
		expect(isIn(all[0] as Step, new Set([many[20_000]?.off ?? 0]))).toBe(true);
		expect(isIn(all[0] as Step, new Set([last + 1]))).toBe(false);
		// Some milliseconds; with the list copied for each piece it was ten seconds.
		expect(performance.now() - began).toBeLessThan(1500);
	});

	it('ends where something else begins', () => {
		const all = steps([piece('a'), call('t'), piece('b'), piece('c', 'n')]);
		expect(words(all)).toEqual(['Claude said | a', 'ls', 'Claude said | b', 'Claude said | c']);
	});
});

describe('what another agent did', () => {
	const inside = (entries: readonly ReplayEntry[], agent: string) => {
		const all = new Entries(agent);
		all.add(entries);
		return stepsOf(all.all);
	};

	it.each(['claude-code', 'opencode'])('is in the log of the conversation: %s', (engine) => {
		const { entries } = answers(engine).page;
		const began = steps(entries).flatMap((s) => agentOf(s.raw) ?? []);
		expect(began).toHaveLength(1);
		const all = words(inside(entries, began[0]?.call ?? ''), AGENT);
		expect(all.some((w) => w.includes('touch by-agent.txt'))).toBe(true);
		if (engine === 'opencode') expect(all.at(-1)).toContain('The agent said');
		// It isn’t among the steps of the conversation itself.
		expect(words(steps(entries)).some((w) => /^(Not allowed: )?touch by-agent/.test(w))).toBe(
			false
		);
	});

	it('is told apart from what others do at the same time', () => {
		const of = (parent: string, entry: ReplayEntry) => ({ ...entry, parent }) as ReplayEntry;
		const asked = e({ kind: 'asked', id: 'q', call: 'a1', name: 'Bash' });
		const log = [
			of('A', piece('half ', 'x')),
			piece('mine', 'y'),
			of('B', piece('other', 'z')),
			e({ kind: 'turn', mode: 'auto' }),
			call('t'),
			of('A', piece('and half', 'x')),
			of('A', call('a1')),
			asked,
			of('B', call('b1')),
			done('a1'),
		];
		expect(words(inside(log, 'A'), AGENT)).toEqual([
			'The agent said | half and half',
			'ls',
			'The agent asks to allow a command | ls',
		]);
		expect(words(inside(log, 'B'), AGENT)).toEqual(['The agent said | other', 'ls']);
		expect(words(steps(log))).toEqual([
			'Claude said | mine',
			'ls',
			'Claude asks to allow a command | ls, asked by another agent',
		]);
	});
});
