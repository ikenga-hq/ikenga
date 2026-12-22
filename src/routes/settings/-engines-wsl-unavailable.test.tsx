// D-18: Settings › Engines shows ONE "WSL unavailable — <reason>" notice above
// the engine rows when WSL couldn't be asked; each engine it couldn't check
// shows only a short "WSL unavailable" chip, not the reason again.

import type * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DetectedAgent } from '@/lib/tauri-cmd';

const detectAgents = vi.fn<() => Promise<DetectedAgent[]>>();
const chosen: string[] = [];

vi.mock('@/lib/tauri-cmd', () => ({
	detectAgents: () => detectAgents(),
	settingsGet: vi.fn(),
	settingsSet: vi.fn(),
}));
vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	useNavigate: () => vi.fn(),
}));
vi.mock('@/lib/shell/shell-store', () => {
	const state = {
		onboarding: {
			selectedAgentId: 'claude-code',
			steps: { engine: { payload: { agentId: 'claude-code', authed: true } } },
		},
		defaultEngineId: 'claude-code',
		setDefaultEngineId: (id: string) => chosen.push(id),
		setSelectedAgentId: () => {},
	};
	return { useShellStore: (sel: (s: typeof state) => unknown) => sel(state) };
});
vi.mock('@/shell/settings/field', () => ({
	SettingsFieldRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	useSettingsSection: () => ({ scope: 'personal' }),
}));
vi.mock('@/lib/shell-profiles', () => ({ AGENT_ENV_KEY: 'a', AGENT_WSL_DISTRO_KEY: 'b' }));
vi.mock('@/shell/onboarding/engine-logo', () => ({ EngineLogo: () => null }));
vi.mock('@/shell/onboarding/engine-body', () => ({
	SUPPORTED_ENGINES: [
		{ id: 'claude-code', display: 'Claude Code', docsUrl: 'https://x.test' },
		{ id: 'gemini', display: 'Gemini CLI', docsUrl: 'https://x.test', installCmd: 'npm i gemini' },
	],
}));
vi.mock('@/lib/settings/client', () => ({ writeSettingsField: vi.fn() }));
vi.mock('@/terminal/single-terminal', () => ({}));
vi.mock('@/terminal/claude-wrap', () => ({ buildAgentWrappedCmd: vi.fn() }));
vi.mock('@/lib/transport', () => ({
	openExternalUrl: vi.fn(),
	listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock('@/lib/panes/pane-store', () => ({ usePaneStore: vi.fn() }));

import { EngineSectionBody } from './engines';

afterEach(cleanup);

function agent(id: string, display: string, over: Partial<DetectedAgent> = {}): DetectedAgent {
	return {
		id,
		display,
		executable_path: `${id} (WSL)`,
		version: null,
		authed: null,
		auth_hint: null,
		capabilities: {
			streaming: true,
			tool_use: true,
			thinking: false,
			artifacts: false,
			mcp: false,
			session_resume: false,
		},
		...over,
	};
}

function renderSection() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<EngineSectionBody />
		</QueryClientProvider>
	);
}

describe('Settings › Engines when WSL is unavailable (D-18)', () => {
	it('shows one notice with the first reason and a short chip on each row', async () => {
		detectAgents.mockResolvedValue([
			agent('claude-code', 'Claude Code', { unavailable: { kind: 'wsl', reason: 'E_FAIL' } }),
			agent('codex', 'Codex', { unavailable: { kind: 'wsl', reason: 'timed out' } }),
		]);
		renderSection();

		const notices = await screen.findAllByTestId('wsl-unavailable-notice');
		expect(notices).toHaveLength(1);
		expect(within(notices[0]).getByTestId('wsl-unavailable-notice-text').textContent).toBe(
			'WSL unavailable — E_FAIL'
		);
		expect(notices[0].textContent).toMatch(/wsl\.exe/);

		const chips = screen.getAllByTestId('engine-auth-unavailable');
		expect(chips.map((c) => c.textContent)).toEqual(['WSL unavailable', 'WSL unavailable']);
		// The reason is in the notice only — not repeated in the page's text.
		expect(document.body.textContent?.match(/E_FAIL/g)).toHaveLength(1);
		expect(document.body.textContent).not.toMatch(/timed out/);
	});

	it('shows no notice when every agent was checked', async () => {
		detectAgents.mockResolvedValue([
			agent('claude-code', 'Claude Code', { executable_path: '/usr/bin/claude', authed: true }),
		]);
		renderSection();
		await screen.findByText('Signed in');
		expect(screen.queryByTestId('wsl-unavailable-notice')).toBeNull();
		expect(screen.queryByTestId('engine-auth-unavailable')).toBeNull();
	});

	it('shows the notice even when only a non-selected agent is affected', async () => {
		detectAgents.mockResolvedValue([
			agent('claude-code', 'Claude Code', { executable_path: '/usr/bin/claude', authed: true }),
			agent('codex', 'Codex', { unavailable: { kind: 'wsl', reason: 'timed out' } }),
		]);
		renderSection();
		const notice = await screen.findByTestId('wsl-unavailable-notice-text');
		expect(notice.textContent).toBe('WSL unavailable — timed out');
		expect(screen.getAllByTestId('engine-auth-unavailable')).toHaveLength(1);
	});
});

describe('Settings › Engines', () => {
	it('lists each engine in its own state, and what isn’t installed', async () => {
		detectAgents.mockResolvedValue([
			agent('claude-code', 'Claude Code', {
				executable_path: '/bin/claude',
				authed: true,
				version: '2.1.355',
			}),
			agent('codex', 'Codex', { executable_path: '/bin/codex', authed: false }),
			agent('opencode', 'OpenCode', { executable_path: '/bin/opencode' }),
		]);
		renderSection();
		await screen.findByText('Signed in');
		expect(screen.getByText('Nobody is signed in')).toBeTruthy();
		expect(screen.getByText('Couldn’t tell if it’s signed in')).toBeTruthy();
		expect(document.querySelector('[data-engine="claude-code"]')?.textContent).toMatch(
			/Used for new sessions.*2\.1\.355/
		);
		// First-run setup calls it `gemini`; nothing detected it, so it can be installed.
		await userEvent.click(screen.getByRole('button', { name: /How to install Gemini CLI/ }));
		expect(screen.getByText('npm i gemini')).toBeTruthy();
	});

	it('changes the engine new sessions use', async () => {
		detectAgents.mockResolvedValue([
			agent('claude-code', 'Claude Code', { authed: true }),
			agent('codex', 'Codex', { authed: true }),
		]);
		renderSection();
		await waitFor(() =>
			expect(screen.getByLabelText<HTMLSelectElement>('Engine for new sessions').disabled).toBe(
				false
			)
		);
		await userEvent.selectOptions(screen.getByLabelText('Engine for new sessions'), 'codex');
		expect(chosen).toEqual(['codex']);
	});

	it('a failed look is not "no engines"', async () => {
		detectAgents.mockRejectedValue(new Error('probe failed'));
		renderSection();
		expect((await screen.findByRole('alert')).textContent).toMatch(
			/Couldn’t look for engines.*probe failed/
		);
		expect(screen.queryByText('No engines found')).toBeNull();
	});
});
