// Leads to one setting: scrolls to it, puts focus on its control, and outlines
// it for a moment. Pages load their rows late, so it waits for the control.

const FOCUSABLE =
	'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function mark(el: HTMLElement) {
	el.scrollIntoView?.({ block: 'center' });
	el.setAttribute('data-marked', '');
	setTimeout(() => el.removeAttribute('data-marked'), 2500);
	const control = el.matches(FOCUSABLE) ? el : el.querySelector<HTMLElement>(FOCUSABLE);
	if (control) control.focus({ preventScroll: true });
	else {
		el.tabIndex = -1;
		el.focus({ preventScroll: true });
	}
}

/** Marks `anchor` inside `root` once it is there. Returns a cancel. */
export function markSetting(root: HTMLElement, anchor: string, waitMs = 8000): () => void {
	const find = () => root.querySelector<HTMLElement>(`[data-setting="${CSS.escape(anchor)}"]`);
	const now = find();
	if (now) {
		mark(now);
		return () => {};
	}
	const stop = () => {
		observer.disconnect();
		clearTimeout(timer);
	};
	const observer = new MutationObserver(() => {
		const el = find();
		if (!el) return;
		stop();
		mark(el);
	});
	observer.observe(root, { childList: true, subtree: true });
	const timer = setTimeout(stop, waitMs);
	return stop;
}
