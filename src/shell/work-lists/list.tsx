// A work list's parts: groups of rows, and what stands in for them while they
// load, when there are none, and when they couldn't be read. Those three never
// look alike.

import { AlertCircle, Info, WifiOff } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { onDay } from '@/lib/work-lists/words';
import { CARD } from '@/shell/home/section';
import { PanelButton } from '@/shell/notifications/needs-you-row';

export function Group({
	id,
	title,
	aside,
	children,
}: {
	id: string;
	title: string;
	aside: ReactNode;
	children: ReactNode;
}) {
	const label = useId();
	return (
		<section aria-labelledby={label} data-group={id} className="flex min-w-0 flex-col gap-2.5">
			<div className="flex items-baseline justify-between gap-2">
				<h2 id={label} className="text-sm font-semibold text-foreground">
					{title}
				</h2>
				<span className="text-xs text-muted-foreground">{aside}</span>
			</div>
			<ul className={cn(CARD, 'divide-y divide-border-soft')}>{children}</ul>
		</section>
	);
}

/** One thing. Its words open it; what else can be done sits beside them. */
export function ItemRow({
	id,
	mark,
	title,
	detail,
	problem,
	aside,
	selected,
	onOpen,
	action,
}: {
	id: string;
	mark: ReactNode;
	title: string;
	detail?: ReactNode;
	/** What just went wrong with it, in place of the detail. */
	problem?: string | null;
	aside?: ReactNode;
	selected: boolean;
	onOpen: () => void;
	action?: ReactNode;
}) {
	return (
		<li
			data-row={id}
			className={cn(
				'flex min-w-0 items-center gap-2 pr-3 has-[[data-row-open]:hover]:bg-[var(--bg-raised)]',
				selected && 'bg-[var(--bg-raised)]'
			)}
		>
			<button
				type="button"
				data-row-open={id}
				aria-current={selected ? 'true' : undefined}
				onClick={onOpen}
				title={title}
				className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span className="flex w-4 shrink-0 justify-center text-muted-foreground">{mark}</span>
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-[13px] font-medium text-foreground">{title}</span>
					{problem ? (
						<span role="alert" className="text-xs text-[var(--danger-text)]">
							{problem}
						</span>
					) : (
						detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>
					)}
				</span>
				{aside && (
					<span className="hidden shrink-0 text-xs text-muted-foreground @min-[30rem]/list:inline">
						{aside}
					</span>
				)}
			</button>
			{action}
		</li>
	);
}

const TONE = {
	danger: ['border-[var(--danger-mark)] bg-[var(--danger-wash)]', 'text-[var(--danger-text)]'],
	warn: [
		'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]',
		'text-[var(--achievement-text)]',
	],
	plain: ['border-border bg-[var(--bg-surface)]', 'text-muted-foreground'],
} as const;

export function Notice({
	tone,
	title,
	icon: Icon = tone === 'danger' ? AlertCircle : Info,
	children,
	actions,
}: {
	tone: keyof typeof TONE;
	title: string;
	icon?: typeof Info;
	children?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<div
			role={tone === 'plain' ? 'status' : 'alert'}
			data-tone={tone}
			className={cn(
				'flex items-start gap-3 rounded-[var(--radius-lg)] border px-4 py-3 text-[13px]',
				TONE[tone][0]
			)}
		>
			<Icon aria-hidden className={cn('mt-0.5 h-4 w-4 shrink-0', TONE[tone][1])} />
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<p className="font-medium text-foreground">{title}</p>
				{children && (
					<div className="text-muted-foreground [overflow-wrap:anywhere]">{children}</div>
				)}
				{actions && <div className="flex flex-wrap items-center gap-2 pt-2">{actions}</div>}
			</div>
		</div>
	);
}

/** Couldn't read it. With an old list still up, says how old that is. */
export function CouldNotRead({
	what,
	why,
	readAt,
	now,
	onRetry,
}: {
	/** "Couldn't read your to-dos". */
	what: string;
	why: string | null;
	/** When the list on screen was read; leave out when there is none. */
	readAt?: number;
	now: number;
	onRetry: () => void;
}) {
	return (
		<Notice
			tone="danger"
			title={what}
			actions={
				<PanelButton kind="outline" onClick={onRetry}>
					Try again
				</PanelButton>
			}
		>
			{readAt ? `This list is from ${onDay(readAt, now)}. ` : null}
			{why}
		</Notice>
	);
}

export function Offline({ children }: { children: ReactNode }) {
	return (
		<Notice tone="plain" icon={WifiOff} title="You’re offline">
			{children}
		</Notice>
	);
}

export function Empty({
	title,
	children,
	action,
}: {
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div data-state="empty" className={cn(CARD, 'flex flex-col items-start gap-2 px-5 py-6')}>
			<h2 className="text-sm font-semibold text-foreground">{title}</h2>
			<div className="max-w-[60ch] text-[13px] text-muted-foreground">{children}</div>
			{action && <div className="pt-2">{action}</div>}
		</div>
	);
}

const SLOW_AFTER_MS = 10_000;

/** Grey rows where the list will be. Says so when it is taking long. */
export function Reading({ what }: { what: string }) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
		return () => clearTimeout(t);
	}, []);
	return (
		<div role="status" data-state="loading" className={CARD}>
			<p className={cn(slow ? 'px-4 py-3 text-[13px] text-muted-foreground' : 'sr-only')}>
				{slow ? `Still reading ${what}.` : `Reading ${what}…`}
			</p>
			{[64, 80, 52].map((w) => (
				<div
					key={w}
					aria-hidden
					className="flex flex-col gap-2 border-t border-border-soft px-4 py-3.5 first-of-type:border-t-0"
				>
					{[w * 0.6, w].map((width) => (
						<span
							key={width}
							className="h-2.5 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
							style={{ width: `${width}%` }}
						/>
					))}
				</div>
			))}
		</div>
	);
}
