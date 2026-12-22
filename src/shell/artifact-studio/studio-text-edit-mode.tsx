// Text-edit mode overlay for the Studio's render panel.
//
// Twin of `studio-comment-mode.tsx` but instead of pinning the clicked
// element as a terminal chip, it flips the element to `contentEditable`,
// focuses it, and puts the new inner HTML into the studio's unsaved text as
// it is typed, so that leaving halfway keeps it. `Escape` puts the original
// markup back.
//
// The iframe is NOT same-origin. It is sandboxed without
// `allow-same-origin`, so its document has an opaque origin and
// `iframe.contentDocument` is null from here — the editable flip, the
// focus, and the commit all happen inside the frame and travel as
// `start-text-edit` / `text-edit-pick` / `text-edit-commit` over the
// postMessage bridge (`src/lib/artifact/bridge-messages.ts`).
//
// Where the text goes in the file is `place-text-edit.ts`'s business. A page a
// script drew, or one that changed since, has no place for it, and the parent
// is told instead (`onUnplaced`).

import { useEffect, useRef, useState } from 'react';
import * as M from '@/lib/artifact/bridge-messages';
import { wrapHostMessage } from '@/lib/artifact/bridge-messages';
import {
	continueEdit,
	type PlacedEdit,
	placeTextEdit,
	type UnplacedEdit,
} from '@/shell/artifact-studio/place-text-edit';

interface Rect {
	top: number;
	left: number;
	width: number;
	height: number;
}

interface StudioTextEditModeProps {
	paneId: string;
	/** The page's text with any unsaved edits. The loupe owns it, and saving. */
	source: string;
	onEdit: (nextSource: string) => void;
	/** Someone is typing in the page (or has stopped). */
	onTyping: (typing: boolean) => void;
	/** Edit `id` has no place in the file; null once it has, or when the person
	 *  takes it back. */
	onUnplaced: (id: string, edit: UnplacedEdit | null) => void;
}

export function StudioTextEditMode(props: StudioTextEditModeProps) {
	const { paneId } = props;
	const overlayRef = useRef<HTMLDivElement | null>(null);
	const [highlight, setHighlight] = useState<Rect | null>(null);
	// The handlers below always see the latest without being bound again on
	// every keystroke. `source` is moved on by hand after each edit: the next
	// one can arrive before React renders.
	const latest = useRef(props);
	latest.current = props;

	useEffect(() => {
		const root = document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`);
		if (!root) return;
		let cancelled = false;
		let iframe: HTMLIFrameElement | null = null;
		/** The element being edited: the text it had, and the page's text before
		 *  and after the edit so far. Each change is made to `before`, so what a
		 *  half-typed edit does to the markup never adds up. */
		let placed: {
			selector: string;
			html: string;
			at: PlacedEdit['at'];
			before: string;
			after: string;
		} | null = null;

		let original: { selector: string; html: string } | null = null;
		let id = '';

		const put = (selector: string, originalHtml: string, html: string) => {
			const { source, onUnplaced, onEdit } = latest.current;
			const mine = placed?.selector === selector ? placed : null;
			const undisturbed = mine !== null && source === mine.after;
			const before = undisturbed ? mine.before : source;
			const from = mine && !undisturbed ? mine.html : originalHtml;
			if (html === from) {
				onUnplaced(id, null);
				if (undisturbed) use(before);
				placed = null;
				return;
			}
			const typedOn = undisturbed ? continueEdit(before, mine.at, html) : null;
			const result: ReturnType<typeof placeTextEdit> =
				typedOn !== null && mine
					? { source: typedOn, html, at: mine.at }
					: placeTextEdit(before, selector, from, html);
			if ('why' in result) {
				onUnplaced(id, { id, html, why: result.why });
				return;
			}
			placed = { selector, html: result.html, at: result.at, before, after: result.source };
			onUnplaced(id, null);
			use(result.source);

			function use(next: string) {
				latest.current = { ...latest.current, source: next };
				onEdit(next);
			}
		};
		const stopTyping = () => {
			placed = null;
			setHighlight(null);
			latest.current.onTyping(false);
		};

		const postToChild = (msg: M.HostToChildMessage) => {
			const cw = iframe?.contentWindow;
			if (!cw) return;
			cw.postMessage(wrapHostMessage(msg), '*');
		};

		const tryAttach = () => {
			if (cancelled || iframe) return;
			const el = root.querySelector('iframe');
			if (!el) return;
			iframe = el;
			postToChild({ kind: 'start-text-edit' });
		};

		const onMessage = (e: MessageEvent) => {
			if (!M.isIkengaHostMessage(e.data)) return;
			// The page may be in a new frame since (another version was picked).
			iframe = root.querySelector('iframe') ?? iframe;
			if (e.source !== iframe?.contentWindow) return;
			const m = (e.data as M.ChildMessageWrapper).data;

			if (m.kind === 'hover') {
				if (!m.rect) {
					setHighlight(null);
					return;
				}
				if (!iframe || !overlayRef.current) return;
				const iframeRect = iframe.getBoundingClientRect();
				const overlayRect = overlayRef.current.getBoundingClientRect();
				setHighlight({
					top: m.rect.top + (iframeRect.top - overlayRect.top),
					left: m.rect.left + (iframeRect.left - overlayRect.left),
					width: m.rect.width,
					height: m.rect.height,
				});
			} else if (m.kind === 'text-edit-pick') {
				placed = null;
				id = `${m.selector} ${Date.now()}`;
				original = { selector: m.selector, html: m.originalHtml };
				latest.current.onTyping(true);
				if (!iframe || !overlayRef.current) return;
				const iframeRect = iframe.getBoundingClientRect();
				const overlayRect = overlayRef.current.getBoundingClientRect();
				setHighlight({
					top: m.rect.top + (iframeRect.top - overlayRect.top),
					left: m.rect.left + (iframeRect.left - overlayRect.left),
					width: m.rect.width,
					height: m.rect.height,
				});
			} else if (m.kind === 'text-edit-commit') {
				put(m.selector, m.originalHtml, m.innerHtml);
				stopTyping();
			} else if (m.kind === 'text-edit-change') {
				put(m.selector, m.originalHtml, m.innerHtml);
			} else if (m.kind === 'text-edit-cancel') {
				if (original?.selector === m.selector) put(m.selector, original.html, original.html);
				stopTyping();
			} else if (m.kind === 'ready') {
				// The page loaded again: what it was told before is gone.
				stopTyping();
				postToChild({ kind: 'start-text-edit' });
			}
		};

		tryAttach();
		const interval = window.setInterval(tryAttach, 100);
		const stop = window.setTimeout(() => window.clearInterval(interval), 2000);
		window.addEventListener('message', onMessage);

		return () => {
			cancelled = true;
			window.clearInterval(interval);
			window.clearTimeout(stop);
			window.removeEventListener('message', onMessage);
			postToChild({ kind: 'stop-text-edit' });
			latest.current.onTyping(false);
		};
	}, [paneId]);

	// Another screen size moves everything: the outline would be somewhere else.
	useEffect(() => {
		const el = overlayRef.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		const seen = new ResizeObserver(() => setHighlight(null));
		seen.observe(el);
		return () => seen.disconnect();
	}, []);

	return (
		<div ref={overlayRef} className="pointer-events-none absolute inset-0 z-10">
			{highlight && (
				<div
					className="absolute rounded-sm border-2 border-[var(--live-mark)] transition-all duration-75 motion-reduce:transition-none"
					style={{
						top: highlight.top,
						left: highlight.left,
						width: highlight.width,
						height: highlight.height,
					}}
				/>
			)}
		</div>
	);
}
