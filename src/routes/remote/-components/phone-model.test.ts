import { describe, expect, it } from 'vitest';

import type { NotificationRow } from '@/lib/tauri-cmd';
import type { SessionEventMessage, SessionRow } from '@/lib/transport/chat-client';

import {
	askFromEvents,
	askFromHookRow,
	matchesSearch,
	needsYou,
	remoteBootUrl,
	sessionInUrl,
	sessionSummary,
} from './phone-model';

const NOW = 1_800_000_000_000;
const row = (over: Partial<NotificationRow>): NotificationRow => ({
	id: 1,
	kind: 'permission',
	title: 'Claude wants to use Bash',
	body: null,
	action: null,
	source: 'iyke.hooks',
	dedupeKey: null,
	count: 1,
	createdAt: NOW - 1000,
	updatedAt: NOW - 1000,
	readAt: null,
	resolvedAt: null,
	...over,
});
const session = (id: string, state: SessionRow['state']) =>
	({ id, state, cwd: '/w', last_seen_at: new Date(NOW - 60_000).toISOString() }) as SessionRow;
const event = (seq: number, e: Record<string, unknown>) =>
	({ type: 'event', seq, time: 0, event: e }) as SessionEventMessage;

describe('the address', () => {
	it('keeps a conversation through boot, and nothing else', () => {
		const at = (pathname: string, search = '') => remoteBootUrl({ pathname, search });
		expect(at('/remote', '?session=ab-1')).toBe('/remote?session=ab-1');
		expect(at('/remote/', '?session=ab-1&x=2')).toBe('/remote?session=ab-1');
		expect(at('/automations', '?view=runs')).toBe('/remote');
		expect(at('/remote', '?session=../../x')).toBe('/remote');
		expect(sessionInUrl('?session=')).toBeNull();
	});
});

describe('approvals', () => {
	const opened = event(9, {
		type: 'ask_opened',
		request_id: 'r1',
		notification_id: 41,
		tool: 'Bash',
		tool_call_id: 't1',
		expires_at: NOW,
	});
	const call = (over: Record<string, unknown> = {}) =>
		event(8, {
			sessionUpdate: 'tool_call',
			toolCallId: 't1',
			kind: 'execute',
			rawInput: { command: 'git push', description: 'Push the fix' },
			content: [],
			...over,
		});

	it('takes the whole command and Claude’s own words from the conversation', () => {
		expect(askFromEvents([call(), opened], 'r1', 'claude-code')).toMatchObject({
			notificationId: 41,
			kind: 'execute',
			target: 'git push',
			claim: 'Push the fix',
			expiresAt: NOW,
		});
	});

	it('never passes a cut command off as the whole one', () => {
		const cut = call({ _meta: { ikenga: { truncated: true } } });
		expect(askFromEvents([cut, opened], 'r1', 'claude-code')).toBeNull();
		expect(askFromEvents([opened], 'r1', 'claude-code')).toBeNull();
		const hook = (target: string | null) =>
			askFromHookRow(
				row({
					action: { kind: 'permission.decide', via: 'hooks', requestId: 'h', tool: 'Bash', target },
				})
			);
		expect(hook('ls -la')).toMatchObject({ target: 'ls -la', kind: 'execute' });
		expect(hook(null)).toBeNull();
	});

	it('shows everything a tool it doesn’t know was given', () => {
		const other = call({ kind: 'other', rawInput: { to: 'ada', body: 'hi' } });
		expect(askFromEvents([other, opened], 'r1', 'claude-code')?.target).toContain('"to": "ada"');
	});
});

describe('needs you', () => {
	it('counts open asks, failures and the outbox once each', () => {
		const n = needsYou({
			now: NOW,
			asks: [
				row({ id: 1, createdAt: NOW - 1 }),
				row({ id: 2, createdAt: NOW - 9 }),
				row({ id: 3, resolvedAt: NOW }),
				row({
					id: 4,
					action: { kind: 'open.session', requestId: 'q', sessionId: 's', expiresAtMs: NOW - 1 },
				}),
			],
			sessions: [session('a', 'failed'), session('b', 'running'), session('c', 'interrupted')],
			failedRuns: [
				row({
					id: 5,
					kind: 'run_failed',
					action: { kind: 'open.chi_run', runId: 'a', status: 'failed' },
				}),
				row({
					id: 6,
					kind: 'run_failed',
					action: { kind: 'open.chi_run', runId: 'z', status: 'failed' },
				}),
				row({
					id: 7,
					kind: 'run_failed',
					readAt: NOW,
					action: { kind: 'open.chi_run', runId: 'y', status: 'failed' },
				}),
			],
			drafts: 3,
		});
		expect(n.asks.map((r) => r.id)).toEqual([2, 1]);
		expect(n.failedSessions.map((s) => s.id)).toEqual(['a', 'c']);
		expect(n.failedRuns.map((r) => r.id)).toEqual([6]);
		expect(n.count).toBe(6);
	});
});

describe('lists', () => {
	it('sums a project up in a few words', () => {
		expect(sessionSummary([session('a', 'running'), session('b', 'needs_you')])).toBe(
			'1 working, 1 needs you'
		);
		expect(sessionSummary([session('a', 'idle')])).toBe('Nothing running, 1 session');
		expect(sessionSummary([])).toBe('No sessions');
	});

	it('searches every word', () => {
		expect(matchesSearch('Fix login redirect web-app', 'login web')).toBe(true);
		expect(matchesSearch('Fix login redirect web-app', 'login docs')).toBe(false);
	});
});
