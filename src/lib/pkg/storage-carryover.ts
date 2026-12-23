// One-time carry-over of package state from the pre-opaque shell localStorage
// into the host-backed per-package store.
//
// Before packages moved to an opaque origin they wrote to the shell window's
// own localStorage (they were same-origin with it). That data is still there,
// under each package's own key names, with nothing recording which package
// owns it. This module attributes the keys it can — from each shipped
// package's known key names and prefixes — and hands them to the host store so
// a package keeps its saved view state, drafts and acknowledgements with no
// change on the package side. Keys it cannot attribute are left untouched and
// reported, never guessed at.
//
// A page must not start before this is through: it would find nothing, store
// its defaults, and the saved state would then count as "already there" and
// never arrive. So the mount waits for it.
//
// It runs once per browser (guarded by a localStorage flag, set only when every
// package's keys arrived, so a failure is tried again) and only ever
// SEEDS MISSING keys, so it can never clobber state a package has already
// written to the host store.

import { storeSeedMissing } from './pkg-storage-client';

const DONE_FLAG = 'ikenga.pkgStorageCarryover.v1';

/** Exact shell-localStorage keys owned by a package. */
const EXACT_KEYS: Record<string, string> = {
	'ikenga-tasks-view': 'com.ikenga.tasks',
	'ikenga-mail-view': 'com.ikenga.mail',
	'ikenga-research-view': 'com.ikenga.research',
	'ikenga-agentops-view': 'com.ikenga.agent-ops',
	'ikenga.git.fileViewMode': 'com.ikenga.git',
};

/** Prefixes: any key starting with one belongs to that package. */
const PREFIXES: Array<[string, string]> = [
	['ikenga_meetings_', 'com.ikenga.meetings'],
	['studio:', 'com.ikenga.studio'],
	['com.ikenga.studio:', 'com.ikenga.studio'],
	['pkg://com.ikenga.studio/', 'com.ikenga.studio'],
	['ikenga.git.', 'com.ikenga.git'],
];

function ownerOf(key: string): string | null {
	if (EXACT_KEYS[key]) return EXACT_KEYS[key];
	for (const [prefix, pkg] of PREFIXES) {
		if (key.startsWith(prefix)) return pkg;
	}
	return null;
}

let running: Promise<void> | null = null;

/** Run the carry-over once; await it before mounting a package's page. Later
 *  calls get the same promise, and it never rejects. */
export function ensurePkgStorageCarryover(): Promise<void> {
	running ??= carryOver();
	return running;
}

/** Test-only: as after a restart. */
export function __resetCarryover(): void {
	running = null;
}

async function carryOver(): Promise<void> {
	let store: Storage;
	try {
		store = window.localStorage;
		if (store.getItem(DONE_FLAG)) return;
	} catch {
		// No shell localStorage (private mode / blocked): nothing to carry.
		return;
	}

	// Group attributable keys by owning package; collect the rest to report.
	const byPkg = new Map<string, Record<string, string>>();
	const unattributed: string[] = [];
	try {
		for (let i = 0; i < store.length; i++) {
			const key = store.key(i);
			if (!key || key === DONE_FLAG) continue;
			// Only keys that look like package state; leave shell keys alone.
			const owner = ownerOf(key);
			if (!owner) {
				if (looksPackageish(key)) unattributed.push(key);
				continue;
			}
			const value = store.getItem(key);
			if (value == null) continue;
			const bucket = byPkg.get(owner) ?? {};
			bucket[key] = value;
			byPkg.set(owner, bucket);
		}
	} catch {
		return;
	}

	let complete = true;
	for (const [pkgId, entries] of byPkg) {
		try {
			const taken = await storeSeedMissing(pkgId, entries);
			console.info(
				`[pkg-storage] carried over ${taken}/${Object.keys(entries).length} key(s) for ${pkgId}`
			);
		} catch (e) {
			complete = false;
			console.warn(`[pkg-storage] carry-over for ${pkgId} failed:`, e);
		}
	}
	if (unattributed.length > 0) {
		console.info(
			`[pkg-storage] ${unattributed.length} package-looking key(s) left in shell storage, ` +
				`unattributed (not carried over): ${unattributed.slice(0, 40).join(', ')}`
		);
	}
	if (!complete) return;
	try {
		store.setItem(DONE_FLAG, String(Date.now()));
	} catch {
		// best-effort; worst case the carry-over re-runs and re-seeds missing keys
	}
}

/** Heuristic for "this key probably belongs to some package" — only to decide
 *  what to REPORT as unattributed, never to migrate. Deliberately loose on the
 *  reporting side and strict (exact/prefix) on the migrating side. */
function looksPackageish(key: string): boolean {
	return (
		/^ikenga[._-]/i.test(key) ||
		key.includes('pkg://') ||
		key.includes('com.ikenga.') ||
		key.startsWith('studio:')
	);
}
