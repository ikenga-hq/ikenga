export type RemoteConnectionState = 'connected' | 'reconnecting' | 'disconnected';

export interface RemoteConnectionInfo {
	state: RemoteConnectionState;
	/** Highest retry attempt across all currently-disconnected sockets. */
	attempt: number;
	/** Soonest scheduled retry, in ms, across those sockets. */
	nextRetryDelayMs: number;
	/** Terminals attached here, connected or trying to be. */
	activeTerminals: number;
	/** Agent turns in flight when the connection dropped. */
	activeAgentTurns: number;
	/**
	 * A socket was closed on purpose (G-ACCESS §3.10): `revoked` (4401 — the
	 * credential is dead; the re-auth overlay is up) or `caps_changed` (4403 —
	 * what it may do changed; reconnecting with the new caps). Cleared when
	 * any socket gets back in. `null` otherwise.
	 */
	access: { kind: 'revoked' | 'caps_changed'; reason: string | null } | null;
	/** When the first of the sockets that are down now lost its connection. */
	since: number | null;
}

type ConnectionListener = (info: RemoteConnectionInfo) => void;

interface SocketEntry {
	attempt: number;
	nextRetryDelayMs: number;
}

/**
 * Aggregate remote-connection state.
 *
 * Deliberately keyed by socket id rather than holding a single global status:
 * every terminal drives its own reconnect loop, so a shared scalar lets a
 * healthy terminal's teardown overwrite a sick one's `reconnecting` and the
 * banner then claims everything is fine while a pane is still down.
 *
 * The counts are derived from what is actually registered here. Nothing
 * invents a plausible-looking number — a banner that states "2 terminals are
 * still running" has to be able to name them.
 */
const disconnected = new Map<string, SocketEntry>();
const liveTerminals = new Set<string>();
const liveAgentTurns = new Set<string>();
const listeners = new Set<ConnectionListener>();
let accessState: RemoteConnectionInfo['access'] = null;
let downSince: number | null = null;
const retries = new Map<string, () => boolean>();
/** The least time between two tries asked for by hand. */
export const RETRY_NOW_GAP_MS = 3_000;
let lastRetryNow = Number.NEGATIVE_INFINITY;

let currentInfo: RemoteConnectionInfo = {
	state: 'connected',
	attempt: 0,
	nextRetryDelayMs: 0,
	activeTerminals: 0,
	activeAgentTurns: 0,
	access: null,
	since: null,
};

function recompute(): RemoteConnectionInfo {
	if (disconnected.size === 0) {
		return {
			state: 'connected',
			attempt: 0,
			nextRetryDelayMs: 0,
			activeTerminals: liveTerminals.size,
			activeAgentTurns: liveAgentTurns.size,
			access: accessState,
			since: null,
		};
	}
	let attempt = 0;
	let soonest = Number.POSITIVE_INFINITY;
	for (const entry of disconnected.values()) {
		if (entry.attempt > attempt) attempt = entry.attempt;
		if (entry.nextRetryDelayMs < soonest) soonest = entry.nextRetryDelayMs;
	}
	return {
		// A socket that has given up retrying reports `nextRetryDelayMs: 0`;
		// when every down socket has, the connection is not coming back on its
		// own and the banner should stop promising a countdown.
		state: soonest > 0 ? 'reconnecting' : 'disconnected',
		attempt,
		nextRetryDelayMs: Number.isFinite(soonest) ? soonest : 0,
		activeTerminals: liveTerminals.size,
		activeAgentTurns: liveAgentTurns.size,
		access: accessState,
		since: downSince,
	};
}

function publish() {
	if (disconnected.size === 0) downSince = null;
	else downSince ??= Date.now();
	currentInfo = recompute();
	for (const listener of listeners) {
		try {
			listener(currentInfo);
		} catch (e) {
			console.error('[connection-state] listener threw:', e);
		}
	}
}

export const connectionStateStore = {
	get(): RemoteConnectionInfo {
		return currentInfo;
	},

	/** Whether the socket `id` is down, and tried again by itself. */
	isDown(id: string): boolean {
		return (disconnected.get(id)?.nextRetryDelayMs ?? 0) > 0;
	},

	/** Register a live terminal socket so the banner can count it. */
	terminalOpened(id: string) {
		liveTerminals.add(id);
		publish();
	},
	terminalClosed(id: string) {
		liveTerminals.delete(id);
		disconnected.delete(id);
		publish();
	},

	/** Register an in-flight agent turn so the banner can count it. */
	agentTurnStarted(id: string) {
		liveAgentTurns.add(id);
		publish();
	},
	agentTurnEnded(id: string) {
		liveAgentTurns.delete(id);
		publish();
	},

	/** This socket lost its connection and will retry in `nextRetryDelayMs`. */
	socketDisconnected(id: string, attempt: number, nextRetryDelayMs: number) {
		disconnected.set(id, { attempt, nextRetryDelayMs });
		publish();
	},
	/** This socket is back. Clears only its own entry — and any access
	 *  close: a socket that got back in holds a live credential. */
	socketConnected(id: string) {
		const hadAccess = accessState !== null;
		accessState = null;
		if (disconnected.delete(id) || hadAccess) publish();
	},

	/** How a socket tries again before its timer. `retry` returns `false` when
	 *  it isn't waiting: connected, or a try is already under way. */
	onRetryNow(id: string, retry: () => boolean): () => void {
		retries.set(id, retry);
		return () => {
			if (retries.get(id) === retry) retries.delete(id);
		};
	},

	/** Someone asked to try again. One try for each waiting socket, and none at
	 *  all right after the last one, however often they ask. */
	retryNow(): boolean {
		const now = Date.now();
		if (now - lastRetryNow < RETRY_NOW_GAP_MS) return false;
		let tried = false;
		for (const retry of [...retries.values()]) tried = retry() || tried;
		if (tried) lastRetryNow = now;
		return tried;
	},

	/** A socket was closed with 4401 / 4403 (G-ACCESS §3.10). */
	accessLost(kind: 'revoked' | 'caps_changed', reason?: string) {
		accessState = { kind, reason: reason || null };
		publish();
	},

	subscribe(listener: ConnectionListener): () => void {
		listeners.add(listener);
		listener(currentInfo);
		return () => {
			listeners.delete(listener);
		};
	},

	/** Test seam. */
	__reset() {
		disconnected.clear();
		liveTerminals.clear();
		liveAgentTurns.clear();
		accessState = null;
		downSince = null;
		retries.clear();
		lastRetryNow = Number.NEGATIVE_INFINITY;
		publish();
	},
};
