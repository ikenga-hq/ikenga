// The numbers on the page: one beside each part that has an open comment.

import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import * as M from '@/lib/artifact/bridge-messages';
import { type NumberedComment, WHOLE_PAGE } from './comments';

const SIZE = 24;

interface Spot {
	x: number;
	y: number;
}

/** Comments on one part would sit on each other: each next one moves right. */
function spread(spots: ReadonlyMap<number, Spot>): Map<number, Spot> {
	const taken = new Set<string>();
	const out = new Map<number, Spot>();
	for (const [id, { x, y }] of spots) {
		let at = x;
		while (taken.has(`${Math.round(at)},${Math.round(y)}`)) at += SIZE + 2;
		taken.add(`${Math.round(at)},${Math.round(y)}`);
		out.set(id, { x: at, y });
	}
	return out;
}

export function CommentPins({
	comments,
	paneId,
	picked,
	onPick,
	onMissing,
}: {
	comments: readonly NumberedComment[];
	paneId: string;
	picked: number | null;
	onPick: (id: number) => void;
	/** The open comments whose part isn't on the page any more. */
	onMissing: (ids: number[]) => void;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [spots, setSpots] = useState<ReadonlyMap<number, Spot>>(new Map());
	const open = useMemo(
		() => comments.filter((c) => c.status !== 'resolved' && c.selector !== WHOLE_PAGE),
		[comments]
	);
	// The list is read again every few seconds; what is watched rarely changes.
	const watched = open.map((c) => `${c.id} ${c.selector}`).join('\n');
	const latest = useRef({ open, onMissing });
	latest.current = { open, onMissing };

	useEffect(() => {
		const root = document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`);
		if (!root || !watched) {
			setSpots(new Map());
			latest.current.onMissing([]);
			return;
		}
		const frame = () => root.querySelector('iframe');
		const tell = (msg: M.HostToChildMessage) =>
			frame()?.contentWindow?.postMessage(M.wrapHostMessage(msg), '*');
		const watch = () =>
			tell({ kind: 'watch-pins', selectors: latest.current.open.map((c) => c.selector) });

		const onMessage = (e: MessageEvent) => {
			const el = frame();
			if (!M.isIkengaHostMessage(e.data) || !el || e.source !== el.contentWindow) return;
			const m = (e.data as M.ChildMessageWrapper).data;
			// The page loaded, or loaded again: it knows nothing of these yet.
			if (m.kind === 'ready') watch();
			if (m.kind !== 'pin-update' || !box.current) return;
			const page = el.getBoundingClientRect();
			const mine = box.current.getBoundingClientRect();
			const next = new Map<number, Spot>();
			const missing: number[] = [];
			for (const c of latest.current.open) {
				const found = m.results.find((r) => r.selector === c.selector);
				if (!found) continue;
				if (!found.found || !found.rect) {
					missing.push(c.id);
					continue;
				}
				next.set(c.id, {
					x: Math.max(2, page.left - mine.left + found.rect.left - SIZE - 4),
					y: page.top - mine.top + found.rect.top,
				});
			}
			setSpots(spread(next));
			latest.current.onMissing(missing);
		};
		window.addEventListener('message', onMessage);
		watch();
		return () => {
			window.removeEventListener('message', onMessage);
			tell({ kind: 'unwatch-pins' });
		};
	}, [paneId, watched]);

	return (
		<div ref={box} className="pointer-events-none absolute inset-0 overflow-hidden">
			{open.map((c) => {
				const at = spots.get(c.id);
				return (
					at && (
						<button
							key={c.id}
							type="button"
							onClick={() => onPick(c.id)}
							aria-label={`Comment ${c.n}: ${c.text}`}
							title={c.text}
							className={cn(
								'pointer-events-auto absolute flex items-center justify-center rounded-full border-2 text-xs font-semibold shadow outline-none focus-visible:ring-2 focus-visible:ring-ring',
								picked === c.id
									? 'border-[var(--bg-base)] bg-foreground text-[var(--bg-base)]'
									: 'border-foreground bg-[var(--bg-base)] text-foreground'
							)}
							style={{ left: at.x, top: at.y, width: SIZE, height: SIZE }}
						>
							{c.n}
						</button>
					)
				);
			})}
		</div>
	);
}
