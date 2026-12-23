import { projectIdForCwd } from '@/lib/paths/project-root';
import { pathKey } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import { fromRoot } from './versions';

/** The project a file is in, and the file from there. */
export function useFileProject(path: string): { root: string; file: string } | null {
	const projects = useShellStore((s) => s.projects);
	const id = projectIdForCwd(
		pathKey(path),
		projects.map((p) => ({ id: p.id, roots: p.root_path ? [p.root_path] : [] }))
	);
	const root = projects.find((p) => p.id === id)?.root_path ?? null;
	const file = fromRoot(path, root);
	return root && file ? { root, file } : null;
}
