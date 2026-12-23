// Artifact Studio — built-in shell mini-app (NOT a pkgs/* package).
//
// Single entry point for the three Studio densities:
//   grid     — Lightroom-style contact-sheet over a folder
//   loupe    — single-artifact deep view (preview + version strip + rail)
//   compare  — two artifacts side-by-side (Phase 3)
//
// Density is set at addTab-site (see `@/lib/panes/artifact-studio-route`)
// and travels with the pane view. The actual layout per density lives
// in `density/{grid,loupe,compare}.tsx`.
//
// User-facing copy says "Artifact grid" for the whole surface (grid, loupe
// and compare are its views); internally we use `artifact-studio` (kebab) /
// `ArtifactStudio` (component) — never the bare word "Studio" in copy since
// that collides with pkgs/studio/.

import { FolderRefused } from '@/components/folder-refused';
import { useFolderRefused } from '@/viewer/lib/folder-refused';
import { StudioCompare } from './density/compare';
import { StudioGrid } from './density/grid';
import { StudioLoupe } from './density/loupe';

type Density = 'grid' | 'loupe' | 'compare';

interface ArtifactStudioProps {
	path: string;
	paneId: string;
	density: Density;
	vs?: string;
}

export function ArtifactStudio(props: ArtifactStudioProps) {
	const refused = useFolderRefused(props.path);
	return refused ? <FolderRefused folder={refused} /> : <Studio {...props} />;
}

function Studio({ path, paneId, density, vs }: ArtifactStudioProps) {
	switch (density) {
		case 'grid':
			return <StudioGrid path={path} paneId={paneId} />;
		case 'loupe':
			return <StudioLoupe path={path} paneId={paneId} />;
		case 'compare':
			// `vs` is required for compare density. When missing (defensive,
			// shouldn't happen via the route resolver), fall back to loupe.
			if (!vs) return <StudioLoupe path={path} paneId={paneId} />;
			return <StudioCompare paneId={paneId} a={path} b={vs} />;
	}
}
