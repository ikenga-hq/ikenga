// One numbered part of first run, and the small pieces its parts share.

import { Check } from 'lucide-react';
import type { ReactNode, Ref } from 'react';

import { cn } from '@/components/ui/utils';

export const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-ring';
export const QUIET = 'text-[13px] text-muted-foreground';

export function Row({
	id,
	number,
	done,
	title,
	detail,
	aside,
	headingRef,
	state,
	children,
}: {
	id: string;
	number: number;
	/** Nothing left to do here. */
	done?: boolean;
	title: string;
	detail?: ReactNode;
	aside?: ReactNode;
	headingRef?: Ref<HTMLHeadingElement>;
	state?: string;
	children?: ReactNode;
}) {
	return (
		<section
			aria-labelledby={`first-run-${id}`}
			data-first-run={id}
			data-state={state}
			className="flex items-start gap-4 border-b border-border-soft px-5 py-5 last:border-b-0"
		>
			<span
				aria-hidden
				className={cn(
					'flex h-7 w-7 flex-none items-center justify-center rounded-full text-[13px] font-semibold',
					done
						? 'bg-[var(--live-mark)] text-[var(--bg-base)]'
						: 'border border-[var(--achievement-mark)] text-[var(--achievement-text)]'
				)}
			>
				{done ? <Check className="h-4 w-4" strokeWidth={2.5} /> : number}
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
					<div className="flex min-w-0 flex-1 basis-56 flex-col gap-1" aria-live="polite">
						<h2
							id={`first-run-${id}`}
							ref={headingRef}
							tabIndex={-1}
							className="text-base font-semibold text-foreground outline-none"
						>
							{title}
						</h2>
						{detail && <p className={cn(QUIET, '[overflow-wrap:anywhere]')}>{detail}</p>}
					</div>
					{aside}
				</div>
				{children}
			</div>
		</section>
	);
}

export const LIST =
	'mt-2.5 flex min-w-0 flex-col gap-0.5 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] p-1';

/** One choice in a list. A real radio underneath, so arrows move and the
 *  choice is announced. */
export function Choice({
	name,
	checked,
	disabled,
	onChoose,
	mark,
	title,
	detail,
	mono,
	aside,
	testId,
}: {
	name: string;
	checked: boolean;
	disabled?: boolean;
	onChoose: () => void;
	mark: ReactNode;
	title: string;
	detail?: string;
	mono?: boolean;
	aside?: ReactNode;
	testId?: string;
}) {
	return (
		<label
			data-testid={testId}
			className={cn(
				'flex min-h-9 items-center gap-2.5 rounded-[var(--radius-sm)] px-3 py-1.5 has-focus-visible:ring-2 has-focus-visible:ring-ring',
				checked && 'bg-[var(--bg-raised)]',
				disabled ? 'cursor-default' : 'cursor-pointer hover:bg-[var(--bg-raised)]'
			)}
		>
			<input
				type="radio"
				name={name}
				checked={checked}
				disabled={disabled}
				onChange={onChoose}
				className="sr-only"
			/>
			<span aria-hidden className="flex w-5 flex-none justify-center text-muted-foreground">
				{mark}
			</span>
			<span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5">
				<span
					className={cn(
						'text-[13px] font-medium [overflow-wrap:anywhere]',
						disabled ? 'text-muted-foreground' : 'text-foreground'
					)}
				>
					{title}
				</span>
				{detail && (
					<span
						title={detail}
						className={cn('min-w-0 truncate text-xs text-muted-foreground', mono && 'font-mono')}
					>
						{detail}
					</span>
				)}
			</span>
			<span className="flex-none text-xs text-muted-foreground">
				{checked ? <span className="text-[var(--achievement-text)]">Selected</span> : aside}
			</span>
		</label>
	);
}
