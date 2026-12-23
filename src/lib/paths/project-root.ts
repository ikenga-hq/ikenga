// Which project does a folder belong to? Shared by the Project home (runs)
// and the Explorer (sessions).

/** Forward slashes, no trailing separator — so `C:\a\b` and `/a/b/` compare. */
function normalizePath(p: string): string {
	const s = p.replace(/\\/g, '/');
	return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

/** `cwd` is the project root or somewhere beneath it (not a sibling that
 *  merely shares the prefix: `/code/app2` is not under `/code/app`). */
export function isUnderProjectRoot(cwd: string | null | undefined, root: string): boolean {
	if (!cwd) return false;
	const c = normalizePath(cwd);
	const r = normalizePath(root);
	return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`);
}

export interface ProjectFolders {
	id: string;
	/** The project's own root first, then its extra roots. */
	roots: readonly string[];
}

/** The project whose root most closely contains `cwd`, so a project nested
 *  inside another one's folder keeps its own sessions. `null` when no
 *  project contains it. */
export function projectIdForCwd(
	cwd: string | null | undefined,
	projects: readonly ProjectFolders[]
): string | null {
	let best: { id: string; depth: number } | null = null;
	for (const project of projects) {
		for (const root of project.roots) {
			if (!isUnderProjectRoot(cwd, root)) continue;
			const depth = normalizePath(root).length;
			if (!best || depth > best.depth) best = { id: project.id, depth };
		}
	}
	return best?.id ?? null;
}
