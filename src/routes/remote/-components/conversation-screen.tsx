// The remote client's conversation screen: one session or run, read only.
// Reading and drawing live in `lib/conversation` and `components/conversation`;
// this adds the phone's frame, the run's state and the scrolling.

import { ArrowLeft } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';

import { ConversationView } from '@/components/conversation/conversation-view';
import { type ChipTone, StatusChip } from '@/components/ui/status-chip';
import { type AccessStatus, disabledReason, parseAccessError } from '@/lib/access/client';
import { isRunLive } from '@/lib/conversation/model';
import { type ConversationSource, useConversation } from '@/lib/conversation/use-conversation';
import { chiCancel } from '@/lib/tauri-cmd';

import { runStatusLabel } from './remote-model';

/** How close to the end still counts as following along, in px. */
const NEAR_END = 80;

export function ScreenHead({
	title,
	onBack,
	touch,
	children,
}: {
	title: string;
	onBack: () => void;
	/** The three-tab phone's sizes. */
	touch?: boolean;
	children?: React.ReactNode;
}) {
	return (
		<header className="flex items-center gap-2 border-b border-[var(--border-soft)] px-2 py-1.5">
			<button
				type="button"
				aria-label="Back to sessions"
				onClick={onBack}
				className={`${touch ? 'size-11' : 'size-9'} grid flex-none place-items-center rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)]`}
			>
				<ArrowLeft className="size-4" />
			</button>
			<h1
				className={`m-0 min-w-0 flex-1 truncate font-semibold ${touch ? 'text-[16px]' : 'text-[length:var(--text-body-sm)]'}`}
			>
				{title}
			</h1>
			{children}
		</header>
	);
}

export function ConversationScreen({
	source,
	title,
	sessionLive,
	status,
	pendingAsks,
	onBack,
	onOpenInbox,
}: {
	source: ConversationSource;
	title: string | null;
	/** A Claude session's terminal is still running it. */
	sessionLive: boolean;
	status: AccessStatus;
	pendingAsks: number;
	onBack: () => void;
	onOpenInbox: () => void;
}) {
	const convo = useConversation(source, sessionLive);
	const { items, run } = convo;
	const runStatus = convo.status?.status ?? null;
	const live = runStatus ? isRunLive(runStatus) : sessionLive;
	const heading =
		title ?? (run ? `${run.engine_id} · ${run.brief || run.run_id.slice(0, 8)}` : 'Conversation');

	// Open at the latest turn and follow new ones, unless the reader has
	// scrolled up; loading earlier turns keeps what they were reading in place.
	const scroller = useRef<HTMLDivElement>(null);
	const following = useRef(true);
	const before = useRef<number | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when the turns change.
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		if (before.current !== null) {
			el.scrollTop += el.scrollHeight - before.current;
			before.current = null;
		} else if (following.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [items]);

	return (
		<>
			<ScreenHead title={heading} onBack={onBack}>
				{(runStatus || live) && (
					<StatusChip tone={chipTone(runStatus, live)} dot>
						{runStatus ? runStatusLabel(runStatus) : 'live'}
					</StatusChip>
				)}
			</ScreenHead>
			{pendingAsks > 0 && (
				<button
					type="button"
					onClick={onOpenInbox}
					className="border-b border-[var(--border-soft)] bg-[color-mix(in_srgb,var(--achievement)_7%,var(--bg-raised))] px-3 py-2 text-left text-[length:var(--text-micro)] text-[var(--fg)]"
				>
					{pendingAsks === 1 ? '1 approval is waiting' : `${pendingAsks} approvals are waiting`}.{' '}
					<span className="underline">Open the inbox</span>
				</button>
			)}
			<div
				ref={scroller}
				data-section="conversation"
				onScroll={(e) => {
					const el = e.currentTarget;
					following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
				}}
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3"
			>
				{convo.hasEarlier && (
					<button
						type="button"
						onClick={() => {
							before.current = scroller.current?.scrollHeight ?? null;
							convo.showEarlier();
						}}
						className="mb-3 w-full rounded-[var(--radius-sm)] border border-[var(--border)] py-2 text-[length:var(--text-micro)] text-[var(--fg-muted)]"
					>
						Show earlier
					</button>
				)}
				{convo.loading ? (
					<Note>Loading…</Note>
				) : items.length === 0 && !convo.error ? (
					<Note>{live ? 'Nothing written yet.' : 'This conversation is empty.'}</Note>
				) : (
					<ConversationView items={items} live={live} />
				)}
				{convo.textOnly && items.length > 0 && (
					<Note className="mt-3">
						{live
							? 'Showing the text written so far. Tool calls are not shown for this run.'
							: 'Showing the run’s text output. Tool calls are not shown for this run.'}
						{convo.status?.output_truncated ? ' It was cut because it is very long.' : ''}
					</Note>
				)}
			</div>
			{convo.status?.error && (
				<p
					role="alert"
					className="m-0 border-t border-[var(--border-soft)] px-3 py-2 text-[length:var(--text-micro)] text-[var(--danger)]"
				>
					{convo.status.error}
				</p>
			)}
			{convo.error && (
				<p
					role="alert"
					className="m-0 border-t border-[var(--border-soft)] px-3 py-2 text-[length:var(--text-micro)] text-[var(--danger)]"
				>
					{convo.error}
				</p>
			)}
			{runStatus && live && source.kind === 'run' && (
				<RunControls
					runId={source.runId}
					stuck={runStatus === 'awaiting_auth'}
					status={status}
					onStopped={convo.refresh}
				/>
			)}
		</>
	);
}

function chipTone(runStatus: string | null, live: boolean): ChipTone {
	if (runStatus === 'failed') return 'danger';
	if (runStatus === 'awaiting_auth') return 'warn';
	return live ? 'live' : 'muted';
}

/** Why a waiting run isn't moving, and the one thing that can be done to it. */
function RunControls({
	runId,
	stuck,
	status,
	onStopped,
}: {
	runId: string;
	stuck: boolean;
	status: AccessStatus;
	onStopped: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const blocked = disabledReason('chi_cancel', status);
	return (
		<div className="flex flex-col gap-2 border-t border-[var(--border-soft)] px-3 py-2.5">
			{stuck && (
				<p role="status" className="m-0 text-[length:var(--text-micro)] text-[var(--fg)]">
					This run asked for permission, and nobody can answer it: a run can't take answers once it
					has started. It may go on without that tool, or wait until you stop it. For work that
					needs approvals, use Claude in a terminal.
				</p>
			)}
			<button
				type="button"
				disabled={busy || Boolean(blocked)}
				onClick={async () => {
					setBusy(true);
					setError(null);
					try {
						await chiCancel(runId);
						onStopped();
					} catch (e) {
						setError(parseAccessError(e).message);
					} finally {
						setBusy(false);
					}
				}}
				className="min-h-9 self-start rounded-[var(--radius-sm)] border border-[var(--border)] px-3 text-[length:var(--text-micro)] font-medium text-[var(--fg)] disabled:opacity-45"
			>
				Stop run
			</button>
			{blocked && (
				<p className="m-0 text-[length:var(--text-micro)] text-[var(--fg-faint)]">{blocked}</p>
			)}
			{error && (
				<p role="alert" className="m-0 text-[length:var(--text-micro)] text-[var(--danger)]">
					{error}
				</p>
			)}
		</div>
	);
}

function Note({ className, children }: { className?: string; children: React.ReactNode }) {
	return (
		<p className={`m-0 text-[length:var(--text-micro)] text-[var(--fg-muted)] ${className ?? ''}`}>
			{children}
		</p>
	);
}
