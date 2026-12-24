import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ names: vi.fn(), text: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	fsSearch: h.names,
	fsSearchText: h.text,
	gitStatus: async () => null,
}));

import { usePaneStore } from '@/lib/panes/pane-store';
import { useFindStore } from '@/lib/shell/find-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project, TextSearchResult } from '@/lib/tauri-cmd';
import { FindResults } from './find';

const line = (n: number, before: string, after = '') => ({ n, before, hit: 'Remainder', after });
const result = (over: Partial<TextSearchResult> = {}): TextSearchResult => ({
	files: [
		{ path: '/w/src/round.ts', lines: [line(8, 'of by', '(raw)'), line(17, 'by')], more: false },
	],
	stopped: null,
	skipped: { big: 0, binary: 0, unread: 0 },
	unopened: [],
	...over,
});
const show = (text = 'remainder', inside = true) => {
	act(() => useFindStore.setState({ text, inside, within: null, skipped: false }));
	return render(
		<StrictMode>
			<QueryClientProvider
				client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
			>
				<FindResults />
			</QueryClientProvider>
		</StrictMode>
	);
};

beforeEach(() => {
	useShellStore.setState({
		projects: [{ id: 'p', display_name: 'P', root_path: '/w' } as Project],
		activeProjectId: 'p',
		activeProject: { id: 'p', root_path: '/w', extra_roots: ['/lib'] },
	});
	h.names.mockReset().mockResolvedValue({ matches: [], folders: [], truncated: false });
	h.text.mockReset().mockResolvedValue(result());
});
afterEach(cleanup);

it('asks once for all folders, and opens the file at the line', async () => {
	show();
	const row = await screen.findByRole('button', { name: 'Line 8: of byRemainder(raw)' });
	expect(screen.getByRole('status').textContent).toBe('2 lines in 1 file.');
	expect(new Set(h.text.mock.calls.map((c) => JSON.stringify(c)))).toEqual(
		new Set([JSON.stringify([['/w', '/lib'], 'remainder', false, false])])
	);
	expect(row.querySelector('mark')?.textContent).toBe('Remainder');
	const addTab = vi.spyOn(usePaneStore.getState(), 'addTab');
	await userEvent.click(row);
	expect(addTab.mock.calls[0]?.[1]).toEqual({ kind: 'artifact', path: '/w/src/round.ts', line: 8 });
	await userEvent.click(screen.getByRole('button', { name: /^round\.ts/ }));
	expect(screen.queryByRole('button', { name: /^Line/ })).toBeNull();
});

it('draws what it found as text, never as a page', async () => {
	const nasty = '<img src=x onerror=alert(1)>';
	h.text.mockResolvedValue(
		result({
			files: [
				{ path: '/w/a.html', lines: [{ n: 1, before: '', hit: nasty, after: nasty }], more: false },
			],
		})
	);
	const { container } = show();
	await screen.findByRole('button', { name: /^Line 1/ });
	expect(container.querySelector('img')).toBeNull();
	expect(container.querySelector('mark')?.textContent).toBe(nasty);
});

it('keeps the match in sight in a narrow list, and cuts no letter in two', async () => {
	const family = '👩‍👩‍👧';
	h.text.mockResolvedValue(
		result({ files: [{ path: '/w/a.ts', lines: [line(1, family.repeat(40))], more: false }] })
	);
	const { container } = show();
	await screen.findByRole('button', { name: /^Line 1/ });
	const drawn = container.querySelector('mark')?.parentElement?.textContent;
	expect(drawn).toBe(`…${family.repeat(14)}Remainder`);
});

it.each([
	[
		'time',
		'At least 2 lines in 1 file. Stopped after 5 seconds. To see the rest, look in one folder: right-click it in Files.',
	],
	['lines', 'At least 2 lines in 1 file. Type more to narrow it.'],
] as const)('says that it ended early (%s)', async (stopped, words) => {
	h.text.mockResolvedValue(result({ stopped }));
	show();
	await waitFor(() => expect(screen.getByRole('status').textContent).toBe(words));
});

it('doesn’t say "none" of a search that ended before it found any', async () => {
	h.text.mockResolvedValue(result({ files: [], stopped: 'time' }));
	show();
	await screen.findByText(/^Nothing with “remainder” yet\. Stopped/);
	expect(screen.queryByText(/^No file/)).toBeNull();
});

it('says what it didn’t look in', async () => {
	h.text.mockResolvedValue(
		result({ skipped: { big: 2, binary: 1, unread: 1 }, unopened: ['/lib'] })
	);
	show();
	await screen.findByText(
		'Not looked in: 2 files over 1 MB, 1 file that isn’t text and 1 file that couldn’t be read.'
	);
	expect(screen.getByText('Couldn’t open lib.')).toBeTruthy();
});

it('a full house isn’t "nothing found"', async () => {
	h.text.mockRejectedValue(new Error('fs_search_text: busy: too many searches at once'));
	show();
	expect((await screen.findByRole('alert')).textContent).toContain('Too many searches are running');
	h.text.mockResolvedValue(result());
	await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
	await screen.findByText('2 lines in 1 file.');
});

it('no name matches: says that it is inside files, and goes there', async () => {
	show('remainder', false);
	await screen.findByText('It appears inside 1 file.');
	await userEvent.click(screen.getByRole('button', { name: 'Look inside files' }));
	await screen.findByRole('button', { name: /^Line 8/ });
	expect(useFindStore.getState().inside).toBe(true);
});

it('doesn’t look inside files while names match', async () => {
	h.names.mockImplementation(async (root: string) => ({
		matches: root === '/w' ? ['/w/remainder.ts'] : [],
		folders: [],
		truncated: false,
	}));
	show('remainder', false);
	await screen.findByText('1 name matches.');
	await act(() => new Promise((r) => setTimeout(r, 50)));
	expect(h.text).not.toHaveBeenCalled();
});

it('ends the search when it is left, and only then', async () => {
	h.text.mockImplementation((roots: string[]) =>
		roots.length === 0 ? Promise.resolve(result({ files: [] })) : new Promise(() => {})
	);
	const { unmount } = show();
	await act(() => new Promise((r) => setTimeout(r, 30)));
	// Drawn twice, as in development: that is no leaving.
	expect(h.text.mock.calls.filter((c) => c[0].length === 0)).toEqual([]);
	unmount();
	await waitFor(() => expect(h.text).toHaveBeenLastCalledWith([], '', false, false));
});
