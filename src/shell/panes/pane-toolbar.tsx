import {
	ArrowLeft,
	ArrowRight,
	ArrowUpRight,
	Camera,
	Code2,
	Copy,
	Download,
	ExternalLink,
	FolderOpen,
	History,
	Link as LinkIcon,
	Monitor,
	Maximize2,
	Minimize2,
	MoreHorizontal,
	Pin as PinIcon,
	RefreshCw,
	RotateCcw,
	Send,
	Smartphone,
	SplitSquareHorizontal,
	SplitSquareVertical,
	Tablet,
	X,
	ZoomIn,
	ZoomOut,
} from 'lucide-react';
import type { PaneId, PaneView } from '@/lib/panes/types';
import { labelFor } from '@/lib/keymap/registry';
import { isMaximised, usePaneStore } from '@/lib/panes/pane-store';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { guardedClosePane } from '@/lib/panes/unsaved-guard';
import { hasAddressBar } from '@/lib/panes/pane-address';
import { IconButton } from '@/components/ui/icon-button';
import { useEffectiveMenu } from '@/lib/actions/store';
import { resolveMenuItems, type RenderableMenuItem } from '@/shell/menu/resolve';
import { useWebviewRoute } from './pane-views';
import { dropRemoteHiddenRows } from './remote-menu-rows';
import {
	NO_PKG_PANE_MENU,
	PkgPaneMenuDataProvider,
	type PkgPaneMenuData,
	usePkgIdForPane,
} from './pkg-pane-menu';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { openExternalUrl } from '@/lib/transport';
import { desktopOnlyReason } from '@/lib/desktop-only';
import { isRemoteWebSession, pkgWebviewClearSession, screenshotPane } from '@/lib/tauri-cmd';
import { type ReactNode, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { handToChi } from '@/shell/companion/companion-store';
import { usePinsStore } from '@/lib/shell/pins-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { useIsSurfaceDetached } from '@/lib/window/detached-surfaces';
import { canPopOut, popOutSurface } from '@/lib/window/window-two';
import { showSeatNotice } from '@/shell/companion/seat-notice';
import { conversationSurfaceId } from '@/shell/conversations/open';
import { NEW_CONVERSATION } from '@/shell/conversations/store';
import { viewLabel } from './pane-view-label';
import { fileSurfaceId, popOutFile } from './pop-out-file';
import { isHtmlArtifactPath, resolveHtmlViewerUrl } from '@/viewer/lib/viewer-url';
import { type DeviceWidth, useViewerPaneState } from '@/viewer/viewer-pane-state';
import { copyText } from '@/lib/clipboard';
import { downloadLabel, downloadWithFeedback } from '@/viewer/chrome/download-file';
import { requestShareFile, useCanShareFile } from '@/shell/people/share-file';

// No shortcut on the viewer-zoom rows: the shipped `⌘+` / `⌘−` / `⌘0` labels
// belonged to the window-level `zoom.*` keys, not to these items (G-ACTIONS
// §1.3 rendering rule, §10.2); every row's label comes from the registry.

// The `pane` menu's shipped glyphs (`data-action` = the id).
const PANE_MENU_ICONS: Readonly<Record<string, ReactNode>> = {
	'pane.back': <ArrowLeft className="h-3.5 w-3.5" />,
	'pane.forward': <ArrowRight className="h-3.5 w-3.5" />,
	'pane.refresh': <RefreshCw className="h-3.5 w-3.5" />,
	'pane.split-right': <SplitSquareHorizontal className="h-3.5 w-3.5" />,
	'pane.split-down': <SplitSquareVertical className="h-3.5 w-3.5" />,
	'pane.maximise': <Maximize2 className="h-3.5 w-3.5" />,
	'pane.move-to-window': <ArrowUpRight className="h-3.5 w-3.5" />,
	'viewer.open-in-browser': <ExternalLink className="h-3.5 w-3.5" />,
	'viewer.toggle-source': <Code2 className="h-3.5 w-3.5" />,
	'reveal-files': <FolderOpen className="h-3.5 w-3.5" />,
	'files.download': <Download className="h-3.5 w-3.5" />,
	'viewer.copy-url': <LinkIcon className="h-3.5 w-3.5" />,
	'viewer.zoom-in': <ZoomIn className="h-3.5 w-3.5" />,
	'viewer.zoom-out': <ZoomOut className="h-3.5 w-3.5" />,
	'viewer.zoom-reset': <RotateCcw className="h-3.5 w-3.5" />,
	'viewer.device-phone': <Smartphone className="h-3.5 w-3.5" />,
	'viewer.device-tablet': <Tablet className="h-3.5 w-3.5" />,
	'viewer.device-full': <Monitor className="h-3.5 w-3.5" />,
	'pane.screenshot': <Camera className="h-3.5 w-3.5" />,
	'viewer.pin-to-artifacts': <PinIcon className="h-3.5 w-3.5" />,
	'hand-to-chi': <Send className="h-3.5 w-3.5" />,
	'viewer.toggle-history': <History className="h-3.5 w-3.5" />,
	'pane.close': <X className="h-3.5 w-3.5" />,
};

// The Device width radio group's values, per item id.
const DEVICE_VALUE: Readonly<Record<string, DeviceWidth>> = {
	'viewer.device-phone': '390',
	'viewer.device-tablet': '768',
	'viewer.device-full': 'full',
};

const HTML_ONLY_REASON = 'Only for web pages';

interface PaneToolbarProps {
	paneId: PaneId;
	/** Overrides the `⟳` action. The merged address-bar row (§6A.3) passes its
	 *  own history-aware refresh (`bumpKey`) instead of the default
	 *  `refreshPane` remount, so there's exactly one refresh control, not two. */
	onRefresh?: () => void;
	/** Address-bearing views only: folds Back / Forward into the `⋯` menu
	 *  instead of two more always-visible icons in the merged row — keeping
	 *  the resting control count down to the reserved `⟳ + ⋯` pair (a
	 *  four-pane resting layout only shows one focused pane's tools; the
	 *  v4 reference figure is 12 pane-chrome controls). */
	history?: {
		canGoBack: boolean;
		canGoForward: boolean;
		back: () => void;
		forward: () => void;
	};
	/** D-08 artifact `⋯` menu — "Pin to Artifacts". The pin dialog itself is
	 *  owned by `PaneAddressBar` (it's already there for the address bar's own
	 *  Pin button), so this menu just asks it to open. Only ever passed for an
	 *  artifact tab. */
	onPinToArtifacts?: () => void;
}

// §a11y line (WCAG 1.4.11, non-text contrast ≥ 3:1): IconButton's shared
// default hover (`hover:bg-accent`, i.e. `--color-accent` → `--bg-raised`)
// sits too close to the pane's own background in the dark Dusk Wood theme
// (measured ~1.17:1 by `e2e/panes.spec.ts`'s "a11y line" check) to register
// as a real non-text indicator. Scoped to just the two pane-tools buttons
// (not a shared `icon-button.tsx` change, which is outside this WP's Files
// list and would ripple into every other IconButton call site) — an
// arbitrary-value Tailwind class so `cn`/`twMerge` drops IconButton's own
// `hover:bg-accent`/`hover:text-accent-foreground` instead of losing to them
// on cascade order.
const PANE_TOOLS_HOVER = 'hover:bg-[color-mix(in_srgb,var(--fg)_65%,transparent)] hover:text-background';

// §a11y line (WCAG 1.4.11, non-text contrast ≥ 3:1) — focus-visible state.
// IconButton's shared `focus-visible:ring-ring` (→ `--primary`, the Dusk
// Wood rust) measured 2.74:1 against the pane background when composited
// (rgb(130,72,43) on rgb(12,10,8)) — below the 3:1 floor the hover fix
// above already targets for these same two buttons. Reuses the identical
// `color-mix(in_srgb, var(--fg) 65%, transparent)` swatch already proven at
// 7.06:1 non-text contrast for the hover state (settled value, measured with
// the button's transition removed via reduced-motion emulation so the read
// can't land mid-transition — see e2e/panes.spec.ts's "a11y line" test), so
// the focus ring and
// the hover background read as one consistent indicator color rather than
// introducing a third color. Only the ring *color* changes here — geometry
// (width, inset) stays whatever IconButton's own
// `focus-visible:ring-2 focus-visible:ring-inset` already sets.
const PANE_TOOLS_FOCUS = 'focus-visible:ring-[color-mix(in_srgb,var(--fg)_65%,transparent)]';

// The reserved pane-tools slot (§6A.1): exactly two buttons, `⟳` and `⋯`.
// Everything the old toolbar exposed as its own always-visible icon (split
// right, split down, close pane) now lives inside the `⋯` menu. The slot
// itself never reflows the row — it renders in both states, fading with
// `opacity` (no `display`/`visibility` swap, so a hovering pointer or a
// tabbed-in focus never loses its target mid-reveal, and a tooltip that was
// already open stays hoverable — WCAG 1.4.13).
//
// Reveal rule (§6A.1): visible on the focused pane always; on any other pane
// while *that pane* is hovered or contains focus. The parent `Pane` sets
// `group/pane` + `data-focused` on its root so this can react to either.
export function PaneTools({ paneId, onRefresh, history, onPinToArtifacts }: PaneToolbarProps) {
	const refreshPane = usePaneStore((s) => s.refreshPane);
	const activeTab = usePaneStore((s) => {
		const leaf = findLeaf(s.root, paneId);
		return leaf?.tabs[leaf.activeTabIdx];
	});
	// WP-45: pkg views get the D-08 `pkg-view` menu branch.
	const pkgId = usePkgIdForPane(paneId);
	const reload = () => (onRefresh ? onRefresh() : refreshPane(paneId));

	return (
		<div
			className={cn(
				'pane-tools flex items-center gap-0.5',
				'opacity-0 transition-opacity motion-reduce:transition-none',
				'group-hover/pane:opacity-100 group-focus-within/pane:opacity-100 group-data-[focused=true]/pane:opacity-100',
				'focus-within:opacity-100'
			)}
		>
			<WebviewSessionControl view={activeTab} paneId={paneId} />
			<ConversationPopOut view={activeTab} />
			<MaximiseButton paneId={paneId} />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<IconButton
						title="More pane actions"
						aria-label="More pane actions"
						aria-haspopup="menu"
						className={cn(PANE_TOOLS_HOVER, PANE_TOOLS_FOCUS)}
					>
						<MoreHorizontal className="h-3.5 w-3.5" />
					</IconButton>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-72">
					{/* Mounted only while the menu is open (Radix mounts content
					    lazily): no menu resolution, pkg kernel-status query or
					    viewer/pins subscription for a closed menu. */}
					{pkgId ? (
						<PkgPaneMenuDataProvider paneId={paneId} pkgId={pkgId} onReload={reload}>
							{(pkg) => (
								<PaneMenuBody
									paneId={paneId}
									reload={reload}
									history={history}
									onPinToArtifacts={onPinToArtifacts}
									pkg={pkg}
								/>
							)}
						</PkgPaneMenuDataProvider>
					) : (
						<PaneMenuBody
							paneId={paneId}
							reload={reload}
							history={history}
							onPinToArtifacts={onPinToArtifacts}
							pkg={NO_PKG_PANE_MENU}
						/>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** One pane, or all of them again. Nothing to do with only one. */
function MaximiseButton({ paneId }: { paneId: PaneId }) {
	const toggle = usePaneStore((s) => s.toggleMaximised);
	const count = usePaneStore((s) => s.leafCount());
	const maximised = usePaneStore(isMaximised);
	if (count < 2) return null;
	const key = labelFor('pane.maximise');
	if (maximised) {
		return (
			<button
				type="button"
				onClick={() => toggle(paneId)}
				title={key}
				className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-xs)] px-2 text-xs text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<Minimize2 aria-hidden className="h-3.5 w-3.5" />
				Show all {count} panes
			</button>
		);
	}
	return (
		<IconButton
			onClick={() => toggle(paneId)}
			title={`Maximise this pane (${key})`}
			aria-label="Maximise this pane"
			className={cn(PANE_TOOLS_HOVER, PANE_TOOLS_FOCUS)}
		>
			<Maximize2 className="h-3.5 w-3.5" />
		</IconButton>
	);
}

interface Submenu {
	label: string;
	has: (id: string) => boolean;
	icon: ReactNode;
	detail?: string;
	body?: (rows: RenderableMenuItem[]) => ReactNode;
}

const COPY_ROWS: ReadonlySet<string> = new Set(['copy-path', 'viewer.copy-url', 'pane.screenshot']);

/** The pane `⋯` menu (G-ACTIONS §1.3 `pane`), resolved from the effective
 *  model while it is open. */
function PaneMenuBody({
	paneId,
	reload,
	history,
	onPinToArtifacts,
	pkg,
}: Pick<PaneToolbarProps, 'paneId' | 'history' | 'onPinToArtifacts'> & {
	reload: () => void;
	pkg: PkgPaneMenuData;
}) {
	const splitPane = usePaneStore((s) => s.splitPane);
	const revealPath = usePaneStore((s) => s.revealPath);
	const canSplit = usePaneStore((s) => s.canSplit());
	const leafCount = usePaneStore((s) => s.leafCount());
	const activeTab = usePaneStore((s) => {
		const leaf = findLeaf(s.root, paneId);
		return leaf?.tabs[leaf.activeTabIdx];
	});

	const maximised = usePaneStore(isMaximised);
	const splitDisabled = !canSplit;
	const closeDisabled = leafCount <= 1;
	const canCopyPath = Boolean(activeTab && hasAddressBar(activeTab));
	const tabPath =
		activeTab && (activeTab.kind === 'artifact' || activeTab.kind === 'route') ? activeTab.path : undefined;

	// D-08 artifact `⋯` menu (designs/pane-chrome.html?state=artifact).
	const artifactPath = activeTab?.kind === 'artifact' ? activeTab.path : undefined;
	const isArtifact = artifactPath !== undefined;
	const isHtmlArtifact = Boolean(artifactPath && isHtmlArtifactPath(artifactPath));
	const viewerState = useViewerPaneState((s) => s.forPane(paneId));
	const zoomBy = useViewerPaneState((s) => s.zoomBy);
	const resetZoom = useViewerPaneState((s) => s.resetZoom);
	const setDevice = useViewerPaneState((s) => s.setDevice);
	const setVariant = useViewerPaneState((s) => s.setVariant);
	const alreadyPinned = usePinsStore((s) =>
		artifactPath ? (s.pins.some((p) => p.target === artifactPath) ?? false) : false
	);

	const inOwnWindow = useIsSurfaceDetached(artifactPath ? fileSurfaceId(artifactPath) : null);
	const canShare = useCanShareFile(artifactPath);
	const paneMenu = useEffectiveMenu('pane');
	const resolvedRows = resolveMenuItems(paneMenu, {
		target: { resource: tabPath, paneKind: activeTab?.kind },
		conditions: {
			history: Boolean(history),
			// A package has its own; a terminal and an empty pane have nothing to
			// read again.
			reloadable:
				pkg === NO_PKG_PANE_MENU && activeTab?.kind !== 'terminal' && activeTab?.kind !== 'new',
			'artifact-tab': isArtifact,
			'own-window': isArtifact && !inOwnWindow && canPopOut(),
			shareable: isArtifact && canShare,
			'artifact-or-route-tab': canCopyPath && tabPath !== undefined,
			...pkg.conditions,
		},
		disabled: (id) => {
			switch (id) {
				case 'pane.back':
					return !history?.canGoBack;
				case 'pane.forward':
					return !history?.canGoForward;
				case 'pane.split-right':
				case 'pane.split-down':
					return splitDisabled ? 'Six panes is the most. Close one to split again.' : false;
				case 'pane.maximise':
					return leafCount < 2 ? 'This is the only pane' : false;
				case 'viewer.open-in-browser':
				case 'viewer.copy-url':
					return isHtmlArtifact ? false : HTML_ONLY_REASON;
				case 'viewer.pin-to-artifacts':
					return alreadyPinned ? 'It’s there already' : false;
				case 'pane.close':
					return closeDisabled ? 'This is the only pane' : false;
				// `screenshot_pane` is not served to a browser session (gap
				// audit rank 15).
				case 'pane.screenshot':
					return desktopOnlyReason();
				default:
					return false;
			}
		},
		// Shipped wording, dynamic labels included.
		labels: {
			'pane.back': 'Back',
			'pane.forward': 'Forward',
			'pane.split-right': 'Split right',
			'pane.split-down': 'Split down',
			'pane.maximise': maximised ? `Show all ${leafCount} panes` : 'Maximise this pane',
			'pane.refresh': 'Reload',
			'copy-path': 'Path',
			'viewer.copy-url': 'Address',
			'pane.screenshot': 'Picture',
			'hand-to-chi': 'Hand to a Chi',
			'viewer.pin-to-artifacts': 'Add to Artifacts',
			'viewer.open-in-browser': 'Open in browser',
			'reveal-files': 'Show in Files',
			'viewer.device-phone': 'Phone, 390 px',
			'viewer.device-tablet': 'Tablet, 768 px',
			'viewer.device-full': 'Full width',
			'files.download': downloadLabel(),
			'files.share': 'Share…',
			'viewer.toggle-source': viewerState.variant === 'source' ? 'Close source' : 'Show source',
			'viewer.zoom-in': 'Zoom in',
			'viewer.zoom-out': 'Zoom out',
			'viewer.zoom-reset': `Reset zoom (${viewerState.zoom}%)`,
			'viewer.toggle-history': viewerState.variant === 'history' ? 'Close file history' : 'File history',
			'pane.close': 'Close pane',
		},
		icons: { ...PANE_MENU_ICONS, ...pkg.icons },
		destructive: ['pane.close'],
		handlers: {
			'pane.back': () => history?.back(),
			'pane.refresh': reload,
			'pane.forward': () => history?.forward(),
			...pkg.handlers,
			'pane.split-right': () => splitPane(paneId, 'horizontal'),
			'pane.split-down': () => splitPane(paneId, 'vertical'),
			'pane.maximise': () => usePaneStore.getState().toggleMaximised(paneId),
			'pane.move-to-window': () => artifactPath && void popOutFile(artifactPath),
			'copy-path': () => {
				if (tabPath !== undefined) void copyText(tabPath);
			},
			'viewer.open-in-browser': () => {
				if (artifactPath)
					void resolveHtmlViewerUrl(artifactPath)
						.then((url) => openExternalUrl(url))
						.catch(() => {});
			},
			'viewer.toggle-source': () => setVariant(paneId, viewerState.variant === 'source' ? 'default' : 'source'),
			'reveal-files': () => {
				if (artifactPath) revealPath(artifactPath);
			},
			'viewer.copy-url': () => {
				if (artifactPath)
					void resolveHtmlViewerUrl(artifactPath)
						.then((url) => copyText(url))
						.catch(() => {});
			},
			'files.download': () => {
				if (artifactPath) void downloadWithFeedback(artifactPath);
			},
			'files.share': () => {
				if (artifactPath) requestShareFile(artifactPath);
			},
			'viewer.zoom-in': () => zoomBy(paneId, 10),
			'viewer.zoom-out': () => zoomBy(paneId, -10),
			'viewer.zoom-reset': () => resetZoom(paneId),
			'viewer.device-phone': () => setDevice(paneId, '390'),
			'viewer.device-tablet': () => setDevice(paneId, '768'),
			'viewer.device-full': () => setDevice(paneId, 'full'),
			'pane.screenshot': () => void screenshotPane(paneId).catch(() => {}),
			'viewer.pin-to-artifacts': () => onPinToArtifacts?.(),
			'hand-to-chi': () => {
				if (artifactPath) handToChi(artifactPath);
			},
			'viewer.toggle-history': () =>
				setVariant(paneId, viewerState.variant === 'history' ? 'default' : 'history'),
			'pane.close': () => void guardedClosePane(paneId),
		},
	});
	// Browser sessions: drop the rows that need the desktop's viewer server.
	const rows = dropRemoteHiddenRows(resolvedRows);

	const itemOf = (row: RenderableMenuItem) => (
		<DropdownMenuItem
			key={row.id}
			data-action={row.dataAction}
			disabled={row.disabled}
			title={row.disabledReason}
			variant={row.danger ? 'destructive' : undefined}
			onSelect={row.run}
		>
			{row.icon}
			<span className="whitespace-nowrap">{row.label}</span>
			{row.shortcut && <DropdownMenuShortcut>{row.shortcut}</DropdownMenuShortcut>}
		</DropdownMenuItem>
	);
	const widthOf = (group: RenderableMenuItem[]) => (
		<DropdownMenuRadioGroup
			value={viewerState.device}
			onValueChange={(v) => setDevice(paneId, v as DeviceWidth)}
		>
			{group.map((item) => (
				<DropdownMenuRadioItem
					key={item.id}
					value={DEVICE_VALUE[item.id] ?? ''}
					data-action={item.dataAction}
					disabled={item.disabled}
				>
					{item.label}
				</DropdownMenuRadioItem>
			))}
		</DropdownMenuRadioGroup>
	);
	const submenus: readonly Submenu[] = [
		{
			label: 'Zoom',
			has: (id) => id.startsWith('viewer.zoom-'),
			icon: <ZoomIn className="h-3.5 w-3.5" />,
			detail: `${viewerState.zoom}%`,
		},
		{
			label: 'Width',
			has: (id) => id in DEVICE_VALUE,
			icon: <Smartphone className="h-3.5 w-3.5" />,
			detail: { '390': 'Phone', '768': 'Tablet', full: 'Full' }[viewerState.device],
			body: widthOf,
		},
		{
			label: 'Copy',
			has: (id) => COPY_ROWS.has(id),
			icon: <Copy className="h-3.5 w-3.5" />,
		},
	];

	// Neighbours that belong together open from one row. The menu can be
	// changed by a person or a package, so it is by what is there, not by place.
	const out: ReactNode[] = [];
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!row) continue;
		if (row.kind === 'separator') {
			out.push(<DropdownMenuSeparator key={`sep-${i}`} />);
			continue;
		}
		const sub = submenus.find((s) => s.has(row.id));
		const group: RenderableMenuItem[] = [];
		for (let next = rows[i]; sub && next?.kind === 'item' && sub.has(next.id); next = rows[++i]) {
			group.push(next);
		}
		if (sub) i--;
		if (!sub || (group.length < 2 && !sub.body)) {
			// On its own it has to say what it copies.
			out.push(itemOf(sub?.label === 'Copy' ? { ...row, label: `Copy ${row.label.toLowerCase()}` } : row));
			continue;
		}
		out.push(
			<DropdownMenuSub key={`${sub.label}-${row.id}`}>
				<DropdownMenuSubTrigger>
					{sub.icon}
					<span className="flex-1">{sub.label}</span>
					{sub.detail && <span className="text-xs text-muted-foreground">{sub.detail}</span>}
				</DropdownMenuSubTrigger>
				<DropdownMenuSubContent>{sub.body ? sub.body(group) : group.map(itemOf)}</DropdownMenuSubContent>
			</DropdownMenuSub>
		);
	}
	return <>{out}</>;
}

/** A conversation fills its pane, so its Pop out sits with the pane's tools. */
function ConversationPopOut({ view }: { view: PaneView | undefined }) {
	const sessionId =
		view?.kind === 'conversation' && view.sessionId !== NEW_CONVERSATION ? view.sessionId : null;
	const surfaceId = sessionId ? conversationSurfaceId(sessionId) : null;
	const detached = useIsSurfaceDetached(surfaceId);
	if (!surfaceId || !view || detached || !canPopOut()) return null;
	const name = viewLabel(view);
	return (
		<IconButton
			title="Pop out to Window 2"
			aria-label="Pop out conversation"
			className={cn(PANE_TOOLS_HOVER, PANE_TOOLS_FOCUS)}
			onClick={() => {
				popOutSurface(surfaceId, {
					projectId: useShellStore.getState().activeProject.id,
					kind: 'conversation',
				})
					.then(() => showSeatNotice(`${name} moved to Window 2`))
					.catch((err: unknown) =>
						showSeatNotice(
							`Couldn’t pop out ${name}: ${err instanceof Error ? err.message : String(err)}`,
							{ variant: 'error' }
						)
					);
			}}
		>
			<ArrowUpRight className="h-3.5 w-3.5" />
		</IconButton>
	);
}

// Kept as a pre-existing, always-visible control (not part of the §6A.1
// `⟳ + ⋯` tools slot — it predates this WP and isn't in the list of items
// that moved into `⋯`). Only ever renders for a webview-backed tab, so it
// doesn't add to the resting control count on the common (non-webview) pane.
export function WebviewSessionControl({
	view,
	paneId,
}: {
	view: PaneView | undefined;
	paneId: PaneId;
}) {
	const webviewEntry = useWebviewRoute(view);
	const [isOpen, setIsOpen] = useState(false);
	const [persistence, setPersistence] = useState<'keep' | 'clear-on-exit' | 'ask'>('ask');
	const [clearError, setClearError] = useState<string | null>(null);

	// Native webviews are desktop-only forever (gap audit rank 20): no session
	// to clear in a browser.
	if (!webviewEntry || isRemoteWebSession()) return null;

	// A failed clear keeps the popover open and says so; closing it first made a
	// rejected call an unhandled rejection with no feedback.
	const handleClearSession = async () => {
		setClearError(null);
		try {
			await pkgWebviewClearSession(webviewEntry.pkg_id, paneId);
			setIsOpen(false);
		} catch (e) {
			setClearError(e instanceof Error ? e.message : String(e));
		}
	};

	return (
		<Popover open={isOpen} onOpenChange={setIsOpen}>
			<PopoverTrigger asChild>
				<button
					title={`Session: ${persistence}`}
					aria-label={`Session: ${persistence}`}
					className={cn(
						'relative flex h-[26px] w-[26px] items-center justify-center rounded-[4px] text-muted-foreground transition-all hover:bg-muted hover:text-foreground',
						isOpen && 'bg-muted text-foreground'
					)}
				>
					{persistence === 'keep' && (
						<svg
							viewBox="0 0 24 24"
							aria-hidden="true"
							className="h-[14px] w-[14px] fill-none stroke-current stroke-[1.75px] [stroke-linecap:round] [stroke-linejoin:round]"
						>
							<path d="M6 8h12v9a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4z" />
							<path d="M5 5h14v3H5z" />
							<path d="M9 13h6" />
						</svg>
					)}
					{persistence === 'clear-on-exit' && (
						<svg
							viewBox="0 0 24 24"
							aria-hidden="true"
							className="h-[14px] w-[14px] fill-none stroke-current stroke-[1.75px] [stroke-linecap:round] [stroke-linejoin:round]"
						>
							<path d="M6 8h12v9a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4z" strokeDasharray="2.5 2.5" />
							<path d="M5 5h14v3H5z" />
							<path d="m9.5 12.5 5 5" />
							<path d="m14.5 12.5-5 5" />
						</svg>
					)}
					{persistence === 'ask' && (
						<svg
							viewBox="0 0 24 24"
							aria-hidden="true"
							className="h-[14px] w-[14px] fill-none stroke-current stroke-[1.75px] [stroke-linecap:round] [stroke-linejoin:round]"
						>
							<path d="M6 8h12v9a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4z" />
							<path d="M5 5h14v3H5z" />
							<path d="M10.4 13.2a1.7 1.7 0 1 1 2.1 1.9v1.1" />
							<path d="M12.5 18.2h.01" />
						</svg>
					)}
					<span
						className={cn(
							'absolute bottom-[1px] right-[1px] h-[7px] w-[7px] rounded-full border-[1.5px] border-background',
							persistence === 'keep' && 'bg-[#30a46c]', // var(--live) equivalent
							persistence === 'clear-on-exit' && 'bg-[#d97706]', // var(--achievement) equivalent
							persistence === 'ask' && 'bg-[#3b82f6]' // var(--info) equivalent
						)}
					/>
				</button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-72 p-4">
				<h4 className="mb-1 text-[11.5px] font-semibold">Session</h4>
				<div className="mb-3 font-mono text-[11px] text-muted-foreground break-all">
					{webviewEntry.pkg_id}
				</div>

				<div className="flex flex-col gap-1" role="radiogroup">
					<PersistenceOption
						selected={persistence === 'keep'}
						onClick={() => setPersistence('keep')}
						title="Keep signed in"
						desc="Cookies persist across restarts."
						colorClass="border-[#30a46c] after:bg-[#30a46c]"
					/>
					<PersistenceOption
						selected={persistence === 'clear-on-exit'}
						onClick={() => setPersistence('clear-on-exit')}
						title="Clear on exit"
						desc="Jar is wiped when Ikenga quits."
						colorClass="border-[#d97706] after:bg-[#d97706]"
					/>
					<PersistenceOption
						selected={persistence === 'ask'}
						onClick={() => setPersistence('ask')}
						title="Ask each time"
						desc="Prompt on first open of a session."
						colorClass="border-[#3b82f6] after:bg-[#3b82f6]"
					/>
				</div>

				<div className="my-3 -mx-4 h-px bg-border" />

				<button
					onClick={handleClearSession}
					className="flex h-8 w-full items-center justify-center gap-2 rounded-md border border-destructive/20 bg-destructive/10 text-[11.5px] font-semibold text-destructive transition-colors hover:border-destructive hover:bg-destructive hover:text-destructive-foreground"
				>
					<svg
						viewBox="0 0 24 24"
						className="h-[13px] w-[13px] fill-none stroke-current stroke-[1.75px] [stroke-linecap:round] [stroke-linejoin:round]"
					>
						<path d="M3 6h18" />
						<path d="M8 6V4h8v2" />
						<path d="M19 6l-1 14H6L5 6" />
					</svg>
					Clear session now
				</button>
				{clearError && (
					<p role="alert" className="mt-2 text-[11px] leading-tight text-destructive">
						Couldn't clear the session: {clearError}
					</p>
				)}
				<p className="mt-2 text-[11px] leading-tight text-muted-foreground">
					Wipes <code>webjars/{webviewEntry.pkg_id}/default/</code> after the webview is destroyed.
					Forces re-login.
				</p>
			</PopoverContent>
		</Popover>
	);
}

function PersistenceOption({
	selected,
	onClick,
	title,
	desc,
	colorClass,
}: {
	selected: boolean;
	onClick: () => void;
	title: string;
	desc: string;
	colorClass: string;
}) {
	return (
		<button
			role="radio"
			aria-checked={selected}
			onClick={onClick}
			className={cn(
				'flex w-full cursor-pointer gap-3 rounded-md border border-transparent p-2 px-3 text-left transition-colors hover:bg-muted',
				selected && 'border-border bg-muted'
			)}
		>
			<span
				className={cn(
					"mt-[3px] flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/30 transition-colors after:h-1.5 after:w-1.5 after:rounded-full after:content-['']",
					selected && colorClass
				)}
			/>
			<div>
				<b className="block text-[11.5px] font-semibold">{title}</b>
				<small className="mt-[1px] block text-[11px] leading-tight text-muted-foreground">{desc}</small>
			</div>
		</button>
	);
}
