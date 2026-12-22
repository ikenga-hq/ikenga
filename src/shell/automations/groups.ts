// What an automation's state is called and where its row goes. Home, the
// sidebar and the page use these words, so "1 failed" is one everywhere.

import type { AutomationRow } from './types';

export type RunOutcome = 'never' | 'running' | 'fine' | 'failed' | 'skipped' | 'other';

export function outcomeOf(r: Pick<AutomationRow, 'lastStatus'>): RunOutcome {
	switch (r.lastStatus?.trim().toLowerCase()) {
		case undefined:
		case '':
			return 'never';
		case 'running':
			return 'running';
		case 'ok':
		case 'done':
		case 'success':
		case 'completed':
			return 'fine';
		case 'error':
		case 'fail':
		case 'failed':
		case 'timeout':
		case 'timed_out':
		case 'timed-out':
			return 'failed';
		case 'skipped':
			return 'skipped';
		default:
			return 'other';
	}
}

export type AutomationGroup = 'failed' | 'scheduled' | 'paused' | 'package';

export function groupOf(r: AutomationRow): AutomationGroup {
	if (r.source !== 'agent-ops') return 'package';
	// A paused one won't fail again until you resume it.
	if (r.paused) return 'paused';
	return outcomeOf(r) === 'failed' ? 'failed' : 'scheduled';
}

export const failedCount = (rows: readonly AutomationRow[]) =>
	rows.filter((r) => groupOf(r) === 'failed').length;

/** One word for a narrow place. Nothing when there is nothing to say. */
export function rowState(r: AutomationRow): string | null {
	if (r.paused) return 'paused';
	const outcome = outcomeOf(r);
	return outcome === 'failed' ? 'failed' : outcome === 'running' ? 'running now' : null;
}

/** "Last run was fine". */
export function lastRunText(r: AutomationRow): string {
	switch (outcomeOf(r)) {
		case 'never':
			return 'Hasn’t run yet';
		case 'running':
			return 'Running now';
		case 'fine':
			return 'Last run was fine';
		case 'failed':
			return 'Last run failed';
		case 'skipped':
			return 'Last run was skipped';
		case 'other':
			return `Last run: ${r.lastStatus}`;
	}
}

const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "Lagos time", when the clock it follows isn't this computer's. */
export function zoneText(timezone: string, here = HERE): string | null {
	if (timezone === here) return null;
	return `${timezone.split('/').pop()?.replace(/_/g, ' ')} time`;
}

/** "Every day at 02:00, Lagos time". */
export function whenText(r: AutomationRow): string {
	if (!r.cronWords) return 'Starts when something asks for it';
	const timed = /\d\d:\d\d/.test(r.cronWords);
	return [r.cronWords, timed ? zoneText(r.timezone) : null].filter(Boolean).join(', ');
}

export function tookText(ms: number): string {
	if (ms < 1000) return 'Under a second';
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	const min = Math.floor(s / 60);
	return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}
