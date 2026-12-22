// A part of Home: a heading, a link to the whole of it, and a card of rows.
// Nothing to show, no section. Still reading, or couldn't: it says so.

import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/components/ui/utils';
import type { Part } from './home-data';

export const CARD =
	'overflow-hidden rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)]';
const LINK =
	'rounded-[var(--radius-xs)] text-xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring';

export function Section<T>({
	id,
	title,
	part,
	aside,
	onAll,
	failed,
	children,
}: {
	id: string;
	title: string;
	part: Pick<Part<T>, 'rows' | 'state' | 'error' | 'note' | 'retry'>;
	/** The count or "See all", opening the whole list. */
	aside: string;
	onAll: () => void;
	/** "Couldn't load your to-dos". */
	failed: string;
	children: ReactNode;
}) {
	if (part.state === 'ready' && part.rows.length === 0 && !part.error && !part.note) return null;
	return (
		<section
			aria-labelledby={`home-${id}`}
			data-home-section={id}
			data-state={part.state}
			className="flex min-w-0 flex-col gap-2.5 @min-[44rem]/home:last:odd:col-span-2"
		>
			<div className="flex items-baseline justify-between gap-2">
				<h2 id={`home-${id}`} className="text-sm font-semibold text-foreground">
					{title}
				</h2>
				{part.state === 'ready' && (
					<button type="button" onClick={onAll} className={LINK}>
						{aside}
					</button>
				)}
			</div>
			<div className={CARD}>
				{part.state === 'loading' ? (
					<div role="status" className="flex flex-col gap-3 px-4 py-4">
						<span className="sr-only">Reading…</span>
						{[70, 45].map((w) => (
							<span
								key={w}
								aria-hidden
								className="h-3 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
								style={{ width: `${w}%` }}
							/>
						))}
					</div>
				) : part.state === 'failed' ? (
					<Failed what={failed} why={part.error} onRetry={part.retry} />
				) : (
					<>
						{part.error && (
							<Failed
								what={`${failed}. This may be out of date.`}
								why={part.error}
								onRetry={part.retry}
							/>
						)}
						<ul className="divide-y divide-border-soft">{children}</ul>
						{part.note && (
							<div role="status" className="border-t border-border-soft px-4 py-3 text-[13px]">
								<p className="text-foreground">{part.note.what}</p>
								<p className="pt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
									{part.note.why}
								</p>
							</div>
						)}
					</>
				)}
			</div>
		</section>
	);
}

export function Failed({
	what,
	why,
	onRetry,
}: {
	what: string;
	why: string | null;
	onRetry: () => void;
}) {
	return (
		<div role="alert" className="px-4 py-3 text-[13px]">
			<p className="text-foreground">{what}</p>
			{why && (
				<p className="pt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{why}</p>
			)}
			<button type="button" onClick={onRetry} className={cn(LINK, 'pt-1.5 text-foreground')}>
				Try again
			</button>
		</div>
	);
}

/** One row. The words open it; anything else to do sits beside them. */
export function Row({
	mark,
	title,
	detail,
	aside,
	onOpen,
	openHint,
	action,
}: {
	mark: ReactNode;
	title: ReactNode;
	detail?: ReactNode;
	aside?: ReactNode;
	onOpen: () => void;
	/** What opening does, when the words don't say it. */
	openHint?: string;
	action?: ReactNode;
}) {
	return (
		<li className="flex min-w-0 items-center gap-2 pr-3 has-[[data-row-open]:hover]:bg-[var(--bg-raised)]">
			<button
				type="button"
				data-row-open=""
				onClick={onOpen}
				title={openHint}
				className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span className="flex w-4 shrink-0 justify-center">{mark}</span>
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-[13px] text-foreground">{title}</span>
					{detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
				</span>
				{aside && <span className="shrink-0 text-xs text-muted-foreground">{aside}</span>}
			</button>
			{action}
		</li>
	);
}

export function RowIcon({ icon: Icon, gold }: { icon: LucideIcon; gold?: boolean }) {
	return (
		<Icon
			aria-hidden
			strokeWidth={1.6}
			className={cn('h-4 w-4', gold ? 'text-[var(--achievement-mark)]' : 'text-muted-foreground')}
		/>
	);
}
