import { describe, expect, it } from 'vitest';

import type { PastSession } from '@/lib/tauri-cmd';
import type { TerminalTab } from '@/terminal/session-store';

import {
	dayWords,
	found,
	itemOfRecord,
	linesOf,
	longWords,
	newestFirst,
	shortFolder,
} from './model';
import { maybeElsewhere, whyNot } from './resume';

const record = (over: Partial<PastSession> = {}): PastSession => ({
	session: 's1',
	name: 'Tighten the copy',
	folder: '/home/ada/site',
	there: true,
	away: false,
	began: '2026-12-29T10:00:00Z',
	ended: '2026-12-29T11:05:00Z',
	touched: null,
	model: null,
	cost: null,
	wsl: null,
	...over,
});
const wsl = { distro: 'Ubuntu', record: '/home/ada/.claude/projects/p/s1.jsonl' };
const PROJECTS = [
	{ id: 'site', roots: ['/home/ada/site'] },
	{ id: 'shop', roots: ['\\\\wsl.localhost\\Ubuntu\\home\\ada\\shop'] },
	{ id: 'win', roots: ['C:/work/app'] },
];
const item = (over: Partial<PastSession> = {}) => itemOfRecord(record(over), PROJECTS, '/home/ada');

describe('a past session', () => {
	it('belongs to the project its folder is in', () => {
		expect(item()).toMatchObject({ project: 'site', folder: '~/site', path: '/home/ada/site' });
		expect(item({ folder: '/home/ada/site2' }).project).toBeNull();
		expect(item({ folder: 'C:\\work\\app\\web' }).project).toBe('win');
		const inside = item({ folder: '/home/ada/shop/x', wsl });
		expect(inside).toMatchObject({
			project: 'shop',
			wsl: 'Ubuntu',
			path: '\\\\wsl.localhost\\Ubuntu\\home\\ada\\shop\\x',
		});
		expect(item({ folder: '/mnt/c/work/app', wsl }).project).toBe('win');
		expect(item({ folder: '/home/ada/shop', wsl: { ...wsl, distro: null } }).path).toBeNull();
	});

	it('has a name in any case, and nothing in it is hidden', () => {
		expect(item({ name: null }).name).toBe('Session in ~/site');
		expect(item({ name: null, folder: null }).name).toBe('A session');
		expect(item({ name: 'a\u202Eb\u001b[31m' }).name).toContain('⟨U+202E⟩');
	});

	it('says how long it was', () => {
		expect(longWords(item())).toBe('1 h 5 min');
		expect(longWords(item({ ended: '2027-01-02T10:00:00Z' }))).toBe('over 4 days');
		expect(longWords(item({ began: null }))).toBe('');
	});

	it('may still be open where Ikenga hears nothing', () => {
		const now = 1_000_000_000;
		const of = (touched: number | null, tabs: object[] = []) =>
			maybeElsewhere({ session: 's1', touched }, tabs as TerminalTab[], now);
		expect(of(now - 60_000)).toBe(true);
		expect(of(now - 11 * 60_000)).toBe(false);
		expect(of(null)).toBe(false);
		expect(of(now - 60_000, [{ lastClaudeSessionId: 's1', closed: true }])).toBe(false);
		expect(of(now - 60_000, [{ lastClaudeSessionId: 's2' }])).toBe(true);
	});

	it('can’t be resumed everywhere', () => {
		const no = (over: Partial<PastSession>) => whyNot(item(over), record(over));
		expect(no({})).toBeNull();
		expect(no({ there: null, wsl })).toBeNull();
		expect(no({ there: false })).toContain('isn’t there any more');
		expect(no({ folder: null })).toContain('in which folder');
		expect(no({ folder: '\\\\evil\\share', there: null, away: true })).toContain(
			'another computer'
		);
	});
});

it('finds by every word, in the name and the folder', () => {
	const all = [item(), item({ session: 's2', name: 'Fix the rounding', folder: '/srv/shop' })];
	expect(found(all, ' ').length).toBe(2);
	expect(found(all, 'COPY site').map((i) => i.key)).toEqual(['s1']);
	expect(found(all, 'shop round').map((i) => i.key)).toEqual(['s2']);
	expect(found(all, 'copy shop')).toEqual([]);
});

it('is grouped by day, newest first', () => {
	const now = new Date(2026, 11, 29, 12).getTime();
	const on = (session: string, day: number, hour: number) =>
		item({ session, ended: new Date(2026, 11, day, hour).toISOString() });
	const all = newestFirst([on('a', 26, 9), on('b', 29, 9), on('c', 28, 23), on('d', 29, 11)]);
	const told = linesOf(all, now).map((l) => ('day' in l ? l.day : l.item.key));
	expect(told.slice(0, 5)).toEqual(['Today', 'd', 'b', 'Yesterday', 'c']);
	expect(told[5]).toContain('26');
	expect(dayWords(0, now)).toBe('No date');
	expect(shortFolder('C:\\Users\\ada\\x', 'C:\\Users\\ada')).toBe('~\\x');
});
