// One client for host-backed per-package storage, with two backends.
//
// Desktop: the SQLite-backed commands (per-key rows, cleared through the
// kernel's package-row paths). Browser session: the host page's own
// localStorage, one JSON blob per (account, package) so arbitrary key/value
// bytes need no delimiter, scoped by the signed-in principal so two people
// sharing one browser profile never see each other's values. Either way a
// package only ever reaches its own data — the `pkgId` is the host's value for
// the frame, never one the page supplies.

import {
	pkgStorageClear as cmdClear,
	pkgStorageReadAll as cmdReadAll,
	pkgStorageRemove as cmdRemove,
	pkgStorageSeedMissing as cmdSeedMissing,
	pkgStorageSet as cmdSet,
} from '@/lib/tauri-cmd';
import { isBrowserHost } from '@/lib/transport';
import { currentPrincipal } from '@/lib/transport/t1-session';

/** What one package may keep, keys and values, as a browser counts it. The same
 *  as in the Rust side and the shim. */
export const MAX_TOTAL_UNITS = 5 * 1024 * 1024;

const BROWSER_PREFIX = 'ikenga.pkgstore.v1.';

/** The localStorage key holding a package's whole map, scoped to the account.
 *  `encodeURIComponent` keeps the two segments unambiguous. */
function browserKey(pkgId: string): string {
	const account = currentPrincipal()?.principal_id ?? 'local';
	return `${BROWSER_PREFIX}${encodeURIComponent(account)}.${encodeURIComponent(pkgId)}`;
}

function readBrowser(pkgId: string): Record<string, string> {
	try {
		const raw = window.localStorage.getItem(browserKey(pkgId));
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object') return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === 'string') out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

function totalUnits(map: Record<string, string>): number {
	let n = 0;
	for (const [k, v] of Object.entries(map)) n += k.length + v.length;
	return n;
}

// The desktop commands run side by side, so two quick writes to one key could
// land in the wrong order and the older one would stay. One package's writes
// therefore go one after another.
const queues = new Map<string, Promise<unknown>>();
function inOrder<T>(pkgId: string, write: () => Promise<T>): Promise<T> {
	const run = (queues.get(pkgId) ?? Promise.resolve()).then(write, write);
	queues.set(pkgId, run);
	return run;
}

export async function storeReadAll(pkgId: string): Promise<Record<string, string>> {
	if (isBrowserHost()) return readBrowser(pkgId);
	return cmdReadAll(pkgId);
}

export async function storeSet(pkgId: string, key: string, value: string): Promise<void> {
	if (isBrowserHost()) {
		const map = readBrowser(pkgId);
		const prev = map[key];
		const delta = key.length + value.length - (prev != null ? key.length + prev.length : 0);
		if (totalUnits(map) + delta > MAX_TOTAL_UNITS) {
			throw new Error('package storage quota exceeded');
		}
		map[key] = value;
		window.localStorage.setItem(browserKey(pkgId), JSON.stringify(map));
		return;
	}
	return inOrder(pkgId, () => cmdSet(pkgId, key, value));
}

export async function storeRemove(pkgId: string, key: string): Promise<void> {
	if (isBrowserHost()) {
		const map = readBrowser(pkgId);
		if (key in map) {
			delete map[key];
			window.localStorage.setItem(browserKey(pkgId), JSON.stringify(map));
		}
		return;
	}
	return inOrder(pkgId, () => cmdRemove(pkgId, key));
}

export async function storeClear(pkgId: string): Promise<void> {
	if (isBrowserHost()) {
		try {
			window.localStorage.removeItem(browserKey(pkgId));
		} catch {
			// best-effort
		}
		return;
	}
	return inOrder(pkgId, () => cmdClear(pkgId));
}

/** Seed keys the package has none for yet; never overwrites a key already
 *  present. Returns how many were taken. Used by the one-time carry-over. */
export async function storeSeedMissing(
	pkgId: string,
	entries: Record<string, string>
): Promise<number> {
	if (isBrowserHost()) {
		const map = readBrowser(pkgId);
		let taken = 0;
		for (const [k, v] of Object.entries(entries)) {
			if (k in map) continue;
			map[k] = v;
			taken++;
		}
		if (taken > 0) window.localStorage.setItem(browserKey(pkgId), JSON.stringify(map));
		return taken;
	}
	return inOrder(pkgId, () => cmdSeedMissing(pkgId, entries));
}

/** JSON for a `<script>window.__ikengaPkgStorageSeed=…</script>` literal, with
 *  the characters that could end the script or break the JS string escaped.
 *  Mirrors the Rust `inject_host_bridges` escaping. */
export function safeSeedJson(map: Record<string, string>): string {
	return JSON.stringify(map)
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');
}
