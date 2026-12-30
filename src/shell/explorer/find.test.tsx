import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ search: vi.fn(), list: vi.fn(async () => []) }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	fsSearch: h.search,
	fsList: h.list,
	gitStatus: async () => null,
}));

import { useFilesStore } from '@/lib/shell/files-store';
import { useFindStore } from '@/lib/shell/find-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { FindBox, FindResults } from './find';

const found = (matches: string[], over: object = {}) => ({
	matches,
	folders: [],
	truncated: false,
	...over,
});
const project = (root: string, extra: string[] = []) =>
	useShellStore.setState({
		projects: [{ id: 'p', display_name: 'P', root_path: root } as Project],
		activeProjectId: 'p',
		activeProject: { id: 'p', root_path: root, extra_roots: extra },
	});

function Both() {
	const on = useFindStore((s) => s.text !== '');
	return (
		<>
			<FindBox onDown={() => {}} onOpen={opened} />
			{on && <FindResults />}
		</>
	);
}
const opened = vi.fn();
const show = () =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<Both />
		</QueryClientProvider>
	);
const type = async (text: string) => {
	const user = userEvent.setup();
	await user.type(screen.getByRole('textbox'), text);
	return user;
};

beforeEach(() => {
	act(() => {
		useFindStore.getState().clear();
		useFilesStore.setState({ showHidden: false, showIgnored: false, expanded: new Set() });
		project('/w/shop');
	});
	opened.mockReset();
	h.search.mockReset().mockResolvedValue(found([]));
});
afterEach(cleanup);

it('looks in all of the project’s folders, once the typing rests', async () => {
	project('/w/shop', ['/w/lib']);
	h.search.mockImplementation(async (root: string) => found([`${root}/src/round.ts`]));
	show();
	await type('round');
	await waitFor(() => expect(screen.getAllByText('1 name matches.')).toHaveLength(2));
	expect(screen.getByRole('heading', { name: 'shop' })).toBeTruthy();
	expect(screen.getByRole('heading', { name: 'lib' })).toBeTruthy();
	expect(new Set(h.search.mock.calls.map((c) => c[1]))).toEqual(new Set(['round']));
	// The folder is beside the name.
	expect(screen.getByTitle('/w/shop/src/round.ts').textContent).toBe('round.tssrc');
});

it('looks in one folder when asked to, and says which', async () => {
	h.search.mockResolvedValue(found(['/w/shop/src/splits/a.ts']));
	show();
	act(() => useFindStore.getState().findIn('/w/shop/src/splits'));
	await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
	expect(screen.getByText('Only in src/splits')).toBeTruthy();
	const user = await type('a');
	await screen.findByText('1 name matches.');
	expect(h.search).toHaveBeenLastCalledWith('/w/shop/src/splits', 'a', false, false);
	await user.click(screen.getByRole('button', { name: 'Whole project' }));
	await waitFor(() => expect(h.search).toHaveBeenLastCalledWith('/w/shop', 'a', false, false));
});

it('says what it skipped, and looks there when asked, for this search only', async () => {
	show();
	const user = await type('env');
	await screen.findByText('No file or folder is called “env”.');
	expect(screen.getByText(/^Skipped hidden files and folders like node_modules/)).toBeTruthy();
	await user.click(screen.getByRole('button', { name: 'Include them' }));
	await waitFor(() => expect(h.search).toHaveBeenLastCalledWith('/w/shop', 'env', true, true));
	expect(screen.queryByText(/^Skipped/)).toBeNull();
	expect(useFilesStore.getState().showHidden).toBe(false);
	await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
	await user.keyboard('{Escape}');
	expect(useFindStore.getState()).toMatchObject({ text: '', skipped: false });
});

it('knows a folder from a file, and doesn’t claim the closest of a search cut short', async () => {
	const many = Array.from({ length: 500 }, (_, i) => `/w/shop/a${i}`);
	h.search.mockResolvedValue(
		found(['/w/shop/a', ...many], { folders: ['/w/shop/a'], truncated: true })
	);
	show();
	await type('a');
	await screen.findByText('More than 501 names match. 200 of them are here.');
	expect(screen.getByTitle('/w/shop/a0').hasAttribute('aria-expanded')).toBe(false);
	expect(screen.getByTitle('/w/shop/a').getAttribute('aria-expanded')).toBe('false');
	// Draws 200 rows, which can pass 5 s on a busy machine.
}, 15_000);

it('a failure is no "nothing found"', async () => {
	h.search.mockRejectedValue(new Error('search join failed'));
	show();
	await type('a');
	expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t search shop');
	expect(screen.queryByText(/^No file/)).toBeNull();
});

it('Enter opens what was found for these letters, not for the ones before', async () => {
	show();
	const box = screen.getByRole('textbox');
	fireEvent.keyDown(box, { key: 'Enter' });
	fireEvent.change(box, { target: { value: 'round' } });
	fireEvent.keyDown(box, { key: 'Enter' });
	expect(opened).not.toHaveBeenCalled();
	await waitFor(() => expect(useFindStore.getState().text).toBe('round'));
	fireEvent.keyDown(box, { key: 'Enter' });
	expect(opened).toHaveBeenCalledTimes(1);
});

it('Windows: a match is shown and opened as the tree spells it', async () => {
	project('C:/p');
	h.search.mockResolvedValue(found(['\\\\?\\C:\\p\\src\\round.ts', 'C:/p\\round.md']));
	show();
	await type('round');
	await screen.findByText('2 names match.');
	expect(screen.getByTitle('C:/p\\src\\round.ts').textContent).toBe('round.tssrc');
	expect(screen.getByTitle('C:/p\\round.md').textContent).toBe('round.md');
});

it('is empty again in another project', async () => {
	show();
	await type('round');
	await waitFor(() => expect(useFindStore.getState().text).toBe('round'));
	act(() => useShellStore.setState({ activeProjectId: 'q' }));
	expect(useFindStore.getState().text).toBe('');
	expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
});
