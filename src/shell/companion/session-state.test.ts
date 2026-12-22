import { describe, expect, it } from 'vitest';
import type { NotificationRow, SeatView } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { byUrgency, doingOf, QUIET_AFTER_MS, readSession, stateName } from './session-state';

const NOW = 1_000_000_000;
const MIN = 60_000;
const seat = (status: SeatView['status'], agent: SeatView['agent'] = null) =>
	({ status, agent, session: null }) as unknown as SeatView;
const working = (heardAt: number, tool: string | null = null) =>
	({ state: 'working', since: NOW - 3 * MIN, heardAt, tool }) as const;
const row = (o: Partial<NotificationRow>) =>
	({
		id: 1,
		kind: 'permission',
		title: 't',
		createdAt: NOW - 4 * MIN,
		action: null,
		...o,
	}) as NotificationRow;

const read = (o: Partial<Parameters<typeof readSession>[0]>) =>
	readSession({
		ref: 't1',
		name: '@lead',
		needs: [],
		activity: undefined,
		log: undefined,
		tab: undefined,
		now: NOW,
		...o,
	});

describe('doingOf', () => {
	it('believes the hooks over the host, and the host when no hook has spoken', () => {
		expect(doingOf(working(NOW), NOW, seat('idle', 'live')).kind).toBe('working');
		expect(doingOf(undefined, NOW, seat('live', 'live')).kind).toBe('working');
		expect(doingOf(undefined, NOW, seat('idle', 'live')).kind).toBe('idle');
		expect(doingOf(undefined, NOW, seat('live', 'starting')).kind).toBe('starting');
	});

	it('never calls an engine that reports nothing "working"', () => {
		expect(doingOf(undefined, NOW, seat('live', 'unreported')).kind).toBe('open');
		expect(doingOf(undefined, NOW).kind).toBe('open');
	});

	it('stops believing "working" after a long silence, unless a tool is running', () => {
		const long = NOW - QUIET_AFTER_MS - 1;
		expect(doingOf(working(long), NOW).kind).toBe('silent');
		expect(doingOf(working(long, 'Bash'), NOW).kind).toBe('working');
	});

	it('a vacant seat is over, whatever was last heard', () => {
		expect(doingOf(working(NOW), NOW, seat('vacant')).kind).toBe('over');
	});
});

describe('readSession', () => {
	const ask = row({
		action: {
			kind: 'open.terminal',
			terminalId: 't1',
			ask: { tool: 'Bash', text: 'git push\norigin', clipped: false, says: null, cwd: null },
		} as never,
	});

	it('a conversation is read from its own state, and its requests count as its own', () => {
		const at = (state: string, needs: NotificationRow[] = []) => {
			const s = read({
				ref: 'c1',
				seat: seat('run'),
				conversation: { id: 'c1', title: 'Fix login', state } as SessionRow,
				needs,
			});
			return [s.group, s.word, s.task];
		};
		expect(at('running')).toEqual(['working', 'working', 'Fix login']);
		// The seat only says "run", which would read as working for ever.
		expect(at('idle')).toEqual(['quiet', 'ready', 'Fix login']);
		expect(at('failed')).toEqual(['quiet', 'failed', 'Fix login']);
		expect(at('needs_you')).toEqual(['needs', 'needs you', 'Fix login']);
		const asked = row({
			action: {
				...ask.action,
				kind: 'permission.decide',
				via: 'session',
				sessionId: 'c1',
			} as never,
		});
		expect(at('needs_you', [asked])).toEqual(['needs', '4 min', 'git push']);
	});

	it('a request outranks everything, and says how long it has waited and for what', () => {
		const s = read({ needs: [ask], activity: working(NOW) });
		expect([s.group, s.word, s.task, stateName(s)]).toEqual([
			'needs',
			'4 min',
			'git push',
			'needs you',
		]);
	});

	it('another session’s request is not its own', () => {
		expect(read({ needs: [ask], ref: 't2' }).group).toBe('quiet');
	});

	it('a failed run needs you until it is dismissed', () => {
		const failed = row({
			kind: 'run_failed',
			title: 'sync failed',
			action: { kind: 'open.chi_run', runId: 'r1' } as never,
		});
		const s = read({ ref: 'r1', needs: [failed] });
		expect([s.group, s.word, s.task]).toEqual(['needs', 'failed', 'sync failed']);
		expect(read({ ref: 'r1' }).group).toBe('quiet');
	});

	it('is about your last instruction, on one line', () => {
		const log = { prompt: 'Fix the totals\nplease', tools: [], files: [] };
		expect(read({ log, activity: working(NOW) })).toMatchObject({
			group: 'working',
			word: '3 min',
			task: 'Fix the totals',
		});
	});
});

it('byUrgency: longest wait first, failures after requests, ended last, the rest as they came', () => {
	const states: Record<string, ReturnType<typeof read>> = {
		new: read({ needs: [row({ createdAt: NOW, action: { terminalId: 't1' } as never })] }),
		old: read({
			needs: [row({ createdAt: NOW - 9 * MIN, action: { terminalId: 't1' } as never })],
		}),
		failed: read({
			ref: 'r',
			needs: [row({ kind: 'run_failed', action: { runId: 'r' } as never })],
		}),
		ended: read({ over: true }),
		open1: read({}),
		open2: read({}),
	};
	const rows = ['failed', 'new', 'ended', 'open1', 'old', 'open2'].map((key) => ({ key }));
	expect(byUrgency(rows, (k) => states[k]!).map((g) => g.rows.map((r) => r.key))).toEqual([
		['old', 'new', 'failed'],
		[],
		['open1', 'open2', 'ended'],
	]);
});
