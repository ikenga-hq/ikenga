// The rows of a file's history, and what each is compared with.

import type { DocumentMeta } from '@/viewer/editing/text-document';
import { pathKey } from '@/lib/paths/spelling';
import type { FileHistory, FileVersion, VersionContents } from '@/lib/tauri-cmd';

export type HistoryRow =
	| { id: 'now'; kind: 'now' }
	/** What an open edit started from. */
	| { id: 'edit'; kind: 'edit'; base: string; draft: string; meta: DocumentMeta }
	| { id: string; kind: 'commit'; at: number; version: FileVersion }
	| { id: string; kind: 'copy'; at: number; copy: FileHistory['copies'][number] };

/** Newest first: the disk, an edit's start, then commits and copies by time. */
export function rowsOf(
	pages: readonly FileHistory[],
	edit: { base: string; draft: string; meta: DocumentMeta } | null
): HistoryRow[] {
	const copies = [...(pages[0]?.copies ?? [])];
	const dated: HistoryRow[] = [];
	const put = (since: number) => {
		while (copies[0] && copies[0].at >= since) {
			const copy = copies.shift() as (typeof copies)[number];
			dated.push({ id: `copy:${copy.id}`, kind: 'copy', at: copy.at, copy });
		}
	};
	// Commits stay in git's order: a clock that was wrong doesn't move one.
	for (const version of pages.flatMap((p) => p.versions)) {
		put(version.at);
		dated.push({ id: `commit:${version.oid}`, kind: 'commit', at: version.at, version });
	}
	put(Number.NEGATIVE_INFINITY);
	return [
		{ id: 'now', kind: 'now' },
		...(edit ? [{ id: 'edit' as const, kind: 'edit' as const, ...edit }] : []),
		...dated,
	];
}

/** Everyone who made one of the commits, by name. */
export const authorsOf = (rows: readonly HistoryRow[]): string[] =>
	[...new Set(rows.flatMap((r) => (r.kind === 'commit' ? [r.version.author] : [])))].sort((a, b) =>
		a.localeCompare(b)
	);

/** `path` from the project's folder, or `null` outside it. */
export function fromRoot(path: string, root: string | null): string | null {
	if (!root) return null;
	const [file, top] = [pathKey(path), `${pathKey(root).replace(/\/+$/, '')}/`];
	return file.startsWith(top) && file.length > top.length ? file.slice(top.length) : null;
}

/** Why `c` can't be compared, or `null`. */
export function notText(c: VersionContents, size: (n: number) => string): string | null {
	switch (c.kind) {
		case 'binary':
			return `This version isn’t text (${size(c.size)}), so its lines can’t be shown.`;
		case 'large':
			return `This version is too large to show here (${size(c.size)}).`;
		case 'other':
			return 'This was a link or a folder of its own then, not a file.';
		default:
			return null;
	}
}
