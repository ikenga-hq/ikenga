// First run, one page: every engine state, both ways out, and what each stores.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	navigate: vi.fn(),
	remote: false,
	detect: vi.fn(),
	projects: vi.fn(),
	create: vi.fn(),
	setActive: vi.fn(),
	list: vi.fn(),
	pick: vi.fn(),
	spawn: vi.fn(),
	open: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => h.navigate }));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isRemoteWebSession: () => h.remote,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ open: h.pick }));
vi.mock('./engine-logo', () => ({ EngineLogo: () => null }));
vi.mock('@/terminal/single-terminal', () => ({ SingleTerminal: () => <div>terminal</div> }));
vi.mock('@/terminal/session-store', async (orig) => ({
	...(await orig<typeof import('@/terminal/session-store')>()),
	openTabPty: h.spawn,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	detectAgent: h.detect,
	listClaudeProjects: h.projects,
	projectCreate: h.create,
	projectSetActive: h.setActive,
	projectList: h.list,
	projectGetActive: async () => ({ id: 'default' }),
}));

import { markLayoutRestored } from '@/lib/panes/layout-restored';
import { usePaneStore } from '@/lib/panes/pane-store';
import { createDefaultOnboardingState, useShellStore } from '@/lib/shell/shell-store';
import type { DetectedAgent, Project } from '@/lib/tauri-cmd';
import { useTerminalStore } from '@/terminal/session-store';

import { customAgent } from './engines';
import { FirstRun } from './first-run';

const SITE = {
	id: 'site',
	display_name: 'Site',
	root_path: '/w/site',
	archived_at: null,
} as Project;
const claude = (over: Partial<DetectedAgent> = {}) => ({
	...customAgent('/bin/claude'),
	id: 'claude-code',
	display: 'Claude Code',
	authed: true,
	...over,
});
const worked = (path: string, verified = true) => ({
	path,
	display_path: path,
	path_verified: verified,
	session_count: 1,
	last_modified_ms: 1,
});
const only = (a: DetectedAgent) => async (id: string) => (id === a.id ? a : null);

function mount() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<FirstRun />
		</QueryClientProvider>
	);
}
const engine = () => document.querySelector('[data-first-run="engine"]') as HTMLElement;
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const state = () => useShellStore.getState();
const tabs = () => useTerminalStore.getState().tabs;

beforeEach(() => {
	vi.clearAllMocks();
	h.remote = false;
	h.detect.mockImplementation(only(claude()));
	h.projects.mockResolvedValue([worked('/w/label')]);
	h.list.mockResolvedValue([SITE]);
	h.create.mockImplementation(
		async (a: { id: string; display_name: string; root_path: string }) => ({
			...SITE,
			...a,
		})
	);
	h.setActive.mockResolvedValue(undefined);
	h.spawn.mockResolvedValue({});
	markLayoutRestored();
	useTerminalStore.setState({ tabs: [], rehydrated: true });
	useShellStore.setState({
		onboarding: createDefaultOnboardingState(),
		defaultEngineId: null,
		projects: [SITE],
		activeProjectId: 'default',
	});
});
afterEach(cleanup);

describe('the engine', () => {
	it('is being looked for until it answers', () => {
		h.detect.mockReturnValue(new Promise(() => {}));
		mount();
		expect(engine().dataset.state).toBe('checking');
		expect(screen.getByText('Still looking for a coding agent.')).toBeTruthy();
		expect(button('Look around first').disabled).toBe(false);
	});

	it('is ready', async () => {
		mount();
		await screen.findByText('Claude Code is ready');
		expect(screen.getByText('Found on this computer and signed in.')).toBeTruthy();
	});

	it("says so when it can't tell whether it is signed in", async () => {
		h.detect.mockImplementation(only(claude({ authed: null, auth_hint: 'timed out' })));
		mount();
		await screen.findByText(/couldn't tell if it's signed in/);
	});

	it('signs in on the page, and checks again when that closes', async () => {
		h.detect.mockImplementation(only(claude({ authed: false })));
		mount();
		await screen.findByText("Claude Code isn't signed in");
		fireEvent.click(button('Sign in to Claude Code'));
		await screen.findByText('terminal');
		expect(tabs()[0]?.spec.cmd).toEqual(['/bin/claude', 'login']);
		h.detect.mockImplementation(only(claude()));
		useTerminalStore.getState().setStatus(tabs()[0]!.id, 'exited', 0);
		await screen.findByText('Claude Code is ready');
		expect(screen.queryByText('terminal')).toBeNull();
		expect(tabs()).toEqual([]);
	});

	it('F6 gets the keyboard out of the sign-in terminal', async () => {
		h.detect.mockImplementation(only(claude({ authed: false })));
		mount();
		fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Claude Code' }));
		fireEvent.keyDown(await screen.findByText('terminal'), { key: 'F6' });
		expect(document.activeElement).toBe(button('Close'));
	});

	it('is nowhere: how to install one, and Check again finds it', async () => {
		h.detect.mockResolvedValue(null);
		mount();
		await screen.findByText('No coding agent on this computer yet');
		expect(screen.getByText('npm install -g @anthropic-ai/claude-code')).toBeTruthy();
		expect(button(/^Start session/).disabled).toBe(true);
		h.detect.mockImplementation(only(claude()));
		fireEvent.click(button('Check again'));
		await screen.findByText('Claude Code is ready');
	});

	it("couldn't be checked: the reason, never 'not installed'", async () => {
		h.detect.mockRejectedValue(new Error('probe crashed'));
		mount();
		await screen.findByText("Couldn't check for a coding agent");
		expect(within(engine()).getByText('Claude Code: probe crashed')).toBeTruthy();
		expect(screen.queryByText(/No coding agent/)).toBeNull();
	});

	it('can be another one, or a program by its path', async () => {
		h.detect.mockImplementation(async (id: string) =>
			id === 'gemini' ? null : claude({ id, display: id })
		);
		mount();
		fireEvent.click(await screen.findByRole('button', { name: 'Use another engine' }));
		fireEvent.click(screen.getByRole('radio', { name: /Codex/ }));
		await screen.findByText('Codex is ready');
		expect(state().defaultEngineId).toBe('codex');
		expect(screen.getByRole<HTMLInputElement>('radio', { name: /Gemini/ }).disabled).toBe(true);
		const path = screen.getByLabelText(/Give its full path/);
		fireEvent.change(path, { target: { value: 'agent' } });
		fireEvent.click(button('Use it'));
		expect(screen.getByText(/Give the full path, starting/)).toBeTruthy();
		fireEvent.change(path, { target: { value: '/opt/agent' } });
		fireEvent.click(button('Use it'));
		await screen.findByText('Using agent');
	});
});

describe('starting', () => {
	it('opens a session in the folder with the instruction, then never shows again', async () => {
		mount();
		await screen.findByText('Claude Code is ready');
		fireEvent.click(await screen.findByRole('radio', { name: /label/ }));
		fireEvent.change(screen.getByLabelText('First instruction'), {
			target: { value: "Read it, don't change it" },
		});
		fireEvent.click(button('Start session in label'));
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/' }));
		expect(h.create).toHaveBeenCalledWith({
			id: 'label',
			display_name: 'label',
			root_path: '/w/label',
		});
		const [tab] = tabs();
		expect(tab?.spec.cwd).toBe('/w/label');
		expect(h.spawn.mock.calls[0]?.[0].spec.wrap).toMatchObject({
			engine: 'claude',
			prompt: "Read it, don't change it",
		});
		// Sent once: a later restart must not repeat it.
		expect(tab?.spec.wrap?.prompt).toBeNull();
		expect(state().onboarding.completedAt).not.toBeNull();
		expect(state().defaultEngineId).toBe('claude-code');
		await waitFor(() =>
			expect(usePaneStore.getState().focusedView()).toEqual({
				kind: 'terminal',
				sessionId: tab?.id,
			})
		);
	});

	it('that fails says why, leaves nothing behind and stays', async () => {
		h.spawn.mockRejectedValue(new Error('no such directory'));
		mount();
		await screen.findByText('Claude Code is ready');
		fireEvent.click(button('Start session in Site'));
		await screen.findByText(/Not started: .*no such directory/);
		expect(tabs()).toEqual([]);
		expect(h.navigate).not.toHaveBeenCalled();
		expect(state().onboarding.completedAt).toBeNull();
		expect(button('Start session in Site').disabled).toBe(false);
	});

	it("an engine that can't take an instruction says so and starts without one", async () => {
		h.detect.mockImplementation(only(claude({ id: 'opencode', executable_path: '/bin/opencode' })));
		mount();
		await screen.findByText(/OpenCode can't be given one from here/);
		expect(screen.queryByLabelText('First instruction')).toBeNull();
		fireEvent.click(button('Start session in Site'));
		await waitFor(() => expect(h.navigate).toHaveBeenCalled());
		expect(tabs()[0]?.spec.cmd).toEqual(['/bin/opencode']);
	});
});

describe('looking around first', () => {
	it('works with no engine and no folder, and never shows again', async () => {
		h.detect.mockResolvedValue(null);
		h.projects.mockResolvedValue([]);
		useShellStore.setState({ projects: [] });
		mount();
		await screen.findByText('No folders to suggest yet.');
		fireEvent.click(button('Look around first'));
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/' }));
		expect(state().onboarding.completedAt).not.toBeNull();
		expect(h.create).not.toHaveBeenCalled();
		expect(tabs()).toEqual([]);
	});

	it('keeps a found engine, but not a folder nobody chose', async () => {
		mount();
		await screen.findByText('Claude Code is ready');
		fireEvent.click(button('Look around first'));
		await waitFor(() => expect(h.navigate).toHaveBeenCalled());
		expect(state().defaultEngineId).toBe('claude-code');
		expect(h.setActive).not.toHaveBeenCalled();
	});

	it('opens Storage for someone with a backup', async () => {
		mount();
		fireEvent.click(button('Restore a backup'));
		await waitFor(() =>
			expect(usePaneStore.getState().focusedView()).toEqual({
				kind: 'route',
				path: '/settings/storage',
			})
		);
	});
});

describe('the folder', () => {
	it('can be picked, and a failed scan leaves the rest usable', async () => {
		h.projects.mockRejectedValue(new Error('denied'));
		h.pick.mockResolvedValue('/w/new-one/');
		mount();
		await screen.findByText(/Couldn't look for folders you've worked in: denied/);
		fireEvent.click(button('Choose another folder…'));
		await waitFor(() => expect(button('Start session in new-one')).toBeTruthy());
	});

	it('someone part-way finds their answers there', async () => {
		const base = createDefaultOnboardingState();
		useShellStore.setState({
			onboarding: {
				...base,
				selectedAgentId: 'codex',
				steps: {
					...base.steps,
					project: {
						status: 'completed',
						payload: { mode: 'detected', projectName: 'Old', projectRoot: '/w/old' },
					},
				},
			},
		});
		h.detect.mockImplementation(async (id: string) => claude({ id, display: id }));
		mount();
		await screen.findByText('Codex is ready');
		expect(button('Start session in Old')).toBeTruthy();
	});

	it('is on the server in a browser', async () => {
		h.remote = true;
		h.detect.mockResolvedValue(null);
		mount();
		await screen.findByText('No coding agent on the server yet');
		expect(screen.queryByText('Restore a backup')).toBeNull();
	});
});

it('opened again from Settings: Done goes back there and changes no folder', async () => {
	state().finishOnboarding();
	state().enterOnboardingEdit();
	mount();
	await screen.findByText('Set up again');
	fireEvent.click(button('Done'));
	await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/settings/engines' }));
	expect(state().onboarding.mode).toBe('first_run');
	expect(h.setActive).not.toHaveBeenCalled();
});
