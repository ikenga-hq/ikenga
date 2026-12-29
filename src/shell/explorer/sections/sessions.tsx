import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	ChevronDown,
	ChevronRight,
	History,
	LayoutGrid,
	Plus,
	ShieldOff,
	TerminalSquare,
} from 'lucide-react';
import { ListRow } from '@/components/ui/list-row';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { type ProjectFolders, projectIdForCwd } from '@/lib/paths/project-root';
import { isPutAway, type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { createTerminalSession } from '@/terminal/single-terminal';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { handToChi } from '@/shell/companion/companion-store';
import { currentShare } from '@/lib/transport';
import type { SessionRow } from '@/lib/transport/chat-client';
import { EngineLogo } from '@/conversation/engine-logo';
import { MODES, SKIP } from '@/conversation/modes';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { scoreOf } from '@/shell/search/match';
import { openConversation, openNewSession } from '@/shell/conversations/open';
import {
	byAttention,
	conversationsEnabled,
	inProject,
	refreshConversations,
	useConversations,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { openPastSessions } from '@/shell/past-sessions/store';
import { boardIsShowing, openBoard } from '@/shell/chi-board/board-store';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionErrorRow } from '../section-error-row';
import { NotBack } from './not-back';
import { SectionNote } from './section-empty';
import {
	Group,
	holdPlaces,
	type Listed,
	type SessionItem,
	useSessionItems,
	withoutThoseInTerminals,
} from './session-rows';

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
				'inline-flex h-5 items-center gap-1 rounded-sm border bg-card px-2 text-xs text-muted-foreground @max-[18rem]/sechead:px-1',
				'hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
				// D-09 `.seclink[aria-current='page']` outranks its `:hover`.
				onBoard
					? 'border-primary text-foreground'
					: 'border-border-soft hover:border-[var(--border-strong)]'
			)}
		>
			<LayoutGrid className="h-3 w-3" aria-hidden="true" />
			{/* Icon-only in a narrow sidebar (section-frame's `sechead` container). */}
			<span className="@max-[18rem]/sechead:sr-only">Seats</span>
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
			className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
		>
			<Plus className="h-3 w-3" aria-hidden="true" />
			<span className="@max-[18rem]/sechead:sr-only">New</span>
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
	return mine.length + withoutThoseInTerminals(own, mine).length + loose.length;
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

/** Of those that are over, the newest few stay in sight. */
const OVER_IN_SIGHT = 3;
/** After the pointer and the keyboard have left. */
const SETTLES_MS = 1_000;

/** Whether someone is at the list: it keeps its order until they have left. */
function useSomeoneAt() {
	const [at, setAt] = useState(false);
	const [box, setBox] = useState<HTMLElement | null>(null);
	const pointer = useRef(false);
	const keys = useRef(false);
	const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const look = useCallback(() => {
		clearTimeout(leaving.current);
		if (pointer.current || keys.current) setAt(true);
		else leaving.current = setTimeout(() => setAt(false), SETTLES_MS);
	}, []);
	useEffect(() => () => clearTimeout(leaving.current), []);
	// A press in an empty part of a pane leaves the focus on the row.
	useEffect(() => {
		const press = (e: Event) => {
			const on = e.target as Element;
			if (!keys.current || box?.contains(on) || on.closest?.('[role="menu"]')) return;
			keys.current = false;
			look();
		};
		document.addEventListener('pointerdown', press, true);
		return () => document.removeEventListener('pointerdown', press, true);
	}, [box, look]);
	return {
		at,
		on: {
			ref: setBox,
			onPointerEnter: () => {
				pointer.current = true;
				look();
			},
			onPointerLeave: () => {
				pointer.current = false;
				look();
			},
			// React passes on what happens in a menu opened from a row, though that menu
			// is elsewhere in the page: so an open one counts as being here.
			onFocus: (e: React.FocusEvent) => {
				// A row that was clicked keeps the focus, for hours. That is no one here.
				const el = e.target as HTMLElement;
				keys.current = el.matches(':focus-visible, [data-by-key], [role="menu"], [role="menu"] *');
				look();
			},
			onBlur: () => {
				keys.current = false;
				look();
			},
		},
	};
}

/** The rows as they are drawn (`holdPlaces`). */
function useListed(items: SessionItem[], held: boolean, { all = false } = {}): Listed<SessionItem> {
	const drawn = useRef<Listed<SessionItem> | null>(null);
	const over = all ? [] : items.filter((r) => r.group === Group.Over);
	const now: Listed<SessionItem> = {
		shown: [...items.filter((r) => all || r.group !== Group.Over), ...over.slice(0, OVER_IN_SIGHT)],
		earlier: over.slice(OVER_IN_SIGHT),
		gone: new Set(),
	};
	const list = held && drawn.current ? holdPlaces(drawn.current, now) : now;
	useEffect(() => {
		drawn.current = list;
	});
	return list;
}

/** A list with nothing folded away. */
function Lines({ items, held }: { items: SessionItem[]; held: boolean }) {
	const { shown, gone } = useListed(items, held, { all: true });
	return shown.map((i) => <SessionLine key={i.key} item={i} gone={gone.has(i.key)} />);
}

const openTerminal = (sessionId: string, beside = false) => {
	const { focusedId, addTab, placeView } = usePaneStore.getState();
	const view = { kind: 'terminal' as const, sessionId };
	if (beside) placeView(focusedId, view, 'right');
	else addTab(focusedId, view);
};

const RUNS_ALL = 'Runs everything without asking';

function SessionLine({ item, gone }: { item: SessionItem; gone: boolean }) {
	const { of } = item;
	const isCurrent = usePaneStore((s) => {
		const view = s.focusedView();
		return (
			(view?.kind === 'conversation' || view?.kind === 'terminal') && view.sessionId === item.key
		);
	});
	const open = (beside = false) => {
		if (gone) return;
		if ('terminal' in of) openTerminal(of.terminal.id, beside);
		else openConversation(of.conversation.id, beside ? { toSide: true } : {});
	};
	const row = (
		<ListRow
			size="sm"
			selected={isCurrent && !gone}
			aria-current={isCurrent ? 'true' : undefined}
			aria-disabled={gone || undefined}
			onActivate={() => open()}
			title={`${item.name}\n${item.folder}`}
			className={cn(
				'gap-2 px-2.5 py-[5px] text-[13px] text-foreground',
				gone && 'cursor-default opacity-50 hover:bg-transparent'
			)}
		>
			<span aria-hidden className="flex w-3 shrink-0 justify-center">
				{item.mark ? (
					<StateMark kind={item.mark} />
				) : (
					<TerminalSquare className="size-3 text-muted-foreground" />
				)}
			</span>
			{item.engine && (
				<span className="flex shrink-0 text-muted-foreground">
					<EngineLogo engine={item.engine} size={12} />
				</span>
			)}
			<span className="min-w-0 flex-1 truncate">{item.name}</span>
			{item.asksNothing && !gone && (
				<span
					className="flex shrink-0 items-center gap-1 text-xs text-[var(--achievement-text)]"
					title={RUNS_ALL}
				>
					<ShieldOff aria-hidden className="size-3" />
					{item.asksNothing === 'chosen' && <span aria-hidden>{MODES[SKIP]?.short}</span>}
					<span className="sr-only">{RUNS_ALL}</span>
				</span>
			)}
			{(gone || item.word) && (
				<span className="shrink-0 text-xs text-muted-foreground">
					{gone ? 'closed' : item.word}
				</span>
			)}
		</ListRow>
	);
	if (gone) return row;
	const handlers: Record<string, () => void> = {
		open: () => open(),
		'open-to-side': () => open(true),
	};
	// Someone it is only shared with has no Chi here to hand it to.
	if (!currentShare()) handlers['hand-to-chi'] = () => handToChi(item.name);
	if ('terminal' in of && !currentShare()) {
		handlers['make-dispatch'] = () =>
			useShellStore.getState().setCompanionTarget({ kind: 'session', session_id: of.terminal.id });
	}
	return (
		// A-9: `rename` and `kill-session` have no handler here, so they are left out.
		<EffectiveContextMenu menuId="session" builtinsNeedHandler handlers={handlers}>
			{row}
		</EffectiveContextMenu>
	);
}

/** This project's sessions, and the way to those that are over and have no tab any more. */
export function SessionsSection(ctx: ExplorerSectionContext) {
	return (
		<>
			<ProjectSessions {...ctx} />
			{/* The owner's alone, as Replay is. */}
			{!currentShare() && (
				<ListRow
					size="sm"
					onActivate={openPastSessions}
					className="mb-1 gap-2 px-2.5 py-[5px] text-[13px]"
				>
					<span aria-hidden className="flex w-3 shrink-0 justify-center">
						<History className="size-3" />
					</span>
					<span className="flex-1 truncate">Past sessions</span>
				</ListRow>
			)}
		</>
	);
}

function ProjectSessions({ projectId }: ExplorerSectionContext) {
	const { own, loose } = useProjectConversations(projectId);
	const { error: listError, loaded } = useConversations();
	const { mine, elsewhere } = useProjectSessions(projectId);
	const root = useShellStore((s) => s.projects.find((p) => p.id === projectId)?.root_path ?? null);
	const itemsOf = useSessionItems(root);
	const { at, on } = useSomeoneAt();
	const items = itemsOf(mine, withoutThoseInTerminals(own, mine));
	const { shown, earlier, gone } = useListed(items, at);
	const [showEarlier, setShowEarlier] = useState(false);
	const [showElsewhere, setShowElsewhere] = useState(false);
	const restoreError = useTerminalStore((s) => s.restoreError);
	const dismissRestoreError = useTerminalStore((s) => s.dismissRestoreError);
	const nameOf = (t: TerminalTab) => items.find((i) => i.key === t.id)?.name ?? t.title;
	const share = currentShare();

	const start = useCallback(() => {
		if (conversationsEnabled()) openNewSession();
		else openTerminal(createTerminalSession());
	}, []);

	if (share?.scope === 'artifact') {
		return <SectionNote>Sessions aren’t shared with you.</SectionNote>;
	}

	// A failed read is not "no sessions": say so above whatever is shown.
	const problems = (
		<>
			{restoreError && (
				<SectionErrorRow
					message={restoreError.message}
					onRetry={dismissRestoreError}
					actionLabel={restoreError.holdsSave ? 'Resume saving' : 'Dismiss'}
					// The "saving resumed, copied to …" notice reports a success.
					tone={restoreError.backupKey ? 'info' : 'error'}
				/>
			)}
			{listError && (
				<SectionErrorRow
					message="Couldn’t read the conversations"
					onRetry={() => void refreshConversations()}
					actionLabel="Try again"
				/>
			)}
		</>
	);
	const nothing =
		shown.length === 0 && earlier.length === 0 && loose.length === 0 && elsewhere.length === 0;
	if (nothing) {
		if (restoreError || listError) return <div className="py-1">{problems}</div>;
		if (!loaded) return <SectionNote>Reading…</SectionNote>;
		return (
			<div
				data-state="explorer-sessions-empty"
				className="flex flex-col items-start gap-2.5 px-2.5 py-2 text-[13px]"
			>
				<p className="m-0 text-muted-foreground">
					{share
						? 'No conversations in this project yet.'
						: 'Agents you start in this project appear here.'}
				</p>
				{!share && (
					<PanelButton kind="outline" onClick={start}>
						New session
					</PanelButton>
				)}
			</div>
		);
	}

	const line = (item: SessionItem) => (
		<SessionLine key={item.key} item={item} gone={gone.has(item.key)} />
	);
	return (
		<div className="py-1" {...on}>
			{problems}
			{!share && <NotBack tabs={mine} nameOf={nameOf} />}
			{shown.map(line)}
			{earlier.length > 0 && (
				<Fold
					open={showEarlier}
					onToggle={() => setShowEarlier((v) => !v)}
					words={`${earlier.length} earlier`}
				/>
			)}
			{showEarlier && earlier.map(line)}
			{shown.length === 0 && (
				<div className="flex items-center justify-between gap-2 px-2.5 py-1 text-[13px] text-muted-foreground">
					<span>None in this project</span>
					{!share && (
						<PanelButton kind="quiet" onClick={start}>
							New session
						</PanelButton>
					)}
				</div>
			)}
			{loose.length > 0 && (
				<section aria-labelledby="explorer-loose-sessions">
					<h3
						id="explorer-loose-sessions"
						className="m-0 px-2.5 pb-0.5 pt-2 text-xs font-medium text-muted-foreground"
					>
						Not in a project
					</h3>
					<Lines items={itemsOf([], loose)} held={at} />
				</section>
			)}
			{elsewhere.length > 0 && (
				<>
					<Fold
						open={showElsewhere}
						onToggle={() => setShowElsewhere((v) => !v)}
						words={`${elsewhere.length} in other folders`}
						testId="explorer-sessions-elsewhere"
					/>
					{showElsewhere && <Lines items={itemsOf(elsewhere, [])} held={at} />}
				</>
			)}
		</div>
	);
}

/** This project's sessions with a name like that, those behind "12 earlier" too. */
export function FoundSessions({ projectId, text }: { projectId: string; text: string }) {
	const { own, loose } = useProjectConversations(projectId);
	const { mine } = useProjectSessions(projectId);
	const root = useShellStore((s) => s.projects.find((p) => p.id === projectId)?.root_path ?? null);
	const itemsOf = useSessionItems(root);
	const all = itemsOf(mine, [...withoutThoseInTerminals(own, mine), ...loose]);
	const found = all.filter((i) => scoreOf(text, i.name) > 0);
	if (found.length === 0) return null;
	return (
		<section aria-label="Sessions" className="border-t border-border py-1">
			<h3 className="m-0 px-2.5 pb-0.5 pt-1.5 text-xs font-medium text-muted-foreground">
				{found.length === 1 ? '1 session' : `${found.length} sessions`}
			</h3>
			{found.map((i) => (
				<SessionLine key={i.key} item={i} gone={false} />
			))}
		</section>
	);
}

function Fold({
	open,
	onToggle,
	words,
	testId,
}: {
	open: boolean;
	onToggle: () => void;
	words: string;
	testId?: string;
}) {
	const Icon = open ? ChevronDown : ChevronRight;
	return (
		<ListRow
			size="sm"
			onActivate={onToggle}
			aria-expanded={open}
			className="gap-2 px-2.5 py-[5px] text-[13px]"
			data-testid={testId}
		>
			<Icon className="size-3 shrink-0" aria-hidden="true" />
			<span className="flex-1 truncate">{words}</span>
		</ListRow>
	);
}
