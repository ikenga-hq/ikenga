// A package's web page is drawn by the system, above everything of ours. A menu
// or dialog that opens over it is there, but can't be seen or clicked. So its
// host moves it aside while one does.

import { type RefObject, useEffect, useState } from 'react';

/** What opens above the panes. Not the hints: one passing over a button would
 *  make the page flicker. */
const OVER =
	'[data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

export function isCovered(el: Element): boolean {
	const page = el.getBoundingClientRect();
	return [...document.querySelectorAll(OVER)].some((o) => {
		if (o.contains(el) || o.querySelector('[role="tooltip"]')) return false;
		const r = o.getBoundingClientRect();
		return (
			r.width > 0 &&
			r.height > 0 &&
			r.left < page.right &&
			r.right > page.left &&
			r.top < page.bottom &&
			r.bottom > page.top
		);
	});
}

/** Whether something of Ikenga's lies over `ref`. */
export function useCovered(ref: RefObject<Element | null>): boolean {
	const [covered, setCovered] = useState(false);
	useEffect(() => {
		const look = () => setCovered(ref.current ? isCovered(ref.current) : false);
		// They are placed a moment after they are added. No standing timer: some
		// lists that match are always there.
		const timers = new Map<number, ReturnType<typeof setTimeout>>();
		const lookSoon = () => {
			for (const ms of [0, 100, 300]) {
				if (timers.has(ms)) continue;
				timers.set(
					ms,
					setTimeout(() => {
						timers.delete(ms);
						look();
					}, ms)
				);
			}
		};
		const changed = new MutationObserver(lookSoon);
		changed.observe(document.body, { childList: true, subtree: true });
		window.addEventListener('resize', lookSoon);
		look();
		return () => {
			changed.disconnect();
			window.removeEventListener('resize', lookSoon);
			for (const t of timers.values()) clearTimeout(t);
		};
	}, [ref]);
	return covered;
}
