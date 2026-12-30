// The audit log: which entries to ask for, and how the loaded ones are
// filtered, grouped and joined. What each entry says is in `audit-words.ts`.
//
// The daemon or the server decides what the reader may see (G-ACCESS §6.7);
// everything here is presentation.

import type { AccessStatus, AuditFilter } from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';

import { browserName, inWords, from, who } from './audit-words';
import { clock, day } from './when';

export type AuditCategory = NonNullable<AuditFilter['category']>;

/** One `access_audit_list` row (camelCase; `detail` parsed). */
export interface AuditRow {
	seq: number;
	atMs: number;
	kind: string;
	category: AuditCategory;
	principalId: string | null;
	actorName: string | null;
	deviceId: string | null;
	deviceName: string | null;
	via: 'session' | 'device' | 'operator' | 'cli' | 'system';
	subjectPrincipalId: string | null;
	subjectName: string | null;
	subjectDeviceId: string | null;
	subjectDeviceName: string | null;
	projectKey: string | null;
	target: string | null;
	remoteAddr: string | null;
	userAgent: string | null;
	detail: Record<string, unknown> | null;
}

export interface AuditPage {
	rows: AuditRow[];
	nextBefore: number | null;
}

export const AUDIT_CATEGORIES: ReadonlyArray<{ id: AuditCategory; label: string }> = [
	{ id: 'permission', label: 'Answers to requests' },
	{ id: 'dispatch', label: 'Messages, runs and actions' },
	{ id: 'people', label: 'People, roles and links' },
	{ id: 'pairing', label: 'Devices' },
	{ id: 'access', label: 'Sign-ins, locks, keys and files' },
];

/** What "What happened" offers: the categories, and keys on their own. */
export const LOG_KINDS: ReadonlyArray<{ id: AuditCategory | 'keys'; label: string }> = [
	...AUDIT_CATEGORIES,
	{ id: 'keys', label: 'Saved keys only' },
];

const isKeyEntry = (row: AuditRow) => row.kind.startsWith('key.');

/** The filters over the loaded entries. */
export interface LogFilter {
	/** A principal id, or `all`. */
	who: string;
	/** A device id, or `all`. */
	device: string;
	kind: AuditCategory | 'keys' | 'all';
	q: string;
}

export const NO_FILTER: LogFilter = { who: 'all', device: 'all', kind: 'all', q: '' };

export const isFiltered = (f: LogFilter): boolean =>
	f.who !== 'all' || f.device !== 'all' || f.kind !== 'all' || f.q.trim() !== '';

/** Whether an entry passes. Person and device match who did it or whom it is
 *  about, as the server's own filter does. Search looks at the words shown. */
export function matches(row: AuditRow, f: LogFilter): boolean {
	if (f.who !== 'all' && row.principalId !== f.who && row.subjectPrincipalId !== f.who) {
		return false;
	}
	if (f.device !== 'all' && row.deviceId !== f.device && row.subjectDeviceId !== f.device) {
		return false;
	}
	if (f.kind === 'keys' ? !isKeyEntry(row) : f.kind !== 'all' && row.category !== f.kind) {
		return false;
	}
	const q = f.q.trim().toLowerCase();
	if (!q) return true;
	const said = inWords(row);
	const place = from(row);
	return [
		said.what,
		said.about,
		who(row).name,
		place.name,
		place.address,
		browserName(row.userAgent),
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase()
		.includes(q);
}

export interface Option {
	id: string;
	label: string;
}

function options(pairs: Iterable<[string | null, string | null]>): Option[] {
	const names = new Map<string, string>();
	for (const [id, name] of pairs) {
		if (id && (name || !names.has(id))) names.set(id, name ?? id.slice(0, 8));
	}
	return [...names]
		.map(([id, label]) => ({ id, label }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

/** The people in these entries: who did something, or whom it was about. */
export const peopleIn = (rows: readonly AuditRow[]): Option[] =>
	options(
		rows.flatMap(
			(r): Array<[string | null, string | null]> => [
				[r.principalId, r.actorName],
				[r.subjectPrincipalId, r.subjectName],
			]
		)
	);

export const devicesIn = (rows: readonly AuditRow[]): Option[] =>
	options(
		rows.flatMap(
			(r): Array<[string | null, string | null]> => [
				[r.deviceId, r.deviceName],
				[r.subjectDeviceId, r.subjectDeviceName],
			]
		)
	);

export interface Day {
	title: string;
	rows: AuditRow[];
}

/** By calendar day, in the order they came: newest first. */
export function byDay(rows: readonly AuditRow[], now: number): Day[] {
	const days: Array<Day & { key: number }> = [];
	const today = new Date(now).setHours(0, 0, 0, 0);
	const yesterday = new Date(today).setDate(new Date(today).getDate() - 1);
	for (const r of rows) {
		const key = new Date(r.atMs).setHours(0, 0, 0, 0);
		const last = days[days.length - 1];
		if (last?.key === key) {
			last.rows.push(r);
			continue;
		}
		const title = key === today ? 'Today' : key === yesterday ? 'Yesterday' : day(r.atMs, now);
		days.push({ key, title, rows: [r] });
	}
	return days;
}

/** "14:32", "yesterday, 14:05" or "18 September, 09:00". */
export function whenLabel(atMs: number, now: number): string {
	const [{ title }] = byDay([{ atMs } as AuditRow], now);
	return title === 'Today' ? clock(atMs) : `${title}, ${clock(atMs)}`;
}

/** A fresh first page, with the older entries already loaded kept under it.
 *  When the two don't meet, some would be missing in between, so only the fresh
 *  ones stay. */
export function refreshed(kept: AuditPage | null, fresh: AuditPage): AuditPage {
	const newest = kept?.rows[0]?.seq;
	const oldest = fresh.rows[fresh.rows.length - 1]?.seq;
	if (!kept || newest === undefined || oldest === undefined || fresh.nextBefore === null) {
		return fresh;
	}
	if (oldest > newest) return fresh;
	const older = kept.rows.filter((r) => r.seq < oldest);
	return older.length > 0
		? { rows: [...fresh.rows, ...older], nextBefore: kept.nextBefore }
		: fresh;
}

export const olderAdded = (kept: AuditPage, older: AuditPage): AuditPage => ({
	rows: [...kept.rows, ...older.rows],
	nextBefore: older.nextBefore,
});

/** What to ask the server for. Without a project: everything the reader may
 *  see, which the server decides. */
export function projectFilter(status: AccessStatus, projectId: string | null): AuditFilter {
	return projectId ? { projectKey: `${status.principal.principalId}/${projectId}` } : {};
}

/** What an export asks for: every entry that matches, loaded or not. */
export function exportFilter(base: AuditFilter, f: LogFilter): AuditFilter {
	const out: AuditFilter = { ...base };
	if (f.who !== 'all') out.who = f.who;
	if (f.device !== 'all') out.device = f.device;
	if (f.kind === 'keys') out.kind = 'key.*';
	else if (f.kind !== 'all') out.category = f.kind;
	if (f.q.trim()) out.q = f.q.trim();
	return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `ikenga-audit-<YYYY-MM-DD>.jsonl`. */
export function exportFileName(now: number): string {
	const d = new Date(now);
	return `ikenga-audit-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.jsonl`;
}

/** Why this reader can't open the log, or `null`. Reading needs `settings` in
 *  your own workspace: a sign-in, or a device with full control. */
export function auditReadReason(status: AccessStatus | null): string | null {
	if (!status) return null;
	if (status.share) {
		return 'The audit log is part of your own workspace. This is a project someone shared with you.';
	}
	if (status.caps.includes('settings')) return null;
	const needs =
		'The audit log needs full control. Open it on the computer Ikenga runs on, or on a device with full control.';
	return status.credential.via === 'device'
		? `This device may ${TIER_WORDS[status.credential.tier].may}. ${needs}`
		: needs;
}

/** Whether a damaged log can be repaired from here (§6.4: one person's Ikenga,
 *  and its own window). */
export function canReseal(status: AccessStatus | null): boolean {
	return status?.tier === 't0' && status.credential.via === 'operator';
}
