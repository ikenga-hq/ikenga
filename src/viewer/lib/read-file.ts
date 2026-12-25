// Reads a file for a renderer. Usually from disk; a file the viewer's host
// holds itself (a conversation's attachment, kept outside every project) is
// lent under a made-up path for as long as it is open.

import { fsRead } from '@/lib/tauri-cmd';

type FileBytes = Omit<Awaited<ReturnType<typeof fsRead>>, 'bytes'> & {
	bytes: number[] | Uint8Array;
};

const lent = new Map<string, () => Promise<FileBytes>>();

/** Serve reads of `path` from `read`. Returns the way to stop. */
export function lendFile(path: string, read: () => Promise<FileBytes>): () => void {
	lent.set(path, read);
	return () => {
		if (lent.get(path) === read) lent.delete(path);
	};
}

export function readViewerFile(path: string): Promise<FileBytes> {
	return lent.get(path)?.() ?? fsRead(path);
}
