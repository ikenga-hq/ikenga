// The title row's "3 need you" button and its panel (replaces the status-bar
// bell), plus the notification plumbing that must run whether or not the
// panel is open: the toasts and live refresh, the WSL fix dialog, a tap on a
// phone notification, and telling a screen reader about a new request.

import { useEffect, useRef, useState } from 'react';
import { NotificationToastBridge } from '@/components/ui/floating-toast-chip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/components/ui/utils';
import { useCommands } from '@/lib/keymap/dispatcher';
import { labelFor } from '@/lib/keymap/registry';
import { hasOwnAnswer } from '@/lib/own-answer';
import { OPEN_NOTIFICATIONS_EVENT } from '@/lib/pwa/deeplink';
import { needsYouLabel, requestSentence, useNeedsYou } from '@/lib/queries/needs-you';
import type { NotificationRow } from '@/lib/tauri-cmd';
import { WslFixDialogHost } from '@/shell/wsl-health/wsl-fix-dialog';
import { type AskerOf, useAskerNames } from './asker';
import { NeedsYouPanel } from './needs-you-panel';

/** One occurrence of a request: a repeat in the same terminal is a new one. */
const occurrence = (row: NotificationRow) => `${row.id}:${row.count}`;

/** Says each new request once, politely. What was already waiting when the
 *  app opened is on the button, so it isn't read out as news. */
function RequestAnnouncer({
	rows,
	ready,
	nameOf,
}: {
	rows: readonly NotificationRow[];
	ready: boolean;
	nameOf: AskerOf;
}) {
	const known = useRef<Set<string> | null>(null);
	const [text, setText] = useState('');
	useEffect(() => {
		if (!ready) return;
		const asks = rows.filter((r) => r.kind === 'permission' || hasOwnAnswer(r));
		const before = known.current;
		known.current = new Set([...(before ?? []), ...asks.map(occurrence)]);
		if (!before) return;
		const fresh = asks.filter((r) => !before.has(occurrence(r)));
		if (fresh.length === 1) {
			const row = fresh[0]!;
			// Its title names who it is about, which needn't be a session.
			setText(hasOwnAnswer(row) ? row.title : `${nameOf(row)} ${requestSentence(row)}`);
		} else if (fresh.length > 1) setText(`${fresh.length} new requests need you`);
	}, [rows, ready, nameOf]);
	return (
		<span role="status" aria-live="polite" className="sr-only" data-testid="needs-you-announcer">
			{text}
		</span>
	);
}

export function NeedsYouButton() {
	const [open, setOpen] = useState(false);
	const needs = useNeedsYou();
	const nameOf = useAskerNames(needs.rows);
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	/** What had focus when the panel opened, or `null` to leave focus alone. */
	const returnTo = useRef<HTMLElement | null>(null);

	function change(next: boolean) {
		if (next && !open) {
			const active = document.activeElement;
			returnTo.current =
				active instanceof HTMLElement && active !== document.body ? active : triggerRef.current;
		}
		setOpen(next);
	}

	useCommands({ 'needs-you.open': () => change(!open) });
	// plans/pwa S4 §7: a tap on a request / invite notification opens the panel.
	useEffect(() => {
		const show = () => setOpen(true);
		window.addEventListener(OPEN_NOTIFICATIONS_EVENT, show);
		return () => window.removeEventListener(OPEN_NOTIFICATIONS_EVENT, show);
	}, []);

	const label = needsYouLabel(needs);
	const waiting = needs.count > 0;
	const key = labelFor('needs-you.open');
	return (
		<>
			<Popover open={open} onOpenChange={change}>
				<PopoverTrigger asChild>
					<button
						ref={triggerRef}
						type="button"
						data-testid="needs-you-button"
						data-state-needs-you={needs.state}
						title={key ? `Needs you (${key})` : 'Needs you'}
						className={cn(
							'inline-flex h-7 shrink-0 items-center rounded-full border px-3 text-[13px] outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring',
							waiting
								? 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)] font-semibold text-[var(--achievement-text)]'
								: 'border-border text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground aria-expanded:bg-[var(--bg-raised)]'
						)}
					>
						{label}
					</button>
				</PopoverTrigger>
				<PopoverContent
					side="bottom"
					align="end"
					sideOffset={8}
					collisionPadding={8}
					aria-label="Needs you"
					onOpenAutoFocus={(e) => {
						// The panel focuses its first row once it has one; until then
						// (still loading, or nothing waiting) Radix's own choice stands.
						if (needs.count > 0) e.preventDefault();
					}}
					onCloseAutoFocus={(e) => {
						e.preventDefault();
						const el = returnTo.current;
						returnTo.current = null;
						if (el) (el.isConnected ? el : triggerRef.current)?.focus();
					}}
					className="w-[480px] max-w-[calc(100vw-16px)] overflow-hidden rounded-[var(--radius-lg)] border-border bg-[var(--bg-surface)] p-0"
				>
					<NeedsYouPanel
						onClose={(restore) => {
							if (!restore) returnTo.current = null;
							setOpen(false);
						}}
					/>
				</PopoverContent>
			</Popover>
			<RequestAnnouncer rows={needs.rows} ready={needs.state === 'ready'} nameOf={nameOf} />
			<NotificationToastBridge />
			<WslFixDialogHost />
		</>
	);
}
