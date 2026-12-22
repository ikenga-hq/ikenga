// The three views of the People page, and the blocks and rows its account card
// is still built from.

import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { cn } from '@/components/ui/utils';

/** The views of Settings › People. */
export const PEOPLE_TABS = [
	{ to: '/settings/members', label: 'People' },
	{ to: '/settings/links', label: 'Links to files' },
	{ to: '/settings/policies', label: 'Roles' },
] as const;

/** Links, not tabs: each view is a page with an address. */
export function PeopleTabs() {
	return (
		<nav aria-label="People views" className="flex gap-6 border-b border-border">
			{PEOPLE_TABS.map((t) => (
				<Link
					key={t.to}
					to={t.to}
					activeProps={{ 'aria-current': 'page' }}
					className="-mb-px border-b-2 border-transparent pb-2.5 text-[13px] text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
				>
					{t.label}
				</Link>
			))}
		</nav>
	);
}

/** D-05 `.block`: a bordered card with an uppercase micro heading. */
export function PeopleBlock({
	title,
	right,
	children,
	className,
	anchor,
}: {
	title: ReactNode;
	right?: ReactNode;
	children: ReactNode;
	className?: string;
	/** Where a settings search result lands. */
	anchor?: string;
}) {
	return (
		<section
			data-setting={anchor}
			className={cn(
				'overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--bg-surface)]',
				className
			)}
		>
			<h3 className="m-0 flex min-h-9 items-center gap-2 border-b border-[var(--border-soft)] px-4 py-1 text-[13px] font-semibold text-[var(--fg)]">
				{title}
				{right && (
					<span className="ml-auto flex items-center gap-2 font-normal text-xs">{right}</span>
				)}
			</h3>
			<div className="px-4">{children}</div>
		</section>
	);
}

/** D-05 `.srow2`: label (+ sub) on the left, control on the right. */
export function PeopleRow({
	label,
	sub,
	children,
	top,
	htmlFor,
}: {
	label: ReactNode;
	sub?: ReactNode;
	children: ReactNode;
	/** Align to the top (multi-line controls). */
	top?: boolean;
	/** Makes the label a <label> for this control id. */
	htmlFor?: string;
}) {
	return (
		<div
			className={cn(
				'flex min-h-8 flex-wrap gap-3 border-b border-[var(--border-soft)] py-2 last:border-b-0',
				top ? 'items-start' : 'items-center'
			)}
		>
			<span className="w-[176px] flex-none text-[length:var(--text-caption,12px)] text-[var(--fg)]">
				{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
				{sub && (
					<span className="mt-px block text-[length:var(--text-micro)] leading-snug text-[var(--fg-muted)]">
						{sub}
					</span>
				)}
			</span>
			<span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</span>
		</div>
	);
}

/** D-05 `.kv`: a quiet mono value. */
export function Kv({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span
			className={cn('font-mono text-[length:var(--text-micro)] text-[var(--fg-muted)]', className)}
		>
			{children}
		</span>
	);
}
