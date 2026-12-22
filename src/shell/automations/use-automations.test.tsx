// The one read of automations: a part that fails is named, never "nothing".

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tauriCmd from '@/lib/tauri-cmd';
import {
	failedCount,
	groupOf,
	lastRunText,
	outcomeOf,
	tookText,
	whenText,
	zoneText,
} from './groups';
import type { AutomationRow } from './types';
import { useAutomations } from './use-automations';

vi.mock('@/lib/tauri-cmd', () => ({
	agentOpsListJobs: vi.fn(),
	pkgKernelStatus: vi.fn(),
	pkgPreviewManifest: vi.fn(),
}));

afterEach(() => {
	vi.resetAllMocks();
});

function read() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return renderHook(() => useAutomations(), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	}).result;
}

const kernel = (more: Record<string, unknown> = {}) =>
	vi
		.mocked(tauriCmd.pkgKernelStatus)
		.mockResolvedValue({ api_version: 5, registries: {}, installed: [], ...more } as never);
const job = (more: Record<string, unknown> = {}) => ({
	id: 'weekly-digest',
	label: 'Weekly digest',
	schedule: '0 9 * * 1',
	schedule_dialect: '5f',
	timezone: 'UTC',
	enabled: true,
	command: 'release-status',
	mode: 'agent',
	model: null,
	agent: null,
	_disabledReason: null,
	state: null,
	...more,
});
const jobs = (list: unknown[], up = true) =>
	vi
		.mocked(tauriCmd.agentOpsListJobs)
		.mockResolvedValue({ ok: true, daemon_up: up, daemon_pid: 1, jobs: list } as never);
const pkg = (id: string) => ({ id, enabled: true, install_path: `/pkgs/${id}` });

describe('useAutomations', () => {
	it('keeps the job as it is stored, timezone included', async () => {
		kernel();
		jobs([job({ timezone: 'Africa/Lagos' })]);
		const r = read();
		await waitFor(() => expect(r.current.rows).toHaveLength(1));
		expect(r.current.rows[0]).toMatchObject({
			timezone: 'Africa/Lagos',
			runNowDisabledReason: null,
			job: { command: 'release-status' },
		});
	});

	it('with the scheduler stopped, only Run now is out', async () => {
		kernel();
		jobs([job()], false);
		const r = read();
		await waitFor(() => expect(r.current.state).toBe('ready'));
		expect(r.current.schedulerUp).toBe(false);
		expect(r.current.rows[0]!.runNowDisabledReason).toContain('scheduler');
	});

	it('an unreadable jobs file is a problem, not an empty list', async () => {
		kernel();
		vi.mocked(tauriCmd.agentOpsListJobs).mockResolvedValue({
			ok: false,
			code: 'io_error',
			status: null,
			error: 'parse config: expected value',
		} as never);
		const r = read();
		await waitFor(() => expect(r.current.state).toBe('ready'));
		expect(r.current.problems).toEqual([
			{
				part: 'yours',
				what: 'Couldn’t read your schedules',
				why: 'parse config: expected value',
				readAt: null,
			},
		]);
		expect(r.current.schedulerUp).toBeNull();
	});

	it('packages failing leaves yours up; both failing is a failure', async () => {
		vi.mocked(tauriCmd.pkgKernelStatus).mockRejectedValue(new Error('kernel not ready'));
		jobs([job()]);
		const some = read();
		await waitFor(() => expect(some.current.state).toBe('ready'));
		expect(some.current.rows).toHaveLength(1);
		expect(some.current.problems[0]!.what).toBe('Couldn’t read what packages schedule');

		vi.mocked(tauriCmd.agentOpsListJobs).mockRejectedValue(new Error('gone'));
		const none = read();
		await waitFor(() => expect(none.current.state).toBe('failed'));
		expect(none.current.problems).toHaveLength(2);
	});

	it('names a package whose manifest can’t be read, and shows the others', async () => {
		kernel({
			installed: [pkg('good'), pkg('broken'), { ...pkg('off'), enabled: false }],
			registries: {
				cron: {
					entries: [{ pkg_id: 'good', cron_id: 'rates', expr: '0 0 6 * * *', handler: 'event:x' }],
				},
			},
		});
		jobs([]);
		vi.mocked(tauriCmd.pkgPreviewManifest).mockImplementation(async (path: string) => {
			if (path !== '/pkgs/good') throw new Error('EACCES');
			return { workflows: [{ id: 'w', title: 'Import', steps: [] }] } as never;
		});
		const r = read();
		await waitFor(() => expect(r.current.state).toBe('ready'));
		expect(r.current.problems).toEqual([
			{
				part: 'workflows',
				what: 'Couldn’t read the workflows of a package',
				why: 'broken',
				readAt: null,
			},
		]);
		// Packages count seconds first, in UTC.
		expect(r.current.rows[0]).toMatchObject({
			cronWords: 'Every day at 06:00',
			timezone: 'UTC',
			from: 'good',
		});
		expect(r.current.rows.every((x) => x.source !== 'agent-ops' && x.job === null)).toBe(true);
	});
});

describe('groups', () => {
	const row = (more: Partial<AutomationRow>) =>
		({ source: 'agent-ops', paused: false, lastStatus: null, ...more }) as AutomationRow;

	it('sorts by what the last run did', () => {
		const rows = [
			row({ lastStatus: 'error' }),
			row({ lastStatus: 'timeout' }),
			row({ lastStatus: 'ok' }),
			row({ lastStatus: 'error', paused: true }),
			row({ source: 'workflow' }),
		];
		expect(rows.map(groupOf)).toEqual(['failed', 'failed', 'scheduled', 'paused', 'package']);
		expect(failedCount(rows)).toBe(2);
	});

	it('never calls an unknown word a failure or a success', () => {
		expect(outcomeOf({ lastStatus: 'deferred' })).toBe('other');
		expect(lastRunText(row({ lastStatus: 'deferred' }))).toBe('Last run: deferred');
		expect(lastRunText(row({}))).toBe('Hasn’t run yet');
	});

	it('names a clock that isn’t this computer’s', () => {
		expect(zoneText('Africa/Lagos', 'Africa/Lagos')).toBeNull();
		expect(zoneText('America/New_York', 'Africa/Lagos')).toBe('New York time');
		expect(whenText(row({ cronWords: null }))).toBe('Starts when something asks for it');
	});

	it('durations', () => {
		expect([400, 12_000, 180_000, 3_900_000].map(tookText)).toEqual([
			'Under a second',
			'12 s',
			'3 min',
			'1 h 5 min',
		]);
	});
});
