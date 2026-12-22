import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	remote: false,
	scan: vi.fn(),
	comments: vi.fn(),
	set: vi.fn(),
	writeNew: vi.fn(),
	openDialog: vi.fn(),
	access: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => m.remote,
	projectArtifactsScan: m.scan,
	commentList: m.comments,
	settingsGet: async () => null,
	settingsSet: m.set,
	fsRead: async () => ({ bytes: [1] }),
	fsWriteNew: m.writeNew,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ open: m.openDialog }));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: m.access,
}));
vi.mock('@/viewer/renderers/html-frame', () => ({
	HtmlFrame: ({ path }: { path: string }) => <div data-frame={path} />,
}));

import { resetMarksForTests } from '@/lib/artifact/marks';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { ArtifactRow, Project } from '@/lib/tauri-cmd';
import { useToastStore } from '@/lib/toast';
import { Gallery } from './gallery';

const NOW = Date.now();
const row = (file: string, more: Partial<ArtifactRow> = {}): ArtifactRow => ({
	path: `/p/${file}.html`,
	name: file.split('/').pop() as string,
	kind: null,
	version: null,
	starred: false,
	has_manifest: true,
	modified_at: NOW,
	size_bytes: 48_000,
	...more,
});
const scan = (rows: ArtifactRow[], more: object = {}) =>
	m.scan.mockResolvedValue({
		root: 'read',
		rows,
		stopped_early: false,
		looked_at: 9,
		unreadable: [],
		unreadable_count: 0,
		...more,
	});
const user = userEvent.setup();
const addTab = vi.fn();
function mount(kind?: string) {
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<Gallery kind={kind} />
		</QueryClientProvider>
	);
}
const names = () =>
	[...document.querySelectorAll<HTMLElement>('[data-row]')].map((r) => r.dataset.row);
const panel = () => within(screen.getByRole('complementary', { name: 'Details' }));

beforeEach(() => {
	localStorage.clear();
	resetMarksForTests();
	m.remote = false;
	for (const f of Object.values(m)) if (typeof f === 'function') f.mockReset();
	addTab.mockReset();
	m.comments.mockResolvedValue([]);
	useToastStore.setState({ queue: [] });
	usePaneStore.setState({ addTab });
	useShellStore.setState({
		projects: [{ id: 'p', display_name: 'Label Ops', root_path: '/p' }] as Project[],
		activeProjectId: 'p',
	});
});
afterEach(cleanup);

describe('states', () => {
	it('loading, empty, gone, partly read and full never look alike', async () => {
		m.scan.mockReturnValue(new Promise(() => {}));
		mount();
		expect(screen.getByText('Reading this project’s files…')).toBeTruthy();
		cleanup();

		scan([]);
		mount();
		expect(await screen.findByText('Nothing built yet')).toBeTruthy();
		cleanup();

		scan([], { root: 'missing' });
		mount();
		expect(await screen.findByText('Couldn’t read this project’s artifacts')).toBeTruthy();
		expect(screen.getByText(/\/p isn’t there/)).toBeTruthy();
		expect(screen.queryByText('Nothing built yet')).toBeNull();
		scan([row('a')]);
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(names()).toEqual(['/p/a.html']));
		cleanup();

		scan([], { stopped_early: true, looked_at: 20_000 });
		mount();
		expect(await screen.findByText('Some artifacts may be missing')).toBeTruthy();
		expect(screen.queryByText('Nothing built yet')).toBeNull();
		cleanup();

		scan([row('a')], { unreadable: ['/p/shut'], unreadable_count: 3 });
		mount();
		expect(await screen.findByText('Couldn’t read /p/shut and 2 more.')).toBeTruthy();
		expect(names()).toEqual(['/p/a.html']);
	});

	it('Windows paths are shortened to a name and a folder', async () => {
		useShellStore.setState({
			projects: [{ id: 'p', display_name: 'X', root_path: 'C:/p' }] as Project[],
		});
		const at = (path: string) => ({ ...row('a'), path: `C:/p\\${path}` });
		scan([at('a.html'), at('decks\\q3\\b.html')]);
		mount();
		expect(await screen.findByText('No kind · The project’s own folder')).toBeTruthy();
		await user.click(screen.getByText('No kind · decks/q3'));
		expect(panel().getAllByText('b.html').length).toBeGreaterThan(0);
	});

	it('a project with no folder says so and reads nothing', () => {
		useShellStore.setState({
			projects: [{ id: 'p', display_name: 'X', root_path: null }] as Project[],
		});
		mount();
		expect(screen.getByText('This project has no folder')).toBeTruthy();
		expect(m.scan).not.toHaveBeenCalled();
	});
});

describe('finding', () => {
	beforeEach(() =>
		scan([
			row('dash/pulse', { kind: 'dashboard' }),
			row('dash/pulse-v2', { kind: 'dashboard' }),
			row('q3', { kind: 'one-pager', modified_at: NOW - 3 * 86_400_000 }),
			row('old', { starred: true, modified_at: NOW - 9 * 86_400_000 }),
		])
	);

	it('one row per artifact, counted by kind, and a search finds its versions', async () => {
		mount();
		await waitFor(() =>
			expect(names()).toEqual(['/p/dash/pulse.html', '/p/q3.html', '/p/old.html'])
		);
		await user.click(screen.getByRole('button', { name: 'No kind 1' }));
		expect(names()).toEqual(['/p/old.html']);
		await user.click(screen.getByRole('button', { name: 'All 3' }));
		const find = screen.getByRole('searchbox');
		await user.type(find, 'pulse-v2');
		expect(names()).toEqual(['/p/dash/pulse.html']);
		await user.type(find, 'zzz');
		await user.click(screen.getByRole('button', { name: 'Show all' }));
		expect(names()).toHaveLength(3);
		await user.click(screen.getByRole('button', { name: 'Starred' }));
		expect(names()).toEqual(['/p/old.html']);
	});

	it('opens on a kind from a link, even one with nothing in it', async () => {
		mount('slides');
		expect(await screen.findByText('No slides artifacts')).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Slides 0', pressed: true })).toBeTruthy();
	});
});

describe('one artifact', () => {
	beforeEach(() => scan([row('a', { kind: 'site' }), row('a-v2')]));
	const pick = async () => user.click(await screen.findByText('a'));

	it('shows its versions and open comments, and opens or compares them', async () => {
		m.comments.mockImplementation(async ({ artifactPath }: { artifactPath: string }) =>
			artifactPath === '/p/a-v2.html' ? [{}] : []
		);
		mount();
		await pick();
		expect(await panel().findByText('1 open comment')).toBeTruthy();
		expect(panel().getByText('In use. No open comments')).toBeTruthy();
		await user.click(panel().getByRole('button', { name: 'Compare' }));
		expect(addTab.mock.lastCall?.[1]).toMatchObject({ density: 'compare', vs: '/p/a-v2.html' });
	});

	it('comments that can’t be read aren’t "no comments"', async () => {
		m.comments.mockRejectedValue(new Error('locked'));
		mount();
		await pick();
		expect(await panel().findByText('In use. Couldn’t read its comments')).toBeTruthy();
	});

	it('a star and a kind are kept in the app; a failed one says so and doesn’t show', async () => {
		mount();
		await pick();
		const star = () => panel().getByRole('button', { name: 'Star a' });
		m.set.mockRejectedValueOnce(new Error('disk is full'));
		await user.click(star());
		expect(useToastStore.getState().queue[0]?.label).toBe('Couldn’t save that: disk is full');
		expect(star().getAttribute('aria-pressed')).toBe('false');
		await user.click(star());
		await waitFor(() => expect(star().getAttribute('aria-pressed')).toBe('true'));
		await user.selectOptions(panel().getByRole('combobox', { name: 'Kind' }), 'slides');
		await screen.findByRole('button', { name: 'Slides 1' });
		expect(m.writeNew).not.toHaveBeenCalled();
	});

	it('a new version never replaces a file, and a failure is said', async () => {
		m.writeNew
			.mockRejectedValueOnce(new Error('already exists: x'))
			.mockResolvedValueOnce(undefined);
		mount();
		await pick();
		const make = () => panel().getByRole('button', { name: 'New version' });
		await user.click(make());
		await waitFor(() =>
			expect(m.writeNew).toHaveBeenLastCalledWith('/p/a-v4.html', expect.anything())
		);
		m.writeNew.mockRejectedValue(new Error('no space left'));
		useToastStore.setState({ queue: [] });
		await user.click(make());
		await waitFor(() =>
			expect(useToastStore.getState().queue[0]?.label).toBe(
				'Couldn’t make a new version: no space left'
			)
		);
	});

	it('someone who may only look can star it, and is told why there is no new version', async () => {
		m.remote = true;
		m.access.mockResolvedValue({
			caps: ['files'],
			credential: { via: 'device', tier: 'view' },
			share: null,
		});
		mount();
		await pick();
		const make = panel().getByRole('button', { name: 'New version' });
		await waitFor(() => expect(make.getAttribute('aria-disabled')).toBe('true'));
		await user.click(make);
		expect(m.writeNew).not.toHaveBeenCalled();
		await user.click(panel().getByRole('button', { name: 'Star a' }));
		await waitFor(() => expect(localStorage.getItem('artifacts.marks')).toContain('/p/a.html'));
		expect(m.set).not.toHaveBeenCalled();
	});
});

it('a folder that can’t be opened says so', async () => {
	scan([]);
	m.openDialog.mockRejectedValue(new Error('no picker'));
	mount();
	await user.click(await screen.findByRole('button', { name: 'Open a folder' }));
	await waitFor(() =>
		expect(useToastStore.getState().queue[0]?.label).toBe('Couldn’t open a folder: no picker')
	);
});
