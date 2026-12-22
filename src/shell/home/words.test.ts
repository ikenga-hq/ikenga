import { describe, expect, it } from 'vitest';
import type { OpenSession, PastSession } from './home-data';
import { doingText, headingFor, lasting, sublineFor } from './words';

const NOW = new Date(2026, 11, 22, 12, 0).getTime();
const MIN = 60_000;
const open = (doing: OpenSession['doing']): OpenSession => ({
	key: 'k',
	name: '@lead',
	about: null,
	engine: 'claude',
	doing,
	terminalId: 't',
	conversationId: null,
});
const past = (when: PastSession['when']): PastSession => ({
	key: 'p',
	name: '@docs',
	about: null,
	when,
	resume: { terminalId: 't' },
	ref: 't',
});

describe('headingFor', () => {
	it('is the count in words, and never says "nothing" without knowing', () => {
		expect(headingFor({ count: 3, state: 'ready' })).toBe('Three things need you');
		expect(headingFor({ count: 1, state: 'ready' })).toBe('One thing needs you');
		expect(headingFor({ count: 14, state: 'ready' })).toBe('14 things need you');
		expect(headingFor({ count: 0, state: 'ready' })).toBe('Nothing needs you');
		expect(headingFor({ count: 0, state: 'loading' })).toBe('Checking what needs you…');
		expect(headingFor({ count: 0, state: 'failed' })).toBe("Couldn't check what needs you");
		// The last good list is still shown, so its count still stands.
		expect(headingFor({ count: 2, state: 'failed' })).toBe('Two things need you');
	});
});

describe('sublineFor', () => {
	const none = { open: [], past: [], next: null, now: NOW };
	it('says what is working, else what is open, else when the last one ended', () => {
		const working = open({ kind: 'working', tool: null, since: NOW });
		const idle = open({ kind: 'idle', since: NOW });
		expect(sublineFor({ ...none, open: [working, working, idle] })).toBe('Two agents are working.');
		expect(sublineFor({ ...none, open: [idle] })).toBe('One session is open.');
		expect(sublineFor({ ...none, past: [past({ ended: NOW - 40 * MIN })] })).toBe(
			'The last session ended 40 mins ago.'
		);
		// Only its start is known: don't claim an end.
		expect(sublineFor({ ...none, past: [past({ started: NOW - 40 * MIN })] })).toBeNull();
		expect(sublineFor(none)).toBeNull();
	});

	it('names the next scheduled run only within a day', () => {
		const at = new Date(2026, 11, 23, 2, 0).getTime();
		expect(sublineFor({ ...none, next: { name: 'Catalogue sync', at } })).toMatch(
			/^Catalogue sync runs tomorrow at /
		);
		expect(sublineFor({ ...none, next: { name: 'x', at: NOW + 3 * 24 * 60 * MIN } })).toBeNull();
		expect(sublineFor({ ...none, next: { name: 'x', at: NOW - MIN } })).toBeNull();
	});
});

it('doingText says what the agent is in, and for how long', () => {
	expect(doingText({ kind: 'working', tool: 'Bash', since: NOW - 3 * MIN }, NOW)).toBe(
		'running a command · 3 min'
	);
	expect(doingText({ kind: 'working', tool: 'mcp__x', since: NOW }, NOW)).toBe(
		'using mcp__x · less than a minute'
	);
	expect(doingText({ kind: 'silent', since: NOW - 14 * MIN }, NOW)).toBe('no activity for 14 min');
	expect(lasting(80 * MIN)).toBe('1 h 20 min');
});
