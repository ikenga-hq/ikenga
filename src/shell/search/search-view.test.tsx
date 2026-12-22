// Search's promises: files never hold the rest up, an old answer never shows,
// the highlighted row stays put, and what is on screen is also said.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	fsSearch: vi.fn(),
	fsKind: vi.fn(),
	projectArtifactsWalk: vi.fn(),
	pkgKernelStatus: vi.fn(),
	listAllSkillActions: vi.fn(),
	recents: vi.fn(),
	startTerminal: vi.fn(),
	sessionList: vi.fn(),
	sessionSearch: vi.fn(),
	chiList: vi.fn(),
	goTo: vi.fn(),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	fsSearch: mocks.fsSearch,
	fsKind: mocks.fsKind,
	projectArtifactsScan: async (...a: unknown[]) => ({
		root: 'read',
		rows: await mocks.projectArtifactsWalk(...a),
		stopped_early: false,
		looked_at: 0,
		unreadable: [],
		unreadable_count: 0,
	}),
	pkgKernelStatus: mocks.pkgKernelStatus,
	listAllSkillActions: mocks.listAllSkillActions,
	notificationsList: () => Promise.resolve([]),
	seatsList: () => Promise.resolve([]),
	chiList: mocks.chiList,
	sessionList: mocks.sessionList,
	sessionSearch: mocks.sessionSearch,
	settingsReadFile: () => Promise.reject(new Error('no file')),
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	listen: () => Promise.resolve(() => {}),
	fetchStatuslineSnapshots: () => Promise.resolve({}),
}));
vi.mock('@/viewer/lib/recents', async (orig) => ({
	...(await orig<typeof import('@/viewer/lib/recents')>()),
	listViewerRecents: mocks.recents,
}));
vi.mock('@/terminal/single-terminal', () => ({
	createClaudeTerminalSession: mocks.startTerminal,
	createTerminalSession: vi.fn(),
}));
vi.mock('@/conversation/session-store', () => ({
	sessionStore: (id: string) => ({ goTo: (...at: unknown[]) => mocks.goTo(id, ...at) }),
}));
vi.mock('@/shell/panes/pane-views', () => ({ viewLabel: () => 'terminal' }));

import { findLeaf, getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useFilesStore } from '@/lib/shell/files-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { useTerminalStore } from '@/terminal/session-store';
import { placeLate, SearchView } from './search-view';

const close = vi.fn();
const never = () => new Promise<never>(() => {});
const found = (...matches: string[]) => ({ matches, truncated: false });
const kernel = (views: unknown[] = [], installed: unknown[] = []) => ({
	installed,
	registries: { views: { entries: views } },
});

beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
	Element.prototype.scrollIntoView = vi.fn();
	mocks.fsSearch.mockResolvedValue(found());
	mocks.fsKind.mockResolvedValue('file');
	mocks.projectArtifactsWalk.mockResolvedValue([
		{ path: '/a/q3.html', name: 'q3-splits-review', kind: 'report', modified_at: 1 },
	]);
	mocks.pkgKernelStatus.mockResolvedValue(kernel());
	mocks.listAllSkillActions.mockResolvedValue([]);
	mocks.recents.mockResolvedValue([]);
	mocks.sessionList.mockResolvedValue([]);
	mocks.sessionSearch.mockResolvedValue({ titles: [], found: [], next: null });
	mocks.chiList.mockResolvedValue([]);
	mocks.startTerminal.mockReturnValue('t-new');
	useShellStore.setState({
		projects: [{ id: 'a', display_name: 'Label Ops', root_path: '/a' }] as Project[],
		activeProjectId: 'a',
		activeProject: { id: 'a', root_path: '/a', extra_roots: [] } as never,
		defaultEngineId: null,
	});
	useFilesStore.setState({ showHidden: false, showIgnored: false });
	usePaneStore.getState().hydrate({
		root: { type: 'leaf', id: 'p1', tabs: [{ kind: 'route', path: '/' }], activeTabIdx: 0 },
		focusedId: 'p1',
		closedHistory: [],
	} as never);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

function mount() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<SearchView close={close} showShortcuts={vi.fn()} startPin={vi.fn()} attachChrome={vi.fn()} />
		</QueryClientProvider>
	);
	const input = screen.getByRole('combobox');
	return { input, type: (value: string) => fireEvent.change(input, { target: { value } }) };
}
/** They are read as search opens, before anyone has typed. */
const artifactsRead = () =>
	act(async () => {
		await vi.waitFor(() => expect(mocks.projectArtifactsWalk).toHaveBeenCalled());
	});
const order = () =>
	[...document.querySelectorAll<HTMLElement>('[data-search-group]')].map(
		(g) => g.dataset.searchGroup
	);
const selected = () => document.querySelector('[role="option"][aria-selected="true"]');
/** What each pane shows. */
const tabs = () => {
	const { root } = usePaneStore.getState();
	return getLeafIdsInOrder(root).map((id) => {
		const leaf = findLeaf(root, id)!;
		return leaf.tabs[leaf.activeTabIdx];
	});
};

describe('files', () => {
	it('the other groups are there and usable while the file search hangs', async () => {
		mocks.fsSearch.mockImplementation(never);
		const { type } = mount();
		await artifactsRead();
		type('split');
		expect(await screen.findByRole('option', { name: /q3-splits-review/ })).toBeTruthy();
		await waitFor(() => expect(mocks.fsSearch).toHaveBeenCalled());
		expect(screen.getByText('Searching files…')).toBeTruthy();
		await userEvent.keyboard('{Enter}');
		await waitFor(() => expect(tabs()).toEqual([{ kind: 'artifact', path: '/a/q3.html' }]));
	});

	it('a failed search says so, keeps the rest, and can be tried again', async () => {
		mocks.fsSearch.mockRejectedValueOnce(new Error('not allowed'));
		const { type } = mount();
		type('split');
		expect((await screen.findByRole('alert')).textContent).toContain("Couldn't search files");
		expect(screen.getByRole('option', { name: /q3-splits-review/ })).toBeTruthy();
		mocks.fsSearch.mockResolvedValue(found('/a/src/split.ts'));
		await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByRole('option', { name: 'split.ts, src' })).toBeTruthy();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('waits for typing to stop, and never shows an answer to older text', async () => {
		let answer!: (r: unknown) => void;
		mocks.fsSearch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
		const { type } = mount();
		type('sp');
		type('spl');
		await waitFor(() => expect(mocks.fsSearch).toHaveBeenCalledTimes(1));
		expect(mocks.fsSearch.mock.calls[0]![1]).toBe('spl');
		mocks.fsSearch.mockResolvedValue(found('/a/new.ts'));
		type('new');
		await act(async () => answer(found('/a/spl-old.ts')));
		expect(await screen.findByRole('option', { name: 'new.ts' })).toBeTruthy();
		expect(screen.queryByRole('option', { name: /spl-old/ })).toBeNull();
	});

	it("follows the sidebar's hidden and ignored switches", async () => {
		useFilesStore.setState({ showHidden: true, showIgnored: true });
		mount().type('env');
		await waitFor(() => expect(mocks.fsSearch).toHaveBeenCalledWith('/a', 'env', true, true));
	});

	it('arriving files keep the highlight and go in below it', async () => {
		let answer!: (r: unknown) => void;
		mocks.fsSearch.mockImplementation(() => new Promise((r) => (answer = r)));
		const { type } = mount();
		await artifactsRead();
		type('split');
		await waitFor(() => expect(mocks.fsSearch).toHaveBeenCalled());
		expect(order()[0]).toBe('artifacts');
		const before = selected();
		expect(before?.textContent).toContain('q3-splits-review');
		await act(async () => answer(found('/a/split.ts')));
		await screen.findByRole('option', { name: 'split.ts' });
		expect(order().slice(0, 2)).toEqual(['artifacts', 'files']);
		expect(selected()).toBe(before);
	});

	it('says how many it left out', async () => {
		const many = Array.from({ length: 500 }, (_, i) => `/a/split-${i}.ts`);
		mocks.fsSearch.mockResolvedValue({ matches: many, truncated: true });
		mount().type('split');
		expect(await screen.findByText('8 of more than 500')).toBeTruthy();
	});

	it('a folder is shown in Files, not opened as a file', async () => {
		mocks.fsSearch.mockResolvedValue(found('/a/splits'));
		mocks.fsKind.mockResolvedValue('dir');
		const { type } = mount();
		type('/splits');
		await screen.findByRole('option', { name: 'splits' });
		await userEvent.keyboard('{Enter}');
		await waitFor(() => expect(usePaneStore.getState().revealRequest?.path).toBe('/a/splits'));
		expect(tabs()).toEqual([{ kind: 'route', path: '/' }]);
	});

	it('a project with no folder says why there are none', async () => {
		useShellStore.setState({
			projects: [{ id: 'a', display_name: 'Loose', root_path: null }] as Project[],
		});
		mount().type('/x');
		expect(await screen.findByText(/This project has no folder/)).toBeTruthy();
		expect(mocks.fsSearch).not.toHaveBeenCalled();
	});
});

describe('placeLate()', () => {
	it('uses the usual order when nothing above the highlight moves', () => {
		expect(
			placeLate(['sessions', 'actions'], ['sessions', 'files', 'actions'], 'sessions')
		).toEqual(['sessions', 'files', 'actions']);
	});
	it('goes below the highlighted group otherwise', () => {
		expect(
			placeLate(['artifacts', 'actions'], ['files', 'artifacts', 'actions'], 'actions')
		).toEqual(['artifacts', 'actions', 'files']);
	});
});

describe('keys', () => {
	it('Ctrl+Enter opens beside, leaving this pane alone', async () => {
		const { input, type } = mount();
		type('q3');
		await screen.findByRole('option', { name: /q3-splits-review/ });
		fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
		await waitFor(() =>
			expect(tabs()).toEqual([
				{ kind: 'route', path: '/' },
				{ kind: 'artifact', path: '/a/q3.html' },
			])
		);
	});

	it('Shift+Enter starts a session with the text; Enter with nothing found does not', async () => {
		const { input, type } = mount();
		type('fix the totals');
		await screen.findByText(/Nothing matches/);
		fireEvent.keyDown(input, { key: 'Enter' });
		expect(close).not.toHaveBeenCalled();
		fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
		await waitFor(() =>
			expect(mocks.startTerminal).toHaveBeenCalledWith(
				{ engine: 'claude', prompt: 'fix the totals' },
				'claude'
			)
		);
		expect(tabs()).toEqual([{ kind: 'terminal', sessionId: 't-new' }]);
	});

	it('Enter on a button presses the button, not the highlighted row', async () => {
		const { type } = mount();
		type('q3');
		await screen.findByRole('option', { name: /q3-splits-review/ });
		screen.getByRole('button', { name: 'Actions only' }).focus();
		await userEvent.keyboard('{Enter}');
		expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('>q3');
		expect(close).not.toHaveBeenCalled();
	});

	it('>, @ and / keep the list to one group', async () => {
		mocks.fsSearch.mockResolvedValue(found('/a/split.ts'));
		const { type } = mount();
		type('>split');
		await waitFor(() => expect(order()).toEqual(['actions']));
		type('/split');
		await waitFor(() => expect(order()).toEqual(['files']));
		type('@split');
		await waitFor(() => expect(order()).toEqual([]));
	});
});

describe('what it lists', () => {
	it('with nothing typed: recent files of this project, no actions', async () => {
		mocks.recents.mockResolvedValue([{ path: '/a/src/one.ts' }, { path: '/b/two.ts' }]);
		mount();
		expect(await screen.findByRole('option', { name: 'one.ts, src' })).toBeTruthy();
		expect(screen.queryByRole('option', { name: /two\.ts/ })).toBeNull();
		expect(order()).toEqual(['files']);
	});

	it('pages show only when a package provides them, and the dead rows are gone', async () => {
		const { type } = mount();
		type('>');
		await screen.findByRole('option', { name: 'New terminal' });
		for (const gone of [/coming soon/i, /use Files mode/i, /inbox/i, /finance/i, /outbox/i]) {
			expect(screen.queryByRole('option', { name: gone })).toBeNull();
		}
	});

	it('lists a package page, and the outbox pages once that package is there', async () => {
		mocks.pkgKernelStatus.mockResolvedValue(
			kernel(
				[
					{
						pkg_id: 'com.ikenga.mail',
						pkg_name: 'Mail',
						qualified_id: 'com.ikenga.mail:inbox',
						id: 'inbox',
						title: 'Inbox',
						route: '/inbox',
						pane_route: '/pkg/com.ikenga.mail/inbox',
					},
				],
				[
					{ id: 'com.ikenga.mail', enabled: true },
					{ id: 'com.ikenga.outbound', enabled: true },
				]
			)
		);
		mount().type('>go to');
		expect(await screen.findByRole('option', { name: 'Go to Inbox, Mail' })).toBeTruthy();
		expect(screen.getByRole('option', { name: 'Go to Outbox approvals' })).toBeTruthy();
	});

	it('finds a setting and opens its page at the control', async () => {
		mount().type('density');
		await userEvent.click(
			await screen.findByRole('option', { name: 'Space between rows, Appearance' })
		);
		await waitFor(() =>
			expect(tabs()).toMatchObject([
				{ kind: 'route', path: '/settings/appearance?show=appearance.density' },
			])
		);
	});

	it('finds a settings page by name, once, at the address it has now', async () => {
		const { type } = mount();
		type('keys, menus');
		await userEvent.click(
			await screen.findByRole('option', { name: 'Keys, menus and actions, Settings' })
		);
		await waitFor(() =>
			expect(tabs()).toMatchObject([{ kind: 'route', path: '/settings/actions/keys' }])
		);
	});

	it('lists a page named after its one control once', async () => {
		mount().type('audit log');
		expect(await screen.findAllByRole('option', { name: /^Audit log,/ })).toHaveLength(1);
	});

	it('says when a setting is not on this computer, and doesn’t open it', async () => {
		mount().type('wsl network');
		const row = await screen.findByRole('option', {
			name: 'WSL network, Terminal · Only on Windows.',
		});
		expect(row.getAttribute('aria-disabled')).toBe('true');
	});
});

describe('sessions', () => {
	const terminal = (id: string, title: string) =>
		({
			id,
			title,
			ptyId: `pty-${id}`,
			status: 'running',
			mode: 'ephemeral',
			createdAt: 1,
			spec: { cwd: '/a', cmd: ['claude'], wrap: { engine: 'claude' } },
		}) as never;
	afterEach(() => {
		useTerminalStore.setState({ tabs: [] });
		useDetachedSurfaces.setState({ surfaceToWindow: {} });
	});

	it('opening one shows it in the Companion too, and leaves the target alone', async () => {
		useTerminalStore.setState({ tabs: [terminal('t1', 'split rounding')] });
		const target = useShellStore.getState().companion.activeTarget;
		mount().type('@rounding');
		await userEvent.click(await screen.findByRole('option', { name: /split rounding/ }));
		await waitFor(() => expect(tabs()).toEqual([{ kind: 'terminal', sessionId: 't1' }]));
		expect(useShellStore.getState().companion.activeTarget).toEqual(target);
	});

	it('one in its own window stays there', async () => {
		useTerminalStore.setState({ tabs: [terminal('t1', 'split rounding')] });
		useDetachedSurfaces.setState({ surfaceToWindow: { 'terminal:pty-t1': 'win-2' } });
		mount().type('@rounding');
		await userEvent.click(await screen.findByRole('option', { name: /split rounding/ }));
		await waitFor(() => expect(useCompanionStore.getState().state).toBe('expanded'));
		expect(tabs()).toEqual([{ kind: 'route', path: '/' }]);
		expect(useDetachedSurfaces.getState().surfaceToWindow).toEqual({ 'terminal:pty-t1': 'win-2' });
	});
});

describe('conversations', () => {
	const talk = (id: string, title: string, more = {}) =>
		({
			id,
			title,
			engine_id: 'claude-code',
			cwd: '/a',
			project_id: 'a',
			state: 'idle',
			archived_at: null,
			...more,
		}) as never;
	const rows = [
		talk('c1', 'Split rounding', { state: 'needs_you' }),
		talk('c2', 'Split elsewhere', { project_id: 'b' }),
	];
	afterEach(() => resetConversationsForTests());

	it('are found by title along with sessions, and open here or beside', async () => {
		mocks.sessionList.mockResolvedValue(rows);
		useShellStore.setState((s) => ({
			projects: [...s.projects, { id: 'b', display_name: 'B', root_path: '/b' } as Project],
		}));
		resetConversationsForTests({ enabled: true, loaded: true, rows });
		const { input, type } = mount();
		type('@split');
		await screen.findByRole('option', { name: /^Split rounding, .*needs you$/ });
		expect(screen.queryByRole('option', { name: /Split elsewhere/ })).toBeNull();
		expect(order()).toEqual(['conversations']);
		fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
		await waitFor(() =>
			expect(tabs()).toEqual([
				{ kind: 'route', path: '/' },
				{ kind: 'conversation', sessionId: 'c1' },
			])
		);
	});

	it('a list that could not be read says so', async () => {
		mocks.sessionList.mockRejectedValue(new Error('server is down'));
		resetConversationsForTests({ enabled: true });
		mount();
		expect((await screen.findByRole('alert')).textContent).toContain(
			"Couldn't read your conversations"
		);
	});

	const said = (id: string, title: string, seqs: number[], more = {}) =>
		({
			...(talk(id, title, more) as object),
			matches: seqs.map((seq) => ({
				seq,
				time: Date.now() - 60_000,
				from: 'person',
				line: [{ text: `the ${seq} ` }, { text: 'Loop', hit: true }],
			})),
			more: false,
		}) as never;
	const answers = (...all: object[]) => {
		for (const a of all) {
			mocks.sessionSearch.mockResolvedValueOnce({ titles: [], found: [], next: null, ...a });
		}
	};

	it('messages come as they are found, and open where they were said', async () => {
		resetConversationsForTests({ enabled: true, loaded: true });
		let second: (v: unknown) => void = () => {};
		answers({ found: [said('c1', 'Fix login', [7, 3])], next: 'n1' });
		mocks.sessionSearch.mockReturnValueOnce(new Promise((ok) => (second = ok)));
		const { type } = mount();
		type('loop');
		const row = await screen.findByRole('option', { name: /^the 7 Loop, you in Fix login/ });
		expect(row.querySelector('strong')?.textContent).toBe('Loop');
		// One of each while everything is listed.
		expect(screen.queryByRole('option', { name: /the 3 Loop/ })).toBeNull();
		await act(async () => second({ titles: [], found: [said('c2', 'Old', [2])], next: null }));
		expect(mocks.sessionSearch.mock.calls).toEqual([
			['loop', null],
			['loop', 'n1'],
		]);
		await userEvent.click(await screen.findByRole('option', { name: /you in Old/ }));
		await waitFor(() => expect(tabs()).toEqual([{ kind: 'conversation', sessionId: 'c2' }]));
		expect(mocks.goTo).toHaveBeenCalledWith('c2', 2, 'loop');
	});

	it('a search is dropped when the words change', async () => {
		resetConversationsForTests({ enabled: true, loaded: true });
		let first: (v: unknown) => void = () => {};
		mocks.sessionSearch.mockReturnValueOnce(new Promise((ok) => (first = ok)));
		const { type } = mount();
		type('loop');
		await waitFor(() => expect(mocks.sessionSearch).toHaveBeenCalledTimes(1));
		type('loops');
		await act(async () => first({ titles: [], found: [said('c1', 'A', [1])], next: 'more' }));
		await waitFor(() => expect(mocks.sessionSearch).toHaveBeenCalledTimes(2));
		expect(mocks.sessionSearch.mock.calls[1]).toEqual(['loops', null]);
		await screen.findByText(/Nothing matches/);
	});

	it('names what is archived or in another project, and shows more with @', async () => {
		useShellStore.setState((s) => ({
			projects: [...s.projects, { id: 'b', display_name: 'B', root_path: '/b' } as Project],
		}));
		resetConversationsForTests({ enabled: true, loaded: true, rows });
		mocks.sessionList.mockResolvedValue(rows);
		answers({
			titles: [talk('c1', 'Split rounding'), talk('c9', 'Split old', { archived_at: 1 })],
			found: [said('c2', 'Elsewhere', [7, 3], { project_id: 'b' })],
		});
		mount().type('@split');
		await screen.findByRole('option', { name: /^Split old, claude · archived$/ });
		expect(screen.getAllByRole('option', { name: /^Split rounding/ })).toHaveLength(1);
		expect(screen.getAllByRole('option', { name: /you in Elsewhere .* B$/ })).toHaveLength(2);
	});

	it('says when it failed, and tries again', async () => {
		resetConversationsForTests({ enabled: true, loaded: true });
		mocks.sessionSearch.mockRejectedValueOnce(new Error('server is down'));
		mount().type('loop');
		const alert = await screen.findByRole('alert');
		expect(alert.textContent).toContain("Couldn't search your conversations");
		answers({ found: [said('c1', 'Fix login', [7])] });
		await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
		await screen.findByRole('option', { name: /the 7 Loop/ });
	});

	it('nothing is searched while they are off', async () => {
		mount().type('loop');
		await screen.findByText(/Nothing matches/);
		await new Promise((r) => setTimeout(r, 300));
		expect(mocks.sessionSearch).not.toHaveBeenCalled();
	});

	it('a Claude session whose terminal is gone is found by name, and resumes', async () => {
		const run = (id: string, more = {}) => ({
			run_id: id,
			external_id: id,
			engine_id: 'claude-code',
			brief: 'Tax import',
			cwd: '/a',
			status: 'done',
			owner: 'agent',
			last_seen_at: new Date().toISOString(),
			...more,
		});
		mocks.chiList.mockResolvedValue([
			run('u1'),
			run('u2', { cwd: '/b' }),
			run('r1', { external_id: 'u3' }),
		]);
		mocks.startTerminal.mockImplementation(() => {
			useTerminalStore.setState({ tabs: [{ id: 't-new', spec: { cwd: '/a' } } as never] });
			return 't-new';
		});
		mount().type('tax');
		await userEvent.click(await screen.findByRole('option', { name: /^Tax import, claude in/ }));
		await waitFor(() => expect(tabs()).toEqual([{ kind: 'terminal', sessionId: 't-new' }]));
		expect(useTerminalStore.getState().tabs[0].claudeSessionId).toBe('u1');
		useTerminalStore.setState({ tabs: [] });
	});

	it('"New conversation" is there only while they are on', async () => {
		resetConversationsForTests({ enabled: true, loaded: true });
		mount().type('>new conv');
		await userEvent.click(await screen.findByRole('option', { name: 'New conversation' }));
		await waitFor(() => expect(tabs()).toEqual([{ kind: 'conversation', sessionId: 'new' }]));
		cleanup();
		resetConversationsForTests();
		mount().type('>new conv');
		await screen.findByText(/Nothing matches/);
	});
});

describe('screen readers', () => {
	it('hear the count, and the field points at the highlighted row', async () => {
		mocks.fsSearch.mockResolvedValue(found('/a/q3.csv', '/a/q3.html'));
		const { input, type } = mount();
		type('q3');
		await waitFor(() =>
			expect(screen.getByTestId('search-count').textContent).toBe('3 results: 1 artifact, 2 files.')
		);
		expect(input.getAttribute('aria-activedescendant')).toBe(selected()?.id);
		await userEvent.keyboard('{ArrowDown}');
		expect(input.getAttribute('aria-activedescendant')).toBe(selected()?.id);
		expect(selected()?.getAttribute('aria-label')).toBe('q3.csv');
	});

	it('hear that nothing matched', async () => {
		mount().type('zzzz');
		await waitFor(() => expect(screen.getByTestId('search-count').textContent).toBe('No results.'));
	});
});
