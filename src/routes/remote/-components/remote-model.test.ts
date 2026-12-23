// WP-74b: the remote client's read model (G-ACCESS §3.12, §5.7, D-7).

import { describe, expect, it } from 'vitest';

import type { AccessStatus } from '@/lib/access/client';
import type { ChiCacheRow, TerminalDescriptor } from '@/lib/tauri-cmd';

import { agentCliOf } from '@/terminal/agent-cli';
import {
	type AnnotatedRow,
	dispatchTargets,
	foregroundRefusal,
	inboxReadOnlyReason,
	sessionRows,
	terminalConversation,
} from './remote-model';

function status(
	tier: AccessStatus['credential']['tier'],
	caps: AccessStatus['caps']
): AccessStatus {
	return {
		tier: 't0',
		store: 'ok',
		principal: { principalId: 'p', username: 'ned', isAdmin: false },
		credential: { via: 'device', deviceId: 'd', tier },
		caps,
		adminStrength: false,
		publicUrl: null,
		sharingEnabled: false,
		share: null,
	};
}

const row = (over: Partial<AnnotatedRow> = {}): AnnotatedRow => ({
	id: 1,
	kind: 'permission',
	title: 'claude wants to read .env',
	body: null,
	action: null,
	source: 'iyke.hooks',
	dedupeKey: null,
	count: 1,
	createdAt: 1,
	updatedAt: 1,
	readAt: null,
	resolvedAt: null,
	...over,
});

describe('inboxReadOnlyReason', () => {
	const dispatch = status('dispatch', ['files', 'sessions', 'dispatch']);
	const approve = status('approve', ['files', 'sessions', 'dispatch', 'approve']);

	it('is live only when the row says can_decide', () => {
		expect(inboxReadOnlyReason(row({ can_decide: true }), approve)).toBeNull();
		expect(inboxReadOnlyReason(row(), approve)).toBe('Answer this on the computer for now');
	});

	it('D-7: a dispatch device reads the inbox with its reason', () => {
		expect(inboxReadOnlyReason(row(), dispatch)).toBe(
			"This device can’t answer requests: it is set to Watch and instruct"
		);
		expect(inboxReadOnlyReason(row({ can_decide: false, waiting_on: 'owner' }), approve)).toBe(
			'Waiting on the Owner'
		);
		expect(inboxReadOnlyReason(row({ resolvedAt: 5, can_decide: true }), approve)).toBe(
			'Already answered'
		);
	});
});

describe('sessionRows', () => {
	it('lists live terminals, then recent runs', () => {
		const terms = [
			{
				terminal_id: 't',
				pty_id: 'p1',
				title: 'claude',
				label: null,
				cwd: '/w',
				argv: ['claude'],
				status: 'running',
				pid: 1,
				foreground_command: { pid: 1, name: 'claude', args: [] },
				owner_agent_id: null,
			},
			{
				terminal_id: 'x',
				pty_id: 'p2',
				title: 'old',
				label: null,
				cwd: '/',
				argv: [],
				status: 'exited',
				pid: null,
				foreground_command: null,
				owner_agent_id: null,
			},
		] as TerminalDescriptor[];
		const runs = [
			{
				run_id: 'run-12345678',
				engine_id: 'codex',
				status: 'running',
				owner: 'ned',
				brief: 'nightly',
			},
		] as ChiCacheRow[];
		const rows = sessionRows(terms, runs);
		expect(rows.map((r) => r.label)).toEqual(['claude', 'codex · nightly']);
		expect(rows[0]?.target).toMatchObject({ kind: 'pty', ptyId: 'p1', agent: 'claude' });
		expect(rows[1]?.target).toMatchObject({ kind: 'chi', runId: 'run-12345678' });
	});

	it('a plain shell is a session but never a dispatch target', () => {
		const terms = [
			{
				terminal_id: 'b',
				pty_id: 'bash-1',
				title: 'bash -l',
				label: null,
				cwd: '/w',
				argv: ['bash', '-l'],
				status: 'running',
				pid: 2,
				foreground_command: { pid: 2, name: 'bash', args: ['bash', '-l'] },
				owner_agent_id: null,
			},
		] as TerminalDescriptor[];
		const rows = sessionRows(terms, []);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.target).toBeNull();
		expect(dispatchTargets(rows)).toEqual([]);
	});

	it('the served foreground snapshot wins over the descriptor', () => {
		const terms = [
			{
				terminal_id: 't',
				pty_id: 'p1',
				title: 'claude',
				label: null,
				cwd: '/w',
				argv: ['claude'],
				status: 'running',
				pid: 1,
				foreground_command: { pid: 1, name: 'claude', args: [] },
				owner_agent_id: null,
			},
		] as TerminalDescriptor[];
		const rows = sessionRows(terms, [], { p1: { pid: 1, name: 'bash', args: ['bash'] } });
		expect(dispatchTargets(rows)).toEqual([]);
	});
});

describe('agentCliOf', () => {
	const fg = (name: string, args: string[] = []) => ({ pid: 1, name, args });

	it('matches the agent CLIs by process name', () => {
		for (const n of ['claude', 'codex', 'agy', 'opencode', 'pi']) expect(agentCliOf(fg(n))).toBe(n);
		expect(agentCliOf(fg('codex-x86_64-un'))).toBe('codex');
		expect(agentCliOf(fg('.opencode'))).toBe('opencode');
	});

	it('matches node/bun-wrapped CLIs by their entry script', () => {
		expect(
			agentCliOf(fg('node', ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js']))
		).toBe('claude');
		expect(agentCliOf(fg('node', ['/usr/bin/node', '/opt/bin/codex.js', '--yolo']))).toBe('codex');
		expect(
			agentCliOf(fg('node', ['node', '/x/node_modules/@mariozechner/pi-coding-agent/dist/cli.js']))
		).toBe('pi');
		expect(agentCliOf(fg('MainThread', ['node', '--no-warnings', '/x/bin/opencode']))).toBe(
			'opencode'
		);
		expect(agentCliOf(fg('node', ['node', '/usr/bin/npx', '@openai/codex@latest']))).toBe('codex');
	});

	it('is fail-closed for shells, editors and arguments', () => {
		for (const n of ['bash', 'zsh', 'fish', 'sh', 'vim', 'python3', 'pip', 'claudette']) {
			expect(agentCliOf(fg(n))).toBeNull();
		}
		expect(agentCliOf(fg('bash', ['bash', '-c', 'claude']))).toBeNull();
		expect(agentCliOf(fg('node', ['node', 'build.js', 'codex']))).toBeNull();
		expect(agentCliOf(fg('node', ['node']))).toBeNull();
		expect(agentCliOf(null)).toBeNull();
		expect(agentCliOf(undefined)).toBeNull();
	});

	it('foregroundRefusal names what replaced the agent', () => {
		const t = {
			kind: 'pty' as const,
			key: 'pty:p',
			ptyId: 'p',
			agent: 'claude' as const,
			label: 'claude · w',
		};
		expect(foregroundRefusal(t, fg('claude'))).toBeNull();
		expect(foregroundRefusal(t, fg('bash'))).toMatch(/no longer running an agent.*`bash`/);
		expect(foregroundRefusal(t, null)).toMatch(/no longer running an agent/);
	});
});

describe('sessionRows with no foreground snapshot', () => {
	it('falls back to the descriptor when the snapshot is null (older daemon)', () => {
		const rows = sessionRows(
			[
				{
					pty_id: 'p1',
					label: 'claude · session 1',
					title: '',
					argv: ['claude'],
					status: 'running',
					foreground_command: { pid: 1, name: 'claude', args: ['claude'] },
				} as never,
			],
			[],
			null
		);
		expect(rows.map((r) => r.label)).toEqual(['claude · session 1']);
		expect(rows[0].target).not.toBeNull();
	});
});

describe('terminalConversation', () => {
	const wired = {
		pid: 1,
		name: 'claude',
		args: ['claude', '--settings', '/data/claude-hooks-t1.json'],
	};
	const reports = { t1: { session_id: 'sess-1' } };

	it('names the session a claude launched for this terminal reported', () => {
		expect(terminalConversation('t1', 'claude', wired, reports)).toEqual({
			source: { kind: 'claude', sessionId: 'sess-1' },
		});
	});

	it('does not guess from a report another claude may have left', () => {
		const byHand = { pid: 2, name: 'claude', args: ['claude'] };
		const other = { ...wired, args: ['claude', '--settings', '/data/claude-hooks-t2.json'] };
		for (const [fg, reps] of [
			[byHand, reports],
			[other, reports],
			[wired, {}],
			[wired, null],
			[null, reports],
		] as const) {
			expect(terminalConversation('t1', 'claude', fg, reps)).toHaveProperty('reason');
		}
	});

	it('says why a shell or another agent has nothing to show', () => {
		expect(terminalConversation('t1', null, null, reports)).toEqual({
			reason: 'No agent is running in this terminal.',
		});
		expect(terminalConversation('t1', 'codex', wired, reports)).toHaveProperty('reason');
	});
});

describe('run rows', () => {
	const run = (over: Partial<ChiCacheRow>) =>
		({
			run_id: 'r1',
			engine_id: 'claude-code',
			status: 'done',
			external_id: null,
			brief: 'x',
			...over,
		}) as ChiCacheRow;

	it('reads a run by run id, and a Claude session that was never a run by session id', () => {
		const [a, b] = sessionRows(
			[],
			[run({ external_id: 's9' }), run({ run_id: 's8', external_id: 's8' })]
		);
		expect(a.conversation).toEqual({ source: { kind: 'run', runId: 'r1' } });
		expect(b.conversation).toEqual({ source: { kind: 'claude', sessionId: 's8' } });
	});

	it('offers a run to the dispatch bar, but not a session that was never one', () => {
		const rows = sessionRows(
			[],
			[run({ external_id: 's9' }), run({ run_id: 's8', external_id: 's8' })]
		);
		expect(rows).toHaveLength(2);
		expect(dispatchTargets(rows).map((t) => t.key)).toEqual(['run:r1']);
	});

	it('says a run needs permission', () => {
		const [r] = sessionRows([], [run({ status: 'awaiting_auth' })]);
		expect(r).toMatchObject({ detail: 'needs permission', tone: 'warn' });
	});
});
