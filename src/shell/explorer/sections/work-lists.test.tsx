// The sidebar's to-dos, scratchpads and automations: the same lists as the
// pages, and a failed read never reads as an empty one.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	remote: false,
	todos: vi.fn(),
	pads: vi.fn(),
	jobs: vi.fn(),
	kernel: vi.fn(),
	addTab: vi.fn(),
}));
vi.mock('@/lib/iyke/memory', async (orig) => ({
	...(await orig<typeof import('@/lib/iyke/memory')>()),
	listTodos: m.todos,
	listScratchpads: m.pads,
	listenTodoChanges: () => Promise.resolve(() => {}),
	listenScratchpadChanges: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => m.remote,
	pkgKernelStatus: m.kernel,
	agentOpsListJobs: m.jobs,
}));

import { usePaneStore } from '@/lib/panes/pane-store';
import { AutomationsSection } from './automations';
import { ScratchpadsSection, useScratchpadsCount } from './scratchpads';
import { TodosSection, useTodosCount } from './todos';

const mount = (node: ReactNode) =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			{node}
		</QueryClientProvider>
	);
const TodosCount = () => <output>{String(useTodosCount('p'))}</output>;
const PadsCount = () => <output>{String(useScratchpadsCount('p'))}</output>;

beforeEach(() => {
	m.remote = false;
	for (const f of [m.todos, m.pads, m.jobs, m.kernel, m.addTab]) f.mockReset();
	m.kernel.mockResolvedValue({ installed: [], registries: {}, api_version: 5 });
	m.jobs.mockResolvedValue({ ok: true, daemon_up: true, jobs: [] });
	usePaneStore.setState({ addTab: m.addTab });
});
afterEach(cleanup);

describe('to-dos', () => {
	it('failed, empty and full', async () => {
		m.todos.mockRejectedValue(new Error('bridge down'));
		mount(
			<>
				<TodosSection projectId="p" />
				<TodosCount />
			</>
		);
		expect(await screen.findByText("Couldn't read your to-dos")).toBeTruthy();
		expect(screen.getByText('bridge down')).toBeTruthy();
		expect(screen.queryByText('Nothing to do')).toBeNull();
		expect(screen.getByRole('status', { hidden: true }).textContent).toBe('undefined');

		m.todos.mockResolvedValue({ todos: [] });
		await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByText('Nothing to do')).toBeTruthy();
	});

	it('lists what isn’t finished, and a row opens that one', async () => {
		m.todos.mockResolvedValue({
			todos: [
				{ id: 'a', title: 'Open one', status: 'open', tags: [] },
				{ id: 'b', title: 'Waiting one', status: 'open', blocker_id: 'a', tags: [] },
				{ id: 'c', title: 'Finished', status: 'done', tags: [] },
				{ id: 'd', title: 'Dropped', status: 'cancelled', tags: [] },
			],
		});
		mount(
			<>
				<TodosSection projectId="p" />
				<TodosCount />
			</>
		);
		await userEvent.click(await screen.findByText('Open one'));
		expect(m.addTab.mock.lastCall![1]).toEqual({ kind: 'route', path: '/todos?todo=a' });
		expect(screen.getByText('blocked')).toBeTruthy();
		expect(screen.queryByText('Finished')).toBeNull();
		expect(screen.queryByText('Dropped')).toBeNull();
		await waitFor(() => expect(screen.getByRole('status').textContent).toBe('2'));
	});
});

it('scratchpads: a failed read shows, and counts nothing', async () => {
	m.pads.mockRejectedValue(new Error('bridge down'));
	mount(
		<>
			<ScratchpadsSection projectId="p" />
			<PadsCount />
		</>
	);
	expect(await screen.findByText("Couldn't read your scratchpads")).toBeTruthy();
	expect(screen.queryByText('No scratchpads yet')).toBeNull();
	expect(screen.getByRole('status').textContent).toBe('undefined');
});

it('in a browser both say where they are, and ask for nothing', () => {
	m.remote = true;
	mount(
		<>
			<TodosSection projectId="p" />
			<ScratchpadsSection projectId="p" />
		</>
	);
	expect(screen.getByText('To-dos are in the desktop app.')).toBeTruthy();
	expect(screen.getByText('Scratchpads are in the desktop app.')).toBeTruthy();
	expect(m.todos).not.toHaveBeenCalled();
	expect(m.pads).not.toHaveBeenCalled();
});

describe('automations', () => {
	it('lists your own schedules, the failed one first and called that', async () => {
		const job = (id: string, lastStatus: string) => ({
			id,
			label: id,
			schedule: '0 2 * * *',
			schedule_dialect: '5f',
			timezone: 'UTC',
			enabled: true,
			mode: 'script',
			command: 'x',
			state: { lastStatus },
		});
		m.jobs.mockResolvedValue({
			ok: true,
			daemon_up: true,
			jobs: [job('fine', 'ok'), job('bad', 'error')],
		});
		mount(<AutomationsSection projectId="p" />);
		await screen.findByText('failed');
		const names = screen.getAllByText(/^(fine|bad)$/).map((e) => e.textContent);
		expect(names).toEqual(['bad', 'fine']);
		expect(screen.getByText('Every day at 02:00')).toBeTruthy();
	});

	it('a failed kernel read is not "Nothing scheduled"', async () => {
		m.kernel.mockRejectedValue(new Error('kernel not ready'));
		mount(<AutomationsSection projectId="p" />);
		expect(await screen.findByText('Couldn’t read what packages schedule')).toBeTruthy();
		expect(screen.queryByText('Nothing scheduled')).toBeNull();
	});
});
