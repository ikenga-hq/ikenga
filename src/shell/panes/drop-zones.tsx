// Drop targets for tab moves, overlaid on each pane's body area.
//
// Always mounted; while a tab drag is active (`useDragState`, published by a
// pane-strip or dock tab through `beginPointerDrag`) the overlay switches on
// pointer-events so the drag controller's hit-test finds it. It reports a
// pointer-relative zone (4 edges or center) and either dispatches a `moveTab`
// action (pane-source) or transfers the view from the dock into the pane
// (dock-source), or hands the drop to an `external` source's `dropAt` (a
// Chi seat row, WP-67). Pointer events rather than HTML5 DnD: see
// `lib/panes/pointer-drag.ts`.
//
// While the pointer is over a pane, all five zones are drawn and named, and the
// one under it is lit. The top and the bottom run the whole width; left, middle
// and right share the height between them. With six panes the four edges can't
// split and say so; the middle still takes the tab.

import { useState } from 'react';

import { useDragState } from '@/lib/panes/drag-state';
import { useDropTarget } from '@/lib/panes/pointer-drag';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { findLeaf } from '@/lib/panes/pane-reducer';
import type { PaneId } from '@/lib/panes/types';
import { cn } from '@/components/ui/utils';
import { useTabLook } from './tab-look';

type Zone = 'center' | 'top' | 'right' | 'bottom' | 'left';

/** Shares of the pane: the top and bottom bars, then the left and right. */
const BAR = 0.2;
const SIDE = 0.25;

export function detectZone(rect: DOMRect, x: number, y: number): Zone {
	const relX = (x - rect.left) / rect.width;
	const relY = (y - rect.top) / rect.height;
	if (relY < BAR) return 'top';
	if (relY > 1 - BAR) return 'bottom';
	if (relX < SIDE) return 'left';
	if (relX > 1 - SIDE) return 'right';
	return 'center';
}

export function PaneDropZones({ paneId }: { paneId: PaneId }) {
	const drag = useDragState();
	const moveTab = usePaneStore((s) => s.moveTab);
	const placeView = usePaneStore((s) => s.placeView);
	const canSplit = usePaneStore((s) => s.canSplit());
	const [hoverZone, setHoverZone] = useState<Zone | null>(null);

	// No-op self-drag of a pane's only tab (pane-source only — dock id can
	// never collide with a pane id).
	const sameAsSrc = drag.source === 'pane' && drag.srcLeafId === paneId;

	const dropTarget = useDropTarget({
		// §4.3: at the split cap, edge zones stay lit but in a disabled
		// treatment (so the cap is legible mid-drag) instead of not
		// rendering at all — `accepts` stays true for every zone; the cap is
		// enforced in `onDrop` below. `center` (move-as-tab) is never capped.
		accepts: () => useDragState.getState().active,
		onOver: (x, y, el) => {
			const zone = detectZone(el.getBoundingClientRect(), x, y);
			setHoverZone((prev) => (prev === zone ? prev : zone));
		},
		onLeave: () => setHoverZone(null),
		onDrop: (x, y, el) => {
			setHoverZone(null);
			const d = useDragState.getState();
			const external = d.source === 'external' && d.dropAt != null;
			if (!d.active || (d.srcTabIdx == null && !external)) {
				d.end();
				return;
			}
			const zone = detectZone(el.getBoundingClientRect(), x, y);
			// Edge zones are blocked at the 6-leaf cap; `center` still works.
			if (zone !== 'center' && !canSplit) {
				d.end();
				return;
			}
			const mode = zone === 'center' ? 'append' : zone;

			const srcTabIdx = d.srcTabIdx;
			if (d.source === 'external') {
				// WP-67: a seat row — the source places (or re-mounts) what it carries.
				d.dropAt?.(paneId, mode);
			} else if (d.source === 'pane' && srcTabIdx != null) {
				if (d.srcLeafId != null) moveTab(d.srcLeafId, srcTabIdx, paneId, mode);
			} else if (d.source === 'dock' && srcTabIdx != null) {
				// Dock → pane: pull the view out of the dock store and place it via
				// the pane store. Only close from the dock if the placement succeeds.
				const view = useCompanionStore.getState().tabs[srcTabIdx];
				if (view && placeView(paneId, view, mode)) {
					useCompanionStore.getState().closeTab(srcTabIdx);
				}
			}
			d.end();
		},
	});

	return (
		<div
			{...dropTarget}
			className={cn(
				'absolute inset-0 z-20',
				// Invisible to the hit-test (and to clicks) unless a drag is in flight.
				drag.active ? 'pointer-events-auto' : 'pointer-events-none'
			)}
			data-testid={`drop-zone-${paneId}`}
		>
			{drag.active && hoverZone && (
				<Zones paneId={paneId} over={hoverZone} canSplit={canSplit} here={sameAsSrc} />
			)}
		</div>
	);
}

const SPLIT: Readonly<Record<Exclude<Zone, 'center'>, string>> = {
	top: 'Split up',
	left: 'Split left',
	right: 'Split right',
	bottom: 'Split down',
};

function Zones({
	paneId,
	over,
	canSplit,
	here,
}: {
	paneId: PaneId;
	over: Zone;
	canSplit: boolean;
	/** The tab is in this pane already. */
	here: boolean;
}) {
	const lookOf = useTabLook();
	const open = usePaneStore((s) => {
		const leaf = findLeaf(s.root, paneId);
		return leaf?.tabs[leaf.activeTabIdx] ?? null;
	});
	const beside = open && open.kind !== 'new' ? lookOf(open, paneId).label : null;
	const zone = (z: Zone) => {
		const blocked = z !== 'center' && !canSplit;
		return (
			<div
				data-zone={z}
				data-over={over === z || undefined}
				className={cn(
					'flex min-w-0 items-center justify-center overflow-hidden rounded-[var(--radius-md)] border-2 px-2 text-center text-[13px] leading-tight',
					blocked
						? 'border-transparent bg-[var(--bg-surface)] text-muted-foreground'
						: over === z
							? 'border-[var(--fg)] bg-[var(--bg-raised)] text-foreground'
							: 'border-dashed border-[var(--fg-muted)] bg-[var(--bg-raised)] text-foreground'
				)}
			>
				{z === 'center' ? (
					<span className="min-w-0">
						{here ? 'It’s here already' : 'Open here'}
						{!here && beside && (
							<span className="block truncate text-xs text-muted-foreground">beside {beside}</span>
						)}
					</span>
				) : blocked ? (
					z === 'bottom' ? (
						`Six panes is the most. Close one to split again.`
					) : (
						'Can’t split'
					)
				) : (
					SPLIT[z]
				)}
			</div>
		);
	};
	return (
		<div className="pointer-events-none grid h-full w-full grid-rows-[1fr_3fr_1fr] gap-2 bg-background p-2">
			{zone('top')}
			<div className="grid min-h-0 grid-cols-[1fr_2fr_1fr] gap-2">
				{zone('left')}
				{zone('center')}
				{zone('right')}
			</div>
			{zone('bottom')}
		</div>
	);
}
