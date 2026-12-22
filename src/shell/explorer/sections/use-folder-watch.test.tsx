// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { queryKeys } from '@/lib/query-keys';
import type { FileChange } from '@/lib/tauri-cmd';

const fs = vi.hoisted(() => ({
	fsWatch: vi.fn(),
	fsListenWatch: vi.fn(),
	fsUnwatch: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', () => fs);

import { useFolderWatch } from './use-folder-watch';

let tell: (change: FileChange) => void = () => {};
let gap: () => void = () => {};
const stop = vi.fn();
let refreshed: MockInstance<QueryClient['invalidateQueries']>;

async function show(open = true) {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.fs.list('/p'), [{ name: 'a.txt', path: '/p/a.txt' }]);
	refreshed = vi.spyOn(qc, 'invalidateQueries');
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	const hook = renderHook((p: { open: boolean }) => useFolderWatch('/p', p.open), {
		wrapper,
		initialProps: { open },
	});
	// The refresh that covers what changed before the watch began.
	await act(() => vi.advanceTimersByTimeAsync(300));
	return hook;
}

beforeEach(() => {
	vi.useFakeTimers();
	for (const f of [...Object.values(fs), stop]) f.mockReset();
	fs.fsWatch.mockResolvedValue('w1');
	fs.fsUnwatch.mockResolvedValue(undefined);
	fs.fsListenWatch.mockImplementation(async (_id: string, on: typeof tell, onGap: () => void) => {
		tell = on;
		gap = onGap;
		return stop;
	});
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('useFolderWatch', () => {
	it('watches the open folder alone and lists it once for many changes', async () => {
		await show();
		expect(fs.fsWatch).toHaveBeenCalledWith('/p', { shallow: true });
		expect(refreshed).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 50; i++) tell({ kind: 'create', path: `/p/new-${i}` });
		await vi.advanceTimersByTimeAsync(300);
		expect(refreshed).toHaveBeenCalledTimes(2);
		tell({ kind: 'remove', path: '/p/a.txt' });
		await vi.advanceTimersByTimeAsync(300);
		expect(refreshed).toHaveBeenCalledTimes(3);
	});

	it('lists again when the connection was lost and is back', async () => {
		await show();
		gap();
		await vi.advanceTimersByTimeAsync(300);
		expect(refreshed).toHaveBeenCalledTimes(2);
	});

	it('ignores writing to a listed file, but not one that was moved in', async () => {
		await show();
		tell({ kind: 'modify', path: '/p/a.txt' });
		await vi.advanceTimersByTimeAsync(300);
		expect(refreshed).toHaveBeenCalledTimes(1);
		tell({ kind: 'modify', path: '/p/moved.txt' });
		await vi.advanceTimersByTimeAsync(300);
		expect(refreshed).toHaveBeenCalledTimes(2);
	});

	it('stops when the folder closes, even while the watch is being set up', async () => {
		const hook = await show();
		hook.rerender({ open: false });
		expect(stop).toHaveBeenCalled();
		expect(fs.fsUnwatch).toHaveBeenCalledWith('w1');

		let ready: (id: string) => void = () => {};
		fs.fsWatch.mockReturnValue(new Promise((r) => (ready = r)));
		hook.rerender({ open: true });
		hook.unmount();
		await act(async () => ready('w2'));
		expect(fs.fsUnwatch).toHaveBeenLastCalledWith('w2');
		expect(fs.fsListenWatch).toHaveBeenCalledTimes(1);
	});

	it('does nothing for a closed folder, or when it cannot watch', async () => {
		await show(false);
		expect(fs.fsWatch).not.toHaveBeenCalled();
		fs.fsWatch.mockRejectedValue(new Error('too many watchers'));
		await show();
		expect(refreshed).not.toHaveBeenCalled();
	});
});
