// The commit under way: started here or in another window, followed until it
// ends, and what someone else committed meanwhile.

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { queryKeys } from '@/lib/query-keys';
import {
	type ChangesView,
	type CommitProgress,
	changesCommitProgress,
	changesCommitsSince,
} from '@/lib/tauri-cmd';
import { takenBy } from './model';

const POLL_MS = 400;

export function useCommitProgress(
	root: string | null,
	view: ChangesView | undefined,
	onEnd: (p: CommitProgress) => void
) {
	const qc = useQueryClient();
	const [progress, setProgress] = useState<CommitProgress | null>(null);
	const end = useRef(onEnd);
	end.current = onEnd;
	const id = view?.committing ?? null;

	useEffect(() => {
		if (!root || !id) return;
		let over = false;
		let timer: ReturnType<typeof setTimeout>;
		const ask = async () => {
			const p = await changesCommitProgress(root, id).catch(() => undefined);
			if (over) return;
			if (p?.state === 'running' || p === undefined) {
				if (p) setProgress(p);
				timer = setTimeout(ask, POLL_MS);
				return;
			}
			// `null`: the app restarted meanwhile. The next view says what became of it.
			setProgress(p);
			if (p) end.current(p);
			void qc.invalidateQueries({ queryKey: queryKeys.changes.view(root) });
		};
		void ask();
		return () => {
			over = true;
			clearTimeout(timer);
		};
	}, [root, id, qc]);

	return { progress, clear: useCallback(() => setProgress(null), []) };
}

export interface Taken {
	oid: string;
	/** ms of the newest of them. */
	at: number;
	files: number;
	commits: number;
}

/** Files that left the list because someone else committed them. */
export function useTaken(root: string | null, view: ChangesView | undefined) {
	const [taken, setTaken] = useState<Taken | null>(null);
	const last = useRef<{ root: string; view: ChangesView } | null>(null);
	/** Heads this window moved to itself. */
	const own = useRef(new Set<string | null>());

	useEffect(() => {
		if (!root || view?.state !== 'ready') return;
		const before = last.current;
		last.current = { root, view };
		if (!before || before.root !== root) {
			setTaken(null);
			return;
		}
		const from = before.view.head;
		if (!from || from === view.head || own.current.has(view.head) || view.committing) return;
		void changesCommitsSince(root, from)
			.then((commits) => {
				const mine = commits?.filter((c) => !own.current.has(c.oid)) ?? [];
				const gone = takenBy(
					before.view.files,
					view.files,
					mine.flatMap((c) => c.files)
				);
				const newest = mine[0];
				if (newest && gone.length > 0) {
					setTaken({
						oid: newest.oid,
						at: newest.at,
						files: gone.length,
						commits: mine.length,
					});
				}
			})
			.catch(() => {});
	}, [root, view]);

	return {
		taken,
		clear: useCallback(() => setTaken(null), []),
		ours: useCallback((oid: string | null) => void own.current.add(oid), []),
	};
}
