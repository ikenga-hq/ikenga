// The frame every Ngwa page shares: a heading that says what this is, the
// page's own actions, the page, and a panel beside it. Without the sidebar on
// screen (a narrow or popped-out window) its menu is one button away.

import { AlertTriangle, ChevronDown, Info } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/components/ui/utils';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { useNgwaSidebarShown } from './ngwa-nav';
import { NgwaSidebar } from './ngwa-sidebar';

export const DISPLAY = '[font-family:var(--font-display)]';
export const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-ring';

function NgwaMenu() {
	const shown = useNgwaSidebarShown();
	const [open, setOpen] = useState(false);
	if (shown) return null;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<PanelButton kind="outline" data-ngwa-menu="">
					Ngwa menu
					<ChevronDown aria-hidden className="ml-1.5 h-3.5 w-3.5" />
				</PanelButton>
			</PopoverTrigger>
			<PopoverContent align="end" className="h-[min(70vh,560px)] w-64 overflow-hidden p-0">
				<NgwaSidebar onWent={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	);
}

export function NgwaPage({
	title,
	subtitle,
	lead,
	actions,
	side,
	sideLabel,
	children,
	testId,
}: {
	title: ReactNode;
	subtitle?: ReactNode;
	/** Before the title: a way back. */
	lead?: ReactNode;
	actions?: ReactNode;
	side?: ReactNode;
	sideLabel?: string;
	children: ReactNode;
	testId?: string;
}) {
	return (
		<div
			data-testid={testId}
			className="view-ngwa @container/ngwa flex min-h-0 flex-1 flex-col bg-[var(--bg-base)] text-[13px] text-foreground"
		>
			<div className="flex min-h-0 flex-1 flex-col @min-[52rem]/ngwa:flex-row">
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<header className="flex flex-none flex-wrap items-start justify-between gap-x-4 gap-y-3 px-6 pb-4 pt-6">
						<div className="flex min-w-0 max-w-full flex-1 basis-60 flex-col gap-1.5">
							{lead}
							<h1
								className={cn(
									'text-[28px] font-medium leading-[1.15] [overflow-wrap:anywhere]',
									DISPLAY
								)}
							>
								{title}
							</h1>
							{subtitle && (
								<p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
									{subtitle}
								</p>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<NgwaMenu />
							{actions}
						</div>
					</header>
					<div className="sc min-h-0 flex-1 overflow-x-hidden overflow-y-auto">{children}</div>
				</div>
				{side && (
					<aside
						aria-label={sideLabel}
						className="flex max-h-[46%] min-h-0 flex-none flex-col border-t border-border bg-[var(--bg-surface)] @min-[52rem]/ngwa:max-h-none @min-[52rem]/ngwa:w-80 @min-[52rem]/ngwa:border-l @min-[52rem]/ngwa:border-t-0"
					>
						{side}
					</aside>
				)}
			</div>
		</div>
	);
}

/** A boxed message: plain, waiting on you, or wrong. */
export function Note({
	tone = 'plain',
	title,
	children,
	actions,
	...rest
}: {
	tone?: 'plain' | 'waiting' | 'danger';
	title?: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
} & Omit<React.ComponentProps<'div'>, 'title'>) {
	const Icon = tone === 'plain' ? Info : AlertTriangle;
	return (
		<div
			role={tone === 'danger' ? 'alert' : undefined}
			{...rest}
			className={cn(
				'flex items-start gap-3 rounded-[var(--radius-lg)] border px-4 py-3',
				tone === 'plain' && 'border-[var(--edge)] bg-[var(--bg-surface)]',
				tone === 'waiting' && 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]',
				tone === 'danger' && 'border-[var(--danger-mark)] bg-[var(--danger-wash)]'
			)}
		>
			<Icon
				aria-hidden
				className={cn(
					'mt-0.5 h-4 w-4 flex-none',
					tone === 'plain' && 'text-muted-foreground',
					tone === 'waiting' && 'text-[var(--achievement-mark)]',
					tone === 'danger' && 'text-[var(--danger-mark)]'
				)}
			/>
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				{title && <p className="text-sm font-semibold text-foreground">{title}</p>}
				{children && (
					<div className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
						{children}
					</div>
				)}
				{actions && <div className="flex flex-wrap gap-2 pt-2">{actions}</div>}
			</div>
		</div>
	);
}

export function SideHeading({ children }: { children: ReactNode }) {
	return <h3 className="pb-1 pt-5 text-sm font-semibold first:pt-0">{children}</h3>;
}

/** A name and its value, in a side panel. */
export function Fact({ name, children }: { name: ReactNode; children: ReactNode }) {
	return (
		<div className="flex items-baseline justify-between gap-3 py-1 text-[13px]">
			<span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{name}</span>
			<span className="min-w-0 text-right text-foreground [overflow-wrap:anywhere]">
				{children}
			</span>
		</div>
	);
}

/** Bars where rows will be. */
export function Waiting({ children }: { children: ReactNode }) {
	return (
		<div role="status" className="flex flex-col gap-3 px-6 py-4">
			<span className="text-[13px] text-muted-foreground">{children}</span>
			{[62, 78, 54].map((w) => (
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

/** Two or more choices of one thing, side by side. */
export function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: ReadonlyArray<{ id: T; label: string }>;
	onChange: (id: T) => void;
}) {
	return (
		<fieldset className="m-0 inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-[var(--edge)] p-0.5">
			<legend className="sr-only">{label}</legend>
			{options.map((o) => (
				<button
					key={o.id}
					type="button"
					aria-pressed={value === o.id}
					onClick={() => onChange(o.id)}
					className={cn(
						'h-full rounded-[var(--radius-xs)] border px-2.5 text-[13px]',
						FOCUS,
						value === o.id
							? 'border-[var(--edge)] bg-[var(--bg-raised)] font-medium text-foreground'
							: 'border-transparent text-muted-foreground hover:text-foreground'
					)}
				>
					{o.label}
				</button>
			))}
		</fieldset>
	);
}
