import { useEffect, useState } from 'react';
import { fsStat } from '@/lib/tauri-cmd';
import { sizeText } from '@/lib/work-lists/words';
import { CannotShow, FileProblem } from '../chrome/file-problem';
import { type FileProblem as Problem, problemOf } from '../lib/file-problem';
import { extname } from '../lib/path';

/** A kind of file nothing here can show. */
export function UnknownView({ path }: { path: string }) {
	const [size, setSize] = useState<number | null>(null);
	const [away, setAway] = useState<Problem | null>(null);

	// A stat, not a read: learning the size must not pull the whole file over
	// the wire (a .zip can be hundreds of MB).
	useEffect(() => {
		let on = true;
		setSize(null);
		setAway(null);
		fsStat(path).then(
			(s) => on && setSize(s.size),
			// Only decoration: the button still works. But a link to another computer,
			// a folder's too, isn't followed by any other way.
			(e) => {
				const p = problemOf(e);
				if (on && p.kind === 'link-away') setAway(p);
			}
		);
		return () => {
			on = false;
		};
	}, [path]);

	if (away) return <FileProblem path={path} problem={away} />;
	const ext = extname(path).slice(1);
	return (
		<CannotShow
			path={path}
			title={ext ? `Ikenga can’t show .${ext} files` : 'Ikenga can’t show this kind of file'}
			text={size === null ? null : `It is ${sizeText(size)}.`}
		/>
	);
}
