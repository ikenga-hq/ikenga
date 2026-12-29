// The actions search can find: everything the action store says this window can
// run, plus the skills' own actions and the pages packages provide.
//
// Every row that opens or starts something closes search first and acts a tick
// later, so search handing focus back never lands on top of what it opened.

import { useQuery } from '@tanstack/react-query';
import {
	AppWindow,
	CheckSquare,
	Columns2,
	Diamond,
	FileText,
	FolderOpen,
	Globe,
	History,
	Keyboard,
	LayoutGrid,
	type LucideIcon,
	Mail,
	MessageSquare,
	Monitor,
	Moon,
	PanelLeft,
	Pin,
	Plus,
	RotateCcw,
	Maximize2,
	Rows2,
	Search,
	Send,
	Settings,
	Sparkles,
	Sun,
	Target,
	TrendingUp,
	UserPlus,
	Users,
	Zap,
} from 'lucide-react';
import { dispatchAction, isDispatchable } from '@/components/pkg/actions/action-runner';
import { useEffectiveActions, useEffectiveMenu } from '@/lib/actions/store';
import { type IkengaMode, useIkengaStore } from '@/lib/ikenga/theme-store';
import { hasCommandHandler, ownerOf, runCommand } from '@/lib/keymap/commands';
import { labelFor } from '@/lib/keymap/registry';
import { findLeaf, getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import { usePkgActivityBarEntries } from '@/lib/pkg/use-activity-bar-entries';
import { OUTBOUND_PKG_ID } from '@/lib/queries/outbox-approvals-active';
import { queryKeys } from '@/lib/query-keys';
import { isRemoteWebSession, listAllSkillActions } from '@/lib/tauri-cmd';
import { openBoard } from '@/shell/chi-board/board-store';
import { openSeatForm } from '@/shell/companion/seat-actions';
import { type UnseatedSession, useSeatRoster } from '@/shell/companion/seat-roster';
import { sessionName } from '@/shell/companion/seat-sessions';
import { openNewSession } from '@/shell/conversations/open';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { resolveMenuItems, runMenuAction } from '@/shell/menu/resolve';
import { useAppLockStore } from '@/shell/people/app-lock-store';
import { useCurrentShare } from '@/shell/people/use-shared-projects';
import { openBeside, openHere } from '@/shell/search/open';
import { regionFor } from '@/shell/shortcuts-view';
import { createClaudeTerminalSession, createTerminalSession } from '@/terminal/single-terminal';

/** One action, as a search result. */
export interface ActionHit {
	id: string;
	label: string;
	/** Where it belongs, or what it acts on. */
	detail?: string;
	/** More words that find it. */
	also?: string;
	Icon: LucideIcon;
	shortcut?: string;
	/** Shown, but can't be chosen. `detail` says why. */
	disabled?: boolean;
	run: () => void;
	/** For the ones that open something: opens it in a new pane. */
	beside?: () => void;
}

// Domain → leading glyph. The manifest has no per-action icon.
const DOMAIN_ICONS: Record<string, LucideIcon> = {
	mail: Mail,
	outbound: Send,
	finance: TrendingUp,
	tasks: CheckSquare,
	sales: Users,
	content: FileText,
	research: Search,
	strategy: Target,
};

function iconForDomain(domain: string | undefined): LucideIcon {
	return (domain && DOMAIN_ICONS[domain]) || Sparkles;
}

/**
 * Every installed skill's actions. No pkg-install Tauri event exists to
 * invalidate on, so this leans on a ~30s staleTime (design default). Refetches
 * on window refocus like every other query, and any future pkg-install event
 * can invalidate `queryKeys.skillActions.all`.
 */
export function useAllSkillActions() {
	return useQuery({
		queryKey: queryKeys.skillActions.all,
		queryFn: listAllSkillActions,
		staleTime: 30_000,
	});
}

export const THEME_CYCLE: Record<IkengaMode, IkengaMode> = {
	light: 'dark',
	dark: 'system',
	system: 'light',
};

const THEME_ICON: Record<IkengaMode, LucideIcon> = {
	light: Sun,
	dark: Moon,
	system: Monitor,
};

export const THEME_LABEL: Record<IkengaMode, string> = {
	light: 'Light',
	dark: 'Dark',
	system: 'System',
};

// Built-ins' glyphs belong to the surface that shows them.
const PALETTE_MENU_ICON: Readonly<Record<string, LucideIcon>> = {
	'pane.split-right': Columns2,
	'pane.split-down': Rows2,
	'pane.maximise': Maximize2,
	'pane.reopen': RotateCcw,
	'explorer.toggle': PanelLeft,
	'companion.toggle': MessageSquare,
	'needs-you.open': Diamond,
	'palette.projects': FolderOpen,
	'shortcuts.open': Keyboard,
};

/** The rail's `sessionMenuItems` rule for *Seat this session…*. */
export function firstSeatableSession(unseated: readonly UnseatedSession[]): UnseatedSession | null {
	return unseated.find((u) => u.engineId !== null && u.status === 'running') ?? null;
}

/** Commands with nothing to do from here: search itself, and a second name for
 *  one that is already in the list. */
const NOT_HERE = new Set([
	'palette.open',
	'palette.close',
	'palette.toggle-shortcuts',
	'palette.views',
	'shortcuts.open-quick',
]);
/** Owners whose commands work whatever has focus. */
const ANYWHERE = new Set(['workspace', 'rail', 'title-row', 'palette', 'window', 'frame']);
/** These turn search into something else, so it stays open. */
const STAYS = (id: string) => id.startsWith('palette.') || id === 'shortcuts.open';

const OUTBOX_PAGES: ReadonlyArray<readonly [string, string]> = [
	['approvals', 'Outbox approvals'],
	['email', 'Outbox email'],
	['newsletter', 'Outbox newsletters'],
	['social', 'Outbox social posts'],
	['sent', 'Outbox sent'],
];

export interface PaletteActionsOptions {
	close: () => void;
	showShortcuts: () => void;
	startPin: () => void;
	attachChrome: () => void;
}

export interface PaletteActions {
	hits: ActionHit[];
	/** The skills' actions couldn't be read; the rest still work. */
	error: { why: string; retry: () => void } | null;
}

export function usePaletteActions({
	close,
	showShortcuts,
	startPin,
	attachChrome,
}: PaletteActionsOptions): PaletteActions {
	const skills = useAllSkillActions();
	const menu = useEffectiveMenu('palette');
	const actions = useEffectiveActions();
	const pkgs = usePkgActivityBarEntries();
	const { unseated } = useSeatRoster();
	const seatable = firstSeatableSession(unseated);
	const mode = useIkengaStore((s) => s.mode);
	const setMode = useIkengaStore((s) => s.setMode);
	const panes = usePaneStore((s) => getLeafIdsInOrder(s.root).length);
	const onPage = usePaneStore((s) => {
		const leaf = findLeaf(s.root, s.focusedId);
		return leaf?.tabs[leaf.activeTabIdx]?.kind === 'route';
	});
	const canLock = useAppLockStore((s) => Boolean(s.status?.secretSet)) && !isRemoteWebSession();

	const share = useCurrentShare();
	// Starting one inside someone else's share isn't allowed.
	const canTalk = useConversationsEnabled() && !share;

	const then = (run: () => void) => () => {
		close();
		setTimeout(run, 0);
	};
	const opens = (make: () => PaneView) => ({
		run: then(() => openHere(make())),
		beside: then(() => openBeside(make())),
	});
	const page = (path: string) => ({
		run: then(() => usePaneStore.getState().navigateFocused(path)),
		beside: then(() => openBeside({ kind: 'route', path })),
	});

	const hits: ActionHit[] = [];
	const next = THEME_CYCLE[mode];
	hits.push(
		{
			id: 'pane.new-shell-terminal',
			label: 'New terminal',
			also: 'shell session',
			Icon: Plus,
			shortcut: labelFor('pane.new-shell-terminal'),
			...opens(() => ({ kind: 'terminal', sessionId: createTerminalSession() })),
		},
		{
			id: 'pane.new-claude-terminal',
			label: 'New Claude terminal',
			also: 'agent session',
			Icon: Plus,
			shortcut: labelFor('pane.new-claude-terminal'),
			...opens(() => ({ kind: 'terminal', sessionId: createClaudeTerminalSession() })),
		},
		...(canTalk
			? [
					{
						id: 'conversation.new',
						label: 'New conversation',
						also: 'chat session agent',
						Icon: Plus,
						run: then(() => openNewSession('conversation')),
					},
				]
			: []),
		{
			id: 'pane.new-artifact',
			label: 'New artifact…',
			Icon: Sparkles,
			shortcut: labelFor('pane.new-artifact'),
			...page('/projects/new-artifact'),
		}
	);

	const starts = hits.length;

	// What the palette menu holds, in the order it was arranged in Settings.
	for (const row of resolveMenuItems(menu, { handlers: { 'shortcuts.open': showShortcuts } })) {
		if (row.kind === 'separator') continue;
		hits.push({
			id: row.id,
			label: row.label,
			detail: row.id.includes('.') && !row.id.includes(':') ? regionFor(row.id).label : undefined,
			also: row.id === 'shortcuts.open' ? 'keys bindings help' : undefined,
			Icon: PALETTE_MENU_ICON[row.id] ?? Zap,
			shortcut: row.shortcut || undefined,
			run: STAYS(row.id) ? row.run : then(row.run),
		});
	}

	hits.push(
		{
			id: 'theme.toggle',
			label: `Toggle theme: ${THEME_LABEL[mode]} → ${THEME_LABEL[next]}`,
			also: 'appearance light dark system',
			Icon: THEME_ICON[next],
			// Search stays open: the theme changes behind it, and Enter goes on.
			run: () => setMode(next),
		},
		{
			id: 'chi.board',
			label: 'Open the seat board',
			detail: 'Chi',
			also: 'chi seats roster all',
			Icon: LayoutGrid,
			run: then(openBoard),
			beside: then(() => openBeside({ kind: 'route', path: '/chi' })),
		},
		{
			id: 'chi.new-seat',
			label: 'New seat',
			detail: 'Chi',
			also: 'chi create',
			Icon: Plus,
			run: then(() => openSeatForm()),
		},
		{
			id: 'chi.seat-session',
			label: 'Seat this session…',
			detail: seatable ? sessionName(seatable.id) : 'every session already has a seat',
			also: 'chi unseated',
			Icon: UserPlus,
			disabled: !seatable,
			run: then(() => seatable && openSeatForm({ seatSession: seatable.id })),
		},
		{
			id: 'rail.pin-route',
			label: 'Pin this page to the activity bar…',
			also: 'focused route rail sidebar',
			detail: onPage ? undefined : 'this pane shows a file or a session, not a page',
			Icon: Pin,
			disabled: !onPage,
			run: startPin,
		}
	);
	// Managed Chrome runs beside the desktop app; a browser session has nothing
	// to attach it through (gap audit rank 16).
	if (!isRemoteWebSession()) {
		hits.push({
			id: 'chrome.attach',
			label: 'Attach a Chrome profile or tab…',
			Icon: Globe,
			run: attachChrome,
		});
	}
	// The owner's alone, as Replay is.
	if (!share) {
		hits.push({
			id: 'page:past-sessions',
			label: 'Past sessions',
			also: 'history earlier old claude resume replay',
			Icon: History,
			...page('/past-sessions'),
		});
	}
	hits.push({
		id: 'rail.settings',
		label: 'Go to Settings',
		Icon: Settings,
		shortcut: labelFor('rail.settings'),
		...page('/settings'),
	});

	// Pages come from the packages that provide them: no package, no row.
	const enabled = (id: string) => pkgs.enabledPkgIds?.has(id) ?? true;
	const views = pkgs.views.filter((v) => enabled(v.pkg_id));
	for (const v of views) {
		hits.push({
			id: `page:${v.qualified_id}`,
			label: `Go to ${v.title}`,
			detail: v.title === v.pkg_name ? undefined : v.pkg_name,
			Icon: AppWindow,
			...page(v.pane_route),
		});
	}
	if (pkgs.availablePkgIds?.has(OUTBOUND_PKG_ID) && enabled(OUTBOUND_PKG_ID)) {
		for (const [view, name] of OUTBOX_PAGES) {
			const own = `/pkg/${OUTBOUND_PKG_ID}/${view}`;
			if (views.some((v) => v.pane_route === own)) continue;
			hits.push({
				id: `page:outbox/${view}`,
				label: `Go to ${name}`,
				Icon: view === 'approvals' ? CheckSquare : Send,
				...page(`/outbox/${view}`),
			});
		}
	}

	// Everything else the store holds that works without something selected.
	const listed = new Set(hits.map((h) => h.id));
	for (const a of actions) {
		if (listed.has(a.id) || menu?.hidden.includes(a.id)) continue;
		const own = a.source === 'personal' || a.source === 'project';
		if (!own) {
			if (a.source !== 'builtin' || a.hosted || a.osOnly || NOT_HERE.has(a.id)) continue;
			if (!hasCommandHandler(a.id) || !ANYWHERE.has(ownerOf(a.id) ?? '')) continue;
			if (a.id === 'people.lock-now' && !canLock) continue;
			const pane = /^pane\.focus-(\d)$/.exec(a.id);
			if (pane && Number(pane[1]) > panes) continue;
		}
		const run = own
			? () => runMenuAction(a.id)
			: () => void runCommand({ command: a.id, source: 'palette' });
		hits.push({
			id: a.id,
			label: a.name,
			detail: own
				? a.source === 'project'
					? 'Project action'
					: 'Your action'
				: regionFor(a.id).label,
			also: a.description,
			Icon: Zap,
			shortcut: labelFor(a.id) || undefined,
			run: STAYS(a.id) ? run : then(run),
		});
	}

	const skill = (skills.data ?? []).map((a): ActionHit => {
		const can = isDispatchable(a);
		const what = `${a.skill} / ${a.verb}`;
		return {
			// Two packages can carry the same skill, so the package is part of it.
			id: `skill:${a.pkgId}::${a.skill}/${a.verb}`,
			label: a.name,
			detail: can ? what : `${what} · can't be run from here yet`,
			also: a.domain,
			Icon: iconForDomain(a.domain),
			disabled: !can,
			run: then(() => void dispatchAction(a)),
		};
	});
	// Work first, then the shell's own; what can't run yet goes last.
	const ready = [
		...hits.slice(0, starts),
		...skill.filter((h) => !h.disabled),
		...hits.slice(starts),
	];
	return {
		hits: [
			...ready.filter((h) => !h.disabled),
			...ready.filter((h) => h.disabled),
			...skill.filter((h) => h.disabled),
		],
		error:
			skills.isError && !skills.data
				? {
						why: skills.error instanceof Error ? skills.error.message : String(skills.error),
						retry: () => void skills.refetch(),
					}
				: null,
	};
}
