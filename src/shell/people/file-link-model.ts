// WP-17: pure helpers for the outside-link UI (box-files). The form's expiry
// and passcode rules mirror the server's (`access::file_links::create_spec`):
// 1..=365 days or never, a passcode of 6..=128 characters. The server decides;
// these only explain a refusal before the round trip.

import type { AccessStatus, FileLinkView } from '@/lib/access/client';

import { ago, capital, clock, lastTime, until } from './when';

/** Expiry choices for "Get a link" (D-R1-8): default 7 days, "never" allowed. */
export const LINK_EXPIRY_CHOICES: ReadonlyArray<{ days: number | null; label: string }> = [
	{ days: 1, label: '1 day' },
	{ days: 7, label: '7 days' },
	{ days: 30, label: '30 days' },
	{ days: null, label: 'Never' },
];
export const DEFAULT_LINK_DAYS = 7;

export const PASSCODE_MIN = 6;
export const PASSCODE_MAX = 128;

/** Why this passcode can't be used, or `null` (empty = no passcode). */
export function passcodeProblem(passcode: string): string | null {
	if (passcode === '') return null;
	const n = Array.from(passcode).length;
	if (n < PASSCODE_MIN) return `Use at least ${PASSCODE_MIN} characters.`;
	if (n > PASSCODE_MAX) return `Use ${PASSCODE_MAX} characters or fewer.`;
	return null;
}

/** The create arm's expiry args for a choice (`null` days = never). */
export function expiryArgs(days: number | null): { expiresInDays: number } | { never: true } {
	return days === null ? { never: true } : { expiresInDays: days };
}

/** The create arm's args for the form's state; an empty passcode is omitted. */
export function createArgs(f: { path: string; days: number | null; passcode: string }) {
	return {
		path: f.path,
		...expiryArgs(f.days),
		...(f.passcode === '' ? {} : { passcode: f.passcode }),
	};
}

/** Whether to offer "Get a link" at all: only when the server turned it on and this is not a share. */
export function linksOffered(
	status: Pick<AccessStatus, 'fileLinksEnabled' | 'share'> | null | undefined
): boolean {
	return Boolean(status?.fileLinksEnabled) && !status?.share;
}

/** Whether the caller may use the admin "All links" view (the server decides). */
export function isLinksAdmin(
	status: Pick<AccessStatus, 'principal' | 'adminStrength'> | null | undefined
): boolean {
	return Boolean(status?.principal.isAdmin && status.adminStrength);
}

/** "On", "Locked until 15:10", "Expired", "Turned off by a server admin". */
export function linkState(l: FileLinkView): string {
	switch (l.state) {
		case 'live':
			return 'On';
		case 'locked':
			return l.lockedUntil ? `Locked until ${clock(l.lockedUntil)}` : 'Locked for a while';
		case 'paused':
			return 'Paused';
		case 'expired':
			return 'Expired';
		case 'revoked':
			return l.revokedReason === 'admin' ? 'Turned off by a server admin' : 'Turned off';
	}
}

/** When it stops working, or when it did. */
export function stopsWorking(l: FileLinkView, now: number): string {
	if (l.state === 'paused') return 'Doesn’t work now';
	const end = l.revokedAt ?? l.expiresAt;
	if (end === null) return 'Never';
	return capital(end > now ? until(end, now) : ago(end, now));
}

/** "3 times, last at 09:41". The server counts opens, not people. */
export function openedText(l: FileLinkView, now: number): string {
	const locked = l.state === 'locked' ? '. Too many wrong passcodes' : '';
	if (l.openCount === 0) return `Never${locked}`;
	const times = l.openCount === 1 ? 'Once' : `${l.openCount} times`;
	return `${times}${l.lastOpenedAt ? `, last ${lastTime(l.lastOpenedAt, now)}` : ''}${locked}`;
}

/** "reports, with a passcode", under the file's name. */
export function linkSubLine(l: Pick<FileLinkView, 'path' | 'hasPasscode'>): string {
	const folder = l.path.split('/').slice(0, -1).join('/') || '/';
	return `${folder}, ${l.hasPasscode ? 'with a passcode' : 'no passcode'}`;
}

/** Only a live, locked or paused link can still be turned off. */
export function canRevoke(link: Pick<FileLinkView, 'state' | 'revokedAt'>): boolean {
	return link.revokedAt === null && ['live', 'locked', 'paused'].includes(link.state);
}

/** Distinct owners of the rows, for the filter menu, by username. */
export function ownersOf(
	links: readonly { ownerPrincipalId: string; ownerUsername: string | null }[]
): { id: string; name: string }[] {
	const seen = new Map<string, string>();
	for (const l of links)
		if (!seen.has(l.ownerPrincipalId))
			seen.set(l.ownerPrincipalId, l.ownerUsername ?? l.ownerPrincipalId.slice(0, 8));
	return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Join a project root and a project-relative path into the absolute path the arm wants. */
export function absoluteFilePath(root: string | null | undefined, relative: string): string | null {
	if (!root) return null;
	const r = root.replace(/\/+$/, '');
	const p = relative.replace(/^\/+/, '');
	return r && p ? `${r}/${p}` : null;
}
