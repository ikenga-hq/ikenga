// An engine's own sign-in, in a terminal on the page: the program asks its
// questions there, and the page checks again when it closes.

import { useEffect, useRef } from 'react';

import { SingleTerminal } from '@/terminal/single-terminal';
import { useTerminalStore } from '@/terminal/session-store';
import { PanelButton } from '@/shell/notifications/needs-you-row';

export function SignIn({
	terminalId,
	name,
	onClosed,
	onCancel,
}: {
	terminalId: string;
	name: string;
	/** The program ended by itself; `started` is false when it never ran. */
	onClosed: (started: boolean) => void;
	onCancel: () => void;
}) {
	const status = useTerminalStore((s) => s.tabs.find((t) => t.id === terminalId)?.status);
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const closed = useRef(onClosed);
	closed.current = onClosed;
	useEffect(() => {
		if (status === 'exited' || status === 'error') closed.current(status === 'exited');
	}, [status]);
	return (
		<div className="mt-2.5 flex flex-col gap-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="text-xs text-muted-foreground">
					Follow the steps below. We check again when it closes. F6 leaves the terminal.
				</p>
				<PanelButton ref={cancelRef} kind="quiet" onClick={onCancel}>
					Close
				</PanelButton>
			</div>
			<section
				aria-label={`Sign in to ${name}`}
				className="h-64 overflow-hidden rounded-[var(--radius-md)] border border-[var(--edge)]"
				// The terminal takes Tab for itself, so the keyboard needs a way out.
				onKeyDownCapture={(e) => {
					if (e.key !== 'F6') return;
					e.preventDefault();
					e.stopPropagation();
					cancelRef.current?.focus();
				}}
			>
				<SingleTerminal sessionId={terminalId} isFocused />
			</section>
		</div>
	);
}
