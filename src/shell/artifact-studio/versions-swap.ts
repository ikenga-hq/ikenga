// Taking a version into use, undoing that, and putting right one that was
// interrupted. The renames themselves are `density/make-main.ts`.
//
// An agent that read the page before a swap can still write over it afterwards,
// and nothing here can stop that. So Undo looks first: it only swaps back what
// the swap left.
//
// Keeping a copy of the version before the swap would be one more step at the
// marked place in `takeIntoUse`; nothing else here depends on it.

import { pathKey, splitPath } from '@/lib/paths/spelling';
import { type FileEntry, fsRead, fsRename } from '@/lib/tauri-cmd';
import { swapWithMain } from './density/make-main';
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

/** `version` gets the main page's name, and the main page the version's. */
export async function takeIntoUse(version: string, main: string): Promise<Swapped> {
	const [v, m] = await Promise.all([bytesOf(version), bytesOf(main)]);
	// A copy to keep would be made here.
	await swapWithMain(version, main);
	return { main, version, holds: { main: v, version: m } };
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
