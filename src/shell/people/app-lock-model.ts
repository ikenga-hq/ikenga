// App lock — pure helpers (WP-72, D-05 `profile` App lock block + `locked`).
//
// Mirrors the limits in `src-tauri/src/commands/app_lock.rs`, so the form can
// refuse a bad value before the round trip. Rust re-checks everything; this
// file only decides what the UI says.

import type { AppLockStatus } from '@/lib/tauri-cmd';

export const MIN_SECRET_CHARS = 4;
export const MAX_SECRET_CHARS = 256;
export const MIN_IDLE_MINUTES = 1;
export const MAX_IDLE_MINUTES = 24 * 60;
export const DEFAULT_IDLE_MINUTES = 15;

/** How often a window may report activity to Rust. The first input in a
 *  window is sent at once; later input in the same window is sent once, when
 *  the window ends (a trailing send). Rust's last-activity time is therefore
 *  never older than the real last input, so a lock can land at most 30 s late
 *  and never early. */
export const ACTIVITY_THROTTLE_MS = 30_000;

/** Parse the idle-minutes field. `null` when it isn't a whole number in range. */
export function parseIdleMinutes(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const n = Number(trimmed);
	if (!Number.isSafeInteger(n) || n < MIN_IDLE_MINUTES || n > MAX_IDLE_MINUTES) return null;
	return n;
}

/** Why a new PIN / passphrase is refused, or `null` when it's fine. */
export function secretProblem(secret: string): string | null {
	const chars = Array.from(secret).length;
	if (chars < MIN_SECRET_CHARS) return `Use ${MIN_SECRET_CHARS} characters or more.`;
	if (chars > MAX_SECRET_CHARS) return `Use ${MAX_SECRET_CHARS} characters or fewer.`;
	if (secret.trim().length === 0) return 'It can’t be only spaces.';
	return null;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** "atelier-mac, after 15 minutes away", under "Locked". */
export function lockMetaLine(
	status: Pick<AppLockStatus, 'host' | 'reason' | 'idleMinutes'>
): string {
	const host = status.host || 'This device';
	switch (status.reason) {
		case 'idle':
			return `${host}, after ${plural(status.idleMinutes, 'minute')} away`;
		case 'launch':
			return `${host}, since Ikenga opened`;
		case 'manual':
			return `${host}, with Lock now`;
		default:
			return host;
	}
}

/** "24 seconds", "5 minutes": what is left of a wait, rounded up. */
export function waitWords(ms: number): string {
	const s = Math.max(1, Math.ceil(ms / 1000));
	return s <= 90 ? plural(s, 'second') : plural(Math.ceil(s / 60), 'minute');
}

/** A refused code, in the screen's own words. Anything else the host says
 *  (it is still checking, say) is passed on. */
export function refusedLine(
	error: string | null,
	status: Pick<AppLockStatus, 'attemptsLeft' | 'retryInMs'>,
	what = 'That’s not the code.'
): string {
	if (status.retryInMs) return `${what} Try again in ${waitWords(status.retryInMs)}.`;
	if (error && !error.startsWith('Wrong PIN')) return error;
	return `${what} ${
		status.attemptsLeft === 1 ? 'One more try' : `${status.attemptsLeft} more tries`
	} before you have to wait.`;
}

/** What the lock does now, from what is really set. Opening Ikenga locks it
 *  only when locking while away is on, or when it was locked at quit. */
export function lockSummary(status: Pick<AppLockStatus, 'secretSet' | 'idleEnabled'>): string {
	if (!status.secretSet) return 'Hides your screen behind a code. Agents keep working underneath.';
	return status.idleEnabled
		? 'Locks when Ikenga opens, when you’re away, and when you choose Lock now. Agents keep working underneath.'
		: 'Locks only when you choose Lock now. If you quit while it’s locked, it opens locked. Agents keep working underneath.';
}

/** The steps for a forgotten code. Offered only while unlocked: the lock
 *  screen never shows them. */
export function forgottenSteps(
	where: { host: string; path: string | null; server: boolean },
	guide: string
): string {
	const file = where.path ?? 'app-lock.json, in Ikenga’s data folder';
	const steps = where.server
		? [
				'Ask the person who runs the server to do this. It ends the open terminals of everyone who uses it.',
				'Stop the Ikenga server.',
				`Delete this file on the server: ${file}`,
				'Start the server again, and sign in.',
			]
		: ['Quit Ikenga.', `Delete this file: ${file}`, 'Open Ikenga again.'];
	return [
		`Forgotten app lock, Ikenga on ${where.host}`,
		'',
		...steps.map((s, i) => `${i + 1}. ${s}`),
		'',
		'This removes the code and the lock’s settings. Your work and your secrets aren’t touched.',
		guide,
		'',
	].join('\n');
}

/** Throttle gate for activity reports. */
export function shouldReportActivity(lastSentMs: number | null, nowMs: number): boolean {
	return lastSentMs === null || nowMs - lastSentMs >= ACTIVITY_THROTTLE_MS;
}

/** How long until the trailing send for a throttle window that began at
 *  `lastSentMs`. */
export function trailingDelay(lastSentMs: number, nowMs: number): number {
	return Math.max(0, lastSentMs + ACTIVITY_THROTTLE_MS - nowMs);
}

/** Chi run states that are still going (the rest have ended). */
const RUN_GOING = new Set(['queued', 'running', 'awaiting_auth']);

/** How many `chi_list` rows are still going. */
export function countGoingRuns(rows: readonly { status: string }[]): number {
	return rows.filter((r) => RUN_GOING.has(r.status)).length;
}

/** "2 sessions and 1 run are still going." A terminal that is open isn't
 *  always working, so it says no more. `null` counts: the host couldn't say. */
export function stillGoingLine(sessions: number | null, runs: number | null): string {
	if (sessions === null || runs === null) return 'Agents keep working. The lock doesn’t stop them.';
	const going = [
		...(sessions > 0 ? [plural(sessions, 'session')] : []),
		...(runs > 0 ? [plural(runs, 'run')] : []),
	];
	if (going.length === 0) return 'Nothing is running.';
	return `${going.join(' and ')} ${sessions + runs === 1 ? 'is' : 'are'} still going. The lock doesn’t stop ${
		sessions + runs === 1 ? 'it' : 'them'
	}.`;
}
