// What every settings page is made of: a page body, a titled card, and rows.
// `anchor` names a setting so an address or a search result can lead to it.

import { type ReactNode, useId } from 'react';

import { cn } from '@/components/ui/utils';
import { CARD, Failed } from '@/shell/home/section';

export function SettingsBody({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div className={cn('flex w-full min-w-0 flex-col gap-6 px-6 pt-2 pb-10', className)}>
			{children}
		</div>
	);
}

export function SettingsCard({
	title,
	aside,
	desc,
	anchor,
	children,
	className,
	flush,
}: {
	title: ReactNode;
	/** Beside the title: a count, or a button. */
	aside?: ReactNode;
	desc?: ReactNode;
	anchor?: string;
	children: ReactNode;
	className?: string;
	/** No card around the content: it brings its own. */
	flush?: boolean;
}) {
	return (
		<section data-setting={anchor} className={cn('flex min-w-0 flex-col gap-2', className)}>
			<div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
				<h2 className="text-sm font-semibold text-foreground">{title}</h2>
				{aside && (
					<div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
						{aside}
					</div>
				)}
				{desc && (
					<p className="m-0 basis-full text-xs leading-relaxed text-muted-foreground">{desc}</p>
				)}
			</div>
			{flush ? children : <div className={cn(CARD, 'divide-y divide-border-soft')}>{children}</div>}
		</section>
	);
}

export function SettingsRow({
	label,
	desc,
	anchor,
	stacked,
	children,
	className,
}: {
	label: ReactNode;
	desc?: ReactNode;
	anchor?: string;
	/** The control goes under the words instead of beside them. */
	stacked?: boolean;
	children?: ReactNode;
	className?: string;
}) {
	return (
		<div
			data-setting={anchor}
			className={cn(
				'px-4 py-3',
				stacked ? 'space-y-3' : 'flex flex-wrap items-center justify-between gap-x-6 gap-y-2',
				className
			)}
		>
			<div className="min-w-0 flex-1 basis-64 space-y-0.5">
				<div className="text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
					{label}
				</div>
				{desc && (
					<div className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
						{desc}
					</div>
				)}
			</div>
			{children && <div className={cn(stacked ? 'w-full' : 'min-w-0 max-w-full')}>{children}</div>}
		</div>
	);
}

export function SettingsLoading({ label = 'Reading…' }: { label?: string }) {
	return (
		<div role="status" className="flex flex-col gap-3 px-4 py-4">
			<span className="sr-only">{label}</span>
			{[60, 40].map((w) => (
				<span
					key={w}
					aria-hidden
					className="h-3 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
					style={{ width: `${w}%` }}
				/>
			))}
		</div>
	);
}

export function SettingsEmpty({ title, children }: { title: ReactNode; children?: ReactNode }) {
	return (
		<div className="px-4 py-4">
			<p className="m-0 text-[13px] text-foreground">{title}</p>
			{children && (
				<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground">{children}</p>
			)}
		</div>
	);
}

export const SettingsFailed = Failed;

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A plain `<select>`, in the settings look. */
export const SELECT =
	'h-8 max-w-full rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2.5 text-[13px] text-foreground outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60';

/** One of a few choices. A radio group, so arrow keys move between them. */
export function Choice<T extends string>({
	label,
	value,
	options,
	onChange,
	disabled,
}: {
	label: string;
	value: T | null;
	options: ReadonlyArray<{ value: T; label: string }>;
	onChange: (value: T) => void;
	disabled?: boolean;
}) {
	const name = useId();
	return (
		<fieldset
			aria-label={label}
			disabled={disabled}
			className="m-0 inline-flex min-w-0 flex-wrap gap-0.5 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] p-0.5 disabled:opacity-60"
		>
			{options.map((o) => (
				<label
					key={o.value}
					className={cn(
						'relative cursor-pointer rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[:focus-visible]:outline-solid',
						value === o.value
							? 'bg-[var(--bg-raised)] font-medium text-foreground'
							: 'text-muted-foreground hover:text-foreground'
					)}
				>
					<input
						type="radio"
						name={name}
						value={o.value}
						checked={value === o.value}
						onChange={() => onChange(o.value)}
						className="sr-only"
					/>
					{o.label}
				</label>
			))}
		</fieldset>
	);
}

const STATE_TONE = {
	live: 'text-[var(--live-text)]',
	needs: 'text-[var(--achievement-text)]',
	failed: 'text-[var(--danger-text)]',
	quiet: 'text-muted-foreground',
} as const;

/** One word or two about how something is. The mark's shape says it too, so
 *  colour is never the only sign. */
export function State({ tone, children }: { tone: keyof typeof STATE_TONE; children: ReactNode }) {
	return (
		<span className={cn('inline-flex items-center gap-1.5 text-xs', STATE_TONE[tone])}>
			<svg aria-hidden="true" viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0">
				{tone === 'live' && <circle cx="5" cy="5" r="3.5" fill="var(--live-mark)" />}
				{tone === 'needs' && (
					<rect
						x="2"
						y="2"
						width="6"
						height="6"
						transform="rotate(45 5 5)"
						fill="var(--achievement-mark)"
					/>
				)}
				{tone === 'failed' && (
					<path
						d="M2 2l6 6M8 2l-6 6"
						stroke="var(--danger-mark)"
						strokeWidth="1.75"
						strokeLinecap="round"
					/>
				)}
				{tone === 'quiet' && (
					<circle cx="5" cy="5" r="3.25" fill="none" stroke="var(--fg-muted)" strokeWidth="1.25" />
				)}
			</svg>
			{children}
		</span>
	);
}
