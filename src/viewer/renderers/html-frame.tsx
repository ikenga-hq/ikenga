import { ExternalLink, Pencil } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { useEffectiveMenu } from '@/lib/actions/store';
import * as M from '@/lib/artifact/bridge-messages';
import { wrapHostMessage } from '@/lib/artifact/bridge-messages';
import { copyText } from '@/lib/clipboard';
import { isEditingPath, useEditingStore } from '@/lib/editing/editing-store';
import { registerIykeIframe } from '@/lib/iyke/iframe-registry';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { splitPath } from '@/lib/paths/spelling';
import {
	fsListenWatch,
	allowFetch,
	fsRead,
	fsUnwatch,
	fsWatch,
	isRemoteWebSession,
	type ViewerHandle,
	viewerPort,
	viewerStop,
} from '@/lib/tauri-cmd';
import { CommentCard } from '@/shell/artifact-studio/comment-card';
import type { PickResult } from '@/shell/artifact-studio/pick-result';
import { resolveMenuItems } from '@/shell/menu/resolve';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { problemOf } from '../lib/file-problem';
import { encodeUrlPath } from '../lib/path';
import { type Unsaved, useUnsavedPage } from '../lib/unsaved-page';
import { mountViewerRoot } from '../lib/viewer-root';

function isHtmlPath(path: string): boolean {
	const lower = path.toLowerCase();
	return lower.endsWith('.html') || lower.endsWith('.htm');
}

interface HtmlFrameProps {
	path: string;
	/** Pane ID for iyke iframe registration. Without it, the iyke CLI can't
	 * target the previewed page (DOM, screenshot, console). The artifact pane
	 * threads this through; standalone usages can omit it. */
	paneId?: string;
	/** The page alone, without its address above it. */
	chromeless?: boolean;
	/** Text to show in place of the saved file's. */
	unsaved?: Unsaved | null;
}

// Renders HTML artifacts in a sandboxed iframe served by the shared Rust
// viewer server (`viewer_serve` registers a token→root mount). The iframe
// loads directly from the viewer server origin (`http://localhost:<viewer port>`)
// so relative `<link>` / `<script src>` resolution and CSP work, but the
// `sandbox` attribute omits `allow-same-origin`, so the child document has an
// opaque origin and cannot read `window.parent`. Studio picking / commenting,
// theme mirroring, and pin overlays all flow through the child-side artifact
// bridge over `postMessage`.
//
// Security consequence of same-origin: an artifact can read `window.parent`
// and reach `window.parent.__TAURI_INTERNALS__.invoke`, which exposes every
// command registered in `tauri::generate_handler![]`. See
// ikenga/plans/2026-08-12-artifact-sandbox-escape/ for the containment plan.
//
// Sandbox flags:
// - `allow-scripts`: required for legitimate Claude-generated HTML that uses
//   inline scripts for interactivity.
// - `allow-same-origin`: intentionally omitted. Same-origin access is what
//   lets an artifact reach `window.parent.__TAURI_INTERNALS__`. Relative
//   `<link>` / `<script src>` resolution works because the `src` still points
//   to the viewer server origin (see the `http://localhost:<port>` build
//   below) and the CSP explicitly allows that origin.
// External script loads are blocked by the CSP header injected on every
// response from the viewer server.
export function HtmlFrame(props: HtmlFrameProps) {
	return <LocalHtmlFrame {...props} />;
}

function LocalHtmlFrame({ path, paneId, chromeless, unsaved }: HtmlFrameProps) {
	const [state, setState] = useState<
		| { kind: 'loading' }
		| { kind: 'ready'; base: string; src: string; handle: ViewerHandle }
		| { kind: 'error'; message: string }
	>({ kind: 'loading' });
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const [turn, setTurn] = useState(0);
	const retry = useCallback(() => setTurn((n) => n + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `turn` opens it again
	useEffect(() => {
		let cancelled = false;
		let handle: ViewerHandle | null = null;

		setState({ kind: 'loading' });

		fsRead(path)
			.then(async (res) => {
				const html = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(res.bytes));
				const { handle: h, file } = await mountViewerRoot(path, html);
				const port = isRemoteWebSession() ? null : await viewerPort();
				return { h, file, port };
			})
			.then(({ h, file, port }) => {
				handle = h;
				if (cancelled) {
					// The mount was unmounted before the server finished spinning up —
					// tear it down to avoid leaking ports.
					void viewerStop(h.token);
					return;
				}
				// The iframe is sandboxed without `allow-same-origin`, so its
				// document has an opaque origin. It still loads from the viewer
				// server's real origin (needed for CSP + resource resolution), but
				// it cannot reach `window.parent`. `h.url` is a path relative to the
				// viewer server's mount root; we prefix the bound viewer port so
				// the child can fetch its own assets.
				const base = isRemoteWebSession()
					? window.location.origin
					: `http://localhost:${port ?? 47821}`;
				setState({ kind: 'ready', base, src: `${base}${h.url}${encodeUrlPath(file)}`, handle: h });
			})
			.catch((err) => {
				if (cancelled) return;
				setState({
					kind: 'error',
					message: err instanceof Error ? err.message : String(err),
				});
			});

		return () => {
			cancelled = true;
			if (handle) {
				void viewerStop(handle.token);
			}
		};
	}, [path, turn]);

	const page = useUnsavedPage(path, unsaved);
	const { active, again } = page;
	// Where the page was scrolled to, and whether to go back there: it loads
	// again while someone reads it.
	const place = useRef<{ x: number; y: number; back: boolean } | null>(null);
	const [view, setView] = useState<{ src: string; frame: number } | null>(null);
	// Not made for Ikenga: it gets the white a browser puts behind a page.
	const [plain, setPlain] = useState(false);
	// Now and then the browser drops a new address that comes while the frame is
	// loading, and stays on the old page. It gets a new frame then.
	const loading = useRef(true);
	const go = useCallback((src: string) => {
		if (place.current) place.current.back = true;
		const iframe = iframeRef.current;
		const anew = !iframe || loading.current;
		loading.current = true;
		// Reassigning `src` re-fetches from the viewer-server, which has
		// no caching. The user sees only the iframe blink, not the app.
		if (!anew && iframe.src === src) iframe.src = src;
		else setView((v) => ({ src, frame: (v?.frame ?? 0) + (anew ? 1 : 0) }));
	}, []);
	const reload = useCallback(() => {
		if (iframeRef.current?.src) go(iframeRef.current.src);
	}, [go]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another page starts at its top
	useEffect(() => {
		place.current = null;
	}, [path]);

	// Hot-reload the iframe in place when the underlying file changes on disk.
	// Watches the parent directory (the viewer-server's root) so edits to
	// sibling assets (CSS/JS the page imports) also trigger a refresh, which
	// matches the user's mental model: "I edited the file, refresh the pane."
	// Debounced so a save that emits Create+Modify doesn't reload twice.
	useEffect(() => {
		let cancelled = false;
		let watcherId: string | null = null;
		let unlisten: (() => void) | null = null;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		let waiting = false;
		// Unsaved text on the page stays there, and going back to the saved page
		// loads it anyway.
		const changed = () => (active() ? again() : reload());
		const stopFollowing = useEditingStore.subscribe((s) => {
			if (!waiting || isEditingPath(s.sessions, path, paneId)) return;
			waiting = false;
			changed();
		});

		void (async () => {
			try {
				const id = await fsWatch(splitPath(path).dir);
				if (cancelled) {
					void fsUnwatch(id);
					return;
				}
				watcherId = id;
				unlisten = await fsListenWatch(id, () => {
					if (cancelled) return;
					if (debounceTimer) clearTimeout(debounceTimer);
					debounceTimer = setTimeout(() => {
						// While the page is being edited here (the studio), a reload
						// would take the edits off the screen. It waits for the end.
						if (paneId && isEditingPath(useEditingStore.getState().sessions, path, paneId)) {
							waiting = true;
							return;
						}
						changed();
					}, 100);
				});
			} catch {
				// Watcher is best-effort — if it fails (path gone, perms), the user
				// can still manually re-open the artifact.
			}
		})();

		return () => {
			cancelled = true;
			stopFollowing();
			if (debounceTimer) clearTimeout(debounceTimer);
			if (unlisten) unlisten();
			if (watcherId) void fsUnwatch(watcherId);
		};
	}, [path, paneId, active, again, reload]);

	// Register the iframe with iyke once the viewer-server is up and the
	// iframe element exists. The viewer-server injects the iframe-side bridge
	// into the served HTML, so iyke DOM/click/console/network calls flow
	// through `iyke://iframe-message` for `--pane=<paneId>`.
	const base = state.kind === 'ready' ? state.base : null;
	const waits = unsaved?.text != null && page.url === null && page.problem === null;
	const wanted =
		state.kind !== 'ready'
			? null
			: page.url !== null
				? `${base}${page.url}`
				: // Not the saved page first, when it opens with unsaved text.
					waits && view === null
					? null
					: state.src;
	const last = useRef({ src: null as string | null, loads: page.loads, unsaved });
	useEffect(() => {
		const before = last.current;
		last.current = { src: wanted, loads: page.loads, unsaved };
		if (wanted === null) {
			if (before.src !== null) setView(null);
		} else if (
			before.src !== wanted ||
			before.loads !== page.loads ||
			// The saved page, asked for again: what was typed on it is gone.
			(before.unsaved !== unsaved && unsaved?.text === null && !active())
		) {
			go(wanted);
		}
	}, [wanted, page.loads, unsaved, active, go]);
	useEffect(() => {
		if (!paneId || !view) return;
		const el = iframeRef.current;
		if (!el) return;
		return registerIykeIframe(paneId, el, 'html-frame');
	}, [paneId, view]);

	// Pin composer state. Right-clicking an element inside the iframe pops
	// the composer; the picker stays armed for the lifetime of the iframe.
	// Skipped when there's no `paneId` because grid thumbnails (which have
	// `pointer-events-none` and pass no paneId) shouldn't be capturing
	// contextmenu events.
	const [pick, setPick] = useState<{ pick: PickResult; at: { x: number; y: number } } | null>(null);
	// Right-clicking inside the artifact opens a host context menu anchored at
	// the cursor; "Add pin / comment here" is one item (it opens the composer
	// with the captured `pick`). Replaces the old behaviour of jumping straight
	// to the pin composer on every right-click.
	const [menu, setMenu] = useState<{ x: number; y: number; pick: PickResult } | null>(null);
	const replaceView = usePaneStore((s) => s.replaceActiveViewAndPushHistory);
	// `viewer-frame` (G-ACTIONS §1.3) handlers; the menu itself resolves in
	// `ViewerFrameMenuItems`, mounted only while it is open.
	const viewerFrameHandlers: Record<string, () => void> = {
		'viewer.add-pin': () => {
			if (menu) setPick({ pick: menu.pick, at: menu });
		},
		'copy-path': () => void copyText(path),
		'viewer.open-in-studio': () => {
			if (paneId) replaceView(paneId, { kind: 'artifact-studio', path, density: 'loupe' });
		},
		'viewer.reload': () => {
			try {
				iframeRef.current?.contentWindow?.location.reload();
			} catch {
				/* cross-origin or detached — ignore */
			}
		},
	};

	// Send a message to the child iframe. The frame is sandboxed to an opaque
	// origin, so `targetOrigin` must be `'*'`: there is no origin string that
	// would match it. The child authenticates us by comparing `e.source`
	// against its `window.parent` instead — see `isFromExpectedSender`.
	const postToChild = useCallback((msg: M.HostToChildMessage) => {
		const cw = iframeRef.current?.contentWindow;
		if (!cw) return;
		cw.postMessage(wrapHostMessage(msg), '*');
	}, []);

	useEffect(() => {
		if (!paneId || !view) return;
		const iframe = iframeRef.current;
		if (!iframe) return;

		const onMessage = (e: MessageEvent) => {
			if (!M.isIkengaHostMessage(e.data)) return;
			if (!M.isFromExpectedSender(e, iframe.contentWindow)) return;
			const m = (e.data as M.ChildMessageWrapper).data;
			if (m.kind === 'pick') {
				const r = iframe.getBoundingClientRect();
				setMenu({
					x: r.left + m.payload.clientX,
					y: r.top + m.payload.clientY,
					pick: {
						selector: m.payload.selector,
						positionX: m.payload.positionX,
						positionY: m.payload.positionY,
						screenshotBase64: m.payload.screenshotBase64,
						screenshotWidth: m.payload.screenshotWidth,
						screenshotHeight: m.payload.screenshotHeight,
						elementLabel: m.payload.elementLabel,
					},
				});
			} else if (m.kind === 'scrolled') {
				place.current = { x: m.x, y: m.y, back: place.current?.back ?? false };
			} else if (m.kind === 'ready') {
				setPlain(m.themed === false);
				if (place.current?.back) {
					place.current.back = false;
					postToChild({ kind: 'scroll-to', x: place.current.x, y: place.current.y });
				}
				postToChild({ kind: 'start-pick' });
				syncThemeToChild();
			}
		};

		const syncThemeToChild = () => {
			const html = document.documentElement;
			const mode = html.getAttribute('data-mode');
			if (mode !== 'light' && mode !== 'dark') return;
			postToChild({
				kind: 'theme',
				payload: {
					mode,
					theme: html.getAttribute('data-theme') || 'A',
					density: html.getAttribute('data-density') || 'comfortable',
				},
			});
		};

		// Listen to shell theme attribute changes and forward them to the child.
		const obs = new MutationObserver(syncThemeToChild);
		obs.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['data-mode', 'data-theme', 'data-density'],
		});

		window.addEventListener('message', onMessage);
		postToChild({ kind: 'ping' });
		syncThemeToChild();

		// Re-arm the picker after hot-reloads.
		const onLoad = () => {
			postToChild({ kind: 'start-pick' });
			syncThemeToChild();
		};
		iframe.addEventListener('load', onLoad);

		return () => {
			window.removeEventListener('message', onMessage);
			iframe.removeEventListener('load', onLoad);
			obs.disconnect();
			postToChild({ kind: 'stop-pick' });
		};
	}, [paneId, view, postToChild]);

	if (state.kind === 'error') {
		return (
			<FileProblem
				path={path}
				problem={problemOf(state.message)}
				onRetry={retry}
				onOpen={
					problemOf(state.message).kind === 'online-only'
						? () => {
								allowFetch(path);
								retry();
							}
						: undefined
				}
			/>
		);
	}
	if (!view) return <Opening path={path} />;
	const { src } = view;
	return (
		<div className="flex h-full flex-col">
			{page.problem && (
				<p
					role="alert"
					className="shrink-0 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] text-foreground [overflow-wrap:anywhere]"
				>
					Your latest edits aren’t on this page yet: {page.problem}
				</p>
			)}
			{!chromeless && (
				<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
					<ExternalLink className="h-3 w-3" />
					<span className="truncate font-mono" title={src}>
						{src}
					</span>
					{paneId && isHtmlPath(path) && <OpenInStudioButton paneId={paneId} path={path} />}
				</div>
			)}
			<iframe
				key={view.frame}
				ref={iframeRef}
				onLoad={() => {
					loading.current = false;
				}}
				title={path}
				src={src}
				sandbox="allow-scripts"
				// Marks this frame as one the screenshot path must ask to render
				// itself. Without `allow-same-origin` modern-screenshot cannot
				// walk in, and `isUnwalkableIframe` would drop it — a blank pane
				// where the artifact should be. Sniffing the sandbox string
				// instead would silently stop working the day another renderer
				// picks the same flags.
				data-artifact-frame="true"
				className={cn('h-full w-full flex-1 border-0', plain ? 'bg-white' : 'bg-background')}
			/>
			{pick && <CommentCard {...pick} path={path} paneId={paneId} onClose={() => setPick(null)} />}
			{/* Right-click on an iframe-internal element can't use a real DOM
			    contextmenu-on-trigger anchor (the event fires in the iframe's own
			    document), so this is a controlled DropdownMenu with a hidden,
			    cursor-positioned virtual trigger rather than Radix's ContextMenu. */}
			<DropdownMenu
				open={menu !== null}
				onOpenChange={(open) => {
					if (!open) setMenu(null);
				}}
			>
				<DropdownMenuTrigger asChild>
					<span
						aria-hidden
						className="pointer-events-none fixed h-0 w-0"
						style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }}
					/>
				</DropdownMenuTrigger>
				{menu && (
					<DropdownMenuContent align="start" sideOffset={0}>
						<ViewerFrameMenuItems
							path={path}
							paneId={paneId}
							htmlInPane={Boolean(paneId && isHtmlPath(path))}
							handlers={viewerFrameHandlers}
						/>
					</DropdownMenuContent>
				)}
			</DropdownMenu>
		</div>
	);
}

interface OpenInStudioButtonProps {
	paneId: string;
	path: string;
}

function OpenInStudioButton({ paneId, path }: OpenInStudioButtonProps) {
	const replaceView = usePaneStore((s) => s.replaceActiveViewAndPushHistory);
	return (
		<button
			type="button"
			onClick={() => replaceView(paneId, { kind: 'artifact-studio', path, density: 'loupe' })}
			title="Open in Artifact grid"
			aria-label="Open in Artifact grid"
			className={cn(
				'ml-auto flex h-5 items-center gap-1 rounded px-2 text-[10.5px] font-semibold',
				'bg-primary text-primary-foreground shadow-sm transition-colors hover:bg-primary/90'
			)}
		>
			<Pencil className="h-3 w-3" />
			Open in Studio
		</button>
	);
}

/** The `viewer-frame` menu (G-ACTIONS §1.3), resolved while it is open. Its
 *  target is this artifact (`resource`) in its pane (`paneKind`). */
function ViewerFrameMenuItems({
	path,
	paneId,
	htmlInPane,
	handlers,
}: {
	path: string;
	paneId?: string;
	htmlInPane: boolean;
	handlers: Record<string, () => void>;
}) {
	const paneKind = usePaneStore((s) => {
		if (!paneId) return undefined;
		const leaf = findLeaf(s.root, paneId);
		return leaf?.tabs[leaf.activeTabIdx]?.kind;
	});
	const viewerFrameMenu = useEffectiveMenu('viewer-frame');
	const rows = resolveMenuItems(viewerFrameMenu, {
		target: { resource: path, paneKind },
		conditions: { 'html-in-pane': htmlInPane },
		handlers,
		// Shipped wording.
		labels: { 'copy-path': 'Copy path' },
	});
	return (
		<>
			{rows.map((row, i) =>
				row.kind === 'separator' ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: separators are unkeyed structural markers
					<DropdownMenuSeparator key={`sep-${i}`} />
				) : (
					<DropdownMenuItem
						key={row.id}
						data-action={row.dataAction}
						disabled={row.disabled}
						title={row.disabledReason}
						variant={row.danger ? 'destructive' : undefined}
						onSelect={row.run}
					>
						{row.icon}
						{row.label}
					</DropdownMenuItem>
				)
			)}
		</>
	);
}
