// The one list of sessions: its order, that it holds still, and what needs you.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	needs: [] as unknown[],
	share: null as unknown,
	rows: [] as unknown[],
}));
vi.mock('@/lib/queries/needs-you', async (o) => ({
	...(await o<object>()),
	useNeedsYou: () => ({ rows: h.needs, count: h.needs.length, state: 'ready', error: null }),
}));
// Not "a · w", as on its tab: names are easier to read here without the folder.
vi.mock('@/terminal/use-terminal-titles', () => ({ useTerminalTitles: () => () => undefined }));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), currentShare: () => h.share }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	settingsReadFile: async () => ({ effective: { workspace: { conversations: true } } }),
	sessionList: async () => h.rows,
}));

import { useShellStore } from '@/lib/shell/shell-store';
import type { SessionRow, SessionState } from '@/lib/transport/chat-client';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { useAgentActivityStore } from '@/terminal/agent-activity';
import * as store from '@/terminal/session-store';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { holdPlaces } from './session-rows';
import { FoundSessions, SessionsSection } from './sessions';

const LONG_AGO = 1_000;
const tab = (id: string, over: Partial<TerminalTab> = {}): TerminalTab => ({
	id,
	title: id,
	spec: { cwd: '/w', cmd: ['codex'], wrap: { engine: 'codex' } } as TerminalTab['spec'],
	ptyId: 'x',
	status: 'running',
	exitCode: null,
	createdAt: LONG_AGO,
	owner: { kind: 'sidepane' },
	...over,
});
const talk = (id: string, state: SessionState, over: Partial<SessionRow> = {}) =>
	({
		id,
		engine_id: 'codex',
		title: id,
		cwd: '/w',
		project_id: 'p',
		mode: 'default',
		state,
		started_at: new Date(LONG_AGO).toISOString(),
		last_seen_at: null,
		archived_at: null,
		...over,
	}) as SessionRow;
const asks = (id: number, terminalId: string, createdAt: number) => ({
	id,
	kind: 'permission',
	title: 'wants to run',
	action: { kind: 'permission.decide', terminalId },
	createdAt,
});
const works = (...ids: string[]) =>
	useAgentActivityStore.setState({
		byTerminal: Object.fromEntries(
			ids.map((id) => [
				id,
				{ state: 'working', tool: 'Bash', since: Date.now(), heardAt: Date.now() },
			])
		) as never,
	});
const has = (tabs: TerminalTab[], rows: SessionRow[] = []) => {
	h.rows = rows;
	act(() => {
		resetConversationsForTests({ enabled: true, rows, loaded: true });
		useTerminalStore.setState({ tabs, settled: true, restoreError: null });
	});
};
const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<SessionsSection projectId="p" />
		</QueryClientProvider>
	);
/** Name and word of each row, from the top. */
const rows = () =>
	// The way to the past ones is no session.
	[...document.querySelectorAll<HTMLElement>('[data-list-row]')]
		.filter((r) => r.textContent !== 'Past sessions')
		.map((r) => {
			const parts = [...r.children].filter(
				// Not the marks, nor the engine's logo.
				(c) => !c.hasAttribute('aria-hidden') && !/^(Claude|Codex)$/.test(c.textContent ?? '')
			);
			return parts
				.map((c) => c.textContent)
				.filter(Boolean)
				.join(' · ');
		});

beforeEach(() => {
	h.needs = [];
	h.share = null;
	useAgentActivityStore.setState({ byTerminal: {} });
	useShellStore.setState({
		projects: ['p', 'q'].map(
			(id) =>
				({ id, display_name: id, root_path: id === 'p' ? '/w' : '/q', archived_at: null }) as never
		),
		activeProjectId: 'p',
		activeProject: { id: 'p', root_path: '/w', extra_roots: [] },
	});
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	resetConversationsForTests();
	useTerminalStore.setState({ tabs: [], settled: false });
});

describe('the order', () => {
	it('what needs you, what failed, what works, what is ready, shells, and what is over', () => {
		works('w2', 'w1', 'asks-late', 'asks-early');
		h.needs = [asks(1, 'asks-late', 900), asks(2, 'asks-early', 100)];
		has(
			[
				tab('ended', { status: 'exited', endedAt: 5 }),
				tab('shell', { spec: { cwd: '/w', cmd: ['zsh'] } as never }),
				tab('ready'),
				tab('w2', { createdAt: 20 }),
				tab('w1', { createdAt: 10 }),
				tab('asks-late'),
				tab('asks-early'),
				tab('broken', { status: 'error', startError: { why: 'x', folder: 'there' }, startedAt: 1 }),
			],
			[talk('cut off', 'interrupted'), talk('talks', 'running'), talk('waits', 'needs_you')]
		);
		show();
		const names = rows().map((r) => r.split(' · ')[0]);
		expect(names.slice(0, 3)).toEqual(['asks-early', 'asks-late', 'waits']);
		expect(new Set(names.slice(3, 5))).toEqual(new Set(['cut off', 'broken']));
		expect(names.slice(5)).toEqual(['w1', 'w2', 'talks', 'ready', 'shell', 'ended']);
		expect(rows()).toContain('asks-early · needs you');
		expect(rows()).toContain('w1 · working');
		expect(rows()).toContain('broken · didn’t start');
		// A shell that just runs has nothing to say.
		expect(rows()).toContain('shell');
	});

	it('someone else’s request says nothing here', () => {
		h.needs = [asks(1, 'in-another-project', 100)];
		has([tab('ready')]);
		show();
		expect(rows()).toHaveLength(1);
		expect(document.body.textContent).not.toMatch(/needs you/i);
	});

	it('a conversation in a terminal is one row, by the host’s word and not by its name', () => {
		const inTerminal = talk('Fix login', 'in_terminal');
		const its = tab('t', {
			spec: { cwd: '/w', cmd: ['codex'], conversationId: 'Fix login' } as never,
		});
		has([its], [inTerminal]);
		const { unmount } = show();
		expect(rows()).toHaveLength(1);
		unmount();
		// The same title is no reason, nor is a terminal that has closed.
		for (const other of [tab('Fix login'), { ...its, status: 'exited' as const }]) {
			has([other], [inTerminal]);
			const r = show();
			expect(rows()).toHaveLength(2);
			r.unmount();
		}
	});

	it('folds away all but the newest few that are over', async () => {
		has([
			tab('ready'),
			...[1, 2, 3, 4, 5].map((n) => tab(`old${n}`, { status: 'exited', endedAt: n })),
		]);
		show();
		expect(rows()).toEqual(
			['ready · ready', 'old5 · ended', 'old4 · ended', 'old3 · ended', '2 earlier'].map((r) =>
				r.startsWith('ready') ? expect.stringMatching(/^ready/) : r
			)
		);
		await userEvent.click(screen.getByRole('button', { name: '2 earlier' }));
		expect(rows().slice(-2)).toEqual(['old2 · ended', 'old1 · ended']);
	});

	it('a search by name finds those that are folded away as well', () => {
		has(
			[1, 2, 3, 4, 5].map((n) => tab(`old${n}`, { status: 'exited', endedAt: n })),
			[talk('elsewhere old', 'idle', { project_id: 'q', cwd: '/q' })]
		);
		render(
			<QueryClientProvider client={new QueryClient()}>
				<FoundSessions projectId="p" text="old1" />
				<FoundSessions projectId="p" text="elsewhere" />
			</QueryClientProvider>
		);
		expect(rows()).toEqual(['old1 · ended']);
	});

	it('one that a restart stopped is in sight, before those that ended', () => {
		has([
			...[1, 2, 3].map((n) => tab(`old${n}`, { status: 'exited', endedAt: n })),
			tab('cut', { status: 'exited', waits: true }),
		]);
		show();
		expect(rows().filter((r) => / · /.test(r))[0]).toBe('cut · stopped');
	});

	it('says of a conversation that it skips all permissions', () => {
		has([], [talk('a', 'idle', { mode: 'bypassPermissions' }), talk('b', 'idle')]);
		show();
		expect(
			screen.getByRole('button', { name: /^(Codex )?a.*Runs everything without asking/ })
		).toBeTruthy();
		expect(screen.getByRole('button', { name: /b ready$/ }).textContent).not.toMatch(/asking/);
	});

	it('marks a Claude terminal that Ikenga started, with a sign and no words', () => {
		const by = (engine: string) =>
			({ spec: { cwd: '/w', cmd: [engine], wrap: { engine } } }) as Partial<TerminalTab>;
		has([
			tab('ours', by('claude')),
			tab('codex', by('codex')),
			tab('asker', {
				spec: { cwd: '/w', cmd: ['claude'], wrap: { engine: 'claude', asks: true } },
			} as never),
			// `claude` typed into a shell: how it was started isn't known.
			tab('typed', { spec: { cwd: '/w', cmd: ['zsh'] } as never, claudeSessionId: 's' }),
			tab('over', { ...by('claude'), status: 'exited' }),
		]);
		show();
		const says = (name: string) =>
			screen.getByRole('button', { name: new RegExp(`\\b${name}\\b`) }).textContent;
		expect(says('ours')).toMatch(/Runs everything without asking/);
		expect(says('ours')).not.toMatch(/Skip all/);
		for (const other of ['codex', 'asker', 'typed', 'over'])
			expect(says(other)).not.toMatch(/asking/);
	});
});

describe('rows that don’t jump', () => {
	const row = (key: string, n = 0) => ({ key, n });
	const list = (shown: object[], earlier: object[] = []) =>
		({ shown, earlier, gone: new Set() }) as never;

	it('stay where they were, with what they say now', () => {
		const r = holdPlaces(
			list([row('a'), row('b'), row('c')], [row('old')]),
			list([row('c', 1), row('new'), row('old'), row('a', 1)])
		) as { shown: object[]; earlier: object[]; gone: Set<string> };
		expect(r.shown).toEqual([row('a', 1), row('b'), row('c', 1), row('new')]);
		expect(r.earlier).toEqual([row('old')]);
		expect([...r.gone]).toEqual(['b']);
	});

	it('hold while the pointer is there, and sort themselves a second after', () => {
		vi.useFakeTimers();
		has([tab('a', { createdAt: 1 }), tab('b', { createdAt: 2 }), tab('c', { createdAt: 3 })]);
		const { container } = show();
		const names = () => rows().map((r) => r.split(' · ')[0]);
		const box = container.firstElementChild as HTMLElement;
		fireEvent.pointerEnter(box);
		act(() => {
			h.needs = [asks(1, 'c', 100)];
			useTerminalStore.setState({ tabs: [tab('new'), tab('b'), tab('c')] });
		});
		expect(rows()).toEqual([
			expect.stringMatching(/^a · closed$/),
			expect.stringMatching(/^b/),
			'c · needs you',
			expect.stringMatching(/^new/),
		]);
		const gone = screen.getByRole('button', { name: /a closed$/ });
		expect(gone.getAttribute('aria-disabled')).toBe('true');
		fireEvent.pointerLeave(box);
		act(() => void vi.advanceTimersByTime(900));
		expect(names()[0]).toBe('a');
		act(() => void vi.advanceTimersByTime(200));
		expect(names()[0]).toBe('c');
		expect(names()).not.toContain('a');
	});

	it('a row that has the focus keeps it when it moves', () => {
		has([tab('a', { createdAt: 1 }), tab('b', { createdAt: 2 })]);
		show();
		// `b` goes up by `a` being moved down.
		const a = screen.getByRole('button', { name: /\ba (ready|open)$/ });
		act(() => a.focus());
		act(() => {
			h.needs = [asks(1, 'b', 100)];
			useTerminalStore.setState({ tabs: [tab('a'), tab('b')] });
		});
		expect(document.activeElement).toBe(a);
	});
});

describe('sessions that didn’t come back', () => {
	const away = (id: string, over: Partial<TerminalTab> = {}) =>
		tab(id, { status: 'exited', waits: true, lastClaudeSessionId: 's', ...over });

	it('are agents that were running, not shells, nor ones that ended by themselves', () => {
		const old = { status: 'error' as const, createdAt: 1 };
		expect(store.didntComeBack(away('a'))).toBe(true);
		expect(store.didntComeBack(tab('failed', old))).toBe(true);
		expect(store.didntComeBack(tab('ran since', { ...old, startedAt: 9 }))).toBe(false);
		expect(store.didntComeBack(tab('new', { ...old, createdAt: Date.now() + 1 }))).toBe(false);
		expect(store.didntComeBack(tab('ended', { status: 'exited' }))).toBe(false);
		expect(store.didntComeBack(away('closed', { closed: true }))).toBe(false);
		expect(store.didntComeBack(away('sh', { spec: { cwd: '/w', cmd: ['zsh'] } as never }))).toBe(
			false
		);
	});

	it('nothing is said before it is settled whether they start by themselves', () => {
		has([away('a')]);
		act(() => useTerminalStore.setState({ settled: false }));
		show();
		expect(screen.queryByText(/didn’t come back/)).toBeNull();
		act(() => useTerminalStore.setState({ settled: true }));
		expect(screen.getByText('1 session didn’t come back')).toBeTruthy();
	});

	it('are named, with what would happen to each', () => {
		has([
			away('one'),
			away('two', { lastClaudeSessionId: null }),
			away('three'),
			away('four'),
			away('lost', {
				waits: undefined,
				status: 'error',
				createdAt: 1,
				startError: { why: '', folder: 'missing' },
			}),
		]);
		show();
		const said = screen.getByRole('region', { name: 'Sessions that didn’t come back' });
		expect(said.textContent).toContain('5 sessions didn’t come back');
		expect(said.textContent).toContain('and 2 more were open before the restart.');
		expect(said.textContent).toContain(
			'two has no conversation to go on with and would start fresh.'
		);
		expect(said.textContent).toContain('The folder of lost isn’t there any more.');
		const button = screen.getByRole('button', { name: 'Bring them back' });
		expect(button.closest('[data-person-only]')).not.toBeNull();
	});

	it('aren’t offered again once dismissed', async () => {
		has([away('gone1'), away('gone2')]);
		const { unmount } = show();
		await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
		expect(screen.queryByText(/didn’t come back/)).toBeNull();
		unmount();
		show();
		expect(screen.queryByText(/didn’t come back/)).toBeNull();
		// They are still in the list.
		expect(rows()).toEqual([
			expect.stringMatching(/^gone. · stopped$/),
			expect.stringMatching(/^gone. · stopped$/),
		]);
	});
});

describe('someone it is shared with', () => {
	it('sees the conversations, and nothing they can’t do', async () => {
		h.share = { scope: 'project' };
		has([], [talk('a', 'idle')]);
		const { unmount } = show();
		expect(rows()).toHaveLength(1);
		expect(screen.queryByRole('button', { name: /New session|Bring/ })).toBeNull();
		unmount();
		has([]);
		show();
		await waitFor(() => screen.getByText('No conversations in this project yet.'));
		expect(screen.queryByRole('button')).toBeNull();
	});

	it('with one file is told that sessions aren’t shared', () => {
		h.share = { scope: 'artifact' };
		has([], [talk('a', 'idle')]);
		show();
		expect(document.body.textContent).toBe('Sessions aren’t shared with you.');
	});
});
