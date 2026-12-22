// WP-09 T1 / T6 — what the title row holds and in which order, on the
// keyboard: project chip, branch chip, search, Needs you; plus the `≡` menu on
// Windows/Linux only (hence `mac` pinned below). The branch chip reads the git
// pkg's `repo.snapshot` through `pkgSidecarCall` and hides when that fails.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sidecarMock = vi.hoisted(() => vi.fn());
const isRemoteWebSessionMock = vi.hoisted(() => vi.fn(() => false));
const gitStatusMock = vi.hoisted(() => vi.fn());
const openCommandPaletteMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	pkgSidecarCall: sidecarMock,
	isRemoteWebSession: isRemoteWebSessionMock,
	gitStatus: gitStatusMock,
	notificationsList: () => Promise.resolve([]),
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('./command-palette', () => ({ openCommandPalette: openCommandPaletteMock }));

import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { todayLocalDate } from '@/shell/home/daily-address';
import { GIT_BRANCHES_ROUTE, parseRepoSnapshot, TitleRow } from './title-row';

function render(ui: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const PROJECT: Project = {
	id: 'label-ops',
	display_name: 'Label Ops',
	root_path: '/home/e2e/label-ops',
	icon: null,
	color: null,
	description: null,
	position: 0,
	is_default: false,
	created_at: 1,
	archived_at: null,
} as Project;

function snapshotStdout(snapshot: Record<string, unknown>) {
	return `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true, snapshot } })}\n`;
}

/** Everything a keyboard user can land on. */
function tabbables(root: Element) {
	return root.querySelectorAll(
		'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
	);
}

beforeEach(() => {
	sidecarMock.mockReset();
	isRemoteWebSessionMock.mockReset();
	isRemoteWebSessionMock.mockReturnValue(false);
	gitStatusMock.mockReset();
	useShellStore.setState({ projects: [PROJECT], activeProjectId: PROJECT.id });
});
afterEach(cleanup);

describe('parseRepoSnapshot', () => {
	it('reads branch + summed change counts from the last stdout line', () => {
		const out = `noise\n${snapshotStdout({
			branch: 'feat/frame-chrome',
			detached: false,
			headSha: 'abcdef1234',
			staged: 1,
			unstaged: 2,
			untracked: 3,
			conflicted: 0,
		})}`;
		expect(parseRepoSnapshot(out)).toEqual({
			branch: 'feat/frame-chrome',
			detached: false,
			modified: 6,
		});
	});

	it('falls back to the short sha when detached', () => {
		expect(
			parseRepoSnapshot(snapshotStdout({ branch: null, detached: true, headSha: 'abcdef1234' }))
		).toEqual({ branch: 'abcdef1', detached: true, modified: 0 });
	});

	it('returns null for a git error or garbage', () => {
		expect(
			parseRepoSnapshot(JSON.stringify({ result: { ok: false, kind: 'not-a-repo' } }))
		).toBeNull();
		expect(parseRepoSnapshot('not json')).toBeNull();
		expect(parseRepoSnapshot('')).toBeNull();
	});
});

describe('<TitleRow />', () => {
	it('T1: holds project, branch, search and Needs you on macOS, and nothing else', async () => {
		sidecarMock.mockResolvedValue({
			ok: true,
			stdout: snapshotStdout({ branch: 'main', detached: false, staged: 0, unstaged: 3 }),
		});
		render(<TitleRow mac />);
		await screen.findByTestId('title-branch-chip');
		const row = screen.getByTestId('title-row');
		expect(screen.queryByTestId('native-menu-cascade')).toBeNull();
		expect([...tabbables(row)].map((el) => el.getAttribute('data-testid'))).toEqual([
			'title-project-chip',
			'title-branch-chip',
			'title-search',
			'needs-you-button',
		]);
		expect(screen.getByTestId('title-project-chip').textContent).toContain('Label Ops');
		expect(screen.getByTestId('title-branch-chip').textContent).toContain('main');
		// The sidecar was asked for `repo.snapshot` on the active project's root.
		const stdin = JSON.parse(sidecarMock.mock.calls[0]![3].stdin);
		expect(stdin.method).toBe('repo.snapshot');
		expect(stdin.params).toEqual({ repo: PROJECT.root_path });
	});

	it('renders branch chip in remote web session via gitStatus RPC', async () => {
		isRemoteWebSessionMock.mockReturnValue(true);
		gitStatusMock.mockResolvedValue({
			branch: 'feat/remote-branch',
			detached: false,
			headSha: '1234567890abcdef',
			staged: [{ path: 'foo.ts' }],
			unstaged: [{ path: 'bar.ts' }],
			untracked: [],
			conflicted: [],
		});
		render(<TitleRow mac />);
		await screen.findByTestId('title-branch-chip');
		const chip = screen.getByTestId('title-branch-chip');
		expect(chip.textContent).toContain('feat/remote-branch');
		expect(gitStatusMock).toHaveBeenCalledWith({
			root: PROJECT.root_path,
			projectId: PROJECT.id,
		});
		expect(sidecarMock).not.toHaveBeenCalled();
		isRemoteWebSessionMock.mockReturnValue(false);
	});

	it('hides the branch chip entirely when the git pkg is absent', async () => {
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
		render(<TitleRow mac />);
		await waitFor(() => expect(sidecarMock).toHaveBeenCalledTimes(2));
		expect(screen.queryByTestId('title-branch-chip')).toBeNull();
		expect(tabbables(screen.getByTestId('title-row'))).toHaveLength(3);
	});

	it('T6: both chips are reachable by Tab and operable by keyboard', async () => {
		const navigateFocused = vi.fn();
		usePaneStore.setState({ navigateFocused });
		sidecarMock.mockResolvedValue({
			ok: true,
			stdout: snapshotStdout({ branch: 'main', detached: false }),
		});
		const user = userEvent.setup();
		render(<TitleRow mac />);
		await screen.findByTestId('title-branch-chip');

		await user.tab();
		expect(document.activeElement).toBe(screen.getByTestId('title-project-chip'));
		await user.tab();
		expect(document.activeElement).toBe(screen.getByTestId('title-branch-chip'));
		await user.keyboard('{Enter}');
		expect(navigateFocused).toHaveBeenCalledWith(GIT_BRANCHES_ROUTE);

		// Project chip opens the switcher popover from the keyboard.
		screen.getByTestId('title-project-chip').focus();
		await user.keyboard('{Enter}');
		expect(await screen.findByText('Switch project')).toBeTruthy();
	});
});

describe('search', () => {
	it('opens the command palette from the keyboard', async () => {
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
		const user = userEvent.setup();
		render(<TitleRow mac />);
		const search = screen.getByRole('button', { name: /^Go to anything/ });
		search.focus();
		await user.keyboard('{Enter}');
		expect(openCommandPaletteMock).toHaveBeenCalledWith();
	});
});

// WP-39 — shown only while the daily address is dismissed for today.
describe('daily address reopen (WP-39)', () => {
	beforeEach(() => {
		useShellStore.setState({ dailyAddressDismissedOn: null });
	});

	it('is absent when not dismissed today — T1 still holds', async () => {
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
		render(<TitleRow mac />);
		await waitFor(() => expect(sidecarMock).toHaveBeenCalled());
		expect(screen.queryByTestId('title-daily-address-reopen')).toBeNull();
	});

	it('appears once dismissed today, and reopening clears the dismissal', async () => {
		useShellStore.setState({ dailyAddressDismissedOn: todayLocalDate() });
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
		const user = userEvent.setup();
		render(<TitleRow mac />);
		await waitFor(() => expect(sidecarMock).toHaveBeenCalled());

		const reopen = screen.getByTestId('title-daily-address-reopen');
		expect(reopen).toBeTruthy();
		await user.click(reopen);
		expect(useShellStore.getState().dailyAddressDismissedOn).toBeNull();
	});

	it('stays absent for a past dismissal date (only today suppresses it)', async () => {
		useShellStore.setState({ dailyAddressDismissedOn: '2000-01-01' });
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
		render(<TitleRow mac />);
		await waitFor(() => expect(sidecarMock).toHaveBeenCalled());
		expect(screen.queryByTestId('title-daily-address-reopen')).toBeNull();
	});
});

// WP-46 — D-08 `native-menu-win`: the `≡` cascade button comes first in the
// row on Windows/Linux (macOS keeps the OS menu bar and renders none of this).
describe('<TitleRow /> — native-menu cascade (non-mac)', () => {
	beforeEach(() => {
		sidecarMock.mockResolvedValue({ ok: false, stdout: '' });
	});

	it('mounts the ≡ button with the D-08 state marker, first in the row', async () => {
		render(<TitleRow mac={false} />);
		const button = await screen.findByTestId('native-menu-button');
		expect(button).toBeTruthy();
		const wrapper = screen.getByTestId('native-menu-cascade');
		expect(wrapper.getAttribute('data-state')).toBe('native-menu-win');
		expect(tabbables(screen.getByTestId('title-row'))[0]).toBe(button);
	});

	it('opens the same nine-menu tree as a cascading menu', async () => {
		const user = userEvent.setup();
		render(<TitleRow mac={false} />);
		const button = await screen.findByTestId('native-menu-button');
		await user.click(button);
		for (const label of ['Ikenga', 'File', 'Edit', 'View', 'Project', 'Chi', 'Ngwa', 'Window', 'Help']) {
			expect(await screen.findByText(label)).toBeTruthy();
		}
	});

	it('does not mount on macOS', async () => {
		render(<TitleRow mac />);
		await waitFor(() => expect(sidecarMock).toHaveBeenCalled());
		expect(screen.queryByTestId('native-menu-cascade')).toBeNull();
	});
});
