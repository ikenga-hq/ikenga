// Explorer file operations — plans/file-editing Shape 4 (F2).
//
// New file, New folder, Rename / Move and Move to Trash, all through the
// existing `tauri-cmd` fs wrappers. The allowlist is enforced on the other side
// (`resolve_allowlisted` on desktop, the daemon's PathGuard in a browser);
// this module only checks the name and turns the few errors a person can act
// on into plain sentences. Every other error is shown as given.
//
// A move is `fs_rename` with a destination folder (`toDir`), on both the
// desktop and the daemon. It is reached three ways: a rename whose new name
// holds a path ("newdir/renamed.txt"), the Move… item, and dragging a row onto
// a folder.

import { isOutOfReach, OUT_OF_REACH } from '@/lib/transport/out-of-reach';
import { create } from 'zustand';
import { RPC_REQUIREMENTS } from '@/lib/access/rpc-requirements.gen';
import { moveMarks } from '@/lib/artifact/marks';
import { useEditingStore } from '@/lib/editing/editing-store';
import { isWindowsPath, pathKey, splitPath } from '@/lib/paths/spelling';
import { isMac, isWindows } from '@/lib/platform';
import {
	type FileEntry,
	fsKind,
	fsMkdir,
	fsRename,
	fsTrash,
	fsWriteText,
} from '@/lib/tauri-cmd';
import { isRemoteWebSession } from '@/lib/transport';
import { isUnavailableOnServer } from '@/lib/transport/unavailable';

export type CreateKind = 'file' | 'folder';

export const TRASH_UNAVAILABLE_REASON = 'Not available in the browser yet';
export const TRASH_UNAVAILABLE_MESSAGE = "Delete isn't available in the browser yet.";
export const SAVE_OR_DISCARD_FIRST = 'Save or discard changes first.';

/**
 * Why `name` can't be used as a file or folder name, or `null` when it can.
 * Mirrors `shared::fs::rename` (non-empty, no `/` or `\`) and adds `.`/`..`,
 * which would otherwise resolve to the folder itself or its parent.
 */
export function nameError(raw: string): string | null {
	const name = raw.trim();
	if (!name) return 'Enter a name.';
	if (name.includes('/') || name.includes('\\')) return 'A name can’t contain / or \\.';
	if (name === '.' || name === '..') return `“${name}” isn’t a valid name.`;
	return null;
}

export function joinPath(dir: string, name: string): string {
	const { sep } = splitPath(dir);
	return dir.endsWith(sep) || dir.endsWith('/') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** Without slashes at its end, but for the top of a disk: `/`, `C:\\`. */
function trimEnd(path: string): string {
	const trimmed = path.replace(isWindowsPath(path) ? /[/\\]+$/ : /\/+$/, '');
	return trimmed === '' || /^[a-z]:$/i.test(trimmed) ? path : trimmed;
}

/** The folder holding `path` (no trailing slash). */
export function dirOf(path: string): string {
	const p = trimEnd(path);
	const { dir, sep } = splitPath(p);
	return dir === '' || dir === '.' ? '/' : /^[a-z]:$/i.test(dir) ? `${dir}${sep}` : dir;
}

/** The last segment of `path`. */
export function baseName(path: string): string {
	return splitPath(trimEnd(path)).name;
}

/**
 * Where a rename / move input points: `raw` is a bare name, or a path —
 * relative to `fromDir`, or absolute when it starts with `/`. `.` and `..`
 * segments are folded here so the name check sees the real last segment; the
 * allowlist still has the final say on the other side.
 */
export function resolveTarget(
	fromDir: string,
	raw: string
): { dir: string; name: string } | { error: string } {
	const value = raw.trim();
	if (!value) return { error: 'Enter a name.' };
	if (value.includes('\\')) return { error: 'A name can’t contain \\.' };
	if (!value.includes('/')) {
		const err = nameError(value);
		return err ? { error: err } : { dir: fromDir, name: value };
	}
	const last = value.slice(value.lastIndexOf('/') + 1);
	if (!last || last === '.' || last === '..') {
		return { error: 'End the path with a file or folder name.' };
	}
	// On Windows the disk, or the share, stays: it isn't a folder to leave.
	const from = pathKey(fromDir);
	const share = from.startsWith('//');
	const segments = from.split('/').filter(Boolean);
	const disk = isWindowsPath(fromDir) ? segments.splice(0, share ? 2 : 1).join('/') : '';
	const parts = value.startsWith('/') ? [] : segments;
	for (const seg of value.split('/')) {
		if (!seg || seg === '.') continue;
		if (seg === '..') {
			if (parts.length === 0) return { error: 'That path leaves the file system root.' };
			parts.pop();
		} else parts.push(seg);
	}
	const name = parts.pop();
	if (!name) return { error: 'Enter a name.' };
	const err = nameError(name);
	if (err) return { error: err };
	return { dir: `${share && disk ? '//' : ''}${disk}/${parts.join('/')}`, name };
}

/**
 * Create an empty file `name` in `dir` and return its path. Refuses an
 * existing name first: `fs_write` overwrites without asking. `fs_kind` also
 * answers `'missing'` for a path outside the allowlist, so that case reaches
 * the write and fails there with the allowlist's own error.
 */
export async function createFile(dir: string, rawName: string): Promise<string> {
	const err = nameError(rawName);
	if (err) throw new Error(err);
	const name = rawName.trim();
	const target = joinPath(dir, name);
	if ((await fsKind(target)) !== 'missing') throw new Error(`“${name}” already exists here.`);
	await fsWriteText(target, '');
	return target;
}

/**
 * Create folder `name` in `dir` and return its path. `fs_mkdir` succeeds on a
 * folder that already exists, so the collision check happens here.
 */
export async function createFolder(dir: string, rawName: string): Promise<string> {
	const err = nameError(rawName);
	if (err) throw new Error(err);
	const name = rawName.trim();
	const target = joinPath(dir, name);
	if ((await fsKind(target)) !== 'missing') throw new Error(`“${name}” already exists here.`);
	await fsMkdir(target);
	return target;
}

/** True when an editor holds unsaved edits for `path` or (for a folder)
 *  anything under it — mounted or stashed. */
export function hasUnsavedEditsUnder(path: string): boolean {
	const at = pathKey(trimEnd(path));
	const prefix = at.endsWith('/') ? at : `${at}/`;
	return Object.values(useEditingStore.getState().sessions).some(
		(s) =>
			!s.discarded &&
			(s.dirty || s.stash !== undefined) &&
			(pathKey(s.path) === at || pathKey(s.path).startsWith(prefix))
	);
}

/**
 * Rename `path` to `raw`; returns the new path. A bare name renames in the
 * same folder. A path ("newdir/renamed.txt", "../x.txt", or absolute) is
 * resolved against `base` — the entry's own folder by default — and moves the
 * entry there (F2). Refused while an editor holds unsaved edits for it: the
 * editor would keep saving to the old path.
 */
export async function renameEntry(path: string, raw: string, base?: string): Promise<string> {
	const target = resolveTarget(base ?? dirOf(path), raw);
	if ('error' in target) throw new Error(target.error);
	return moveEntry(path, target.dir, target.name);
}

/**
 * Move `path` into the folder `destDir`, optionally under a new name; returns
 * the new path. A target in the entry's own folder is a plain rename.
 */
export async function moveEntry(path: string, destDir: string, rawName?: string): Promise<string> {
	const name = (rawName ?? baseName(path)).trim();
	const err = nameError(name);
	if (err) throw new Error(err);
	const from = trimEnd(path);
	const dir = trimEnd(destDir);
	const [fromKey, dirKey] = [pathKey(from), pathKey(dir)];
	if (dirKey === fromKey || dirKey.startsWith(`${fromKey}/`)) {
		throw new Error('A folder can’t be moved into itself.');
	}
	if (hasUnsavedEditsUnder(path)) throw new Error(SAVE_OR_DISCARD_FIRST);
	const sameFolder = dirKey === pathKey(dirOf(from));
	if (sameFolder && name === baseName(from)) return from;
	try {
		const dest = sameFolder ? await fsRename(from, name) : await fsRename(from, name, dir);
		// A server that predates `toDir` would rename in place instead; say so
		// rather than report a move that did not happen.
		if (!sameFolder && pathKey(dirOf(dest)) === pathKey(dirOf(from))) {
			throw new Error('This server can’t move files yet; the item was renamed in place.');
		}
		// Stars and kinds kept for it, or for anything in it, go along.
		void moveMarks(from, dest).catch((e) => console.warn('[files] stars not moved', e));
		return dest;
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg.includes('destination exists')) {
			throw new Error(
				sameFolder
					? `“${name}” already exists here.`
					: `“${name}” already exists in ${baseName(dir) || dir}.`
			);
		}
		if (msg.includes('not a folder')) throw new Error(`${baseName(dir) || dir} isn’t a folder.`);
		if (msg.includes('into itself')) throw new Error('A folder can’t be moved into itself.');
		if (msg.includes(REACHED_THROUGH)) throw new Error(LINK_IN_USE);
		throw e instanceof Error ? e : new Error(msg);
	}
}

/**
 * Whether Move to Trash can run here. The desktop always has it. A browser
 * has it once the daemon serves `fs_trash`; its row in the generated
 * served-verb table appears with that work package, and the SPA is served
 * from the same build, so this turns on by itself.
 *
 * Gates on `isRemoteWebSession()` only — a T1 browser session has no bearer
 * token, so a missing token must never read as "not remote".
 */
export function trashServed(): boolean {
	return !isRemoteWebSession() || 'fs_trash' in RPC_REQUIREMENTS;
}

const NEEDS_THE_SERVER: ReadonlySet<string> = new Set([
	'new-file',
	'new-folder',
	'rename',
	'files.move',
	'delete',
	'files.find-in-folder',
	'files.download',
	'files.share',
	'open-terminal-here',
	'open-terminal-side',
	'open-terminal-below',
]);

export const LEADS_NOWHERE = 'What it leads to isn’t there.';
const NEEDS_THE_FILE: ReadonlySet<string> = new Set([
	'open',
	'open-to-side',
	'open-below',
	'pin-sidebar',
	'files.download',
	'files.share',
]);
/** From `path_allow::REACHED_THROUGH`. */
const REACHED_THROUGH = 'reached through this link';
const LINK_IN_USE =
	'Ikenga gets to one of your folders through this link, so it can’t be renamed, moved or deleted here.';

/** Of the system's trash on Windows and a Mac nobody says whether it takes a link or what
 *  the link leads to. The app doesn't try (`commands/fs.rs`, `NOT_THE_LINK`). */
export function trashMightFollow({ link, broken }: Pick<FileEntry, 'link' | 'broken'>): boolean {
	return Boolean(link) && !broken && !isRemoteWebSession() && (isWindows || isMac);
}
export const trashMightFollowReason = (): string =>
	`The trash might take what this link leads to. Delete the link in ${isMac ? 'the Finder' : 'File Explorer'}.`;

/** The same for a link. */
export function linkMenuDisabled(entry: Pick<FileEntry, 'link' | 'broken'>) {
	return (id: string): string | undefined => {
		if (entry.broken && NEEDS_THE_FILE.has(id)) return LEADS_NOWHERE;
		if (id === 'delete' && trashMightFollow(entry)) return trashMightFollowReason();
		return filesMenuDisabled(id);
	};
}

/** What is asked before something goes to the trash. */
export function trashQuestion({ name, link, broken }: Pick<FileEntry, 'name' | 'link' | 'broken'>) {
	if (!link) return `Move "${name}" to trash?`;
	const stays = broken ? '' : ' What it leads to stays where it is.';
	return `Move the link "${name}" to trash?${stays}`;
}

/** The `files` menu's `disabled` callback. */
export function filesMenuDisabled(id: string): string | undefined {
	if (NEEDS_THE_SERVER.has(id) && isOutOfReach()) return OUT_OF_REACH;
	if (id === 'delete' && !trashServed()) return TRASH_UNAVAILABLE_REASON;
	return undefined;
}

/** Move `path` to the trash. A server that does not run `fs_trash` (an older
 *  daemon) gets a plain sentence instead of the raw RPC error. Refused while
 *  an editor holds unsaved edits for it or anything under it — those edits
 *  would be left with no file to save to. */
export async function trashEntry(path: string): Promise<void> {
	if (!trashServed()) throw new Error(TRASH_UNAVAILABLE_MESSAGE);
	if (hasUnsavedEditsUnder(path)) throw new Error(SAVE_OR_DISCARD_FIRST);
	try {
		await fsTrash(path);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg.includes(REACHED_THROUGH)) throw new Error(LINK_IN_USE);
		if (isRemoteWebSession() && isUnavailableOnServer(msg))
			throw new Error(TRASH_UNAVAILABLE_MESSAGE);
		throw e instanceof Error ? e : new Error(msg);
	}
}

/** The pending inline "create" row: one at a time, at the top of `dir`. */
interface PendingCreateState {
	pending: { dir: string; kind: CreateKind } | null;
	begin: (dir: string, kind: CreateKind) => void;
	cancel: () => void;
}

export const usePendingCreate = create<PendingCreateState>((set) => ({
	pending: null,
	begin: (dir, kind) => set({ pending: { dir, kind } }),
	cancel: () => set({ pending: null }),
}));
