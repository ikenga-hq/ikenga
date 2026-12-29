// `/remote` — the remote client (G-ACCESS §3.12, P-21; D-05
// `remote-client`). WP-74b.
//
// The 390 px Companion view a paired phone boots into when its grant is below
// `full`: Sessions, the Permission inbox, the Tool feed and the dispatch bar.
// No pane tree, no Explorer, no settings — a phone is for answering and
// instructing, not for editing. A `full` device or a password session gets
// the full shell and can still open `/remote` by hand.
//
// A session row opens its conversation read-only (`conversation-screen.tsx`)
// and *New run* starts one (`new-run.tsx`); both are screens of this same page
// (`use-remote-view.ts`).
//
// Every control that needs a cap this credential lacks is disabled with the
// reason (`disabledReason`, §1.5); the daemon or broker decides regardless.

import { ChevronRight, Plus, Send } from 'lucide-react';
import { type FormEvent, lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';

import { StatusChip } from '@/components/ui/status-chip';
import {
	type AccessStatus,
	accessDeviceRevoke,
	accessStatus,
	disabledReason,
	parseAccessError,
} from '@/lib/access/client';
import { fetchStatuslineSnapshots } from '@/lib/iyke/terminal-hooks';
import { closeResolvedNotifications, OPEN_NOTIFICATIONS_EVENT } from '@/lib/pwa/deeplink';
import type { ConversationSource } from '@/lib/conversation/use-conversation';
import { useOnline } from '@/lib/pwa/use-online';
import { spendAskOf } from '@/lib/spending';
import {
	chiList,
	chiResume,
	notificationsList,
	ptyForeground,
	ptyForegroundSnapshot,
	ptyTerminalList,
	terminalSay,
} from '@/lib/tauri-cmd';
import { CANT_TELL, cantTell } from '@/terminal/agent-cli';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { D05_FOCUS } from '@/shell/people/focus';
import { InstallHint } from '@/shell/pwa/install-hint';
import { PushNudge } from '@/shell/pwa/push-nudge';
import { PushOpenNotice, usePushOpenHandling } from '@/shell/pwa/push-open';
import { PwaUpdateBanner } from '@/shell/pwa/pwa-update-banner';

import { ConversationScreen } from './conversation-screen';
import { RemoteInbox, SectionHead } from './inbox';
import { NewRunScreen } from './new-run';
import {
	type AnnotatedRow,
	credentialLine,
	dispatchTargets,
	foregroundRefusal,
	NO_AGENT_TARGET,
	type SessionReport,
	type SessionRow,
	sessionRows,
} from './remote-model';
import { useRemoteView } from './use-remote-view';

const POLL_MS = 3000;

export const TOOL_FEED_NOTE =
	'Tool calls stay on the computer for now; they reach paired devices with the ask relay.';

// Loads with the first phone that has conversations on; it reuses the pieces
// below, so it can't be a static import.
const PhoneClient = lazy(() => import('./phone-client'));

export function useRemoteData() {
	const [status, setStatus] = useState<AccessStatus | null>(null);
	const [sessions, setSessions] = useState<SessionRow[]>([]);
	const [asks, setAsks] = useState<AnnotatedRow[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [connected, setConnected] = useState(true);

	const refresh = useCallback(async () => {
		try {
			const st = await accessStatus();
			setStatus(st);
			setConnected(true);
			const [terms, runs, rows, spending, foreground, reports] = await Promise.all([
				ptyTerminalList().catch(() => []),
				chiList(null, 20).catch(() => []),
				notificationsList({ kinds: ['permission'], limit: 20 }).catch(() => []),
				notificationsList({ kinds: ['system'], needsYou: true, limit: 20 }).catch(() => []),
				ptyForegroundSnapshot().catch(() => ({})),
				fetchStatuslineSnapshots<SessionReport>().catch(() => null),
			]);
			setSessions(sessionRows(terms, runs, foreground, reports));
			setAsks([...rows, ...spending.filter(spendAskOf)] as AnnotatedRow[]);
			// plans/pwa S4 §7: drop "Approval needed" notifications for asks
			// already answered (here or on another device).
			void closeResolvedNotifications(rows).catch(() => 0);
			setError(null);
		} catch (e) {
			setConnected(false);
			setError(parseAccessError(e).message);
		}
	}, []);

	useEffect(() => {
		void refresh();
		const t = setInterval(() => void refresh(), POLL_MS);
		return () => clearInterval(t);
	}, [refresh]);

	return { status, sessions, asks, error, connected, refresh };
}

/** Three tabs while conversations are on; the single screen otherwise. */
export function RemoteClient() {
	const conversations = useConversationsEnabled();
	if (!conversations) return <ClassicRemoteClient />;
	return (
		<Suspense fallback={null}>
			<PhoneClient />
		</Suspense>
	);
}

function ClassicRemoteClient() {
	const { status, sessions, asks, error, connected, refresh } = useRemoteData();
	const online = useOnline();
	const host = typeof window === 'undefined' ? '' : window.location.host;
	const { view, open, goHome } = useRemoteView();
	// A notification tap lands here on a phone: a run's opens that run, an
	// ask's goes to the inbox (which is on the home screen).
	const openRun = useCallback(
		(runId: string) => open({ kind: 'conversation', source: { kind: 'run', runId }, title: null }),
		[open]
	);
	usePushOpenHandling({ openRun });
	useEffect(() => {
		window.addEventListener(OPEN_NOTIFICATIONS_EVENT, goHome);
		return () => window.removeEventListener(OPEN_NOTIFICATIONS_EVENT, goHome);
	}, [goHome]);

	if (status && (view.kind === 'new-run' || view.kind === 'conversation')) {
		const back = () => window.history.back();
		return (
			<div
				data-state="remote-client"
				className={`${D05_FOCUS} grid h-dvh justify-items-center bg-[var(--bg-base)] sm:py-6`}
			>
				<div className="flex h-full min-h-0 w-full max-w-[390px] flex-col overflow-hidden border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--fg)] sm:rounded-xl sm:border">
					{view.kind === 'new-run' ? (
						<NewRunScreen
							status={status}
							onBack={back}
							onStarted={(runId) => {
								open(
									{ kind: 'conversation', source: { kind: 'run', runId }, title: null },
									{ replace: true }
								);
								void refresh();
							}}
						/>
					) : (
						<ConversationScreen
							key={JSON.stringify(view.source)}
							source={view.source}
							title={view.title}
							sessionLive={isSessionLive(sessions, view.source)}
							status={status}
							pendingAsks={asks.filter((a) => !a.resolvedAt).length}
							onBack={back}
							onOpenInbox={goHome}
						/>
					)}
				</div>
			</div>
		);
	}

	return (
		<div
			data-state="remote-client"
			className={`${D05_FOCUS} grid min-h-dvh justify-items-center bg-[var(--bg-base)] sm:py-6`}
		>
			<div className="flex min-h-dvh w-full max-w-[390px] flex-col overflow-hidden border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--fg)] sm:min-h-0 sm:rounded-xl sm:border">
				<PwaUpdateBanner />
				<header className="flex items-start gap-2 px-3 py-2.5">
					<div className="min-w-0">
						<div className="truncate text-[length:var(--text-body-sm)] font-semibold">
							{status?.principal.username ?? 'Ikenga'}
						</div>
						<div className="truncate font-mono text-[length:var(--text-micro)] text-[var(--fg-muted)]">
							{host}
							{status ? ` · ${credentialLine(status)}` : ''}
						</div>
					</div>
					<span className="ml-auto">
						<StatusChip tone={connected ? 'live' : 'warn'} dot>
							{connected ? 'connected' : online ? 'reconnecting' : 'offline'}
						</StatusChip>
					</span>
				</header>

				<section data-section="sessions" aria-label="Sessions">
					<SectionHead title="Sessions" right={String(sessions.length)} />
					<ul className="m-0 list-none p-0">
						{sessions.length === 0 && (
							<li className="px-3 py-2 text-[length:var(--text-micro)] text-[var(--fg-muted)]">
								No sessions running.
							</li>
						)}
						{sessions.map((s) => (
							<SessionItem
								key={s.id}
								row={s}
								onOpen={(source) => open({ kind: 'conversation', source, title: s.label })}
							/>
						))}
					</ul>
					{status && <NewRunButton status={status} onClick={() => open({ kind: 'new-run' })} />}
				</section>

				{status && <RemoteInbox rows={asks} status={status} onDecided={() => void refresh()} />}

				<section data-section="tool-feed" aria-label="Tool feed">
					<SectionHead title="Tool feed" />
					<p className="m-0 px-3 py-2 text-[length:var(--text-micro)] leading-relaxed text-[var(--fg-muted)]">
						{TOOL_FEED_NOTE}
					</p>
				</section>

				<div className="flex-1" />
				{error && (
					<p role="alert" className="m-0 px-3 py-1 text-[11px] text-[var(--danger)]">
						{connected || online
							? error
							: "Can't reach the Ikenga server — this device is offline."}
					</p>
				)}
				<PushOpenNotice className="border-t border-[var(--border-soft)] px-3 py-2" />
				<PushNudge className="border-t border-[var(--border-soft)] px-3 py-2.5" />
				<InstallHint className="border-t border-[var(--border-soft)] px-3 py-2" />
				{status && <DispatchBar status={status} sessions={sessions} />}
				{status && <ForgetDevice status={status} />}
			</div>
		</div>
	);
}

/** Whether a terminal is still running the session on screen. */
export function isSessionLive(sessions: SessionRow[], source: ConversationSource): boolean {
	return sessions.some(
		(s) =>
			s.tone === 'live' &&
			'source' in s.conversation &&
			s.conversation.source.kind === 'claude' &&
			source.kind === 'claude' &&
			s.conversation.source.sessionId === source.sessionId
	);
}

/** One session. Opens its conversation, or says why it can't. */
export function SessionItem({
	row,
	onOpen,
	touch,
}: {
	row: SessionRow;
	/** The three-tab phone's sizes. */
	touch?: boolean;
	onOpen: (source: ConversationSource) => void;
}) {
	const [explain, setExplain] = useState(false);
	const { conversation } = row;
	const readable = 'source' in conversation;
	return (
		<li className="border-b border-[var(--border-soft)] last:border-b-0">
			<button
				type="button"
				aria-expanded={readable ? undefined : explain}
				onClick={() => (readable ? onOpen(conversation.source) : setExplain((v) => !v))}
				className={`flex w-full items-center gap-2 px-3 py-2 text-left font-mono -outline-offset-2 ${touch ? 'min-h-12 text-[13px]' : 'min-h-10 text-[length:var(--text-micro)]'}`}
			>
				<span
					aria-hidden
					className={`h-1.5 w-1.5 flex-none rounded-full ${row.tone === 'live' ? 'bg-[var(--live)]' : row.tone === 'warn' ? 'bg-[var(--warning,var(--danger))]' : 'bg-[var(--fg-faint)]'}`}
				/>
				<span className="truncate text-[var(--fg)]">{row.label}</span>
				<span className="ml-auto flex-none text-[var(--fg-muted)]">{row.detail}</span>
				{readable && (
					<ChevronRight aria-hidden className="size-3.5 flex-none text-[var(--fg-faint)]" />
				)}
			</button>
			{!readable && explain && (
				<p className="m-0 px-3 pb-2 text-[length:var(--text-micro)] text-[var(--fg-muted)]">
					{conversation.reason}
				</p>
			)}
		</li>
	);
}

export function NewRunButton({ status, onClick }: { status: AccessStatus; onClick: () => void }) {
	const blocked = disabledReason('chi_run', status);
	return (
		<div className="flex items-center gap-2 border-t border-[var(--border-soft)] px-3 py-2">
			<button
				type="button"
				disabled={Boolean(blocked)}
				onClick={onClick}
				className="inline-flex min-h-9 flex-none items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] px-3 text-[length:var(--text-micro)] font-medium text-[var(--fg)] disabled:opacity-45"
			>
				<Plus aria-hidden className="size-3.5" />
				New run
			</button>
			{blocked && (
				<span className="text-[length:var(--text-micro)] text-[var(--fg-faint)]">{blocked}</span>
			)}
		</div>
	);
}

export function DispatchBar({
	status,
	sessions,
	placeholder = 'Dispatch an instruction…',
}: {
	status: AccessStatus;
	sessions: SessionRow[];
	placeholder?: string;
}) {
	const targets = useMemo(() => dispatchTargets(sessions), [sessions]);
	// No implicit default: the user picks a target for every send.
	const [target, setTarget] = useState<string>('');
	const [text, setText] = useState('');
	const [note, setNote] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const chosen = targets.find((t) => t.key === target);
	const blocked = disabledReason(chosen?.kind === 'chi' ? 'chi_resume' : 'pty_write', status);
	const pickBlocked =
		disabledReason('pty_write', status) !== null && disabledReason('chi_resume', status) !== null;
	const empty = targets.length === 0;

	const send = async (e: FormEvent) => {
		e.preventDefault();
		if (!chosen || !text.trim() || blocked || busy) return;
		setBusy(true);
		try {
			if (chosen.kind === 'pty') {
				// The foreground can change between picking and sending (the agent
				// exits back to its shell). Re-read it right before the write and
				// refuse unless an agent CLI is still in front.
				const refusal = foregroundRefusal(chosen, await ptyForeground(chosen.ptyId));
				if (refusal) {
					setTarget('');
					setNote(refusal);
					return;
				}
				const { queued } = await terminalSay(chosen.ptyId, {
					text,
					context: null,
					launched: chosen.agent,
					person: true,
				});
				if (queued) {
					setText('');
					setTarget('');
					setNote(`Queued for ${chosen.label}.`);
					return;
				}
			} else {
				const res = await chiResume(chosen.runId, text);
				if (res.status === 'failed' || res.error) {
					setNote(res.error ?? `Chi run ${res.status}`);
					return;
				}
			}
			setText('');
			setTarget('');
			setNote(`Sent to ${chosen.label}.`);
		} catch (err) {
			setNote(parseAccessError(err).message);
		} finally {
			setBusy(false);
		}
	};

	const hint = empty
		? NO_AGENT_TARGET
		: blocked
			? blocked
			: chosen
				? chosen.kind === 'pty' && cantTell(chosen.agent)
					? CANT_TELL
					: `↵ send to ${chosen.label}`
				: 'Choose an agent to send to';

	return (
		<form
			onSubmit={send}
			aria-label="Dispatch"
			data-dispatch={blocked || empty ? 'disabled' : 'enabled'}
			className="border-t border-[var(--border-soft)] px-3 py-2.5"
		>
			<select
				aria-label="Send to"
				value={chosen?.key ?? ''}
				onChange={(e) => {
					setTarget(e.target.value);
					setNote(null);
				}}
				disabled={empty || pickBlocked}
				className="mb-2 max-w-full rounded-full border border-[var(--border)] bg-[var(--bg-sunken)] px-2.5 py-1 font-mono text-[length:var(--text-micro)] text-[var(--fg)]"
			>
				<option value="">{empty ? 'no agent to send to' : 'Choose an agent…'}</option>
				{targets.map((t) => (
					<option key={t.key} value={t.key}>
						{t.label}
					</option>
				))}
			</select>
			<div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-sunken)] px-2.5">
				<input
					aria-label="Dispatch an instruction"
					value={text}
					onChange={(e) => setText(e.target.value)}
					placeholder={blocked ?? placeholder}
					disabled={Boolean(blocked) || empty}
					className="min-w-0 flex-1 bg-transparent py-2 text-[length:var(--text-body-sm)] text-[var(--fg)] outline-none"
				/>
				<button
					type="submit"
					aria-label="Send to session"
					disabled={Boolean(blocked) || !text.trim() || !chosen || busy}
					className="text-[var(--fg-muted)] hover:text-[var(--fg)] disabled:opacity-40"
				>
					<Send className="h-4 w-4" />
				</button>
			</div>
			<p role="status" className="m-0 mt-1 text-[length:var(--text-micro)] text-[var(--fg-faint)]">
				{note ?? hint}
			</p>
		</form>
	);
}

export function ForgetDevice({ status }: { status: AccessStatus }) {
	const [confirming, setConfirming] = useState(false);
	const id = status.credential.deviceId;
	if (status.credential.via !== 'device' || !id) return null;
	return (
		<div className="flex items-center gap-2 border-t border-[var(--border-soft)] px-3 py-2 text-[length:var(--text-micro)] text-[var(--fg-muted)]">
			{confirming ? (
				<>
					<span>This device loses access at once.</span>
					<button
						type="button"
						className="ml-auto text-[var(--danger)]"
						onClick={async () => {
							try {
								await accessDeviceRevoke(id);
							} finally {
								window.location.assign('/remote/pair');
							}
						}}
					>
						Forget it
					</button>
					<button type="button" onClick={() => setConfirming(false)}>
						Keep
					</button>
				</>
			) : (
				<button type="button" className="ml-auto" onClick={() => setConfirming(true)}>
					Forget this device
				</button>
			)}
		</div>
	);
}
