// Keeps one folder's listing current while it is open in the Files tree.
//
// Each open folder is watched by itself, never what is below it: a watch over
// a whole project would include `node_modules`, and Linux allows only so many.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { queryKeys } from '@/lib/query-keys';
import { type FileEntry, fsListenWatch, fsUnwatch, fsWatch } from '@/lib/tauri-cmd';
import { useOutOfReach } from '@/lib/transport/out-of-reach';

/** A command can make hundreds of files; one new listing shows them all. */
const GATHER_MS = 300;

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop();

export function useFolderWatch(dir: string, open: boolean): void {
	const qc = useQueryClient();
	// Watched again when the server is back: its socket may have stopped trying. That
	// reads the folder again too.
	const away = useOutOfReach() !== null;
	useEffect(() => {
		if (!open || away) return;
		const queryKey = queryKeys.fs.list(dir);
		let over = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let release = () => {};

		const refresh = () => {
			// Not pushed back by later changes: a busy folder must still update.
			timer ??= setTimeout(() => {
				timer = null;
				void qc.invalidateQueries({ queryKey, exact: true });
			}, GATHER_MS);
		};

		void (async () => {
			let id: string;
			try {
				id = await fsWatch(dir, { shallow: true });
			} catch {
				// The listing is right as of now, and "Refresh" still works.
				return;
			}
			release = () => void Promise.resolve(fsUnwatch(id)).catch(() => {});
			if (over) return release();
			const stop = await fsListenWatch(
				id,
				(change) => {
					// Only names are shown, so writing to a listed file changes nothing.
					// A file moved in is reported as modified too, but isn't listed.
					const listed = qc.getQueryData<FileEntry[]>(queryKey);
					const name = nameOf(change.path);
					if (change.kind === 'modify' && listed?.some((e) => e.name === name)) return;
					refresh();
				},
				refresh
			);
			const unwatch = release;
			release = () => {
				stop();
				unwatch();
			};
			if (over) return release();
			// Whatever changed between the listing and the watch.
			refresh();
		})();

		return () => {
			over = true;
			if (timer) clearTimeout(timer);
			release();
		};
	}, [dir, open, away, qc]);
}
