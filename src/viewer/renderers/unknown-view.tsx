import { useEffect, useState } from 'react';
import { fsStat } from '@/lib/tauri-cmd';
import { sizeText } from '@/lib/work-lists/words';
import { CannotShow } from '../chrome/file-problem';
import { extname } from '../lib/path';

/** A kind of file nothing here can show. */
export function UnknownView({ path }: { path: string }) {
	const [size, setSize] = useState<number | null>(null);

	// A stat, not a read: learning the size must not pull the whole file over
	// the wire (a .zip can be hundreds of MB).
	useEffect(() => {
		let on = true;
		setSize(null);
		fsStat(path).then(
			(s) => on && setSize(s.size),
			// Only decoration: the button still works.
			() => {}
		);
		return () => {
			on = false;
		};
	}, [path]);

	const ext = extname(path).slice(1);
	return (
		<CannotShow
			path={path}
			title={ext ? `Ikenga can’t show .${ext} files` : 'Ikenga can’t show this kind of file'}
			text={size === null ? null : `It is ${sizeText(size)}.`}
		/>
	);
}
