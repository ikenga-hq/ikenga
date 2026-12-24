// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sidecarMock = vi.hoisted(() => vi.fn());
const isRemoteWebSessionMock = vi.hoisted(() => vi.fn(() => false));
const gitStatusMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	pkgSidecarCall: sidecarMock,
	isRemoteWebSession: isRemoteWebSessionMock,
	gitStatus: gitStatusMock,
}));

import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { useGitStatus } from './use-git-status';

const PROJECT = {
	id: 'label-ops',
	display_name: 'Label Ops',
	root_path: '/home/e2e/label-ops',
} as Project;

function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
	sidecarMock.mockReset();
	gitStatusMock.mockReset();
	isRemoteWebSessionMock.mockReset();
	isRemoteWebSessionMock.mockReturnValue(true);
	useShellStore.setState({ projects: [PROJECT], activeProjectId: PROJECT.id });
});
afterEach(cleanup);

describe('useGitStatus — remote session', () => {
	it('builds the Explorer badges from git_status and never calls the sidecar', async () => {
		gitStatusMock.mockResolvedValue({
			branch: 'main',
			detached: false,
			ahead: 0,
			behind: 0,
			staged: [{ path: 'src/a.ts' }],
			unstaged: [{ path: 'src/b.ts' }],
			untracked: [{ path: 'notes.md' }],
			conflicted: [{ path: 'src/c.ts' }],
			modified: 4,
		});
		const { result } = renderHook(() => useGitStatus(), { wrapper });
		await waitFor(() => expect(result.current.data?.files.size).toBe(4));
		const { files, dirtyFolders } = result.current.data!;
		expect(files.get(`${PROJECT.root_path}/src/a.ts`)).toBe('staged');
		expect(files.get(`${PROJECT.root_path}/src/b.ts`)).toBe('modified');
		expect(files.get(`${PROJECT.root_path}/notes.md`)).toBe('untracked');
		expect(files.get(`${PROJECT.root_path}/src/c.ts`)).toBe('conflicted');
		expect(dirtyFolders.has(`${PROJECT.root_path}/src`)).toBe(true);
		expect(gitStatusMock).toHaveBeenCalledWith({ root: PROJECT.root_path, projectId: PROJECT.id });
		expect(sidecarMock).not.toHaveBeenCalled();
	});

	it('shows nothing where there is no git, or it can’t be read here', async () => {
		for (const answer of [
			async () => null,
			async () => Promise.reject(new Error('path outside allowlist: /x')),
		]) {
			gitStatusMock.mockImplementationOnce(answer);
			const { result } = renderHook(() => useGitStatus(), { wrapper });
			await waitFor(() => expect(result.current.isSuccess).toBe(true));
			expect(result.current.data?.files.size).toBe(0);
			cleanup();
		}
	});

	it.each([true, false])(
		'a failure is told, not taken for "nothing changed" (remote: %s)',
		async (remote) => {
			isRemoteWebSessionMock.mockReturnValue(remote);
			gitStatusMock.mockRejectedValue(new Error('git status timed out'));
			const { result } = renderHook(() => useGitStatus(), { wrapper });
			await waitFor(() => expect(result.current.isError).toBe(true));
			expect(sidecarMock).not.toHaveBeenCalled();
		}
	);

	it('keeps what it knew when a later check fails', async () => {
		gitStatusMock.mockResolvedValueOnce({ unstaged: [{ path: 'a.ts' }] });
		gitStatusMock.mockRejectedValue(new Error('git status timed out'));
		// What a hook doesn't read, it isn't drawn again for.
		const { result } = renderHook(
			() => {
				const { data, isError, refetch } = useGitStatus();
				return { data, isError, refetch };
			},
			{ wrapper }
		);
		await waitFor(() => expect(result.current.data?.files.size).toBe(1));
		await result.current.refetch();
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.data?.files.size).toBe(1);
	});
});

describe('useGitStatus — where Ikenga can’t read git yet (Windows)', () => {
	it('uses the git package, and is quiet without it', async () => {
		isRemoteWebSessionMock.mockReturnValue(false);
		gitStatusMock.mockRejectedValue('not supported here');
		sidecarMock.mockRejectedValue(new Error('no such package'));
		const { result } = renderHook(() => useGitStatus(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(sidecarMock).toHaveBeenCalled();
	});
});
