// A page with text that isn't saved yet, for the frame that shows the saved one.
// The host keeps the text in memory at an address of its own, and lets go of it
// unless this asks for it to stay (`viewer_draft`).

import { useCallback, useEffect, useRef, useState } from 'react';
import { viewerDraft, viewerStop } from '@/lib/tauri-cmd';
import { errorText } from '@/lib/work-lists/words';
import { encodeUrlPath } from './path';
import { mountRoot } from './viewer-root';

/** What to show: `null` is the saved page. A new object asks for it (again),
 *  also when the text is the same. */
export interface Unsaved {
	text: string | null;
	/** Asked when the page has to be made anew: the text by now, with what was
	 *  typed on the page itself. `null`: not at this moment. */
	now?: () => string | null;
}

/** The host lets go after 90 s. */
const STAY_EVERY_MS = 30_000;
/** A save is reported a moment after it is made: one reload does for both. */
const LET_GO_AFTER_MS = 500;

export interface UnsavedPage {
	/** Its address, relative to the viewer. `null`: the saved page is shown. */
	url: string | null;
	/** Goes up each time what is at `url` has changed. */
	loads: number;
	/** Why the unsaved text isn't on the page. */
	problem: string | null;
	/** Unsaved text is, or is about to be, on the page. */
	active: () => boolean;
	/** Load it again: something the page uses has changed. */
	again: () => void;
}

export function useUnsavedPage(path: string, unsaved: Unsaved | null | undefined): UnsavedPage {
	const [shown, setShown] = useState<{ path: string; url: string | null; loads: number }>({
		path,
		url: null,
		loads: 0,
	});
	const [problem, setProblem] = useState<string | null>(null);
	const has = (unsaved?.text ?? null) !== null;
	const latest = useRef(unsaved);
	latest.current = unsaved;
	const live = useRef<{ push: (text: string) => void; text: string | null } | null>(null);

	useEffect(() => {
		if (!has) return;
		let on = true;
		let open: { token: string; root: string } | null = null;
		let turn = 0;
		// One after the other: the last text typed is the one that stays.
		let queue: Promise<unknown> = Promise.resolve();
		const stop = (token: string) => void viewerStop(token).catch(() => {});

		const show = async (text: string, mine: number) => {
			if (!on || mine !== turn) return;
			try {
				const { handle, file, root } = await mountRoot(path, text, async (root) => {
					if (open?.root === root) {
						const same = await viewerDraft(root, path, { token: open.token, text }).catch(
							() => null
						);
						if (same) return same;
					}
					return viewerDraft(root, path, { text });
				});
				if (open && open.token !== handle.token) stop(open.token);
				open = { token: handle.token, root };
				if (!on) return stop(handle.token);
				const url = `${handle.url}${encodeUrlPath(file)}`;
				setProblem(null);
				setShown((s) => ({ path, url, loads: s.loads + 1 }));
			} catch (e) {
				if (on) setProblem(errorText(e));
			}
		};
		const me = {
			text: null as string | null,
			push: (text: string) => {
				me.text = text;
				const mine = ++turn;
				queue = queue.then(() => show(text, mine));
			},
		};
		live.current = me;
		let ended = false;
		const stay = async () => {
			if (!on) return;
			if (open && !ended) {
				const { root, token } = open;
				await viewerDraft(root, path, { token }).catch(() => {
					ended = true;
				});
			}
			// The computer slept, or the tab was in the background for long. What was
			// loaded is still on screen; a new one is made once somebody looks.
			if (!on || !ended || document.hidden) return;
			const now = latest.current?.now;
			const text = now ? now() : me.text;
			if (text === null) return;
			open = null;
			ended = false;
			me.push(text);
			// Not made: the next turn tries again.
			void queue.then(() => {
				if (!open) ended = true;
			});
		};
		const ask = () => {
			queue = queue.then(stay);
		};
		const timer = setInterval(ask, STAY_EVERY_MS);
		const seen = () => {
			if (!document.hidden) ask();
		};
		document.addEventListener('visibilitychange', seen);

		return () => {
			on = false;
			live.current = null;
			clearInterval(timer);
			document.removeEventListener('visibilitychange', seen);
			setProblem(null);
			setTimeout(() => {
				if (open) stop(open.token);
				open = null;
				// Unless there is new unsaved text by now.
				if (!live.current) setShown((s) => (s.url === null ? s : { ...s, url: null }));
			}, LET_GO_AFTER_MS);
		};
	}, [path, has]);

	useEffect(() => {
		if (unsaved?.text != null) live.current?.push(unsaved.text);
	}, [unsaved]);

	// Not the page that was here before this one.
	const at = shown.path === path ? shown.url : null;
	const url = useRef(at);
	url.current = at;
	const active = useCallback(() => live.current !== null || url.current !== null, []);
	const again = useCallback(() => {
		const me = live.current;
		if (me?.text != null) me.push(me.text);
	}, []);
	return { url: at, loads: shown.loads, problem, active, again };
}
