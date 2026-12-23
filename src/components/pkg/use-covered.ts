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
		let timer: ReturnType<typeof setInterval> | null = null;
		const look = () => {
			setCovered(ref.current ? isCovered(ref.current) : false);
			// They are placed only after they are added, and may move or grow.
			const any = document.querySelector(OVER) !== null;
			if (any && timer === null) timer = setInterval(look, 100);
			if (!any && timer !== null) {
				clearInterval(timer);
				timer = null;
			}
		};
		// All of them are added to the end of the page.
		const added = new MutationObserver(look);
		added.observe(document.body, { childList: true });
		look();
		return () => {
			added.disconnect();
			if (timer !== null) clearInterval(timer);
		};
	}, [ref]);
	return covered;
}
