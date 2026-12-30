// Small pieces the Changes tab is made of.

import { AlertTriangle, CircleAlert, Info, type LucideIcon } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/components/ui/utils';
import type { ChangedFile, ChangeRow } from '@/lib/tauri-cmd';

/** A native checkbox that can also be half ticked. */
export function Tick({
	state,
	onTick,
	...rest
}: {
	state: ChangedFile['tick'];
	onTick: (on: boolean) => void;
} & Omit<ComponentProps<'input'>, 'onChange' | 'checked' | 'type'>) {
	return (
		<input
			{...rest}
			ref={(el) => {
				if (el) el.indeterminate = state === 'part';
			}}
			type="checkbox"
			className="ch-tick"
			checked={state === 'in'}
			// A half tick fills up.
			onChange={() => onTick(state !== 'in')}
		/>
	);
}

const MARK: Record<string, string> = { '+': 'Added: ', '-': 'Removed: ' };

export function Lines({
	rows,
	label,
	numbered = true,
}: {
	rows: readonly ChangeRow[];
	label: string;
	/** `false`: in which lines it is isn't known, and `n` only tells them apart. */
	numbered?: boolean;
}) {
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls sideways, so the keyboard must reach it
		<section className="ch-code" tabIndex={0} aria-label={label}>
			<pre>
				{rows.map((r) => (
					<span key={`${r.mark}${r.n}`} data-mark={r.mark}>
						{numbered && <i aria-hidden>{r.n}</i>}
						<s aria-hidden>{r.mark === '-' ? '−' : r.mark}</s>
						<code>
							{MARK[r.mark] && <span className="sr-only">{MARK[r.mark]}</span>}
							{r.text || ' '}
						</code>
					</span>
				))}
			</pre>
		</section>
	);
}

const ICON = { danger: CircleAlert, warn: AlertTriangle, plain: Info };

export function Notice({
	kind,
	title,
	children,
	actions,
	icon,
}: {
	kind: 'danger' | 'warn' | 'plain';
	title: string;
	/** Instead of the one for its kind. */
	icon?: LucideIcon;
	children?: ReactNode;
	actions?: ReactNode;
}) {
	const Icon = icon ?? ICON[kind];
	return (
		<div
			role={kind === 'plain' ? 'status' : 'alert'}
			data-notice={kind}
			className={cn(
				'flex gap-2.5 rounded-[var(--radius-lg)] border px-3.5 py-3 text-[13px]',
				kind === 'danger' && 'border-[var(--danger-mark)] bg-[var(--danger-wash)]',
				kind === 'warn' && 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]',
				kind === 'plain' && 'border-[var(--edge)] bg-[var(--bg-surface)]'
			)}
		>
			<Icon
				aria-hidden
				strokeWidth={1.75}
				className={cn(
					'mt-0.5 h-4 w-4 shrink-0',
					kind === 'danger' && 'text-[var(--danger-mark)]',
					kind === 'warn' && 'text-[var(--achievement-mark)]',
					kind === 'plain' && 'text-muted-foreground'
				)}
			/>
			<div className="min-w-0 flex-1">
				<h3 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{title}</h3>
				{children && (
					<div className="pt-0.5 text-muted-foreground [overflow-wrap:anywhere]">{children}</div>
				)}
				{actions && <div className="flex flex-wrap gap-2 pt-3">{actions}</div>}
			</div>
		</div>
	);
}

/** What a program printed. Long output scrolls, starting at its end. */
export function Output({ text }: { text: string }) {
	return (
		<section
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
			tabIndex={0}
			aria-label="What the checks printed"
			ref={(el) => {
				if (el) el.scrollTop = el.scrollHeight;
			}}
			className="max-h-56 overflow-auto rounded-[var(--radius-md)] border border-border bg-[var(--bg-sunken)] px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<pre className="whitespace-pre-wrap font-mono text-[13px] leading-normal text-foreground [font-variant-ligatures:none] [overflow-wrap:anywhere]">
				{text}
			</pre>
		</section>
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
		<div className="flex flex-1 items-center justify-center p-6">
			<div className="flex flex-col items-start gap-1 text-[13px]">
				<h2 className="text-sm font-semibold text-foreground">{title}</h2>
				<p className="max-w-[52ch] text-muted-foreground">{children}</p>
				{action && <div className="pt-2.5">{action}</div>}
			</div>
		</div>
	);
}

/** The button of a list or a head: smaller than `PanelButton`. */
export function SmallButton({ quiet, ...rest }: { quiet?: boolean } & ComponentProps<'button'>) {
	return (
		<button
			type="button"
			{...rest}
			className={cn(
				'inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-60 disabled:opacity-60',
				quiet
					? 'border-transparent text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground'
					: 'border-[var(--edge)] bg-[var(--bg-raised)] text-foreground hover:bg-[var(--bg-sunken)]',
				rest.className
			)}
		/>
	);
}
