import { useQuery } from '@tanstack/react-query';
import { useShellStore } from '@/lib/shell/shell-store';
import { isWindows } from '@/lib/platform';
import { isWindowsPath, pathKey } from '@/lib/paths/spelling';
import { pauseFor, timed } from './git-pace';
import { gitTrouble, isNotToBeLookedFor } from './git-refusals';
import { gitStatus, isRemoteWebSession, pkgSidecarCall } from '@/lib/tauri-cmd';

/** `staged` says no more than that: git's list doesn't tell a new file from an
 *  edited one there. */
export type GitFileStatus = 'modified' | 'staged' | 'untracked' | 'conflicted';

const NOTHING = (): GitStatusMap => ({ files: new Map(), dirtyFolders: new Set() });

/** Paths as `pathKey` spells them: the tree's own differ on Windows. */
export interface GitStatusMap {
	files: Map<string, GitFileStatus>;
	dirtyFolders: Set<string>;
}

const textOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useGitStatus() {
	const activeProjectId = useShellStore((s) => s.activeProjectId);

	const read = async () => {
		const { activeProjectId, projects } = useShellStore.getState();
		const project = projects.find((p) => p.id === activeProjectId);
		if (!project?.root_path) {
			return NOTHING();
		}

		const repoRoot = project.root_path;

		const buildMapFromChanges = (changes: {
			conflicted?: Array<{ path?: string }>;
			staged?: Array<{ path?: string }>;
			unstaged?: Array<{ path?: string }>;
			untracked?: Array<{ path?: string }>;
		}) => {
			const files = new Map<string, GitFileStatus>();
			const dirtyFolders = new Set<string>();

			const addPath = (relOrAbsPath: string, status: GitFileStatus) => {
				const absolute = relOrAbsPath.startsWith('/') || isWindowsPath(relOrAbsPath);
				const root = pathKey(repoRoot).replace(/(.)\/+$/, '$1');
				const fullPath = absolute ? pathKey(relOrAbsPath) : `${root}/${relOrAbsPath}`;

				files.set(fullPath, status);

				// Propagate dirty state up folder hierarchy
				let cur = fullPath;
				while (true) {
					const idx = cur.lastIndexOf('/');
					if (idx <= 0) break;
					cur = cur.slice(0, idx);
					if (cur === root || !cur.startsWith(root)) break;
					dirtyFolders.add(cur);
				}
			};

			if (Array.isArray(changes.conflicted)) {
				for (const item of changes.conflicted) {
					if (item?.path) addPath(item.path, 'conflicted');
				}
			}
			if (Array.isArray(changes.staged)) {
				for (const item of changes.staged) {
					if (item?.path) addPath(item.path, 'staged');
				}
			}
			if (Array.isArray(changes.unstaged)) {
				for (const item of changes.unstaged) {
					if (item?.path) addPath(item.path, 'modified');
				}
			}
			if (Array.isArray(changes.untracked)) {
				for (const item of changes.untracked) {
					if (item?.path) addPath(item.path, 'untracked');
				}
			}

			return { files, dirtyFolders };
		};

		if (isRemoteWebSession()) {
			try {
				const res = await gitStatus({ root: repoRoot, projectId: activeProjectId ?? undefined });
				return res ? buildMapFromChanges(res) : NOTHING();
			} catch (e) {
				if (gitTrouble(textOf(e)).kind === 'quiet') return NOTHING();
				throw e;
			}
		}

		// The app reads git itself. Where it can't, for whatever reason, the git
		// package's reading is used if it is installed. Without that, the failure
		// is told, not shown as "nothing changed".
		let failure: unknown;
		try {
			const res = await gitStatus({ root: repoRoot });
			return res ? buildMapFromChanges(res) : NOTHING();
		} catch (e) {
			failure = e;
		}
		const noAnswer = () => {
			if (gitTrouble(textOf(failure)).kind === 'quiet') return NOTHING();
			throw failure;
		};
		// Nor on Windows, where git by itself goes where a project's files send it.
		if (isWindows || isNotToBeLookedFor(textOf(failure))) return noAnswer();

		const request = {
			jsonrpc: '2.0',
			id: 1,
			method: 'changes.list',
			params: { repo: repoRoot },
		};

		try {
			let res = await pkgSidecarCall('com.ikenga.git', 'pa-com-ikenga-git-repo', [], {
				stdin: JSON.stringify(request),
				timeoutSecs: 5,
			});

			if (!res.ok) {
				res = await pkgSidecarCall('com.ikenga.git', 'default', [], {
					stdin: JSON.stringify(request),
					timeoutSecs: 5,
				});
			}

			const changes = res.ok && res.stdout ? JSON.parse(res.stdout)?.result : null;
			if (changes && typeof changes === 'object') return buildMapFromChanges(changes);
		} catch {
			// Not installed, or no answer to use.
		}
		return noAnswer();
	};

	const pace = `marks:${activeProjectId}`;
	return useQuery<GitStatusMap>({
		queryKey: ['git-status', activeProjectId],
		queryFn: () => timed(pace, read),
		refetchInterval: () => pauseFor(pace, 5000),
		staleTime: 2000,
	});
}
