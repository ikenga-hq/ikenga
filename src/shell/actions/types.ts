// D-06 tab id (WP-57) — shared by the shell, the header, the tab bar and the
// `/settings/actions/$tab` route, so none of them has to import from the
// route file (routes depend on shell code, not the other way around).
//
// `editor` and `import` are routable but not in the tab bar (`ACTIONS_VISIBLE_TABS`).
// WP-61 replaces `src/shell/actions/import/index.tsx` with the real surface.

import type { ActionsScope, EffectiveModel } from '@/lib/actions/store';

export const ACTIONS_TABS = ['actions', 'editor', 'menus', 'keys', 'import'] as const;
export type ActionsTabId = (typeof ACTIONS_TABS)[number];

/** The three views in the tab bar. `editor` and `import` are routable too:
 *  the editor opens from an action or "New action", import from the `⋯` menu. */
export const ACTIONS_VISIBLE_TABS = ['keys', 'menus', 'actions'] as const;
export type VisibleActionsTabId = (typeof ACTIONS_VISIBLE_TABS)[number];

export function isActionsTab(value: string): value is ActionsTabId {
	return (ACTIONS_TABS as readonly string[]).includes(value);
}

/** The view in the tab bar that `tab` belongs to. */
export function viewOf(tab: ActionsTabId): VisibleActionsTabId {
	return tab === 'keys' || tab === 'menus' ? tab : 'actions';
}

// ─── Wave 12e mount contract (item 19) ──────────────────────────────────────
//
// WP-58 (Editor), WP-59 (Menus), WP-60 (Keys) and WP-61 (Import) each own one
// folder under `src/shell/actions/{editor,menus,keys,import}/` and replace
// only that folder's `index.tsx` — so four parallel PRs never collide on the
// same file. Every surface takes this one prop shape; `shell.tsx` mounts the
// right surface by tab and supplies these props from the frozen G-ACTIONS-API
// model it already reads.

export interface ActionsSurfaceProps {
	scope: ActionsScope;
	model: EffectiveModel;
	/** For a change that has to be made in the other file. */
	onScopeChange?: (scope: ActionsScope) => void;
	onNavigate: (tab: ActionsTabId, opts?: { action?: string }) => void;
}
