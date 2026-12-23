// "Make main" at compare density: swap the file names of a version and the
// main version of its family, on disk.

import { pathKey, splitPath } from '@/lib/paths/spelling';
import { fsRename } from '@/lib/tauri-cmd';
import { versionStem } from '@/shell/artifact-studio/version-strip';

interface PathParts {
	dir: string;
	name: string;
	stem: string;
	ext: string;
}

function split(path: string): PathParts {
	// One spelling for the folder: it is compared, and Windows has several.
	const { dir, name } = splitPath(pathKey(path));
	const dot = name.lastIndexOf('.');
	return {
		dir,
		name,
		stem: dot > 0 ? name.slice(0, dot) : name,
		ext: dot > 0 ? name.slice(dot) : '',
	};
}

function isVersionOf(main: PathParts, other: PathParts): boolean {
	if (other.ext !== main.ext) return false;
	// `foo-v2.html` next to `foo.html`.
	if (other.dir === main.dir) {
		return other.stem !== main.stem && versionStem(other.stem) === main.stem;
	}
	// Older layout: `foo/<any name>.html` next to `foo.html`.
	return other.dir === `${main.dir}/${main.stem}`;
}

/** The one of `a` and `b` that is the main version of the other, or null when
 *  neither is: two numbered versions, or two unrelated files. */
export function mainOf(a: string, b: string): string | null {
	const pa = split(a);
	const pb = split(b);
	if (isVersionOf(pa, pb)) return a;
	if (isVersionOf(pb, pa)) return b;
	return null;
}

type Rename = typeof fsRename;

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * Give `version` the main version's name and the main version the version's
 * name. Three renames, because a name must be free before it is taken. When one
 * fails, the ones before it are undone, newest first, so both files keep the
 * names they had; the thrown error says where a file is if that fails too.
 */
export async function swapWithMain(
	version: string,
	main: string,
	rename: Rename = fsRename
): Promise<void> {
	const v = split(version);
	const m = split(main);
	const move = (from: string, to: PathParts, fromDir: string) =>
		to.dir === fromDir ? rename(from, to.name) : rename(from, to.name, to.dir);

	const parked = await rename(main, `.${m.name}.swap-${Date.now()}`);
	try {
		const promoted = await move(version, m, v.dir);
		try {
			await move(parked, v, m.dir);
		} catch (e) {
			await undo(e, promoted, () => move(promoted, v, m.dir));
			throw e;
		}
	} catch (e) {
		if (e instanceof UndoError) throw e;
		await undo(e, parked, () => rename(parked, m.name));
		throw e;
	}

	async function undo(cause: unknown, at: string, back: () => Promise<string>) {
		try {
			await back();
		} catch (e) {
			const left = [`“${m.name}” is now at ${parked}`];
			if (at !== parked) left.push(`“${v.name}” is now at ${at}`);
			throw new UndoError(
				`${message(cause)}. The names could not be put back (${message(e)}): ${left.join('; ')}.`
			);
		}
	}
}

class UndoError extends Error {}
