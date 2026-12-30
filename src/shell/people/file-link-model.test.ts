import { describe, expect, it } from 'vitest';

import type { FileLinkView } from '@/lib/access/client';

import {
	absoluteFilePath,
	canRevoke,
	createArgs,
	DEFAULT_LINK_DAYS,
	expiryArgs,
	isLinksAdmin,
	LINK_EXPIRY_CHOICES,
	linkState,
	linkSubLine,
	linksOffered,
	openedText,
	ownersOf,
	passcodeProblem,
	stopsWorking,
} from './file-link-model';

describe('expiry', () => {
	it('offers 1 / 7 / 30 days and never, defaulting to 7', () => {
		expect(LINK_EXPIRY_CHOICES.map((c) => c.days)).toEqual([1, 7, 30, null]);
		expect(DEFAULT_LINK_DAYS).toBe(7);
	});
	it('sends days, or never', () => {
		expect(expiryArgs(30)).toEqual({ expiresInDays: 30 });
		expect(expiryArgs(null)).toEqual({ never: true });
	});
});

describe('what a link says about itself', () => {
	const now = new Date(2026, 5, 10, 12).getTime();
	const link = (over: Partial<FileLinkView> = {}): FileLinkView => ({
		linkId: 'l',
		name: 'a.md',
		path: '/srv/reports/a.md',
		previewKind: 'text',
		createdAt: 1,
		expiresAt: null,
		revokedAt: null,
		revokedReason: null,
		hasPasscode: false,
		lockedUntil: null,
		openCount: 0,
		downloadCount: 0,
		firstOpenedAt: null,
		lastOpenedAt: null,
		state: 'live',
		...over,
	});
	it('its state, and who turned it off', () => {
		expect(linkState(link())).toBe('On');
		expect(linkState(link({ state: 'locked', lockedUntil: now }))).toMatch(/^Locked until /);
		expect(linkState(link({ state: 'paused' }))).toBe('Paused');
		expect(linkState(link({ state: 'expired' }))).toBe('Expired');
		expect(linkState(link({ state: 'revoked', revokedReason: 'owner' }))).toBe('Turned off');
		expect(linkState(link({ state: 'revoked', revokedReason: 'admin' }))).toBe(
			'Turned off by a server admin'
		);
	});
	it('when it stops, or stopped', () => {
		expect(stopsWorking(link(), now)).toBe('Never');
		expect(stopsWorking(link({ expiresAt: now + 6 * 86_400_000 }), now)).toBe('In 6 days');
		expect(stopsWorking(link({ expiresAt: now - 5 * 86_400_000 }), now)).toBe('5 days ago');
		expect(stopsWorking(link({ state: 'paused' }), now)).toBe('Doesn’t work now');
		// Turned off before its end date: the day it was turned off.
		expect(
			stopsWorking(link({ expiresAt: now + 86_400_000, revokedAt: now - 3 * 86_400_000 }), now)
		).toBe('3 days ago');
	});
	it('how often it was opened, never by whom', () => {
		expect(openedText(link(), now)).toBe('Never');
		expect(openedText(link({ state: 'locked' }), now)).toBe('Never. Too many wrong passcodes');
		expect(openedText(link({ openCount: 1, lastOpenedAt: now - 86_400_000 }), now)).toBe(
			'Once, last yesterday'
		);
		expect(openedText(link({ openCount: 3, lastOpenedAt: now }), now)).toMatch(
			/^3 times, last at /
		);
	});
	it('where the file is', () => {
		expect(linkSubLine(link())).toBe('/srv/reports, no passcode');
		expect(linkSubLine(link({ hasPasscode: true }))).toBe('/srv/reports, with a passcode');
	});
});

describe('passcode', () => {
	it('is optional and 6..128 characters', () => {
		expect(passcodeProblem('')).toBeNull();
		expect(passcodeProblem('12345')).toMatch(/at least 6/);
		expect(passcodeProblem('123456')).toBeNull();
		expect(passcodeProblem('x'.repeat(128))).toBeNull();
		expect(passcodeProblem('x'.repeat(129))).toMatch(/128 characters or fewer/);
	});
	it('counts characters, not UTF-16 units', () => {
		expect(passcodeProblem('😀'.repeat(6))).toBeNull();
	});
});

describe('create args', () => {
	it('omits an empty passcode', () => {
		expect(createArgs({ path: '/h/a.pdf', days: 7, passcode: '' })).toEqual({
			path: '/h/a.pdf',
			expiresInDays: 7,
		});
		expect(createArgs({ path: '/h/a.pdf', days: null, passcode: 'secret1' })).toEqual({
			path: '/h/a.pdf',
			never: true,
			passcode: 'secret1',
		});
	});
});

describe('visibility', () => {
	it('offers links only when the server enabled them and outside a share', () => {
		expect(linksOffered(undefined)).toBe(false);
		expect(linksOffered({ fileLinksEnabled: false, share: null })).toBe(false);
		expect(linksOffered({ fileLinksEnabled: true, share: null })).toBe(true);
		expect(
			linksOffered({
				fileLinksEnabled: true,
				share: {
					projectKey: 'k',
					projectName: 'n',
					ownerUsername: 'o',
					role: 'guest',
					scope: 'artifact',
				},
			})
		).toBe(false);
	});
	it('shows the admin view to an admin at admin strength only', () => {
		const p = (isAdmin: boolean) => ({ principalId: 'p', username: 'u', isAdmin });
		expect(isLinksAdmin({ principal: p(true), adminStrength: true })).toBe(true);
		expect(isLinksAdmin({ principal: p(true), adminStrength: false })).toBe(false);
		expect(isLinksAdmin({ principal: p(false), adminStrength: true })).toBe(false);
		expect(isLinksAdmin(null)).toBe(false);
	});
});

describe('list helpers', () => {
	it('revokes only live, locked or paused links', () => {
		expect(canRevoke({ state: 'live', revokedAt: null })).toBe(true);
		expect(canRevoke({ state: 'locked', revokedAt: null })).toBe(true);
		expect(canRevoke({ state: 'paused', revokedAt: null })).toBe(true);
		expect(canRevoke({ state: 'expired', revokedAt: null })).toBe(false);
		expect(canRevoke({ state: 'revoked', revokedAt: 5 })).toBe(false);
	});
	it('lists owners', () => {
		const rows = [
			{ ownerPrincipalId: 'a', ownerUsername: 'ada' },
			{ ownerPrincipalId: 'b', ownerUsername: null },
			{ ownerPrincipalId: 'a', ownerUsername: 'ada' },
		];
		expect(ownersOf(rows)).toEqual([
			{ id: 'a', name: 'ada' },
			{ id: 'b', name: 'b' },
		]);
	});
	it('joins a root and a relative path', () => {
		expect(absoluteFilePath('/h/p/', 'a/b.pdf')).toBe('/h/p/a/b.pdf');
		expect(absoluteFilePath(null, 'a')).toBeNull();
	});
});
