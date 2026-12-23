import { beforeEach, describe, expect, it } from 'vitest';
import { __resetCooldowns, cooldownRemaining, recordAllow, recordCancel } from './confirm-cooldown';

beforeEach(() => __resetCooldowns());

describe('confirm cooldown', () => {
	it('allows when nothing has happened', () => {
		expect(cooldownRemaining('a', 1000)).toBe(0);
	});

	it('refuses ~5s after a Cancel, then grows with each further Cancel in the minute', () => {
		recordCancel('a', 0);
		expect(cooldownRemaining('a', 0)).toBe(5_000);
		expect(cooldownRemaining('a', 4_999)).toBe(1);
		expect(cooldownRemaining('a', 5_000)).toBe(0);
		// second cancel within the minute → longer
		recordCancel('a', 6_000);
		expect(cooldownRemaining('a', 6_000)).toBe(15_000);
		// third → longer still
		recordCancel('a', 7_000);
		expect(cooldownRemaining('a', 7_000)).toBe(30_000);
	});

	it('only a short pause after an allow', () => {
		recordAllow('a', 1_000);
		expect(cooldownRemaining('a', 1_000)).toBe(600);
		expect(cooldownRemaining('a', 1_600)).toBe(0);
	});

	it('is per-package: one package nagging does not block another', () => {
		recordCancel('a', 0);
		expect(cooldownRemaining('a', 0)).toBe(5_000);
		expect(cooldownRemaining('b', 0)).toBe(0);
	});

	it('forgets cancels older than a minute', () => {
		recordCancel('a', 0);
		// a cancel 61s later sees no recent prior → back to the first step
		recordCancel('a', 61_000);
		expect(cooldownRemaining('a', 61_000)).toBe(5_000);
	});
});
