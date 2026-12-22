// Buttons only a person may press: the ones that end an agent, or throw away
// work that can't be brought back. An agent can click in the app over the
// bridge (`iyke click`), and a package's script can as well. On a button with
// `personOnly` such a click does nothing.
//
// One listener, ahead of every handler, so a button only has to say so:
//   <button {...personOnly} onClick={endIt}>

export const personOnly = { 'data-person-only': '' } as const;

export const isPersonOnly = (el: Element): boolean => el.closest('[data-person-only]') !== null;

/** Inside a real key press or pointer: menus turn those into a click of their
 *  own, which the browser marks as a script's. */
let real = false;

export function installPersonOnly(win: Window = window): () => void {
	const began = (e: Event) => {
		if (!e.isTrusted || real) return;
		real = true;
		setTimeout(() => {
			real = false;
		}, 0);
	};
	const click = (e: Event) => {
		if (e.isTrusted || real || !(e.target instanceof Element) || !isPersonOnly(e.target)) return;
		e.preventDefault();
		e.stopImmediatePropagation();
	};
	const starts = ['keydown', 'keyup', 'pointerdown', 'pointerup'];
	for (const t of starts) win.addEventListener(t, began, true);
	win.addEventListener('click', click, true);
	return () => {
		for (const t of starts) win.removeEventListener(t, began, true);
		win.removeEventListener('click', click, true);
	};
}
