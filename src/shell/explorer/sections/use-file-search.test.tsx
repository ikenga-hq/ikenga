// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fsSearch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', () => ({ fsSearch }));

import { useFileSearch } from './use-file-search';

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function search(root: string, enabled = true) {
	const qc = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	const opts = { showHidden: false, showIgnored: false, enabled };
	return renderHook(() => useFileSearch(root, 'chart', opts), { wrapper });
}

beforeEach(() => {
	vi.useFakeTimers();
	fsSearch.mockReset();
	fsSearch.mockResolvedValue({ matches: [], truncated: false });
});
afterEach(() => {
	cleanup();
	focusManager.setFocused(undefined);
	vi.useRealTimers();
});

it('finds a file made after the search', async () => {
	const { result } = search('/a');
	await pass(0);
	expect(result.current.data?.matches).toEqual([]);
	fsSearch.mockResolvedValue({ matches: ['/a/deep/down/chart.png'], truncated: false });
	await pass(2_100);
	expect(result.current.data?.matches).toEqual(['/a/deep/down/chart.png']);
});

it('rests longer after a slow search', async () => {
	fsSearch.mockImplementation(
		() => new Promise((r) => setTimeout(() => r({ matches: [], truncated: false }), 1_000))
	);
	search('/slow');
	await pass(1_000);
	expect(fsSearch).toHaveBeenCalledTimes(1);
	await pass(19_000);
	expect(fsSearch).toHaveBeenCalledTimes(1);
	await pass(2_000);
	expect(fsSearch).toHaveBeenCalledTimes(2);
});

it('does not search without a filter, or while the window is hidden', async () => {
	search('/off', false);
	await pass(10_000);
	expect(fsSearch).not.toHaveBeenCalled();
	search('/b');
	await pass(0);
	focusManager.setFocused(false);
	await pass(10_000);
	expect(fsSearch).toHaveBeenCalledTimes(1);
});
