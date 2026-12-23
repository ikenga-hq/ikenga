// Thin detached-window bootstrap (plans/multi-window WP-05).
//
// The performance lever. Mounts only the surface-host root + the shared
// QueryClient — none of the router tree, route modules, or workspace chrome
// that `boot/primary.tsx` pulls in. Code-split behind a dynamic import in
// `main.tsx`, so a detached window never parses the heavy primary bundle.
//
// One QueryClient per window by construction: this imports the same
// module-scope `queryClient` the primary uses, and each OS window is its own
// JS context, so there is exactly one instance per window and no second cache
// mirroring the first.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';

import { queryClient } from '@/lib/query-client';
import { startActionsStore } from '@/lib/actions/store';
import { installIkengaDomSync, useIkengaStore } from '@/lib/ikenga/theme-store';
import { installKeyDispatcher } from '@/lib/keymap/dispatcher';
import { windowContext } from '@/lib/window/window-context';
import { DetachedRoot } from '@/shell/detached/detached-root';
import { answerMainWindow } from '@/lib/quit/windows';
import { AppLockOverlay } from '@/shell/people/app-lock-overlay';
import { useAppLockStore } from '@/shell/people/app-lock-store';

import { ErrorBoundary } from '@/components/ui/error-boundary';

/** Boot a thin detached single-surface window. */
export async function bootDetached(): Promise<void> {
	const ctx = windowContext();

	// Mirror appearance data-attrs onto <html> before first paint. The theme
	// store is window-namespaced now (its localStorage cache starts at
	// defaults in a fresh detached window), so pull the authoritative, shared,
	// Rust-owned appearance to match the primary. Best-effort: a detached
	// window's minimal capability set may not yet grant the settings command
	// (WP-03/WP-06 widen per surface), in which case it keeps the default
	// theme — the call catches its own rejection.
	installIkengaDomSync();
	void useIkengaStore.getState().hydrateAppearanceFromRust();

	// WP-54 (DEC-56): this window's key dispatcher (zoom and whatever the
	// mounted surfaces register) over the effective keymap. The model load
	// is best-effort for the same capability reason as above; without it the
	// keys stay on the defaults.
	installKeyDispatcher();
	void startActionsStore().catch(() => {});

	// Unsaved edits here count when the main window quits Ikenga.
	answerMainWindow();

	// WP-72: read the app lock before the first paint, as `boot/primary.tsx`
	// does, so a window opened or restored while locked never shows its
	// surface for a frame. `refresh` swallows its own failure.
	await useAppLockStore.getState().refresh();

	createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<QueryClientProvider client={queryClient}>
					<DetachedRoot ctx={ctx} />
					{/* WP-72: a popped-out surface locks with the main window. */}
					<AppLockOverlay />
				</QueryClientProvider>
			</ErrorBoundary>
		</React.StrictMode>
	);
}
