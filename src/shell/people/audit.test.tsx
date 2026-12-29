// Settings › Audit log: what is asked of the server, what is only filtered
// here, and the states that must not be mixed up.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessAuditList: vi.fn(),
	accessAuditExport: vi.fn(),
	accessAuditReseal: vi.fn(),
	save: vi.fn(),
	isTauri: vi.fn(() => false),
	isBrowserHost: vi.fn(() => false),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: mocks.accessStatus,
	accessAuditList: mocks.accessAuditList,
	accessAuditExport: mocks.accessAuditExport,
	accessAuditReseal: mocks.accessAuditReseal,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: vi.fn(), save: mocks.save }));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isTauri: mocks.isTauri,
	isBrowserHost: mocks.isBrowserHost,
}));

import type { AccessStatus } from '@/lib/access/client';
import { installPersonOnly } from '@/lib/person-only';

import { AuditTab } from './audit';
import {
	type AuditRow,
	auditReadReason,
	byDay,
	canReseal,
	exportFileName,
	exportFilter,
	matches,
	NO_FILTER,
	olderAdded,
	peopleIn,
	projectFilter,
	refreshed,
	whenLabel,
} from './audit-model';

const OWNER = '01890a5d-ac96-774b-bcce-b302099a8057';
const ADA = '01890a5d-ac96-774b-bcce-b302099a8001';
const ALL_CAPS = [
	'files',
	'sessions',
	'dispatch',
	'approve',
	'install',
	'settings',
	'secrets',
] as AccessStatus['caps'];

function t0Status(over: Partial<AccessStatus> = {}): AccessStatus {
	return {
		tier: 't0',
		store: 'ok',
		principal: { principalId: OWNER, username: 'nedjamez', isAdmin: false },
		credential: { via: 'operator', deviceId: 'host', tier: 'full' },
		caps: ALL_CAPS,
		adminStrength: true,
		publicUrl: null,
		sharingEnabled: false,
		share: null,
		...over,
	};
}

function row(over: Partial<AuditRow>): AuditRow {
	return {
		seq: 1,
		atMs: Date.now(),
		kind: 'app.locked',
		category: 'access',
		principalId: OWNER,
		actorName: 'nedjamez',
		deviceId: 'host',
		deviceName: 'ned-desktop',
		via: 'operator',
		subjectPrincipalId: null,
		subjectName: null,
		subjectDeviceId: null,
		subjectDeviceName: null,
		projectKey: null,
		target: null,
		remoteAddr: null,
		userAgent: null,
		detail: {},
		...over,
	};
}

const ROWS: AuditRow[] = [
	row({
		seq: 4,
		kind: 'permission.decided',
		category: 'permission',
		target: 'Claude wants to use Bash',
		detail: { decision: 'allow_once' },
	}),
	row({
		seq: 3,
		kind: 'dispatch.sent',
		category: 'dispatch',
		principalId: ADA,
		actorName: 'ada',
		deviceId: 'pixel',
		deviceName: 'Pixel 9',
		via: 'device',
		target: 'pty · 3',
	}),
	row({
		seq: 2,
		kind: 'pair.allowed',
		category: 'pairing',
		target: 'Pixel 9',
		subjectDeviceId: 'pixel',
		detail: { tier: 'view' },
	}),
	row({ seq: 1, kind: 'vault.locked', category: 'access', target: 'workspace' }),
];
const page = (rows: AuditRow[], nextBefore: number | null = null) => ({ rows, nextBefore });
const seqs = () =>
	[...document.querySelectorAll('[data-seq]')].map((e) => e.getAttribute('data-seq'));
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
	mocks.accessStatus.mockResolvedValue(t0Status());
	mocks.accessAuditList.mockResolvedValue(page(ROWS));
	URL.createObjectURL = vi.fn(() => 'blob:x');
	URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
	mocks.isTauri.mockReturnValue(false);
	mocks.isBrowserHost.mockReturnValue(false);
});

describe('the entries', () => {
	it('groups by calendar day, newest first', () => {
		const now = new Date(2026, 2, 10, 12).getTime();
		const at = (d: number, h: number) => row({ atMs: new Date(2026, 2, d, h).getTime() });
		const days = byDay([at(10, 9), at(10, 1), at(9, 23), at(3, 5)], now);
		expect(days.map((d) => d.rows.length)).toEqual([2, 1, 1]);
		expect(days.map((d) => d.title).slice(0, 2)).toEqual(['Today', 'Yesterday']);
		expect(days[2].title).toMatch(/3/);
		expect(whenLabel(at(9, 23).atMs, now)).toMatch(/^Yesterday, /);
	});

	it('matches who did it and whom it was about, and searches the words shown', () => {
		const about = row({ principalId: ADA, actorName: 'ada', subjectPrincipalId: OWNER });
		expect(matches(about, { ...NO_FILTER, who: OWNER })).toBe(true);
		expect(matches(about, { ...NO_FILTER, who: 'x' })).toBe(false);
		expect(matches(ROWS[2], { ...NO_FILTER, device: 'pixel' })).toBe(true);
		expect(matches(ROWS[1], { ...NO_FILTER, kind: 'pairing' })).toBe(false);
		const used = row({ kind: 'key.used', target: 'K', detail: { how: 'app' } });
		expect(matches(used, { ...NO_FILTER, kind: 'keys' })).toBe(true);
		expect(matches(used, { ...NO_FILTER, kind: 'access' })).toBe(true);
		expect(matches(ROWS[3], { ...NO_FILTER, kind: 'keys' })).toBe(false);
		expect(exportFilter({}, { ...NO_FILTER, kind: 'keys' })).toEqual({ kind: 'key.*' });
		expect(matches(ROWS[0], { ...NO_FILTER, q: 'let claude' })).toBe(true);
		expect(matches(ROWS[0], { ...NO_FILTER, q: 'allow_once' })).toBe(false);
		expect(new Set(peopleIn([about]).map((o) => o.id))).toEqual(new Set([ADA, OWNER]));
	});

	it('keeps older entries on a refresh only when nothing is missing in between', () => {
		const r = (seq: number) => row({ seq, atMs: seq });
		const kept = page([r(9), r(8), r(3), r(2)], 2);
		expect(refreshed(kept, page([r(10), r(9)], 9))).toEqual(
			page([r(10), r(9), r(8), r(3), r(2)], 2)
		);
		const gap = page([r(30), r(29)], 29);
		expect(refreshed(kept, gap)).toBe(gap);
		const whole = page([r(9), r(8)], null);
		expect(refreshed(kept, whole)).toBe(whole);
		expect(refreshed(null, gap)).toBe(gap);
		expect(olderAdded(page([r(3)], 3), page([r(2)], null))).toEqual(page([r(3), r(2)], null));
	});

	it('asks for one project by the reader’s own key, and for all without a filter', () => {
		expect(projectFilter(t0Status(), 'site')).toEqual({ projectKey: `${OWNER}/site` });
		expect(projectFilter(t0Status({ tier: 't1' }), null)).toEqual({});
		expect(
			exportFilter({ projectKey: 'k' }, { who: ADA, device: 'd', kind: 'people', q: ' x ' })
		).toEqual({ projectKey: 'k', who: ADA, device: 'd', category: 'people', q: 'x' });
		expect(exportFileName(new Date(2026, 0, 5).getTime())).toBe('ikenga-audit-2026-01-05.jsonl');
	});

	it('is read with full control in one’s own workspace; only the desktop repairs it', () => {
		expect(auditReadReason(t0Status())).toBeNull();
		const phone = t0Status({
			caps: ['sessions'],
			credential: { via: 'device', deviceId: 'p', tier: 'view' },
		});
		expect(auditReadReason(phone)).toMatch(/^This device may watch\. .*full control/);
		expect(canReseal(t0Status())).toBe(true);
		expect(canReseal(phone)).toBe(false);
		expect(canReseal(t0Status({ tier: 't1' }))).toBe(false);
	});
});

describe('the page', () => {
	it('opens on everything the reader may see, in sentences', async () => {
		mocks.accessStatus.mockResolvedValue(t0Status({ tier: 't1' }));
		render(<AuditTab />);
		const table = await screen.findByRole('table', { name: 'Today' });
		expect(mocks.accessAuditList).toHaveBeenCalledWith({}, undefined, 200);
		expect(within(table).getByText('Let Claude use Bash')).toBeTruthy();
		expect(within(table).getByText('Paired Pixel 9. It may watch')).toBeTruthy();
		expect(seqs()).toEqual(['4', '3', '2', '1']);
		expect(screen.getByText(/what happened in projects you own/)).toBeTruthy();
		expect(screen.getByRole('status').textContent).toBe('All 4 entries are loaded.');
	});

	it('says “not known” of a person’s device, and nothing for what Ikenga did', async () => {
		const bare = { deviceId: null, deviceName: null, via: 'system' } as const;
		mocks.accessAuditList.mockResolvedValue(
			page([row({ seq: 2, ...bare }), row({ seq: 1, kind: 'store.created', ...bare })])
		);
		render(<AuditTab />);
		await screen.findByRole('table');
		const cell = (seq: number) => document.querySelector(`[data-seq="${seq}"]`)?.children[2];
		expect(cell(2)?.textContent).toBe('Not known');
		expect(cell(1)?.textContent).toBe('');
	});

	it('filters the loaded entries without asking again, and can be cleared', async () => {
		render(<AuditTab kind="pairing" />);
		await waitFor(() => expect(seqs()).toEqual(['2']));
		fireEvent.change(screen.getByLabelText('Search the log'), { target: { value: 'zzz' } });
		expect(screen.getByText('Nothing matches')).toBeTruthy();
		fireEvent.click(button('Clear the filters'));
		expect(seqs()).toHaveLength(4);
		fireEvent.change(screen.getByLabelText('Person'), { target: { value: ADA } });
		expect(seqs()).toEqual(['3']);
		expect(mocks.accessAuditList).toHaveBeenCalledTimes(1);
	});

	it('asks the server for one project, and says what that leaves out', async () => {
		render(<AuditTab />);
		await screen.findByRole('table');
		fireEvent.click(
			within(screen.getByRole('group', { name: 'Project' })).getAllByRole('radio')[1]
		);
		await waitFor(() =>
			expect(mocks.accessAuditList).toHaveBeenLastCalledWith(
				{ projectKey: `${OWNER}/default` },
				undefined,
				200
			)
		);
		expect(await screen.findByText(/don’t say which project/)).toBeTruthy();
	});

	it('loads older entries under the loaded ones, and keeps those when it fails', async () => {
		mocks.accessAuditList.mockResolvedValueOnce(page(ROWS.slice(0, 2), 3));
		render(<AuditTab />);
		await screen.findByRole('table');
		expect(screen.getByText('2 entries loaded')).toBeTruthy();
		mocks.accessAuditList.mockRejectedValueOnce(new Error('internal: broken pipe'));
		fireEvent.click(button('Load older entries'));
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t load older entries/);
		expect(seqs()).toEqual(['4', '3']);
		mocks.accessAuditList.mockResolvedValueOnce(page(ROWS.slice(2)));
		fireEvent.click(button('Load older entries'));
		await waitFor(() => expect(seqs()).toEqual(['4', '3', '2', '1']));
		expect(mocks.accessAuditList).toHaveBeenLastCalledWith({}, 3, 200);
		expect(screen.queryByRole('button', { name: 'Load older entries' })).toBeNull();
		await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('status')));
	});

	it('never says "nothing recorded" when the log couldn’t be read', async () => {
		mocks.accessAuditList.mockRejectedValue(new Error('store_unavailable: no store'));
		render(<AuditTab />);
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t load the audit log/);
		expect(screen.queryByText('Nothing recorded yet')).toBeNull();
		expect(screen.queryByRole('button', { name: /Export/ })).toBeNull();
		mocks.accessAuditList.mockResolvedValue(page([]));
		fireEvent.click(button('Try again'));
		expect(await screen.findByText('Nothing recorded yet')).toBeTruthy();
	});

	it('says the same when Ikenga can’t tell who is reading', async () => {
		mocks.accessStatus.mockRejectedValue(new Error('store_unavailable: no store'));
		render(<AuditTab />);
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t load the audit log/);
		expect(mocks.accessAuditList).not.toHaveBeenCalled();
	});

	it('keeps the loaded entries when a refresh fails, and says how old they are', async () => {
		render(<AuditTab />);
		await screen.findByRole('table');
		mocks.accessAuditList.mockRejectedValue(new Error('internal: gone away'));
		fireEvent.click(button('Refresh'));
		expect((await screen.findByRole('alert')).textContent).toMatch(/These entries are from/);
		expect(seqs()).toHaveLength(4);
	});

	it('says why it can’t be opened, and asks for nothing', async () => {
		mocks.accessStatus.mockResolvedValue(
			t0Status({ caps: ['sessions'], credential: { via: 'device', deviceId: 'p', tier: 'view' } })
		);
		render(<AuditTab />);
		expect(await screen.findByText('You can’t open the audit log here')).toBeTruthy();
		expect(mocks.accessAuditList).not.toHaveBeenCalled();
		expect(screen.queryByRole('button')).toBeNull();
	});
});

describe('what isn’t recorded', () => {
	it('is always listed, and app lock is named where someone would look for it', async () => {
		mocks.isBrowserHost.mockReturnValue(true);
		render(<AuditTab />);
		const gaps = await screen.findByRole('region', { name: 'What isn’t recorded' });
		expect(gaps.textContent).toMatch(/App lock in a browser/);
		expect(gaps.textContent).toMatch(/recorded from this version on/);
		expect(gaps.textContent).not.toMatch(/Not every message/);
		const note = 'Not recorded: locking and unlocking Ikenga in a browser.';
		expect(screen.queryByText(note)).toBeNull();
		fireEvent.change(screen.getByLabelText('Search the log'), { target: { value: 'lock' } });
		expect(screen.getByText(note)).toBeTruthy();
		fireEvent.change(screen.getByLabelText('Search the log'), { target: { value: '' } });
		fireEvent.change(screen.getByLabelText('What happened'), { target: { value: 'access' } });
		expect(screen.getByText(note)).toBeTruthy();
	});

	it('the desktop app, which records app lock, doesn’t say so', async () => {
		render(<AuditTab kind="access" />);
		await screen.findByRole('table');
		expect(screen.queryByText(/^Not recorded:/)).toBeNull();
	});
});

describe('export', () => {
	it('sends every filter, names no path in a browser, and says what search means there', async () => {
		mocks.accessAuditExport.mockResolvedValue({
			jsonl: '{"m":1}\n{"a":1}\n{"a":2}\n',
			truncated: true,
		});
		render(<AuditTab kind="pairing" />);
		await screen.findByRole('table');
		fireEvent.change(screen.getByLabelText('Search the log'), { target: { value: 'pixel' } });
		expect(screen.getByText(/in the raw record, not in these sentences/)).toBeTruthy();
		fireEvent.click(button('Export all that match'));
		expect(await screen.findByText(/^Exported the newest 2 entries to ikenga-audit-/)).toBeTruthy();
		expect(mocks.accessAuditExport).toHaveBeenCalledWith({ category: 'pairing', q: 'pixel' });
		expect(mocks.save).not.toHaveBeenCalled();
	});

	it('writes to the picked file on the desktop, and does nothing when none is picked', async () => {
		mocks.isTauri.mockReturnValue(true);
		render(<AuditTab />);
		await screen.findByRole('table');
		mocks.save.mockResolvedValueOnce(null);
		fireEvent.click(button('Export all'));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
		expect(mocks.accessAuditExport).not.toHaveBeenCalled();
		mocks.save.mockResolvedValueOnce('/tmp/a.jsonl');
		mocks.accessAuditExport.mockResolvedValue({ path: '/tmp/a.jsonl', rows: 812 });
		await waitFor(() => expect((button('Export all') as HTMLButtonElement).disabled).toBe(false));
		fireEvent.click(button('Export all'));
		expect(await screen.findByText('Exported 812 entries to /tmp/a.jsonl')).toBeTruthy();
	});

	it('a failed export says so and claims nothing', async () => {
		mocks.accessAuditExport.mockRejectedValue(new Error('internal: disk full'));
		render(<AuditTab />);
		await screen.findByRole('table');
		fireEvent.click(button('Export all'));
		expect((await screen.findByRole('alert')).textContent).toMatch(/wasn’t exported.*Disk full/);
		expect(screen.queryByText(/^Exported/)).toBeNull();
	});
});

describe('a damaged log', () => {
	const damaged = { store: 'degraded', brokenAtSeq: 7 } as const;

	it('is repaired from the desktop, after a question, and only by a person', async () => {
		const stop = installPersonOnly();
		mocks.accessStatus.mockResolvedValue(t0Status(damaged));
		render(<AuditTab />);
		const banner = await screen.findByRole('alert');
		expect(banner.textContent).toMatch(/damaged at entry 7/);
		// A script's click: nothing happens.
		fireEvent.click(button('Repair the log…'));
		expect(screen.queryByRole('dialog')).toBeNull();
		stop();
		fireEvent.click(button('Repair the log…'));
		const dialog = await screen.findByRole('dialog');
		const act_ = within(dialog).getByRole('button', { name: 'Repair the log' });
		expect(act_.hasAttribute('data-person-only')).toBe(true);
		mocks.accessAuditReseal.mockRejectedValueOnce(new Error('internal: locked'));
		fireEvent.click(act_);
		expect((await within(dialog).findByRole('alert')).textContent).toMatch(/still damaged/);
		mocks.accessAuditReseal.mockResolvedValue({});
		mocks.accessStatus.mockResolvedValue(t0Status());
		await act(async () => {
			fireEvent.click(act_);
		});
		expect(mocks.accessAuditReseal).toHaveBeenLastCalledWith(7);
		await waitFor(() => expect(screen.queryByText(/damaged at entry 7/)).toBeNull());
	});

	it('on a server with accounts it names the command, with no button', async () => {
		mocks.accessStatus.mockResolvedValue(t0Status({ ...damaged, tier: 't1' }));
		render(<AuditTab />);
		expect(await screen.findByText('ikenga-server audit reseal --ack 7')).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Repair/ })).toBeNull();
	});
});
