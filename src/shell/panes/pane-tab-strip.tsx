import { useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import type { LeafNode, PaneView } from '@/lib/panes/types';
import type { SessionRow } from '@/lib/transport/chat-client';
import { EngineLogo } from '@/conversation/engine-logo';
import { StateMark } from '@/conversation/state-mark';
import { useConversations } from '@/shell/conversations/store';
import { usePaneStore } from '@/lib/panes/pane-store';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { confirmDiscard, discardClosedSessions, guardedCloseTab } from '@/lib/panes/unsaved-guard';
import { useDragState } from '@/lib/panes/drag-state';
import { beginPointerDrag, useDropTarget } from '@/lib/panes/pointer-drag';
import { TabStrip, Tab } from '@/components/ui/tab-strip';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { useTerminalTitles } from '@/terminal/use-terminal-titles';
import { shouldCapitalizeLabel, viewLabel, viewSubtitle } from './pane-view-label';
import { usePaneDisplayNameResolver } from './use-pane-display-names';
import { viewWorkspace } from './tab-workspace';
import { NewTabMenu, useAnchorRect } from './new-tab-menu';
import { PinArtifactDialog } from './pin-artifact-dialog';
import { cn } from '@/components/ui/utils';
import { copyText } from '@/lib/clipboard';

// Shipped wording of the tab menu (the registry names are longer, for the
// Actions tab); the toggle-pin label is per tab, below.
const TAB_MENU_LABELS: Readonly<Record<string, string>> = {
	'pin-sidebar': 'Pin to sidebar…',
	'tab.move-left': 'Move left',
	'tab.move-right': 'Move right',
	'tab.move-to-new-pane-right': 'Move to new pane (right)',
	'tab.move-to-new-pane-down': 'Move to new pane (down)',
	'copy-path': 'Copy path',
	'tab.close': 'Close',
	'tab.close-others': 'Close others',
	'tab.close-to-right': 'Close to the right',
};

/** A conversation's tab carries its engine's logo, after a mark when it is
 *  waiting for the person. */
function tabGlyph(tab: PaneView, conversations: readonly SessionRow[]) {
	if (tab.kind !== 'conversation') return undefined;
	const row = conversations.find((r) => r.id === tab.sessionId);
	if (!row) return undefined;
	return (
		<span className="flex shrink-0 items-center gap-1.5">
			{row.state === 'needs_you' && (
				<>
					<span aria-hidden="true" className="flex shrink-0">
						<StateMark state="needs_you" />
					</span>
					<span className="sr-only">Needs you:</span>
				</>
			)}
			<EngineLogo engine={row.engine_id} />
		</span>
	);
}

interface PaneTabStripProps {
	leaf: LeafNode;
	isFocused: boolean;
}

export function PaneTabStrip({ leaf, isFocused }: PaneTabStripProps) {
	const switchTab = usePaneStore((s) => s.switchTab);
	const closeTab = usePaneStore((s) => s.closeTab);
	const focusPane = usePaneStore((s) => s.focusPane);
	const toggleTabPinned = usePaneStore((s) => s.toggleTabPinned);
	const reorderTab = usePaneStore((s) => s.reorderTab);
	const moveTab = usePaneStore((s) => s.moveTab);

	// Path of the artifact being pinned to the sidebar via the tab context menu
	// (null = dialog closed). Reuses the same PinArtifactDialog as the address bar.
	const [pinPath, setPinPath] = useState<string | null>(null);

	// Names terminal tabs by what they're running and where — `claude · shell`
	// rather than N tabs all reading "Terminal".
	const resolveTerminal = useTerminalTitles();
	// Names `/pkg/<id>` and `/ngwa/item/<id>` route tabs by their pkg manifest
	// or ngwa display name — `Studio` rather than `com.ikenga.studio`.
	const resolveDisplayName = usePaneDisplayNameResolver();
	// Names a conversation's tab, and gives it its engine's logo and its state.
	const { rows: conversations } = useConversations();

	// Close every closable (non-pinned) tab except `keepIdx`. Ask once about
	// unsaved edits across all of them (plans/file-editing), then read fresh
	// state and close in DESCENDING index order so earlier closes never shift
	// the indices of the ones still to close.
	async function closeMany(pick: (i: number) => boolean) {
		const lf = findLeaf(usePaneStore.getState().root, leaf.id);
		if (!lf) return;
		const views = lf.tabs.filter((t, i) => pick(i) && !t.pinned);
		const keys = await confirmDiscard(leaf.id, views);
		if (keys === null) return;
		const now = findLeaf(usePaneStore.getState().root, leaf.id);
		if (!now) return;
		for (let i = now.tabs.length - 1; i >= 0; i--) {
			if (views.includes(now.tabs[i])) closeTab(leaf.id, i);
		}
		// Only the tabs that really closed lose their edits.
		discardClosedSessions(leaf.id, keys);
	}
	function closeOthers(keepIdx: number) {
		void closeMany((i) => i !== keepIdx);
	}
	function closeToRight(fromIdx: number) {
		void closeMany((i) => i > fromIdx);
	}

	const [menuOpen, setMenuOpen] = useState(false);
	const addBtnRef = useRef<HTMLButtonElement | null>(null);
	const anchor = useAnchorRect(menuOpen, addBtnRef);

	// Drop indicator for in-strip reorder: { idx, side }. `side='before'`
	// means the drop will insert *before* tab idx; `'after'` means after.
	const [dropAt, setDropAt] = useState<{ idx: number; side: 'before' | 'after' } | null>(null);

	// The slot under client `x`: which tab, and which half of it. Past the last
	// tab (empty strip space) counts as after the last one.
	function slotAt(stripEl: Element, x: number): { idx: number; side: 'before' | 'after' } | null {
		const tabEls = Array.from(
			stripEl.querySelectorAll<HTMLElement>('[role="tab"][data-tab-index]')
		);
		if (tabEls.length === 0) return null;
		for (const el of tabEls) {
			const r = el.getBoundingClientRect();
			if (x < r.left && el === tabEls[0])
				return { idx: Number(el.dataset.tabIndex), side: 'before' };
			if (x >= r.left && x <= r.right) {
				return {
					idx: Number(el.dataset.tabIndex),
					side: x < r.left + r.width / 2 ? 'before' : 'after',
				};
			}
		}
		return { idx: Number(tabEls[tabEls.length - 1].dataset.tabIndex), side: 'after' };
	}

	// In-strip reorder: one pointer-drag target for the whole strip. Only this
	// pane's own tabs reorder here; moves between panes go through the body
	// drop zones.
	const stripDrop = useDropTarget({
		accepts: () => {
			const d = useDragState.getState();
			return d.active && d.source === 'pane' && d.srcLeafId === leaf.id;
		},
		onOver: (x, _y, el) => {
			const slot = slotAt(el, x);
			if (!slot || slot.idx === useDragState.getState().srcTabIdx) {
				setDropAt(null);
				return;
			}
			setDropAt((prev) => (prev && prev.idx === slot.idx && prev.side === slot.side ? prev : slot));
		},
		onLeave: () => setDropAt(null),
		onDrop: (x, _y, el) => {
			setDropAt(null);
			const d = useDragState.getState();
			const from = d.srcTabIdx;
			const slot = slotAt(el, x);
			if (slot && from != null && slot.idx !== from) {
				// Destination index in the *current* tabs array.
				let to = slot.side === 'before' ? slot.idx : slot.idx + 1;
				if (from < to) to -= 1;
				if (to !== from) reorderTab(leaf.id, from, to);
			}
			d.end();
		},
	});

	// Per `<workspace>/design/shell/concepts/_shared/shell.css` §"Workspace tint on tabs":
	// single-workspace strips suppress inactive hairlines (the pane focus accent
	// already announces the workspace). Mixed strips opt in to the per-tab tint
	// hairline so inactive tabs each show their own workspace at low alpha.
	const isMixedWorkspace = useMemo(() => {
		if (leaf.tabs.length < 2) return false;
		const ws = leaf.tabs.map(viewWorkspace);
		return ws.some((w) => w !== ws[0]);
	}, [leaf.tabs]);

	function activate(idx: number) {
		focusPane(leaf.id);
		switchTab(leaf.id, idx);
	}

	function handleAddClick() {
		focusPane(leaf.id);
		setMenuOpen((v) => !v);
	}

	return (
		<div
			className={cn(
				'flex h-8 shrink-0 items-stretch border-b border-border bg-card',
				isFocused ? 'opacity-100' : 'opacity-80'
			)}
		>
			<TabStrip
				label="Open tabs"
				className="flex-1"
				activeIdx={leaf.activeTabIdx}
				count={leaf.tabs.length}
				onSwitch={activate}
				onReorder={(from, to) => reorderTab(leaf.id, from, to)}
				mixed={isMixedWorkspace}
				dropTarget={stripDrop}
			>
				{leaf.tabs.map((tab, idx) => {
					const isActive = idx === leaf.activeTabIdx;
					const isPinned = Boolean(tab.pinned);
					const ws = viewWorkspace(tab);
					const label = viewLabel(tab, resolveTerminal, resolveDisplayName);
					const tabPath = tab.kind === 'artifact' || tab.kind === 'route' ? tab.path : undefined;
					return (
						<EffectiveContextMenu
							key={`${idx}-${tab.kind}`}
							menuId="tab"
							target={{
								resource: tabPath,
								paneKind: tab.kind,
							}}
							conditions={{ 'artifact-tab': tab.kind === 'artifact' }}
							// §6A.10 — the single-pointer alternative to drag-reorder
							// that WCAG 2.5.7 requires; §6A.2 — moving a leaf's only tab
							// to a new pane would just close the leaf it came from.
							disabled={(id) =>
								id === 'tab.move-left'
									? idx === 0
									: id === 'tab.move-right'
										? idx === leaf.tabs.length - 1
										: id === 'tab.move-to-new-pane-right' || id === 'tab.move-to-new-pane-down'
											? leaf.tabs.length < 2
											: id === 'tab.close'
												? isPinned
												: false
							}
							labels={{ ...TAB_MENU_LABELS, 'tab.toggle-pin': isPinned ? 'Unpin tab' : 'Pin tab' }}
							handlers={{
								'pin-sidebar': () => {
									if (tab.kind === 'artifact') setPinPath(tab.path);
								},
								'tab.toggle-pin': () => toggleTabPinned(leaf.id, idx),
								'tab.move-left': () => reorderTab(leaf.id, idx, idx - 1),
								'tab.move-right': () => reorderTab(leaf.id, idx, idx + 1),
								'tab.move-to-new-pane-right': () => moveTab(leaf.id, idx, leaf.id, 'right'),
								'tab.move-to-new-pane-down': () => moveTab(leaf.id, idx, leaf.id, 'bottom'),
								// Copy path only where the tab has one (artifact / route), as shipped.
								...(tabPath !== undefined ? { 'copy-path': () => void copyText(tabPath) } : {}),
								'tab.close': () => void guardedCloseTab(leaf.id, idx),
								'tab.close-others': () => closeOthers(idx),
								'tab.close-to-right': () => closeToRight(idx),
							}}
							builtinsNeedHandler
						>
							<Tab
								index={idx}
								active={isActive}
								ws={ws}
								label={label}
								glyph={tabGlyph(tab, conversations)}
								// See `shouldCapitalizeLabel`: terminal labels, resolved
								// display names, and any dotted label (an unresolved
								// reverse-DNS id, where CSS capitalize treats "." as a
								// word boundary) all skip title-casing.
								labelClassName={
									shouldCapitalizeLabel(tab, label, resolveDisplayName) ? 'capitalize' : undefined
								}
								title={`${label}${isPinned ? ' (pinned)' : ''}\n${viewSubtitle(tab, resolveTerminal)}`}
								pinned={isPinned}
								closable={!isPinned}
								onActivate={() => activate(idx)}
								onClose={() => void guardedCloseTab(leaf.id, idx)}
								onTogglePin={() => toggleTabPinned(leaf.id, idx)}
								onMiddleClick={!isPinned ? () => void guardedCloseTab(leaf.id, idx) : undefined}
								dropEdge={dropAt?.idx === idx ? dropAt.side : null}
								className={cn(
									'border-r border-border',
									isPinned ? 'min-w-[32px] max-w-[140px] px-2' : 'min-w-[120px] max-w-[180px] px-3'
								)}
								onDragPointerDown={
									isPinned
										? undefined
										: (e) =>
												beginPointerDrag(e, {
													label,
													onStart: () => useDragState.getState().startPane(leaf.id, idx),
													onEnd: () => {
														useDragState.getState().end();
														setDropAt(null);
													},
												})
								}
							/>
						</EffectiveContextMenu>
					);
				})}
			</TabStrip>
			<button
				ref={addBtnRef}
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					handleAddClick();
				}}
				title="New tab in pane"
				aria-label="New tab"
				aria-expanded={menuOpen}
				className="flex h-full w-8 items-center justify-center text-muted-foreground hover:bg-accent hover:text-accent-foreground"
			>
				<Plus className="h-3.5 w-3.5" />
			</button>
			<NewTabMenu leaf={leaf} open={menuOpen} onClose={() => setMenuOpen(false)} anchor={anchor} />
			{pinPath !== null && (
				<PinArtifactDialog
					open
					onOpenChange={(o) => {
						if (!o) setPinPath(null);
					}}
					path={pinPath}
					onPinned={() => setPinPath(null)}
				/>
			)}
		</div>
	);
}
