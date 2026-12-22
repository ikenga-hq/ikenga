// One row of the "Needs you" panel. Presentational: the panel owns focus,
// keys, and what happened to a decision.

import type { ReactNode, Ref } from 'react';
import { cn } from '@/components/ui/utils';
import { askOf, requestSentence } from '@/lib/queries/needs-you';
import { formatRelativeTime } from '@/lib/relative-time';
import type { NotificationRow } from '@/lib/tauri-cmd';
import { ASK_HOLD_MS, askAfterDeadline, askDeadline, type NotificationActionButton } from './actions';
import { engineOf } from './asker';

export type RowButton = Omit<NotificationActionButton, 'id' | 'run'> & {
	id: NotificationActionButton['id'] | 'dismiss';
};

/** What became of an answer given here. */
export type Outcome =
	| { state: 'sending'; decision: 'allow' | 'deny' | 'dismiss' }
	| { state: 'done'; decision: 'allow' | 'deny' | 'dismiss' }
	| { state: 'refused'; message: string };

export const SENDING = {
	allow: 'Allowing…',
	deny: 'Denying…',
	dismiss: 'Dismissing…',
};
export const DONE = {
	allow: 'Allowed',
	deny: 'Denied',
	dismiss: 'Dismissed',
};

/** Diamond: waiting on you. Cross: ended badly. Two bars: on hold. Shape says
 *  it, not only colour. */
export function StateMark({
	kind,
}: {
	kind: 'waiting' | 'failed' | 'working' | 'done' | 'parked';
}) {
	return (
		<svg
			aria-hidden="true"
			width="12"
			height="12"
			viewBox="0 0 12 12"
			strokeWidth="2"
			className={cn(
				'shrink-0',
				kind === 'waiting' && 'fill-[var(--achievement-mark)] stroke-none',
				kind === 'failed' && 'fill-none stroke-[var(--danger-mark)]',
				kind === 'working' && 'fill-[var(--live-mark)] stroke-none',
				(kind === 'done' || kind === 'parked') && 'fill-none stroke-[var(--fg-muted)]'
			)}
		>
			{kind === 'waiting' && <path d="M6 .6 11.4 6 6 11.4.6 6Z" />}
			{kind === 'failed' && <path d="M2 2 10 10M10 2 2 10" />}
			{kind === 'working' && <circle cx="6" cy="6" r="4.5" />}
			{kind === 'parked' && <path d="M4 2v8M8 2v8" />}
			{kind === 'done' && <path d="M6 2a4 4 0 1 0 0 8a4 4 0 1 0 0-8Z" />}
		</svg>
	);
}

/** "4 min left to answer here. After that, answer in the terminal." */
export function TimeLeft({ row, now }: { row: NotificationRow; now: number }) {
	const deadline = askDeadline(row);
	if (deadline == null) return null;
	const left = deadline - now;
	const share = Math.max(0, Math.min(1, left / Math.max(ASK_HOLD_MS, deadline - row.createdAt)));
	const minutes = Math.floor(left / 60_000);
	const toTerminal = askAfterDeadline(row) === 'terminal';
	const over = toTerminal
		? 'The time to answer here is over. Answer in the terminal.'
		: 'The time to answer is over: it counts as Deny.';
	const then = toTerminal
		? 'left to answer here. After that, answer in the terminal.'
		: 'left to answer. After that it counts as Deny.';
	// A conversation's request waits for hours, a terminal's for minutes.
	const hours = Math.round(minutes / 60);
	const time =
		minutes < 1 ? 'Less than a minute' : minutes < 90 ? `${minutes} min` : `About ${hours} hours`;
	return (
		<div className="flex flex-col gap-1.5">
			<div aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-[var(--border)]">
				<div
					className="h-full rounded-full bg-[var(--achievement-mark)]"
					style={{ width: `${share * 100}%` }}
				/>
			</div>
			<p className="text-xs text-muted-foreground">
				{left <= 0 ? over : `${time} ${then}`}
			</p>
		</div>
	);
}

const LONG_LINES = 12;
const LONG_CHARS = 900;

/** The whole request. It wraps and is never cut; a long one scrolls, and then
 *  the box is a Tab stop so the keyboard can reach the rest. */
export function RequestText({ text }: { text: string }) {
	const long = text.length > LONG_CHARS || text.split('\n').length > LONG_LINES;
	const box =
		'rounded-[var(--radius-sm)] border border-border bg-[var(--bg-sunken)] px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring';
	const words = (
		<pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
			{text}
		</pre>
	);
	if (!long) return <div className={box}>{words}</div>;
	return (
		<section
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
			tabIndex={0}
			aria-label="The whole request"
			data-request-scroll=""
			className={cn(box, 'max-h-64 overflow-y-auto')}
		>
			{words}
		</section>
	);
}

export function PanelButton({
	kind,
	children,
	...rest
}: {
	kind: 'primary' | 'outline' | 'quiet' | 'danger';
	children: ReactNode;
} & React.ComponentProps<'button'>) {
	return (
		<button
			type="button"
			{...rest}
			className={cn(
				'inline-flex h-8 shrink-0 items-center rounded-[var(--radius-sm)] border px-3 text-[13px] font-medium outline-none transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]',
				kind === 'primary' &&
					'border-transparent bg-[var(--primary)] text-[var(--primary-fg)] hover:opacity-90',
				kind === 'danger' &&
					'border-transparent bg-[var(--danger-fill)] text-[var(--primary-fg)] hover:opacity-90',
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

/** One filled button per row at most; the first other one gets the outline. */
export function buttonKind(b: RowButton, i: number, all: readonly RowButton[]) {
	if (b.id === 'allow' || b.id === 'fix') return 'primary' as const;
	if (b.id === 'deny') return 'outline' as const;
	const filled = all.some((x) => x.id === 'allow' || x.id === 'fix');
	return !filled && i === 0 ? ('outline' as const) : ('quiet' as const);
}

export function NeedsYouRow({
	row,
	who,
	projectName,
	selected,
	tabIndex,
	now,
	buttons,
	blocked,
	outcome,
	over,
	onAct,
	onFocus,
	rowRef,
}: {
	row: NotificationRow;
	who: string;
	/** Named only when the list spans projects. */
	projectName: string | null;
	selected: boolean;
	tabIndex: number;
	now: number;
	buttons: readonly RowButton[];
	/** Why nobody can answer it from here. */
	blocked: string | null;
	outcome: Outcome | undefined;
	/** It left the list while a refusal was being read: kept, with no answer. */
	over: boolean;
	onAct: (id: RowButton['id']) => void;
	onFocus: () => void;
	rowRef: Ref<HTMLLIElement>;
}) {
	const isAsk = row.kind === 'permission';
	const ask = askOf(row);
	const failed = row.kind === 'run_failed' || row.kind === 'violation';
	const text = isAsk ? ask?.text || row.body : null;
	const labelId = `needs-you-${row.id}`;
	const settled = outcome?.state === 'done';
	const where = [projectName, isAsk ? ask?.cwd : null].filter(Boolean).join(' · ');
	return (
		<li
			ref={rowRef}
			tabIndex={tabIndex}
			aria-labelledby={labelId}
			data-needs-you-row={row.id}
			data-selected={selected ? 'true' : undefined}
			onFocus={onFocus}
			className={cn(
				'flex flex-col gap-2.5 border-t border-border-soft px-4 py-3.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
				selected && 'bg-[var(--bg-raised)]'
			)}
		>
			<div className="flex items-start gap-2">
				<span className="flex h-5 items-center">
					<StateMark kind={failed ? 'failed' : 'waiting'} />
				</span>
				<p
					id={labelId}
					className="min-w-0 flex-1 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]"
				>
					{isAsk && ask ? (
						<>
							<span className="font-mono font-medium">{who}</span> {requestSentence(row)}
						</>
					) : (
						row.title
					)}
					{row.count > 1 && !isAsk && (
						<span className="text-muted-foreground"> · {row.count} times</span>
					)}
				</p>
				<span className="shrink-0 text-xs leading-5 text-muted-foreground">
					{formatRelativeTime(row.updatedAt, now)}
				</span>
			</div>

			{text && <RequestText text={text} />}
			{isAsk && ask?.clipped && (
				<p className="text-xs text-[var(--danger-text)]">
					This request is too long to show whole. Read the rest in its session before you allow it.
				</p>
			)}
			{isAsk && ask?.says && (
				<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
					{engineOf(row)} says: {ask.says}
				</p>
			)}
			{!isAsk && row.body && (
				<p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
					{row.body}
				</p>
			)}
			{where && (
				<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">In {where}</p>
			)}

			{blocked && !settled && !over && <p className="text-xs text-foreground">{blocked}</p>}
			{!blocked && !settled && !over && buttons.some((b) => b.id === 'allow') && (
				<TimeLeft row={row} now={now} />
			)}

			{outcome?.state === 'refused' && (
				<p role="alert" className="text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]">
					Not done: {outcome.message}
				</p>
			)}
			{settled || outcome?.state === 'sending' ? (
				<p role="status" className="flex h-8 items-center text-[13px] text-muted-foreground">
					{outcome.state === 'sending' ? SENDING[outcome.decision] : DONE[outcome.decision]}
				</p>
			) : (
				buttons.length > 0 && (
					<div className="flex flex-wrap items-center gap-2">
						{buttons.map((b, i) => (
							<PanelButton
								key={b.id}
								data-needs-you-act={b.id}
								kind={buttonKind(b, i, buttons)}
								onClick={() => onAct(b.id)}
							>
								{b.label}
							</PanelButton>
						))}
					</div>
				)
			)}
		</li>
	);
}
