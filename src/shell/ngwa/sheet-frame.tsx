// The dialog every "may it?" question is asked in: installing, updating,
// allowing. The app's own dialog, so the page behind dims, Tab stays inside
// and Escape is No. It opens with no button focused.

import type { ReactNode } from 'react';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';

export function SheetFrame({
	title,
	subtitle,
	about,
	error,
	children,
	foot,
	buttons,
	onClose,
	...rest
}: {
	title: string;
	subtitle?: ReactNode;
	/** Who made it, whether it is signed, which version. */
	about?: ReactNode;
	error?: string | null;
	children: ReactNode;
	/** One line beside the buttons. */
	foot?: ReactNode;
	buttons: ReactNode;
	onClose: () => void;
} & Record<`data-${string}`, string | undefined>) {
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent
				{...rest}
				showCloseButton={false}
				// The sheet itself, so it is read from the top and a stray Enter
				// answers nothing.
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					(e.currentTarget as HTMLElement).focus();
				}}
				className="flex max-h-[85vh] flex-col gap-0 overflow-hidden border-[var(--edge)] bg-[var(--bg-surface)] p-0 text-[13px] sm:max-w-[640px]"
			>
				<DialogHeader className="flex-none gap-1.5 px-6 pb-4 pt-6 text-left">
					<DialogTitle className="text-2xl font-medium leading-tight [font-family:var(--font-display)] [overflow-wrap:anywhere]">
						{title}
					</DialogTitle>
					<DialogDescription asChild>
						<div className="flex flex-col gap-1.5 text-[13px] text-muted-foreground">
							{subtitle && <p className="line-clamp-3 text-sm">{subtitle}</p>}
							{about && <p>{about}</p>}
						</div>
					</DialogDescription>
				</DialogHeader>
				<div className="min-h-0 flex-1 overflow-y-auto px-6 pb-5">
					{error && (
						<p
							role="alert"
							className="mb-3 rounded-[var(--radius-sm)] border border-[var(--danger-mark)] bg-[var(--danger-wash)] px-3 py-2 text-[13px] [overflow-wrap:anywhere]"
						>
							Not done: {error}
						</p>
					)}
					{children}
				</div>
				<DialogFooter className="flex-none flex-row flex-wrap items-center gap-2 border-t border-border-soft px-6 py-3.5 sm:justify-start">
					<span className="min-w-0 flex-1 basis-40 text-[13px] text-muted-foreground">{foot}</span>
					{buttons}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** One of a few choices, as a card with its reason under it. */
export function ChoiceCard({
	name,
	checked,
	title,
	detail,
	onChoose,
}: {
	name: string;
	checked: boolean;
	title: ReactNode;
	detail: ReactNode;
	onChoose: () => void;
}) {
	return (
		<label className="flex min-w-0 flex-1 basis-52 cursor-pointer items-start gap-3 rounded-[var(--radius-sm)] border border-[var(--edge)] px-3.5 py-2.5 has-[:checked]:border-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
			<input
				type="radio"
				name={name}
				checked={checked}
				onChange={onChoose}
				className="mt-0.5 h-4 w-4 flex-none accent-[var(--fg)] outline-none"
			/>
			<span className="flex min-w-0 flex-col gap-0.5">
				<span className="text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
					{title}
				</span>
				<span className="text-xs text-muted-foreground">{detail}</span>
			</span>
		</label>
	);
}
