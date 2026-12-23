import { useEffect, useState } from 'react';
import { fsListenWatch, fsRead, fsUnwatch, fsWatch } from '@/lib/tauri-cmd';
import { errorText } from '@/lib/work-lists/words';
import { decodeForView } from '@/viewer/editing/text-document';

/** An agent saves many times in a row. */
const QUIET_FOR_MS = 1_000;

/** The file's text to look at, read again once it has changed and then been left
 *  alone for a moment. */
export function useFileText(path: string): { text: string | null; problem: string | null } {
	const [state, setState] = useState<{ path: string; text: string | null; problem: string | null }>(
		{ path, text: null, problem: null }
	);
	useEffect(() => {
		let on = true;
		let stop = () => {};
		let turn = 0;
		let quiet: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			const mine = ++turn;
			const next = await fsRead(path).then(
				(r) => ({ path, text: decodeForView(r.bytes), problem: null }),
				(e) => ({ path, text: null, problem: errorText(e) })
			);
			if (on && mine === turn) setState(next);
		};
		void read();
		void (async () => {
			try {
				const id = await fsWatch(path);
				const unlisten = await fsListenWatch(id, () => {
					clearTimeout(quiet);
					if (on) quiet = setTimeout(() => void read(), QUIET_FOR_MS);
				});
				stop = () => {
					unlisten();
					void fsUnwatch(id);
				};
				if (!on) stop();
			} catch {
				// It shows the text as first read, then.
			}
		})();
		return () => {
			on = false;
			clearTimeout(quiet);
			stop();
		};
	}, [path]);
	return state.path === path ? state : { text: null, problem: null };
}
