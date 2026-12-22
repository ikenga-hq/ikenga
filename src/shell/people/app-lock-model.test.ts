import { describe, expect, it } from 'vitest';

import {
	ACTIVITY_THROTTLE_MS,
	countGoingRuns,
	lockMetaLine,
	parseIdleMinutes,
	forgottenSteps,
	lockSummary,
	refusedLine,
	secretProblem,
	shouldReportActivity,
	stillGoingLine,
	trailingDelay,
	waitWords,
} from './app-lock-model';

describe('parseIdleMinutes', () => {
	it('accepts whole minutes in range', () => {
		expect(parseIdleMinutes('15')).toBe(15);
		expect(parseIdleMinutes(' 1 ')).toBe(1);
		expect(parseIdleMinutes('1440')).toBe(1440);
	});

	it('refuses zero, fractions, text and out-of-range values', () => {
		for (const raw of ['0', '1.5', 'ten', '', '-3', '1441']) {
			expect(parseIdleMinutes(raw), raw).toBeNull();
		}
	});
});

describe('secretProblem', () => {
	it('matches the Rust limits', () => {
		expect(secretProblem('123')).toMatch(/4 characters or more/);
		expect(secretProblem('    ')).toMatch(/spaces/);
		expect(secretProblem('1234')).toBeNull();
		expect(secretProblem('x'.repeat(257))).toMatch(/256 characters or fewer/);
	});

	it('counts characters, not UTF-16 units', () => {
		expect(secretProblem('😀😀😀')).not.toBeNull();
		expect(secretProblem('😀😀😀😀')).toBeNull();
	});
});

describe('what the lock screen says', () => {
	it('which computer, and why it locked', () => {
		const at = (reason: 'idle' | 'launch' | 'manual', idleMinutes = 15, host = 'atelier') =>
			lockMetaLine({ host, reason, idleMinutes });
		expect(at('idle')).toBe('atelier, after 15 minutes away');
		expect(at('idle', 1)).toBe('atelier, after 1 minute away');
		expect(at('launch')).toBe('atelier, since Ikenga opened');
		expect(at('manual', 15, '')).toBe('This device, with Lock now');
	});

	it('a refused code: tries left, then the wait, in words', () => {
		const said = (attemptsLeft: number, retryInMs: number | null = null, error = 'Wrong PIN. x') =>
			refusedLine(error, { attemptsLeft, retryInMs });
		expect(said(2)).toBe('That’s not the code. 2 more tries before you have to wait.');
		expect(said(1)).toBe('That’s not the code. One more try before you have to wait.');
		expect(said(3, 23_400)).toBe('That’s not the code. Try again in 24 seconds.');
		// It wasn't refused as wrong, so it isn't called wrong.
		expect(said(3, null, 'Still checking the last entry.')).toBe('Still checking the last entry.');
	});

	it('waits round up', () => {
		expect(waitWords(1)).toBe('1 second');
		expect(waitWords(60_000)).toBe('60 seconds');
		expect(waitWords(5 * 60_000)).toBe('5 minutes');
		expect(waitWords(14 * 60_000 + 1)).toBe('15 minutes');
	});

	it('what is still going', () => {
		expect(stillGoingLine(2, 1)).toBe(
			'2 sessions and 1 run are still going. The lock doesn’t stop them.'
		);
		expect(stillGoingLine(1, 0)).toBe('1 session is still going. The lock doesn’t stop it.');
		expect(stillGoingLine(0, 1)).toBe('1 run is still going. The lock doesn’t stop it.');
		expect(stillGoingLine(0, 0)).toBe('Nothing is running.');
		expect(stillGoingLine(null, 1)).toBe('Agents keep working. The lock doesn’t stop them.');
	});
});

describe('what Settings says', () => {
	it('opening Ikenga locks it only when locking while away is on', () => {
		expect(lockSummary({ secretSet: true, idleEnabled: true })).toContain('when Ikenga opens');
		const manual = lockSummary({ secretSet: true, idleEnabled: false });
		expect(manual).toContain('only when you choose Lock now');
		expect(manual).not.toContain('when Ikenga opens');
	});

	it('the steps name the file, and on a server who has to do it', () => {
		const here = forgottenSteps(
			{ host: 'atelier', path: '/x/app-lock.json', server: false },
			'URL'
		);
		expect(here).toContain('1. Quit Ikenga.\n2. Delete this file: /x/app-lock.json\n3. Open');
		expect(here).toContain('URL');
		const there = forgottenSteps({ host: 'box', path: null, server: true }, 'URL');
		expect(there).toContain('person who runs the server');
		expect(there).toContain('app-lock.json, in Ikenga’s data folder');
	});
});

describe('activity throttle', () => {
	it('reports the first activity and then at most once per window', () => {
		expect(shouldReportActivity(null, 0)).toBe(true);
		expect(shouldReportActivity(0, ACTIVITY_THROTTLE_MS - 1)).toBe(false);
		expect(shouldReportActivity(0, ACTIVITY_THROTTLE_MS)).toBe(true);
	});

	it('schedules the trailing send for the end of the throttle window', () => {
		expect(trailingDelay(1_000, 1_000)).toBe(ACTIVITY_THROTTLE_MS);
		expect(trailingDelay(1_000, 21_000)).toBe(ACTIVITY_THROTTLE_MS - 20_000);
		expect(trailingDelay(0, ACTIVITY_THROTTLE_MS + 5)).toBe(0);
	});
});

describe('counting runs', () => {
	it('counts queued, running and awaiting-auth runs, not finished ones', () => {
		const statuses = [
			'queued',
			'running',
			'awaiting_auth',
			'done',
			'failed',
			'cancelled',
			'timed_out',
		];
		expect(countGoingRuns(statuses.map((status) => ({ status })))).toBe(3);
	});
});
