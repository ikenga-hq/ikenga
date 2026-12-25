import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { type ITheme, Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OS_FILE_DROP_EVENT, type OsFileDropDetail } from '@/lib/dnd/os-file-drop';
import { usePaneStore } from '@/lib/panes/pane-store';
import { fileUrlToPath, resolvePath } from '@/lib/paths/file-paths';
import { leadsAway } from '@/lib/paths/spelling';
import { isWindows } from '@/lib/platform';
import { createOscObserver, fireOscNotification } from '@/lib/terminal/osc-notify';
import { copyText } from '@/lib/clipboard';
import { isBrowserSession, isRemoteWebSession } from '@/lib/transport';
import { ptyForeground } from '@/lib/tauri-cmd';
import { readClipboardText } from '@/lib/transport/shims';
import { handleOsc52, handleTerminalCopyKey, openTerminalUrl } from './clipboard-actions';
import { explainEmptyPaste, onTerminalPasteEvent } from './paste-image';
import { useDismissMenu } from './use-dismiss-menu';
import { menuPasteBlockedHint, pasteKeyIsNative } from './paste-policy';
import { FloatingToastChip } from '@/components/ui/floating-toast-chip';
import { type KeyPeek, peekKeypress } from '@/lib/keymap/dispatcher';
import { eventMatchesCombo, strokesFromEvent } from '@/lib/keymap/platform';
import { evaluateTerminalKey, terminalKeyLabel } from './keybindings';
import { registerPathLinks } from './path-links';
import { setupSemanticPrompts, type SemanticPromptsManager } from './osc133';
import { shouldFocusTerminalOnMount } from './mount-focus';
import { Pty, type PtySpawnOpts } from './pty-bridge';
import { resyncPtySizeOnWindowFocus } from './resync-on-focus';
import { readCaptureWithOffset } from './pty-output-buffer';
import { onPutAway } from './put-away';
import { useTerminalStore } from './session-store';
import { allowAltScreenFor, attachLocalEcho, type LocalEchoHandle } from './local-echo/attach';

export interface TerminalSpec {
	cwd: string;
	cmd: string[];
	env?: Record<string, string>;
}

interface Props {
	/**
	 * Spawn-mode: provide a spec and the host will spawn its own PTY (lifecycle
	 * tied to the component). Used for one-off terminals.
	 */
	spec?: TerminalSpec | null;
	/**
	 * Attach-mode: provide an existing PTY (managed externally, e.g. by the
	 * session store) and the host will only render. The PTY survives unmount.
	 */
	pty?: Pty | null;
	onStatus?: (s: string) => void;
	onExit?: (code: number | null) => void;
	/** Called once a PTY has been created in spawn-mode. */
	onPtyId?: (id: string) => void;
	/**
	 * Force the DOM renderer instead of WebGL. Detached windows
	 * (plans/multi-window WP-08) set this: WebGL "loads" in a secondary
	 * WebKitGTK webview but renders no glyphs (only the cursor) without ever
	 * firing onContextLoss, so the auto-fallback never triggers. DOM renderer works.
	 */
	disableWebgl?: boolean;
	/**
	 * Stable identity for the underlying terminal SESSION (not the PTY —
	 * `pty.id` changes across a restart, `sessionId` doesn't). When set
	 * (together with `pty`), the host reuses a module-scope cached
	 * `Terminal` + container `<div>` across remounts instead of building a
	 * fresh xterm wired only to future bytes — see the module-scope cache
	 * below. Omit for spawn-mode / detached-window usage, where every mount
	 * legitimately owns its own terminal.
	 */
	sessionId?: string;
	/**
	 * Whether the pane hosting this terminal currently has focus. Consulted
	 * on a cache-hit remount (re-parenting a previously-cached terminal) to
	 * decide whether to steal DOM focus; a fresh terminal always focuses on
	 * creation on the desktop, and in a remote web session only when this is
	 * `true` or omitted (see `./mount-focus.ts`).
	 */
	focused?: boolean;
	/**
	 * T-2 (plans/multi-window "corruption 2 (reflow)"): opt-in, one-shot
	 * repaint nudge for a detached-window attach. Set ONLY from
	 * `detached/surfaces/terminal-surface.tsx`. A popped-out window attaches
	 * to a PTY that may already be sized to match (the replayed scrollback
	 * landed fine), which means the PTY-side resize this window's own fit()
	 * issues can be a same-size no-op — Linux's tty layer drops the SIGWINCH
	 * for an unchanged winsize, so a full-screen TUI (vim, htop, claude
	 * itself) never gets told to repaint at the new window's geometry and
	 * stays visually corrupted even though the byte stream is correct. See
	 * `scheduleAttachNudge` below for the two-step wobble that forces it.
	 */
	nudgeOnAttach?: boolean;
	/** Configurable scrollback lines (defaults to 10,000). */
	scrollback?: number;
}

const DARK_THEME: ITheme = {
	background: '#0a0a0a',
	foreground: '#e6e6e6',
	cursor: '#e6e6e6',
	cursorAccent: '#000000',
	selectionBackground: '#3a3d41',
	black: '#000000',
	red: '#cd3131',
	green: '#0dbc79',
	yellow: '#e5e510',
	blue: '#2472c8',
	magenta: '#bc3fbc',
	cyan: '#11a8cd',
	white: '#e5e5e5',
	brightBlack: '#666666',
	brightRed: '#f14c4c',
	brightGreen: '#23d18b',
	brightYellow: '#f5f543',
	brightBlue: '#3b8eea',
	brightMagenta: '#d670d6',
	brightCyan: '#29b8db',
	brightWhite: '#e5e5e5',
};

const LIGHT_THEME: ITheme = {
	background: '#ffffff',
	foreground: '#1f2328',
	cursor: '#1f2328',
	cursorAccent: '#ffffff',
	selectionBackground: '#cce0ff',
	black: '#24292f',
	red: '#cf222e',
	green: '#116329',
	yellow: '#4d2d00',
	blue: '#0969da',
	magenta: '#8250df',
	cyan: '#1b7c83',
	white: '#6e7781',
	brightBlack: '#57606a',
	brightRed: '#a40e26',
	brightGreen: '#1a7f37',
	brightYellow: '#633c01',
	brightBlue: '#218bff',
	brightMagenta: '#a475f9',
	brightCyan: '#3192aa',
	brightWhite: '#8c959f',
};

function isDarkMode(): boolean {
	if (typeof document === 'undefined') return true;
	return document.documentElement.classList.contains('dark');
}

/**
 * On Windows/Linux a plain Ctrl+<letter> (and Ctrl+\, Ctrl+[, Ctrl+]) is a
 * C0 control character the PTY relies on — ^B is tmux's prefix, ^\ is
 * SIGQUIT. When a *default* frame rule (`explorer.toggle`'s `mod+b`,
 * `pane.split-right`'s `mod+\`, both `always`) claims one while the terminal
 * has focus, the PTY keeps it, as it always has; only a rule the user bound
 * in their own personal file wins over the PTY — a project's keybindings
 * (someone else's repo, even once trusted) never take ^C / ^B / ^\ away
 * from the shell. macOS frame keys use ⌘, which never reaches the PTY.
 */
function ptyKeepsKey(e: KeyboardEvent, peek: KeyPeek, mac: boolean): boolean {
	if (mac || peek.chord || !peek.winner) return false;
	if (peek.winner.source === 'personal') return false;
	return strokesFromEvent(e).some((stroke) => /^ctrl\+([a-z]|\\|\[|\])$/.test(stroke));
}

function isMac(): boolean {
	if (typeof navigator === 'undefined') return false;
	// navigator.platform is deprecated but still works; fall back to userAgent.
	const p = navigator.platform || navigator.userAgent || '';
	return /Mac|iPhone|iPad/.test(p);
}

/**
 * Pick up theme overrides from CSS custom properties on :root if they exist.
 * Falls back to our hard-coded palette when a token is missing/empty.
 */
function readThemeFromCssVars(dark: boolean): ITheme {
	const base = dark ? DARK_THEME : LIGHT_THEME;
	if (typeof document === 'undefined') return base;
	const style = getComputedStyle(document.documentElement);
	const bg = style.getPropertyValue('--color-background').trim();
	const fg = style.getPropertyValue('--color-foreground').trim();
	return {
		...base,
		...(bg ? { background: bg } : {}),
		...(fg ? { foreground: fg, cursor: fg } : {}),
	};
}

// ---------------------------------------------------------------------------
// Module-scope xterm cache — mirrors `route-view.tsx`'s `routerCache` idiom.
//
// Keyed by terminal SESSION id (the terminal-store tab id, stable across a
// PTY restart), not by `pty.id`. Holds the live `Terminal` + its container
// `<div>` + every PTY-facing subscription so a pane-tree remount (tab
// switch/reorder/split/close — see plans/studio/17-deep-review §1) can
// re-parent the existing DOM node and resume writing instead of building a
// fresh `Terminal` wired only to future bytes (which made a live PTY look
// "restarted": scrollback + TUI screen state were discarded every remount).
//
// Per-mount concerns (key handler rebinding to this render's React state,
// theme/resize observers, the fit-retry loop) are NOT part of the cache —
// those are cheap to recreate and some (the key handler) MUST be rebound
// every mount since they close over this render's `setState`/refs.
// ---------------------------------------------------------------------------

interface SearchOptions {
	regex?: boolean;
	wholeWord?: boolean;
	caseSensitive?: boolean;
	incremental?: boolean;
	decorations?: {
		matchBackground?: string;
		matchBorder?: string;
		matchOverviewRuler: string;
		activeMatchBackground?: string;
		activeMatchBorder?: string;
		activeMatchColorOverviewRuler: string;
	};
}

interface SearchResultChangeEvent {
	resultIndex: number;
	resultCount: number;
}

interface SearchAddonLike {
	findNext: (s: string, options?: SearchOptions) => boolean;
	findPrevious: (s: string, options?: SearchOptions) => boolean;
	onDidChangeResults?: (listener: (results: SearchResultChangeEvent) => void) => {
		dispose: () => void;
	};
	clearDecorations?: () => void;
	dispose: () => void;
}

interface XTermCacheEntry {
	term: Terminal;
	container: HTMLDivElement;
	fit: FitAddon;
	webglAddon: WebglAddon | null;
	webglUsed: boolean;
	searchAddon: SearchAddonLike | null;
	pathLinksDispose: () => void;
	oscObserver: ReturnType<typeof createOscObserver>;
	/** `pty.id` currently wired to `term`. Differs from a fresh `pty.id` after
	 *  a restart (same session, new process) — triggers a listener rewire. */
	wiredPtyId: string;
	detachData: () => void;
	detachExit: () => void;
	onDataDispose: { dispose: () => void };
	onResizeDispose: { dispose: () => void };
	semanticPrompts?: SemanticPromptsManager;
	/** Predictive local echo — browser sessions only, null on the desktop. */
	localEcho: LocalEchoHandle | null;
}

const xtermCache = new Map<string, XTermCacheEntry>();

function disposeCacheEntry(entry: XTermCacheEntry): void {
	try {
		entry.detachData();
	} catch {
		/* ignore */
	}
	try {
		entry.detachExit();
	} catch {
		/* ignore */
	}
	try {
		entry.onDataDispose.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.onResizeDispose.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.searchAddon?.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.pathLinksDispose();
	} catch {
		/* ignore */
	}
	try {
		entry.semanticPrompts?.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.localEcho?.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.webglAddon?.dispose();
	} catch {
		/* ignore */
	}
	try {
		entry.term.dispose();
	} catch {
		/* xterm sometimes throws when renderer is mid-frame; safe to drop */
	}
}

function evictXtermCache(sessionId: string): void {
	const entry = xtermCache.get(sessionId);
	if (!entry) return;
	xtermCache.delete(sessionId);
	disposeCacheEntry(entry);
}

// Evict cache entries whose session the terminal store no longer tracks
// (tab removed — the session actually closed, not just a pane remount). One
// global subscription; terminal-tab churn is infrequent.
useTerminalStore.subscribe((state) => {
	const liveIds = new Set(state.tabs.map((t) => t.id));
	for (const id of Array.from(xtermCache.keys())) {
		if (!liveIds.has(id)) evictXtermCache(id);
	}
});

// Its last tab was closed and its process is over: only the record stays.
onPutAway(evictXtermCache);

// HMR: a code change to this module would otherwise leave cached `Terminal`
// instances + their PTY listeners wired against closures from the previous
// module instance (stale `status`/`exit` refs, a `term.write` target the
// next module load can't reach). Dispose the whole cache right before the
// module is replaced so the next mount rebuilds clean — mirrors the
// `import.meta.hot.accept` guard in `route-view.tsx`, using `dispose` here
// since it's this module (not an imported one) that's being swapped.
if (import.meta.hot) {
	import.meta.hot.dispose(() => {
		for (const entry of xtermCache.values()) disposeCacheEntry(entry);
		xtermCache.clear();
	});
}

/** Wire a `Terminal` to a `Pty`'s data/exit/resize streams. Used both when a
 *  cache entry is created and when an existing entry's underlying PTY
 *  identity changes (restart) and needs rewiring. */
function wirePtyToTerm(
	term: Terminal,
	pty: Pty,
	oscObserver: ReturnType<typeof createOscObserver>,
	status: (s: string) => void,
	exit: (code: number | null) => void,
	webglUsed: boolean,
	localEcho: LocalEchoHandle | null
): {
	detachData: () => void;
	detachExit: () => void;
	onDataDispose: { dispose: () => void };
	onResizeDispose: { dispose: () => void };
} {
	const dataHandler = (bytes: Uint8Array) => {
		oscObserver.feed(bytes);
		term.write(bytes);
	};
	const exitHandler = (code: number | null) => {
		// VS Code pattern: keep the terminal mounted, write an inline notice as
		// the last line so anything the process *did* emit stays visible
		// above.
		try {
			const codeStr = code === null ? '?' : String(code);
			const hint =
				code !== null && code !== 0
					? '  (check command args or whether the --resume session id is still valid)'
					: '';
			term.writeln('');
			term.writeln(`\x1b[2m[process exited with code ${codeStr}]${hint}\x1b[0m`);
		} catch {
			/* terminal may be mid-dispose */
		}
		status(`pty exited (code=${code ?? '?'})`);
		exit(code);
	};
	const detachData = pty.onData(dataHandler);
	const detachExit = pty.onExit(exitHandler);
	const onDataDispose = localEcho
		? term.onData((data) => {
				// Predict first, so the overlay paints before the write's
				// round trip. A write the server acknowledged (the RPC path)
				// is an RTT sample and the engine's cue that the server has
				// the key; one queued on the PTY socket is neither.
				const seq = localEcho.onInput(data);
				const sentAt = performance.now();
				pty
					.writeInput(data)
					.then((acked) => {
						if (acked) localEcho.ackInput(seq, performance.now() - sentAt);
					})
					.catch(console.error);
			})
		: term.onData((data) => {
				pty.write(data).catch(console.error);
			});
	if (localEcho) {
		// A different PTY (restart) is a different screen.
		localEcho.reset();
		// Full-screen apps are not predicted, except an identified claude
		// (see `allowAltScreenFor`).
		localEcho.setAltScreenProbe(() => ptyForeground(pty.id).then(allowAltScreenFor, () => false));
	}
	const xtermResizeDispose = term.onResize(({ rows, cols }) => {
		pty.resize(rows, cols).catch(console.error);
	});
	// A non-owning viewer in an unfocused window skips pty.resize (D-10), so the PTY can be left
	// at another viewer's size; correct it when this window is focused again.
	const stopFocusResync = resyncPtySizeOnWindowFocus(pty, term);
	const onResizeDispose = {
		dispose: () => {
			xtermResizeDispose.dispose();
			stopFocusResync();
		},
	};
	// Sync initial size to PTY (in case we attached/rewired at a different
	// terminal geometry than the PTY currently has).
	try {
		pty.resize(term.rows, term.cols).catch(() => {});
	} catch {
		/* ignore */
	}
	status(`pty ${pty.id.slice(0, 8)} ${pty.label} (${webglUsed ? 'webgl' : 'dom'})`);
	return { detachData, detachExit, onDataDispose, onResizeDispose };
}

/** Quote a filesystem path for a POSIX shell: wrap in single quotes and
 *  escape any embedded single quote as `'\''`. Dropping a path with a space
 *  into a shell is useless unquoted. */
function shellQuote(path: string): string {
	return `'${path.replace(/'/g, `'\\''`)}'`;
}

export function XTermHost({
	spec,
	pty,
	onStatus,
	onExit,
	onPtyId,
	disableWebgl,
	sessionId,
	focused,
	nudgeOnAttach,
	scrollback,
}: Props) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchTerm, setSearchTerm] = useState('');
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [wholeWord, setWholeWord] = useState(false);
	const [useRegex, setUseRegex] = useState(false);
	const [searchResult, setSearchResult] = useState<SearchResultChangeEvent | null>(null);
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const [spawnedMode, setSpawnedMode] = useState<'persistent' | 'ephemeral' | null>(null);
	const terminalMode = pty?.mode ?? spawnedMode;

	// Stash callbacks in refs so the spawn effect doesn't re-fire on each render.
	const onStatusRef = useRef(onStatus);
	const onExitRef = useRef(onExit);
	const onPtyIdRef = useRef(onPtyId);
	const focusedRef = useRef(focused);
	onStatusRef.current = onStatus;
	onExitRef.current = onExit;
	onPtyIdRef.current = onPtyId;
	focusedRef.current = focused;
	const status = (s: string) => onStatusRef.current?.(s);
	const exit = (code: number | null) => onExitRef.current?.(code);

	// Hold the search addon ref so the inline search input can drive it.
	const searchAddonRef = useRef<SearchAddonLike | null>(null);
	const termRef = useRef<Terminal | null>(null);
	const semanticPromptsRef = useRef<SemanticPromptsManager | null>(null);
	// Whichever PTY is currently live — the `pty` prop (attach mode) or the
	// internally-spawned one (spec mode). The drop handler writes the dropped
	// file's path here.
	const livePtyRef = useRef<Pty | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: mount effect
	useEffect(() => {
		// We must have either a spec (spawn) or a pty (attach) to render.
		if (!spec && !pty) return;
		if (!containerRef.current) return;

		const mountEl = containerRef.current;
		let cancelled = false;
		let disposed = false;
		const pendingRafs = new Set<number>();
		const pendingTimeouts = new Set<ReturnType<typeof setTimeout>>();
		// T-2: fires at most once per mount, off the first fit() that succeeds.
		let attachNudged = false;
		// T-2: set between the nudge's two steps. Run by the rAF normally, or
		// synchronously by the unmount cleanup if we tear down mid-wobble.
		let pendingNudgeRestore: (() => void) | null = null;

		// Only attach-mode mounts with a stable session id participate in the
		// module-scope cache. Spawn-mode (one-off terminals) and detached
		// windows (no `sessionId` passed) always get a fresh terminal, exactly
		// as before.
		const cacheable = Boolean(sessionId && pty);
		const cachedEntry = cacheable ? xtermCache.get(sessionId as string) : undefined;

		// Fit-retry loop shared by both the cache-hit and cache-miss paths —
		// re-declared per mount since it references this mount's `disposed`/
		// `pendingRafs` (created above) and the resolved `term`/`fit` below.
		let term: Terminal;
		let fit: FitAddon;
		let container: HTMLDivElement;

		// T-2 (SIGWINCH-on-attach): a two-step resize wobble, run once against
		// `pty` directly after the terminal's first real fit(). This is NOT
		// defensive padding — it is the only thing that makes a full-screen TUI
		// (vim, htop, claude) repaint at the popped-out window's actual size.
		//
		// Why it's needed: the Linux tty layer's `tty_do_resize` memcmps the
		// incoming winsize against the current one and silently drops the
		// SIGWINCH when they're equal (`portable-pty`'s `master.resize()` issues
		// TIOCSWINSZ unconditionally — nothing upstream of the kernel coalesces
		// same-size resizes, the kernel itself does). If this window's fitted
		// size happens to match whatever size the PTY was already at, a plain
		// `pty.resize(rows, cols)` is a no-op from the child process's point of
		// view and the TUI never learns the window changed.
		//
		// Why two DIFFERENT sizes: resizing to (rows, cols-1) then, next frame,
		// back to (rows, cols) guarantees the second call is never a repeat of
		// the PTY's current winsize, so the kernel can't drop it.
		//
		// Why `pty.resize` and never `term.resize`: xterm's own `Terminal.
		// resize()` early-returns when rows/cols are unchanged and would never
		// fire `onResize` for the wobble-back step — routing through it would
		// silently produce zero SIGWINCHes. Only the child process should ever
		// see the wobble; the local grid must not flicker, so we call the PTY
		// bridge directly and never touch `term`'s own size.
		const scheduleAttachNudge = () => {
			if (attachNudged || !pty) return;
			attachNudged = true;
			const rows = term.rows;
			// Both steps must survive Rust's `rows.max(1)` / `cols.max(1)` clamp
			// as DIFFERENT values, so normalise to the post-clamp floor first.
			// Taking the raw `term.cols` here would degenerate at cols===0 —
			// wobble 1, restore 0→clamped-to-1 — leaving both steps identical
			// and the kernel dropping the SIGWINCH, i.e. exactly the silent
			// no-op this whole function exists to prevent.
			const cols = Math.max(1, term.cols);
			// At cols<=1 (a fresh detached webview can measure ~1 column before
			// fonts/layout settle — see terminal-surface.tsx) wobble UP instead
			// of down, or both steps would clamp to the same size in Rust.
			const wobbleCols = cols <= 1 ? cols + 1 : cols - 1;
			pty.resize(rows, wobbleCols).catch(() => {});
			// Step 1 has now shrunk a PTY that is SHARED with the origin pane and
			// outlives this window. The restore below MUST still happen if we
			// unmount in the ~16ms before the frame lands: the unmount cleanup
			// cancels every pending rAF, so relying on the rAF alone would strand
			// the shared PTY at `wobbleCols` permanently — the origin pane
			// remounts but only re-emits a resize when its own container geometry
			// changes, so nothing would ever put it back. Park the restore where
			// the cleanup can run it synchronously, and null it out once done so
			// it can never fire twice.
			pendingNudgeRestore = () => {
				pendingNudgeRestore = null;
				pty.resize(rows, cols).catch(() => {});
			};
			const id = requestAnimationFrame(() => {
				pendingRafs.delete(id);
				pendingNudgeRestore?.();
			});
			pendingRafs.add(id);
		};

		const queueFit = (attempt = 0) => {
			const id = requestAnimationFrame(() => {
				pendingRafs.delete(id);
				if (disposed) return;
				if (!term.element || !term.element.isConnected) return;
				try {
					fit.fit();
					if (nudgeOnAttach) scheduleAttachNudge();
				} catch {
					// Renderer not ready. Back off and retry: 16ms, 32ms, 64ms,
					// 128ms, 256ms — covers the WebGL init window on slow
					// machines without busy-looping. Give up after 5 tries;
					// ResizeObserver will still catch any later container-size
					// change.
					if (attempt >= 5) return;
					const delay = 16 << attempt;
					const t = setTimeout(() => {
						pendingTimeouts.delete(t);
						if (disposed) return;
						queueFit(attempt + 1);
					}, delay);
					pendingTimeouts.add(t);
				}
			});
			pendingRafs.add(id);
		};

		// Non-cached teardown state (spawn-mode ownedPty, and everything a
		// fresh non-cached mount creates that must be fully disposed on
		// unmount rather than handed to the cache).
		let ownedPty: Pty | null = null;
		let webglAddon: WebglAddon | null = null;
		let webglUsed = false;
		let disposeSearch: (() => void) | null = null;
		let pathLinksDisposeFn: (() => void) | null = null;
		let detachData: (() => void) | null = null;
		let detachExit: (() => void) | null = null;
		let onDataDispose: { dispose: () => void } | null = null;
		let onResizeDispose: { dispose: () => void } | null = null;
		let oscObserver: ReturnType<typeof createOscObserver>;
		let localEcho: LocalEchoHandle | null = null;

		if (cachedEntry) {
			// --- CACHE HIT: reuse the existing Terminal + container. ---
			term = cachedEntry.term;
			fit = cachedEntry.fit;
			container = cachedEntry.container;
			webglAddon = cachedEntry.webglAddon;
			webglUsed = cachedEntry.webglUsed;
			oscObserver = cachedEntry.oscObserver;
			localEcho = cachedEntry.localEcho;

			termRef.current = term;
			semanticPromptsRef.current = cachedEntry.semanticPrompts ?? null;
			searchAddonRef.current = cachedEntry.searchAddon;
			// The file-drop handler writes to `livePtyRef`. On a cache hit the
			// spawn/attach wiring below is skipped, so set it here too —
			// otherwise a terminal that has been remounted (tab switch, pane
			// move: the common case) has a null ref and silently drops the path.
			if (pty) livePtyRef.current = pty;

			if (container.parentElement !== mountEl) {
				mountEl.appendChild(container);
			}

			// The underlying PTY changed identity since this entry was cached
			// (a restart minted a new process for the same session) — detach
			// the old listeners and rewire against the current one exactly
			// once, rather than leaving the terminal driving a dead PTY or
			// double-attaching to the new one.
			if (pty && cachedEntry.wiredPtyId !== pty.id) {
				cachedEntry.detachData();
				cachedEntry.detachExit();
				cachedEntry.onDataDispose.dispose();
				cachedEntry.onResizeDispose.dispose();
				const wired = wirePtyToTerm(term, pty, oscObserver, status, exit, webglUsed, localEcho);
				cachedEntry.wiredPtyId = pty.id;
				cachedEntry.detachData = wired.detachData;
				cachedEntry.detachExit = wired.detachExit;
				cachedEntry.onDataDispose = wired.onDataDispose;
				cachedEntry.onResizeDispose = wired.onResizeDispose;
			}
		} else {
			// --- CACHE MISS (or non-cacheable spec/detached mode): build fresh. ---
			const dark = isDarkMode();
			term = new Terminal({
				fontFamily:
					'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
				fontSize: 13,
				lineHeight: 1.2,
				cursorBlink: true,
				cursorStyle: 'block',
				scrollback: scrollback ?? 10_000,
				allowProposedApi: true,
				theme: readThemeFromCssVars(dark),
				macOptionIsMeta: true,
				convertEol: false,
				// Every local PTY on Windows is ConPTY, which repaints rows with
				// explicit CRLFs — and xterm clears `isWrapped` on every explicit
				// line feed. So a URL or path that soft-wrapped (e.g. claude's
				// /login link) lost its continuation flag, and both WebLinksAddon
				// and path-links.ts only linkified it when it fit on one row. This
				// turns on xterm's ConPTY heuristic: a row whose last cell is
				// non-blank is treated as wrapping into the next. (Deprecated alias
				// of `windowsPty`, used because the non-deprecated form only enables
				// the heuristic for builds < 21376, which this Windows 11 isn't —
				// yet the CRLF repaints still happen.) Side effect: no reflow on
				// resize, which ConPTY redraws itself anyway.
				windowsMode: isWindows,
				linkHandler: {
					activate: (_e: MouseEvent, text: string) => {
						if (/^[a-z]+:\/\//i.test(text) && !text.startsWith('file://')) {
							openTerminalUrl(text);
							return;
						}
						let filePath = text;
						let line: number | undefined;
						let col: number | undefined;
						filePath = fileUrlToPath(filePath);
						const hashMatch = filePath.match(/#L?(\d+)(?::(?:C|col)?(\d+))?$/i);
						if (hashMatch) {
							line = parseInt(hashMatch[1], 10);
							if (hashMatch[2]) col = parseInt(hashMatch[2], 10);
							filePath = filePath.slice(0, filePath.length - hashMatch[0].length);
						} else {
							const colonMatch = filePath.match(/:(\d+)(?::(\d+))?$/);
							if (colonMatch) {
								line = parseInt(colonMatch[1], 10);
								if (colonMatch[2]) col = parseInt(colonMatch[2], 10);
								filePath = filePath.slice(0, filePath.length - colonMatch[0].length);
							}
						}
						const effectiveCwd = livePtyRef.current?.cwd ?? spec?.cwd;
						const resolved = resolvePath(filePath, effectiveCwd);
						const store = usePaneStore.getState();
						store.addTabBackground(store.focusedId, {
							kind: 'artifact',
							path: resolved,
							line,
							col,
						});
					},
				},
			});
			termRef.current = term;

			fit = new FitAddon();
			const links = new WebLinksAddon((_e, url) => openTerminalUrl(url));
			const unicode11 = new Unicode11Addon();
			term.loadAddon(fit);
			term.loadAddon(links);
			term.loadAddon(unicode11);
			term.unicode.activeVersion = '11';

			// File-path links (WebLinksAddon only handles URLs). Clicking a
			// path-shaped token opens it in the artifact viewer. Relative paths
			// resolve against the live PTY / foreground cwd; absolute / ~ paths ignore it
			// (works in attach-mode too, where no cwd is known). On Linux, evaluates
			// live CWD via /proc/<tpgid>/cwd; on macOS falls back to spawnCwd (G-03).
			const pathLinks = registerPathLinks(term, async () => {
				if (livePtyRef.current) {
					const fgCwd = await livePtyRef.current.getForegroundCwd();
					if (fgCwd) return fgCwd;
				}
				return livePtyRef.current?.cwd ?? spec?.cwd;
			});
			pathLinksDisposeFn = () => pathLinks.dispose();

			// Where the terminal says it is now. Anything printed in it can say so, and the
			// host is asked for files there, on hover and at the tab's next start.
			const tellCwd = (path: string) => {
				const away = leadsAway(path, spec?.cwd ?? pty?.cwd ?? '');
				// Not known any more: names in it aren't those of the folder before.
				livePtyRef.current?.setCwd(away ? '' : path);
				if (!away && sessionId) useTerminalStore.getState().updateCwd?.(sessionId, path);
			};

			// OSC 7: Current Working Directory notification emitted by shells (T-10)
			// (e.g. `\x1b]7;file://hostname/path\x1b\\` or `\x1b]7;/path\x1b\\`).
			term.parser.registerOscHandler(7, (data) => {
				try {
					const path = fileUrlToPath(data);
					if (path) tellCwd(path);
				} catch {
					/* ignore malformed OSC 7 */
				}
				return true;
			});

			// OSC 52: clipboard write from the app inside the PTY
			// (`\x1b]52;c;<base64>\x07`). This is how TUIs that own the mouse —
			// the claude CLI among them — put their own selection on the system
			// clipboard. Read queries (`?`) are ignored: letting a PTY program
			// read the clipboard is an exfiltration vector.
			term.parser.registerOscHandler(52, (data) => {
				handleOsc52(data);
				return true;
			});

			// OSC 133: FinalTerm / FTCS Semantic Prompts & Command Boundaries (WP-08 / T-10)
			const semanticPrompts = setupSemanticPrompts(term, {
				onCwd: tellCwd,
			});
			semanticPromptsRef.current = semanticPrompts;

			// Search addon — lazy import to keep initial bundle slim.
			(async () => {
				try {
					const mod = await import('@xterm/addon-search');
					if (cancelled) return;
					const search = new mod.SearchAddon();
					term.loadAddon(search);
					let resultsDispose: (() => void) | null = null;
					if (search.onDidChangeResults) {
						const sub = search.onDidChangeResults((e: SearchResultChangeEvent) => {
							setSearchResult(e);
						});
						resultsDispose = () => sub.dispose();
					}
					const searchLike: SearchAddonLike = {
						findNext: (s, opts) => search.findNext(s, opts),
						findPrevious: (s, opts) => search.findPrevious(s, opts),
						onDidChangeResults: search.onDidChangeResults
							? (l) => search.onDidChangeResults(l)
							: undefined,
						clearDecorations: () => search.clearDecorations(),
						dispose: () => {
							resultsDispose?.();
							search.dispose();
						},
					};
					searchAddonRef.current = searchLike;
					disposeSearch = () => {
						resultsDispose?.();
						search.dispose();
					};
					const entry = cacheable ? xtermCache.get(sessionId as string) : undefined;
					if (entry) entry.searchAddon = searchLike;
				} catch (err) {
					console.warn('[xterm] search addon failed to load', err);
				}
			})();

			// Cacheable (attach-mode + sessionId) mounts open into a nested div
			// so it can be re-parented on a later remount; non-cacheable mounts
			// (spec-mode, detached windows) open straight into the ref'd host
			// div, matching the pre-cache behavior exactly.
			if (cacheable) {
				container = document.createElement('div');
				container.style.width = '100%';
				container.style.height = '100%';
				mountEl.appendChild(container);
			} else {
				container = mountEl;
			}
			term.open(container);
			term.textarea?.setAttribute('aria-label', 'Terminal');
			term.element?.setAttribute('aria-label', 'Terminal');

			if (disableWebgl) {
				status('dom renderer (webgl disabled)');
			} else {
				try {
					webglAddon = new WebglAddon();
					webglAddon.onContextLoss(() => {
						webglAddon?.dispose();
						webglAddon = null;
						status('webgl context lost — fell back to dom renderer');
						const entry = cacheable ? xtermCache.get(sessionId as string) : undefined;
						if (entry) entry.webglAddon = null;
					});
					term.loadAddon(webglAddon);
					webglUsed = true;
				} catch (err) {
					console.warn('[xterm] webgl addon failed, using dom fallback', err);
					status('webgl unavailable — dom renderer');
				}
			}

			oscObserver = createOscObserver({ onNotify: (n) => void fireOscNotification(n) });

			// Predictive local echo, browser only: the desktop's PTY is local,
			// so it has nothing to hide and is left exactly as it was. Attached
			// after `setupSemanticPrompts` on purpose — xterm runs the newest
			// OSC handler first, and ours passes OSC 133 on to that one.
			if (isBrowserSession()) {
				try {
					localEcho = attachLocalEcho(term);
				} catch (err) {
					console.warn('[xterm] local echo unavailable', err);
				}
			}

			// Ring-replay fallback: attaching to a session whose PTY has been
			// alive without a cached xterm listening (cache was evicted, or
			// this is the first reclaim after a pop-out) — replay whatever the
			// per-session capture ring (pty-output-buffer.ts, wired once at
			// spawn in single-terminal.tsx) still holds before wiring the live
			// stream, so scrollback survives the gap. Mirrors the detached-
			// window `Pty.attach` scrollback replay (pty-bridge.ts), including
			// its offset reconciliation: the ring snapshot is tagged with an
			// absolute stream offset, and `primeExternalSnapshot` drops any
			// buffered/live bytes at or below that offset so the seam is not
			// double-painted. Must run before `wirePtyToTerm` attaches the live
			// `onData` subscriber (so a buffered replay is trimmed first).
			if (cacheable && sessionId && pty) {
				const snap = readCaptureWithOffset(sessionId);
				if (snap && snap.data.length > 0) {
					try {
						term.write(snap.data);
					} catch {
						/* ignore */
					}
					pty.primeExternalSnapshot(snap.endOffset);
				}
			}

			if (pty) {
				livePtyRef.current = pty;
				const wired = wirePtyToTerm(term, pty, oscObserver, status, exit, webglUsed, localEcho);
				detachData = wired.detachData;
				detachExit = wired.detachExit;
				onDataDispose = wired.onDataDispose;
				onResizeDispose = wired.onResizeDispose;

				if (cacheable && sessionId) {
					xtermCache.set(sessionId, {
						term,
						container,
						fit,
						webglAddon,
						webglUsed,
						searchAddon: searchAddonRef.current,
						// Non-null: `pathLinksDisposeFn` is always assigned earlier
						// in this same (cache-miss) branch, before any code path
						// that can reach here.
						pathLinksDispose: pathLinksDisposeFn as () => void,
						oscObserver,
						wiredPtyId: pty.id,
						detachData,
						detachExit,
						onDataDispose,
						onResizeDispose,
						semanticPrompts,
						localEcho,
					});
				}
			}
		}

		// --- Per-mount rebindings (always run, cache hit or miss). ---

		// Copy/paste + interrupt key handling. `attachCustomKeyEventHandler`
		// replaces any previously-registered handler wholesale, so re-running
		// this every mount is required (not a double-attach) — it rebinds the
		// closure to THIS mount's `setSearchOpen`/`searchInputRef`, which a
		// cache-hit reparent would otherwise leave pointed at a dead instance.
		term.attachCustomKeyEventHandler((e) => {
			if (e.type !== 'keydown') return true;
			const mac = isMac();

			// The terminal's own keys are the hosted `terminal.*` registry
			// commands (G-ACTIONS §4.6, WP-54): their keys come from the
			// effective keymap (rebindable in `keybindings.json`), and this
			// hook — their owner — fires them.
			const action = evaluateTerminalKey(e, { mac });
			if (action === 'copy') {
				// On Mac with Cmd+C and no selection, falls through to the PTY (SIGINT).
				return handleTerminalCopyKey(e, { selection: term.getSelection(), mac });
			}

			// Paste goes through the Tauri clipboard plugin, not
			// `navigator.clipboard.readText()` — WebView2 gates the latter behind
			// a per-origin "wants to see text copied to the clipboard" prompt,
			// and a dismissed prompt made paste fail silently.
			const pasteNow = () => {
				readClipboardText()
					.then((t) => {
						if (t) term.paste(t);
						else void explainEmptyPaste();
					})
					.catch(() => {});
			};
			// In a browser, let the key do the browser's own paste: xterm handles
			// the native `paste` event on its textarea, which needs no clipboard
			// permission. Reading the clipboard ourselves (`navigator.clipboard`)
			// needs a permission grant, isn't supported in Firefox, and failed
			// silently — so Ctrl+V / Ctrl+Shift+V did nothing on a remote server.
			// Returning false (without preventDefault) stops xterm sending ^V.
			if (action === 'paste') {
				if (pasteKeyIsNative()) return false;
				e.preventDefault();
				pasteNow();
				return false;
			}

			// Windows/Linux conveniences on top of the Ctrl+Shift defaults,
			// matching Windows Terminal: plain Ctrl+C copies only when there is a
			// selection (otherwise it stays SIGINT), and plain Ctrl+V pastes.
			// Widget-local PTY conventions, not registry commands: they depend on
			// the selection and on what the PTY would otherwise receive.
			if (!mac && eventMatchesCombo(e, 'ctrl+c', false) && term.hasSelection()) {
				void copyText(term.getSelection());
				term.clearSelection();
				return false;
			}
			if (!mac && eventMatchesCombo(e, 'ctrl+v', false)) {
				if (pasteKeyIsNative()) return false;
				e.preventDefault();
				pasteNow();
				return false;
			}

			if (action === 'find') {
				// The terminal owns its own keys (find, clear, select all, the
				// prompt jumps): stop the browser default so a native menu
				// accelerator on the same key (macOS ⌘K → the palette) doesn't
				// also fire. DEC-58's dedupe is per command, so it can't catch
				// two different commands.
				e.preventDefault();
				setSearchOpen(true);
				setTimeout(() => searchInputRef.current?.focus(), 0);
				return false;
			}

			if (action === 'clear') {
				e.preventDefault();
				term.clear();
				return false;
			}

			if (action === 'selectAll') {
				e.preventDefault();
				term.selectAll();
				return false;
			}

			if (action === 'jumpToPrevPrompt') {
				e.preventDefault();
				semanticPromptsRef.current?.jumpToPrevPrompt();
				return false;
			}

			if (action === 'jumpToNextPrompt') {
				e.preventDefault();
				semanticPromptsRef.current?.jumpToNextPrompt();
				return false;
			}

			// Frame keys belong to the one key dispatcher (WP-54). xterm runs
			// this handler on its own textarea, *before* the window listener,
			// and a key xterm consumes is encoded for the PTY and stopped there.
			// So when the dispatcher claims this key — a frame command whose
			// `when` holds inside the terminal (zoom, ⌘B, Alt+1…6, …) or a chord
			// stroke — xterm skips it (`return false`) and the event bubbles to
			// the window, where the dispatcher fires it. This replaces the old
			// zoom-only special case with the registry's answer.
			const peek = peekKeypress(e);
			if (peek.claimed && !ptyKeepsKey(e, peek, mac)) return false;

			// Shift+Enter — soft newline instead of submit.
			//
			// xterm sends CR (\r, 0x0d) for Enter. A bare terminal has no way to
			// distinguish Shift+Enter, so it sends CR for that too and the app
			// submits — which is why multi-line input in the claude CLI (and
			// other TUIs that accept it) doesn't work in an unconfigured
			// terminal. Sending LF (\n, 0x0a) here gives the app a second,
			// distinguishable key: readline-style consumers treat it as a
			// literal newline in the buffer rather than end-of-input. This is
			// the same distinction `/terminal-setup` configures in iTerm2 and
			// VS Code. Widget-local (a PTY encoding, not a command).
			//
			// `term.input()` (not `pty.write()`) so this routes through the
			// terminal's own onData path — that keeps it correct on the
			// cache-hit remount, where the enclosing closure's `pty` may be a
			// stale handle from a previous mount.
			// `preventDefault()` is load-bearing and NOT implied by `return
			// false`: returning false only tells xterm to skip its own
			// processing — it leaves the browser's default action intact, so
			// the keystroke still reached the textarea and xterm sent CR right
			// behind our LF. The visible symptom was a newline appearing and
			// the app submitting a frame later. Suppress the default so LF is
			// the only thing that reaches the PTY.
			if (eventMatchesCombo(e, 'shift+enter', mac)) {
				e.preventDefault();
				term.input('\n');
				return false;
			}

			// Plain Ctrl+C on linux still goes to PTY (xterm default — SIGINT).
			return true;
		});

		// Theme sync — observe <html class="dark"> changes and CSS-var
		// updates. Recreated every mount (cheap, idempotent) rather than
		// cached, so it always reflects the live component tree.
		const themeObserver = new MutationObserver(() => {
			if (disposed) return;
			try {
				term.options.theme = readThemeFromCssVars(isDarkMode());
			} catch {
				/* ignore */
			}
		});
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['class', 'style', 'data-theme'],
		});

		// Defer fit() until after the renderer's first paint (see queueFit's
		// backoff comment above) — matters just as much on a cache-hit
		// re-parent, since the container just moved to a new DOM position.
		queueFit();

		let resizeObserver: ResizeObserver | null = new ResizeObserver(() => {
			if (disposed) return;
			queueFit();
		});
		resizeObserver.observe(container);

		// DOM focus here moves PANE focus too (pane.tsx `onFocusCapture`), so
		// the rule lives in `shouldFocusTerminalOnMount`: a re-parent only
		// when the hosting pane is focused; a fresh attach always on desktop,
		// and in a browser tab only when its pane is the focused one — a
		// restored layout mounts every live terminal at once and must not
		// pull focus (and the address bar) off the saved / deep-linked pane.
		const remoteWeb = isRemoteWebSession();
		if (
			(cachedEntry || pty) &&
			shouldFocusTerminalOnMount({
				reparent: !!cachedEntry,
				hostFocused: focusedRef.current,
				remoteWeb,
			})
		) {
			term.focus();
		}

		// Spawn-mode (non-cacheable) lifecycle: create a new PTY tied to this
		// component. Runs after the synchronous setup above so `queueFit` /
		// `resizeObserver` / focus logic is shared; spawn-mode never hits the
		// cache (`cacheable` is false whenever `spec` is used instead of `pty`).
		if (!pty && spec) {
			(async () => {
				try {
					const opts: PtySpawnOpts = {
						cwd: spec.cwd,
						cmd: spec.cmd,
						env: spec.env,
						rows: term.rows,
						cols: term.cols,
						label: spec.cmd.join(' '),
					};
					const p = await Pty.spawn(opts);
					if (cancelled) {
						await p.dispose().catch(() => {});
						return;
					}
					setSpawnedMode(p.mode);
					ownedPty = p;
					livePtyRef.current = p;
					onPtyIdRef.current?.(p.id);
					const wired = wirePtyToTerm(term, p, oscObserver, status, exit, webglUsed, localEcho);
					detachData = wired.detachData;
					detachExit = wired.detachExit;
					onDataDispose = wired.onDataDispose;
					onResizeDispose = wired.onResizeDispose;
					if (
						shouldFocusTerminalOnMount({
							reparent: false,
							hostFocused: focusedRef.current,
							remoteWeb,
						})
					) {
						term.focus();
					}
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					term.write(`\r\n[spawn failed] ${msg}\r\n`);
					status(`spawn failed: ${msg}`);
				}
			})();
		}

		return () => {
			cancelled = true;
			disposed = true;
			livePtyRef.current = null;
			// Cancel any in-flight rAFs + retry timeouts so they can't run fit()
			// after dispose.
			for (const id of pendingRafs) cancelAnimationFrame(id);
			pendingRafs.clear();
			// T-2: if we tore down mid-wobble, the rAF that would have restored
			// the shared PTY's real width was just cancelled above. Run it here
			// instead — otherwise the PTY stays one column narrow for the rest of
			// its life. Safe after dispose: `Pty.resize` no-ops once the PTY
			// itself is disposed/exited.
			pendingNudgeRestore?.();
			for (const t of pendingTimeouts) clearTimeout(t);
			pendingTimeouts.clear();
			themeObserver.disconnect();
			resizeObserver?.disconnect();
			resizeObserver = null;

			if (cacheable) {
				// Cached path: the terminal, its addons, and its PTY listeners
				// are owned by the module-scope cache now, not this mount.
				// Deliberately do NOT dispose them here — that's what made
				// every remount look like a restart. Eviction happens via the
				// terminal-store subscription (session actually closed) or the
				// HMR guard above, not on a plain unmount.
				return;
			}

			// Non-cached path (spec-mode / detached-window attach): tear
			// everything down exactly as before.
			onDataDispose?.dispose();
			onResizeDispose?.dispose();
			detachData?.();
			detachExit?.();
			disposeSearch?.();
			pathLinksDisposeFn?.();
			semanticPromptsRef.current?.dispose();
			semanticPromptsRef.current = null;
			localEcho?.dispose();
			// Only kill the PTY if we own it (spawn-mode). In attach-mode the
			// session-store (or detached-window caller) owns the lifecycle.
			if (ownedPty) {
				ownedPty.dispose().catch(() => {});
			}
			// Null the ref BEFORE disposing so any late callback bails on the
			// null check rather than touching a half-torn-down renderer.
			termRef.current = null;
			try {
				webglAddon?.dispose();
			} catch {
				/* ignore */
			}
			try {
				term.dispose();
			} catch {
				/* xterm sometimes throws when renderer is mid-frame; safe to drop */
			}
		};
		// Re-fire when the underlying source changes. Callbacks live in refs;
		// `focused` is read via `focusedRef` so a pane-focus flip alone
		// doesn't tear down and re-run this whole mount effect.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [spec, pty, sessionId]);

	const getSearchOptions = (optOverrides?: {
		caseSensitive?: boolean;
		wholeWord?: boolean;
		regex?: boolean;
	}): SearchOptions => ({
		caseSensitive: optOverrides?.caseSensitive ?? caseSensitive,
		wholeWord: optOverrides?.wholeWord ?? wholeWord,
		regex: optOverrides?.regex ?? useRegex,
		incremental: true,
		decorations: {
			matchBackground: isDarkMode() ? '#515c6a' : '#fed7aa',
			matchOverviewRuler: '#f59e0b',
			activeMatchBackground: isDarkMode() ? '#3b82f6' : '#60a5fa',
			activeMatchColorOverviewRuler: '#2563eb',
		},
	});

	function runSearch(
		direction: 'next' | 'prev',
		termOverride?: string,
		optOverrides?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }
	) {
		const addon = searchAddonRef.current;
		const term = termOverride ?? searchTerm;
		if (!addon || !term) {
			setSearchResult(null);
			return;
		}
		const opts = getSearchOptions(optOverrides);
		if (direction === 'next') addon.findNext(term, opts);
		else addon.findPrevious(term, opts);
	}

	// Drop a file onto the terminal → insert its shell-quoted path (trailing
	// space, no newline, so the user reviews before running).
	//
	// The path comes from the native OS drag-drop handler, re-dispatched to the
	// element under the cursor as `OS_FILE_DROP_EVENT` by the global router
	// (src/lib/dnd/os-file-drop.ts). We can't read it from an HTML5 drop:
	// WebKitGTK blanks `dataTransfer` for security when the native handler is on,
	// and the native handler is what carries the real path. Inserting the path
	// needs no file read, so this works for any file regardless of the fs
	// allowlist. On macOS (native handler disabled) this event never fires and
	// terminal path-drop is unavailable — documented in lib.rs.
	//
	// MUST stay above the `!spec && !pty` early return below: a hook after a
	// conditional return changes the hook count between renders, and React
	// throws "rendered more hooks than during the previous render" the first
	// time a pane flips between having a terminal and not.
	useEffect(() => {
		const el = wrapperRef.current;
		if (!el) return;
		const onPaths = (e: Event) => {
			const detail = (e as CustomEvent<OsFileDropDetail>).detail;
			if (!detail?.paths?.length) return;
			e.stopPropagation();
			const pty = livePtyRef.current;
			if (!pty) return;
			pty.write(`${detail.paths.map(shellQuote).join(' ')} `).catch(console.error);
			termRef.current?.focus();
		};
		el.addEventListener(OS_FILE_DROP_EVENT, onPaths);
		return () => el.removeEventListener(OS_FILE_DROP_EVENT, onPaths);
	}, []);

	// An image pasted with no text does nothing in a browser (the terminal only
	// takes text, and there is no upload yet): say so instead of staying silent.
	// Capture phase so it runs before xterm's own textarea paste handler.
	useEffect(() => {
		const el = wrapperRef.current;
		if (!el) return;
		el.addEventListener('paste', onTerminalPasteEvent, true);
		return () => el.removeEventListener('paste', onTerminalPasteEvent, true);
	}, []);

	const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
	// Shown when a browser refuses a menu-driven clipboard read.
	const [pasteHint, setPasteHint] = useState<string | null>(null);

	const closeContextMenu = useCallback(() => setContextMenu(null), []);
	useDismissMenu(contextMenu !== null, closeContextMenu);

	const handleContextMenu = (e: React.MouseEvent) => {
		e.preventDefault();
		setContextMenu({ x: e.clientX, y: e.clientY });
	};

	if (!spec && !pty) {
		return <div className="empty">No PTY. Spawn one above.</div>;
	}

	return (
		<div
			ref={wrapperRef}
			data-terminal-session={sessionId}
			onContextMenu={handleContextMenu}
			style={{
				position: 'relative',
				width: '100%',
				height: '100%',
				display: 'flex',
				flexDirection: 'column',
			}}
		>
			{pasteHint && (
				<FloatingToastChip
					anchor="pane-corner"
					variant="info"
					label={pasteHint}
					ttlMs={5000}
					onDismiss={() => setPasteHint(null)}
				/>
			)}
			{/* In the page: a pane keeps what floats in it to itself. */}
			{contextMenu && createPortal(
				<div
					role="menu"
					aria-label="Terminal Context Menu"
					style={{
						position: 'fixed',
						top: contextMenu.y,
						left: contextMenu.x,
						zIndex: 9999,
						minWidth: 160,
						padding: '4px',
						background: 'var(--color-card)',
						border: '1px solid var(--color-border)',
						borderRadius: 6,
						boxShadow: '0 6px 20px rgba(0,0,0,0.4)',
						fontSize: 12,
						color: 'var(--color-card-foreground)',
						display: 'flex',
						flexDirection: 'column',
						gap: 2,
					}}
					onClick={(e) => e.stopPropagation()}
				>
					<button
						type="button"
						disabled={!termRef.current?.hasSelection()}
						onClick={() => {
							const sel = termRef.current?.getSelection();
							if (sel) void copyText(sel);
							setContextMenu(null);
						}}
						style={{
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							padding: '5px 8px',
							border: 'none',
							borderRadius: 4,
							background: 'transparent',
							color: termRef.current?.hasSelection() ? 'inherit' : 'rgba(127,127,127,0.5)',
							cursor: termRef.current?.hasSelection() ? 'pointer' : 'default',
							textAlign: 'left',
						}}
					>
						<span>Copy</span>
						<span style={{ fontSize: 10, opacity: 0.6 }}>{terminalKeyLabel('copy')}</span>
					</button>
					<button
						type="button"
						onClick={() => {
							// term.paste keeps bracketed-paste mode (a multi-line paste
							// doesn't run line by line), unlike a raw PTY write.
							readClipboardText()
								.then((t) => {
									if (t) termRef.current?.paste(t);
									else void explainEmptyPaste();
									termRef.current?.focus();
								})
								.catch(() => {
									setPasteHint(menuPasteBlockedHint());
									termRef.current?.focus();
								});
							setContextMenu(null);
						}}
						style={{
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							padding: '5px 8px',
							border: 'none',
							borderRadius: 4,
							background: 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							textAlign: 'left',
						}}
					>
						<span>Paste</span>
						<span style={{ fontSize: 10, opacity: 0.6 }}>{terminalKeyLabel('paste')}</span>
					</button>
					<button
						type="button"
						onClick={() => {
							termRef.current?.selectAll();
							setContextMenu(null);
						}}
						style={{
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							padding: '5px 8px',
							border: 'none',
							borderRadius: 4,
							background: 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							textAlign: 'left',
						}}
					>
						<span>Select All</span>
						<span style={{ fontSize: 10, opacity: 0.6 }}>{terminalKeyLabel('selectAll')}</span>
					</button>
					<div style={{ height: 1, background: 'rgba(127,127,127,0.2)', margin: '2px 0' }} />
					<button
						type="button"
						onClick={() => {
							termRef.current?.clear();
							setContextMenu(null);
						}}
						style={{
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							padding: '5px 8px',
							border: 'none',
							borderRadius: 4,
							background: 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							textAlign: 'left',
						}}
					>
						<span>Clear Terminal</span>
						<span style={{ fontSize: 10, opacity: 0.6 }}>{terminalKeyLabel('clear')}</span>
					</button>
					<button
						type="button"
						onClick={() => {
							setSearchOpen(true);
							setTimeout(() => searchInputRef.current?.focus(), 0);
							setContextMenu(null);
						}}
						style={{
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							padding: '5px 8px',
							border: 'none',
							borderRadius: 4,
							background: 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							textAlign: 'left',
						}}
					>
						<span>Find…</span>
						<span style={{ fontSize: 10, opacity: 0.6 }}>{terminalKeyLabel('find')}</span>
					</button>
				</div>,
				document.body
			)}
			{searchOpen && (
				<div
					style={{
						display: 'flex',
						alignItems: 'center',
						gap: 4,
						padding: '4px 6px',
						borderBottom: '1px solid rgba(127,127,127,0.2)',
						background: 'rgba(127,127,127,0.06)',
						fontSize: 12,
					}}
				>
					<input
						ref={searchInputRef}
						value={searchTerm}
						onChange={(e) => {
							const val = e.target.value;
							setSearchTerm(val);
							if (val) runSearch('next', val);
							else setSearchResult(null);
						}}
						onKeyDown={(e) => {
							if (e.key === 'Enter') {
								runSearch(e.shiftKey ? 'prev' : 'next');
							} else if (e.key === 'Escape') {
								setSearchOpen(false);
								searchAddonRef.current?.clearDecorations?.();
								termRef.current?.focus();
							}
						}}
						placeholder="Search…"
						style={{
							flex: 1,
							padding: '2px 6px',
							border: '1px solid rgba(127,127,127,0.3)',
							borderRadius: 3,
							background: 'transparent',
							color: 'inherit',
							fontSize: 12,
							outline: 'none',
						}}
					/>
					{searchTerm && searchResult && (
						<span style={{ fontSize: 10, opacity: 0.7, padding: '0 4px', whiteSpace: 'nowrap' }}>
							{searchResult.resultCount === 0
								? 'No results'
								: `${searchResult.resultIndex >= 0 ? searchResult.resultIndex + 1 : '?'} of ${searchResult.resultCount}`}
						</span>
					)}
					<button
						type="button"
						onClick={() => {
							const next = !caseSensitive;
							setCaseSensitive(next);
							if (searchTerm) runSearch('next', searchTerm, { caseSensitive: next });
						}}
						style={{
							fontSize: 11,
							padding: '1px 5px',
							borderRadius: 3,
							border: '1px solid',
							borderColor: caseSensitive ? 'rgba(59, 130, 246, 0.6)' : 'rgba(127,127,127,0.3)',
							background: caseSensitive ? 'rgba(59, 130, 246, 0.2)' : 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							fontFamily: 'monospace',
						}}
						title="Match Case (Aa)"
					>
						Aa
					</button>
					<button
						type="button"
						onClick={() => {
							const next = !wholeWord;
							setWholeWord(next);
							if (searchTerm) runSearch('next', searchTerm, { wholeWord: next });
						}}
						style={{
							fontSize: 11,
							padding: '1px 5px',
							borderRadius: 3,
							border: '1px solid',
							borderColor: wholeWord ? 'rgba(59, 130, 246, 0.6)' : 'rgba(127,127,127,0.3)',
							background: wholeWord ? 'rgba(59, 130, 246, 0.2)' : 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							fontFamily: 'monospace',
						}}
						title="Match Whole Word (Ab)"
					>
						Ab
					</button>
					<button
						type="button"
						onClick={() => {
							const next = !useRegex;
							setUseRegex(next);
							if (searchTerm) runSearch('next', searchTerm, { regex: next });
						}}
						style={{
							fontSize: 11,
							padding: '1px 5px',
							borderRadius: 3,
							border: '1px solid',
							borderColor: useRegex ? 'rgba(59, 130, 246, 0.6)' : 'rgba(127,127,127,0.3)',
							background: useRegex ? 'rgba(59, 130, 246, 0.2)' : 'transparent',
							color: 'inherit',
							cursor: 'pointer',
							fontFamily: 'monospace',
						}}
						title="Use Regular Expression (.*)"
					>
						.*
					</button>
					<button
						type="button"
						onClick={() => runSearch('prev')}
						style={{ fontSize: 11, padding: '1px 6px', cursor: 'pointer' }}
						title="Previous (Shift+Enter)"
					>
						↑
					</button>
					<button
						type="button"
						onClick={() => runSearch('next')}
						style={{ fontSize: 11, padding: '1px 6px', cursor: 'pointer' }}
						title="Next (Enter)"
					>
						↓
					</button>
					<button
						type="button"
						onClick={() => {
							setSearchOpen(false);
							searchAddonRef.current?.clearDecorations?.();
							termRef.current?.focus();
						}}
						style={{ fontSize: 11, padding: '1px 6px', cursor: 'pointer' }}
						title="Close (Esc)"
					>
						×
					</button>
				</div>
			)}
			<div ref={containerRef} className="terminal-host" style={{ flex: 1, minHeight: 0 }} />
			{terminalMode && (
				<div
					data-testid="terminal-mode-badge"
					className={`terminal-mode-badge ${terminalMode}`}
					style={{
						position: 'absolute',
						bottom: 4,
						right: 8,
						zIndex: 10,
						fontSize: 10,
						lineHeight: '12px',
						fontFamily: 'monospace',
						padding: '2px 5px',
						borderRadius: 3,
						pointerEvents: 'none',
						userSelect: 'none',
						opacity: 0.75,
						background:
							terminalMode === 'persistent' ? 'rgba(34, 197, 94, 0.15)' : 'rgba(234, 179, 8, 0.15)',
						color: terminalMode === 'persistent' ? '#22c55e' : '#eab308',
						border: `1px solid ${
							terminalMode === 'persistent' ? 'rgba(34, 197, 94, 0.3)' : 'rgba(234, 179, 8, 0.3)'
						}`,
					}}
					title={
						terminalMode === 'persistent'
							? 'Persistent session (daemon-backed, survives reload)'
							: 'Ephemeral session (in-process fallback, does not survive reload)'
					}
				>
					{terminalMode}
				</div>
			)}
		</div>
	);
}
