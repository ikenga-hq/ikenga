// A per-package cooldown shared by the host's confirmation dialogs (links and
// agent-send). A page can fire a confirmation again the instant one closes, so
// without this it could ask over and over until the person clicks the
// allow-button just to be rid of it.
//
// Rule (per package, so one package nagging never blocks another):
//   * after a Cancel, refuse that package's requests for a spell that GROWS
//     with each further Cancel in the same minute — a real second click soon
//     after a Cancel is rare, so this costs an honest package almost nothing;
//   * after an allow (Open / Send / Copy), only a short pause, enough to stop a
//     burst of stacked dialogs.
// A refused request resolves as if the person had dismissed it, so the caller
// treats it as "not allowed".

/** Growing refusal after each Cancel within the window, by count. */
const CANCEL_STEPS_MS = [5_000, 15_000, 30_000, 60_000];
/** Short pause after an allow, just to prevent stacking. */
const ALLOW_PAUSE_MS = 600;
/** Cancels are counted as "recent" within this window. */
const WINDOW_MS = 60_000;

const cancelsByKey = new Map<string, number[]>();
const allowPauseUntil = new Map<string, number>();

function recentCancels(key: string, now: number): number[] {
	return (cancelsByKey.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
}

/** Milliseconds a package's next request should still be refused (0 = allowed). */
export function cooldownRemaining(key: string, now: number = Date.now()): number {
	let remaining = Math.max(0, (allowPauseUntil.get(key) ?? 0) - now);
	const times = recentCancels(key, now);
	if (times.length > 0) {
		const step = CANCEL_STEPS_MS[Math.min(times.length, CANCEL_STEPS_MS.length) - 1] ?? 0;
		remaining = Math.max(remaining, times[times.length - 1] + step - now);
	}
	return Math.max(0, remaining);
}

/** Record a Cancel for `key`, growing its cooldown. */
export function recordCancel(key: string, now: number = Date.now()): void {
	const times = recentCancels(key, now);
	times.push(now);
	cancelsByKey.set(key, times);
}

/** Record an allow (Open / Send / Copy) for `key` — a short pause only. */
export function recordAllow(key: string, now: number = Date.now()): void {
	allowPauseUntil.set(key, now + ALLOW_PAUSE_MS);
}

/** Test-only: forget all cooldown state. */
export function __resetCooldowns(): void {
	cancelsByKey.clear();
	allowPauseUntil.clear();
}

export const COOLDOWN_FIRST_CANCEL_MS = CANCEL_STEPS_MS[0];
