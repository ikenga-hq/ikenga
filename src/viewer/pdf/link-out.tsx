// Links in a PDF: they say where they lead, and open in the browser when asked.

import { useEffect, useRef } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { toast } from '@/lib/toast';
import { openExternalUrl } from '@/lib/transport/shims';

/** For pdf.js: a link has its address to show, not to go to. Others than web and mail
 *  addresses stay words. */
export function addLinkAttributes(a: HTMLAnchorElement, url: string): void {
	if (!/^(https?|mailto):/i.test(url)) return;
	a.dataset.url = url;
	a.title = url;
	a.tabIndex = 0;
	a.setAttribute('role', 'link');
	a.setAttribute('aria-label', url);
	a.style.cursor = 'pointer';
}

/** The link a click or a key was on. */
export function linkAt(target: EventTarget): HTMLElement | null {
	return target instanceof Element ? target.closest<HTMLElement>('a[data-url]') : null;
}

/** What stands behind a link, before it is followed. */
export function LinkOut({ url, onDone }: { url: string; onDone: () => void }) {
	const open = useRef<HTMLButtonElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: each link asks anew
	useEffect(() => open.current?.focus(), [url]);
	const { protocol, host, pathname } = new URL(url);
	const mail = protocol === 'mailto:';
	return (
		<section
			aria-label="Link in this file"
			data-state="link-out"
			onKeyDown={(e) => {
				if (e.key !== 'Escape') return;
				e.stopPropagation();
				onDone();
			}}
			className="flex shrink-0 flex-col gap-2 border-t border-border bg-[var(--bg-surface)] px-3 py-2.5 text-[13px]"
		>
			<p>
				{mail ? 'This link writes an e-mail to ' : 'This link goes to '}
				<strong className="break-all font-medium">{mail ? decode(pathname) : host}</strong>
			</p>
			<p className="max-h-20 overflow-auto break-all text-xs text-muted-foreground">{url}</p>
			<div className="flex flex-wrap items-center gap-2">
				<PanelButton
					ref={open}
					kind="outline"
					onClick={() => {
						onDone();
						openExternalUrl(url).catch(() =>
							toast({ label: 'The link couldn’t be opened.', variant: 'error' })
						);
					}}
				>
					{mail ? 'Open in your mail app' : 'Open in your browser'}
				</PanelButton>
				<PanelButton kind="quiet" onClick={onDone}>
					Not now
				</PanelButton>
			</div>
		</section>
	);
}

function decode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}
