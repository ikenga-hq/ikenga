import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const lastBy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	changesLastBy: lastBy,
}));
vi.mock('@/shell/changes/use-changes', () => ({
	useWho: () => ({ nameOf: ([w]: { seat: string }[]) => `@${w?.seat}` }),
}));

import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { useLastChangedBy } from './last-changed-by';

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
beforeEach(() => {
	lastBy.mockReset();
	useShellStore.setState({
		projects: [
			{ id: 'a', root_path: '/work' },
			{ id: 'b', root_path: '/work/site/' },
			{ id: 'w', root_path: 'C:/p' },
		] as Project[],
	});
});
afterEach(cleanup);

it('asks the closest project, with the path from its folder', async () => {
	lastBy.mockResolvedValue({ who: { id: 't', seat: 'lead' }, at: 1 });
	const { result } = renderHook(() => useLastChangedBy('/work/site/pages/a.html'), { wrapper });
	await waitFor(() => expect(result.current).toBe('@lead'));
	expect(lastBy).toHaveBeenCalledWith('/work/site/', 'pages/a.html');
	renderHook(() => useLastChangedBy('C:/p\\x\\a.html'), { wrapper });
	await waitFor(() => expect(lastBy).toHaveBeenCalledWith('C:/p', 'x/a.html'));
});

it('is not recorded when there is none, when it can’t be read, and outside a project', async () => {
	for (const answer of [() => Promise.resolve(null), () => Promise.reject(new Error('locked'))]) {
		lastBy.mockReset().mockImplementation(answer);
		const { result } = renderHook(() => useLastChangedBy('/work/a.html'), { wrapper });
		await waitFor(() => expect(lastBy).toHaveBeenCalled());
		await new Promise((r) => setTimeout(r, 20));
		expect(result.current).toBe('Not recorded');
	}
	lastBy.mockReset();
	const { result } = renderHook(() => useLastChangedBy('/elsewhere/a.html'), { wrapper });
	expect(result.current).toBe('Not recorded');
	expect(lastBy).not.toHaveBeenCalled();
});
