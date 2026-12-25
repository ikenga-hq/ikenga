// What Files says when git can't be read.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ git: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	gitStatus: h.git,
	isRemoteWebSession: () => true,
}));

import sentences from '@/lib/shell/git-refusals.json';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { GitProblem } from './files';

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const show = () =>
	render(
		<QueryClientProvider client={client()}>
			<GitProblem />
		</QueryClientProvider>
	);

beforeEach(() => {
	vi.useFakeTimers();
	h.git.mockReset();
	const p = { id: 'p', display_name: 'P', root_path: '/w' } as Project;
	useShellStore.setState({ projects: [p], activeProjectId: 'p' });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it('is one message however often git fails, and goes when it is read again', async () => {
	// Not at once: while it is read again there is no error.
	h.git.mockImplementation(async () => {
		await new Promise((r) => setTimeout(r, 400));
		throw new Error('git timed out after 10s');
	});
	const { container } = show();
	await pass(500);
	const said = screen.getByRole('alert');
	// A new element, or new words in it, would be read out again.
	const changes = vi.fn();
	const watch = new MutationObserver(changes);
	watch.observe(container, { childList: true, subtree: true, characterData: true });
	await pass(21_000);
	expect(h.git.mock.calls.length).toBeGreaterThan(3);
	expect(screen.getByRole('alert')).toBe(said);
	expect(changes).not.toHaveBeenCalled();
	watch.disconnect();

	h.git.mockResolvedValue(null);
	await pass(6_000);
	expect(screen.queryByRole('alert')).toBeNull();
});

it('offers no "Try again" where that can’t help, and says why', async () => {
	h.git.mockRejectedValue(new Error(sentences.alternates));
	show();
	await pass(50);
	expect(screen.getByRole('status').textContent).toContain('kept in another repository');
	expect(screen.queryByRole('alert')).toBeNull();
	expect(screen.queryByRole('button')).toBeNull();
});

it('is quiet where the files are refused as well', async () => {
	h.git.mockRejectedValue(new Error('path outside allowlist: /x'));
	const { container } = show();
	await pass(50);
	expect(container.textContent).toBe('');
});
