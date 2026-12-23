import { useCallback, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, LayoutGrid, Plus, TerminalSquare } from 'lucide-react';
import { ListRow } from '@/components/ui/list-row';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { type ProjectFolders, projectIdForCwd } from '@/lib/paths/project-root';
import { isPutAway, type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { createTerminalSession } from '@/terminal/single-terminal';
import { EmptyState } from '@/components/states';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { handToChi } from '@/shell/companion/companion-store';
import { currentShare } from '@/lib/transport';
import type { SessionRow } from '@/lib/transport/chat-client';
import { EngineLogo } from '@/conversation/engine-logo';
import { StateMark } from '@/conversation/state-mark';
import { openConversation, openNewSession } from '@/shell/conversations/open';
import {
	byAttention,
	conversationsEnabled,
	conversationTitle,
	inProject,
	refreshConversations,
	STATE_WORD,
	useConversations,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { boardIsShowing, openBoard } from '@/shell/chi-board/board-store';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionErrorRow } from '../section-error-row';

/**
 * WP-68 (D-09): the Sessions header's "Seats" link to the seat board (`/chi`,
 * the focused pane, one tab). `aria-current="page"` while the board is the
 * active tab of a pane.
 *
 * WP-71a: it sits in the section's header row, as D-09 LISTING draws it
 * (`seats-board.html` `.seclink`), through the registry's `headerActions`
 * slot (`section-registry.ts`) rather than at the head of the body. The
 * frame renders it beside the header button, never inside it, so clicking
 * it never collapses the section.
 */
export function SessionsSeatsLink(_ctx: ExplorerSectionContext) {
	const onBoard = usePaneStore((s) => boardIsShowing(s.root));
	return (
		<button
			type="button"
			data-explorer-seats-link=""
			onClick={openBoard}
			aria-current={onBoard ? 'page' : undefined}
			title="All seats — open the seat board (/chi) in the focused pane"
			className={cn(
				'inline-flex h-5 items-center gap-1 rounded-sm border bg-card px-2 text-[11px] text-muted-foreground @max-[15rem]/sechead:px-1',
				'hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
				// D-09 `.seclink[aria-current='page']` outranks its `:hover`.
				onBoard
					? 'border-primary text-foreground'
					: 'border-border-soft hover:border-[var(--border-strong)]'
			)}
		>
			<LayoutGrid className="h-3 w-3" aria-hidden="true" />
			{/* Icon-only in a narrow sidebar (section-frame's `sechead` container). */}
			<span className="@max-[15rem]/sechead:sr-only">Seats</span>
		</button>
	);
}

/** The Sessions header's "New" button, beside "Seats". Only while
 *  conversations are on: before them, a session was always a terminal. */
export function SessionsNewButton(_ctx: ExplorerSectionContext) {
	const enabled = useConversationsEnabled();
	if (!enabled || currentShare()) return null;
	return (
		<button
			type="button"
			onClick={() => openNewSession()}
			title="New session: a conversation or a terminal"
			className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-[11px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
		>
			<Plus className="h-3 w-3" aria-hidden="true" />
			<span className="@max-[15rem]/sechead:sr-only">New</span>
		</button>
	);
}

/** What Explorer lists: this project's conversations, and those in no project
 *  at all, which would otherwise be nowhere. What waits on the person first. */
export function useProjectConversations(projectId: string): {
	own: SessionRow[];
	loose: SessionRow[];
} {
	const { rows } = useConversations();
	const projects = useShellStore((s) => s.projects);
	return useMemo(() => {
		const here = projects.find((p) => p.id === projectId) ?? { id: projectId, root_path: null };
		return {
			own: byAttention(rows.filter((r) => inProject(r, here))),
			loose: byAttention(
				rows.filter((r) => !inProject(r, here) && !projects.some((p) => inProject(r, p)))
			),
		};
	}, [rows, projects, projectId]);
}

/** Counts what the section lists as this project's, and what is in none. */
export function useSessionsCount({ projectId }: ExplorerSectionContext): number {
	const { mine } = useProjectSessions(projectId);
	const { own, loose } = useProjectConversations(projectId);
	return mine.length + own.length + loose.length;
}

function ConversationRows({ rows }: { rows: SessionRow[] }) {
	const current = usePaneStore((s) => {
		const view = s.focusedView();
		return view?.kind === 'conversation' ? view.sessionId : null;
	});
	return rows.map((r) => (
		<EffectiveContextMenu
			key={r.id}
			menuId="session"
			builtinsNeedHandler
			handlers={{
				open: () => openConversation(r.id),
				'open-to-side': () => openConversation(r.id, { toSide: true }),
				'hand-to-chi': () => handToChi(conversationTitle(r)),
			}}
		>
			<ListRow
				size="sm"
				selected={current === r.id}
				aria-current={current === r.id ? 'true' : undefined}
				onActivate={() => openConversation(r.id)}
				title={`${conversationTitle(r)}\n${r.cwd}`}
				className="w-full gap-1.5 px-2"
			>
				<span aria-hidden="true" className="flex shrink-0">
					<StateMark state={r.state} />
				</span>
				<EngineLogo engine={r.engine_id} size={12} />
				<span className="min-w-0 flex-1 truncate text-xs text-foreground">
					{conversationTitle(r)}
				</span>
				<span className="shrink-0 text-[10px] text-muted-foreground">{STATE_WORD[r.state]}</span>
			</ListRow>
		</EffectiveContextMenu>
	));
}

/**
 * The open sessions, split into this project's and the rest. A session
 * belongs to the project whose folder it is in now (its live cwd). One in no
 * project's folder belongs to a project without a root — that project's
 * sessions start in the home folder — and to none otherwise.
 */
export function useProjectSessions(projectId: string): {
	mine: TerminalTab[];
	elsewhere: TerminalTab[];
} {
	const tabs = useTerminalStore((s) => s.tabs);
	const isMine = useBelongsToProject(projectId);
	return useMemo(() => {
		const mine: TerminalTab[] = [];
		const elsewhere: TerminalTab[] = [];
		for (const tab of tabs) {
			if (!isPutAway(tab)) (isMine(tab.spec.cwd) ? mine : elsewhere).push(tab);
		}
		return { mine, elsewhere };
	}, [tabs, isMine]);
}

/** Whether something running in `cwd` is this project's, by the rule above. */
export function useBelongsToProject(projectId: string): (cwd: string) => boolean {
	const projects = useShellStore((s) => s.projects);
	const activeProject = useShellStore((s) => s.activeProject);
	return useMemo(() => {
		const folders: ProjectFolders[] = (projects ?? [])
			.filter((p) => p.archived_at == null || p.id === projectId)
			.map((p) => ({
				id: p.id,
				roots: [
					...(p.root_path ? [p.root_path] : []),
					...(p.id === activeProject?.id ? activeProject.extra_roots : []),
				],
			}));
		const rootless = !projects?.find((p) => p.id === projectId)?.root_path;
		return (cwd: string) => {
			const owner = projectIdForCwd(cwd, folders);
			return owner === projectId || (owner === null && rootless);
		};
	}, [projects, activeProject, projectId]);
}

export function SessionsSection({ projectId }: ExplorerSectionContext) {
	const conversationsOn = useConversationsEnabled();
	const { own, loose } = useProjectConversations(projectId);
	const listed = own.length + loose.length;
	const listError = useConversations().error;
	const { mine, elsewhere } = useProjectSessions(projectId);
	const [showElsewhere, setShowElsewhere] = useState(false);
	const restoreError = useTerminalStore((s) => s.restoreError);
	const dismissRestoreError = useTerminalStore((s) => s.dismissRestoreError);

	const openSession = useCallback((sessionId: string) => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'terminal', sessionId });
	}, []);

	const openSessionSplit = useCallback((sessionId: string) => {
		const { focusedId, placeView } = usePaneStore.getState();
		placeView(focusedId, { kind: 'terminal', sessionId }, 'right');
	}, []);

	const handleStartSession = useCallback(() => {
		if (conversationsEnabled() && !currentShare()) {
			openNewSession();
			return;
		}
		const sessionId = createTerminalSession();
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'terminal', sessionId });
	}, []);

	// A failed restore is not "no sessions": say so above whatever is shown.
	const restoreRow = restoreError ? (
		<SectionErrorRow
			message={restoreError.message}
			onRetry={dismissRestoreError}
			actionLabel={restoreError.holdsSave ? 'Resume saving' : 'Dismiss'}
			// The "saving resumed, copied to …" notice reports a success.
			tone={restoreError.backupKey ? 'info' : 'error'}
		/>
	) : null;

	const listRow = listError ? (
		<SectionErrorRow
			message="Couldn't read the conversations"
			onRetry={() => void refreshConversations()}
			actionLabel="Try again"
		/>
	) : null;

	const nothingOpen = mine.length === 0 && elsewhere.length === 0 && listed === 0;

	if (nothingOpen && (restoreRow || listRow)) {
		return (
			<div className="py-1">
				{restoreRow}
				{listRow}
			</div>
		);
	}

	if (nothingOpen) {
		return (
			<EmptyState
				data-state="explorer-sessions-empty"
				icon={TerminalSquare}
				heading="No sessions in this project"
				body={
					conversationsOn
						? 'A session is Claude working on something. Start one as a conversation or in a terminal.'
						: 'A session is a terminal with an engine in it. Starting one also starts the cost and tool feed.'
				}
				action={{ label: 'Start a session', onClick: handleStartSession }}
			/>
		);
	}

	const renderSession = (tab: TerminalTab) => {
		const isRunning = tab.status === 'running';
		const isSpawning = tab.status === 'spawning';
		const pulseClass = isRunning
			? 'bg-emerald-500'
			: isSpawning
			? 'bg-amber-500 animate-pulse'
			: 'bg-muted-foreground/40';

		return (
			<EffectiveContextMenu
				key={tab.id}
				menuId="session"
				// A-9: `rename` (it needed `window.prompt`; no dialog-shim
				// prompt exists) and `kill-session` (removing the tab entry
				// doesn't kill its PTY, and there is no tab→PTY kill API) are
				// left out until they have real handlers.
				builtinsNeedHandler
				handlers={{
					open: () => openSession(tab.id),
					'open-to-side': () => openSessionSplit(tab.id),
					'make-dispatch': () =>
						useShellStore.getState().setCompanionTarget({ kind: 'session', session_id: tab.id }),
					'hand-to-chi': () => handToChi(tab.title || tab.id),
				}}
			>
				<ListRow
					size="sm"
					onActivate={() => openSession(tab.id)}
					title={tab.title || tab.id}
					className="w-full gap-1.5 px-2"
				>
					<span className={cn('size-1.5 shrink-0 rounded-full', pulseClass)} aria-hidden="true" />
					<span className="flex-1 truncate text-xs">{tab.title || `Terminal (${tab.id.slice(0, 6)})`}</span>
					<span className="text-[10px] text-muted-foreground font-mono">
						{tab.spec.cmd?.[0] || 'sh'}
					</span>
				</ListRow>
			</EffectiveContextMenu>
		);
	};

	return (
		<div className="py-1">
			{restoreRow}
			{listRow}
			<ConversationRows rows={own} />
			{mine.map(renderSession)}
			{mine.length === 0 && own.length === 0 && (
				<div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground">
					<span>None in this project</span>
					<button
						type="button"
						onClick={handleStartSession}
						className="rounded px-1.5 py-0.5 text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						Start a session
					</button>
				</div>
			)}
			{loose.length > 0 && (
				<section aria-labelledby="explorer-loose-sessions">
					<h3
						id="explorer-loose-sessions"
						className="m-0 px-2 pb-0.5 pt-2 text-[10px] font-medium text-muted-foreground"
					>
						Not in a project
					</h3>
					<ConversationRows rows={loose} />
				</section>
			)}
			{elsewhere.length > 0 && (
				<>
					<ListRow
						size="sm"
						onActivate={() => setShowElsewhere((v) => !v)}
						aria-expanded={showElsewhere}
						className="w-full gap-1.5 px-2"
						data-testid="explorer-sessions-elsewhere"
					>
						{showElsewhere ? (
							<ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
						) : (
							<ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
						)}
						<span className="flex-1 truncate text-xs">{elsewhere.length} in other folders</span>
					</ListRow>
					{showElsewhere && elsewhere.map(renderSession)}
				</>
			)}
		</div>
	);
}
