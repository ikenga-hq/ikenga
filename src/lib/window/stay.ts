// This page is Ikenga; an address from outside opens in the browser. The desktop app's
// windows see to it too (`src-tauri/src/window/stay.rs`), but not every system tells
// them of a link before it is followed.

import { isExternalUrl, openExternalUrl } from '@/lib/transport/shims';

/** Files that are looked at come from the same place, for the frames they are shown in. */
const FILES = '/__viewer';

function elsewhere(href: string): boolean {
	const url = new URL(href, location.href);
	return url.origin !== location.origin || url.pathname.toLowerCase().startsWith(FILES);
}

/** An HTML or SVG link, or a part of a picture that is one. */
function hrefAt(target: EventTarget | null): string | null {
	const a = target instanceof Element ? target.closest('a, area') : null;
	if (!a) return null;
	// Meant for a new window, or to be saved: that leaves this page where it is.
	if (a.getAttribute('target') === '_blank' || a.hasAttribute('download')) return null;
	return a.getAttribute('href') ?? a.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
}

export function installStay(): () => void {
	const onClick = (e: MouseEvent) => {
		if (e.defaultPrevented || e.button > 1) return;
		const href = hrefAt(e.target);
		if (href === null) return;
		try {
			if (!elsewhere(href)) return;
			e.preventDefault();
			const url = new URL(href, location.href);
			if (isExternalUrl(url.href) && url.origin !== location.origin) {
				openExternalUrl(url.href).catch((err) => console.warn('[link] not opened', err));
			}
		} catch {
			// No address at all.
			e.preventDefault();
		}
	};
	const onSubmit = (e: SubmitEvent) => {
		if (e.defaultPrevented || !(e.target instanceof HTMLFormElement)) return;
		const by = e.submitter?.getAttribute('formaction');
		try {
			if (elsewhere(by ?? e.target.getAttribute('action') ?? '')) e.preventDefault();
		} catch {
			e.preventDefault();
		}
	};
	// Last of all, so whoever has a use for the click has had it.
	addEventListener('click', onClick);
	addEventListener('auxclick', onClick);
	addEventListener('submit', onSubmit);
	return () => {
		removeEventListener('click', onClick);
		removeEventListener('auxclick', onClick);
		removeEventListener('submit', onSubmit);
	};
}
