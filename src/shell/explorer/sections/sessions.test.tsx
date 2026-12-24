import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as draw, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/terminal/single-terminal', () => ({ createTerminalSession: vi.fn(() => 's1') }));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: Object.assign(() => null, {
		subscribe: () => () => {},
		getState: () => ({ focusedId: 'p1', addTab: vi.fn(), placeView: vi.fn() }),
	}),
}));

import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { SessionsSection, useProjectSessions } from './sessions';

const render = (ui: ReactNode) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return draw(ui, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
};

afterEach(() => {
	cleanup();
	useTerminalStore.setState({ tabs: [], restoreError: null });
	useShellStore.setState({ projects: [] });
});

describe('SessionsSection restore notice', () => {
	it('an unreadable saved list is an error row offering Resume saving', () => {
		useTerminalStore.setState({
			tabs: [],
			restoreError: { message: "Couldn't restore your previous terminals", holdsSave: true },
		});
		render(<SessionsSection {...({} as Parameters<typeof SessionsSection>[0])} />);
		const row = screen.getByTestId('explorer-section-error');
		expect(row.getAttribute('data-tone')).toBe('error');
		expect(row.getAttribute('role')).toBe('alert');
		expect(screen.getByText('Resume saving')).toBeDefined();
	});

	it('the "saving resumed, copied to …" notice is shown as info, not as an error', () => {
		useTerminalStore.setState({
			tabs: [],
			restoreError: {
				message:
					'Saving resumed. The unreadable terminal list was copied to "terminal.tabs.unreadable-1".',
				holdsSave: false,
				backupKey: 'terminal.tabs.unreadable-1',
			},
		});
		render(<SessionsSection {...({} as Parameters<typeof SessionsSection>[0])} />);
		const row = screen.getByTestId('explorer-section-error');
		expect(row.getAttribute('data-tone')).toBe('info');
		expect(row.getAttribute('role')).toBe('status');
		expect(screen.getByText('Dismiss')).toBeDefined();
	});
});

describe('sessions by project', () => {
	const project = (id: string, root_path: string | null): Project => ({
		id,
		display_name: id,
		root_path,
		icon: null,
		color: null,
		description: null,
		position: 0,
		is_default: false,
		created_at: 0,
		archived_at: null,
	});
	const tab = (id: string, cwd: string): TerminalTab => ({
		id,
		title: id,
		spec: { cwd, cmd: ['claude'] },
		ptyId: null,
		status: 'running',
		exitCode: null,
		createdAt: 0,
		owner: { kind: 'sidepane' },
	});
	const seed = () => {
		useShellStore.setState({
			projects: [
				project('app', '/code/app'),
				project('nested', '/code/app/nested'),
				project('home', null),
			],
		});
		useTerminalStore.setState({
			tabs: [
				tab('in-app', '/code/app/src'),
				tab('in-nested', '/code/app/nested'),
				tab('loose', '/tmp'),
			],
		});
	};
	const idsFor = (projectId: string) => {
		const { mine, elsewhere } = renderHook(() => useProjectSessions(projectId)).result.current;
		return { mine: mine.map((t) => t.id), elsewhere: elsewhere.map((t) => t.id) };
	};

	it('a session belongs to the project whose folder it is in', () => {
		seed();
		expect(idsFor('app')).toEqual({ mine: ['in-app'], elsewhere: ['in-nested', 'loose'] });
		expect(idsFor('nested')).toEqual({ mine: ['in-nested'], elsewhere: ['in-app', 'loose'] });
	});

	it('a project without a folder gets the sessions no project claims', () => {
		seed();
		expect(idsFor('home')).toEqual({ mine: ['loose'], elsewhere: ['in-app', 'in-nested'] });
	});

	it("lists this project's sessions, with the rest one click away", async () => {
		seed();
		render(<SessionsSection projectId="app" />);
		expect(screen.getByTitle(/\/code\/app\/src$/)).toBeDefined();
		expect(screen.queryByTitle(/\/tmp$/)).toBeNull();
		await userEvent.click(screen.getByText('2 in other folders'));
		expect(screen.getByTitle(/\/tmp$/)).toBeDefined();
		expect(screen.getByTitle(/nested$/)).toBeDefined();
	});

	it('says none are here, without hiding that others are open', () => {
		seed();
		useTerminalStore.setState({ tabs: [tab('loose', '/tmp')] });
		render(<SessionsSection projectId="app" />);
		expect(screen.getByText('None in this project')).toBeDefined();
		expect(screen.getByRole('button', { name: 'New session' })).toBeDefined();
		expect(screen.getByText('1 in other folders')).toBeDefined();
	});
});
