// Which text the studio's page shows. Typing on the page itself is there
// already; an edit made anywhere else (Code, Details, brought back) isn't.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TextDocument } from '@/viewer/editing/use-text-document';
import type { Unsaved } from '@/viewer/lib/unsaved-page';

/** Not at every keystroke: the page loads again. */
const QUIET_FOR_MS = 400;
const SAVED: Unsaved = { text: null };

export function usePageText(path: string, doc: TextDocument, typing: boolean) {
	const [shown, setShown] = useState<Unsaved & { path: string }>({ path, text: null });
	/** The file's text the page stands for; `null` before it is known. */
	const has = useRef<string | null>(null);
	/** It was typed on, so it isn't what was loaded. */
	const typedOn = useRef(false);
	const ready = doc.load.kind === 'ready';
	const { dirty, draft, base } = doc;

	const newest = useRef({ typing, draft });
	newest.current = { typing, draft };
	const now = useCallback(() => {
		if (newest.current.typing) return null;
		has.current = newest.current.draft;
		typedOn.current = false;
		return newest.current.draft;
	}, []);

	useEffect(() => {
		if (!ready) {
			has.current = null;
			typedOn.current = false;
			setShown((u) => (u.path === path && u.text === null ? u : { path, text: null }));
			return;
		}
		// Loading it would end the typing. What is typed is in the draft.
		if (typing) return;
		if (!dirty) {
			setShown((u) =>
				u.text !== null || (typedOn.current && has.current !== base) ? { path, text: null } : u
			);
			has.current = base;
			typedOn.current = false;
			return;
		}
		if (has.current === draft) return;
		const show = () => {
			has.current = draft;
			typedOn.current = false;
			setShown({ path, text: draft, now });
		};
		// Brought back: nothing is shown yet that a reload would disturb.
		if (has.current === null) return show();
		const wait = setTimeout(show, QUIET_FOR_MS);
		return () => clearTimeout(wait);
	}, [path, ready, typing, dirty, draft, base, now]);

	return {
		// Never another page's: the studio stays when a version is picked.
		unsaved: shown.path === path ? shown : SAVED,
		/** The page was typed on, and `text` is the file with that in it. */
		typed: useCallback((text: string) => {
			has.current = text;
			typedOn.current = true;
		}, []),
		/** The page is about to be put on screen anew. */
		anew: useCallback(() => {
			has.current = dirty ? draft : base;
			typedOn.current = false;
			setShown({ path, text: dirty ? draft : null, now });
		}, [path, dirty, draft, base, now]),
	};
}
