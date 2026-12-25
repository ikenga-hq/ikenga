// Save an open edit from outside its editor, as closing its tab does. The same
// checks as the editor's own Save: a file that changed on disk isn't
// overwritten, and what its validator refuses isn't written.

import { useEditingStore } from '@/lib/editing/editing-store';
import { fsRead, fsWriteText } from '@/lib/tauri-cmd';
import { classifyReread, encodeForSave } from './text-document';
import { asSentence, type Validator } from './validate';

export const CHANGED_ON_DISK = 'It changed on disk since. Open it to choose which version to keep.';

export const KEEPS_CHANGING =
	'It keeps changing on disk. Nothing was written, and your changes are still here.';

/** Write `text` over what was read with `print` (`NO_FILE`: over nothing), and
 *  only that. `false`: something else is there now, and nothing was written. */
export async function writeOver(path: string, text: string, print?: string): Promise<boolean> {
	// An older host doesn't say what it read.
	const done = await (print === undefined
		? fsWriteText(path, text)
		: fsWriteText(path, text, print));
	return !done || done.outcome === 'saved';
}

/** Resolves to `null` when it is on disk, else to why it isn't. */
type Save = () => Promise<string | null>;

const mounted = new Map<string, Save>();
/** Outlives the editor: a tab out of view still has its draft. */
const validators = new Map<string, Validator | null>();

export function offerSave(key: string, validate: Validator | null, save: Save): () => void {
	mounted.set(key, save);
	validators.set(key, validate);
	return () => {
		if (mounted.get(key) === save) mounted.delete(key);
	};
}

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Save the edits of session `key`. `null` when they are on disk. */
export async function saveSession(key: string): Promise<string | null> {
	const { sessions, discard } = useEditingStore.getState();
	const s = sessions[key];
	if (!s) return null;
	if (s.mounted)
		return (await mounted.get(key)?.()) ?? (mounted.has(key) ? null : 'It couldn’t be saved.');
	const stash = s.stash;
	if (!stash) return null;
	const checked = await validators.get(key)?.(stash.draft);
	if (checked && !checked.ok) return asSentence(checked.message);
	let bytes: Uint8Array;
	let print: string | undefined;
	try {
		({ bytes, print } = await fsRead(s.path));
	} catch {
		return 'It isn’t on disk any more. Open it to save it again.';
	}
	const disk = classifyReread(bytes, stash.base);
	if (disk.kind === 'refused') return disk.reason;
	if (disk.kind === 'changed') return CHANGED_ON_DISK;
	try {
		const text = encodeForSave(stash.draft, disk.meta);
		if (!(await writeOver(s.path, text, print))) return CHANGED_ON_DISK;
	} catch (e) {
		return text(e);
	}
	// It is what is on disk now.
	if (useEditingStore.getState().sessions[key]?.stash === stash) discard([key]);
	return null;
}
