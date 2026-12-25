import { describe, expect, it } from 'vitest';
import type { ChangedFile, ChangePart, ChangesView, CommitProgress } from '@/lib/tauri-cmd';
import { fixText, whoToAsk } from './agents';
import {
	canTick,
	commitBlock,
	failureWords,
	groupsOf,
	itemsOf,
	partName,
	requestOf,
	shortName,
	sizeWords,
	splitPath,
	summary,
	takenBy,
} from './model';
import type { WhoLooks } from './use-changes';

const LEAD = { id: 't3', seat: 'lead' };
const REVIEW = { id: 't1', seat: 'review' };

const part = (id: string, p: Partial<ChangePart> = {}): ChangePart => ({
	id,
	kind: 'lines',
	oldStart: 1,
	oldLines: 0,
	newStart: 2,
	newLines: 1,
	ticked: false,
	who: [],
	...p,
});
const file = (path: string, f: Partial<ChangedFile> = {}): ChangedFile => ({
	path,
	kind: 'edited',
	seen: `s-${path}`,
	tick: 'out',
	differs: false,
	added: 1,
	removed: 0,
	opaque: null,
	lock: null,
	byPart: true,
	parts: [part('a')],
	...f,
});
const view = (files: ChangedFile[], v: Partial<ChangesView> = {}): ChangesView => ({
	state: 'ready',
	branch: 'main',
	detached: false,
	head: 'h',
	blocked: null,
	identity: true,
	locked: false,
	files,
	staged: 'x',
	committing: null,
	...v,
});
const nameOf: WhoLooks['nameOf'] = (who) =>
	who.length ? who.map((w) => `@${w.seat}`).join(' and ') : 'Not known';
const shape = (files: ChangedFile[]) =>
	groupsOf(files, nameOf).map((g) => [
		nameOf(g.who),
		...g.rows.map((r) => `${r.file.path} ${r.tick} ${r.fact}`),
	]);

describe('who changed what', () => {
	it('puts a shared file under each, with only their own lines', () => {
		const shared = file('b.ts', {
			tick: 'part',
			parts: [
				part('1', { who: [REVIEW], oldLines: 3, newLines: 9, ticked: true }),
				part('2', { newLines: 2 }),
			],
		});
		const lead = file('a.sql', { kind: 'new', parts: [part('x', { who: [LEAD], newLines: 18 })] });
		expect(shape([shared, lead])).toEqual([
			['@lead', 'a.sql out new, +18'],
			['@review', 'b.ts in +9 −3'],
			['Not known', 'b.ts out +2'],
		]);
	});

	it('never names someone for a file that is only partly known and can’t be split', () => {
		const f = file('a.ts', { byPart: false, parts: [part('1', { who: [LEAD] }), part('2')] });
		expect(shape([f])).toEqual([['Not known', 'a.ts out +2']]);
		const two = file('a.ts', {
			byPart: false,
			parts: [part('1', { who: [LEAD] }), part('2', { who: [REVIEW] })],
		});
		expect(shape([two])).toEqual([['@lead and @review', 'a.ts out +2']]);
	});

	it('says what a file is when it has no lines to count', () => {
		const none = { parts: [], byPart: false, added: null, removed: null };
		expect(
			shape([
				file('a.png', { ...none, opaque: 'binary' }),
				file('sub', { ...none, kind: 'submodule', lock: 'submodule', tick: 'in' }),
				file('run.sh', { parts: [part('mode', { kind: 'mode', newLines: 0 })] }),
			])[0]
		).toEqual(['Not known', 'a.png out binary', 'sub in submodule', 'run.sh out permission']);
	});
});

describe('what a request names', () => {
	it('joins one file’s parts from two groups and leaves whole files whole', () => {
		const f = file('b.ts', { parts: [part('1', { who: [LEAD] }), part('2')] });
		const rows = groupsOf([f, file('c.ts')], nameOf).flatMap((g) => g.rows);
		expect(itemsOf(rows)).toEqual([
			{ path: 'b.ts', seen: 's-b.ts', parts: ['1', '2'] },
			{ path: 'c.ts', seen: 's-c.ts' },
		]);
	});

	it('a commit names every file with a tick, half ticks too, and nothing else', () => {
		const v = view([file('a', { tick: 'in' }), file('b', { tick: 'part' }), file('c')]);
		expect(requestOf(v, 'm').files.map((f) => f.path)).toEqual(['a', 'b']);
		expect(summary(v)).toBe('3 files changed, 2 in the next commit');
		expect(summary(view([file('a')]))).toBe('1 file changed');
	});

	it('only a staged submodule can still be unticked', () => {
		expect(canTick(file('s', { kind: 'submodule', lock: 'submodule', tick: 'in' }))).toBe(true);
		expect(canTick(file('s', { kind: 'submodule', lock: 'submodule' }))).toBe(false);
		expect(canTick(file('x.psd', { lock: 'filter' }))).toBe(false);
	});
});

describe('words', () => {
	it('names a part by the lines you see', () => {
		expect(partName(part('1', { newStart: 3, newLines: 2 }))).toBe('Lines 3 to 4');
		expect(partName(part('1', { newStart: 3, newLines: 1 }))).toBe('Line 3');
		expect(partName(part('1', { newStart: 12, newLines: 0, oldLines: 1 }))).toBe(
			'1 line removed after line 12'
		);
		expect(partName(part('1', { newStart: 0, newLines: 0, oldLines: 4 }))).toBe(
			'4 lines removed at the top'
		);
	});

	it('says why Commit can’t be pressed, the first thing to put right first', () => {
		const ok = view([file('a', { tick: 'in' })]);
		const may = { commit: true };
		expect(commitBlock(ok, 'm', may)).toBeNull();
		expect(commitBlock(ok, ' ', may)).toBe('Write a message.');
		expect(commitBlock(view([file('a')]), 'm', may)).toBe('Tick what goes in the next commit.');
		expect(commitBlock({ ...ok, identity: false }, 'm', may)).toContain('name and email');
		expect(commitBlock({ ...ok, branch: null, detached: true }, 'm', may)).toContain('get lost');
		expect(commitBlock({ ...ok, blocked: 'rebase' }, 'm', may)).toContain('A rebase is under way');
		expect(commitBlock(ok, 'm', { commit: false })).toContain('only look');
	});

	it('never says a stopped or failed commit was made', () => {
		const p = { state: 'failed', reason: 'check' } as CommitProgress;
		for (const x of [
			p,
			{ ...p, reason: 'signing' as const },
			{ ...p, reason: 'moved' as const },
			{ ...p, reason: null },
			{ ...p, state: 'stopped' as const },
			{ ...p, state: 'timedOut' as const },
		]) {
			expect(failureWords(x).title.toLowerCase()).toContain('nothing was committed');
		}
	});

	it('says how much space', () => {
		expect([512, 3000, 4.2 * 2 ** 20, 300 * 2 ** 20, 1.3 * 2 ** 30].map(sizeWords)).toEqual([
			'512 B',
			'3 KB',
			'4.2 MB',
			'300 MB',
			'1.3 GB',
		]);
	});

	it('says when it isn’t known whether a commit was made', () => {
		const p = { state: 'failed', reason: 'unsure' } as CommitProgress;
		expect(failureWords(p).title).toBe('Couldn’t tell whether it was committed');
	});

	it('names a lock that is left, and says to look before deleting it', () => {
		const lock = '.git/HEAD.lock';
		for (const p of [
			{ state: 'stopped', reason: null, lock },
			{ state: 'timedOut', reason: null, lock },
			{ state: 'failed', reason: 'locked', lock },
		] as CommitProgress[]) {
			expect(failureWords(p).body).toContain(
				'If no other git is running, delete the file .git/HEAD.lock.'
			);
		}
	});

	it('a file being written says so, and can’t be ticked yet', () => {
		const f = file('a.log', { lock: 'changing', byPart: false, parts: [] });
		expect(shape([f])).toEqual([['Not known', 'a.log out being written']]);
		expect(canTick(f)).toBe(false);
	});

	it('cuts a long name in the middle', () => {
		const cut = shortName('fix-three-way-split-drift-largest-remainder.test.ts', 30);
		expect(cut).toHaveLength(30);
		expect(cut).toMatch(/^fix-three-way.*….*\.test\.ts$/);
		expect(splitPath('src/a/b.ts')).toEqual(['src/a/', 'b.ts']);
		expect(splitPath('nested/')).toEqual(['', 'nested/']);
	});
});

describe('someone else’s commit', () => {
	it('counts what it took from the list, not what is still there unchanged', () => {
		const before = [file('a'), file('b'), file('c')];
		const after = [file('b'), file('c', { seen: 'later' })];
		expect(takenBy(before, after, ['a', 'b', 'c', 'other'])).toEqual(['a', 'c']);
	});
});

describe('asking a session to fix a check', () => {
	const who = (over: Partial<WhoLooks> = {}): WhoLooks => ({
		nameOf,
		mark: () => 'done',
		working: () => false,
		live: () => true,
		stateOf: () => null,
		...over,
	});
	const v = view([
		file('src/a.ts', { tick: 'in', parts: [part('1', { who: [REVIEW] })] }),
		file('src/b.ts', { tick: 'in', parts: [part('1', { who: [REVIEW] })] }),
		file('src/round.ts', { tick: 'in', parts: [part('1', { who: [LEAD] })] }),
		file('src/out.ts', { parts: [part('1', { who: [LEAD] })] }),
	]);

	it('picks the one whose file the output names, else the one with most files', () => {
		expect(whoToAsk(v, who(), 'round.ts:19 not defined')?.name).toBe('@lead');
		expect(whoToAsk(v, who(), 'failed')?.name).toBe('@review');
	});

	it('asks nobody who has gone or is waiting on an answer', () => {
		expect(whoToAsk(v, who({ live: () => false }), '')).toBeNull();
		expect(whoToAsk(v, who({ mark: () => 'waiting' }), '')).toBeNull();
		expect(whoToAsk(view([file('a', { tick: 'in' })]), who(), '')).toBeNull();
	});

	it('is one line, so it is sent whole', () => {
		const text = fixText(`a\r\nb\n${'x'.repeat(2000)}`);
		expect(text).not.toMatch(/[\r\n]/);
		expect(text.length).toBeLessThan(900);
	});
});
