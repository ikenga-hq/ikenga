// The new Home: what needs you first, then a place to say what comes next,
// then what is working, what came out today, what is next and what is
// scheduled. With nothing waiting or running it leads with that box and what
// you can pick up again.
//
// Every part reads a list some other surface already shows, so nothing here
// can disagree with it; see `home-data.ts`.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AppWindow, CalendarClock, FolderOpen } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { completeTodo } from '@/lib/iyke/memory';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useNeedsYou } from '@/lib/queries/needs-you';
import { formatRelativeTime } from '@/lib/relative-time';
import { isSidebarHidden, useShellStore } from '@/lib/shell/shell-store';
import { toast } from '@/lib/toast';
import { openBoard } from '@/shell/chi-board/board-store';
import { openSessionInPane, resumeSeat } from '@/shell/companion/seat-actions';
import { useSessionFigures } from '@/shell/companion/seat-sessions';
import { openConversation } from '@/shell/conversations/open';
import { PanelButton, StateMark } from '@/shell/notifications/needs-you-row';
import { useTerminalStore } from '@/terminal/session-store';
import {
	type OpenSession,
	type Part,
	type PastSession,
	useCameOutToday,
	useNextTodos,
	useScheduled,
	useSessions,
} from './home-data';
import { useHomeView } from './home-view';
import { InstructionBox } from './instruction-box';
import { NeedsList } from './needs-list';
import { Failed, Row, RowIcon, Section } from './section';
import { doingText, headingFor, pastText, sublineFor } from './words';

const MOST = 4;
const go = (path: string) => usePaneStore.getState().navigateFocused(path);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function useNow(everyMs: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), everyMs);
		return () => clearInterval(t);
	}, [everyMs]);
	return now;
}

function SessionRow({ session, now }: { session: OpenSession; now: number }) {
	const { amt } = useSessionFigures(session.terminalId);
	const { doing, terminalId, conversationId } = session;
	const [hint, open]: [string, () => void] = terminalId
		? ['Open its terminal', () => openSessionInPane(terminalId)]
		: conversationId
			? ['Open the conversation', () => openConversation(conversationId)]
			: ['Open runs in Automations', () => go('/automations?view=runs')];
	return (
		<Row
			mark={<StateMark kind={doing.kind === 'working' ? 'working' : 'done'} />}
			title={
				<>
					<span className="font-mono">{session.name}</span>
					{session.about && ` · ${session.about}`}
				</>
			}
			detail={`${session.engine} · ${doingText(doing, now)}`}
			aside={amt}
			openHint={hint}
			onOpen={open}
		/>
	);
}

async function resume(past: PastSession): Promise<void> {
	if ('seat' in past.resume) {
		const terminalId = await resumeSeat(past.resume.seat);
		if (terminalId) openSessionInPane(terminalId);
		return;
	}
	const { terminalId } = past.resume;
	useTerminalStore.getState().resumeConversation(terminalId);
	openSessionInPane(terminalId);
}

function PastRow({ past, now }: { past: PastSession; now: number }) {
	const { amt } = useSessionFigures(past.ref);
	const [busy, setBusy] = useState(false);
	const run = () => {
		if (busy) return;
		setBusy(true);
		void resume(past).finally(() => setBusy(false));
	};
	return (
		<Row
			mark={<StateMark kind="done" />}
			title={
				<>
					<span className="font-mono">{past.name}</span>
					{past.about && ` · ${past.about}`}
				</>
			}
			detail={[pastText(past, now), amt].filter(Boolean).join(' · ')}
			openHint="Resume this session"
			onOpen={run}
			action={
				<PanelButton
					kind="outline"
					onClick={run}
					disabled={busy}
					aria-label={`Resume ${past.name}`}
				>
					{busy ? 'Resuming…' : 'Resume'}
				</PanelButton>
			}
		/>
	);
}

const TODO_WORD: Record<string, string> = { in_progress: 'in progress', blocked: 'blocked' };

function NextSection({ part }: { part: ReturnType<typeof useNextTodos> }) {
	const qc = useQueryClient();
	const finish = useMutation({
		mutationFn: (id: string) => completeTodo(id),
		onError: (e) =>
			toast({
				label: `Couldn't finish that to-do: ${e instanceof Error ? e.message : String(e)}`,
				variant: 'error',
			}),
		onSettled: () => {
			void qc.invalidateQueries({ queryKey: part.queryKey });
			void qc.invalidateQueries({ queryKey: ['explorer-todos'] });
		},
	});
	return (
		<Section
			id="next"
			title="Next"
			part={part}
			aside={plural(part.rows.length, 'to-do')}
			onAll={() => go('/todos')}
			failed="Couldn't load this project's to-dos"
		>
			{part.rows.slice(0, MOST).map((t) => (
				<Row
					key={t.id}
					mark={<StateMark kind="done" />}
					title={t.title}
					detail={[TODO_WORD[t.status], t.assignee && `for ${t.assignee}`]
						.filter(Boolean)
						.join(' · ')}
					openHint="Open to-dos"
					onOpen={() => go('/todos')}
					action={
						<PanelButton
							kind="quiet"
							aria-label={`Done: ${t.title}`}
							disabled={finish.isPending && finish.variables === t.id}
							onClick={() => finish.mutate(t.id)}
						>
							Done
						</PanelButton>
					}
				/>
			))}
		</Section>
	);
}

/** Below the fold width the sidebar is a button away, and this is the button. */
function SidebarButton() {
	const folded = useShellStore((s) => s.sidebarFolds && isSidebarHidden(s));
	const open = useShellStore((s) => s.setSidebarCollapsed);
	const inProject = useShellStore((s) => s.activeMode === 'project');
	if (!folded || !inProject) return null;
	return (
		<PanelButton kind="outline" onClick={() => open(false)}>
			<FolderOpen aria-hidden className="mr-1.5 h-4 w-4" />
			Files and sessions
		</PanelButton>
	);
}

function FirstUse({ hasFolder }: { hasFolder: boolean }) {
	return (
		<div data-testid="home-first-use" className="flex flex-col items-start gap-3 text-[13px]">
			<p className="max-w-[60ch] text-muted-foreground">
				This page fills up as you work. Sessions you start, what they make, and anything they need
				from you all show up here.
			</p>
			{!hasFolder && (
				<PanelButton kind="outline" onClick={() => go('/settings/projects')}>
					Open a folder…
				</PanelButton>
			)}
		</div>
	);
}

export function Today() {
	const now = useNow(10_000);
	const needs = useNeedsYou();
	const sessions = useSessions(needs.rows, now);
	const cameOut = useCameOutToday(now);
	const todos = useNextTodos();
	const scheduled = useScheduled();
	const customize = useHomeView((s) => s.visitWidgets);
	const hasFolder = useShellStore((s) =>
		Boolean(s.projects.find((p) => p.id === s.activeProjectId)?.root_path)
	);

	/** Nothing waiting, nothing running, and both are known. */
	const quiet =
		needs.state === 'ready' &&
		needs.count === 0 &&
		sessions.total === 0 &&
		sessions.runs.state === 'ready';
	const working = sessions.open.some((s) => s.doing.kind === 'working');
	const nextRun = scheduled.rows.find((r) => r.nextRunAtMs && !r.paused);
	const subline = sublineFor({
		open: sessions.open,
		past: sessions.past,
		next: nextRun?.nextRunAtMs ? { name: nextRun.name, at: nextRun.nextRunAtMs } : null,
		now,
	});
	const nothingYet =
		quiet &&
		sessions.seats.state === 'ready' &&
		sessions.past.length === 0 &&
		[cameOut, todos, scheduled].every((p) => p.state === 'ready' && p.rows.length === 0);

	// Runs that can't be read must not read as "nothing running".
	const openPart = useMemo<Part<OpenSession>>(
		() => ({
			...sessions.runs,
			rows: sessions.open,
			state:
				sessions.open.length > 0 ? 'ready' : sessions.runs.state === 'failed' ? 'failed' : 'ready',
		}),
		[sessions.runs, sessions.open]
	);

	return (
		<div
			data-testid="home-today"
			className="@container/home h-full overflow-y-auto overflow-x-hidden"
		>
			<div className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 px-5 py-7 @min-[44rem]/home:px-10">
				<header className="flex flex-wrap items-start justify-between gap-3">
					<div className="flex min-w-0 flex-col gap-1.5">
						<h1 className="text-[32px] font-medium leading-[1.15] text-foreground [font-family:var(--font-display)]">
							{headingFor(needs)}
						</h1>
						{subline && <p className="text-sm text-muted-foreground">{subline}</p>}
					</div>
					<div className="flex items-center gap-2">
						<SidebarButton />
						<PanelButton kind="quiet" onClick={customize}>
							Customize
						</PanelButton>
					</div>
				</header>

				{needs.state === 'failed' && (
					<Failed
						what={
							needs.count > 0
								? "Couldn't refresh what needs you. This list may be out of date."
								: 'There may be something waiting that this page can’t see.'
						}
						why={needs.error}
						onRetry={needs.refetch}
					/>
				)}
				<NeedsList needs={needs} now={now} />
				<InstructionBox start={quiet} />

				{nothingYet && <FirstUse hasFolder={hasFolder} />}
				{quiet && sessions.seats.state === 'error' && (
					<Failed
						what="Couldn't read this project's seats"
						why={sessions.seats.error}
						onRetry={sessions.retrySeats}
					/>
				)}

				{quiet && sessions.past.length > 0 && (
					<Section
						id="pick-up"
						title="Pick up where you left off"
						part={{ rows: sessions.past, state: 'ready', error: null, retry: () => {} }}
						aside={plural(sessions.past.length, 'session')}
						onAll={openBoard}
						failed=""
					>
						{sessions.past.slice(0, MOST).map((p) => (
							<PastRow key={p.key} past={p} now={now} />
						))}
					</Section>
				)}

				<div className="grid grid-cols-1 items-start gap-6 @min-[44rem]/home:grid-cols-2">
					<Section
						id="working"
						title={working || openPart.state === 'failed' ? 'Working now' : 'Open sessions'}
						part={openPart}
						aside={
							sessions.open.length === sessions.total
								? plural(sessions.total, 'session')
								: `${sessions.open.length} of ${sessions.total} sessions`
						}
						onAll={openBoard}
						failed="Couldn't check which runs are going"
					>
						{sessions.open.slice(0, MOST).map((s) => (
							<SessionRow key={s.key} session={s} now={now} />
						))}
					</Section>
					<Section
						id="came-out"
						title="Came out today"
						part={cameOut}
						aside="See all"
						onAll={() => go('/artifacts/home')}
						failed="Couldn't list this project's artifacts"
					>
						{cameOut.rows.slice(0, MOST).map((a) => (
							<Row
								key={a.path}
								mark={<RowIcon icon={AppWindow} gold />}
								title={a.name || a.path.split('/').pop()}
								detail={a.kind ?? a.path.split('/').pop()}
								aside={formatRelativeTime(a.modified_at, now)}
								openHint={a.path}
								onOpen={() => {
									const { focusedId, addTab } = usePaneStore.getState();
									addTab(focusedId, { kind: 'artifact', path: a.path });
								}}
							/>
						))}
					</Section>
					<NextSection part={todos} />
					<Section
						id="scheduled"
						title="Scheduled"
						part={scheduled}
						aside={plural(scheduled.rows.length, 'automation')}
						onAll={() => go('/automations')}
						failed="Couldn't load what is scheduled"
					>
						{scheduled.rows.slice(0, MOST).map((r) => (
							<Row
								key={r.id}
								mark={<RowIcon icon={CalendarClock} />}
								title={r.name}
								detail={r.cronWords}
								aside={r.paused ? 'paused' : r.lastStatus}
								openHint="Open Automations"
								onOpen={() => go('/automations')}
							/>
						))}
					</Section>
				</div>
			</div>
		</div>
	);
}
