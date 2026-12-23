// A long list that keeps only what is near the screen in the page, follows
// its end while the reader is there, and never moves what they are reading
// when something above it changes. Rows can be any height and can change it.

import {
	type ReactNode,
	type Ref,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useReducer,
	useRef,
	useState,
} from 'react';

export interface Row {
	key: string;
	/** Which kind of thing it is, for its spacing. */
	kind: string;
	/** A guess at its height, until it has been drawn once. */
	guess: number;
}

export interface WindowListHandle {
	/** Go to the end and stay there. */
	toEnd(): void;
	/** Bring a row to the top (or just into view), then call `then` with it. */
	toRow(key: string, then?: (el: HTMLElement) => void): void;
	/** Stop following the end. */
	hold(): void;
	/** Where the row is now: above, on or below the screen. */
	where(key: string): 'above' | 'here' | 'below' | null;
	focus(): void;
	/** The nearest of `keys` before or after what is at the top. */
	next(keys: string[], step: 1 | -1): string | null;
}

/** Pixels kept beyond the screen, each way. */
const BEYOND = 900;
/** With fewer rows than this, all of them stay, so the browser's own search
 *  and text selection reach everything. */
const KEEP_ALL = 80;
/** Ask for more rows this far from the top, or from an end that isn't one. */
const NEAR_TOP = 1200;

/** Where someone was reading: a row, and how far into it the screen started.
 *  `null` is the end. */
export interface ReadingPlace {
	at: { key: string; into: number } | null;
	/** The last `aim` that was reached, so a list built anew doesn't go back. */
	aimed?: number;
}

interface Props<R extends Row> {
	rows: R[];
	render: (row: R) => ReactNode;
	/** Read out as the name of the list. */
	label: string;
	handle: Ref<WindowListHandle>;
	onNearTop?: () => void;
	/** Whether the end is followed, each time that changes or rows move. */
	onPlace?: (atEnd: boolean) => void;
	/** Start where this says, and keep it up to date: the workspace builds a
	 *  pane anew when the panes around it change. */
	place?: ReadingPlace;
	/** Go to this row, once for each `n`; `onAim` gets it when it is there. */
	aim?: { key: string; n: number } | null;
	onAim?: (el: HTMLElement) => void;
	/** There is more after the last row: its end is not a place to stay at.
	 *  Called when the reader comes near it. */
	onNearEnd?: () => void;
}

export function WindowList<R extends Row>({
	rows,
	render,
	label,
	handle,
	onNearTop,
	onPlace,
	place,
	aim,
	onAim,
	onNearEnd,
}: Props<R>) {
	const [, redraw] = useReducer((n: number) => n + 1, 0);
	const heights = useRef(new Map<string, number>());
	const els = useRef(new Map<string, HTMLElement>());
	/** Where each drawn row was, in the content, after the last layout. */
	const tops = useRef(new Map<string, number>());
	const [back] = useState(() =>
		place?.at && rows.some((r) => r.key === place.at?.key) ? place.at : null
	);
	const follow = useRef(back === null);
	const lastTop = useRef(0);
	const view = useRef(800);
	const scroller = useRef<HTMLDivElement>(null);
	const flow = useRef<HTMLDivElement>(null);
	const range = useRef({ start: 0, end: 0 });
	/** What the reader is looking at: the first row on screen, and how far
	 *  into it the screen starts. */
	const reading = useRef<{ keys: string[]; into: number } | null>(null);
	const target = useRef<{
		key: string;
		into?: number;
		then?: (el: HTMLElement) => void;
	} | null>(back);
	const focused = useRef(false);
	const latest = useRef({ rows, onNearTop, onPlace, place, onAim, onNearEnd });
	latest.current = { rows, onNearTop, onPlace, place, onAim, onNearEnd };
	const aimed = useRef(place?.aimed ?? 0);
	if (aim && aim.n > aimed.current) {
		// Before the rows are chosen, so the first ones drawn are around it.
		aimed.current = aim.n;
		if (place) place.aimed = aim.n;
		follow.current = false;
		const then = (el: HTMLElement) => latest.current.onAim?.(el);
		target.current = { key: aim.key, then };
	}
	if (onNearEnd) follow.current = false;

	// ── which rows to draw ───────────────────────────────────────────────
	const offsets = new Float64Array(rows.length + 1);
	for (let i = 0; i < rows.length; i++) {
		offsets[i + 1] = offsets[i] + (heights.current.get(rows[i].key) ?? rows[i].guess);
	}
	const total = offsets[rows.length];

	const pick = (): { start: number; end: number } => {
		if (rows.length <= KEEP_ALL) return { start: 0, end: rows.length };
		let from: number;
		const goal = target.current && rows.findIndex((r) => r.key === target.current!.key);
		if (goal !== null && goal >= 0) from = offsets[goal];
		else if (follow.current) from = Math.max(0, total - view.current);
		else {
			from = lastTop.current;
			const at = reading.current;
			if (at) {
				// Rows may have been added above, so places are found by row.
				for (const [n, key] of at.keys.entries()) {
					const i = rows.findIndex((r) => r.key === key);
					if (i < 0) continue;
					from = offsets[i] + (n === 0 ? at.into : 0);
					break;
				}
			}
		}
		const first = from - BEYOND;
		const last = from + view.current + BEYOND;
		let start = 0;
		let hi = rows.length;
		while (start < hi) {
			const mid = (start + hi) >> 1;
			if (offsets[mid + 1] < first) start = mid + 1;
			else hi = mid;
		}
		let end = start;
		while (end < rows.length && offsets[end] < last) end++;
		return { start, end };
	};
	const { start, end } = pick();
	range.current = { start, end };

	// ── after each layout ────────────────────────────────────────────────
	// biome-ignore lint/correctness/useExhaustiveDependencies: `note` and `check` only read refs.
	const settle = useCallback(() => {
		const box = scroller.current;
		const inner = flow.current;
		if (!box || !inner) return;
		const { rows } = latest.current;
		view.current = box.clientHeight || view.current;
		const top = box.scrollTop;
		const was = tops.current;
		const now = new Map<string, number>();
		const { start, end } = range.current;
		let changed = false;
		let shift: number | null = null;
		for (let i = start; i < end; i++) {
			const { key } = rows[i] ?? {};
			const el = key && els.current.get(key);
			if (!el) continue;
			const y = el.offsetTop;
			const h = el.offsetHeight;
			now.set(key, y);
			const known = heights.current.get(key);
			if (known === undefined || Math.abs(known - h) >= 1) {
				heights.current.set(key, h);
				changed = true;
			}
			// The first row that is on screen, by where it was before.
			const before = was.get(key);
			if (shift === null && before !== undefined && before + (known ?? h) > top) {
				shift = y - before;
			}
		}
		tops.current = now;
		const goal = target.current;
		if (goal) {
			const el = els.current.get(goal.key);
			if (el) {
				target.current = null;
				box.scrollTop = Math.max(0, el.offsetTop + (goal.into ?? -12));
				goal.then?.(el);
			} else if (!rows.some((r) => r.key === goal.key)) target.current = null;
		} else if (follow.current) {
			const bottom = box.scrollHeight - box.clientHeight;
			if (Math.abs(bottom - top) >= 1) box.scrollTop = bottom;
		} else if (shift) {
			box.scrollTop = top + shift;
		}
		lastTop.current = box.scrollTop;
		// Everything fits, or what was open above the end closed again.
		const left = box.scrollHeight - box.clientHeight - box.scrollTop;
		const { onNearEnd } = latest.current;
		if (left <= 2 && !onNearEnd) follow.current = true;
		note();
		if (focused.current && document.activeElement === document.body) {
			// The row that had the focus left the page: keep the keyboard here.
			box.focus({ preventScroll: true });
		}
		if (changed) check();
		if (box.scrollTop < NEAR_TOP) latest.current.onNearTop?.();
		if (left < NEAR_TOP) onNearEnd?.();
		latest.current.onPlace?.(follow.current);
	}, []);

	/** Remember what is being read. */
	const note = () => {
		const top = lastTop.current;
		const keys: string[] = [];
		let into = 0;
		for (const [key, y] of tops.current) {
			if (y + (heights.current.get(key) ?? 0) <= top) continue;
			if (!keys.length) {
				// The first drawn row starts below the screen: a jump went past them.
				if (y > top + view.current) break;
				into = top - y;
			}
			keys.push(key);
			if (keys.length === 8) break;
		}
		// None is on screen after a long jump: the scroll position says more.
		reading.current = keys.length ? { keys, into } : null;
		// Kept as it changes: the list that takes over is drawn before this one goes.
		const { place } = latest.current;
		if (place) place.at = !follow.current && keys.length ? { key: keys[0], into } : null;
	};

	/** Draw again if the screen is about to run out of rows. */
	const check = () => {
		const { rows } = latest.current;
		const { start, end } = range.current;
		const top = lastTop.current;
		const drawn = [...tops.current];
		if (!drawn.length) return;
		const first = drawn[0][1];
		const [lastKey, lastY] = drawn[drawn.length - 1];
		const bottom = lastY + (heights.current.get(lastKey) ?? 0);
		const spare = BEYOND / 2;
		if (
			(start > 0 && top - first < spare) ||
			(end < rows.length && bottom - (top + view.current) < spare)
		) {
			redraw();
		}
	};

	useLayoutEffect(settle);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `note` and `check` only read refs.
	useLayoutEffect(() => {
		const box = scroller.current;
		const inner = flow.current;
		if (!box || !inner) return;
		let width = inner.clientWidth;
		const watch = new ResizeObserver(() => {
			if (inner.clientWidth !== width) {
				// Text wraps differently now, so old heights say nothing.
				width = inner.clientWidth;
				const drawn = new Map(
					[...tops.current.keys()].map((k) => [k, heights.current.get(k) ?? 0])
				);
				heights.current = drawn;
				redraw();
				return;
			}
			settle();
		});
		watch.observe(box);
		watch.observe(inner);

		const stop = () => {
			if (!follow.current || box.scrollHeight <= box.clientHeight + 1) return;
			follow.current = false;
			note();
			latest.current.onPlace?.(false);
		};
		// Before the scroll itself happens, or the next piece of text would pull
		// the reader back.
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0) stop();
		};
		let finger = 0;
		const onTouch = (e: TouchEvent) => {
			finger = e.touches[0]?.clientY ?? 0;
		};
		const onMove = (e: TouchEvent) => {
			if ((e.touches[0]?.clientY ?? 0) > finger + 2) stop();
		};
		const onScroll = () => {
			const top = box.scrollTop;
			const left = box.scrollHeight - box.clientHeight - top;
			const up = top < lastTop.current - 1;
			const was = follow.current;
			// When the box above the composer changes size, the browser can move
			// the text up before `settle` hears of it. Nobody scrolled then.
			const resized = box.clientHeight !== view.current;
			const { onNearEnd } = latest.current;
			if (onNearEnd) follow.current = false;
			else if (left <= 2) follow.current = true;
			else if (up && !resized) follow.current = false;
			else if (left < 40 && top > lastTop.current) follow.current = true;
			lastTop.current = top;
			note();
			check();
			if (top < NEAR_TOP) latest.current.onNearTop?.();
			if (left < NEAR_TOP) onNearEnd?.();
			if (was !== follow.current || !follow.current) latest.current.onPlace?.(follow.current);
		};
		const onFocus = () => {
			focused.current = true;
		};
		const onBlur = (e: FocusEvent) => {
			// A row that is removed gives no `relatedTarget` either; `settle`
			// looks at where the focus went.
			if (e.relatedTarget && !box.contains(e.relatedTarget as Node)) focused.current = false;
		};
		const onPointer = (e: PointerEvent) => {
			if (!box.contains(e.target as Node)) focused.current = false;
		};
		const quiet = { passive: true } as const;
		box.addEventListener('wheel', onWheel, quiet);
		box.addEventListener('touchstart', onTouch, quiet);
		box.addEventListener('touchmove', onMove, quiet);
		box.addEventListener('scroll', onScroll, quiet);
		box.addEventListener('focusin', onFocus);
		box.addEventListener('focusout', onBlur);
		document.addEventListener('pointerdown', onPointer, quiet);
		return () => {
			watch.disconnect();
			box.removeEventListener('wheel', onWheel);
			box.removeEventListener('touchstart', onTouch);
			box.removeEventListener('touchmove', onMove);
			box.removeEventListener('scroll', onScroll);
			box.removeEventListener('focusin', onFocus);
			box.removeEventListener('focusout', onBlur);
			document.removeEventListener('pointerdown', onPointer);
		};
	}, [settle]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `note` only reads refs.
	useImperativeHandle(handle, () => {
		const placeOf = (key: string): number | null => {
			const y = tops.current.get(key);
			if (y !== undefined) return y;
			const { rows } = latest.current;
			let at = 0;
			for (const r of rows) {
				if (r.key === key) return at;
				at += heights.current.get(r.key) ?? r.guess;
			}
			return null;
		};
		return {
			toEnd() {
				follow.current = true;
				redraw();
			},
			toRow(key, then) {
				follow.current = false;
				target.current = { key, then };
				redraw();
			},
			hold() {
				follow.current = false;
				note();
			},
			focus: () => scroller.current?.focus({ preventScroll: true }),
			where(key) {
				const y = placeOf(key);
				if (y === null) return null;
				const h = heights.current.get(key) ?? 0;
				if (y + h <= lastTop.current) return 'above';
				return y > lastTop.current + view.current - 60 ? 'below' : 'here';
			},
			next(keys, step) {
				const top = lastTop.current + 12;
				const placed = keys.map((key) => ({ key, y: placeOf(key) ?? 0 }));
				const found =
					step > 0 ? placed.find((p) => p.y > top + 4) : placed.findLast((p) => p.y < top - 4);
				return found?.key ?? null;
			},
		};
	}, []);

	return (
		<div
			ref={scroller}
			className="tl-scroll"
			role="log"
			aria-live="off"
			aria-label={label}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it.
			tabIndex={0}
		>
			<div className="tl-flow" ref={flow}>
				<div aria-hidden style={{ height: offsets[start] }} />
				{rows.slice(start, end).map((row) => (
					<div
						key={row.key}
						className="tl-row"
						data-kind={row.kind}
						ref={(el) => {
							if (el) els.current.set(row.key, el);
							else els.current.delete(row.key);
						}}
					>
						{render(row)}
					</div>
				))}
				<div aria-hidden style={{ height: total - offsets[end] }} />
			</div>
		</div>
	);
}
