// A decision that stops everything: says what goes, and starts on Cancel.

import { type ReactNode, useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { personOnly } from '@/lib/person-only';

export function AskDialog({
	title,
	children,
	act,
	onAct,
	onCancel,
}: {
	/** `null` keeps it closed. */
	title: string | null;
	children: ReactNode;
	/** The button that does it. */
	act: string;
	onAct: () => void;
	onCancel: () => void;
}) {
	const cancel = useRef<HTMLButtonElement>(null);
	return (
		<Dialog open={title !== null} onOpenChange={(open) => !open && onCancel()}>
			{title !== null && (
				<DialogContent
					showCloseButton={false}
					onOpenAutoFocus={(e) => {
						e.preventDefault();
						cancel.current?.focus();
					}}
					className="max-w-[520px] gap-0 overflow-hidden rounded-[var(--radius-xl)] border-[var(--edge)] bg-[var(--bg-surface)] p-0 sm:max-w-[520px]"
				>
					<DialogTitle className="px-5 pt-5 text-xl font-medium leading-tight text-foreground [font-family:var(--font-display)] [overflow-wrap:anywhere]">
						{title}
					</DialogTitle>
					<DialogDescription asChild>
						<div className="flex flex-col gap-2 px-5 pb-4 pt-3 text-[13px] text-foreground">
							{children}
						</div>
					</DialogDescription>
					<div className="flex justify-end gap-2 border-t border-border px-5 py-3">
						<PanelButton ref={cancel} kind="outline" onClick={onCancel}>
							Cancel
						</PanelButton>
						<button
							type="button"
							{...personOnly}
							onClick={onAct}
							className="inline-flex h-8 items-center rounded-[var(--radius-sm)] bg-[var(--danger-fill)] px-3 text-[13px] font-medium text-[var(--danger-fg)] outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]"
						>
							{act}
						</button>
					</div>
				</DialogContent>
			)}
		</Dialog>
	);
}
