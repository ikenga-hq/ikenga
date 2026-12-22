// System check (/ngwa/health), through its route. Real route in a real router, `tauri-cmd`
// mocked: nothing touches the real database, ~/.claude or a pkg install.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as cmd from '@/lib/tauri-cmd';
import type { NgwaSnapshot } from '@ikenga/contract';
import { Route as HealthRoute } from './health';
import { engineItems, mkItem, mkSnapshot, mountRoutes } from './-ngwa-test-fixtures';

vi.mock('@/lib/registry/use-registry', () => ({
	useRegistryIndex: () => ({ data: undefined, isLoading: false, error: null }),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => {
	const actual = await orig<typeof import('@/lib/tauri-cmd')>();
	return {
		...actual,
		ngwaSnapshot: vi.fn(),
		pkgPermissionViolationsList: vi.fn(),
		pkgPermissionViolationsClear: vi.fn(),
		pkgHealthScan: vi.fn(),
		pkgHealthRemove: vi.fn(),
		pkgHealthRemoveAll: vi.fn(),
		pkgKernelStatus: vi.fn(),
		pkgSupervisorRestart: vi.fn(),
		agentOpsListJobs: vi.fn(),
		agentOpsRunNow: vi.fn(),
		agentOpsTailRun: vi.fn(),
		detectAgent: vi.fn(),
		isRemoteWebSession: vi.fn(() => false),
	};
});

const m = vi.mocked(cmd);

const VIOLATIONS = [1, 2, 3, 4, 5].map((i) => ({
	id: i,
	pkg_id: i < 4 ? 'pkg.alpha' : 'pkg.beta',
	scope_kind: i % 2 ? 'http' : 'shell.execute',
	attempted: `https://x/${i}`,
	declared: i === 5 ? '' : 'https://y',
	occurred_at: Date.UTC(2026, 8, 20, 10, i),
}));

const INSTALLS: cmd.PkgHealthIssue[] = [
	{
		id: 'pkg.broken1',
		install_path: '/pkgs/b1',
		enabled: true,
		issue: { kind: 'manifest_missing' },
		detail: 'no manifest',
	},
	{
		id: 'pkg.broken2',
		install_path: '/pkgs/b2',
		enabled: false,
		issue: { kind: 'manifest_unparseable' },
		detail: 'bad json',
	},
	{
		id: 'pkg.broken3',
		install_path: '/pkgs/b3',
		enabled: true,
		issue: { kind: 'api_incompatible', ikenga_api: '9' },
		detail: 'api 9',
	},
	{
		id: 'pkg.gone',
		install_path: '',
		enabled: true,
		issue: { kind: 'orphan_row', table: 'pkg_settings' },
		detail: '2 rows',
	},
];

function kernel(over: Record<string, unknown> = {}): cmd.PkgKernelStatus {
	return {
		installed: [],
		api_version: 1,
		registries: {
			sidecar_supervisor: {
				count: 2,
				entries: [
					{
						pkg_id: 'com.ikenga.git',
						state: 'crashed',
						pid: null,
						uptime_s: null,
						restarts: 2,
						last_crash_unix_ms: Date.UTC(2026, 8, 21),
						last_err: 'exit 1',
					},
					{
						pkg_id: 'com.ikenga.studio',
						state: 'running',
						pid: 4242,
						uptime_s: 30,
						restarts: 0,
						last_crash_unix_ms: null,
						last_err: null,
					},
				],
			},
			cron: {
				count: 1,
				entries: [
					{
						pkg_id: 'com.ikenga.mail',
						cron_id: 'poll',
						expr: '0 */5 * * * *',
						handler: 'sidecar:mail poll',
						job_uuid: 'u',
					},
				],
			},
			...over,
		},
	};
}

const JOBS = {
	ok: true as const,
	daemon_up: true,
	daemon_pid: 777,
	jobs: [
		{
			id: 'pulse-refresh',
			label: 'pulse-refresh',
			schedule: '0 5 * * *',
			schedule_dialect: '5f' as const,
			timezone: 'UTC',
			enabled: true,
			command: 'x',
			mode: 'script' as const,
			model: null,
			agent: null,
			_disabledReason: null,
			state: {
				nextRunAtMs: Date.UTC(2026, 8, 22, 5),
				lastRunAtMs: Date.UTC(2026, 8, 21, 5),
				lastStatus: 'ok',
				consecutiveErrors: 0,
				lastDurationMs: 1,
				totalCostUsd: null,
				totalRuns: 3,
				lastUsage: null,
			},
		},
		{
			id: 'never-ran',
			label: '',
			schedule: '0 6 * * *',
			schedule_dialect: '5f' as const,
			timezone: 'UTC',
			enabled: true,
			command: 'y',
			mode: 'agent' as const,
			model: null,
			agent: null,
			_disabledReason: null,
			state: null,
		},
	],
};

function healthItems() {
	return [
		...engineItems(['claude', 'codex']),
		// unsigned: signed false, not awaiting approval
		mkItem({ id: 'skill:personal:a', kind: 'skill', name: 'a' }),
		mkItem({
			id: 'com.x.app',
			kind: 'app',
			name: 'com.x.app',
			trust: {
				state: 'granted',
				signed: false,
				auto_trusted: false,
				review_pending: false,
				perms: null,
				last_granted_at_ms: null,
			},
		}),
		// not unsigned: awaiting approval
		mkItem({
			id: 'com.x.review',
			kind: 'app',
			name: 'com.x.review',
			trust: {
				state: 'needs_approval',
				signed: false,
				auto_trusted: false,
				review_pending: true,
				perms: null,
				last_granted_at_ms: null,
			},
		}),
	];
}

beforeEach(() => {
	m.isRemoteWebSession.mockReturnValue(false);
	m.ngwaSnapshot.mockResolvedValue(mkSnapshot(healthItems()));
	m.pkgPermissionViolationsList.mockResolvedValue(VIOLATIONS);
	m.pkgPermissionViolationsClear.mockResolvedValue(3);
	m.pkgHealthScan.mockResolvedValue(INSTALLS);
	m.pkgHealthRemove.mockResolvedValue({ removed_rows: 2, retired: [] });
	m.pkgHealthRemoveAll.mockResolvedValue({
		removed_records: 3,
		removed_orphans: 1,
		retired_folders: [],
		failed: [],
		remaining: [],
		rescan_error: null,
	});
	m.pkgKernelStatus.mockResolvedValue(kernel());
	m.pkgSupervisorRestart.mockResolvedValue(true);
	m.agentOpsListJobs.mockResolvedValue(JOBS);
	m.agentOpsRunNow.mockResolvedValue({ ok: true, status: 202, message: 'queued' });
	m.agentOpsTailRun.mockResolvedValue({
		ok: true,
		running: false,
		status: 'done',
		startedAtMs: 1,
		mode: 'script',
		chunk: 'hello from the run',
		nextOffset: 18,
		eof: true,
	});
	m.detectAgent.mockImplementation(async (id: string) =>
		id === 'claude-code'
			? {
					id,
					display: 'Claude Code',
					executable_path: '/usr/bin/claude',
					version: '2.0.1',
					authed: true,
					auth_hint: null,
					capabilities: {
						streaming: true,
						tool_use: true,
						thinking: true,
						artifacts: true,
						mcp: true,
						session_resume: true,
					},
				}
			: null
	);
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

function mount(url = '/ngwa/health') {
	return mountRoutes([{ route: HealthRoute, path: '/ngwa/health' }], url);
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
/** The element, once it is there. */
const find = <T extends HTMLElement = HTMLElement>(sel: string) =>
	waitFor(() => {
		const el = q<T>(sel);
		if (!el) throw new Error(`no ${sel}`);
		return el;
	});
const panel = (s: string) => q(`[data-panel="${s}"]`) as HTMLElement;
/** What a closed row says about itself. */
const says = (s: string) => panel(s).querySelector('[data-says]')?.textContent;
function open(s: string) {
	const row = within(panel(s)).getAllByRole('button')[0] as HTMLElement;
	if (row.getAttribute('aria-expanded') !== 'true') fireEvent.click(row);
	return panel(s);
}
const dialog = () => screen.getByRole('dialog');
const title = () => screen.getByRole('heading', { level: 1 }).textContent;

describe('System check: what is broken', () => {
	it('names everything broken, once each, and counts it', async () => {
		mount();
		await waitFor(() => expect(title()).toBe('4 things are broken'));
		const broken = screen.getByRole('region', { name: 'Broken' });
		expect(
			[...broken.querySelectorAll('[data-install]')].map((e) => e.getAttribute('data-install'))
		).toEqual(['pkg.broken1', 'pkg.broken2', 'pkg.broken3']);
		expect(q('[data-stopped-service="com.ikenga.git"]')?.textContent).toContain(
			'started again 2 times'
		);
		expect(q('[data-install="pkg.broken3"]')?.textContent).toContain(
			'made for another version of Ikenga'
		);
	});

	it('a leftover record is listed, but is not broken', async () => {
		mount();
		const left = await find('[data-install="pkg.gone"]');
		expect(screen.getByRole('region', { name: 'Left over' }).contains(left)).toBe(true);
		expect(left.textContent).toContain('no longer installed');
	});

	it('every action Ikenga stopped is counted under its package, with when', async () => {
		mount();
		const alpha = await find('[data-stopped="pkg.alpha"]');
		expect(alpha.textContent).toContain('x/3, once, and 2 more');
		expect(alpha.textContent).toMatch(/Last at .*\d\d:\d\d/);
		expect(alpha.textContent).toContain('Nothing got through');
		expect(q('[data-stopped="pkg.beta"]')?.textContent).toContain('x/5');
		await waitFor(() =>
			expect(q('[data-check-line]')?.textContent).toContain('5 actions were stopped')
		);
	});

	it('shows what it knows while the rest is still being read', async () => {
		m.ngwaSnapshot.mockReturnValue(new Promise(() => {}));
		mount();
		await find('[data-stopped="pkg.alpha"]');
		expect(document.querySelectorAll('[data-install]').length).toBe(4);
		await waitFor(() => expect(title()).toBe('Checking, 5 of 6 done'));
		expect(q('[data-check-line]')?.textContent).toContain('2 minutes');
		expect(says('trust')).toBe('Still looking');
	});

	it('Clear: cancel calls nothing; confirm clears that package’s list', async () => {
		mount();
		const btn = await find('[data-clear="pkg.alpha"]');
		fireEvent.click(btn);
		expect(dialog().textContent).toContain('3 entries');
		fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(m.pkgPermissionViolationsClear).not.toHaveBeenCalled();
		fireEvent.click(btn);
		await act(async () => {
			fireEvent.click(within(dialog()).getByRole('button', { name: 'Clear' }));
		});
		await waitFor(() => expect(m.pkgPermissionViolationsClear).toHaveBeenCalledTimes(1));
		expect(m.pkgPermissionViolationsClear).toHaveBeenCalledWith('pkg.alpha');
	});

	it('Remove: cancel calls nothing; confirm removes that one', async () => {
		mount();
		const btn = await find('[data-remove="pkg.broken1"]');
		fireEvent.click(btn);
		expect(dialog().textContent).toContain('/pkgs/b1');
		expect(dialog().textContent).toContain('You can’t undo this');
		fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(m.pkgHealthRemove).not.toHaveBeenCalled();
		fireEvent.click(btn);
		await act(async () => {
			fireEvent.click(within(dialog()).getByRole('button', { name: 'Remove' }));
		});
		await waitFor(() => expect(m.pkgHealthRemove).toHaveBeenCalledTimes(1));
		expect(m.pkgHealthRemove).toHaveBeenCalledWith('pkg.broken1');
	});

	it('Remove all: cancel calls nothing; confirm removes and says what went', async () => {
		mount();
		const btn = await find('[data-act="remove-all"]');
		fireEvent.click(btn);
		expect(dialog().querySelector('[data-removeall-rescan]')?.textContent).toContain(
			'checks again when you confirm'
		);
		expect(dialog().textContent).toContain('The last check found 4');
		fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(m.pkgHealthRemoveAll).not.toHaveBeenCalled();
		fireEvent.click(btn);
		await act(async () => {
			fireEvent.click(within(dialog()).getByRole('button', { name: 'Remove all' }));
		});
		await waitFor(() => expect(m.pkgHealthRemoveAll).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(q('[data-hnotice]')?.textContent).toBe('Removed 3 package records, 1 leftover record')
		);
		await waitFor(() => expect(m.pkgHealthScan).toHaveBeenCalledTimes(2));
	});

	it('Check again asks every place again', async () => {
		mount();
		fireEvent.click(await waitFor(() => screen.getByRole('button', { name: 'Check again' })));
		await waitFor(() => expect(m.pkgPermissionViolationsList).toHaveBeenCalledTimes(2));
		for (const again of [m.pkgHealthScan, m.pkgKernelStatus, m.agentOpsListJobs, m.ngwaSnapshot]) {
			await waitFor(() => expect(again).toHaveBeenCalledTimes(2));
		}
	});

	it('with nothing wrong it says so, and that nothing was stopped', async () => {
		m.pkgHealthScan.mockResolvedValue([]);
		m.pkgPermissionViolationsList.mockResolvedValue([]);
		m.pkgKernelStatus.mockResolvedValue(kernel({ sidecar_supervisor: { entries: [] } }));
		mount();
		await waitFor(() => expect(title()).toBe('Nothing is broken'));
		expect(q('[data-check-line]')?.textContent).toMatch(/^All 6 places we look answered, at /);
		expect(q('[data-empty="violations"]')).not.toBeNull();
	});
});

describe('System check: signatures', () => {
	it('counts what isn’t signed and lists it; one waiting for approval is not in it', async () => {
		mount();
		await waitFor(() => expect(says('trust')).toBe('2 of 5 signed'));
		const list = open('trust');
		expect(list.textContent).toContain('com.x.app');
		expect(list.textContent).not.toContain('com.x.review');
	});

	it('when signatures can’t be read, there is no number', async () => {
		const snap = mkSnapshot(healthItems());
		snap.sources.trust = { ok: false, error: 'db locked', count: 0 };
		m.ngwaSnapshot.mockResolvedValue(snap);
		mount();
		await waitFor(() => expect(says('trust')).toBe('Couldn’t all be read'));
		open('trust');
		expect(q('[data-unsigned-unknown]')).not.toBeNull();
		expect(q('[data-list="unsigned"]')).toBeNull();
		expect(q('[data-unread="trust"]')?.textContent).toContain('db locked');
	});

	it('says nothing about revoked keys, which nothing checks', async () => {
		mount();
		await find('[data-stopped="pkg.alpha"]');
		expect(document.body.textContent).not.toMatch(/revoked/i);
	});
});

describe('System check: a place that failed is a failure', () => {
	it('stopped actions and packages: named, and never “none”', async () => {
		m.pkgPermissionViolationsList.mockRejectedValue(new Error('audit table gone'));
		m.pkgHealthScan.mockRejectedValue(new Error('kernel busy'));
		m.pkgKernelStatus.mockResolvedValue(kernel({ sidecar_supervisor: { entries: [] } }));
		mount();
		expect((await find('[data-unanswered="stopped actions"]')).textContent).toContain(
			'audit table gone'
		);
		expect((await find('[data-unanswered="packages"]')).textContent).toContain('kernel busy');
		expect(q('[data-empty="violations"]')).toBeNull();
		await waitFor(() => expect(title()).toBe('Some of it couldn’t be checked'));
		expect(q('[data-check-line]')?.textContent).toContain('4 of 6 places answered');
	});

	it('a check that answers with nothing at all failed; it isn’t an empty list', async () => {
		m.pkgHealthScan.mockResolvedValue(null as never);
		m.pkgPermissionViolationsList.mockResolvedValue(null as never);
		m.ngwaSnapshot.mockResolvedValue(null as never);
		mount();
		for (const place of ['packages', 'stopped actions', 'signatures']) {
			expect((await find(`[data-unanswered="${place}"]`)).textContent).toContain('no answer');
		}
		expect(title()).not.toBe('Nothing is broken');
	});

	it('services: the reason, not zero', async () => {
		m.pkgKernelStatus.mockRejectedValue(new Error('no kernel'));
		mount();
		expect((await find('[data-unanswered="services"]')).textContent).toContain('no kernel');
		expect(says('sidecars')).toBe('Couldn’t be read');
	});

	it('an incomplete report is a failure too, not zero services', async () => {
		m.pkgKernelStatus.mockResolvedValue(kernel({ sidecar_supervisor: { count: 0 } }));
		mount();
		expect((await find('[data-unanswered="services"]')).textContent).toContain('no entries array');
		expect(says('sidecars')).toBe('Couldn’t be read');
	});

	it('scheduled jobs', async () => {
		m.agentOpsListJobs.mockResolvedValue({
			ok: false,
			code: 'io_error',
			status: null,
			error: 'read config: ENOENT',
		});
		mount();
		expect((await find('[data-unanswered="scheduled jobs"]')).textContent).toContain(
			'read config: ENOENT'
		);
		expect(says('cron')).toBe('Couldn’t be read');
	});

	it('a part of what is installed that failed to read is named', async () => {
		const snap: NgwaSnapshot = mkSnapshot(healthItems());
		snap.sources.usage = { ok: false, error: 'no corpus', count: 0 };
		m.ngwaSnapshot.mockResolvedValue(snap);
		mount();
		const note = await find('[data-unread="usage"]');
		expect(note.textContent).toContain('how often things are used');
		expect(note.textContent).toContain('no corpus');
	});

	it('all of it failing is a failure, not still looking', async () => {
		m.ngwaSnapshot.mockRejectedValue(new Error('scan exploded'));
		mount();
		expect((await find('[data-unanswered="signatures"]')).textContent).toContain('scan exploded');
		expect(says('trust')).toBe('Couldn’t be read');
	});
});

describe('System check: services, jobs and engines', () => {
	it('a stopped service can be started again; a running one offers nothing', async () => {
		mount();
		const btn = await find('[data-restart="com.ikenga.git"]');
		expect(q('[data-restart="com.ikenga.studio"]')).toBeNull();
		expect(says('sidecars')).toBe('1 of 2 running');
		expect(open('sidecars').textContent).toContain('started again 2 times');
		fireEvent.click(btn);
		await waitFor(() => expect(m.pkgSupervisorRestart).toHaveBeenCalledWith('com.ikenga.git'));
	});

	it('jobs can be run and their log read; a package’s own job can’t, and says why', async () => {
		mount();
		await waitFor(() => expect(says('cron')).toBe('2 on time'));
		open('cron');
		expect(q('[data-daemon]')?.textContent).toBe('What runs these jobs is running.');
		expect(q('[data-job="never-ran"]')?.textContent).toContain('last —');
		const pc = await find('[data-pkgcron="com.ikenga.mail::poll"]');
		expect(pc.textContent).toContain('when it last ran isn’t recorded');
		expect(within(pc).queryByRole('button')).toBeNull();

		fireEvent.click(q('[data-runnow="pulse-refresh"]') as HTMLElement);
		await waitFor(() => expect(m.agentOpsRunNow).toHaveBeenCalledWith('pulse-refresh'));
		fireEvent.click(q('[data-logs="pulse-refresh"]') as HTMLElement);
		await waitFor(() => expect(m.agentOpsTailRun).toHaveBeenCalledWith('pulse-refresh', 0));
		await waitFor(() =>
			expect(q('[data-log="pulse-refresh"]')?.textContent).toBe('hello from the run')
		);
	});

	it('a job that failed is broken, with Run again beside it', async () => {
		const [ok, never] = JOBS.jobs;
		m.agentOpsListJobs.mockResolvedValue({
			...JOBS,
			jobs: [{ ...ok, state: { ...ok?.state, lastStatus: 'error', consecutiveErrors: 3 } }, never],
		} as never);
		mount();
		const row = await find('[data-failed-job="pulse-refresh"]');
		expect(row.textContent).toContain('failed 3 times in a row');
		expect(within(row).getByRole('button', { name: 'Run again' })).toBeTruthy();
		expect(says('cron')).toBe('1 failed, 1 on time');
	});

	it('Run now is off, with the reason, while nothing runs the jobs', async () => {
		m.agentOpsListJobs.mockResolvedValue({ ...JOBS, daemon_up: false, daemon_pid: null });
		mount();
		await waitFor(() => expect(says('cron')).toBe('What runs them isn’t running'));
		open('cron');
		const b = q<HTMLButtonElement>('[data-runnow="pulse-refresh"]');
		expect(b?.disabled).toBe(true);
		expect(b?.title).toContain('isn’t running');
	});

	it('engines: what was found on the computer, and whose package is missing', async () => {
		mount();
		await waitFor(() => expect(says('engines')).toBe('Claude Code 2.0.1 ready.'));
		open('engines');
		const claude = q('[data-engine="claude"]')?.textContent ?? '';
		expect(claude).toContain('2.0.1');
		expect(claude).toContain('/usr/bin/claude');
		await waitFor(() =>
			expect(q('[data-engine="gemini"]')?.textContent).toContain('Its package isn’t installed')
		);
		const codex = q('[data-engine="codex"]') as HTMLElement;
		expect(codex.textContent).toContain('Not on this computer');
		expect(codex.textContent).not.toContain('isn’t installed');
		expect(within(codex).queryByRole('button')).toBeNull();
	});

	it('Get it in the Store opens the Store at engines', async () => {
		const { router } = mount('/ngwa/health?section=engines');
		const gemini = await find('[data-engine="gemini"]');
		fireEvent.click(
			await waitFor(() => within(gemini).getByRole('button', { name: 'Get it in the Store' }))
		);
		await waitFor(() => expect(router.state.location.pathname).toBe('/ngwa/store'));
		expect(router.state.location.search).toEqual({ kind: 'engines' });
	});

	it('an engine that couldn’t be looked for is a failure, not “not here”', async () => {
		m.detectAgent.mockRejectedValue(new Error('spawn EPERM'));
		mount('/ngwa/health?section=engines');
		await waitFor(() =>
			expect(q('[data-engine="codex"]')?.textContent).toContain('Couldn’t check: spawn EPERM')
		);
	});
});

describe('System check: its links', () => {
	it.each(['violations', 'sidecars', 'cron', 'trust', 'engines'])(
		'?section=%s goes to that part and opens it',
		async (section) => {
			mount(`/ngwa/health?section=${section}`);
			await waitFor(() => expect(document.activeElement?.getAttribute('data-panel')).toBe(section));
			if (section === 'violations') return;
			expect(within(panel(section)).getAllByRole('button')[0]?.getAttribute('aria-expanded')).toBe(
				'true'
			);
		}
	);

	it('?section=data, which moved, opens Storage in Settings; so does the button', async () => {
		const old = mount('/ngwa/health?section=data');
		await waitFor(() => expect(old.router.state.location.pathname).toBe('/settings/storage'));
		// At the part it was about, not the top of the page.
		expect(old.router.state.location.search).toEqual({ show: 'data-health' });
		cleanup();
		const { router } = mount();
		fireEvent.click(await find('[data-act="storage"]'));
		await waitFor(() => expect(router.state.location.pathname).toBe('/settings/storage'));
	});
});

describe('System check in a browser, on a server', () => {
	const RECORDS = 'install-record health is not available on this server: no install records here.';
	const TRUST = 'trust evaluation is not available on this server: no trust store';
	// The daemon marks a source it does not run with the typed `unavailable`.
	const limit = (error: string) => ({ ok: false, error, count: 0, unavailable: true });
	const na = (what: string) => limit(`${what} is not available on this server`);
	const ok = { ok: true, error: null, count: 1 };
	const RECORDS_ROW: cmd.PkgHealthIssue = {
		id: 'install-records',
		install_path: '',
		enabled: false,
		issue: { kind: 'records_unavailable' },
		detail: RECORDS,
	};

	beforeEach(() => {
		m.isRemoteWebSession.mockReturnValue(true);
		// The daemon's `pkg_kernel_status` lists only the registries it runs.
		m.pkgKernelStatus.mockResolvedValue({
			installed: [],
			api_version: 5,
			registries: { ui_routes: { entries: [] } },
		} as unknown as cmd.PkgKernelStatus);
		m.pkgHealthScan.mockResolvedValue([
			RECORDS_ROW,
			{
				id: 'com.x.broken',
				install_path: '/pkgs/x',
				enabled: false,
				issue: { kind: 'pkgs_dir_unloadable' },
				detail: 'on disk but failed to load: bad json',
			},
		]);
		m.ngwaSnapshot.mockResolvedValue(
			mkSnapshot(healthItems(), {
				sources: {
					kernel: na('pkg runtime state'),
					oba: ok,
					engine_config: ok,
					engine_assets: na('engine asset placements'),
					trust: limit(TRUST),
					usage: na('transcript usage'),
				},
			})
		);
	});

	afterEach(() => {
		m.isRemoteWebSession.mockReturnValue(false);
	});

	it('services and packages’ own jobs are not on this server, which is not a failure', async () => {
		mount();
		await waitFor(() => expect(says('sidecars')).toBe('Not available on this server'));
		expect(open('sidecars').querySelector('[data-unavailable="sidecars"]')).not.toBeNull();
		open('cron');
		expect(q('[data-unavailable="pkgcron"]')).not.toBeNull();
		expect(q('[data-unanswered]')).toBeNull();
		expect(document.body.textContent).not.toContain('in the report');
	});

	it('packages aren’t called healthy; what is in the folder is listed but can’t be removed', async () => {
		mount();
		await find('[data-install="com.x.broken"]');
		expect(q('[data-install="install-records"]')).toBeNull();
		expect(q('[data-unavailable="installs"]')?.textContent).toContain(
			'only their folder was looked at'
		);
		expect(title()).not.toBe('Nothing is broken');
		const rm = q<HTMLButtonElement>('[data-remove="com.x.broken"]');
		expect(rm?.disabled).toBe(true);
		expect(rm?.title).toBe('Desktop app only');
	});

	it('Remove all is off there too', async () => {
		m.pkgHealthScan.mockResolvedValue([RECORDS_ROW, ...INSTALLS]);
		mount();
		const all = await find<HTMLButtonElement>('[data-act="remove-all"]');
		expect(all.disabled).toBe(true);
		expect(all.title).toBe('Desktop app only');
	});

	it('with nothing wrong in the folder it still says what wasn’t looked at', async () => {
		m.pkgHealthScan.mockResolvedValue([RECORDS_ROW]);
		mount();
		await find('[data-unavailable="installs"]');
		expect(document.querySelectorAll('[data-install]').length).toBe(0);
	});

	it('signatures are not checked here, which is neither a failure nor a count', async () => {
		mount();
		await waitFor(() => expect(says('trust')).toBe('Not available on this server'));
		open('trust');
		expect(q('[data-unsigned-unknown]')).toBeNull();
		expect(q('[data-list="unsigned"]')).toBeNull();
		expect(q('[data-unread]')).toBeNull();
		// One quiet line names everything the server doesn't do, with its reasons.
		const line = q('[data-server-limits]') as HTMLElement;
		for (const s of ['signatures', 'how often things are used', 'running packages']) {
			expect(line.textContent).toContain(s);
		}
		expect(line.textContent).toContain('No trust store');
	});
});
