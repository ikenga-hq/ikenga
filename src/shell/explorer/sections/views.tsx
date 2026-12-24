import { useCallback } from 'react';
import { LayoutGrid, PanelLeft } from 'lucide-react';
import { ListRow } from '@/components/ui/list-row';
import { usePaneStore } from '@/lib/panes/pane-store';
import { usePkgActivityBarEntries, type PkgViewEntry } from '@/lib/pkg/use-activity-bar-entries';
import { usePinsStore } from '@/lib/shell/pins-store';
import { useRailAutoStore } from '@/lib/shell/rail-auto-icons';
import { currentShare } from '@/lib/transport';
import { PinIcon } from '@/shell/pin-icon';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { SectionErrorRow } from '../section-error-row';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionNote } from './section-empty';

/** Explorer **Views** section — renders every `ui.views[]` contribution
 *  across installed pkgs (manifest v5, G-MANIFEST-V5 §2). The `views` list
 *  from `usePkgActivityBarEntries` is registry-canonical — the `ui.nav`
 *  alias was removed outright by DEC-37, so nothing here needs a legacy
 *  fallback. Each row opens the view's pane route
 *  (`/pkg/<id><route>`) in the focused pane. */
export function ViewsSection(_ctx: ExplorerSectionContext) {
	const { views, loaded, problem, retry } = usePkgActivityBarEntries();
	const addPin = usePinsStore((s) => s.addPin);
	const hiddenFromRail = useRailAutoStore((s) => s.hidden);
	const showInRail = useRailAutoStore((s) => s.show);

	const openView = useCallback((route: string) => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'route', path: route });
	}, []);

	const openViewSplit = useCallback((route: string) => {
		const { focusedId, placeView } = usePaneStore.getState();
		placeView(focusedId, { kind: 'route', path: route }, 'right');
	}, []);

	const pinToRail = useCallback(
		(view: PkgViewEntry) => {
			void addPin({
				kind: 'pkg-route',
				target: view.pane_route,
				label: view.title,
				iconLucide: view.icon ?? null,
			}).catch(() => {});
		},
		[addPin]
	);

	const openPkgInNgwa = useCallback((view: PkgViewEntry) => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'route', path: `/ngwa/item/${view.pkg_id}` });
	}, []);

	const openNgwa = useCallback(() => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'route', path: '/ngwa/installed' });
	}, []);

	if (problem) {
		if (currentShare()) return <SectionNote>Views aren’t shared with you.</SectionNote>;
		return (
			<SectionErrorRow
				message="Couldn’t read the views"
				detail={problem}
				onRetry={retry}
				actionLabel="Try again"
			/>
		);
	}
	if (!loaded) return <SectionNote>Reading…</SectionNote>;
	if (views.length === 0) {
		return (
			<div className="p-4 text-center">
				<h3 className="text-sm font-semibold">No contributed views</h3>
				<p className="text-xs text-muted-foreground mt-1 mb-3">
					Packages contribute views to the Explorer.
				</p>
				<button
					type="button"
					onClick={openNgwa}
					className="text-xs bg-primary text-primary-foreground px-3 py-1.5 rounded hover:bg-primary/90 transition-colors"
				>
					Browse packages
				</button>
			</div>
		);
	}

	const firstViewOfPkg = new Map<string, string>();
	for (const v of views)
		if (!firstViewOfPkg.has(v.pkg_id)) firstViewOfPkg.set(v.pkg_id, v.qualified_id);

	return (
		<div className="py-1">
			{views.map((view: PkgViewEntry) => (
				<EffectiveContextMenu
					key={view.qualified_id}
					menuId="views"
					handlers={{
						open: () => openView(view.pane_route),
						'open-to-side': () => openViewSplit(view.pane_route),
						'pin-rail': () => pinToRail(view),
						'open-in-ngwa': () => openPkgInNgwa(view),
					}}
				>
					<ListRow
						size="sm"
						onActivate={() => openView(view.pane_route)}
						title={view.title}
						className="w-full gap-1.5 px-2"
					>
						<PinIcon
							iconLucide={view.icon ?? null}
							iconEmoji={null}
							Fallback={LayoutGrid}
							sizeClass="h-3.5 w-3.5"
							className="shrink-0 text-muted-foreground"
						/>
						<span className="flex-1 truncate text-xs">{view.title}</span>
						<span className="shrink-0 truncate text-xs text-muted-foreground">
							{view.pkg_name}
						</span>
						{hiddenFromRail.has(view.pkg_id) &&
							view.qualified_id === firstViewOfPkg.get(view.pkg_id) && (
								<button
									type="button"
									aria-label={`Show ${view.pkg_name} in rail`}
									title="Show in rail"
									onClick={(e) => {
										e.stopPropagation();
										void showInRail(view.pkg_id);
									}}
									className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
								>
									<PanelLeft className="h-3.5 w-3.5" />
								</button>
							)}
					</ListRow>
				</EffectiveContextMenu>
			))}
		</div>
	);
}
