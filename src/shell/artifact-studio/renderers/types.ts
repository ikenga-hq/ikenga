// Renderer interface — pluggable surface for the three Studio densities.
//
// One implementation per kind (html / pdf / slides). The loupe + compare
// layouts use `pickRenderer(path, manifestKind?)` to mount the matching
// component; the grid density renders thumbnails directly via HTML
// iframe today and may grow to use this same Map later.
//
// v0 ships HTML only (Phase 2). pdf.js / slides land in Phase 5 behind
// the same interface.
//
// Note: the legacy flat-frame storyboard renderer (read-only
// `{title?, frames: []}` parser, no beats/rungs/editing) was removed in
// WP-12 (studio sub-plan) — see plans/studio/12-appendix-pattern-lifts.md
// for the deletion commit hash and pattern-lift notes. The pkg-based
// storyboard route lands separately per WP-07.

import type { ComponentType } from 'react';
import type { Unsaved } from '@/viewer/lib/unsaved-page';

export type Density = 'grid' | 'loupe' | 'compare';

export type RendererKind = 'html' | 'pdf' | 'slides';

export interface RendererMountProps {
	path: string;
	paneId: string;
	density: Density;
	/** Forwarded to the existing ViewerRouter `source` param for recents
	 *  tracking. Loupe / compare mount as `'pane'`; the grid density mounts
	 *  its own bare iframe so it doesn't need a value here. */
	source?: 'pane';
	/** Text to show in place of the saved file's, where the kind can. */
	unsaved?: Unsaved | null;
}

export interface Renderer {
	kind: RendererKind;
	/** True when this renderer handles the file at `path`. Callers
	 *  prefer manifest `kind` when present; otherwise file-extension
	 *  matching. Cheap — no I/O. */
	match(path: string, manifestKind?: string): boolean;
	Component: ComponentType<RendererMountProps>;
}
