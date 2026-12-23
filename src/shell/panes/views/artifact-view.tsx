import { ArrowUpRight } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { IconButton } from '@/components/ui/icon-button';
import { isEditingPath, useEditingStore } from '@/lib/editing/editing-store';
import { handOverDraft } from '@/lib/editing/kept-drafts';
import { useShellStore } from '@/lib/shell/shell-store';
import { useIsSurfaceDetached } from '@/lib/window/detached-surfaces';
import { canPopOut, popOutSurface } from '@/lib/window/window-two';
import { showSeatNotice } from '@/shell/companion/seat-notice';
import { ViewerRouter } from '@/viewer/auto-router';
import { ArtifactInfoStrip } from '@/viewer/chrome/artifact-info-strip';
import { ArtifactStoppedPlate } from '@/viewer/chrome/artifact-stopped-plate';
import { useArtifactDiskWatch } from '@/viewer/chrome/use-artifact-disk-watch';
import { useViewerServerHealth } from '@/viewer/chrome/use-viewer-server-health';
import { VersionHistoryPanel } from '@/viewer/history/version-history-panel';
import { useViewerPaneState } from '@/viewer/viewer-pane-state';
import { DetachedSurfacePlaceholder } from './detached-placeholder';

// Split out of the main bundle exactly like auto-router.tsx does — "Open
// source" is an occasional action, Shiki is ~300KB.
const CodeView = lazy(() =>
	import('@/viewer/renderers/code-view').then((m) => ({ default: m.CodeView }))
);

interface ArtifactViewProps {
	path: string;
	/** Forwarded to HtmlFrame for iyke iframe bridging, and used as the key
	 *  for this pane's D-08 chrome state (zoom / device / variant). */
	paneId?: string;
	line?: number;
	col?: number;
}

// Thin pane-registry shim. Routing + renderer chrome live in
// src/viewer/auto-router; D-08's pane-level chrome (info strip, device
// width, source split, version history) lives here, one level up, because
// it's the same for every renderer and the merged `PaneAddressBar` (the
// pane's *only* chrome row, D-08) already renders the path — so this always
// mounts ViewerRouter `chromeless` instead of letting it draw its own
// (redundant) filename/mime header.
export function ArtifactView({ path, paneId, line, col }: ArtifactViewProps) {
	const stateKey = paneId ?? path;

	// Dispatch editor jump event when line/col are provided (WP-05 / T-04)
	useEffect(() => {
		if (line !== undefined) {
			window.dispatchEvent(
				new CustomEvent('ikenga:editor-jump', {
					detail: { path, line, col },
				})
			);
		}
	}, [path, line, col]);

	// Pop-out. The path is encoded in the surface_set entry ("viewer:<path>")
	// so the detached ViewerSurface can extract it from ctx.surfaces[0].
	// First-colon split only, so absolute paths starting with "/" survive.
	//
	// WP-71a (DEC-69d, G-SEATS §4.4): Pop out joins an open Window 2, as the
	// seat menu's does, and spawns a thin `single-surface` viewer window
	// (`detached-viewer-…`) only when none is open. `popOutSurface` marks the
	// surface detached before the IPC (this pane swaps to its placeholder at
	// once) and un-marks it and re-syncs on failure; the failure is said here.
	const surfaceId = `viewer:${path}`;
	const isDetached = useIsSurfaceDetached(surfaceId);
	// Its editor here has just gone, and left its draft.
	useEffect(() => {
		if (isDetached) handOverDraft(path);
	}, [isDetached, path]);
	const handlePopOut = useCallback(() => {
		const name = path.split('/').filter(Boolean).pop() ?? path;
		popOutSurface(surfaceId, { projectId: useShellStore.getState().activeProject.id, kind: 'viewer' })
			.then(() => showSeatNotice(`${name} moved to Window 2`))
			.catch((err: unknown) => {
				console.warn('pop-out viewer:', err);
				showSeatNotice(`Couldn’t pop out ${name}: ${err instanceof Error ? err.message : String(err)}`, {
					variant: 'error',
				});
			});
	}, [path, surfaceId]);

	// D-08 chrome state (designs/pane-chrome.html) — zoom / device preset /
	// which variant (default renderer, source split, history drawer).
	const zoom = useViewerPaneState((s) => s.forPane(stateKey).zoom);
	const device = useViewerPaneState((s) => s.forPane(stateKey).device);
	const variant = useViewerPaneState((s) => s.forPane(stateKey).variant);
	const setVariant = useViewerPaneState((s) => s.setVariant);
	const resetViewerState = useViewerPaneState((s) => s.reset);

	const { changed, reloadKey: diskReloadKey, dismiss } = useArtifactDiskWatch(path);
	// plans/file-editing (F3): while this pane's editor is in Edit, a disk
	// change — our own save included — must not remount the renderer (that
	// threw the user out of Edit and silently dropped unsaved edits). The
	// editor watches the file itself and raises the conflict choice instead.
	const editing = useEditingStore((s) => isEditingPath(s.sessions, path, paneId ?? null));
	const reloadKey = useEditAwareReloadKey(diskReloadKey, editing);
	const { stopped, restart } = useViewerServerHealth(path);
	// D-08 `artifact-stopped` is strip + plate: the dismissible "viewer server
	// stopped" strip above the full-content plate. Dismissal lasts until the
	// server comes back (or the pane moves to another file).
	const [stoppedStripDismissed, setStoppedStripDismissed] = useState(false);
	useEffect(() => {
		if (!stopped) setStoppedStripDismissed(false);
	}, [stopped]);

	// Navigating to a different artifact in this same pane starts the D-08
	// chrome variant over — a stale "Version history" or "Open source" split
	// from the file that used to be here would be confusing, not a feature.
	// Zoom/device intentionally survive (closer to how a browser tab's zoom
	// persists across navigation).
	useEffect(() => {
		setVariant(stateKey, 'default');
	}, [path, stateKey, setVariant]);

	// The viewer leaves this pane (tab switched away, pane closed): drop its
	// chrome state so the store doesn't keep an entry per pane for the whole
	// session and the next artifact here starts from a clean slate.
	useEffect(() => {
		return () => resetViewerState(stateKey);
	}, [stateKey, resetViewerState]);

	// Popped out into its own window — render the reclaim placeholder, not the
	// live duplicate.
	if (isDetached) {
		return <DetachedSurfacePlaceholder surfaceId={surfaceId} noun="file" />;
	}

	let content: React.ReactNode;
	// "Open source" is checked before `stopped`: the source editor reads and
	// writes the file through fs_read / fs_write, not the viewer server, so a
	// stopped (or, in a browser against the daemon, never-served — the daemon
	// has no `viewer_port`) server must not hide it. Only the rendered half
	// shows the stopped plate. Desktop and browser then reach F1's HTML source
	// editing the same way (plans/file-editing).
	if (variant === 'source') {
		content = (
			<div className="grid h-full min-h-0 grid-cols-2 divide-x divide-border">
				{/* The rendered side stays read-only and keeps the raw disk key,
				    so it refreshes on every save; the source side is the one
				    editor for this file in this pane (plans/file-editing F1). */}
				{stopped ? (
					<ArtifactStoppedPlate path={path} onRestart={restart} />
				) : (
					<DeviceZoomFrame device={device} zoom={zoom}>
						<ViewerRouter
							key={diskReloadKey}
							path={path}
							source="pane"
							paneId={paneId}
							chromeless
							editable={false}
						/>
					</DeviceZoomFrame>
				)}
				<Suspense fallback={<CodeViewLoading />}>
					<CodeView path={path} line={line} col={col} editable paneId={paneId} />
				</Suspense>
			</div>
		);
	} else if (stopped) {
		content = <ArtifactStoppedPlate path={path} onRestart={restart} />;
	} else if (variant === 'history') {
		content = (
			<VersionHistoryPanel path={path} onClose={() => setVariant(stateKey, 'default')} />
		);
	} else {
		content = (
			<DeviceZoomFrame device={device} zoom={zoom}>
				<ViewerRouter
					key={reloadKey}
					path={path}
					source="pane"
					paneId={paneId}
					chromeless
					editable
					line={line}
					col={col}
				/>
			</DeviceZoomFrame>
		);
	}

	return (
		<div
			className="relative flex h-full w-full flex-col"
			// G-55 state map: D-08 `artifact` / `artifact-source` (history carries its own root).
			data-state={variant === 'source' ? 'artifact-source' : variant === 'history' ? undefined : 'artifact'}
		>
			{/* Pop-out affordance — floated top-right over the viewer chrome.
			    Positioned absolute so it overlays the ViewerRouter's own header
			    without requiring ViewerRouter to know about multi-window. */}
			{canPopOut() && (
				<div className="absolute right-2 top-1 z-10">
					<IconButton
						onClick={handlePopOut}
						title="Pop out to Window 2"
						aria-label="Pop out viewer"
						className="bg-background/80 backdrop-blur-sm"
					>
						<ArrowUpRight className="h-3.5 w-3.5" />
					</IconButton>
				</div>
			)}
			{stopped && !stoppedStripDismissed && (
				<ArtifactInfoStrip
					kind="stopped"
					onRestart={restart}
					onDismiss={() => setStoppedStripDismissed(true)}
				/>
			)}
			{!stopped && changed && variant === 'default' && !editing && (
				<ArtifactInfoStrip kind="changed" onDismiss={dismiss} />
			)}
			<div className="min-h-0 flex-1">{content}</div>
		</div>
	);
}

/**
 * The disk-watch remount key, minus every bump that landed while an edit
 * session was open — so leaving Edit does not remount either (the editor
 * already holds the current text). Exported for artifact-view.test.tsx.
 */
export function useEditAwareReloadKey(reloadKey: number, editing: boolean): number {
	const suppressed = useRef(0);
	const last = useRef(reloadKey);
	if (reloadKey !== last.current) {
		if (editing) suppressed.current += reloadKey - last.current;
		last.current = reloadKey;
	}
	return reloadKey - suppressed.current;
}

function CodeViewLoading() {
	return (
		<div className="flex h-full items-center justify-center text-xs text-muted-foreground">
			Loading source…
		</div>
	);
}

/** D-08 `artifact-device` — centres the renderer on a "sunken ground" at a
 *  fixed device width, with a caption reporting the preset + zoom, matching
 *  designs/pane-chrome.html?state=artifact-device. Zoom applies at every
 *  device width, not just `full` (D-08's `⋯` menu doesn't gate one on the
 *  other). */
function DeviceZoomFrame({
	device,
	zoom,
	children,
}: {
	device: '390' | '768' | 'full';
	zoom: number;
	children: React.ReactNode;
}) {
	const scale = zoom / 100;
	const inner = (
		<div
			style={{
				transform: `scale(${scale})`,
				transformOrigin: 'top left',
				width: `${(1 / scale) * 100}%`,
				height: `${(1 / scale) * 100}%`,
			}}
			className="h-full w-full"
		>
			{children}
		</div>
	);

	if (device === 'full') {
		return <div className="h-full w-full overflow-hidden">{inner}</div>;
	}

	const width = device === '390' ? 390 : 768;
	return (
		<div data-state="artifact-device" className="flex h-full w-full flex-col overflow-hidden bg-muted/20">
			{/* `height: '100%'` (not `min-h-[…]`) so the scaled child's own
			    percentage-based compensation (see `inner` above) has a definite
			    ancestor height to resolve against all the way up — a `min-h`/auto
			    height here would make that percentage resolve to 0. */}
			<div className="flex min-h-0 flex-1 items-start justify-center overflow-auto p-6">
				<div
					style={{ width, height: '100%' }}
					className="shrink-0 overflow-hidden rounded-md border border-border bg-background shadow-sm"
				>
					{inner}
				</div>
			</div>
			<div className="flex shrink-0 items-center justify-center gap-2 border-t border-border py-1 font-mono text-[10px] text-muted-foreground">
				<span>{width} px · device width preset</span>
				<span className="rounded bg-muted px-1.5 py-0.5">{zoom}%</span>
			</div>
		</div>
	);
}
