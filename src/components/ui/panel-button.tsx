// The button of the redesigned panels and pages. On its own, with nothing but
// styles behind it: the sign-in page loads it, and must not load anything that
// talks to the server before a stale token has been dropped.

import type { ComponentProps, ReactNode } from 'react';

import { cn } from '@/components/ui/utils';

/** `disabled` takes it out of the Tab order. To keep it there with its reason
 *  read out, use `aria-disabled` and do nothing on click: it looks the same. */
export function PanelButton({
	kind,
	children,
	...rest
}: {
	kind: 'primary' | 'outline' | 'quiet' | 'danger';
	children: ReactNode;
} & ComponentProps<'button'>) {
	return (
		<button
			type="button"
			{...rest}
			className={cn(
				'inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-[var(--radius-sm)] border px-3 text-[13px] font-medium outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
				kind === 'danger' &&
					'border-transparent bg-[var(--danger-fill)] text-white hover:opacity-90',
				kind === 'primary' &&
					'border-transparent bg-[var(--primary)] text-[var(--primary-fg)] hover:opacity-90',
				kind === 'outline' &&
					'border-[var(--edge)] bg-[var(--bg-raised)] text-foreground hover:bg-[var(--bg-sunken)]',
				kind === 'quiet' &&
					'border-transparent bg-transparent text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground'
			)}
		>
			{children}
		</button>
	);
}
