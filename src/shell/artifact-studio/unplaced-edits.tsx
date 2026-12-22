// Text typed on the page that has no place in the file. It is kept, through a
// restart too, and shown until the person has copied it or lets it go.

import { useCallback, useState } from 'react';
import { copyText } from '@/lib/clipboard';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { StudioNotice } from './studio-notice';
import type { UnplacedEdit } from './place-text-edit';

export function useUnplacedEdits(path: string) {
	const key = `unplaced.${path}`;
	const read = () => {
		const kept = keptText<UnplacedEdit[]>(key);
		return Array.isArray(kept) ? kept : [];
	};
	const [state, setState] = useState(() => ({ key, edits: read() }));
	// Another page in the same studio has its own.
	const edits = state.key === key ? state.edits : read();
	if (state.key !== key) setState({ key, edits });
	const set = useCallback(
		(id: string, edit: UnplacedEdit | null) =>
			setState((s) => {
				if (s.key !== key || (!edit && !s.edits.some((e) => e.id === id))) return s;
				const rest = s.edits.filter((e) => e.id !== id);
				const next = edit ? [...rest, edit] : rest;
				if (next.length > 0) keepText(key, next);
				else forgetText(key);
				return { key, edits: next };
			}),
		[key]
	);
	return { edits, set };
}

const textOf = (html: string) =>
	new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim() ?? '';

const WHY = {
	missing: 'The file has no such part: a script may draw it.',
	different: 'The file has something else there: a script may fill it in, or it changed.',
} as const;

export function UnplacedEdits({
	edits,
	onDismiss,
}: {
	edits: readonly UnplacedEdit[];
	onDismiss: (id: string) => void;
}) {
	return edits.map((e) => (
		<StudioNotice
			key={e.id}
			state="studio-unplaced"
			actions={[
				{ label: 'Copy text', run: () => void copyText(textOf(e.html)) },
				// The words go with it.
				{ label: 'Dismiss', run: () => onDismiss(e.id), personOnly: true },
			]}
		>
			An edit couldn’t be put in the file, so it won’t be saved. {WHY[e.why]} You wrote: “
			{textOf(e.html)}”
		</StudioNotice>
	));
}
