import { isDeviceSession } from './device-session';
import { EventsSocketClient, type OpenEventsSocket } from './events-socket';
import { detectT1Server, isT1Session } from './t1-session';

export interface RpcTransport {
	invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
	listen<T>(
		event: string,
		handler: (event: { event: string; payload: T }) => void
	): Promise<() => void>;
	/** `spawn` asks the daemon to create the session if the id resolves to
	 *  nothing. Only the first attach should set it — see `ptyListen`. */
	openPtySocket?(id: string, opts?: { spawn?: boolean }): WebSocket;
	/** The daemon's `/ws/fs` watcher channel. One socket serves every
	 *  watcher on the page — see `transport/fs-socket.ts`. */
	openFsSocket?(): WebSocket;
}

export function isTauri(): boolean {
	if (typeof window === 'undefined') return false;
	return '__TAURI_INTERNALS__' in window || '__TAURI__' in window;
}

const TOKEN_KEY = 'ikenga_auth_token';

/** Primary home for the token: memory, so an XSS payload has to be running
 *  at the same time as us to reach it rather than reading it back later. */
let cachedToken: string | null = null;
let tokenHydrated = false;

/**
 * Read the remote-access token.
 *
 * The token arrives as `?token=…` on the opening link, which is the worst
 * place for a credential to stay: it lands in browser history, in the
 * `Referer` of any outbound request, and in every server access log that
 * records query strings. So the first read consumes it — strips it from the
 * URL via `replaceState` and keeps it in memory, with `sessionStorage` as
 * the reload backing. `sessionStorage` (not `localStorage`) scopes it to
 * this tab and clears it when the tab closes; a new tab needs the link
 * again, which is the right trade for a token that grants a shell.
 */
export function getAuthToken(): string | null {
	if (typeof window === 'undefined') return null;
	if (cachedToken) return cachedToken;

	if (!tokenHydrated) {
		tokenHydrated = true;

		// Earlier builds persisted the token to localStorage, where it
		// outlived the session. Clear any leftover from those.
		try {
			localStorage.removeItem(TOKEN_KEY);
		} catch {
			// Storage can throw outright (Safari private mode, blocked
			// site data); nothing here is worth failing a page load over.
		}

		const url = new URL(window.location.href);
		const urlToken = url.searchParams.get('token');
		if (urlToken) {
			cachedToken = urlToken;
			try {
				sessionStorage.setItem(TOKEN_KEY, urlToken);
			} catch {
				// Memory-only for this page load; a reload will need the link.
			}
			url.searchParams.delete('token');
			window.history.replaceState(null, '', url.toString());
			return cachedToken;
		}

		try {
			cachedToken = sessionStorage.getItem(TOKEN_KEY);
		} catch {
			cachedToken = null;
		}
	}

	return cachedToken;
}

/**
 * The bearer token this tab presents: the T0 token, or none under T1, where
 * the session cookie is the only credential and `?token=` grants nothing
 * (G-PRINCIPAL §2.3, I-6). A token left in this tab's storage by an earlier
 * T0 visit is never sent to a T1 server: {@link detectBrowserTier} drops it
 * at boot, and this returns `null` under T1 regardless.
 */
export function transportToken(): string | null {
	return isT1Session() ? null : getAuthToken();
}

/**
 * Boot-time tier detection for a browser tab (G-PRINCIPAL §2.4). It runs for
 * every non-desktop tab, token or not: a tab still holding a T0 token (in
 * `sessionStorage` from an earlier visit, or from a `?token=` link) must
 * still find out that the server is now T1, or it would keep presenting the
 * token, get 401s, and offer a token-paste dialog instead of sign-in. Under
 * T1 the token grants nothing (I-6), so it is dropped here. A desktop
 * window never asks.
 */
export async function detectBrowserTier(): Promise<boolean> {
	if (isTauri()) return false;
	// Consume a `?token=` link first, so it leaves the address bar either way.
	getAuthToken();
	if (!(await detectT1Server())) return false;
	clearAuthToken();
	return true;
}

/** Drop the token from memory and this tab's storage. */
export function clearAuthToken(): void {
	cachedToken = null;
	tokenHydrated = true;
	try {
		sessionStorage.removeItem(TOKEN_KEY);
		localStorage.removeItem(TOKEN_KEY);
	} catch {
		// Nothing to do — the in-memory copy is already gone.
	}
}

// ── share mode (G-ACCESS §4.5.2, WP-76) ─────────────────────────────────────

/**
 * A project someone else shared with this principal (T1 only), as the
 * "Shared with you" block opened it. While one is selected, every RPC
 * carries `X-Ikenga-Share: <owner_principal_id>/<project_id>` and every
 * WebSocket URL `?share=…`: the broker checks the membership, narrows the
 * caps to role ∩ device tier and routes the request into the Owner's child.
 * The selector only selects — the session cookie still authenticates.
 */
export interface ShareSelection {
	projectKey: string;
	projectId: string;
	projectName: string;
	ownerUsername: string | null;
	role: 'operator' | 'reviewer' | 'guest';
	scope: 'project' | 'artifact';
	artifactPath?: string | null;
	/** Its owner's access was ended: it can be read for now, and no more. */
	readOnly?: boolean;
}

const SHARE_KEY = 'ikenga_share';
let shareSelection: ShareSelection | null | undefined;
const shareListeners = new Set<(s: ShareSelection | null) => void>();

function isShareSelection(v: unknown): v is ShareSelection {
	if (!v || typeof v !== 'object') return false;
	const o = v as Record<string, unknown>;
	return (
		typeof o.projectKey === 'string' &&
		/^[0-9a-f-]{36}\/[^/]+$/.test(o.projectKey) &&
		typeof o.projectId === 'string' &&
		typeof o.projectName === 'string' &&
		(o.role === 'operator' || o.role === 'reviewer' || o.role === 'guest')
	);
}

/** The selected share, or `null` for your own workspace. Per tab
 *  (`sessionStorage`), never on the desktop. */
export function currentShare(): ShareSelection | null {
	if (shareSelection !== undefined) return shareSelection;
	shareSelection = null;
	if (typeof window === 'undefined' || isTauri()) return null;
	try {
		const raw = sessionStorage.getItem(SHARE_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : null;
		shareSelection = isShareSelection(parsed) ? parsed : null;
	} catch {
		shareSelection = null;
	}
	return shareSelection;
}

/** True when this tab is a share whose role cannot write files. Only an
 *  Operator share holds the cap for `fs_write` (Files + Dispatch), so for a
 *  Reviewer or Guest the viewer offers no Edit at all, and for nobody while
 *  the owner's access is ended. */
export function isReadOnlyShare(): boolean {
	const s = currentShare();
	return s !== null && (s.role !== 'operator' || s.readOnly === true);
}

/** Switch this tab into (or, with `null`, out of) share mode. */
export function setShareMode(selection: ShareSelection | null): void {
	shareSelection = selection && isShareSelection(selection) ? selection : null;
	try {
		if (shareSelection) sessionStorage.setItem(SHARE_KEY, JSON.stringify(shareSelection));
		else sessionStorage.removeItem(SHARE_KEY);
	} catch {
		// Memory-only for this page load.
	}
	for (const l of shareListeners) l(shareSelection);
}

/** Be told when share mode changes. Returns the unsubscribe. */
export function onShareModeChange(listener: (s: ShareSelection | null) => void): () => void {
	shareListeners.add(listener);
	return () => shareListeners.delete(listener);
}

let endedShare: ShareSelection | null = null;
const shareEndListeners = new Set<(s: ShareSelection) => void>();

/** Be told when the server says that this tab's share no longer exists for this
 *  person (now, if it already has). Returns the unsubscribe. */
export function onShareEnded(listener: (s: ShareSelection) => void): () => void {
	shareEndListeners.add(listener);
	if (endedShare) listener(endedShare);
	return () => shareEndListeners.delete(listener);
}

/** The broker's words when a membership was removed, or ran out
 *  (`access::share::select_membership`). */
const SHARE_GONE = /no such shared project|access to this shared project has expired/;

function noteShareRefusal(share: ShareSelection, status: number, error: string): void {
	if (endedShare || (status !== 404 && status !== 403) || !SHARE_GONE.test(error)) return;
	endedShare = share;
	for (const l of shareEndListeners) l(share);
}

/** `share=<owner>/<project>` for a WebSocket URL, or `''` outside a share. */
export function shareQueryParam(): string {
	const s = currentShare();
	return s ? `share=${encodeURIComponent(s.projectKey)}` : '';
}

/** Append {@link shareQueryParam} to a URL that may already carry a query. */
export function withShareQuery(url: string): string {
	const q = shareQueryParam();
	if (!q) return url;
	return `${url}${url.includes('?') ? '&' : '?'}${q}`;
}

/** Test-only: forget the cached selection so the next read re-hydrates. */
export function __resetShareModeForTests(): void {
	shareSelection = undefined;
	shareListeners.clear();
	endedShare = null;
	shareEndListeners.clear();
}

export class TauriTransport implements RpcTransport {
	async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
		const { invoke } = await import('@tauri-apps/api/core');
		// Forward the no-args shape as `invoke(cmd)`, not `invoke(cmd, undefined)` —
		// the two are equivalent to Tauri but not to a spy asserting arity.
		return args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args);
	}

	async listen<T>(
		event: string,
		handler: (event: { event: string; payload: T }) => void
	): Promise<() => void> {
		const { listen } = await import('@tauri-apps/api/event');
		return listen<T>(event, handler);
	}
}

/** The `error` sentence (and typed `error_data`) of a non-200 RPC reply, or
 *  `null` when the body is not the daemon's JSON envelope. */
async function readRefusal(
	res: Response
): Promise<{ error: string; errorData?: Record<string, unknown> } | null> {
	try {
		const body: unknown = await res.json();
		if (!body || typeof body !== 'object') return null;
		const b = body as { error?: unknown; error_data?: unknown };
		if (typeof b.error !== 'string' || !b.error.trim()) return null;
		const errorData =
			b.error_data && typeof b.error_data === 'object'
				? (b.error_data as Record<string, unknown>)
				: undefined;
		return { error: b.error, errorData };
	} catch {
		return null;
	}
}

export class WebRemoteTransport implements RpcTransport {
	/** The daemon's `/ws/events` channel — one socket for every listener on
	 *  the page (see `transport/events-socket.ts`). */
	private readonly events: EventsSocketClient;

	/** `openEventsSocket` is a test seam; the page uses the real socket. */
	constructor(opts: { openEventsSocket?: OpenEventsSocket } = {}) {
		this.events = new EventsSocketClient(opts.openEventsSocket ?? (() => this.openEventsSocket()));
	}

	async invoke<T>(
		cmd: string,
		args?: Record<string, unknown>,
		opts: { outsideShare?: boolean } = {}
	): Promise<T> {
		const token = transportToken();
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
		};
		if (token) {
			headers['Authorization'] = `Bearer ${token}`;
		}
		const share = opts.outsideShare ? null : currentShare();
		if (share) headers['X-Ikenga-Share'] = share.projectKey;

		const res = await fetch('/api/rpc', {
			method: 'POST',
			headers,
			body: JSON.stringify({ cmd, args: args ?? {} }),
			// T1: the session cookie (`same-origin` is fetch's default; stated
			// so nothing downstream can drop it). T0's request is unchanged.
			...(isT1Session() ? { credentials: 'same-origin' as const } : {}),
		});
		if (!res.ok) {
			if (res.status === 401) {
				try {
					const { useReauthStore } = await import('./reauth-store');
					// Leave an open dialog as it is: a stray 401 must not turn
					// a first-visit or sign-in prompt into "session expired",
					// or clear the error the user is reading.
					const reauth = useReauthStore.getState();
					if (!reauth.isOpen) reauth.showReauth();
				} catch {
					// Fall through
				}
			}
			// The daemon and broker refuse with a JSON body whose `error` is the
			// reason (`{ok:false,error:"expired: …"}`). Show that sentence; fall
			// back to the bare status line only when there is no such body (an
			// HTML 502 from a proxy, a plain-text 413, a bodiless reply).
			const refusal = await readRefusal(res);
			if (refusal) {
				if (share) noteShareRefusal(share, res.status, refusal.error);
				const err = new Error(refusal.error);
				if (refusal.errorData) Object.assign(err, refusal.errorData);
				throw err;
			}
			throw new Error(`HTTP RPC error: ${res.status} ${res.statusText}`);
		}
		const json = await res.json();
		if (!json.ok) {
			const err = new Error(json.error || `RPC command '${cmd}' failed`);
			// A typed rejection (the seats' `{code, message, details?}`): the
			// same fields a Tauri `invoke` rejects with, on the thrown Error.
			if (json.error_data && typeof json.error_data === 'object') {
				Object.assign(err, json.error_data);
			}
			throw err;
		}
		return json.data as T;
	}

	/**
	 * Register an event handler — the browser half of Tauri's `listen()`.
	 *
	 * Events arrive on the daemon's `/ws/events` socket, which carries the
	 * same names and payloads the desktop emits wherever the daemon has a
	 * producer (settings, the active project, actions, notifications, the
	 * approve gate). Resolves to the unlisten function, as Tauri's does. A
	 * name the daemon never publishes is noted once on the console when the
	 * socket says what it serves. `ptyListen` and `fsListenWatch` bypass this
	 * for their own sockets (`/ws/pty/:id`, `/ws/fs`).
	 */
	async listen<T>(
		event: string,
		handler: (event: { event: string; payload: T }) => void
	): Promise<() => void> {
		return this.events.listen(
			event,
			handler as (event: { event: string; payload: unknown }) => void
		);
	}

	/** One round trip over the events socket, in ms (the connection
	 *  indicator's probe). Rejects with a `PingError` — see `events-socket.ts`. */
	pingEvents(timeoutMs?: number): Promise<number> {
		return this.events.ping(timeoutMs);
	}

	/** Deliver an event to everything registered for `name` on this page. */
	dispatch(name: string, payload: unknown): void {
		this.events.dispatch(name, payload);
	}

	/**
	 * Open the event channel. Never carries the share selection: events are
	 * about this principal's own state, so a tab viewing a share still hears
	 * its own notifications (and the daemon refuses a share here anyway).
	 */
	openEventsSocket(): WebSocket {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		const token = transportToken();
		const query = token ? `?token=${encodeURIComponent(token)}` : '';
		return new WebSocket(`${protocol}//${window.location.host}/ws/events${query}`);
	}

	openPtySocket(id: string, opts?: { spawn?: boolean }): WebSocket {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		const params = new URLSearchParams();
		const token = transportToken();
		if (token) params.set('token', token);
		if (opts?.spawn) params.set('spawn', 'true');
		const share = currentShare();
		if (share) params.set('share', share.projectKey);
		const query = params.toString();
		const ws = new WebSocket(
			`${protocol}//${window.location.host}/ws/pty/${encodeURIComponent(id)}${query ? `?${query}` : ''}`
		);
		ws.binaryType = 'arraybuffer';
		return ws;
	}

	/**
	 * Open the file-watcher channel.
	 *
	 * Text-only (JSON control frames both ways), so no `binaryType` here —
	 * unlike the PTY socket, which carries raw terminal bytes.
	 */
	openFsSocket(): WebSocket {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		const token = transportToken();
		const query = token ? `?token=${encodeURIComponent(token)}` : '';
		return new WebSocket(withShareQuery(`${protocol}//${window.location.host}/ws/fs${query}`));
	}
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
	return getTransport().invoke<T>(cmd, args);
}

/**
 * Invoke a command against the caller's OWN workspace even while a share is
 * open: the share header is omitted, so the broker does not narrow the result
 * to the shared project. Read-only use (the switcher's "Your projects" list);
 * never route a write through this. On the desktop transport shares do not
 * exist, so it is a plain `invoke`.
 */
export async function invokeOutsideShare<T>(
	cmd: string,
	args?: Record<string, unknown>
): Promise<T> {
	const t = getTransport();
	return t instanceof WebRemoteTransport
		? t.invoke<T>(cmd, args, { outsideShare: true })
		: t.invoke<T>(cmd, args);
}

export async function listen<T>(
	event: string,
	handler: (event: { event: string; payload: T }) => void
): Promise<() => void> {
	return getTransport().listen<T>(event, handler);
}

export async function emit(event: string, payload?: unknown): Promise<void> {
	if (isTauri()) {
		try {
			const { emit } = await import('@tauri-apps/api/event');
			await emit(event, payload);
			return;
		} catch (e) {
			console.warn(`Tauri emit('${event}') failed`, e);
		}
	}
	console.warn(`[transport] emit('${event}') has no backend event bus in browser mode`);
}

let transportInstance: RpcTransport | null = null;

/** Set by `./browser-entry`, the first module `main.tsx` evaluates. */
let browserEntry = false;

/**
 * Record that this page booted through the real SPA entry outside Tauri, so
 * it is a browser tab on a daemon-served page — whatever the tier, and
 * whether or not it holds a token yet.
 *
 * {@link isRemoteWebSession} cannot answer that before boot: a T1 or paired
 * device tab has no token, and the tier probe has not run, so anything that
 * reached the transport first (the `fs_home` and `supabase_config_get` probes
 * at module load) used to get the desktop transport and call a Tauri
 * `invoke` that does not exist in a browser. Tests and harnesses never load
 * the entry, so they keep the desktop transport and their mocked `invoke`.
 * No-op under Tauri.
 */
export function markBrowserEntry(): void {
	if (!isTauri()) browserEntry = true;
}

/** True once {@link markBrowserEntry} ran in a non-Tauri page. */
export function isBrowserEntry(): boolean {
	return browserEntry;
}

/**
 * True only for a page served by `ikenga-server` to a browser.
 *
 * `!isTauri()` alone is not that test — it is also true under jsdom, in a
 * Node import, and in any harness that stubs `@tauri-apps/api`, and routing
 * those through the HTTP transport turns a mocked `invoke` into a real
 * `fetch('/api/rpc')`. The daemon requires a token on every route and hands
 * it to the page on the opening link, so a token in this tab is the marker
 * that we are actually talking to one. Without it there is nothing to talk
 * to and the desktop transport is the right default.
 */
export function isRemoteWebSession(): boolean {
	// T1: no token, by design — the boot path's tier probe is the marker.
	// A paired device (G-ACCESS §3.8, WP-74b): its HttpOnly cookie is the
	// credential, so the boot path's `access_status` probe is the marker.
	return !isTauri() && (isT1Session() || isDeviceSession() || getAuthToken() !== null);
}

/**
 * True when this page is the SPA running in a browser tab against
 * `ikenga-server`, including a T1 or paired-device tab that holds no token
 * and a tab that has not yet finished the boot-time tier probe.
 *
 * {@link isRemoteWebSession} is the stricter, transport-level test. This one
 * is the "what can this host do" question: a browser has no OS shell, no
 * native window and no access to the server's filesystem, whatever its
 * credential. Tauri, jsdom and Node imports are all false, so desktop
 * behaviour and the mocked-`invoke` test harnesses are unchanged.
 */
export function isBrowserHost(): boolean {
	return isBrowserSession();
}

/**
 * True when this page is the SPA running in a normal browser tab against
 * `ikenga-server` (any tier), as opposed to the Tauri desktop shell, a test
 * harness or a Node import.
 *
 * Use this — not `isRemoteWebSession()` alone — to decide browser-only UI
 * behaviour (browser shortcut layer, unload guard, drop guard): a T1 or
 * paired-device tab has no bearer token, so `isRemoteWebSession()` can be
 * false there before boot's tier probe lands. `isBrowserEntry()` is set by
 * the first module `main.tsx` evaluates, so it covers that window.
 */
export function isBrowserSession(): boolean {
	return !isTauri() && (isBrowserEntry() || isRemoteWebSession());
}

/**
 * True for a real browser tab opened on a daemon-served page that holds no
 * token yet: a first visit, or a visit by a bare URL with no `?token=`.
 *
 * The complement of {@link isRemoteWebSession} outside Tauri. It exists
 * because that function's "no token" answer hands the page to the desktop
 * transport, whose `invoke` does not exist in a browser, so boot stalls and
 * the screen stays blank. The boot path uses this to show the connect dialog
 * instead. Not for tests or harnesses: only `bootPrimary` calls it.
 */
export function awaitingFirstToken(): boolean {
	// A T1 password session and a paired device authenticate by cookie, so
	// "no token" is their normal state, not a first visit.
	return !isTauri() && getAuthToken() === null && !isT1Session() && !isDeviceSession();
}

export function getTransport(): RpcTransport {
	// T1 and a paired device's cookie are both detected asynchronously at
	// boot; a desktop transport picked before that (by anything that ran
	// first — e.g. the log bridge flushing a console line) is replaced once
	// either is known. Without the device half a phone below `full` booted
	// into `/remote` with no transport at all (WP-78b).
	if (
		!transportInstance ||
		((isT1Session() || isDeviceSession()) && transportInstance instanceof TauriTransport)
	) {
		// The SPA entry in a browser decides by `!isTauri()`, not by token
		// presence: before the tier probe a T1 tab has no token by design.
		transportInstance =
			isRemoteWebSession() || isBrowserEntry() ? new WebRemoteTransport() : new TauriTransport();
	}
	return transportInstance;
}

export * from './shims';
