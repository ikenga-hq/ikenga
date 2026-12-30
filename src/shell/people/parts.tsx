// What the People and device pages are built from: the table, a note that
// explains something, radio cards, and the question before a removal.

import { Check, Info, TriangleAlert } from 'lucide-react';
import { type ComponentProps, type ReactNode, useId, useRef } from 'react';

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
} from '@/components/ui/dropdown-menu';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { personOnly } from '@/lib/person-only';
import { isBrowserHost } from '@/lib/transport';
import { CARD } from '@/shell/home/section';

import { D05_FOCUS } from './focus';
import type { Loaded } from './use-loaded';
import { clock } from './when';

/** The computer Ikenga runs on, as this page can name it. */
export function serverName(): string {
	return isBrowserHost() ? window.location.hostname : 'this computer';
}

/** The server's own words, as a sentence. */
export function sentence(words: string): string {
	const s = words.trim();
	return s && s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');
}

/** Why a read or a change failed, in words. */
export function whyFailed(error: { code: string | null; message: string }): string {
	if (isBrowserHost() && !navigator.onLine) return 'You’re offline.';
	switch (error.code) {
		case 'store_unavailable':
			return 'The Ikenga server on this computer isn’t running, or has nowhere to keep this.';
		case 'audit_unavailable':
			return 'The audit log is damaged, so changes to access are paused. See Audit log.';
		case 'unauthenticated':
			return 'You’re signed out.';
		case null:
			return `${isBrowserHost() ? serverName() : 'The Ikenga server'} didn’t answer. ${sentence(error.message)}`;
		default:
			return sentence(error.message);
	}
}

/** Refusals that mean the list was out of date, so `what` may not be true. */
const OUT_OF_DATE: ReadonlySet<string | null> = new Set([
	'conflict',
	'gone',
	'not_found',
	'expired',
]);

/** After a change that failed. `what` is how things still are; it is said only
 *  when the server refused. With no clear answer the change may have happened. */
export function notDone(what: string, error: { code: string | null; message: string }): string {
	if (OUT_OF_DATE.has(error.code)) return `This changed in the meantime. ${whyFailed(error)}`;
	return error.code === null
		? `Couldn’t confirm this: ${whyFailed(error)} Check the list before you rely on it.`
		: `${what} ${whyFailed(error)}`;
}

const NOTE = {
	info: 'border-[var(--edge)] bg-[var(--bg-surface)]',
	warn: 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]',
	failed: 'border-[var(--danger-mark)] bg-[var(--danger-wash)]',
} as const;
const NOTE_ICON = {
	info: 'text-muted-foreground',
	warn: 'text-[var(--achievement-text)]',
	failed: 'text-[var(--danger-text)]',
} as const;

/** Something to know. A failure is read out at once; the rest is just text. */
export function Note({
	tone,
	title,
	children,
	action,
	...rest
}: {
	tone: keyof typeof NOTE;
	title?: ReactNode;
	children?: ReactNode;
	action?: ReactNode;
} & Omit<ComponentProps<'div'>, 'title'>) {
	const Icon = tone === 'info' ? Info : TriangleAlert;
	return (
		<div
			role={tone === 'failed' ? 'alert' : undefined}
			{...rest}
			className={cn(
				'flex gap-3 rounded-[var(--radius-lg)] border px-4 py-3 text-[13px] leading-relaxed',
				NOTE[tone]
			)}
		>
			<Icon aria-hidden className={cn('mt-0.5 h-4 w-4 shrink-0', NOTE_ICON[tone])} />
			<div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
				{title && <p className="m-0 font-semibold text-foreground">{title}</p>}
				{children && (
					<div className={title ? 'text-muted-foreground' : 'text-foreground'}>{children}</div>
				)}
				{action && <div className="flex flex-wrap gap-2 pt-2.5">{action}</div>}
			</div>
		</div>
	);
}

/** An empty list that says what to do next. */
export function EmptyCard({
	title,
	children,
	action,
}: {
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div className={cn(CARD, 'px-4 py-6')}>
			<h3 className="m-0 text-[13px] font-semibold text-foreground">{title}</h3>
			<p className="m-0 max-w-[60ch] pt-1 text-[13px] leading-relaxed text-muted-foreground">
				{children}
			</p>
			{action && <div className="flex flex-wrap items-center gap-2 pt-3">{action}</div>}
		</div>
	);
}

/** While a list is first read. After ten seconds it says so. */
export function ListLoading({ what, slow }: { what: string; slow: boolean }) {
	return (
		<div role="status" className={cn(CARD, 'divide-y divide-border-soft')}>
			<span className="sr-only">Reading {what}…</span>
			{[60, 75].map((w) => (
				<div key={w} aria-hidden className="flex items-center gap-3 px-4 py-3.5">
					<span className="h-7 w-7 shrink-0 rounded-full bg-[var(--bg-raised)]" />
					<span className="flex flex-1 flex-col gap-2">
						{[w, w - 25].map((width) => (
							<span
								key={width}
								className="h-2.5 max-w-md animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
								style={{ width: `${width}%` }}
							/>
						))}
					</span>
				</div>
			))}
			{slow && (
				<p className="m-0 px-4 py-3 text-[13px] text-muted-foreground">
					Still loading. {isBrowserHost() ? serverName() : 'The Ikenga server'} is slow to answer.
				</p>
			)}
		</div>
	);
}

/** The latest read failed. Says so, and how old the list under it is. */
export function LoadFailed<T>({ what, list }: { what: string; list: Loaded<T> }) {
	if (!list.error) return null;
	return (
		<Note
			tone="failed"
			data-load-failed=""
			title={`Couldn’t load ${what}`}
			action={
				<PanelButton kind="outline" onClick={() => void list.reload()} disabled={list.loading}>
					Try again
				</PanelButton>
			}
		>
			{whyFailed(list.error)}
			{list.at !== null && ` This list is from ${clock(list.at)} and can’t be changed now.`}
		</Note>
	);
}

export function Initial({ name }: { name: string }) {
	return (
		<span
			aria-hidden
			className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-border bg-[var(--bg-raised)] text-xs font-semibold text-foreground"
		>
			{(Array.from(name.trim())[0] ?? '?').toUpperCase()}
		</span>
	);
}

/** One thing in a card: who or what, words about it, and what to do. */
export function PersonRow({
	mark,
	title,
	children,
	action,
	...rest
}: {
	mark: ReactNode;
	title: ReactNode;
	children?: ReactNode;
	action?: ReactNode;
} & Omit<ComponentProps<'div'>, 'title'>) {
	return (
		<div {...rest} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
			{mark}
			<div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
				<div className="text-[13px] font-medium text-foreground">{title}</div>
				{children && <div className="pt-0.5 text-[13px] text-muted-foreground">{children}</div>}
			</div>
			{action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
		</div>
	);
}

/** A table in a card. It scrolls sideways when the pane is narrow. */
export function Table({
	label,
	columns,
	buttons = true,
	children,
}: {
	label: string;
	columns: readonly string[];
	/** The last column holds the buttons, on the right. */
	buttons?: boolean;
	children: ReactNode;
}) {
	return (
		<div className={cn(CARD, 'overflow-x-auto')}>
			<table aria-label={label} className="w-full border-collapse text-left text-[13px]">
				<thead>
					<tr>
						{columns.map((c, i) => (
							<th
								key={c}
								scope="col"
								className={cn(
									'px-3 py-2.5 first:pl-4 last:pr-4 text-xs font-medium text-muted-foreground',
									'whitespace-nowrap',
									buttons && i === columns.length - 1 && `text-right ${PINNED}`
								)}
							>
								{c}
							</th>
						))}
					</tr>
				</thead>
				<tbody>{children}</tbody>
			</table>
		</div>
	);
}

/** The buttons stay in view while a narrow table scrolls under them. */
const PINNED = 'sticky right-0 bg-[var(--bg-surface)]';
export const ROW = 'border-t border-border-soft';
export const CELL = 'px-3 py-3 first:pl-4 last:pr-4 align-middle text-foreground break-words';
export const CELL_QUIET = cn(CELL, 'text-muted-foreground');
export const CELL_ACT = cn(CELL_QUIET, PINNED, 'text-right [&>button]:-mr-3');
/** The button a cell's menu opens from. */
export const CELL_MENU =
	'inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-raised)] px-2.5 text-left text-xs font-medium text-foreground outline-none hover:bg-[var(--bg-sunken)] disabled:cursor-not-allowed disabled:opacity-60';

/** A menu of choices, each with a line about it, and a tick by the current. */
export function ChoiceMenu({
	value,
	options,
	onPick,
}: {
	value: string;
	options: ReadonlyArray<{ id: string; label: string; sub: string }>;
	onPick: (id: string) => void;
}) {
	return (
		<DropdownMenuContent align="start" className="w-80 border-[var(--edge)] bg-[var(--bg-raised)]">
			<DropdownMenuRadioGroup value={value} onValueChange={onPick}>
				{options.map((o) => (
					<DropdownMenuRadioItem
						key={o.id}
						value={o.id}
						className="flex-col items-start gap-0.5 text-[13px] [&>span:first-child]:hidden"
					>
						{o.id === value && <Check aria-hidden className="absolute left-2 top-2 h-4 w-4" />}
						<span>{o.label}</span>
						<span className="text-xs text-muted-foreground">{o.sub}</span>
					</DropdownMenuRadioItem>
				))}
			</DropdownMenuRadioGroup>
		</DropdownMenuContent>
	);
}

/** What to run so another device can connect. */
export function HowToReach() {
	return (
		<>
			To let your other devices in, start{' '}
			<code className="font-mono text-xs text-foreground">ikenga-server --host</code> with this
			computer’s Tailscale address, or put it behind{' '}
			<code className="font-mono text-xs text-foreground">tailscale serve</code>.
		</>
	);
}

/** A link that leads to another page, in the look of a button. */
export const LINK_BUTTON =
	'inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-raised)] px-3 text-[13px] font-medium text-foreground hover:bg-[var(--bg-sunken)]';

export const FIELD =
	'h-8 w-full rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2.5 text-[13px] text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60';
export const LABEL = 'text-[13px] font-medium text-foreground';
export const HINT = 'm-0 text-xs leading-relaxed text-muted-foreground';
export const FIELD_ERROR = 'm-0 text-xs leading-relaxed text-[var(--danger-text)]';

/** One choice of a few, each with a line about it. Arrow keys move. */
export function RadioCards<T extends string>({
	legend,
	value,
	options,
	onChange,
	disabled,
}: {
	legend: string;
	value: T;
	options: ReadonlyArray<{ id: T; label: string; sub: string }>;
	onChange: (id: T) => void;
	disabled?: boolean;
}) {
	const name = useId();
	return (
		<fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0">
			<legend className={cn(LABEL, 'mb-1.5 p-0')}>{legend}</legend>
			{options.map((o) => (
				<label
					key={o.id}
					className={cn(
						'flex cursor-pointer gap-3 rounded-[var(--radius-md)] border px-3 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[:focus-visible]:outline-solid',
						value === o.id ? 'border-foreground bg-[var(--bg-sunken)]' : 'border-[var(--edge)]'
					)}
				>
					<input
						type="radio"
						name={name}
						value={o.id}
						// Read as its name, then the line about it; not both as one name.
						aria-labelledby={`${name}-${o.id}-name`}
						aria-describedby={`${name}-${o.id}`}
						checked={value === o.id}
						onChange={() => onChange(o.id)}
						className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--fg)] outline-none"
					/>
					<span className="min-w-0">
						<span id={`${name}-${o.id}-name`} className="block text-[13px] text-foreground">
							{o.label}
						</span>
						<span id={`${name}-${o.id}`} className="block text-xs text-muted-foreground">
							{o.sub}
						</span>
					</span>
				</label>
			))}
		</fieldset>
	);
}

/** The look of every dialog here. */
export const DIALOG = `${D05_FOCUS} max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto border-[var(--edge)] bg-[var(--bg-surface)] p-0 text-foreground sm:max-w-[440px]`;
export const DIALOG_BODY = 'flex flex-col gap-4 px-5 pt-4 pb-5 text-[13px] leading-relaxed';

export function DialogHead({ title, children }: { title: ReactNode; children?: ReactNode }) {
	return (
		<DialogHeader className="gap-1.5 px-5 pt-5 pr-12 text-left">
			<DialogTitle
				className="text-xl font-semibold leading-tight [overflow-wrap:anywhere]"
				style={{ fontFamily: 'var(--font-display)' }}
			>
				{title}
			</DialogTitle>
			{children && (
				<DialogDescription className="text-[13px] leading-relaxed">{children}</DialogDescription>
			)}
		</DialogHeader>
	);
}

export function DialogFoot({ children }: { children: ReactNode }) {
	return (
		<DialogFooter className="flex-row flex-wrap justify-end border-t border-border-soft px-5 py-3">
			{children}
		</DialogFooter>
	);
}

/** Asks before something that takes access away, or gives it back. Focus
 *  starts on keeping. */
export function ConfirmDialog({
	open,
	state,
	title,
	children,
	fields,
	keep,
	act,
	acting,
	busy,
	error,
	byPerson = false,
	kind = 'danger',
	onClose,
	onConfirm,
}: {
	open: boolean;
	/** Names the dialog for tests and `iyke`. */
	state: string;
	title: string;
	children: ReactNode;
	/** What has to be filled in first. */
	fields?: ReactNode;
	keep: string;
	act: string;
	acting: string;
	busy: boolean;
	error: string | null;
	/** A person's to press: a click by an agent or a package does nothing. */
	byPerson?: boolean;
	kind?: 'danger' | 'primary';
	onClose: () => void;
	onConfirm: () => void;
}) {
	const keepRef = useRef<HTMLButtonElement>(null);
	return (
		<Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent
				data-state={state}
				showCloseButton={false}
				className={DIALOG}
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					keepRef.current?.focus();
				}}
			>
				<DialogHead title={title} />
				<DialogDescription asChild>
					<div className={cn(DIALOG_BODY, 'gap-2 pt-2 text-foreground')}>{children}</div>
				</DialogDescription>
				{fields && <div className={cn(DIALOG_BODY, 'pt-0')}>{fields}</div>}
				{error && (
					<p role="alert" className={cn(FIELD_ERROR, 'px-5 pb-4')}>
						{error}
					</p>
				)}
				<DialogFoot>
					<PanelButton ref={keepRef} kind="outline" disabled={busy} onClick={onClose}>
						{keep}
					</PanelButton>
					<PanelButton
						{...(byPerson ? personOnly : {})}
						kind={kind}
						disabled={busy}
						onClick={onConfirm}
					>
						{busy ? acting : act}
					</PanelButton>
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}
