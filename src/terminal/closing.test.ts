// What closing a tab does to the terminal in it: nothing that runs is ended
// unless a person asked, whoever closed the tab.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalDescriptor } from '@/lib/tauri-cmd';

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	daemon: vi.fn(),
	dispose: vi.fn(),
	attach: vi.fn(),
	ptys: new Map<string, { kill: () => Promise<void>; exited: boolean; exitCode: number | null }>(),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	ptyTerminalList: mocks.list,
}));
vi.mock('./pty-bridge', () => ({
	daemonCall: mocks.daemon,
	Pty: { attach: mocks.attach, spawn: vi.fn() },
}));
vi.mock('./pty-registry', () => ({
	getPty: (id: string) => mocks.ptys.get(id),
	disposePty: mocks.dispose,
	acquirePty: (_: string, open: () => Promise<unknown>) => open(),
}));

import { makeLeaf } from '@/lib/panes/pane-reducer';
import { lastClose, usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import { useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { forgetEnded, leftRunningBy, shownIds } from './closing';
import { onPutAway } from './put-away';
import { type TerminalTab, useTerminalStore } from './session-store';

const kill = vi.fn();
const route: PaneView = { kind: 'route', path: '/' };
const view = (sessionId: string): PaneView => ({ kind: 'terminal', sessionId });

/** `front`: what is in front of the shell with pid 10; `null` can't be seen. */
function terminal(id: string, tab: Partial<TerminalTab> = {}, front?: [string, number] | null) {
	useTerminalStore.setState((s) => ({
		tabs: [
			...s.tabs,
			{
				id,
				title: id,
				spec: { cwd: '/w', cmd: ['bash', '-l'] },
				ptyId: `pty-${id}`,
				status: 'running',
				exitCode: null,
				createdAt: 1,
				owner: { kind: 'sidepane' },
				...tab,
			},
		],
	}));
	mocks.ptys.set(id, {
		exited: false,
		exitCode: null,
		kill: async () => {
			kill(id);
			useTerminalStore.getState().setStatus(id, 'exited', 0);
		},
	});
	listed.push({
		terminal_id: id,
		pty_id: `pty-${id}`,
		status: 'running',
		child_pid: 10,
		foreground_command:
			front === null
				? null
				: { name: front?.[0] ?? 'bash', pid: front?.[1] ?? 10, args: [], cwd: null },
	} as unknown as TerminalDescriptor);
}
let listed: TerminalDescriptor[] = [];
const agent = { spec: { cwd: '/w', cmd: ['bash', '-c', 'claude'], wrap: {} } };

const tab = (id: string) => useTerminalStore.getState().tabs.find((t) => t.id === id);
const pane = () => usePaneStore.getState().focusedId;
function open(...views: PaneView[]) {
	const root = { ...makeLeaf(route), tabs: [route, ...views] };
	usePaneStore.getState().hydrate({ root, focusedId: root.id, closedHistory: [] });
}
async function closed(end?: string[]) {
	usePaneStore.getState().closeTab(pane(), 1, { end });
	return lastClose();
}

beforeEach(() => {
	vi.clearAllMocks();
	listed = [];
	mocks.ptys.clear();
	mocks.list.mockImplementation(async () => listed);
	mocks.daemon.mockResolvedValue(null);
	useTerminalStore.setState({ tabs: [], activeId: null });
	useCompanionStore.setState({ tabs: [] });
	useDetachedSurfaces.setState({ surfaceToWindow: {} });
	open();
});

describe('closing a tab', () => {
	it('leaves a running agent running, and keeps its record', async () => {
		terminal('a', agent);
		open(view('a'));
		expect(await closed()).toEqual({ running: ['a'], ended: [], failed: [] });
		expect(kill).not.toHaveBeenCalled();
		expect(mocks.dispose).not.toHaveBeenCalled();
		expect(tab('a')).toMatchObject({ status: 'running', closed: true });
	});

	it('leaves an agent running even when its shell looks idle', async () => {
		// The shell around the agent is in front as well. Only its hooks say
		// that it has left.
		terminal('a', agent, ['bash', 10]);
		terminal('left', { ...agent, claudeSessionId: null, lastClaudeSessionId: 's' }, ['bash', 10]);
		open(view('a'));
		expect((await closed()).running).toEqual(['a']);
		open(view('left'));
		expect((await closed()).ended).toEqual(['left']);
	});

	it.each<[string, Partial<TerminalTab>, [string, number] | null]>([
		['a command in a shell', {}, ['node', 22]],
		['a script by the same name as the shell', {}, ['bash', 22]],
		['a terminal opened for a command', { spec: { cwd: '/w', cmd: ['ssh', 'box'] } }, ['ssh', 10]],
		['a script it was opened with', { spec: { cwd: '/w', cmd: ['bash', 'x.sh'] } }, ['bash', 10]],
		['one whose process can’t be seen', {}, null],
	])('leaves %s running', async (_, t, front) => {
		terminal('t', t, front);
		open(view('t'));
		expect((await closed()).running).toEqual(['t']);
		expect(kill).not.toHaveBeenCalled();
	});

	it('ends a shell at its prompt', async () => {
		terminal('t');
		open(view('t'));
		expect((await closed()).ended).toEqual(['t']);
		expect(kill).toHaveBeenCalledWith('t');
	});

	it('ends nothing when what runs can’t be read', async () => {
		terminal('t');
		mocks.list.mockRejectedValue(new Error('no'));
		open(view('t'));
		expect((await closed()).running).toEqual(['t']);
		expect(kill).not.toHaveBeenCalled();
	});

	it('ends what a person asked to end, and nothing beside it', async () => {
		terminal('a', agent);
		terminal('b', agent);
		open(view('a'), view('b'));
		const gone = vi.fn();
		const off = onPutAway(gone);
		usePaneStore.getState().splitFocused('horizontal');
		const [first] = usePaneStore.getState().leafIdsInOrder();
		usePaneStore.getState().closePane(first ?? '', { end: ['a'] });
		expect(await lastClose()).toEqual({ running: ['b'], ended: ['a'], failed: [] });
		expect(kill.mock.calls).toEqual([['a']]);
		expect(gone.mock.calls).toEqual([['a']]);
		off();
	});

	it('says so when one couldn’t be ended', async () => {
		terminal('a', agent);
		const pty = mocks.ptys.get('a');
		if (pty) pty.kill = () => Promise.reject(new Error('gone away'));
		open(view('a'));
		expect(await closed(['a'])).toEqual({ running: [], ended: [], failed: ['a'] });
		expect(tab('a')?.status).toBe('running');
	});

	it('never ends a conversation’s terminal, asked or not', async () => {
		terminal('h', { spec: { cwd: '/w', cmd: ['claude'], conversationId: 'c1' } });
		open(view('h'));
		expect((await closed(['h'])).running).toEqual(['h']);
		expect(kill).not.toHaveBeenCalled();
		expect(tab('h')?.status).toBe('running');
	});

	it.each([
		['another tab', () => open(view('t'), view('t'))],
		[
			'the studio',
			() =>
				open(view('t'), {
					kind: 'artifact-studio',
					path: '/x.html',
					density: 'loupe',
					attachedTerminalId: 't',
				}),
		],
		[
			'the Companion',
			() => {
				open(view('t'));
				useCompanionStore.setState({ tabs: [view('t')] });
			},
		],
		[
			'a window of its own',
			() => {
				open(view('t'));
				useDetachedSurfaces.setState({ surfaceToWindow: { 'terminal:pty-t': 'w2' } });
			},
		],
	])('leaves one that %s still shows alone', async (_, arrange) => {
		terminal('t');
		arrange();
		expect(await closed()).toEqual({ running: [], ended: [], failed: [] });
		expect(kill).not.toHaveBeenCalled();
		expect(tab('t')?.closed).toBeFalsy();
	});

	it('lets the studio go without ending its terminal', async () => {
		terminal('t', { ...agent, owner: { kind: 'studio', paneId: 'p', artifactPath: '/x' } });
		open({
			kind: 'artifact-studio',
			path: '/x.html',
			density: 'loupe',
			attachedTerminalId: 't',
		});
		expect((await closed()).running).toEqual(['t']);
		expect(tab('t')?.owner.kind).toBe('sidepane');
	});

	it('ends nothing when a tab is moved or switched away from', async () => {
		terminal('t');
		open(view('t'));
		const before = lastClose();
		usePaneStore.getState().switchTab(pane(), 0);
		usePaneStore.getState().moveTab(pane(), 1, pane(), 'right');
		expect(lastClose()).toBe(before);
		expect(kill).not.toHaveBeenCalled();
	});

	it('sees terminals the daemon keeps', async () => {
		terminal('d', { mode: 'persistent' });
		mocks.daemon.mockResolvedValue(listed);
		mocks.list.mockResolvedValue([]);
		open(view('d'));
		expect((await closed()).ended).toEqual(['d']);
	});
});

describe('what to ask about', () => {
	const after = makeLeaf(route);
	it('is what would go on out of sight, and nothing else', async () => {
		terminal('agent', agent);
		terminal('prompt');
		terminal('dev', {}, ['node', 22]);
		terminal('over', { status: 'exited' });
		terminal('hosted', { spec: { cwd: '/w', cmd: ['claude'], conversationId: 'c1' } });
		const views = ['agent', 'prompt', 'dev', 'over', 'hosted'].map(view);
		expect(await leftRunningBy(views, after)).toEqual(['agent', 'dev']);
		expect(await leftRunningBy([view('agent')], makeLeaf(view('agent')))).toEqual([]);
	});
	it('asks when it can’t tell', async () => {
		terminal('prompt');
		mocks.list.mockRejectedValue(new Error('no'));
		expect(await leftRunningBy([view('prompt')], after)).toEqual(['prompt']);
	});
});

describe('reopening a closed terminal', () => {
	const reopen = async () => {
		usePaneStore.getState().reopenLastClosed();
		await vi.dynamicImportSettled();
	};
	const views = () => {
		const { root } = usePaneStore.getState();
		return root.type === 'leaf' ? root.tabs : [];
	};

	it('shows the one that still runs again', async () => {
		terminal('a', agent);
		open(view('a'));
		await closed();
		await reopen();
		expect(views()).toEqual([route, view('a')]);
		expect(tab('a')).toMatchObject({ status: 'running', closed: false });
	});

	it('shows one that has ended since, so it can be resumed', async () => {
		terminal('a', agent);
		open(view('a'));
		await closed(['a']);
		await reopen();
		expect(views()).toEqual([route, view('a')]);
		expect(tab('a')?.status).toBe('exited');
	});

	it('passes over one nothing is left of, and doesn’t open one twice', async () => {
		terminal('a', agent);
		open(view('a'));
		usePaneStore.setState({ closedHistory: [route, view('gone')] });
		await reopen();
		expect(views()).toEqual([route, view('a'), route]);
		usePaneStore.setState({ closedHistory: [view('a')] });
		await reopen();
		expect(views()).toHaveLength(3);
	});

	it('forgets an ended one once it can’t be reopened', async () => {
		terminal('a', agent);
		terminal('b', agent);
		open(view('a'));
		await closed(['a']);
		expect(tab('a')).toBeDefined();
		usePaneStore.setState({ closedHistory: [] });
		await forgetEnded();
		expect(tab('a')).toBeUndefined();
		expect(tab('b')).toBeDefined();
	});
});

it('counts a terminal as shown wherever it is', () => {
	terminal('t');
	const { tabs } = useTerminalStore.getState();
	const root = makeLeaf(route);
	expect([...shownIds({ root, parked: [], detached: {} }, tabs)]).toEqual([]);
	expect([...shownIds({ root: makeLeaf(view('t')), parked: [], detached: {} }, tabs)]).toEqual([
		't',
	]);
});
