// What of a file is on disk now, told like any other version of it.

import { fsRead, type VersionContents } from '@/lib/tauri-cmd';
import { decodeForEdit, MAX_EDITABLE_BYTES, NO_FILE } from '@/viewer/editing/text-document';

export const NOTHING: VersionContents = { kind: 'nothing' };

export interface OnDisk {
	contents: VersionContents;
	/** To write over that and nothing else. */
	print: string | null;
}

export async function onDisk(path: string): Promise<OnDisk> {
	let bytes: Uint8Array;
	let print: string | undefined;
	try {
		({ bytes, print } = await fsRead(path));
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		if (/not found|no such file|os error [23]\b/i.test(why)) {
			return { contents: NOTHING, print: NO_FILE };
		}
		throw e;
	}
	const text = decodeForEdit(bytes);
	return {
		contents: text.ok
			? { kind: 'text', text: text.text }
			: { kind: bytes.length > MAX_EDITABLE_BYTES ? 'large' : 'binary', size: bytes.length },
		print: print ?? null,
	};
}
