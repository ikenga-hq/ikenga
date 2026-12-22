import { useCallback, useMemo, useState } from 'react';
import { FileCode, Layers } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { ListRow } from '@/components/ui/list-row';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { projectArtifactsQueryOptions } from '@/lib/queries/project-artifacts';
import { loadRecentArtifacts, type RecentArtifact } from '@/lib/shell/artifact-grid-recent-artifacts';
import { usePathToManifestId } from '@/lib/shell/pins-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { handToChi } from '@/shell/companion/companion-store';
import { EmptyState } from '@/components/states';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { PinArtifactDialog } from '@/shell/panes/pin-artifact-dialog';
import type { ExplorerSectionContext } from '../section-registry';
import { errorMessageOf, SectionErrorRow } from '../section-error-row';
import { copyText } from '@/lib/clipboard';

const MAX_ROWS = 10;
/** The disk walk has no change event, so re-walk this often while shown. */
const REWALK_MS = 60_000;

/**
 * The project's newest artifacts: every `.html` the project walk finds (the
 * same catalogue `/artifacts/home` shows), plus recently opened ones that
 * live outside the project's root, which the walk can't see.
 */
export function ArtifactsSection({ projectId }: ExplorerSectionContext) {
	const rootPath = useShellStore(
		(s) => s.projects?.find((p) => p.id === projectId)?.root_path ?? null
	);
	const catalog = useQuery({
		...projectArtifactsQueryOptions(rootPath),
		enabled: rootPath !== null,
		refetchInterval: REWALK_MS,
		refetchOnWindowFocus: true,
	});
	const recents = useQuery<RecentArtifact[]>({
		queryKey: ['explorer-artifacts', projectId],
		queryFn: async () => {
			try {
				return loadRecentArtifacts(projectId);
			} catch {
				return [];
			}
		},
		staleTime: 10_000,
	});

	// The shared query keeps the previous project's rows while a new root
	// loads; here those would read as this project's.
	const rows = catalog.isPlaceholderData ? undefined : catalog.data?.rows;
	const artifacts = useMemo(() => {
		const outside = (recents.data ?? []).filter(
			(r) => rootPath === null || !isUnderProjectRoot(r.path, rootPath)
		);
		return [
			...(rows ?? []).map((r) => ({ path: r.path, at: r.modified_at })),
			...outside.map((r) => ({ path: r.path, at: r.openedAtMs })),
		].sort((a, b) => b.at - a.at);
	}, [rows, recents.data, rootPath]);
	const pathToManifestId = usePathToManifestId();

	const openArtifact = useCallback((path: string) => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'artifact', path });
	}, []);

	const [pinPath, setPinPath] = useState<string | null>(null);

	const openAll = useCallback(() => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'route', path: '/artifacts/home' });
	}, []);

	// A failed walk is not "nothing built": say so above whatever is shown.
	const errorRow =
		catalog.isError && !rows ? (
			<SectionErrorRow
				message="Couldn't list this project's artifacts"
				detail={errorMessageOf(catalog.error)}
				onRetry={() => void catalog.refetch()}
			/>
		) : null;

	if (artifacts.length === 0) {
		if (errorRow) return <div className="py-1">{errorRow}</div>;
		if (rootPath !== null && !rows) {
			return <p className="px-2 py-1.5 text-xs text-muted-foreground">Looking for artifacts…</p>;
		}
		return (
			<EmptyState
				data-state="explorer-artifacts-empty"
				icon={Layers}
				heading="Nothing built yet"
				body="Artifacts are the .html your agents write. New ones appear here within a minute."
				action={{
					label: 'Ask a Chi to build one',
					onClick: () => handToChi('Build me an artifact: '),
				}}
			/>
		);
	}

	return (
		<div className="py-1">
			{errorRow}
			{artifacts.slice(0, MAX_ROWS).map((art) => (
				<EffectiveContextMenu
					key={art.path}
					menuId="artifacts"
					target={{ resource: art.path }}
					handlers={{
						'open-loupe': () => {
							const { focusedId, addTab } = usePaneStore.getState();
							addTab(focusedId, { kind: 'artifact-studio', path: art.path, density: 'loupe' });
						},
						'open-studio': () => {
							const { focusedId, addTab } = usePaneStore.getState();
							addTab(focusedId, { kind: 'artifact-studio', path: art.path, density: 'grid' });
						},
						compare: () => {
							const { focusedId, addTab } = usePaneStore.getState();
							addTab(focusedId, { kind: 'artifact-studio', path: art.path, density: 'compare' });
						},
						'open-to-side': () => {
							const { focusedId, placeView } = usePaneStore.getState();
							placeView(focusedId, { kind: 'artifact', path: art.path }, 'right');
						},
						'pin-sidebar': () => setPinPath(art.path),
						'copy-uri': () => {
							const manifestId = pathToManifestId.get(art.path);
							const uri = manifestId ? `ikenga://artifact/${manifestId}` : art.path;
							void copyText(uri);
						},
						'reveal-files': () => usePaneStore.getState().revealPath(art.path),
						'hand-to-chi': () => handToChi(art.path),
					}}
				>
					<ListRow
						size="sm"
						onActivate={() => openArtifact(art.path)}
						title={art.path}
						className="w-full gap-1.5 px-2"
					>
						<FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
						<span className="flex-1 truncate text-xs">{art.path.split('/').pop()}</span>
					</ListRow>
				</EffectiveContextMenu>
			))}
			{artifacts.length > MAX_ROWS && (
				<ListRow size="sm" onActivate={openAll} className="w-full gap-1.5 px-2">
					<Layers className="h-3.5 w-3.5 shrink-0" />
					<span className="flex-1 truncate text-xs">See all artifacts</span>
				</ListRow>
			)}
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
