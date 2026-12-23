// Explorer › Artifacts lists what is on disk in the project, not only what
// was opened before.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	walk: vi.fn(),
	recents: vi.fn(),
	addTab: vi.fn(),
	/** What the walk says besides its rows. */
	more: {} as object,
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	projectArtifactsScan: async (...a: unknown[]) => ({
		root: 'read',
		rows: await mocks.walk(...a),
		stopped_early: false,
		looked_at: 0,
		unreadable: [],
		unreadable_count: 0,
		...mocks.more,
	}),
}));
vi.mock('@/lib/shell/artifact-grid-recent-artifacts', () => ({
	loadRecentArtifacts: mocks.recents,
}));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: Object.assign(() => null, {
		getState: () => ({ focusedId: 'p1', addTab: mocks.addTab, placeView: vi.fn() }),
	}),
}));

import { useShellStore } from '@/lib/shell/shell-store';
import type { ArtifactRow, Project } from '@/lib/tauri-cmd';
import { ArtifactsSection } from './artifacts';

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
const row = (path: string, modified_at: number): ArtifactRow => ({
	path,
	name: path,
	kind: null,
	version: null,
	starred: false,
	has_manifest: false,
	modified_at,
	size_bytes: 1,
});

function renderSection(projectId = 'a') {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = (id: string) => (
		<QueryClientProvider client={client}>
			<ArtifactsSection projectId={id} />
		</QueryClientProvider>
	);
	const view = render(ui(projectId));
	return { switchTo: (id: string) => view.rerender(ui(id)) };
}
const titles = () => screen.getAllByTitle(/\.html$/).map((e) => e.getAttribute('title'));

beforeEach(() => {
	mocks.more = {};
	mocks.walk.mockReset();
	mocks.addTab.mockReset();
	mocks.recents.mockReset().mockResolvedValue([]);
	useShellStore.setState({
		projects: [project('a', '/code/a'), project('b', '/code/b'), project('none', null)],
	});
});
afterEach(cleanup);

it('lists never-opened artifacts, newest first, plus opened ones from outside the root', async () => {
	mocks.walk.mockResolvedValue([row('/code/a/old.html', 10), row('/code/a/new.html', 30)]);
	mocks.recents.mockResolvedValue([
		{ path: '/elsewhere/opened.html', openedAtMs: 20 },
		// Under the root but no longer on disk: the walk decides.
		{ path: '/code/a/deleted.html', openedAtMs: 40 },
	]);
	renderSection();
	await screen.findByTitle('/elsewhere/opened.html');
	await screen.findByTitle('/code/a/new.html');
	expect(titles()).toEqual(['/code/a/new.html', '/elsewhere/opened.html', '/code/a/old.html']);
});

it('a failed walk is an error with a retry, not "Nothing built yet"', async () => {
	mocks.walk.mockRejectedValueOnce(new Error('no access')).mockResolvedValue([row('/code/a/x.html', 1)]);
	renderSection();
	expect((await screen.findByRole('alert')).textContent).toContain('no access');
	expect(screen.queryByText('Nothing built yet')).toBeNull();
	await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
	expect(await screen.findByTitle('/code/a/x.html')).toBeDefined();
});

it("switching project never shows the other project's artifacts", async () => {
	let finishB: (rows: ArtifactRow[]) => void = () => {};
	mocks.walk.mockImplementation((root: string) =>
		root === '/code/a'
			? Promise.resolve([row('/code/a/x.html', 1)])
			: new Promise((resolve) => {
					finishB = resolve;
				})
	);
	const { switchTo } = renderSection('a');
	await screen.findByTitle('/code/a/x.html');
	switchTo('b');
	expect(screen.queryByTitle('/code/a/x.html')).toBeNull();
	expect(screen.getByText('Looking for artifacts…')).toBeDefined();
	await act(async () => finishB([]));
	expect(await screen.findByText('Nothing built yet')).toBeDefined();
});

it('a project without a folder lists what was opened, and walks nothing', async () => {
	mocks.recents.mockResolvedValue([{ path: '/any/opened.html', openedAtMs: 1 }]);
	renderSection('none');
	expect(await screen.findByTitle('/any/opened.html')).toBeDefined();
	expect(mocks.walk).not.toHaveBeenCalled();
});

it('past ten, links to the full list', async () => {
	mocks.walk.mockResolvedValue(Array.from({ length: 12 }, (_, i) => row(`/code/a/${i}.html`, i)));
	renderSection();
	await screen.findByTitle('/code/a/11.html');
	expect(titles()).toHaveLength(10);
	await userEvent.click(screen.getByText('See all artifacts'));
	expect(mocks.addTab).toHaveBeenCalledWith('p1', { kind: 'route', path: '/artifacts/home' });
});

it('says when some may be missing, beside the ones it found', async () => {
	mocks.walk.mockResolvedValue([row('/code/a/x.html', 1)]);
	mocks.more = { stopped_early: true, looked_at: 20_000 };
	renderSection();
	expect(await screen.findByText('Some artifacts may be missing')).toBeTruthy();
	expect(titles()).toEqual(['/code/a/x.html']);
});

it('a folder that isn’t there is a failure, not an empty project', async () => {
	mocks.walk.mockResolvedValue([]);
	mocks.more = { root: 'missing' };
	renderSection();
	expect(await screen.findByText(/\/code\/a isn’t there/)).toBeTruthy();
	expect(screen.queryByText('Nothing built yet')).toBeNull();
});
