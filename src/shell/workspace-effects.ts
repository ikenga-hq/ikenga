// WP-20 (frame slot skeleton): app-level hooks/effects extracted verbatim
// from workspace.tsx, in their original order and with their original deps.
//
// The key-listener effect stays in workspace.tsx (Do-not-touch: WP-08's
// keymap registry takes it later). `initialSizes` is JSX/key-listener state
// owned by workspace.tsx (the loading gate reads it, PanelGroup sizes read
// it) so it isn't moved here — the two effects that write it take the
// setter as a parameter instead.
import { type Dispatch, type SetStateAction, useEffect, useState } from 'react';
import { dumpBootTimings, mark } from '@/lib/boot-timing';
import { initOsFileDrop } from '@/lib/dnd/os-file-drop';
import { useIykeBridge } from '@/lib/iyke/bridge';
import { useIykeControlListener } from '@/lib/iyke/control-listener';
import { useIykeShellSync } from '@/lib/iyke/use-iyke-shell-sync';
import { markLayoutLeft, markLayoutRestored } from '@/lib/panes/layout-restored';
import { loadPaneTree, persistPaneTree, type PaneTreeSnapshot } from '@/lib/panes/pane-persistence';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useRouterPaneSync } from '@/lib/panes/router-pane-sync';
import { findLeaf, getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import type { PaneNode, PaneView } from '@/lib/panes/types';
import { applyBootDeepLink, urlPathForView } from '@/lib/panes/url-sync';
import { loadPanelSizes, registerPanelSizesSetter } from '@/lib/shell/panel-sizes';
import { useProjectsSync } from '@/lib/shell/use-projects-sync';
import { useRemoteConfigFocusRefetch } from '@/lib/queries/claude-config';
import { usePaActionsListener } from '@/lib/use-pa-actions';
import { usePreloadViewers } from '@/lib/use-preload-viewers';
import { useScreenshotListener } from '@/lib/use-screenshot-listener';
import { installUnloadGuard } from '@/lib/window/unload-guard';
import { loadClaudeSettingsPath } from '@/terminal/claude-settings';
import { useTerminalStore } from '@/terminal/session-store';
import { isRemoteWebSession, isTauri } from '@/lib/transport';

/**
 * `useIykeShellSync` on the desktop, a no-op anywhere else (gap audit rank
 * 25). The iyke control bridge is the desktop app's localhost server; the
 * headless daemon serves none of `iyke_set_frame` / `iyke_set_actions_frame`
 * / `iyke_actions_request_done` / `iyke_set_shell`, so in a browser every
 * keymap, explorer, project or actions change fired a failing RPC.
 *
 * Chosen once at module load from `isTauri()`, which is fixed for a page's
 * life, so the hook order never changes between renders.
 */
export function pickIykeShellSync(desktop: boolean = isTauri()): () => void {
	return desktop ? useIykeShellSync : noop;
}

function noop(): void {}

const useDesktopIykeShellSync = pickIykeShellSync();

/** One pane with one tab on `/`: what a fresh start shows. */
function isJustHome(root: PaneNode): boolean {
	const only = root.type === 'leaf' && root.tabs.length === 1 ? root.tabs[0] : null;
	return only?.kind === 'route' && only.path === '/';
}

/**
 * Hydrate the pane store from the restored layout. In a remote web session
 * the first pane opened the page URL's route before the saved layout
 * arrived; keep that deep link over the restored layout (url-sync.ts). The
 * link is read from the store at hydrate time, so a navigation made while
 * the layout loaded survives too.
 *
 * A snapshot that is only the starting page has nothing to restore, so panes
 * and tabs already opened while it loaded are kept instead of wiped.
 *
 * `boot` is the tree the page started with. What was opened over it since (a
 * tapped notification, `iyke`) is opened again over the restored layout.
 */
export function hydrateRestoredLayout(
	snapshot: PaneTreeSnapshot,
	web: boolean = isRemoteWebSession(),
	boot?: PaneNode
): void {
	const store = usePaneStore.getState();
	if (isJustHome(snapshot.root) && !isJustHome(store.root)) {
		const { root, focusedId, closedHistory } = store;
		store.hydrate({ root, focusedId, closedHistory: [...snapshot.closedHistory, ...closedHistory] });
		return;
	}
	const deepLink = web ? urlPathForView(store.focusedView()) : null;
	const opened = openedSince(boot, store.root);
	store.hydrate(applyBootDeepLink(snapshot, deepLink));
	for (const view of opened) {
		// As they would have opened, had they waited.
		if (view.kind === 'route') store.navigateFocused(view.path);
		else store.addTab(usePaneStore.getState().focusedId, view);
	}
}

/** Views in `now` that `boot` didn't have. Splits are not kept: the panes
 *  aren't on screen until the layout is restored, so nobody made one. */
function openedSince(boot: PaneNode | undefined, now: PaneNode): PaneView[] {
	if (!boot || boot === now) return [];
	const views = (root: PaneNode) =>
		getLeafIdsInOrder(root).flatMap((id) => findLeaf(root, id)?.tabs ?? []);
	const had = new Set(views(boot).map((v) => JSON.stringify(v)));
	return views(now).filter((v) => !had.has(JSON.stringify(v)));
}

/**
 * Returns whether the saved layout is in place. Until then the workspace must
 * not take input: restoring replaces the whole pane tree, so a split or a new
 * tab made before it would be lost.
 */
export function useWorkspaceEffects(
	setInitialSizes: Dispatch<SetStateAction<[number, number] | null>>
): boolean {
	const [layoutRestored, setLayoutRestored] = useState(false);
	// Iyke (phase 11): mirror sidebar mode + focused pane's route into the
	// Rust-side control bridge so external CLI/MCP callers see what the
	// user sees. Mounted only here so it never fires inside a pane's
	// memory-router re-render.
	useDesktopIykeShellSync();
	// Counterpart for the write side: subscribe to iyke:* Tauri events
	// emitted by the Rust handlers and translate them into pane/shell
	// store mutations. Same mounting reasoning — workspace-level only.
	useIykeControlListener();
	// Phase A: console + fetch shims, DOM/click/type/key/wait/query-cache
	// listeners. Mount once at workspace level only.
	useIykeBridge();
	// Browser sessions only: refetch Claude-config queries on window focus (no
	// server-side watcher events yet).
	useRemoteConfigFocusRefetch();
	// Warm the `--settings` path so the first `claude` terminal already carries
	// it. `buildAgentArgs` is synchronous, so it can only read a primed value;
	// unprimed it omits the flag and the session loses the shell's live view.
	useEffect(() => {
		void loadClaudeSettingsPath();
	}, []);
	// Bidirectional sync between the address bar and the focused pane's
	// route. Workspace level only — each pane's RouteView memory router
	// stays an internal detail.
	useRouterPaneSync();
	// Screenshot capture bridge: turn `screenshot://request` events into
	// DOM-to-PNG renders, and `screenshot://shortcut` events into Tauri
	// command invocations (resolves "focused pane" client-side).
	useScreenshotListener();
	// Phase 0 (projects-first-class): subscribe to `projects:active-changed`
	// (and `projects:list-changed`, which only refreshes the list)
	// Tauri events and invalidate any `'project-scoped'` TanStack Query so
	// later phases' per-project data swaps automatically on switch.
	useProjectsSync();
	// Warm the lazy artifact viewer chunks during idle so the first
	// PDF/XLSX/code file open isn't a cold fetch.
	usePreloadViewers();
	// Approve-gate seam: when an approve-aware action pauses a batch
	// (`pa-action-paused`), open /outbox/approvals (the outbound pkg's inbox) in
	// the focused pane so the operator can sign off the drafts. Workspace-level
	// so any action's pause reliably surfaces the queue.
	usePaActionsListener();
	// Note: the mbox sync scheduler that used to live here moved into the
	// com.ikenga.email pkg's manifest cron when the strip-down landed.

	// Boot-timing checkpoint (see src/lib/boot-timing.ts). Fires once per
	// process — the marks are no-ops on warm reloads.
	useEffect(() => {
		mark('boot:workspace-mount');
	}, []);

	// Hydrate persisted sizes once on mount. One global key — project
	// switches no longer re-load panel sizes.
	useEffect(() => {
		let cancelled = false;
		loadPanelSizes().then((sizes) => {
			if (!cancelled) {
				setInitialSizes(sizes);
				// Workspace is now interactive — log the cold-start trace.
				// Microtask delay so the mark lands after React commits.
				queueMicrotask(() => {
					mark('boot:workspace-ready');
					dumpBootTimings();
				});
			}
		});
		return () => {
			cancelled = true;
		};
	}, []);

	// Setter kept so settings surfaces can push a reset/default back into
	// React state without remounting the panel group.
	useEffect(() => registerPanelSizesSetter(setInitialSizes), []);

	// Route native OS file drops to the surface under the cursor (terminals →
	// insert path). Only fires where the native
	// drag-drop handler is enabled (Linux/Windows); a no-op on macOS. See
	// src/lib/dnd/os-file-drop.ts. (drop-zone overlay)
	useEffect(() => {
		let dispose: (() => void) | null = null;
		let cancelled = false;
		void initOsFileDrop().then((unlisten) => {
			if (cancelled) unlisten();
			else dispose = unlisten;
		});
		return () => {
			cancelled = true;
			dispose?.();
		};
	}, []);

	// Browser tab only: a terminal's Ctrl+W / T / N / Q belong to the browser
	// and close the Ikenga tab, which a page cannot stop — so ask before the
	// tab goes while terminals are open. No-op on the desktop.
	useEffect(() => installUnloadGuard(), []);

	// Rehydrate terminal sessions, then the pane tree, then start
	// persisting pane-tree changes. Order matters: pane-persistence
	// checks useTerminalStore for live session ids when filtering
	// restored terminal tabs. Persistence subscriber only attaches after
	// hydrate to avoid clobbering the saved blob with the initial
	// (default) tree.
	useEffect(() => {
		let unsubPersist: (() => void) | null = null;
		let cancelled = false;
		const boot = usePaneStore.getState().root;
		// Race each step against a hard timeout — `rehydrateFromDb` and
		// `loadPaneTree` both hit tauri-plugin-sql's Database.load, which has
		// been observed to silently never resolve. Without this fence the
		// persist subscriber would never attach and pane state would not save.
		const raceTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T | null> =>
			new Promise((resolve) => {
				let done = false;
				const t = setTimeout(() => {
					if (done) return;
					done = true;
					// eslint-disable-next-line no-console
					console.warn(`[workspace] ${label} timed out after ${ms}ms`);
					resolve(null);
				}, ms);
				p.then(
					(v) => {
						if (done) return;
						done = true;
						clearTimeout(t);
						resolve(v);
					},
					(err) => {
						if (done) return;
						done = true;
						clearTimeout(t);
						console.warn(`[workspace] ${label} failed`, err);
						resolve(null);
					}
				);
			});
		void (async () => {
			if (!useTerminalStore.getState().rehydrated) {
				await raceTimeout(
					useTerminalStore.getState().rehydrateFromDb(),
					2000,
					'terminal rehydrate'
				);
			}
			if (cancelled) return;
			const snapshot = await raceTimeout(loadPaneTree(), 2000, 'loadPaneTree');
			if (cancelled) return;
			if (snapshot) hydrateRestoredLayout(snapshot, undefined, boot);
			// Tabs opened at boot (the share landing) wait for this: the
			// hydrate above replaced the whole tree.
			markLayoutRestored();
			setLayoutRestored(true);
			unsubPersist = usePaneStore.subscribe((state) => {
				persistPaneTree({
					root: state.root,
					focusedId: state.focusedId,
					closedHistory: state.closedHistory,
					...(state.maximised ? { maximised: true } : {}),
				});
			});
		})();
		return () => {
			cancelled = true;
			markLayoutLeft();
			if (unsubPersist) unsubPersist();
		};
	}, []);

	return layoutRestored;
}
