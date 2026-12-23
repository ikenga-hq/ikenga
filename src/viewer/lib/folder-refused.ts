import { useQuery } from '@tanstack/react-query';
import { FOLDER_REFUSED_KEY, isFolderRefusal } from '@/components/folder-refused';
import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { pathKey, splitPath } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import { fsStat } from '@/lib/tauri-cmd';
import { isTauri } from '@/lib/transport';

/** The folder to allow for a file: the project folder it is in, the closest one
 *  when they nest, else its own. */
export function folderToAllow(path: string, roots: readonly (string | null | undefined)[]): string {
	let best: string | null = null;
	for (const root of roots) {
		if (!root || !isUnderProjectRoot(pathKey(path), pathKey(root))) continue;
		if (best === null || pathKey(root).length > pathKey(best).length) best = root;
	}
	return best ?? splitPath(path).dir;
}

/** The folder to allow, when Ikenga is refused this file; else null. */
export function useFolderRefused(path: string): string | null {
	const projects = useShellStore((s) => s.projects);
	const extra = useShellStore((s) => s.activeProject?.extra_roots);
	const { data } = useQuery({
		queryKey: [FOLDER_REFUSED_KEY, path],
		queryFn: () =>
			fsStat(path).then(
				() => false,
				(e) => isFolderRefusal(e instanceof Error ? e.message : String(e))
			),
		enabled: isTauri(),
		staleTime: 0,
		retry: false,
	});
	if (!data) return null;
	return folderToAllow(path, [...projects.map((p) => p.root_path), ...(extra ?? [])]);
}
