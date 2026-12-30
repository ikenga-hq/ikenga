// The tree's own spelling of a path. On Windows the same file is `C:/p\a\b.ts` in
// the tree (the project's folder, then what was listed in it) and `C:\p\a\b.ts` or
// `\\?\C:\p\a\b.ts` elsewhere. Open folders, the selected file and the listings
// are all kept under the tree's.

import { isWindowsPath, pathKey } from '@/lib/paths/spelling';

/** The folders and the name between `root` and `path`, or `null` when it isn't in it. */
export function partsUnder(root: string, path: string): string[] | null {
	const [base, full] = [pathKey(root).replace(/\/+$/, ''), pathKey(path).replace(/\/+$/, '')];
	return full.startsWith(`${base}/`) ? full.slice(base.length + 1).split('/') : null;
}

/** `path` as the tree under `root` spells it, and the folders to open for it, the
 *  outermost first. `null` when it isn't in `root`. */
export function inTree(root: string, path: string): { path: string; folders: string[] } | null {
	const parts = partsUnder(root, path);
	if (!parts) return null;
	const sep = isWindowsPath(root) ? '\\' : '/';
	const base = root.replace(/[\\/]+$/, (end) => (isWindowsPath(root) || end[0] === '/' ? '' : end));
	const all = parts.map((_, i) => [base, ...parts.slice(0, i + 1)].join(sep));
	return { path: all.pop() as string, folders: all };
}
