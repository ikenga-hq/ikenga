// Devices / Remote access — pure model (WP-72, D-05 `devices`; WP-74b adds
// pairing).
//
// The Remote access block reads only what the daemon already exposes. On the
// desktop that is the `DaemonInfo` the shell got when it found or spawned
// `ikenga-server` (`pty_daemon_info`): host, port, token, pid, persistent or
// ephemeral. In a browser session served by the daemon, it is the page's own
// origin. The perimeter stays read-only (G-ACCESS §15 N-6).
//
// WP-74b (G-ACCESS §3): the devices table is the access store's
// (`access_devices_list`), every remote device holds its own revocable grant,
// and the shared bearer token is no longer presented as a way to connect (N-7).
// The helpers below format that table and compute the pairing QR's base
// (§3.3 rule 2).

import type { Tier } from '@/lib/access/caps.gen';
import type { DeviceView, PairTicket } from '@/lib/access/client';
import type { DaemonInfo } from '@/lib/tauri-cmd';

import { day } from './when';

export type Exposure = 'loopback' | 'tailnet' | 'lan' | 'all-interfaces' | 'public' | 'unknown';

export interface ExposureCopy {
	label: string;
	note: string;
}

/** Who can reach the address at all, before anything is paired. */
export const EXPOSURE_COPY: Readonly<Record<Exposure, ExposureCopy>> = {
	loopback: {
		label: 'Only this computer can connect',
		note: 'Your other devices can’t reach it, even on the same network.',
	},
	tailnet: {
		label: 'Open to your Tailscale network only',
		note: 'Only devices on your Tailscale network can reach it.',
	},
	lan: {
		label: 'Open to your local network',
		note: 'Anyone on the same network can reach the address. They still have to pair or sign in.',
	},
	'all-interfaces': {
		label: 'Open to every network this computer is on',
		note: 'Anyone on those networks can reach the address. They still have to pair or sign in.',
	},
	public: {
		label: 'On a public address',
		note: 'Anyone who can reach the address gets as far as pairing or signing in.',
	},
	unknown: {
		label: 'Can’t tell who can connect',
		note: 'Ikenga doesn’t recognise the address. Check how the server was started.',
	},
};

function ipv4(host: string): [number, number, number, number] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return null;
	const parts = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
	return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

/** Classify a daemon bind host or page hostname by who can reach it. */
export function classifyHost(raw: string): Exposure {
	const host = raw
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	if (!host) return 'unknown';
	if (host === 'localhost' || host === '::1' || host.endsWith('.localhost')) return 'loopback';
	if (host === '0.0.0.0' || host === '::') return 'all-interfaces';
	if (host.endsWith('.ts.net')) return 'tailnet';
	// Tailscale's IPv6 ULA range, fd7a:115c:a1e0::/48.
	if (host.startsWith('fd7a:115c:a1e0:')) return 'tailnet';
	if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return 'lan';
	const v4 = ipv4(host);
	if (v4) {
		const [a, b] = v4;
		if (a === 127) return 'loopback';
		// Tailscale's CGNAT range, 100.64.0.0/10.
		if (a === 100 && b >= 64 && b <= 127) return 'tailnet';
		if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
		if (a === 169 && b === 254) return 'lan';
		return 'public';
	}
	if (host.includes(':')) {
		// Other IPv6: link-local and unique-local are LAN, the rest routable.
		if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return 'lan';
		return 'public';
	}
	return 'unknown';
}

/** Show that a token exists without showing it: `••••••••3f9a`. */
export function maskToken(token: string | null | undefined): string {
	const t = (token ?? '').trim();
	if (!t) return '';
	if (t.length < 12) return '••••••••';
	return `••••••••${t.slice(-4)}`;
}

export type DaemonRun = 'running' | 'stopped' | 'unknown';

export interface DevicesView {
	/** Where this view read from. */
	source: 'desktop' | 'remote' | 'none';
	run: DaemonRun;
	/** Why `run` is what it is, in one line. */
	runNote: string;
	/** `http://host:port`, or null when nothing serves. */
	address: string | null;
	host: string | null;
	exposure: Exposure;
	tailnetAddress: string | null;
	tokenPresent: boolean;
	tokenMasked: string;
	pid: number | null;
	mode: 'persistent' | 'ephemeral' | null;
}

export type ProbeResult = 'up' | 'down' | 'skipped';

/**
 * Build the read-only view.
 * - `info`: `ptyDaemonInfo()` on the desktop; `null` there means the command
 *   failed.
 * - `remote`: the page origin, when this is a browser session on the daemon.
 * - `probe`: a fresh `/api/health` check, since `info` dates from launch and
 *   the daemon may have idled out since.
 */
export function buildDevicesView(
	info: DaemonInfo | null,
	remote: { origin: string; hostname: string; hasToken: boolean } | null,
	probe: ProbeResult
): DevicesView {
	if (remote) {
		const exposure = classifyHost(remote.hostname);
		return {
			source: 'remote',
			run: 'running',
			runNote: 'It’s serving this page.',
			address: remote.origin,
			host: remote.hostname,
			exposure,
			tailnetAddress: exposure === 'tailnet' ? remote.hostname : null,
			tokenPresent: remote.hasToken,
			tokenMasked: remote.hasToken ? '••••••••' : '',
			pid: null,
			mode: 'persistent',
		};
	}
	if (!info) {
		return {
			source: 'none',
			run: 'unknown',
			runNote: 'Ikenga can’t tell whether its server is running.',
			address: null,
			host: null,
			exposure: 'unknown',
			tailnetAddress: null,
			tokenPresent: false,
			tokenMasked: '',
			pid: null,
			mode: null,
		};
	}
	const persistent = info.available && info.mode === 'persistent';
	const exposure = classifyHost(info.host);
	let run: DaemonRun;
	let runNote: string;
	if (!persistent) {
		run = 'stopped';
		runNote = 'The Ikenga server isn’t running. Terminals run inside the app.';
	} else if (probe === 'down') {
		run = 'stopped';
		runNote =
			'It was running when Ikenga opened and has stopped answering. It stops by itself when nothing uses it.';
	} else if (probe === 'up') {
		run = 'running';
		runNote = 'It answered just now.';
	} else {
		run = 'running';
		runNote = 'It was running when Ikenga opened.';
	}
	return {
		source: 'desktop',
		run,
		runNote,
		address: persistent ? info.httpUrl || `http://${info.host}:${info.port}` : null,
		host: persistent ? info.host : null,
		exposure: persistent ? exposure : 'loopback',
		tailnetAddress: persistent && exposure === 'tailnet' ? info.host : null,
		tokenPresent: persistent && Boolean(info.token),
		tokenMasked: persistent ? maskToken(info.token) : '',
		pid: info.pid ?? null,
		mode: info.mode,
	};
}

/**
 * Is anything answering at `httpUrl`? A `no-cors` fetch is enough: an opaque
 * response means something is listening, and a network error means nothing
 * is. The daemon's CORS list needn't include this window's origin.
 */
export async function probeDaemon(
	httpUrl: string,
	timeoutMs = 1500,
	fetchImpl: typeof fetch = fetch
): Promise<ProbeResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		await fetchImpl(`${httpUrl.replace(/\/+$/, '')}/api/health`, {
			mode: 'no-cors',
			cache: 'no-store',
			signal: controller.signal,
		});
		return 'up';
	} catch {
		return 'down';
	} finally {
		clearTimeout(timer);
	}
}

// ── WP-74b: pairing and the devices table ────────────────────────────────────

/**
 * §3.3 rule 2 — the desktop's `publicBase` for `access_pair_begin`: the
 * daemon's own address when its bind is a LAN or Tailscale host. A loopback
 * bind (or anything this view can't name) gives nothing: no other device can
 * reach it, so the sheet hides the QR (D-14). Browsers never send one (rule
 * 3: the daemon uses the request's own `Host`).
 */
export function pairPublicBase(view: DevicesView): string | undefined {
	if (view.source !== 'desktop' || view.run !== 'running' || !view.address) return undefined;
	if (view.exposure !== 'tailnet' && view.exposure !== 'lan') return undefined;
	return view.address.replace(/\/+$/, '');
}

/**
 * WP-74b review M1: browsers drop a `Secure` Set-Cookie from a plain-HTTP
 * origin that isn't loopback, so a device pairing through such a `pairUrl`
 * would be told "Paired" and hold nothing; the sheet says so up front.
 *
 * `cookieSecure` is the server's prediction for a device opening `pairUrl`
 * and is authoritative here. Since Round 19 (DEC-R19-1) the T0 daemon omits
 * `Secure` for a tailnet peer and reports `cookieSecure: false` for a tailnet
 * `pairUrl` (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, `*.ts.net`), so on T0
 * this warns only for a plain-HTTP LAN or public link. The T1 broker keeps
 * `Secure` over a tailnet too, and still reports `true` there. `null` when
 * the link is HTTPS, loopback, absent, or the cookie isn't `Secure`.
 */
export function insecureCookieWarning(
	ticket: Pick<PairTicket, 'pairUrl' | 'cookieSecure'>
): string | null {
	if (!ticket.pairUrl || ticket.cookieSecure === false) return null;
	let url: URL;
	try {
		url = new URL(ticket.pairUrl);
	} catch {
		return null;
	}
	if (url.protocol !== 'http:' || classifyHost(url.hostname) === 'loopback') return null;
	return 'It isn’t encrypted, so a phone’s browser won’t stay signed in. Pair over your Tailscale address or an https address, or start ikenga-server with --insecure-cookie.';
}

/** `m:ss` until `expiresAt` (never negative). */
export function expiresIn(expiresAt: number, now: number): string {
	const total = Math.max(0, Math.ceil((expiresAt - now) / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const PLATFORM_LABEL: Readonly<Record<string, string>> = {
	android: 'Android',
	ios: 'iOS',
	macos: 'macOS',
	windows: 'Windows',
	linux: 'Linux',
	chromeos: 'ChromeOS',
};

/** "iPhone, paired 4 November", under a device's name. */
export function deviceSubLine(d: DeviceView, now: number): string {
	if (d.kind === 'host') return d.thisDevice ? 'This computer' : 'The computer Ikenga runs on';
	const platform = d.platform
		? (PLATFORM_LABEL[d.platform.toLowerCase()] ?? d.platform)
		: 'Paired device';
	const paired = `${platform}, paired ${day(d.pairedAt, now)}`;
	return d.thisDevice ? `This device. ${paired}` : paired;
}

export function isPhone(d: Pick<DeviceView, 'platform'>): boolean {
	return ['ios', 'android'].includes(d.platform?.toLowerCase() ?? '');
}

/** The server counts open connections, not sessions. */
export function openNow(d: Pick<DeviceView, 'liveSockets'>): string {
	if (d.liveSockets <= 0) return 'Nothing';
	return `${d.liveSockets} connection${d.liveSockets === 1 ? '' : 's'}`;
}

/** The answer is limited to this one device (`access_routing_get`), so
 *  nobody could answer requests once it is gone or may no longer answer. */
export function onlyAnswerer(
	pref: { mode: string; deviceId: string | null } | null,
	d: Pick<DeviceView, 'deviceId'>
): boolean {
	return pref?.mode === 'this_device' && pref.deviceId === d.deviceId;
}

/** When a paused pairing opens again, from the server's refusal. */
export function pausedUntil(message: string, now: number): number | null {
	const ms = /retry_after_ms=(\d+)/.exec(message);
	return ms ? now + Number(ms[1]) : null;
}

/** An unused device loses access after this long (Rust `devices::IDLE_EXPIRY`). */
export const UNUSED_DAYS = 90;

/** P-9: what `pair-confirm` offers (`full` only later, from the table). */
export type PairTier = Exclude<Tier, 'full'>;
export const PAIR_TIERS: readonly PairTier[] = ['view', 'dispatch', 'approve'];
export const DEFAULT_PAIR_TIER: PairTier = 'dispatch';

/** "N paired" (status bar / tab count): paired rows only, never the host. */
export function pairedCount(devices: readonly DeviceView[]): number {
	return devices.filter((d) => d.kind === 'paired').length;
}
