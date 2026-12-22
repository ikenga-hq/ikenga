// Versions of one artifact as one row. Which files are versions of which is the
// studio's rule (`computeVersions`), so the gallery and the studio agree, with
// one exception. The studio also counts a bare number, so `board-2024` and
// `board-2025` are "versions" there. With no `board` beside them, they are two
// artifacts to anyone looking for one, and each gets its own row here.

import { pathKey, splitPath } from '@/lib/paths/spelling';
import type { ArtifactRow, FileEntry } from '@/lib/tauri-cmd';
import { computeVersions, versionStem } from '@/shell/artifact-studio/version-strip';

export interface ArtifactFamily {
	/** The one in use: the file without a version in its name, if there is one. */
	main: ArtifactRow;
	/** `main` first, then the others, latest change first. */
	versions: ArtifactRow[];
	/** When any of them last changed. */
	changedAt: number;
}

/** `dir` is a key, not a folder to open. */
function parts(path: string) {
	const { dir, name } = splitPath(pathKey(path));
	const dot = name.lastIndexOf('.');
	return {
		dir,
		name,
		stem: versionStem(dot > 0 ? name.slice(0, dot) : name),
		ext: dot > 0 ? name.slice(dot) : '',
	};
}

const entryOf = (r: ArtifactRow): FileEntry => ({
	path: r.path,
	name: splitPath(r.path).name,
	isDir: false,
	size: r.size_bytes,
	modifiedMs: r.modified_at,
});

const NAMED_VERSION = /[-_]v\d+/i;

export function familiesOf(rows: readonly ArtifactRow[]): ArtifactFamily[] {
	const byPath = new Map(rows.map((r) => [pathKey(r.path), r]));
	const inDir = new Map<string, FileEntry[]>();
	const groups = new Map<string, ArtifactRow[]>();
	const push = <T>(map: Map<string, T[]>, key: string, item: T) => {
		const list = map.get(key);
		if (list) list.push(item);
		else map.set(key, [item]);
	};
	for (const r of rows) {
		const { dir, name, stem, ext } = parts(r.path);
		push(inDir, dir, entryOf(r));
		const plain = `${dir}/${stem}${ext}`;
		const isVersion = byPath.has(plain) || NAMED_VERSION.test(name);
		push(groups, isVersion ? plain : pathKey(r.path), r);
	}
	const found = [...groups].map(([key, group]) => {
		const plain = byPath.get(key);
		// With no plain-named file, the one changed last stands for them.
		const opened = plain ?? group.reduce((a, b) => (b.modified_at > a.modified_at ? b : a));
		const { dir, stem } = parts(opened.path);
		const mine = new Set(group.map((r) => r.path));
		// The older layout keeps versions in a folder named after the page.
		const inside = plain ? (inDir.get(`${dir}/${stem}`) ?? []) : [];
		for (const e of inside) mine.add(e.path);
		const versions = computeVersions(opened.path, inDir.get(dir) ?? [], inside)
			.filter((v) => mine.has(v.path))
			.map((v) => byPath.get(pathKey(v.path)) as ArtifactRow);
		return { key, versions, group };
	});
	// Those in such a folder are that page's, not artifacts of their own.
	const claimed = new Set(
		found.flatMap(({ versions, group }) => versions.filter((v) => !group.includes(v)))
	);
	return found
		.filter(({ versions }) => !claimed.has(versions[0] as ArtifactRow))
		.map(({ versions }) => ({
			main: versions[0] as ArtifactRow,
			versions,
			changedAt: Math.max(...versions.map((r) => r.modified_at)),
		}));
}
