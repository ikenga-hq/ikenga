// Comment-mode overlay for the Studio's render panel.
//
// While Comment is on, this asks the page's script to report what is under the
// pointer and what is clicked (`start-comment`), draws the outline, and hands
// the clicked part to `CommentCard`. The page is sandboxed without
// `allow-same-origin`, so nothing here reaches into it.

import { useEffect, useRef, useState } from 'react';
import * as M from '@/lib/artifact/bridge-messages';
import { wrapHostMessage } from '@/lib/artifact/bridge-messages';
import type { PickResult } from '@/shell/artifact-studio/pick-result';

interface StudioCommentModeProps {
	paneId: string;
	/** `at`: where it was clicked, on the screen. */
	onPick: (result: PickResult, at: { x: number; y: number }) => void;
}

interface Rect {
	top: number;
	left: number;
	width: number;
	height: number;
}

export function StudioCommentMode({ paneId, onPick }: StudioCommentModeProps) {
	const overlayRef = useRef<HTMLDivElement | null>(null);
	const [highlight, setHighlight] = useState<Rect | null>(null);
	const latest = useRef(onPick);
	latest.current = onPick;

	useEffect(() => {
		const root = document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`);
		if (!root) return;

		let cancelled = false;
		let iframe: HTMLIFrameElement | null = null;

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
			postToChild({ kind: 'start-comment' });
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
			} else if (m.kind === 'comment-pick') {
				const p = m.payload;
				const page = iframe?.getBoundingClientRect();
				const at = { x: (page?.left ?? 0) + p.clientX, y: (page?.top ?? 0) + p.clientY };
				latest.current(
					{
						selector: p.selector,
						positionX: p.positionX,
						positionY: p.positionY,
						screenshotBase64: p.screenshotBase64,
						screenshotWidth: p.screenshotWidth,
						screenshotHeight: p.screenshotHeight,
						elementLabel: p.elementLabel,
					},
					at
				);
			} else if (m.kind === 'ready') {
				// The page loaded again and has forgotten.
				setHighlight(null);
				postToChild({ kind: 'start-comment' });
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
			postToChild({ kind: 'stop-comment' });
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
					className="absolute rounded-sm border-2 border-[var(--achievement-mark)] transition-all duration-75 motion-reduce:transition-none"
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
