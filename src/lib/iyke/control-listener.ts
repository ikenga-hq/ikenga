// Iyke control listener — Rust → FE direction.
//
// The Rust HTTP server's write-side handlers (POST /iyke/go, /mode,
// /open, /split, /focus, /close) emit Tauri events instead of mutating
// React state directly. This listener subscribes to those events and
// dispatches them into the right Zustand store. Mounted exactly once,
// at the workspace level (matches `useIykeShellSync` for the read side).
//
// Validation philosophy: the Rust handler did basic sanity checks
// (path starts with /, mode is in the activity-mode union, kind is one
// of the known view kinds). This listener does the *type-aware* check
// against the FE union — anything it can't classify is logged and
// dropped, never thrown, so a bad command from a misbehaving CLI/MCP
// can't crash the UI.

import { listen, type UnlistenFn } from '@/lib/transport';
import { useEffect } from 'react';

import { findLeaf } from '@/lib/panes/pane-reducer';
import { lastClose, usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import { unsavedIn } from '@/lib/panes/unsaved-guard';
import { modeForRoute } from '@/lib/shell/mode-routes';
import {
	type CoreMode,
	isCoreMode,
	isPreV16ModeName,
	normalizeMode,
	useShellStore,
} from '@/lib/shell/shell-store';
import { isSessionId } from '@/lib/panes/pane-address';
import { type IykeCloseResult, iykeCloseDone } from '@/lib/tauri-cmd';
import { conversationsEnabled, NEW_CONVERSATION } from '@/shell/conversations/store';
import { createTerminalSession } from '@/terminal/single-terminal';

interface GoPayload {
	path: string;
}
interface ModePayload {
	mode: string;
}
interface SidebarPayload {
	action: 'toggle' | 'open' | 'close';
}
interface SplitPayload {
	direction: 'horizontal' | 'vertical';
	pane_id?: string | null;
}
interface FocusPayload {
	pane_id?: string | null;
	index?: number | null;
}
interface ClosePayload {
	pane_id?: string | null;
	request_id?: string;
}
interface RefreshPayload {
	pane_id?: string | null;
}

/**
 * The `/iyke/mode` allow-list (G-STATE, g-state.md §5). The four v16 modes
 * (`ACTIVITY_MODES`) pass as-is. For one release, pre-v16 names (`app`,
 * `files`, `sessions`, `artifact-grid`, `pkgs`, `pkg:<id>`) are normalized
 * onto a v16 mode with a warning so old CLIs / skills keep working. Anything
 * else is rejected (logged, returns null) — never thrown.
 */
export function resolveIykeMode(mode: unknown): CoreMode | null {
	if (isCoreMode(mode)) return mode;
	if (isPreV16ModeName(mode)) {
		const next = normalizeMode(mode);
		console.warn(`[iyke] iyke:mode '${mode}' is a legacy mode name — using '${next}'.`);
		return next;
	}
	console.warn('[iyke] iyke:mode ignored — unknown mode:', mode);
	return null;
}

/**
 * Mounts listeners for `iyke:*` Tauri events. Returns nothing — the
 * effect cleans up on unmount.
 */
export function useIykeControlListener(): void {
	useEffect(() => {
		const unlisteners: UnlistenFn[] = [];
		let cancelled = false;

		function track(p: Promise<UnlistenFn>) {
			p.then((u) => {
				if (cancelled) {
					u();
				} else {
					unlisteners.push(u);
				}
			}).catch((err) => {
				console.error('[iyke] control listener failed to subscribe:', err);
			});
		}

		track(
			listen<GoPayload>('iyke:go', (e) => {
				const path = e.payload?.path;
				if (typeof path !== 'string' || !path.startsWith('/')) {
					console.warn('[iyke] iyke:go ignored — bad path:', path);
					return;
				}
				usePaneStore.getState().navigateFocused(path);
				// Keep the activity-bar mode coherent with where we just
				// navigated. Only routes that *exclusively* belong to a mode
				// (Ngwa / Settings / Chi) flip it; shared routes
				// (/sessions, /artifacts, …) return null and leave it untouched.
				const mode = modeForRoute(path);
				if (mode) useShellStore.getState().setActiveMode(mode);
			})
		);

		track(
			listen<ModePayload>('iyke:mode', (e) => {
				const mode = resolveIykeMode(e.payload?.mode);
				if (mode) useShellStore.getState().setActiveMode(mode);
			})
		);

		track(
			listen<SidebarPayload>('iyke:sidebar', (e) => {
				const action = e.payload?.action ?? 'toggle';
				const store = useShellStore.getState();
				if (action === 'toggle') {
					store.toggleSidebar();
				} else if (action === 'open') {
					store.setSidebarCollapsed(false);
				} else if (action === 'close') {
					store.setSidebarCollapsed(true);
				} else {
					console.warn('[iyke] iyke:sidebar ignored — unknown action:', action);
				}
			})
		);

		track(
			listen<unknown>('iyke:open', (e) => {
				const view = paneViewFromOpenPayload(e.payload);
				if (!view) return;
				const focusedId = usePaneStore.getState().focusedId;
				usePaneStore.getState().addTab(focusedId, view);
			})
		);

		track(
			listen<SplitPayload>('iyke:split', (e) => {
				const direction = e.payload?.direction;
				if (direction !== 'horizontal' && direction !== 'vertical') {
					console.warn('[iyke] iyke:split ignored — bad direction:', direction);
					return;
				}
				const paneId = e.payload?.pane_id;
				if (paneId) {
					usePaneStore.getState().splitPane(paneId, direction);
				} else {
					usePaneStore.getState().splitFocused(direction);
				}
			})
		);

		track(
			listen<FocusPayload>('iyke:focus', (e) => {
				const { pane_id: paneId, index } = e.payload ?? {};
				if (typeof paneId === 'string' && paneId.length > 0) {
					usePaneStore.getState().focusPane(paneId);
					return;
				}
				if (typeof index === 'number' && index >= 1) {
					// CLI/MCP use 1-based indexing to match ⌃1..⌃6 keyboard shortcuts.
					usePaneStore.getState().focusByIndex(index - 1);
					return;
				}
				console.warn('[iyke] iyke:focus ignored — neither pane_id nor index given');
			})
		);

		track(
			listen<ClosePayload>('iyke:close', (e) => {
				const { pane_id: paneId, request_id: id } = e.payload ?? {};
				void closePaneForAgent(paneId ?? null).then((result) => {
					if (id) return iykeCloseDone(id, result);
				}, console.error);
			})
		);

		track(
			listen<RefreshPayload>('iyke:refresh', (e) => {
				const paneId = e.payload?.pane_id ?? undefined;
				usePaneStore.getState().refreshPane(paneId);
			})
		);

		return () => {
			cancelled = true;
			for (const u of unlisteners) u();
		};
	}, []);
}

/**
 * Close a pane for an agent. It isn't asked anything, and can't end or discard
 * anything: what runs goes on out of sight, unsaved edits are kept as drafts,
 * and the answer says so.
 */
export async function closePaneForAgent(paneId: string | null): Promise<IykeCloseResult> {
	const { root, focusedId, closePane } = usePaneStore.getState();
	const id = paneId ?? focusedId;
	const leaf = findLeaf(root, id);
	const none = { still_running: [], ended: [], unsaved: [] };
	if (!leaf) return { ok: false, error: `No pane ${id}.`, ...none };
	const unsaved = unsavedIn(id, leaf.tabs);
	const named = await namesOf(leaf.tabs);
	closePane(id);
	if (findLeaf(usePaneStore.getState().root, id)) {
		return { ok: false, error: 'The last pane can’t be closed.', ...none };
	}
	const { running, ended, failed } = await lastClose();
	return { ok: true, still_running: named([...running, ...failed]), ended: named(ended), unsaved };
}

/** Names for terminals, read while their tabs are still there. */
async function namesOf(views: readonly PaneView[]) {
	const [{ terminalTab, readListed }, { terminalName }] = await Promise.all([
		import('@/terminal/closing'),
		import('@/terminal/standing'),
	]);
	const listed = views.some((v) => v.kind === 'terminal') ? await readListed() : null;
	const names = new Map<string, string>();
	for (const v of views) {
		const tab = v.kind === 'terminal' ? terminalTab(v.sessionId) : undefined;
		if (tab) names.set(tab.id, terminalName(tab, listed));
	}
	return (ids: readonly string[]) =>
		ids.map((terminal_id) => ({ terminal_id, name: names.get(terminal_id) ?? terminal_id }));
}

/**
 * Translate the loosely-typed `/iyke/open` payload into a `PaneView`.
 * Returns `null` for anything that doesn't match a known view kind —
 * the caller should drop the event and log a warning.
 */
export function paneViewFromOpenPayload(payload: unknown): PaneView | null {
	if (!payload || typeof payload !== 'object') {
		console.warn('[iyke] iyke:open ignored — non-object payload:', payload);
		return null;
	}
	const p = payload as Record<string, unknown>;
	const kind = p.kind;

	if (kind === 'route') {
		const path = p.path;
		if (typeof path !== 'string' || !path.startsWith('/')) {
			console.warn('[iyke] iyke:open route ignored — bad path:', path);
			return null;
		}
		return { kind: 'route', path };
	}

	if (kind === 'terminal') {
		// `cmd` is a free-form string from the CLI ("npm run dev") —
		// shell-words would be ideal but adding a dep for one call is
		// overkill. Plain whitespace split is the same thing the existing
		// ⌘T handler does (it doesn't accept args at all), so this is
		// strictly more capable than the keyboard path.
		const cmdRaw = p.cmd;
		const cmd =
			typeof cmdRaw === 'string' && cmdRaw.trim().length > 0 ? cmdRaw.split(/\s+/) : undefined;
		const sessionId = createTerminalSession(cmd ? { cmd, title: cmdRaw as string } : undefined);
		return { kind: 'terminal', sessionId };
	}

	if (kind === 'artifact') {
		const path = p.path;
		if (typeof path !== 'string' || path.length === 0) {
			console.warn('[iyke] iyke:open artifact ignored — missing path');
			return null;
		}
		return { kind: 'artifact', path };
	}

	// `artifact-grid` is accepted as a wire-protocol alias for the
	// unified artifact-studio at grid density (the iyke skill JSON
	// still emits the old kind name until Phase 6 ships the new verbs).
	if (kind === 'artifact-grid' || kind === 'artifact-studio') {
		const path = p.path;
		if (typeof path !== 'string' || path.length === 0) {
			console.warn(`[iyke] iyke:open ${kind} ignored — missing path`);
			return null;
		}
		const rawDensity = p.density;
		const density: 'grid' | 'loupe' | 'compare' =
			rawDensity === 'loupe' || rawDensity === 'compare'
				? rawDensity
				: kind === 'artifact-grid'
					? 'grid'
					: 'loupe';
		const vs = typeof p.vs === 'string' ? p.vs : undefined;
		return { kind: 'artifact-studio', path, density, vs };
	}

	if (kind === 'conversation') {
		// The person's own switch decides whether these exist at all.
		if (!conversationsEnabled()) {
			console.warn('[iyke] iyke:open conversation ignored — workspace.conversations is off');
			return null;
		}
		const sessionId = p.session_id ?? p.sessionId ?? NEW_CONVERSATION;
		if (!isSessionId(sessionId)) {
			console.warn('[iyke] iyke:open conversation ignored — bad session_id:', sessionId);
			return null;
		}
		return { kind: 'conversation', sessionId };
	}

	console.warn('[iyke] iyke:open ignored — unknown kind:', kind);
	return null;
}
