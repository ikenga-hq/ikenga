import { projectIdForCwd } from '@/lib/paths/project-root';
import { pathKey, splitPath } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';

export interface PagePlace {
	/** The folder of the closest project, or the page's own when it is in none. */
	root: string;
	/** The page from there, with `/`. */
	rel: string;
	inProject: boolean;
}

export function placeOf(
	path: string,
	projects: readonly { id: string; root_path: string | null }[]
): PagePlace {
	const file = pathKey(path);
	const id = projectIdForCwd(
		file,
		projects.map((p) => ({ id: p.id, roots: p.root_path ? [p.root_path] : [] }))
	);
	const root = projects.find((p) => p.id === id)?.root_path;
	if (!root) {
		const { dir, name } = splitPath(path);
		return { root: dir, rel: name, inProject: false };
	}
	const top = pathKey(root).replace(/\/+$/, '');
	return { root, rel: file.slice(top.length + 1), inProject: true };
}

export function usePlaceOf(path: string): PagePlace {
	const projects = useShellStore((s) => s.projects);
	return placeOf(path, projects);
}
