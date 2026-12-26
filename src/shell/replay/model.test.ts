import { describe, expect, it } from 'vitest';

import type { ReplayEntry } from '@/lib/tauri-cmd';
import { stripAnsi } from '@/terminal/pty-output-buffer';

import {
	Entries,
	fromHere,
	isFailed,
	isIn,
	passes,
	printed,
	stepsOf,
	timeWords,
	wordsOf,
} from './model';
import { rowsOf } from './step-detail';

let off = 0;
const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const tool = (id: string, name: string, act: string, target: string, note = ''): ReplayEntry =>
	({ kind: 'tool', id, name, act, target, note, off: off++, part: 0, at: at(0) }) as ReplayEntry;
const result = (id: string, over: object = {}, s = 0): ReplayEntry =>
	({
		kind: 'result',
		id,
		ok: true,
		denied: false,
		exit: null,
		added: 0,
		removed: 0,
		files: 0,
		why: '',
		off: off++,
		part: 0,
		at: at(s),
		...over,
	}) as ReplayEntry;
const said = (text: string, done = false): ReplayEntry => ({
	kind: 'said',
	text,
	done,
	off: off++,
	part: 0,
	at: at(0),
});

function steps(...entries: ReplayEntry[]) {
	const all = new Entries();
	all.add(entries);
	return stepsOf(all.all);
}
const words = (s: ReturnType<typeof steps>) =>
	s.map((x) => {
		const w = wordsOf(x, '/w');
		return [w.title, w.sub].filter(Boolean).join(' | ');
	});

describe('the steps of a session', () => {
	it('takes files read in a row as one step, and only those', () => {
		const s = steps(
			tool('a', 'Read', 'read', '/w/a.ts'),
			tool('b', 'Read', 'read', '/w/x/b.ts'),
			result('a'),
			result('b'),
			tool('c', 'Read', 'read', '/w/a.ts'),
			result('c'),
			tool('d', 'Read', 'read', '/w/gone'),
			result('d', { ok: false, why: 'File does not exist.' }),
			said('x')
		);
		expect(words(s)).toEqual([
			'Read 3 files | a.ts, b.ts',
			'Read gone failed | File does not exist.',
			'Claude said | x',
		]);
	});

	it('says what each one was', () => {
		const s = steps(
			tool('1', 'Bash', 'run', 'bun run build\nmore', 'Build it'),
			result('1', { ok: false, exit: 1, why: 'unclosed section tag' }),
			tool('2', 'Bash', 'run', 'bun run build', 'Build it'),
			result('2', { files: 2 }, 9),
			tool('3', 'Edit', 'edit', '/w/site/index.html'),
			result('3', { added: 18, removed: 17 }),
			tool('4', 'Bash', 'run', 'rm x'),
			result('4', { ok: false, denied: true }),
			tool('5', 'mcp__github__get_issue', 'other', 'a/b'),
			tool('6', 'WebFetch', 'web', 'https://x.example'),
			said('All done', true)
		);
		expect(words(s)).toEqual([
			'bun run build failed | Exit 1, unclosed section tag',
			'bun run build | Build it, 2 files changed, 9 seconds',
			'Edited index.html | site/index.html',
			'Not allowed: rm x',
			'get issue, github | a/b',
			'Read https://x.example',
			'Finished | All done',
		]);
		expect(wordsOf(s[2]!, null)).toMatchObject({ added: 18, removed: 17 });
		expect(s.filter(isFailed)).toHaveLength(1);
		expect(s.filter((x) => passes(x, 'changes'))).toHaveLength(2);
		expect(s.filter((x) => passes(x, 'commands'))).toHaveLength(3);
		expect(s.filter((x) => passes(x, 'words'))).toHaveLength(1);
	});

	it('keeps a step’s name when more comes, and finds it by its answer', () => {
		const all = new Entries();
		const first = tool('a', 'Read', 'read', '/a');
		all.add([first]);
		const key = stepsOf(all.all)[0]!.key;
		const came = result('a');
		all.add([came, tool('b', 'Read', 'read', '/b'), result('never asked')]);
		const now = stepsOf(all.all);
		expect(now).toHaveLength(1);
		expect(now[0]!.key).toBe(key);
		expect(isIn(now[0]!, new Set([came.off]))).toBe(true);
		expect(isIn(now[0]!, new Set([9999]))).toBe(false);
	});

	it('names a path from the folder of the session', () => {
		expect(fromHere('/w/a/b', '/w/')).toBe('a/b');
		expect(fromHere('/www/a', '/w')).toBe('/www/a');
		expect(fromHere('C:\\w\\a\\b', 'C:\\w')).toBe('a/b');
		expect(fromHere('/a', null)).toBe('/a');
	});

	it('says how long in words', () => {
		expect([0.2, 1, 9.4, 100, 3700].map(timeWords)).toEqual([
			'less than a second',
			'1 second',
			'9 seconds',
			'2 min',
			'1 h 2 min',
		]);
	});

	it('shows what a program printed without what steers a terminal', () => {
		const show = (t: string) => printed(t, stripAnsi);
		expect(show('\u001b[31mred\u001b[0m\r\nnext')).toBe('red\nnext');
		expect(show('10 %\r50 %\r100 %\nok')).toBe('100 %\nok');
		expect(show('\u001b]8;;https://x.example\u0007link\u001b]8;;\u0007')).toBe('link');
		expect(show('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
	});

	it('numbers the lines of a change', () => {
		const rows = rowsOf({
			oldStart: 18,
			newStart: 18,
			lines: [' a', '-b', '+c', '+d', '\\ No newline', ' e'],
		});
		expect(rows.map((r) => `${r.mark}${r.n}${r.text}`)).toEqual([
			' 18a',
			'-19b',
			'+19c',
			'+20d',
			' 21e',
		]);
	});
});
