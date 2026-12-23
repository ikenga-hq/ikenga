// Host-side placeholder for a kernel-owned child webview.
//
// Unlike `PkgIframeHost`, this component does NOT render the pkg's surface.
// The actual native webview is owned by Tauri's window and floats *over* the
// React tree at the rect this placeholder measures. The component's only
// jobs are:
//
//   1. Measure its DOM rect (window-client coords).
//   2. Ask the kernel to mount a webview at that rect on first render.
//   3. Reposition the webview whenever the placeholder's rect changes
//      (ResizeObserver + window resize).
//   4. Destroy the webview on unmount.
//
// No AppBridge, no MCP UI host, no host.* dispatcher — this surface is
// remote-controlled by the pkg's MCP server (via the kernel's eval path
// which is not exposed to the FE). Navigation after mount is driven by
// `pkgWebviewNavigate`, also invoked by the MCP server, not by React.
//
// Strict-mode safety: an effect that resolves *after* its cleanup ran must
// destroy the orphan it created. We use the same `dropped` flag pattern
// `PkgIframeHost` uses.

import { usePaneHidden } from '@/lib/panes/pane-store';
import { isTauri, listen, type UnlistenFn } from '@/lib/transport';
import { useEffect, useRef, useState } from 'react';

import {
	blockedInfoFromNavigation,
	NAVIGATION_BLOCKED_EVENT,
	type NavigationBlockedEvent,
	type PkgBlockedInfo,
} from '@/lib/pkg/pkg-view-state';
import { usePkgBlockedStore } from '@/lib/pkg/pkg-blocked-store';
import { PkgBlockedState, PkgBlockedTrustSheet, useAllowHostSheet } from './pkg-view-states';
import { SignInQuestion, useSignInAnswers } from './sign-in-question';
import { useCovered } from './use-covered';
import { useAppLocked, useAppLockStore } from '@/shell/people/app-lock-store';

import {
	pkgWebviewCreate,
	pkgWebviewDestroy,
	pkgWebviewNavigate,
	pkgWebviewSetRect,
	type PkgWebviewRect,
	type PkgWebviewWait,
} from '@/lib/tauri-cmd';

// Tauri event payload emitted by `Kernel::reload_pkg`. The FE only cares about
// `pkg_id` for the host filter.
interface PkgReloadedEvent {
	pkg_id: string;
	version: string;
	registries: string[];
}

interface PkgWebviewHostProps {
	pkgId: string;
	/** The same pane_id the shell uses for layout. Used as the stable key for
	 *  the kernel-side webview handle so re-mounts find their existing webview
	 *  if one survived a strict-mode double-effect. */
	paneId: string;
	/** Initial URL — manifest's `ui.routes[].source`. May be navigated to other
	 *  origins at runtime via the pkg's MCP server; the React host doesn't
	 *  re-issue create on URL change. */
	source: string;
	/** Optional cookie partition name. The kernel resolves a per-pkg, per-name
	 *  data store. Omit / null → "default" partition. */
	partition?: string | null;
}

/** Read a DOM rect in window-client coords, rounded to integers. Tauri's
 *  `Window::add_child` takes window-client coords; on a single-window Tauri
 *  app these match viewport coords, but we round to avoid sub-pixel surprises
 *  in the native compositor.
 *
 *  Returns null if the element isn't yet laid out (zero size before mount). */
function measureRect(el: HTMLElement): PkgWebviewRect | null {
	const r = el.getBoundingClientRect();
	if (r.width <= 0 || r.height <= 0) return null;
	return {
		x: Math.round(r.left),
		y: Math.round(r.top),
		w: Math.round(r.width),
		h: Math.round(r.height),
	};
}

/** Where a live webview is parked while its pane shows `pkg-blocked`: a 1×1
 *  surface far off-screen, via the existing `pkg_webview_set_rect` (there is
 *  no visibility command). The native surface floats above the React tree,
 *  so it has to move out of the way for the state to be seen. Best-effort on
 *  Wayland, where the compositor ignores client positioning. */
const PARKED_RECT: PkgWebviewRect = { x: -10000, y: -10000, w: 1, h: 1 };

function rectsEqual(a: PkgWebviewRect | null, b: PkgWebviewRect | null): boolean {
	if (!a || !b) return a === b;
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function PkgWebviewHost({ pkgId, paneId, source, partition }: PkgWebviewHostProps) {
	const placeholderRef = useRef<HTMLDivElement>(null);
	const [error, setError] = useState<string | null>(null);
	const [mounted, setMounted] = useState(false);
	// WP-45 `pkg-blocked`: set from the kernel's `pkg://navigation-blocked`
	// broadcast (`pkg/webview.rs::emit_if_origin_blocked`) for this pane.
	const [blocked, setBlocked] = useState<PkgBlockedInfo | null>(null);
	// It isn't made before the person has said whether to stay signed in.
	const [waits, setWaits] = useState<PkgWebviewWait | null>(null);
	const allowHost = useAllowHostSheet();
	// Bumped to re-run the mount effect after a create-time block was allowed.
	const [mountKey, setMountKey] = useState(0);
	// True while the live surface sits at PARKED_RECT; the reposition effect
	// leaves it there until the block is resolved.
	const parkedRef = useRef(false);
	const registerKeepBlocking = usePkgBlockedStore((s) => s.register);
	// WP-72: the native surface floats above the DOM, so the app-lock overlay
	// can't cover it. Park it while the app is locked, like a blocked pane.
	// So it is behind a maximised pane.
	const appLocked = useAppLocked();
	const paneHidden = usePaneHidden(paneId);
	// And while a menu or dialog lies over it.
	const covered = useCovered(placeholderRef);

	const again = () => {
		setWaits(null);
		setMountKey((k) => k + 1);
	};
	// Another pane with this package's page may have been answered.
	const answered = useSignInAnswers((s) => s[pkgId]);
	const waiting = useRef(false);
	waiting.current = waits !== null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `answered` is what sets it off.
	useEffect(() => {
		if (waiting.current) again();
	}, [answered]);

	// Subscribed before the mount effect's first-frame wait resolves, so a
	// create-time rejection is caught. Covers both cases: a create that the
	// origin boundary refused (no surface), and a navigation refused on a
	// live pane — the design's case — where the surface is parked (below) so
	// the pane can show `pkg-blocked` in its place.
	useEffect(() => {
		if (!isTauri()) return;
		let unlisten: UnlistenFn | null = null;
		let cancelled = false;
		listen<NavigationBlockedEvent>(NAVIGATION_BLOCKED_EVENT, (ev) => {
			if (cancelled) return;
			if (ev.payload?.pkgId !== pkgId || ev.payload?.paneId !== paneId) return;
			setBlocked(blockedInfoFromNavigation(ev.payload));
		})
			.then((fn) => {
				if (cancelled) {
					fn();
					return;
				}
				unlisten = fn;
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, [pkgId, paneId]);

	// Mount effect — create the webview at the placeholder's initial rect.
	// biome-ignore lint/correctness/useExhaustiveDependencies: mountKey is a trigger-only dep — bumping it re-creates after "Allow host…" lifted a create-time block.
	useEffect(() => {
		const el = placeholderRef.current;
		if (!el) return;

		let dropped = false;
		// Track whether create() resolved before cleanup so we know if there's
		// a kernel-side webview to destroy.
		let created = false;

		(async () => {
			// Wait one frame so layout has settled before measuring. React's
			// commit phase runs effects after paint, but during route
			// transitions the parent panel may still be animating in.
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			if (dropped) return;

			// WP-72: if the app is locked at create time (a launch lock, or a
			// pane mounting under the lock), create the surface already parked,
			// so a partner page never draws above the lock overlay for a frame.
			// The park effect below unparks it at the live rect on unlock.
			const lockedNow = useAppLockStore.getState().status?.locked === true;
			const rect = lockedNow ? PARKED_RECT : (measureRect(el) ?? { x: 0, y: 0, w: 0, h: 0 });
			parkedRef.current = lockedNow;

			try {
				const made = await pkgWebviewCreate(pkgId, paneId, source, rect, partition ?? null);
				if (made.waits) {
					if (!dropped) setWaits(made.waits);
					return;
				}
				if (dropped) {
					// Strict-mode double-effect: cleanup ran while create() was
					// in flight. Clean up the orphan we just created.
					pkgWebviewDestroy(pkgId, paneId).catch((e) => {
						console.warn(`[pkg-webview-host] orphan destroy failed for ${pkgId}/${paneId}:`, e);
					});
					return;
				}
				created = true;
				setMounted(true);
			} catch (e) {
				if (!dropped) {
					setError((e as Error).message ?? String(e));
				}
			}
		})();

		return () => {
			dropped = true;
			if (created) {
				pkgWebviewDestroy(pkgId, paneId).catch((e) => {
					console.warn(`[pkg-webview-host] destroy failed for ${pkgId}/${paneId}:`, e);
				});
			}
		};
		// `source` and `partition` are captured at mount only — the React side
		// doesn't re-create on URL changes (navigation goes through the pkg's
		// MCP server). pkgId / paneId changes effectively mean a different
		// webview, so re-create.
	}, [pkgId, paneId, source, partition, mountKey]);

	// WP-45 `pkg-blocked` on a live pane: park the native surface while the
	// state shows, restore it (at the placeholder's current rect, on its
	// previous page) when the block is resolved — allowed, or kept blocked
	// from the pane ⋯ menu.
	useEffect(() => {
		if (!mounted) return;
		const park = Boolean(blocked) || appLocked || paneHidden || covered;
		if (park && !parkedRef.current) {
			parkedRef.current = true;
			pkgWebviewSetRect(pkgId, paneId, PARKED_RECT).catch((e) => {
				console.warn(`[pkg-webview-host] park failed for ${pkgId}/${paneId}:`, e);
			});
		} else if (!park && parkedRef.current) {
			parkedRef.current = false;
			const el = placeholderRef.current;
			const rect = el ? measureRect(el) : null;
			if (rect) {
				pkgWebviewSetRect(pkgId, paneId, rect).catch((e) => {
					console.warn(`[pkg-webview-host] unpark failed for ${pkgId}/${paneId}:`, e);
				});
			}
		}
	}, [blocked, appLocked, paneHidden, covered, mounted, pkgId, paneId]);

	// "Keep blocking" (pane ⋯ menu) — only for a live, parked pane: drops the
	// state and brings the previous page back.
	useEffect(() => {
		if (!blocked || !mounted) return;
		return registerKeepBlocking(pkgId, paneId, () => setBlocked(null));
	}, [blocked, mounted, pkgId, paneId, registerKeepBlocking]);

	// After "Allow host…" granted the origin: re-attempt the blocked load.
	const onHostAllowed = () => {
		const target = blocked?.target;
		setBlocked(null);
		if (mounted) {
			if (target) {
				pkgWebviewNavigate(pkgId, paneId, target).catch((e) => {
					// A repeat block re-emits `pkg://navigation-blocked`.
					console.warn(`[pkg-webview-host] navigate after allow failed for ${pkgId}/${paneId}:`, e);
				});
			}
		} else {
			setError(null);
			setMountKey((k) => k + 1);
		}
	};

	// Dev-mode: `Kernel::reload_pkg` emits `pkg-reloaded` after re-registering.
	// For child webviews we deliberately do NOT destroy + re-create — that
	// would wipe the cookie partition mid-loop (the partition data persists
	// on disk, but the dev would still see logged-out sessions every save).
	// Instead, navigate to the current `source` URL, which refreshes the
	// page in place. If the manifest actually changed `ui.routes[].source`,
	// the parent route resolver will re-render with a new `source` prop and
	// the mount effect above will tear down + re-create normally.
	useEffect(() => {
		if (!mounted) return;
		let unlisten: UnlistenFn | null = null;
		let cancelled = false;
		listen<PkgReloadedEvent>('pkg-reloaded', (ev) => {
			if (cancelled) return;
			if (ev.payload?.pkg_id !== pkgId) return;
			pkgWebviewNavigate(pkgId, paneId, source).catch((e) => {
				console.warn(`[pkg-webview-host] navigate on reload failed for ${pkgId}/${paneId}:`, e);
			});
		}).then((fn) => {
			if (cancelled) {
				fn();
				return;
			}
			unlisten = fn;
		});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, [mounted, pkgId, paneId, source]);

	// Reposition effect — observe placeholder + window resize, debounce via
	// rAF so a drag doesn't fire dozens of IPC calls per frame.
	useEffect(() => {
		if (!mounted) return;
		const el = placeholderRef.current;
		if (!el) return;

		let rafId: number | null = null;
		let lastRect: PkgWebviewRect | null = measureRect(el);
		let disposed = false;

		const flush = () => {
			rafId = null;
			if (disposed || parkedRef.current) return;
			const next = measureRect(el);
			if (!next) return;
			if (rectsEqual(next, lastRect)) return;
			lastRect = next;
			pkgWebviewSetRect(pkgId, paneId, next).catch((e) => {
				// Best-effort — the webview may have been destroyed in parallel
				// (rapid unmount during a drag). Don't surface as an error in
				// the UI; the next mount will re-create.
				console.warn(`[pkg-webview-host] set_rect failed for ${pkgId}/${paneId}:`, e);
			});
		};

		const schedule = () => {
			if (rafId !== null) return;
			rafId = requestAnimationFrame(flush);
		};

		const ro = new ResizeObserver(() => schedule());
		ro.observe(el);
		window.addEventListener('resize', schedule);

		return () => {
			disposed = true;
			if (rafId !== null) cancelAnimationFrame(rafId);
			ro.disconnect();
			window.removeEventListener('resize', schedule);
		};
	}, [mounted, pkgId, paneId]);

	if (error && !blocked) {
		return (
			<div className="p-4 text-sm text-red-500">
				<div className="font-semibold">Failed to mount package webview</div>
				<div className="text-xs opacity-80 mt-1">{error}</div>
			</div>
		);
	}

	// The placeholder div fills its parent and is intentionally empty. The
	// native webview floats above the React tree at this rect — putting any
	// non-transparent child here would visually conflict with the webview
	// during the brief "Mounting browser…" window AND could steal pointer
	// events on platforms where the native webview doesn't fully cover the
	// placeholder during animations.
	return (
		<div
			ref={placeholderRef}
			data-pkg-webview-host={pkgId}
			data-pkg-pane-id={paneId}
			style={{ position: 'relative', width: '100%', height: '100%' }}
		>
			{blocked && (
				// Inside the placeholder so its element (and the reposition
				// observer on it) survives the block.
				<div className="absolute inset-0">
					<PkgBlockedState pkgId={pkgId} blocked={blocked} onAllowHost={allowHost.openSheet} />
					<PkgBlockedTrustSheet
						pkgId={pkgId}
						blocked={blocked}
						open={allowHost.open}
						onOpenChange={allowHost.setOpen}
						onApproved={onHostAllowed}
					/>
				</div>
			)}
			{waits && <SignInQuestion pkgId={pkgId} waits={waits} onAgain={again} />}
			{!mounted && !blocked && !waits && (
				<div className="p-4 text-xs opacity-60" style={{ pointerEvents: 'none' }}>
					Mounting browser…
				</div>
			)}
		</div>
	);
}
