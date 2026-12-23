// Taking a version into use, undoing that, and putting right one that was
// interrupted. The renames themselves are `density/make-main.ts`.
//
// An agent that read the page before a swap can still write over it afterwards,
// and nothing here can stop that. So Undo looks first: it only swaps back what
// the swap left.
//
// The page that was in use is copied to the app's own data first (`kept-copy.tsx`
// shows it). Undo needs no copy and leaves it alone.

import { pathKey, splitPath } from '@/lib/paths/spelling';
import {
	changesCopies,
	changesDeleteCopies,
	type FileEntry,
	fsList,
	fsRead,
	fsRename,
	pageCopyKeep,
	pageCopyPutBack,
	type SavedCopy,
} from '@/lib/tauri-cmd';
import { swapWithMain } from './density/make-main';
import type { PagePlace } from './page-place';
import { nextVariantName } from './version-strip';

const nameOf = (path: string) => splitPath(path).name;
const bytesOf = async (path: string) => Uint8Array.from((await fsRead(path)).bytes);
const equal = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

export interface Swapped {
	main: string;
	version: string;
	/** What each file held right after. */
	holds: { main: Uint8Array; version: Uint8Array };
}

/** `version` gets the main page's name, and the main page the version's. Rejects,
 *  with nothing swapped, when the main page couldn't be copied first. */
export async function takeIntoUse(
	version: string,
	main: string,
	{ root, rel }: PagePlace,
	/** False for a member of a shared project: only its owner deletes copies. */
	mayDeleteCopies: boolean
): Promise<Swapped> {
	const copy = await pageCopyKeep(root, rel);
	const [v, m] = await Promise.all([bytesOf(version), bytesOf(main)]);
	await swapWithMain(version, main);
	// One is kept. The older one goes only now: had the swap failed, it would be
	// the only copy of an earlier page. If this fails there are two, until the
	// next swap.
	if (mayDeleteCopies) {
		try {
			const older = copiesOf(await changesCopies(root), rel).filter((c) => c.id !== copy);
			if (older.length > 0) {
				await changesDeleteCopies(
					root,
					older.map((c) => c.id)
				);
			}
		} catch (e) {
			console.warn('[studio] an older copy is still there', e);
		}
	}
	return { main, version, holds: { main: v, version: m } };
}

/** The copies kept of this page, newest first. */
export const copiesOf = (all: readonly SavedCopy[], rel: string): SavedCopy[] =>
	all.filter((c) => c.why === 'swapped' && c.files.length === 1 && c.files[0] === rel);

/** Put a kept copy back as the next free version. Never over a file. Resolves to
 *  its name. */
export async function putCopyBack(root: string, copy: SavedCopy): Promise<string> {
	const page = copy.files[0] ?? '';
	const { dir, name: mainName } = splitPath(page);
	const top = root.replace(/[\\/]+$/, '');
	const taken = (await fsList(page.includes('/') ? `${top}/${dir}` : root)).map((e) => e.name);
	for (let tries = 0; tries < 50; tries++) {
		const name = nextVariantName(mainName, taken);
		try {
			await pageCopyPutBack(root, copy.id, name);
			return name;
		} catch (e) {
			if (!String(e instanceof Error ? e.message : e).includes('already exists')) throw e;
			taken.push(name);
		}
	}
	throw new Error('No free name was found.');
}

/** Rejects, with nothing changed, when either file was written since. */
export async function undoSwap({ main, version, holds }: Swapped): Promise<void> {
	const changed: string[] = [];
	for (const [path, held] of [
		[main, holds.main],
		[version, holds.version],
	] as const) {
		const now = await bytesOf(path).catch(() => null);
		if (!now || !equal(now, held)) changed.push(nameOf(path));
	}
	if (changed.length > 0) {
		throw new Error(
			`${changed.join(' and ')} changed since, so swapping back could lose that. Nothing was changed.`
		);
	}
	await swapWithMain(version, main);
}

const PARKED = /^\.(.+)\.swap-(\d+)$/;
/** A swap takes moments; one this old isn't running any more. */
const OVER_AFTER_MS = 10_000;

export interface Interrupted {
	/** The hidden file: the page that was in use. */
	path: string;
	/** Its name is free: nothing is in use now. */
	mainMissing: boolean;
	mainName: string;
}

/** The page that was in use, left hidden when a swap of `mainName` broke off. */
export function interruptedSwap(
	entries: readonly FileEntry[],
	mainName: string,
	now: number
): Interrupted | null {
	const parked = entries.find((e) => {
		const m = e.isDir ? null : PARKED.exec(e.name);
		return m?.[1] === mainName && now - Number(m[2]) > OVER_AFTER_MS;
	});
	if (!parked) return null;
	return {
		path: parked.path,
		mainMissing: !entries.some((e) => e.name === mainName),
		mainName,
	};
}

/** Give the hidden page a name again: its own if that is free, else the next
 *  version's. Never one that is taken. Returns the name. */
export async function putBack(
	{ path, mainMissing, mainName }: Interrupted,
	taken: readonly string[]
): Promise<string> {
	const names = [...taken];
	let name = mainMissing ? mainName : nextVariantName(mainName, names);
	for (let tries = 0; tries < 50; tries++) {
		try {
			await fsRename(path, name);
			return name;
		} catch (e) {
			if (!String(e instanceof Error ? e.message : e).includes('destination exists')) throw e;
			names.push(name);
			name = nextVariantName(mainName, names);
		}
	}
	throw new Error('No free name was found.');
}

export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
