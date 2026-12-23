import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';

const h = vi.hoisted(() => ({ tauri: true, allowed: [] as string[], add: vi.fn(), stat: vi.fn() }));
vi.mock('@/lib/transport', async (real) => ({
	...(await real<typeof import('@/lib/transport')>()),
	isTauri: () => h.tauri,
}));
vi.mock('@/lib/tauri-cmd', async (real) => ({
	...(await real<typeof import('@/lib/tauri-cmd')>()),
	fsRootsAdd: h.add,
	fsStat: h.stat,
}));

import { FolderRefused } from '@/components/folder-refused';
import { folderToAllow, useFolderRefused } from '@/viewer/lib/folder-refused';

const ROOT = 'B:\\work\\server';
const FILE = `${ROOT}\\src\\mail\\header.html`;

function Viewer({ path }: { path: string }) {
	const refused = useFolderRefused(path);
	return refused ? <FolderRefused folder={refused} /> : <p>the file {path}</p>;
}
const show = (...paths: string[]) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			{paths.map((p) => (
				<Viewer key={p} path={p} />
			))}
		</QueryClientProvider>
	);

beforeEach(() => {
	h.tauri = true;
	h.allowed = [];
	h.add.mockReset().mockImplementation(async (p: string) => h.allowed.push(p));
	h.stat.mockReset().mockImplementation(async (p: string) => {
		if (!h.allowed.some((a) => p.startsWith(a))) {
			throw new Error(`path outside allowlist: \\\\?\\${p}`);
		}
		return {};
	});
	// biome-ignore lint/suspicious/noExplicitAny: only what is read
	useShellStore.setState({ projects: [{ id: 'server', root_path: ROOT }] } as any);
});

afterEach(cleanup);

describe('a folder Ikenga may not open', () => {
	it('is named, and allowing it opens what was refused in every pane', async () => {
		show(FILE, `${ROOT}\\README.md`);
		const [allow] = await screen.findAllByRole('button', { name: 'Allow this folder' });
		expect(screen.getAllByText(ROOT)).toHaveLength(2);
		expect(screen.queryByText(/allowlist/)).toBeNull();
		expect(allow?.hasAttribute('data-person-only')).toBe(true);
		await userEvent.click(allow as HTMLElement);
		expect(h.add).toHaveBeenCalledWith(ROOT);
		await waitFor(() => expect(screen.getAllByText(/^the file/)).toHaveLength(2));
	});

	it('says why it could not be allowed, and stays', async () => {
		h.add.mockRejectedValue(new Error('no space left'));
		show(FILE);
		await userEvent.click(await screen.findByRole('button', { name: 'Allow this folder' }));
		expect(await screen.findByText(/no space left/)).toBeTruthy();
		const again = screen.getByRole<HTMLButtonElement>('button', { name: 'Allow this folder' });
		expect(again.disabled).toBe(false);
	});

	it('never offers a whole drive, but shows the list', async () => {
		const go = vi.spyOn(usePaneStore.getState(), 'navigateFocused').mockImplementation(() => {});
		show('C:\\notes.md');
		await userEvent.click(await screen.findByRole('button', { name: 'Folders you can open' }));
		expect(screen.queryByRole('button', { name: 'Allow this folder' })).toBeNull();
		expect(go).toHaveBeenCalledWith('/settings/storage');
	});

	it('asks nothing in a browser session, and other errors are the viewer’s to tell', async () => {
		h.tauri = false;
		show(FILE);
		expect(screen.getByText(/^the file/)).toBeTruthy();
		expect(h.stat).not.toHaveBeenCalled();
		h.tauri = true;
		h.stat.mockRejectedValue(new Error('path does not exist'));
		show('B:\\gone.md');
		await waitFor(() => expect(h.stat).toHaveBeenCalled());
		expect(screen.queryByRole('alert')).toBeNull();
	});
});

describe('which folder', () => {
	it.each([
		['the closest project', '/w/app/a.md', ['/w', '/w/app', '/w/app2'], '/w/app'],
		['in either Windows spelling', '\\\\?\\B:\\work\\a.md', ['b:/work'], 'b:/work'],
		['its own, outside every project', '/elsewhere/x/a.md', ['/w', null], '/elsewhere/x'],
		['not a sibling that shares the start', '/w/app2/a.md', ['/w/app'], '/w/app2'],
	])('%s', (_, path, roots, folder) => {
		expect(folderToAllow(path, roots)).toBe(folder);
	});
});
