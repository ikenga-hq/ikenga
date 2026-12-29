// What needs you, at the top of Home: the panel's rows in a wider, shorter
// form, with the same answers. One thing differs. A request too long to read
// in two lines offers "Read it all" (the panel) in place of Allow: nobody
// should allow a command they were only shown the start of.

import { useQueryClient } from '@tanstack/react-query';
import { type FocusEvent, useLayoutEffect, useRef } from 'react';
import { SpendAnswer } from '@/components/spending/answer';
import { runCommand } from '@/lib/keymap/commands';
import { askOf, type NeedsYou, requestSentence } from '@/lib/queries/needs-you';
import { invalidateSpending } from '@/lib/queries/spending';
import { formatRelativeTime } from '@/lib/relative-time';
import { useShellStore } from '@/lib/shell/shell-store';
import { spendAskOf } from '@/lib/spending';
import type { NotificationRow } from '@/lib/tauri-cmd';
import { askAfterDeadline, askDeadline } from '@/shell/notifications/actions';
import { useAskerNames } from '@/shell/notifications/asker';
import {
	buttonKind,
	DONE,
	PanelButton,
	type RowButton,
	SENDING,
	StateMark,
} from '@/shell/notifications/needs-you-row';
import { type Answers, useAnswers } from '@/shell/notifications/use-answers';
import { CARD } from './section';
import { lasting } from './words';

const MOST = 5;
const READABLE_CHARS = 220;
const READABLE_LINES = 3;

const openPanel = () => void runCommand({ command: 'needs-you.open', source: 'palette' });

/** The request can be read in full right here. */
export function readsWhole(row: NotificationRow): boolean {
	const ask = askOf(row);
	if (!ask) return false;
	return (
		!ask.clipped &&
		ask.text.length <= READABLE_CHARS &&
		ask.text.split('\n').length <= READABLE_LINES
	);
}

function timeText(row: NotificationRow, now: number): string {
	const deadline = askDeadline(row);
	if (deadline != null) {
		const left = deadline - now;
		if (askAfterDeadline(row) === 'terminal')
			return left > 0 ? `${lasting(left)} left to answer here` : 'answer in the terminal';
		return left > 0 ? `${lasting(left)} left, then it counts as Deny` : 'its time is over: Deny';
	}
	return row.kind === 'permission'
		? `waiting ${lasting(now - row.createdAt)}`
		: formatRelativeTime(row.updatedAt, now);
}

function NeedsRow({
	row,
	who,
	project,
	now,
	answers,
	onAct,
}: {
	row: NotificationRow;
	who: string;
	project: string | null;
	now: number;
	answers: Answers;
	onAct: (id: RowButton['id']) => void;
}) {
	const qc = useQueryClient();
	const spend = row.can_decide !== false && !answers.isOver(row) ? spendAskOf(row) : null;
	const isAsk = row.kind === 'permission' && !spendAskOf(row);
	const ask = askOf(row);
	const whole = !isAsk || readsWhole(row);
	const over = answers.isOver(row);
	const outcome = answers.outcomeOf(row);
	const blocked = over ? null : answers.blockedReason(row, now);
	const failed = row.kind === 'run_failed' || row.kind === 'violation';
	const all = answers.buttonsFor(row, now);
	const offered = whole ? all : all.filter((b) => b.id !== 'allow');
	const text = isAsk ? ask?.text || row.body : row.body;
	const facts = [over ? null : timeText(row, now), project].filter(Boolean).join(' · ');
	const labelId = `home-needs-${row.id}`;
	const settled = outcome?.state === 'sending' || outcome?.state === 'done';
	return (
		<li
			tabIndex={-1}
			aria-labelledby={labelId}
			data-home-needs={row.id}
			className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
		>
			<StateMark kind={failed ? 'failed' : 'waiting'} />
			<div className="flex min-w-[14rem] flex-1 flex-col gap-0.5">
				<p id={labelId} className="text-sm text-foreground [overflow-wrap:anywhere]">
					{isAsk && ask ? (
						<>
							<span className="font-mono text-[13px] font-medium">{who}</span>{' '}
							{requestSentence(row)}
						</>
					) : (
						row.title
					)}
				</p>
				{text && (
					<p
						className={
							whole
								? `whitespace-pre-wrap text-[13px] text-foreground [overflow-wrap:anywhere] ${isAsk ? 'font-mono text-xs' : 'text-muted-foreground'}`
								: 'line-clamp-2 font-mono text-xs text-foreground [overflow-wrap:anywhere]'
						}
					>
						{text}
					</p>
				)}
				{isAsk && ask?.says && (
					<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
						Claude says: {ask.says}
					</p>
				)}
				{facts && <p className="text-xs text-muted-foreground">{facts}</p>}
				{blocked && <p className="text-xs text-foreground">{blocked}</p>}
				{outcome?.state === 'refused' && (
					<p role="alert" className="text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]">
						Not done: {outcome.message}
					</p>
				)}
			</div>
			{settled ? (
				<p role="status" className="flex h-8 items-center text-[13px] text-muted-foreground">
					{outcome.state === 'sending' ? SENDING[outcome.decision] : DONE[outcome.decision]}
				</p>
			) : spend ? (
				<SpendAnswer
					requestId={spend.requestId}
					limitUsd={spend.limitUsd}
					about={row.title}
					onAnswered={() => void invalidateSpending(qc)}
				>
					{offered.map((b) => (
						<PanelButton key={b.id} kind="quiet" onClick={() => onAct(b.id)}>
							{b.label}
						</PanelButton>
					))}
				</SpendAnswer>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					{/* Quiet first, so the main answer is always at the edge. */}
					{[...offered].reverse().map((b) => (
						<PanelButton
							key={b.id}
							data-needs-you-act={b.id}
							kind={buttonKind(b, offered.indexOf(b), offered)}
							onClick={() => onAct(b.id)}
						>
							{b.label}
						</PanelButton>
					))}
					{!whole && !over && all.some((b) => b.id === 'allow') && (
						<PanelButton kind="primary" onClick={openPanel}>
							Read it all
						</PanelButton>
					)}
				</div>
			)}
		</li>
	);
}

export function NeedsList({ needs, now }: { needs: NeedsYou; now: number }) {
	const answers = useAnswers(needs);
	const nameOf = useAskerNames(answers.rows);
	const projects = useShellStore((s) => s.projects);
	const activeId = useShellStore((s) => s.activeProjectId);
	const listRef = useRef<HTMLUListElement | null>(null);
	/** The row holding focus, so its leaving doesn't drop the keyboard. */
	const focused = useRef<string | null>(null);
	const shown = answers.rows.slice(0, MOST);
	const more = answers.rows.length - shown.length;

	useLayoutEffect(() => {
		const id = focused.current;
		if (id == null || shown.some((r) => String(r.id) === id)) return;
		focused.current = null;
		listRef.current?.focus();
	}, [shown]);

	if (shown.length === 0) return null;
	return (
		<div className={CARD}>
			<ul
				ref={listRef}
				tabIndex={-1}
				aria-label="What needs you"
				className="divide-y divide-border-soft outline-none"
				onFocus={(e: FocusEvent<HTMLElement>) => {
					focused.current =
						e.target.closest<HTMLElement>('[data-home-needs]')?.dataset.homeNeeds ?? null;
				}}
				onBlur={(e) => {
					// Leaving for something else, not because the row was removed.
					if (e.relatedTarget) focused.current = null;
				}}
			>
				{shown.map((row) => (
					<NeedsRow
						key={row.id}
						row={row}
						who={nameOf(row)}
						project={
							row.projectId && row.projectId !== activeId
								? (projects.find((p) => p.id === row.projectId)?.display_name ?? null)
								: null
						}
						now={now}
						answers={answers}
						onAct={(id) =>
							void answers.act(row, id, {
								onSend: () =>
									listRef.current
										?.querySelector<HTMLElement>(`[data-home-needs="${row.id}"]`)
										?.focus(),
							})
						}
					/>
				))}
			</ul>
			{more > 0 && (
				<button
					type="button"
					onClick={openPanel}
					className="w-full border-t border-border-soft px-4 py-2.5 text-left text-[13px] text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
				>
					{more} more
				</button>
			)}
		</div>
	);
}
