// The phone, while conversations are on (docs/chat/spec.md §9.4): Needs you,
// Chats and Projects, and one conversation at a time. Everything the earlier
// single screen could do is still here: terminals and runs are under Chats,
// and sending to a running agent, starting a one-off run, the tool feed and
// forgetting the device are behind More.

import {
	ChevronRight,
	Clock,
	Ellipsis,
	Folder,
	MessageSquare,
	PanelsTopLeft,
	Plus,
	Search,
} from 'lucide-react';
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from 'react';

import { SpendAnswer } from '@/components/spending/answer';
import { AskCard } from '@/conversation/ask-card';
import { Conversation } from '@/conversation/conversation';
import { NewConversation } from '@/conversation/new-conversation';
import {
	type AccessStatus,
	disabledReason,
	parseAccessError,
	permissionDecide,
} from '@/lib/access/client';
import { asKnownNotificationAction } from '@/lib/notifications/action-kind';
import { OPEN_NOTIFICATIONS_EVENT } from '@/lib/pwa/deeplink';
import { useOnline } from '@/lib/pwa/use-online';
import {
	type FoundMessage,
	type NotificationRow,
	notificationsMarkRead,
	type Project,
} from '@/lib/tauri-cmd';
import { formatRelativeTime } from '@/lib/relative-time';
import { spendAskOf } from '@/lib/spending';
import type { SessionRow } from '@/lib/transport/chat-client';
import { EngineLogo, engineName } from '@/conversation/engine-logo';
import { sessionStore } from '@/conversation/session-store';
import { StateMark } from '@/conversation/state-mark';
import {
	conversationTitle,
	inProject,
	refreshConversations,
	rememberSessionKind,
	useConversations,
} from '@/shell/conversations/store';
import { useConversationSearch } from '@/shell/conversations/search';
import { useConversationSync } from '@/shell/conversations/sync';
import { D05_FOCUS } from '@/shell/people/focus';
import { InstallHint } from '@/shell/pwa/install-hint';
import { PushNudge } from '@/shell/pwa/push-nudge';
import { PushOpenNotice, usePushOpenHandling } from '@/shell/pwa/push-open';
import { PwaUpdateBanner } from '@/shell/pwa/pwa-update-banner';

import { ConversationScreen, ScreenHead } from './conversation-screen';
import { InboxCard, useRoutedDevice } from './inbox';
import { decideErrorCopy, inboxCardReason, needsRoutedDevice } from './inbox-model';
import { NewRunScreen } from './new-run';
import {
	type AskDetail,
	useAllRuns,
	useAskDetails,
	useLatestArtifacts,
	usePhoneData,
	useProjects,
} from './phone-data';
import {
	matchesSearch,
	type NeedsYou,
	needsYou,
	projectName,
	projectRuns,
	rowSessionId,
	sessionLine,
	sessionSummary,
	sessionTime,
} from './phone-model';
import {
	DispatchBar,
	ForgetDevice,
	isSessionLive,
	NewRunButton,
	SessionItem,
	TOOL_FEED_NOTE,
	useRemoteData,
} from './remote-client';
import {
	type AnnotatedRow,
	credentialLine,
	runRow,
	runStatusLabel,
	type SessionRow as TerminalOrRun,
} from './remote-model';
import { type PhoneTab, type RemoteView, useRemoteView } from './use-remote-view';

const ViewerRouter = lazy(() =>
	import('@/viewer/auto-router').then((m) => ({ default: m.ViewerRouter }))
);

const TABS: { id: PhoneTab; label: string }[] = [
	{ id: 'needs', label: 'Needs you' },
	{ id: 'chats', label: 'Chats' },
	{ id: 'projects', label: 'Projects' },
];

const BUTTON =
	'inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-raised)] px-3.5 text-[15px] font-medium text-[var(--fg)] disabled:opacity-45';
const ROW =
	'flex min-h-11 w-full items-center gap-2.5 text-left text-[14px] -outline-offset-2 disabled:opacity-60';

export default function PhoneClient() {
	const { status, sessions: terminalsAndRuns, asks, error, connected, refresh } = useRemoteData();
	const online = useOnline();
	const conversations = useConversations();
	const phone = usePhoneData();
	const projects = useProjects();
	const { view, open } = useRemoteView();
	// Kept here, so coming back from a result comes back to the results.
	const [query, setQuery] = useState('');
	useConversationSync(view.kind === 'session' ? view.sessionId : null);

	const openSession = useCallback(
		(sessionId: string) => open({ kind: 'session', sessionId }),
		[open]
	);
	const openRun = useCallback(
		(runId: string) => open({ kind: 'conversation', source: { kind: 'run', runId }, title: null }),
		[open]
	);
	const showTab = useCallback(
		(tab: PhoneTab, project?: string) =>
			open({ kind: 'home', tab, ...(project ? { project } : {}) }, { replace: true }),
		[open]
	);
	// A tap on "a run failed" may be about a conversation.
	const known = useRef(new Set<string>());
	known.current = new Set(conversations.rows.map((r) => r.id));
	const openRunOrSession = useCallback(
		(runId: string) => (known.current.has(runId) ? openSession(runId) : openRun(runId)),
		[openRun, openSession]
	);
	usePushOpenHandling({ openRun: openRunOrSession, openSession });
	useEffect(() => {
		const toInbox = () => showTab('needs');
		window.addEventListener(OPEN_NOTIFICATIONS_EVENT, toInbox);
		return () => window.removeEventListener(OPEN_NOTIFICATIONS_EVENT, toInbox);
	}, [showTab]);

	const needs = needsYou({
		asks,
		sessions: conversations.rows,
		failedRuns: phone.failedRuns,
		drafts: phone.drafts,
	});
	const back = () => window.history.back();
	const changed = () => {
		void refresh();
		void refreshConversations();
		phone.refresh();
	};

	if (view.kind === 'session') {
		return (
			<Frame fixed>
				<Conversation
					key={view.sessionId}
					sessionId={view.sessionId}
					touch
					onBack={back}
					onGone={() => {
						void refreshConversations();
						showTab('chats');
					}}
				/>
			</Frame>
		);
	}
	if (view.kind === 'file') {
		return (
			<Frame fixed>
				<ScreenHead title={view.path.split(/[\\/]/).pop() ?? view.path} onBack={back} touch />
				<div className="min-h-0 flex-1 overflow-auto">
					<Suspense fallback={null}>
						<ViewerRouter path={view.path} chromeless />
					</Suspense>
				</div>
			</Frame>
		);
	}
	if (status && view.kind === 'new-session') {
		return (
			<Frame fixed>
				<NewConversation
					touch
					projectId={view.projectId ?? null}
					onCancel={back}
					onCreated={(sessionId) => {
						rememberSessionKind('conversation');
						open({ kind: 'session', sessionId }, { replace: true });
						void refreshConversations();
					}}
				/>
			</Frame>
		);
	}
	if (status && view.kind === 'new-run') {
		return (
			<Frame fixed enlarge>
				<NewRunScreen
					status={status}
					onBack={back}
					onStarted={(runId) => {
						open(
							{ kind: 'conversation', source: { kind: 'run', runId }, title: null },
							{ replace: true }
						);
						changed();
					}}
				/>
			</Frame>
		);
	}
	if (status && view.kind === 'conversation') {
		return (
			<Frame fixed enlarge>
				<ConversationScreen
					key={JSON.stringify(view.source)}
					source={view.source}
					title={view.title}
					sessionLive={isSessionLive(terminalsAndRuns, view.source)}
					status={status}
					pendingAsks={needs.asks.length}
					onBack={back}
					onOpenInbox={() => showTab('needs')}
				/>
			</Frame>
		);
	}

	const ids = new Set(conversations.rows.map((r) => `run:${r.id}`));
	const others = terminalsAndRuns.filter((r) => !ids.has(r.id));

	if (status && view.kind === 'more') {
		return (
			<Frame enlarge>
				<ScreenHead title="More" onBack={back} touch />
				<div className="flex flex-1 flex-col gap-1 pb-4">
					<MoreSection title="Send to a terminal or run">
						<DispatchBar status={status} sessions={others} placeholder="Type an instruction" />
					</MoreSection>
					<MoreSection title="One-off runs">
						<p className="m-0 px-4 pb-1 text-[14px] text-[var(--fg-muted)]">
							A run takes one prompt and can't ask you anything. For work you want to follow and
							answer, start a session instead.
						</p>
						<NewRunButton status={status} onClick={() => open({ kind: 'new-run' })} />
					</MoreSection>
					<MoreSection title="Tool feed">
						<p className="m-0 px-4 text-[14px] text-[var(--fg-muted)]">{TOOL_FEED_NOTE}</p>
					</MoreSection>
					{status.credential.via === 'device' && (
						<MoreSection title="This device">
							<ForgetDevice status={status} />
						</MoreSection>
					)}
				</div>
			</Frame>
		);
	}

	const home: Extract<RemoteView, { kind: 'home' }> =
		view.kind === 'home' ? view : { kind: 'home' };
	const tab = home.tab ?? 'needs';
	const cantStart = status ? disabledReason('session_create', status) : null;

	return (
		<Frame>
			<PwaUpdateBanner />
			<header className="flex items-center gap-2 pl-4 pr-1 pt-1.5">
				<div className="min-w-0 flex-1">
					<div className="truncate text-[14px] font-semibold">
						{status?.principal.username ?? 'Ikenga'}
					</div>
					<div className="truncate font-mono text-[12px] text-[var(--fg-muted)]">
						{window.location.host}
						{status ? `, ${credentialLine(status)}` : ''}
					</div>
				</div>
				<span role="status" className="flex shrink-0 items-center gap-1.5 text-[13px]">
					<span
						aria-hidden="true"
						className="size-2 rounded-full"
						style={{ background: connected ? 'var(--live-mark)' : 'var(--achievement-mark)' }}
					/>
					{connected ? 'Connected' : online ? 'Reconnecting' : 'Offline'}
				</span>
				<button
					type="button"
					aria-label="More"
					disabled={!status}
					onClick={() => open({ kind: 'more' })}
					className="grid size-11 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--fg-muted)] -outline-offset-2"
				>
					<Ellipsis aria-hidden="true" className="size-5" />
				</button>
			</header>
			<TabBar tab={tab} needs={needs.count} onTab={showTab} />
			<div
				role="tabpanel"
				id="phone-tabpanel"
				aria-labelledby={`phone-tab-${tab}`}
				className="flex-1 px-4 pb-28 pt-3"
			>
				{(error || conversations.error) && (
					<p role="alert" className="m-0 pb-2 text-[14px] text-[var(--danger-text)]">
						{!connected && !online
							? "Can't reach the Ikenga server: this phone is offline."
							: (error ?? "Couldn't read your sessions. Trying again.")}
					</p>
				)}
				{tab === 'needs' && status && (
					<>
						<NeedsTab
							needs={needs}
							status={status}
							projects={projects ?? []}
							sessions={conversations.rows}
							onSession={openSession}
							onRun={openRunOrSession}
							onChats={() => showTab('chats')}
							onChanged={changed}
						/>
						<PushOpenNotice className="py-2" />
						<PushNudge className="py-2.5" />
						<InstallHint className="py-2" />
					</>
				)}
				{tab === 'chats' && (
					<ChatsTab
						rows={conversations.rows}
						loaded={conversations.loaded}
						projects={projects ?? []}
						project={home.project}
						onClearProject={() => showTab('chats')}
						onSession={openSession}
						onMessage={(sessionId, seq, words) => {
							sessionStore(sessionId).goTo(seq, words);
							openSession(sessionId);
						}}
						query={query}
						onQuery={setQuery}
						others={home.project ? [] : others}
						onOther={(s) =>
							'source' in s.conversation &&
							open({ kind: 'conversation', source: s.conversation.source, title: s.label })
						}
					/>
				)}
				{tab === 'projects' && (
					<ProjectsTab
						projects={projects}
						sessions={conversations.rows}
						runs={phone.runs}
						onSessions={(id) => showTab('chats', id)}
						onFile={(path) => open({ kind: 'file', path })}
						onRun={openRun}
					/>
				)}
			</div>
			{status && (
				<div className="pointer-events-none sticky bottom-0 flex flex-col items-end gap-1 p-4">
					<button
						type="button"
						disabled={Boolean(cantStart)}
						aria-describedby={cantStart ? 'phone-new-why' : undefined}
						onClick={() =>
							open({ kind: 'new-session', ...(home.project ? { projectId: home.project } : {}) })
						}
						className={`${BUTTON} pointer-events-auto shadow-[var(--shadow-2)] ${
							// One main button on screen: while something waits, that is its own.
							tab === 'needs' && needs.count > 0
								? ''
								: 'border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-fg)]'
						}`}
					>
						<Plus aria-hidden="true" className="size-4" />
						New
					</button>
					{cantStart && (
						<p
							id="phone-new-why"
							className="m-0 rounded-[var(--radius-sm)] bg-[var(--bg-base)] px-2 py-0.5 text-[13px] text-[var(--fg-muted)]"
						>
							{status.share
								? 'You can read sessions here, but not start one.'
								: 'This device can only view.'}
						</p>
					)}
				</div>
			)}
		</Frame>
	);
}

const ENLARGE =
	'[&_button]:min-h-11 [&_button]:min-w-11 [&_button]:text-[14px] [&_select]:min-h-11 [&_select]:!text-[16px] [&_input]:min-h-11 [&_input]:!text-[16px] [&_textarea]:!text-[16px] [&_form_p]:!text-[13px] [&_form_button]:grid [&_form_button]:place-items-center';

/** The phone's own frame. `fixed` screens scroll inside themselves; the message
 *  box keeps itself above the keyboard. */
function Frame({
	fixed,
	enlarge,
	children,
}: {
	fixed?: boolean;
	/** A screen shared with the earlier client: bring its controls up to 44 px,
	 *  and its fields to 16 px so iOS doesn't zoom into them. */
	enlarge?: boolean;
	children: ReactNode;
}) {
	return (
		<div
			data-state="remote-client"
			data-density="spacious"
			className={`${D05_FOCUS} ${enlarge ? ENLARGE : ''} flex flex-col items-center bg-[var(--bg-base)] text-[length:var(--body-size)] text-[var(--fg)] ${fixed ? 'h-dvh overflow-hidden' : 'min-h-dvh'}`}
		>
			<div
				className={`flex w-full min-w-0 max-w-[480px] flex-col ${fixed ? 'h-full min-h-0 overflow-hidden' : 'min-h-dvh'}`}
			>
				{children}
			</div>
		</div>
	);
}

function TabBar({
	tab,
	needs,
	onTab,
}: {
	tab: PhoneTab;
	needs: number;
	onTab: (tab: PhoneTab) => void;
}) {
	const refs = useRef<(HTMLButtonElement | null)[]>([]);
	const at = TABS.findIndex((t) => t.id === tab);
	return (
		<div
			role="tablist"
			aria-label="Sections"
			className="sticky top-0 z-10 flex shrink-0 border-b border-[var(--border)] bg-[var(--bg-base)] px-2"
			onKeyDown={(e) => {
				const to =
					e.key === 'ArrowRight'
						? (at + 1) % TABS.length
						: e.key === 'ArrowLeft'
							? (at + TABS.length - 1) % TABS.length
							: e.key === 'Home'
								? 0
								: e.key === 'End'
									? TABS.length - 1
									: -1;
				if (to < 0) return;
				e.preventDefault();
				onTab(TABS[to].id);
				refs.current[to]?.focus();
			}}
		>
			{TABS.map((t, i) => (
				<button
					key={t.id}
					ref={(el) => {
						refs.current[i] = el;
					}}
					type="button"
					role="tab"
					id={`phone-tab-${t.id}`}
					aria-controls="phone-tabpanel"
					aria-selected={tab === t.id}
					tabIndex={tab === t.id ? 0 : -1}
					onClick={() => onTab(t.id)}
					className="relative flex min-h-11 flex-1 items-center justify-center gap-1.5 text-[14px] text-[var(--fg-muted)] -outline-offset-2 after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 aria-selected:font-semibold aria-selected:text-[var(--fg)] aria-selected:after:bg-[var(--fg)]"
				>
					{t.label}
					{t.id === 'needs' && needs > 0 && (
						<span className="grid h-5 min-w-5 place-items-center rounded-full border border-[var(--achievement-mark)] bg-[var(--achievement-wash)] px-1 text-[12px] font-semibold text-[var(--achievement-text)]">
							{needs}
						</span>
					)}
				</button>
			))}
		</div>
	);
}

function MoreSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="pt-3">
			<h2 className="m-0 px-4 pb-1 text-[14px] font-semibold">{title}</h2>
			{children}
		</section>
	);
}

// ─── Needs you ───────────────────────────────────────────────────────────────

function Item({
	engine,
	title,
	place,
	children,
}: {
	engine?: string;
	title: string;
	place?: string;
	children: ReactNode;
}) {
	return (
		<li className="border-b border-[var(--border-soft)] pb-3.5 pt-3">
			<div className="mb-2 flex items-center gap-2">
				{engine && <EngineLogo engine={engine} size={16} />}
				<h2 className="m-0 min-w-0 flex-1 truncate text-[16px] font-semibold">{title}</h2>
				{place && <span className="shrink-0 text-[13px] text-[var(--fg-muted)]">{place}</span>}
			</div>
			{children}
		</li>
	);
}

const Line = ({ children }: { children: ReactNode }) => (
	<p className="m-0 mb-2.5 text-[14px] text-[var(--fg-muted)] [overflow-wrap:anywhere]">
		{children}
	</p>
);

function NeedsTab({
	needs,
	status,
	projects,
	sessions,
	onSession,
	onRun,
	onChats,
	onChanged,
}: {
	needs: NeedsYou;
	status: AccessStatus;
	projects: readonly Project[];
	sessions: readonly SessionRow[];
	onSession: (id: string) => void;
	onRun: (runId: string) => void;
	onChats: () => void;
	onChanged: () => void;
}) {
	const details = useAskDetails(needs.asks, sessions);
	const routedDevice = useRoutedDevice(needsRoutedDevice(needs.asks as AnnotatedRow[]));
	if (needs.count === 0) {
		const working = sessions.filter((s) => s.state === 'running' || s.state === 'starting').length;
		return (
			<div className="flex flex-col items-start gap-1 py-6">
				<h2 className="m-0 text-[16px] font-semibold">Nothing needs you</h2>
				<p className="m-0 max-w-[52ch] text-[var(--fg-muted)]">
					{working === 0
						? 'No session is working.'
						: `${working} session${working === 1 ? ' is' : 's are'} working. If one asks for something, it appears here.`}
				</p>
				<button type="button" className={`${BUTTON} mt-2.5`} onClick={onChats}>
					See chats
				</button>
			</div>
		);
	}
	return (
		<ul className="m-0 list-none p-0">
			{needs.asks.map((row) => (
				<AskItem
					key={row.id}
					row={row}
					detail={details.get(row.id) ?? 'unknown'}
					status={status}
					routedDevice={routedDevice}
					session={sessions.find((s) => s.id === rowSessionId(row))}
					projects={projects}
					onSession={onSession}
					onChanged={onChanged}
				/>
			))}
			{needs.failedSessions.map((s) => (
				<Item
					key={s.id}
					engine={s.engine_id}
					title={conversationTitle(s)}
					place={projectName(s, projects)}
				>
					<Line>{sessionLine(s)}</Line>
					<button type="button" className={BUTTON} onClick={() => onSession(s.id)}>
						Open
					</button>
				</Item>
			))}
			{needs.failedRuns.map((r) => (
				<FailedRun key={r.id} row={r} onRun={onRun} onChanged={onChanged} />
			))}
			{needs.drafts > 0 && (
				<Item title="Outbox">
					<Line>
						{needs.drafts === 1
							? 'One draft is waiting for you.'
							: `${needs.drafts} drafts are waiting for you.`}{' '}
						Review {needs.drafts === 1 ? 'it' : 'them'} in the Outbox on your computer.
					</Line>
				</Item>
			)}
		</ul>
	);
}

function AskItem({
	row,
	detail,
	status,
	routedDevice,
	session,
	projects,
	onSession,
	onChanged,
}: {
	row: NotificationRow;
	detail: AskDetail;
	status: AccessStatus;
	routedDevice: string | null;
	session: SessionRow | undefined;
	projects: readonly Project[];
	onSession: (id: string) => void;
	onChanged: () => void;
}) {
	const spend = spendAskOf(row);
	const sessionId = rowSessionId(row);
	const isQuestion = asKnownNotificationAction(row.action)?.kind === 'open.session';
	const parts = row.body?.split(' · ') ?? [];
	const engine = session?.engine_id ?? 'claude-code';
	const frame = (children: ReactNode) => (
		<Item
			engine={engine}
			title={
				session
					? conversationTitle(session)
					: sessionId
						? (parts[1] ?? 'Session')
						: `${engineName(engine)} in a terminal`
			}
			place={session ? projectName(session, projects) : parts.length > 1 ? parts.at(-1) : undefined}
		>
			{children}
		</Item>
	);
	const open = sessionId ? () => onSession(sessionId) : undefined;

	if (spend) {
		return (
			<Item title="Spending">
				<Line>{row.title}</Line>
				{row.body && <Line>{row.body}</Line>}
				{row.can_decide === false ? (
					<Line>Waiting for the owner to answer.</Line>
				) : (
					<SpendAnswer
						touch
						requestId={spend.requestId}
						limitUsd={spend.limitUsd}
						about={row.title}
						onAnswered={onChanged}
					/>
				)}
			</Item>
		);
	}
	if (isQuestion) {
		return frame(
			<>
				<Line>
					{engineName(engine)} asks: {parts[0] ?? row.title}
				</Line>
				<button type="button" className={BUTTON} onClick={open}>
					{disabledReason('session_create', status) ? 'Open' : 'Answer'}
				</button>
			</>
		);
	}
	if (typeof detail === 'object') {
		return frame(
			<AskCard
				ask={detail}
				touch
				blocked={inboxCardReason(row, status, routedDevice)}
				onOpen={open}
				onDecide={async (allow) => {
					try {
						await permissionDecide(row.id, allow ? 'allow_once' : 'deny');
					} catch (e) {
						const { code, message } = parseAccessError(e);
						// The card says it, and offers the buttons again.
						throw new Error(decideErrorCopy(code, message));
					} finally {
						onChanged();
					}
				}}
			/>
		);
	}
	if (open) {
		return frame(
			<>
				<Line>
					{detail === 'loading'
						? 'Reading what it asks for…'
						: 'It asks for permission. Open it to see exactly what for.'}
				</Line>
				<button type="button" className={BUTTON} onClick={open}>
					Open
				</button>
			</>
		);
	}
	return frame(
		<InboxCard row={row} status={status} routedDevice={routedDevice} onDecided={onChanged} calm />
	);
}

function FailedRun({
	row,
	onRun,
	onChanged,
}: {
	row: NotificationRow;
	onRun: (runId: string) => void;
	onChanged: () => void;
}) {
	const [error, setError] = useState<string | null>(null);
	const action = asKnownNotificationAction(row.action);
	const runId = action?.kind === 'open.chi_run' ? action.runId : null;
	return (
		<Item title={row.title}>
			{row.body && <Line>{row.body}</Line>}
			<div className="flex gap-2">
				{runId && (
					<button type="button" className={BUTTON} onClick={() => onRun(runId)}>
						Open
					</button>
				)}
				<button
					type="button"
					className={BUTTON}
					onClick={() => {
						setError(null);
						notificationsMarkRead([row.id])
							.then(onChanged)
							.catch((e) => setError(parseAccessError(e).message));
					}}
				>
					Dismiss
				</button>
			</div>
			{error && (
				<p role="alert" className="m-0 mt-2 text-[14px] text-[var(--danger-text)]">
					{error}
				</p>
			)}
		</Item>
	);
}

// ─── Chats ───────────────────────────────────────────────────────────────────

function ChatsTab({
	rows,
	loaded,
	projects,
	project,
	onClearProject,
	onSession,
	onMessage,
	query,
	onQuery,
	others,
	onOther,
}: {
	rows: readonly SessionRow[];
	loaded: boolean;
	projects: readonly Project[];
	project: string | undefined;
	onClearProject: () => void;
	onSession: (id: string) => void;
	onMessage: (id: string, seq: number, words: string) => void;
	query: string;
	onQuery: (query: string) => void;
	/** Terminals and runs. */
	others: readonly TerminalOrRun[];
	onOther: (row: TerminalOrRun) => void;
}) {
	const words = query.trim();
	const only = project ? projects.find((p) => p.id === project) : undefined;
	const here = (r: SessionRow) => !only || inProject(r, only);
	const listed = rows.filter(
		(r) =>
			here(r) &&
			matchesSearch(
				[
					conversationTitle(r),
					projectName(r, projects),
					engineName(r.engine_id),
					sessionLine(r),
				].join(' '),
				query
			)
	);
	// The server also knows the archived ones, and what was said.
	const search = useConversationSearch(query);
	const has = new Set(listed.map((r) => r.id));
	const shown = [...listed, ...search.titles.filter((r) => here(r) && !has.has(r.id))];
	const found = search.found.filter(here);
	// Terminals and older runs go by their names.
	const allRuns = useAllRuns(words !== '' && !only);
	const named = (r: TerminalOrRun) => matchesSearch(`${r.label} ${r.detail}`, query);
	const known = new Set([...rows.map((r) => `run:${r.id}`), ...others.map((r) => r.id)]);
	const older = allRuns
		.filter((r) => !known.has(`run:${r.run_id}`))
		.filter((r) => matchesSearch(`${r.engine_id} ${r.brief ?? ''}`, query))
		.map(runRow);
	const otherRows = words ? [...others.filter(named), ...older.slice(0, 20)] : others;
	const nothing = shown.length + found.length + (words ? otherRows.length : 0) === 0;
	return (
		<>
			<label className="flex min-h-11 items-center gap-2.5 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 focus-within:outline-2 focus-within:outline-solid focus-within:outline-[var(--fg)]">
				<Search aria-hidden="true" className="size-4 shrink-0 text-[var(--fg-muted)]" />
				<span className="sr-only">Search sessions and messages</span>
				<input
					type="search"
					value={query}
					onChange={(e) => onQuery(e.target.value)}
					placeholder="Search sessions and messages"
					maxLength={200}
					className="min-w-0 flex-1 bg-transparent text-[16px] text-[var(--fg)] !outline-none placeholder:text-[var(--fg-muted)]"
				/>
			</label>
			{only && (
				<div className="flex items-center gap-2 pt-2 text-[14px]">
					<Folder aria-hidden="true" className="size-4 text-[var(--fg-muted)]" />
					<span className="min-w-0 flex-1 truncate">Only {only.display_name}</span>
					<button type="button" className="min-h-11 px-2 underline" onClick={onClearProject}>
						Show all
					</button>
				</div>
			)}
			<ul aria-label="Sessions" className="m-0 list-none p-0 pt-1">
				{shown.map((r) => (
					<li key={r.id} className="border-b border-[var(--border-soft)]">
						<button
							type="button"
							onClick={() => onSession(r.id)}
							className="grid min-h-16 w-full grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-x-2.5 py-2.5 text-left -outline-offset-2"
						>
							<span aria-hidden="true" className="flex shrink-0">
								<StateMark state={r.state} />
							</span>
							<span className="flex min-w-0 items-center gap-2 text-[16px] font-medium">
								<EngineLogo engine={r.engine_id} size={16} />
								<span className="truncate">{conversationTitle(r)}</span>
							</span>
							<span className="text-[13px] text-[var(--fg-muted)]">{sessionTime(r)}</span>
							<span className="col-span-2 col-start-2 truncate text-[13px] text-[var(--fg-muted)]">
								<span
									className={
										['needs_you', 'starting', 'running', 'failed'].includes(r.state)
											? 'text-[var(--fg)]'
											: undefined
									}
								>
									{r.archived_at === null ? sessionLine(r) : 'Archived'}
								</span>
								, {projectName(r, projects)}
							</span>
						</button>
					</li>
				))}
			</ul>
			{found.length > 0 && (
				<section aria-labelledby="phone-found" className="pt-5">
					<h2 id="phone-found" className="m-0 pb-1 text-[14px] font-semibold">
						Messages
					</h2>
					<ul className="m-0 list-none p-0">
						{found.flatMap((r) =>
							r.matches.map((m) => (
								<MessageItem
									key={`${r.id}:${m.seq}`}
									message={m}
									session={r}
									place={projectName(r, projects)}
									onOpen={() => onMessage(r.id, m.seq, words)}
								/>
							))
						)}
					</ul>
				</section>
			)}
			{otherRows.length > 0 && (
				<section aria-labelledby="phone-others" className="pt-5">
					<h2 id="phone-others" className="m-0 pb-1 text-[14px] font-semibold">
						Terminals and runs
					</h2>
					<ul className="-mx-3 m-0 list-none p-0">
						{otherRows.map((s) => (
							<SessionItem key={s.id} row={s} touch onOpen={() => onOther(s)} />
						))}
					</ul>
				</section>
			)}
			{search.error && (
				<div role="alert" className="flex items-center gap-2 pt-3 text-[14px]">
					<span className="min-w-0 flex-1">Messages couldn’t be searched.</span>
					<button type="button" className={BUTTON} onClick={search.retry}>
						Try again
					</button>
				</div>
			)}
			{words && (search.searching || search.more) && (
				<p role="status" className="m-0 py-4 text-[14px] text-[var(--fg-muted)]">
					{search.searching
						? 'Searching messages…'
						: 'There are more. Add a word to narrow it down.'}
				</p>
			)}
			{nothing && loaded && !search.searching && !search.error && (
				<p role="status" className="m-0 py-4 text-[var(--fg-muted)]">
					{words
						? 'Nothing matches.'
						: 'No sessions yet. Start one with New and it keeps working when you close your phone.'}
				</p>
			)}
		</>
	);
}

function MessageItem({
	message,
	session,
	place,
	onOpen,
}: {
	message: FoundMessage;
	session: SessionRow;
	place: string;
	onOpen: () => void;
}) {
	const who = message.from === 'person' ? 'You' : engineName(session.engine_id);
	return (
		<li className="border-b border-[var(--border-soft)]">
			<button
				type="button"
				onClick={onOpen}
				className="flex min-h-16 w-full flex-col justify-center gap-0.5 py-2.5 text-left -outline-offset-2"
			>
				<span className="line-clamp-2 text-[15px] [overflow-wrap:anywhere]">
					{message.line.map((p, i) =>
						p.hit ? (
							// biome-ignore lint/suspicious/noArrayIndexKey: pieces of one string, in order
							<strong key={i} className="font-semibold text-[var(--achievement-text)]">
								{p.text}
							</strong>
						) : (
							p.text
						)
					)}
				</span>
				<span className="w-full truncate text-[13px] text-[var(--fg-muted)]">
					{who} in {conversationTitle(session)}, {formatRelativeTime(message.time)}
					{session.archived_at !== null && ', archived'}, {place}
				</span>
			</button>
		</li>
	);
}

// ─── Projects ────────────────────────────────────────────────────────────────

function ProjectsTab({
	projects,
	sessions,
	runs,
	onSessions,
	onFile,
	onRun,
}: {
	projects: Project[] | null;
	sessions: readonly SessionRow[];
	runs: Parameters<typeof projectRuns>[0];
	onSessions: (projectId: string) => void;
	onFile: (path: string) => void;
	onRun: (runId: string) => void;
}) {
	const artifacts = useLatestArtifacts(projects);
	const ids = new Set(sessions.map((s) => s.id));
	if (projects?.length === 0) {
		return <p className="m-0 py-4 text-[var(--fg-muted)]">No projects.</p>;
	}
	return (projects ?? []).map((p) => {
		const artifact = artifacts[p.id];
		return (
			<section
				key={p.id}
				aria-labelledby={`phone-project-${p.id}`}
				className="border-b border-[var(--border-soft)] py-3.5"
			>
				<h2
					id={`phone-project-${p.id}`}
					className="m-0 mb-0.5 flex items-center gap-2 text-[16px] font-semibold"
				>
					<Folder aria-hidden="true" className="size-4 shrink-0" />
					<span className="truncate">{p.display_name}</span>
				</h2>
				<ProjectRow
					icon={<MessageSquare aria-hidden="true" className="size-4 shrink-0" />}
					onClick={() => onSessions(p.id)}
				>
					{sessionSummary(sessions.filter((s) => inProject(s, p)))}
				</ProjectRow>
				{artifact && (
					<ProjectRow
						icon={<PanelsTopLeft aria-hidden="true" className="size-4 shrink-0" />}
						onClick={() => onFile(artifact.path)}
					>
						{artifact.name}
					</ProjectRow>
				)}
				{projectRuns(runs, p, ids).map((r) => (
					<ProjectRow
						key={r.run_id}
						icon={<Clock aria-hidden="true" className="size-4 shrink-0" />}
						onClick={() => onRun(r.run_id)}
					>
						{r.brief || engineName(r.engine_id)}, {runStatusLabel(r.status)}
					</ProjectRow>
				))}
			</section>
		);
	});
}

function ProjectRow({
	icon,
	onClick,
	children,
}: {
	icon: ReactNode;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button type="button" onClick={onClick} className={ROW}>
			<span className="text-[var(--fg-muted)]">{icon}</span>
			<span className="min-w-0 flex-1 truncate">{children}</span>
			<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-[var(--fg-muted)]" />
		</button>
	);
}
