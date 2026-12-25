import { afterEach, expect, it, vi } from 'vitest';
import { pauseFor, timed } from './git-pace';

afterEach(() => vi.useRealTimers());

it('waits longer where reading takes long, and never less than before', async () => {
	vi.useFakeTimers();
	const reads = (key: string, ms: number, fails = false) => {
		const r = timed(
			key,
			() => new Promise((ok, no) => setTimeout(() => (fails ? no(new Error('no')) : ok(1)), ms))
		).catch(() => {});
		vi.advanceTimersByTime(ms);
		return r;
	};
	expect(pauseFor('p', 5000)).toBe(5000);
	await reads('p', 40);
	expect(pauseFor('p', 5000)).toBe(5000);
	await reads('p', 900);
	expect(pauseFor('p', 5000)).toBe(9000);
	expect(pauseFor('another', 5000)).toBe(5000);
	// One that gave up after its time counts as well.
	await reads('p', 5000, true);
	expect(pauseFor('p', 5000)).toBe(50_000);
	await reads('p', 100);
	expect(pauseFor('p', 5000)).toBe(5000);
});
