import { useEffect, useState } from 'react';
import { fsListenWatch, fsRead, fsUnwatch, fsWatch } from '@/lib/tauri-cmd';
import { errorText } from '@/lib/work-lists/words';
import { decodeForView } from '@/viewer/editing/text-document';

/** The file's text to look at, read again whenever it changes. */
export function useFileText(path: string): { text: string | null; problem: string | null } {
	const [state, setState] = useState<{ path: string; text: string | null; problem: string | null }>(
		{ path, text: null, problem: null }
	);
	useEffect(() => {
		let on = true;
		let stop = () => {};
		let turn = 0;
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
				const unlisten = await fsListenWatch(id, () => void read());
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
			stop();
		};
	}, [path]);
	return state.path === path ? state : { text: null, problem: null };
}
