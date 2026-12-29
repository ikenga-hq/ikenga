// Reads the list of past sessions: the first piece at once, the rest after it. What is in WSL is
// asked for besides, and only where that starts nothing.

import { useCallback, useEffect, useRef, useState } from 'react';

import {
	type PastSession,
	pastSessionsLookInWsl,
	pastSessionsPage,
	pastSessionsWsl,
} from '@/lib/tauri-cmd';
import { errorText } from '@/shell/settings/section';

export interface PastList {
	rows: readonly PastSession[];
	/** How many of how many have been read. `null`: all of them. */
	reading: { read: number; of: number } | null;
	keptDays: number;
	error: string | null;
	/** Distributions that don't run, so nobody looked. */
	asleep: readonly string[];
	failed: readonly string[];
	/** The distribution that is being looked into. */
	looking: string | null;
	/** Look in those too, which starts them. */
	wake: () => void;
	retry: () => void;
}

interface State {
	rows: readonly PastSession[];
	reading: PastList['reading'];
	keptDays: number;
	error: string | null;
}

export function usePast(): PastList {
	const [state, setState] = useState<State>({
		rows: [],
		reading: { read: 0, of: 0 },
		keptDays: 30,
		error: null,
	});
	const [wsl, setWsl] = useState<Pick<PastList, 'asleep' | 'failed' | 'looking'>>({
		asleep: [],
		failed: [],
		looking: null,
	});
	const over = useRef(false);
	/** Another reading makes the one before it nothing. */
	const turn = useRef(0);

	/** `quietly`: the rows stay until all of the new ones are there. */
	const read = useCallback(async (quietly: boolean) => {
		turn.current += 1;
		const mine = turn.current;
		let rows: PastSession[] = [];
		if (!quietly) setState((s) => ({ ...s, reading: { read: 0, of: 0 }, error: null }));
		try {
			let list: number | null = null;
			let from = 0;
			for (;;) {
				const page = await pastSessionsPage(list, from);
				if (turn.current !== mine) return;
				if (page.restarted) rows = [];
				rows = [...rows, ...page.rows];
				const more = page.next < page.total && (page.next > from || page.restarted);
				if (!quietly || !more) {
					const reading = more ? { read: page.next, of: page.total } : null;
					setState({ rows, reading, keptDays: page.keptDays, error: null });
				}
				if (!more) return;
				list = page.list;
				from = page.next;
			}
		} catch (e) {
			if (turn.current === mine) {
				setState((s) => ({ ...s, reading: null, error: errorText(e) }));
			}
		}
	}, []);

	const look = useCallback(
		async (distros: readonly string[]) => {
			for (const looking of distros) {
				if (over.current) return;
				setWsl((s) => ({
					...s,
					looking,
					failed: s.failed.filter((d) => d !== looking),
				}));
				try {
					const changed = await pastSessionsLookInWsl(looking);
					setWsl((s) => ({ ...s, asleep: s.asleep.filter((d) => d !== looking) }));
					if (changed && !over.current) await read(true);
				} catch {
					setWsl((s) => ({ ...s, failed: [...s.failed, looking] }));
				}
			}
			setWsl((s) => ({ ...s, looking: null }));
		},
		[read]
	);

	useEffect(() => {
		over.current = false;
		void read(false);
		void pastSessionsWsl()
			.then(({ running, asleep }) => {
				setWsl((s) => ({ ...s, asleep }));
				return look(running);
			})
			// No WSL here, or it doesn't say.
			.catch(() => {});
		return () => {
			over.current = true;
			turn.current += 1;
		};
	}, [read, look]);

	return {
		...state,
		...wsl,
		wake: () => void look([...new Set([...wsl.asleep, ...wsl.failed])]),
		retry: () => void read(false),
	};
}
