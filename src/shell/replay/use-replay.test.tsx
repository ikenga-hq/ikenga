import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReplayEntry, ReplayPage } from '@/lib/tauri-cmd';

const m = vi.hoisted(() => ({ page: vi.fn(), search: vi.fn(), log: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	sessionReplayPage: m.page,
	sessionReplaySearch: m.search,
	conversationReplayPage: m.log,
}));

import { logOf, recordOf } from './source';
import { useFound, useReplay } from './use-replay';

const said = (off: number): ReplayEntry => ({
	kind: 'said',
	text: `n${off}`,
	done: false,
	off,
	part: 0,
	at: null,
});
const page = (over: Partial<ReplayPage>): ReplayPage => ({
	status: 'ok',
	entries: [],
	next: 0,
	size: 0,
	restarted: false,
	beginsLater: false,
	keptDays: 30,
	...over,
});
const keys = (r: { current: { steps: { key: string }[] } }) => r.current.steps.map((s) => s.key);

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
	vi.useRealTimers();
	m.page.mockReset();
	m.search.mockReset();
});

describe('reading a record', () => {
	it('reads all of it in pieces, then only what is added', async () => {
		m.page.mockImplementation(async (_: string, from: number) =>
			from === 0
				? page({ entries: [said(0)], next: 10, size: 20 })
				: from === 10
					? page({ entries: [said(10)], next: 20, size: 20 })
					: page({ next: from, size: 20 })
		);
		const { result, rerender } = renderHook(({ live }) => useReplay(recordOf('s'), live), {
			initialProps: { live: true },
		});
		await waitFor(() => expect(result.current.reading).toBeNull());
		expect(keys(result)).toEqual(['0:0', '10:0']);
		const before = result.current.steps;
		await act(() => vi.advanceTimersByTimeAsync(1600));
		// Nothing new: nothing is drawn again.
		expect(result.current.steps).toBe(before);

		// The last of it is read when it ends, and then no more.
		m.page.mockImplementation(async (_: string, from: number) =>
			from === 20 ? page({ entries: [said(20)], next: 30, size: 30 }) : page({ next: 30, size: 30 })
		);
		rerender({ live: false });
		await waitFor(() => expect(keys(result)).toEqual(['0:0', '10:0', '20:0']));
		const calls = m.page.mock.calls.length;
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		expect(m.page.mock.calls.length).toBe(calls);
	});

	it('takes half a line at the end for what it is', async () => {
		m.page.mockResolvedValue(page({ next: 0, size: 50 }));
		const { result } = renderHook(() => useReplay(recordOf('s'), false));
		await waitFor(() => expect(result.current.reading).toBeNull());
		expect(result.current.error).toBeNull();
		expect(m.page.mock.calls.length).toBe(1);
	});

	it('begins anew when it is another record', async () => {
		m.page.mockResolvedValueOnce(page({ entries: [said(0), said(5)], next: 10, size: 10 }));
		m.page.mockResolvedValue(page({ entries: [said(1)], next: 4, size: 4, restarted: true }));
		const { result, rerender } = renderHook(({ live }) => useReplay(recordOf('s'), live), {
			initialProps: { live: true },
		});
		await waitFor(() => expect(keys(result)).toHaveLength(2));
		rerender({ live: false });
		await waitFor(() => expect(keys(result)).toEqual(['1:0']));
	});

	it('begins anew when the log of a conversation is another one', async () => {
		const from: number[] = [];
		let epoch = 'one';
		m.log.mockImplementation(async (_: string, at: number) => {
			from.push(at);
			const entries = at > 0 ? [] : [said(epoch === 'one' ? 0 : 7)];
			return page({ entries, next: 10, size: 10, epoch });
		});
		const { result } = renderHook(() => useReplay(logOf('c'), true));
		await waitFor(() => expect(keys(result)).toEqual(['0:0']));
		epoch = 'two';
		await waitFor(() => expect(keys(result)).toEqual(['7:0']), { timeout: 4000 });
		expect(from.slice(0, 3)).toEqual([0, 10, 0]);
	});

	it('keeps what it has when it can’t be read, and tries again', async () => {
		m.page.mockResolvedValueOnce(page({ entries: [said(0)], next: 10, size: 20 }));
		m.page.mockRejectedValueOnce(new Error('in use'));
		m.page.mockResolvedValue(page({ entries: [said(10)], next: 20, size: 20 }));
		const { result } = renderHook(() => useReplay(recordOf('s'), false));
		await waitFor(() => expect(result.current.error).toBe('in use'));
		expect(keys(result)).toEqual(['0:0']);
		act(() => result.current.retry());
		await waitFor(() => expect(keys(result)).toEqual(['0:0', '10:0']));
		expect(result.current.error).toBeNull();
	});
});

it('doesn’t start WSL again by itself when that failed', async () => {
	const wsl = { distro: 'Ubuntu', record: '/r' };
	m.page.mockResolvedValue(page({ status: 'slow' }));
	const { result } = renderHook(() => useReplay(recordOf('s', wsl), true));
	await waitFor(() => expect(result.current.status).toBe('slow'));
	await act(() => vi.advanceTimersByTimeAsync(20_000));
	expect(m.page.mock.calls).toEqual([['s', 0, wsl, null]]);
	m.page.mockResolvedValue(page({ entries: [said(0)], next: 9, size: 9 }));
	act(() => result.current.retry());
	expect(result.current.reading).toBe(0);
	await waitFor(() => expect(keys(result)).toEqual(['0:0']));
	// One that isn't written yet is asked for on and on: that starts nothing.
	m.page.mockResolvedValue(page({ status: 'gone' }));
	await act(() => vi.advanceTimersByTimeAsync(4000));
	expect(m.page.mock.calls.length).toBeGreaterThan(3);
});

it('looks through what came since, not through all of it again', async () => {
	m.search.mockResolvedValueOnce({ lines: [3], next: 10, size: 10 });
	m.search.mockResolvedValueOnce({ lines: [12], next: 20, size: 20 });
	const { result, rerender } = renderHook(({ size }) => useFound(recordOf('s'), 'word', size), {
		initialProps: { size: 10 },
	});
	expect(result.current.looking).toBe(true);
	await waitFor(() => expect([...(result.current.lines ?? [])]).toEqual([3]));
	rerender({ size: 20 });
	await waitFor(() => expect([...(result.current.lines ?? [])]).toEqual([3, 12]));
	expect(m.search.mock.calls.map((c) => c[2])).toEqual([0, 10]);
});
