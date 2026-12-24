// plans/file-editing Shape 4 — the Files explorer's New file, New folder,
// Rename and Move to Trash, driven through the tree as a person would, with
// the browser fs_trash fallback.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
	const shellState = {
		activeProject: { id: 'proj-1', root_path: '/root', extra_roots: [] as string[] },
		activeProjectId: 'proj-1',
	};
	const paneState = {
		focusedId: 'pane-1',
		addTab: (() => {}) as (...args: unknown[]) => void,
		placeView: () => true,
		revealRequest: null,
		navigateFocused: () => {},
	};
	return {
		remote: false,
		reqs: {} as Record<string, unknown>,
		shellState,
		paneState,
		listing: {} as Record<string, Array<{ name: string; path: string; isDir: boolean }>>,
	};
});

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	// The actions store watches its files once a context menu opens.
	listen: vi.fn(async () => () => {}),
	fsList: vi.fn(async (dir: string) => h.listing[dir] ?? []),
	fsSearch: vi.fn(),
	fsKind: vi.fn(),
	fsWriteText: vi.fn(),
	fsMkdir: vi.fn(),
	fsRename: vi.fn(),
	fsTrash: vi.fn(),
}));
vi.mock('@/lib/shell/shell-store', () => ({
	useShellStore: Object.assign((sel: (s: typeof h.shellState) => unknown) => sel(h.shellState), {
		getState: () => h.shellState,
		subscribe: () => () => {},
	}),
}));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: Object.assign((sel: (s: typeof h.paneState) => unknown) => sel(h.paneState), {
		getState: () => h.paneState,
	}),
}));
vi.mock('@/lib/layout-state', () => ({
	debounce: (fn: unknown) => fn,
	loadLayoutState: async (_k: string, d: unknown) => d,
	saveLayoutState: async () => {},
}));
vi.mock('@/lib/shell/use-git-status', () => ({ useGitStatus: () => ({ data: undefined }) }));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isRemoteWebSession: () => h.remote,
}));
vi.mock('@/lib/transport/dialog-shim', async (orig) => ({
	...(await orig<typeof import('@/lib/transport/dialog-shim')>()),
	confirm: vi.fn(async () => true),
}));
vi.mock('@/lib/access/rpc-requirements.gen', () => ({ RPC_REQUIREMENTS: h.reqs }));

import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { confirm } from '@/lib/transport/dialog-shim';
import { useReach } from '@/lib/transport/out-of-reach';
import { useFilesStore } from '@/lib/shell/files-store';
import * as cmd from '@/lib/tauri-cmd';
import { usePendingCreate } from './file-ops';
import { FILE_DRAG_MIME, FilesSection } from './files';

const fs = vi.mocked(cmd);

Element.prototype.scrollIntoView = function scrollIntoView() {};

global.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

function renderFiles() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<FilesSection projectId="proj-1" />
		</QueryClientProvider>
	);
}

/** The tree row for `path` (ListRow carries the path as its title). */
async function row(path: string) {
	return screen.findByTitle(path);
}

async function typeAndEnter(input: HTMLElement, value: string) {
	fireEvent.change(input, { target: { value } });
	fireEvent.keyDown(input, { key: 'Enter' });
}

beforeEach(() => {
	vi.clearAllMocks();
	h.remote = false;
	for (const k of Object.keys(h.reqs)) delete h.reqs[k];
	h.paneState.addTab = vi.fn();
	h.listing = {
		'/root': [
			{ name: 'src', path: '/root/src', isDir: true },
			{ name: 'package.json', path: '/root/package.json', isDir: false },
		],
		'/root/src': [{ name: 'index.ts', path: '/root/src/index.ts', isDir: false }],
	};
	fs.fsKind.mockResolvedValue('missing');
	fs.fsWriteText.mockResolvedValue(null);
	fs.fsMkdir.mockResolvedValue(undefined);
	fs.fsTrash.mockResolvedValue(undefined);
	useEditingStore.setState({ sessions: {} });
	usePendingCreate.setState({ pending: null });
	useFilesStore.setState({
		hydrated: true,
		expandedRoot: '/root',
		expanded: new Set(),
		selectedPath: null,
		showHidden: false,
		showIgnored: false,
	});
});

afterEach(cleanup);

describe('New file / New folder', () => {
	it('root header New file creates an empty file, refreshes the listing and opens it', async () => {
		renderFiles();
		await row('/root/package.json');
		fireEvent.click(screen.getByLabelText('New file'));
		const input = await screen.findByLabelText('New file name');

		h.listing['/root'] = [
			...h.listing['/root'],
			{ name: 'notes.md', path: '/root/notes.md', isDir: false },
		];
		await typeAndEnter(input, 'notes.md');

		await waitFor(() => expect(fs.fsWriteText).toHaveBeenCalledWith('/root/notes.md', ''));
		expect(fs.fsKind).toHaveBeenCalledWith('/root/notes.md');
		expect(h.paneState.addTab).toHaveBeenCalledWith('pane-1', {
			kind: 'artifact',
			path: '/root/notes.md',
		});
		expect(await row('/root/notes.md')).toBeTruthy();
		expect(screen.queryByLabelText('New file name')).toBeNull();
		expect(useFilesStore.getState().selectedPath).toBe('/root/notes.md');
	});

	it('refuses a name that already exists and keeps the row open', async () => {
		fs.fsKind.mockResolvedValue('file');
		renderFiles();
		await row('/root/package.json');
		fireEvent.click(screen.getByLabelText('New file'));
		await typeAndEnter(await screen.findByLabelText('New file name'), 'package.json');

		expect((await screen.findByRole('alert')).textContent).toContain(
			'“package.json” already exists here.'
		);
		expect(fs.fsWriteText).not.toHaveBeenCalled();
		expect(screen.getByLabelText('New file name')).toBeTruthy();
	});

	it('refuses an invalid name before touching the filesystem', async () => {
		renderFiles();
		await row('/root/package.json');
		fireEvent.click(screen.getByLabelText('New folder'));
		await typeAndEnter(await screen.findByLabelText('New folder name'), 'a/b');

		expect((await screen.findByRole('alert')).textContent).toContain('can’t contain');
		expect(fs.fsKind).not.toHaveBeenCalled();
		expect(fs.fsMkdir).not.toHaveBeenCalled();
	});

	it('shows an allowlist refusal as given', async () => {
		fs.fsWriteText.mockRejectedValue(new Error('path not in allowlist: /root/x'));
		renderFiles();
		await row('/root/package.json');
		fireEvent.click(screen.getByLabelText('New file'));
		await typeAndEnter(await screen.findByLabelText('New file name'), 'x');
		expect((await screen.findByRole('alert')).textContent).toContain(
			'path not in allowlist: /root/x'
		);
	});

	it('Esc cancels, and leaving the row empty cancels', async () => {
		renderFiles();
		await row('/root/package.json');
		fireEvent.click(screen.getByLabelText('New file'));
		fireEvent.keyDown(await screen.findByLabelText('New file name'), { key: 'Escape' });
		expect(screen.queryByLabelText('New file name')).toBeNull();

		fireEvent.click(screen.getByLabelText('New file'));
		fireEvent.blur(await screen.findByLabelText('New file name'));
		await waitFor(() => expect(screen.queryByLabelText('New file name')).toBeNull());
		expect(fs.fsKind).not.toHaveBeenCalled();
	});

	it('New Folder on a collapsed folder row opens it and creates inside it', async () => {
		renderFiles();
		fireEvent.contextMenu(await row('/root/src'));
		fireEvent.click(await screen.findByRole('menuitem', { name: /New Folder/ }));

		const input = await screen.findByLabelText('New folder name');
		expect(useFilesStore.getState().expanded.has('/root/src')).toBe(true);
		await typeAndEnter(input, 'lib');
		await waitFor(() => expect(fs.fsMkdir).toHaveBeenCalledWith('/root/src/lib'));
		expect(fs.fsKind).toHaveBeenCalledWith('/root/src/lib');
		expect(h.paneState.addTab).not.toHaveBeenCalled();
	});

	it('New File on a file row creates in that file’s folder', async () => {
		useFilesStore.setState({ expanded: new Set(['/root/src']) });
		renderFiles();
		fireEvent.contextMenu(await row('/root/src/index.ts'));
		fireEvent.click(await screen.findByRole('menuitem', { name: /New File/ }));
		await typeAndEnter(await screen.findByLabelText('New file name'), 'util.ts');
		await waitFor(() => expect(fs.fsWriteText).toHaveBeenCalledWith('/root/src/util.ts', ''));
	});
});

describe('Rename', () => {
	it('renames through the row action and refreshes the parent listing', async () => {
		fs.fsRename.mockResolvedValue('/root/pkg.json');
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Rename'));
		const input = within(r).getByRole('textbox');

		h.listing['/root'] = [
			h.listing['/root'][0],
			{ name: 'pkg.json', path: '/root/pkg.json', isDir: false },
		];
		await typeAndEnter(input, 'pkg.json');
		await waitFor(() => expect(fs.fsRename).toHaveBeenCalledWith('/root/package.json', 'pkg.json'));
		expect(await row('/root/pkg.json')).toBeTruthy();
	});

	it('Rename… from the context menu keeps the input open', async () => {
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.contextMenu(r);
		fireEvent.click(await screen.findByRole('menuitem', { name: /Rename/ }));
		await new Promise((res) => setTimeout(res, 20));
		expect(within(r).getByRole('textbox')).toBeTruthy();
		expect(document.activeElement).toBe(within(r).getByRole('textbox'));
	});

	it('says plainly when the new name is taken', async () => {
		fs.fsRename.mockRejectedValue(new Error('destination exists: /root/src'));
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Rename'));
		await typeAndEnter(within(r).getByRole('textbox'), 'src');
		expect((await screen.findByRole('alert')).textContent).toContain('“src” already exists here.');
	});

	it('refuses while the file has unsaved edits', async () => {
		useEditingStore.getState().upsert(sessionKey('/root/package.json', 'pane-1'), {
			path: '/root/package.json',
			paneId: 'pane-1',
			mounted: true,
			editing: true,
			dirty: true,
		});
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Rename'));
		await typeAndEnter(within(r).getByRole('textbox'), 'pkg.json');
		expect((await screen.findByRole('alert')).textContent).toContain(
			'Save or discard changes first.'
		);
		expect(fs.fsRename).not.toHaveBeenCalled();
	});
});

// Regression (F2 "rename / move"): there was no way to move a file — a path
// in Rename was refused, dragging onto a folder did nothing, and the context
// menu had no Move item.
describe('Move', () => {
	function dataTransfer(path?: string) {
		const store: Record<string, string> = path ? { [FILE_DRAG_MIME]: path } : {};
		return {
			get types() {
				return Object.keys(store);
			},
			getData: (t: string) => store[t] ?? '',
			setData: (t: string, v: string) => {
				store[t] = v;
			},
			dropEffect: 'none',
			effectAllowed: 'all',
		};
	}

	it('a path in Rename moves the file into that folder', async () => {
		fs.fsRename.mockResolvedValue('/root/src/renamed.json');
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Rename'));
		await typeAndEnter(within(r).getByRole('textbox'), 'src/renamed.json');
		await waitFor(() =>
			expect(fs.fsRename).toHaveBeenCalledWith('/root/package.json', 'renamed.json', '/root/src')
		);
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('Move… in the context menu edits the path from the project folder', async () => {
		fs.fsRename.mockResolvedValue('/root/src/package.json');
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.contextMenu(r);
		fireEvent.click(await screen.findByRole('menuitem', { name: /Move…/ }));
		const input = (await within(r).findByRole('textbox')) as HTMLInputElement;
		expect(input.value).toBe('package.json');
		await typeAndEnter(input, 'src/package.json');
		await waitFor(() =>
			expect(fs.fsRename).toHaveBeenCalledWith('/root/package.json', 'package.json', '/root/src')
		);
	});

	it('dragging a file onto a folder moves it there', async () => {
		fs.fsRename.mockResolvedValue('/root/src/package.json');
		renderFiles();
		const file = await row('/root/package.json');
		const folder = await row('/root/src');
		const dt = dataTransfer();
		fireEvent.dragStart(file, { dataTransfer: dt });
		expect(dt.getData(FILE_DRAG_MIME)).toBe('/root/package.json');
		fireEvent.dragOver(folder, { dataTransfer: dt });
		fireEvent.drop(folder, { dataTransfer: dt });
		await waitFor(() =>
			expect(fs.fsRename).toHaveBeenCalledWith('/root/package.json', 'package.json', '/root/src')
		);
	});

	it('dropping a file back into its own folder does nothing', async () => {
		renderFiles();
		const file = await row('/root/package.json');
		fireEvent.drop(file, { dataTransfer: dataTransfer('/root/package.json') });
		await new Promise((res) => setTimeout(res, 20));
		expect(fs.fsRename).not.toHaveBeenCalled();
	});
});

describe('Move to Trash', () => {
	// Regression: trash did not check for unsaved edits.
	it('refuses while the file has unsaved edits, before asking', async () => {
		useEditingStore.getState().upsert(sessionKey('/root/package.json', 'pane-1'), {
			path: '/root/package.json',
			paneId: 'pane-1',
			mounted: true,
			editing: true,
			dirty: true,
		});
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Move to trash'));
		expect((await screen.findByRole('alert')).textContent).toContain(
			'Save or discard changes first.'
		);
		expect(fs.fsTrash).not.toHaveBeenCalled();
	});

	it('desktop: confirms, trashes and refreshes the listing', async () => {
		renderFiles();
		const r = await row('/root/package.json');
		h.listing['/root'] = [h.listing['/root'][0]];
		fireEvent.click(within(r).getByLabelText('Move to trash'));
		await waitFor(() => expect(fs.fsTrash).toHaveBeenCalledWith('/root/package.json'));
		await waitFor(() => expect(screen.queryByTitle('/root/package.json')).toBeNull());
	});

	it('browser without fs_trash: no trash action, and the menu item is disabled with the reason', async () => {
		h.remote = true;
		renderFiles();
		const r = await row('/root/package.json');
		expect(within(r).queryByLabelText('Move to trash')).toBeNull();
		// Rename still works there.
		expect(within(r).getByLabelText('Rename')).toBeTruthy();

		fireEvent.contextMenu(r);
		const item = await screen.findByRole('menuitem', { name: /Move to Trash/ });
		expect(item.getAttribute('aria-disabled')).toBe('true');
		expect(item.getAttribute('title')).toBe('Not available in the browser yet');
		fireEvent.click(item);
		expect(fs.fsTrash).not.toHaveBeenCalled();
	});

	it('browser with fs_trash served: uses it', async () => {
		h.remote = true;
		h.reqs.fs_trash = { caps: ['files', 'dispatch'], class: 'shared' };
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Move to trash'));
		await waitFor(() => expect(fs.fsTrash).toHaveBeenCalledWith('/root/package.json'));
	});

	it('browser: a daemon that turns out not to serve it gets the plain sentence, not the raw error', async () => {
		h.remote = true;
		h.reqs.fs_trash = { caps: ['files', 'dispatch'], class: 'shared' };
		fs.fsTrash.mockRejectedValue(
			new Error('HTTP RPC error: fs_trash not implemented in headless daemon')
		);
		renderFiles();
		const r = await row('/root/package.json');
		fireEvent.click(within(r).getByLabelText('Move to trash'));
		const alert = await screen.findByRole('alert');
		expect(alert.textContent).toContain("Delete isn't available in the browser yet.");
		expect(alert.textContent).not.toContain('headless');
	});
});

describe('a folder that can’t be read for once', () => {
	const open = ['/root/src', '/root/src/deep'];
	beforeEach(() => {
		h.listing['/root/src'] = [{ name: 'deep', path: '/root/src/deep', isDir: true }];
		h.listing['/root/src/deep'] = [{ name: 'a.ts', path: '/root/src/deep/a.ts', isDir: false }];
		useFilesStore.setState({ expanded: new Set(open) });
	});

	it.each([
		'connection lost',
		// An unplugged drive says the same as a folder that is gone.
		'read_dir failed: No such file or directory (os error 2)',
		'read_dir failed: The system cannot find the path specified. (os error 3)',
		'read_dir failed: The device is not ready. (os error 21)',
	])('stays open, and so do those in it: %s', async (why) => {
		fs.fsList.mockImplementation(async (dir) => {
			if (dir === '/root/src') throw new Error(why);
			return (h.listing[dir] ?? []) as never;
		});
		renderFiles();
		await screen.findByText(why);
		expect([...useFilesStore.getState().expanded]).toEqual(open);

		// It can be read again, as when it comes back.
		cleanup();
		fs.fsList.mockImplementation(async (dir) => (h.listing[dir] ?? []) as never);
		renderFiles();
		await row('/root/src/deep/a.ts');
	});

	it('says so and offers to try again', async () => {
		fs.fsList.mockImplementationOnce(async () => {
			throw new Error('connection lost');
		});
		renderFiles();
		const said = await screen.findByRole('alert');
		expect(said.textContent).toContain('Couldn’t read root');
		fireEvent.click(within(said).getByRole('button', { name: 'Try again' }));
		await row('/root/package.json');
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('names a link that leads nowhere', async () => {
		h.listing['/root'] = [
			{ name: 'old', path: '/root/old', isDir: false, broken: true } as never,
			{ name: 'package.json', path: '/root/package.json', isDir: false },
		];
		renderFiles();
		expect((await row('/root/old')).textContent).toContain('broken link');
		expect((await row('/root/package.json')).textContent).not.toContain('broken');
	});

	it.each([
		['the desktop app', false],
		['a browser', true],
	])('a broken link opens nothing, and can be renamed: %s', async (_, remote) => {
		h.remote = remote;
		h.listing['/root'] = [
			{ name: 'old', path: '/root/old', isDir: false, link: true, broken: true } as never,
		];
		renderFiles();
		const link = await row('/root/old');
		fireEvent.click(link);
		expect((await screen.findByRole('alert')).textContent).toBe('What it leads to isn’t there.');
		expect(h.paneState.addTab).not.toHaveBeenCalled();
		expect(screen.queryAllByLabelText('Rename')).toHaveLength(1);

		fireEvent.contextMenu(link);
		const item = async (name: RegExp) => screen.findByRole('menuitem', { name });
		expect((await item(/^Open$/)).title).toBe('What it leads to isn’t there.');
		const rename = await item(/^Rename/);
		expect(rename.getAttribute('aria-disabled')).toBeNull();
	});

	it('one that is really gone is no longer asked for', async () => {
		h.listing['/root'] = [{ name: 'package.json', path: '/root/package.json', isDir: false }];
		renderFiles();
		await row('/root/package.json');
		expect(fs.fsList.mock.calls.map(([dir]) => dir)).toEqual(['/root']);
	});
});

describe('while the server is out of reach', () => {
	const away = (since: number | null) => act(() => useReach.setState({ since }));
	afterEach(() => useReach.setState({ since: null }));

	it('what was read stays, nothing can be changed, and it is read again after', async () => {
		renderFiles();
		fireEvent.click(await row('/root/src'));
		await row('/root/src/index.ts');
		fs.fsList.mockRejectedValue(new Error('Failed to fetch'));
		away(1);
		expect(screen.getByTitle('/root/src/index.ts')).toBeTruthy();
		const create = screen.getByLabelText('New file');
		expect(create.getAttribute('aria-disabled')).toBe('true');
		expect(create.title).toBe('The server is out of reach.');
		fireEvent.click(create);
		expect(screen.queryByLabelText('New file name')).toBeNull();
		expect(screen.queryByLabelText('Rename')).toBeNull();

		h.listing['/root/src'] = [{ name: 'new.ts', path: '/root/src/new.ts', isDir: false }];
		fs.fsList.mockImplementation(async (dir) => (h.listing[dir] ?? []) as never);
		away(null);
		await row('/root/src/new.ts');
	});

	it('a folder that was never open says so, and is read when it is back', async () => {
		renderFiles();
		await row('/root/src');
		away(1);
		fs.fsList.mockRejectedValue(new Error('Failed to fetch'));
		fireEvent.click(await row('/root/src'));
		await screen.findByText('Can’t be read until the server is back.');
		await waitFor(() => expect(fs.fsList).toHaveBeenCalledWith('/root/src'));
		expect(screen.queryByRole('alert')).toBeNull();
		expect(useFilesStore.getState().expanded.has('/root/src')).toBe(true);

		fs.fsList.mockImplementation(async (dir) => (h.listing[dir] ?? []) as never);
		away(null);
		await row('/root/src/index.ts');
	});
});

describe('a link', () => {
	beforeEach(() => {
		h.listing['/root'] = [
			{ name: 'way', path: '/root/way', isDir: true, link: true } as never,
			{ name: 'plain.txt', path: '/root/plain.txt', isDir: false },
		];
	});
	const trash = async (path: string) =>
		fireEvent.click(within(await row(path)).getByLabelText('Move to trash'));

	it('is what is asked about, not what it leads to', async () => {
		renderFiles();
		await trash('/root/way');
		await waitFor(() => expect(fs.fsTrash).toHaveBeenCalledWith('/root/way'));
		expect(vi.mocked(confirm).mock.lastCall?.[0]).toBe(
			'Move the link "way" to trash? What it leads to stays where it is.'
		);
		await trash('/root/plain.txt');
		await waitFor(() => expect(fs.fsTrash).toHaveBeenCalledWith('/root/plain.txt'));
		expect(vi.mocked(confirm).mock.lastCall?.[0]).toBe('Move "plain.txt" to trash?');
	});

	it('that a folder in use is reached through says why it stays', async () => {
		fs.fsTrash.mockRejectedValue(
			new Error('one of the folders Ikenga works in is reached through this link, so it stays')
		);
		renderFiles();
		await trash('/root/way');
		expect((await screen.findByRole('alert')).textContent).toContain(
			'Ikenga gets to one of your folders through this link'
		);
	});
});
