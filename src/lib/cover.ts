// A screen that takes over the whole window: the app lock, signing in, and the
// end of access to a shared project. While it is up, nothing else in the window
// can be read, clicked or reached, by a screen reader either.
//
// Each cover renders into a container of its own on <body>. The one with the
// highest level is on top, and everything else on <body> is `inert`: the app,
// open dialogs, menus and messages, whether they were there already or arrive
// later. Each gets back exactly what it had.

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

export const COVER = { page: 1, lock: 2 } as const;

const covers = new Map<HTMLElement, number>();
const hidden = new Set<Element>();
let observer: MutationObserver | null = null;

function topCover(): HTMLElement | null {
	let top: HTMLElement | null = null;
	for (const [el, level] of covers) if (!top || level >= (covers.get(top) ?? 0)) top = el;
	return top;
}

function apply(): void {
	const top = topCover();
	for (const el of [...hidden]) {
		if (el !== top && top && el.isConnected) continue;
		el.removeAttribute('inert');
		hidden.delete(el);
	}
	if (!top) return;
	for (const el of document.body.children) {
		if (el === top || hidden.has(el) || el.hasAttribute('inert')) continue;
		el.setAttribute('inert', '');
		hidden.add(el);
	}
}

/** What is underneath closes on a click or a focus outside it. The cover's own
 *  aren't those, so it stays as it was left. */
const KEPT_IN = ['pointerdown', 'mousedown', 'touchstart', 'click', 'focusin'] as const;

/** The container of a cover, on <body> for as long as the component lives.
 *  `mark` is an attribute to find it by. */
export function useCoverContainer(level: number, mark: `data-${string}`): HTMLElement | null {
	const [container, setContainer] = useState<HTMLElement | null>(null);
	useLayoutEffect(() => {
		const el = document.createElement('div');
		el.setAttribute(mark, '');
		document.body.appendChild(el);
		const keep = (e: Event) => e.stopPropagation();
		for (const type of KEPT_IN) el.addEventListener(type, keep);
		covers.set(el, level);
		observer ??= new MutationObserver(apply);
		observer.observe(document.body, { childList: true });
		apply();
		setContainer(el);
		return () => {
			covers.delete(el);
			if (covers.size === 0) observer?.disconnect();
			apply();
			el.remove();
		};
	}, [level, mark]);
	return container;
}

/**
 * Keep focus and keys on a cover without ever asking the OS for focus.
 *
 * - `first` is focused when the cover comes up, and when the window gets focus
 *   back by itself (`window` `focus`). The OS decides when that happens, which
 *   is what lets a Windows Hello / Touch ID / password-manager prompt keep focus
 *   while it's up. `always` moves it there even from another field of the cover.
 * - Focus taken by something outside the cover comes back.
 * - Escape goes to `onEscape` and no further: a dialog underneath would close.
 * - Keys aimed outside the cover are dropped. Keys inside it stop at
 *   <document>, so the window-level key dispatcher (⌘K, pane keys, …) never
 *   sees them.
 */
export function useCoverFocus(
	container: HTMLElement | null,
	first: RefObject<HTMLElement | null>,
	{ always = false, onEscape }: { always?: boolean; onEscape?: () => void } = {}
): void {
	const escapeRef = useRef(onEscape);
	escapeRef.current = onEscape;
	useEffect(() => {
		if (!container) return;
		const onTop = () => topCover() === container;
		const inside = (node: EventTarget | null) =>
			node instanceof Node && node !== container && container.contains(node);
		const focusFirst = () => {
			const el = first.current;
			if (el && !(el as HTMLInputElement).disabled) el.focus({ preventScroll: true });
			else container.querySelector<HTMLElement>('input, button:not([disabled])')?.focus();
		};

		const raf = requestAnimationFrame(() => {
			if (onTop() && (always || !inside(document.activeElement))) focusFirst();
		});
		const onWindowFocus = () => {
			if (onTop() && (always || !inside(document.activeElement))) focusFirst();
		};
		const onFocusIn = (e: FocusEvent) => {
			if (onTop() && !inside(e.target)) focusFirst();
		};
		const onKeyCapture = (e: KeyboardEvent) => {
			if (!onTop()) return;
			if (inside(e.target)) {
				if (e.key === 'Escape') {
					e.preventDefault();
					e.stopImmediatePropagation();
					escapeRef.current?.();
				}
				return;
			}
			// From here, Tab goes to the first field; every other key is lost.
			e.preventDefault();
			e.stopImmediatePropagation();
			focusFirst();
		};
		const onKeyBubble = (e: KeyboardEvent) => {
			if (inside(e.target)) e.stopPropagation();
		};

		window.addEventListener('focus', onWindowFocus);
		document.addEventListener('focusin', onFocusIn, true);
		window.addEventListener('keydown', onKeyCapture, true);
		document.addEventListener('keydown', onKeyBubble);
		return () => {
			cancelAnimationFrame(raf);
			window.removeEventListener('focus', onWindowFocus);
			document.removeEventListener('focusin', onFocusIn, true);
			window.removeEventListener('keydown', onKeyCapture, true);
			document.removeEventListener('keydown', onKeyBubble);
		};
	}, [container, first, always]);
}
