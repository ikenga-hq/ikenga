// The new Home's states that a browser run can't hold still (loading,
// failed), and its rules: every part follows the project except the count,
// a long request can't be allowed unread, and one instruction box at a time.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationRow } from '@/lib/tauri-cmd';

const mocks = vi.hoisted(() => ({
	remote: { current: false },
	notificationsList: vi.fn(),
	permissionDecide: vi.fn(),
	seatsList: vi.fn(),
	chiList: vi.fn(),
	projectArtifactsWalk: vi.fn(),
	pkgKernelStatus: vi.fn(),
	listTodos: vi.fn(),
	runCommand: vi.fn(),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => mocks.remote.current,
	notificationsList: mocks.notificationsList,
	seatsList: mocks.seatsList,
	chiList: mocks.chiList,
	projectArtifactsScan: async (...a: unknown[]) => ({
		root: 'read',
		rows: await mocks.projectArtifactsWalk(...a),
		stopped_early: false,
		looked_at: 0,
		unreadable: [],
		unreadable_count: 0,
	}),
	pkgKernelStatus: mocks.pkgKernelStatus,
	agentOpsListJobs: () => Promise.resolve(null),
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isRemoteWebSession: () => mocks.remote.current,
	listen: () => Promise.resolve(() => {}),
	fetchStatuslineSnapshots: () => Promise.resolve({}),
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: () => Promise.resolve(null),
	accessRoutingGet: () => Promise.resolve(null),
	permissionDecide: mocks.permissionDecide,
}));
vi.mock('@/lib/iyke/memory', async (orig) => ({
	...(await orig<typeof import('@/lib/iyke/memory')>()),
	listTodos: mocks.listTodos,
}));
vi.mock('@/lib/keymap/commands', async (orig) => ({
	...(await orig<typeof import('@/lib/keymap/commands')>()),
	runCommand: mocks.runCommand,
}));
// pane-views pulls in every pane body; the target picker only needs labels.
vi.mock('@/shell/panes/pane-views', () => ({ viewLabel: () => 'terminal' }));
vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	useNavigate: () => vi.fn(),
}));

import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { Today } from './today';

const NOW = Date.now();
const never = () => new Promise<never>(() => {});

function ask(id: number, text: string, projectId = 'a'): NotificationRow {
	return {
		id,
		kind: 'permission',
		title: 'wants to run a command',
		body: 'clipped',
		source: 'iyke.hooks',
		dedupeKey: null,
		count: 1,
		createdAt: NOW - 60_000,
		updatedAt: NOW - 60_000,
		readAt: null,
		resolvedAt: null,
		projectId,
		action: {
			kind: 'permission.decide',
			requestId: `r-${id}`,
			terminalId: `t-${id}`,
			ask: { tool: 'Bash', text, clipped: false, says: null, cwd: null },
		} as never,
	};
}

function setProject(id: 'a' | 'b') {
	useShellStore.setState({
		projects: [
			{ id: 'a', display_name: 'Label Ops', root_path: '/a' },
			{ id: 'b', display_name: 'Splits', root_path: '/b' },
		] as Project[],
		activeProjectId: id,
		activeProject: { id, root_path: `/${id}`, extra_roots: [] } as never,
	});
}

function mount(homes = 1) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			{Array.from({ length: homes }, (_, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: two identical panes
				<Today key={i} />
			))}
		</QueryClientProvider>
	);
}
const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const part = (id: string) => document.querySelector<HTMLElement>(`[data-home-section="${id}"]`);

beforeEach(() => {
	mocks.remote.current = false;
	for (const fn of Object.values(mocks)) if (typeof fn === 'function') fn.mockReset();
	mocks.notificationsList.mockResolvedValue([]);
	mocks.seatsList.mockResolvedValue([]);
	mocks.chiList.mockResolvedValue([]);
	mocks.projectArtifactsWalk.mockResolvedValue([]);
	mocks.pkgKernelStatus.mockResolvedValue({ installed: [], registries: {}, api_version: 1 });
	mocks.listTodos.mockResolvedValue({ todos: [] });
	mocks.permissionDecide.mockResolvedValue({});
	useCompanionStore.setState({ state: 'collapsed', draft: '' });
	setProject('a');
});
afterEach(cleanup);

it.each([
	['a terminal’s', 'permission:hook:h1', / left to answer here/],
	['a conversation’s', 'permission:session:s1:r1', / left, then it counts as Deny/],
	['an engine thread’s', 'permission:acp:th:r1', / left, then it counts as Deny/],
	['one that doesn’t say', undefined, / left, then it counts as Deny/],
])('mirrored from a desktop, %s request says what happens after', async (_kind, key, says) => {
	const row = ask(1, 'ls');
	const action = {
		...row.action,
		via: 'relay',
		requestId: undefined,
		terminalId: undefined,
		key,
		expiresAtMs: NOW + 10 * 60_000,
	};
	mocks.notificationsList.mockResolvedValue([{ ...row, action }]);
	mount();
	expect(await screen.findByText(says)).toBeTruthy();
});

it('a working conversation is named by its title and opens as one', async () => {
	resetConversationsForTests({ enabled: true });
	const addTab = vi.fn();
	usePaneStore.setState({ addTab });
	mocks.chiList.mockResolvedValue([
		{
			run_id: 'c-1',
			engine_id: 'claude-code',
			status: 'running',
			owner: 'conversation',
			brief: 'Fix the login page',
			cwd: '/a',
			started_at: new Date(NOW - 60_000).toISOString(),
		},
	]);
	mount();
	await userEvent.click(await screen.findByRole('button', { name: /Fix the login page/ }));
	expect(addTab).toHaveBeenCalledWith(expect.anything(), {
		kind: 'conversation',
		sessionId: 'c-1',
	});
	resetConversationsForTests();
});

describe('states', () => {
	it('loading: says it is checking, and claims nothing', async () => {
		for (const fn of [mocks.notificationsList, mocks.projectArtifactsWalk, mocks.listTodos]) {
			fn.mockImplementation(never);
		}
		mount();
		expect(heading()).toBe('Checking what needs you…');
		expect(part('came-out')?.dataset.state).toBe('loading');
		expect(part('next')?.dataset.state).toBe('loading');
		expect(screen.queryByTestId('home-first-use')).toBeNull();
	});

	it('failed: each part says what went wrong and can be tried again alone', async () => {
		mocks.notificationsList.mockRejectedValue(new Error('database is locked'));
		mocks.projectArtifactsWalk.mockRejectedValue(new Error('no such folder'));
		mocks.listTodos.mockRejectedValue(new Error('bridge is down'));
		mocks.chiList.mockRejectedValue(new Error('chi is down'));
		mocks.pkgKernelStatus.mockRejectedValue(new Error('kernel is down'));
		mount();
		await waitFor(() => expect(heading()).toBe("Couldn't check what needs you"));
		await screen.findByText('database is locked');
		for (const [id, why] of [
			['came-out', 'no such folder'],
			['next', 'bridge is down'],
			['working', 'chi is down'],
			['scheduled', 'kernel is down'],
		] as const) {
			await waitFor(() => expect(part(id)?.textContent).toContain(why));
		}
		mocks.projectArtifactsWalk.mockResolvedValue([]);
		await userEvent.click(within(part('came-out')!).getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(part('came-out')).toBeNull());
		expect(part('next')?.dataset.state).toBe('failed');
	});
});

it('follows the project everywhere except the count, which covers all of them', async () => {
	mocks.notificationsList.mockResolvedValue([ask(1, 'ls'), ask(2, 'pwd', 'b')]);
	mocks.projectArtifactsWalk.mockImplementation((root: string) =>
		Promise.resolve([
			{ path: `${root}/x.html`, name: `made in ${root}`, kind: null, modified_at: Date.now() },
		])
	);
	mocks.listTodos.mockImplementation(({ scope }: { scope: string }) =>
		Promise.resolve({ todos: [{ id: scope, title: `todo of ${scope}`, status: 'open' }] })
	);
	mount();
	await waitFor(() => expect(part('came-out')?.textContent).toContain('made in /a'));
	await waitFor(() => expect(part('next')?.textContent).toContain('todo of project:a'));
	expect(heading()).toBe('Two things need you');
	// The one from elsewhere says where it is from.
	expect(document.querySelector('[data-home-needs="2"]')?.textContent).toContain('Splits');

	act(() => setProject('b'));
	await waitFor(() => expect(part('came-out')?.textContent).toContain('made in /b'));
	await waitFor(() => expect(part('next')?.textContent).toContain('todo of project:b'));
	expect(document.body.textContent).not.toContain('made in /a');
	expect(heading()).toBe('Two things need you');
	expect(document.querySelector('[data-home-needs="1"]')?.textContent).toContain('Label Ops');
});

it('a request too long to read here is read in the panel before it can be allowed', async () => {
	const long = `echo ${'x'.repeat(300)} && rm -rf ./build`;
	mocks.notificationsList.mockResolvedValue([ask(1, 'ls -la'), ask(2, long)]);
	mount();
	const row = (id: number) =>
		within(document.querySelector<HTMLElement>(`[data-home-needs="${id}"]`)!);
	await waitFor(() => expect(row(1).getByRole('button', { name: 'Allow once' })).toBeTruthy());
	expect(row(2).queryByRole('button', { name: 'Allow once' })).toBeNull();
	expect(row(2).getByRole('button', { name: 'Deny' })).toBeTruthy();
	await userEvent.click(row(2).getByRole('button', { name: 'Read it all' }));
	expect(mocks.runCommand).toHaveBeenCalledWith(
		expect.objectContaining({ command: 'needs-you.open' })
	);
});

it('shows one instruction box: not two Homes’, and none beside the Companion’s', async () => {
	mount(2);
	const boxes = () => screen.queryAllByRole('textbox', { name: 'Dispatch an instruction' });
	await waitFor(() => expect(boxes()).toHaveLength(1));
	act(() => useCompanionStore.setState({ state: 'expanded' }));
	expect(boxes()).toHaveLength(0);
	act(() => useCompanionStore.setState({ state: 'collapsed' }));
	expect(boxes()).toHaveLength(1);
});

it('in a browser, says to-dos are in the desktop app and asks for nothing', async () => {
	mocks.remote.current = true;
	mount();
	await waitFor(() => expect(part('next')?.textContent).toContain('To-dos are in the desktop app.'));
	expect(within(part('next')!).queryByRole('button')).toBeNull();
	expect(mocks.listTodos).not.toHaveBeenCalled();
});
