import { describe, expect, it } from 'vitest';

import { projectAccess } from '@/lib/access/words';

import { ago, lastTime, until } from './when';

const now = new Date(2026, 5, 10, 12, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('times', () => {
	it('ago', () => {
		expect(ago(now + 5_000, now)).toBe('just now');
		expect(ago(now - MIN, now)).toBe('1 minute ago');
		expect(ago(now - 12 * MIN, now)).toBe('12 minutes ago');
		expect(ago(now - 3 * HOUR, now)).toBe('3 hours ago');
		expect(ago(now - 18 * HOUR, now)).toMatch(/^yesterday, /);
		expect(ago(now - 41 * DAY, now)).toBe('41 days ago');
	});
	it('until, by the calendar', () => {
		expect(until(now, now)).toBe('ended');
		expect(until(now + HOUR, now)).toMatch(/^today, /);
		expect(until(now + 20 * HOUR, now)).toMatch(/^tomorrow, /);
		expect(until(now + 9 * DAY, now)).toBe('in 9 days');
	});
	it('last', () => {
		expect(lastTime(now - HOUR, now)).toMatch(/^at /);
		expect(lastTime(now - DAY, now)).toBe('yesterday');
		expect(lastTime(now - 9 * DAY, now)).toMatch(/^on /);
	});
});

describe('what a role gives', () => {
	it('says nobody but the owner starts agents, and that writing needs reading', () => {
		expect(projectAccess(['files', 'sessions', 'dispatch', 'approve'])).toEqual({
			can: 'read files, watch sessions, change files and answer requests',
			cannot: 'start agents, manage Ngwa or change project settings',
		});
		expect(projectAccess(['dispatch']).can).toBe('');
		expect(projectAccess(['secrets', 'files']).can).toBe('read files');
	});
});
