// System check: a package that didn't load, many problems at once, and that it
// agrees with Compare about which engines are installed. The rest is in
// src/routes/ngwa/-health-route.test.tsx.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as cmd from '@/lib/tauri-cmd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { handToChi } from '@/shell/companion/companion-store';
import { fmtBytes, when } from './ngwa-health-surface';
import { Route as HealthRoute } from '@/routes/ngwa/health';
import { NgwaScopesSurface, type NgwaScopeActions } from './ngwa-scopes-surface';
import {
	engineItems,
	mkItem,
	mkPlacement,
	mkSnapshot,
	mountRoutes,
} from '@/routes/ngwa/-ngwa-test-fixtures';

vi.mock('@/lib/tauri-cmd', async (orig) => {
	const actual = await orig<typeof import('@/lib/tauri-cmd')>();
	const never = () => new Promise(() => {});
	return {
		...actual,
		pkgPermissionViolationsList: vi.fn(never),
		pkgHealthScan: vi.fn(never),
		pkgKernelStatus: vi.fn(never),
		agentOpsListJobs: vi.fn(never),
		ngwaSnapshot: vi.fn(never),
		detectAgent: vi.fn(never),
		pkgHealthRemove: vi.fn(),
		pkgHealthRemoveAll: vi.fn(),
		isRemoteWebSession: vi.fn(() => false),
	};
});

const registry = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('@/lib/registry/use-registry', () => ({
	useRegistryIndex: () => ({
		data: { index: { pkgs: registry.names.map((name) => ({ name })) } },
		isLoading: false,
		error: null,
	}),
}));

vi.mock('@/shell/companion/companion-store', async (orig) => {
	const actual = await orig<typeof import('@/shell/companion/companion-store')>();
	return { ...actual, handToChi: vi.fn() };
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	registry.names = [];
});

const noop = () => Promise.resolve();
const actions: NgwaScopeActions = {
	enable: noop,
	disable: noop,
	copy: noop,
	move: noop,
	remove: noop,
	enableFor: noop,
	disableFor: noop,
	pkgSetEnabled: noop,
	pkgUninstall: noop,
	openStore: () => {},
};

describe('times and sizes', () => {
	it('an unmeasured one is never a number', () => {
		expect(when(null, Date.now())).toBe('—');
		expect(fmtBytes(null)).toBe('absent');
		expect(fmtBytes(0)).toBe('0 B');
	});
});

describe('one engine signal for both screens', () => {
	for (const installed of [
		['claude'] as const,
		['claude', 'gemini'] as const,
		['claude', 'codex', 'gemini'] as const,
	]) {
		it(`agrees for engine pkgs: ${installed.join(', ')}`, async () => {
			// codex placements exist even when the codex engine pkg does not.
			const items = [
				...engineItems([...installed]),
				mkItem({
					id: 'skill:personal:s',
					kind: 'skill',
					name: 's',
					placements: [
						mkPlacement({ path: '/c/s' }),
						mkPlacement({ engine: 'codex', path: '/x/s' }),
						mkPlacement({ engine: 'gemini', path: '/g/s' }),
					],
				}),
			];
			vi.mocked(cmd.ngwaSnapshot).mockResolvedValue(mkSnapshot(items));
			vi.mocked(cmd.detectAgent).mockResolvedValue(null);
			const compare = render(
				<QueryClientProvider client={new QueryClient()}>
					<NgwaScopesSurface
						items={items}
						scopes={[{ key: 'personal', label: 'Personal', sub: '~/.claude', active: false }]}
						actions={actions}
						by="engines"
					/>
				</QueryClientProvider>
			);
			const columns = [...compare.container.querySelectorAll('thead th[data-col]')].map((th) =>
				th.getAttribute('data-col')
			);
			compare.unmount();
			const { container } = mountRoutes(
				[{ route: HealthRoute, path: '/ngwa/health' }],
				'/ngwa/health?section=engines'
			);
			const missing = () =>
				[...container.querySelectorAll('[data-engine]')]
					.filter((e) => e.querySelector('[data-act="installengine"]'))
					.map((e) => e.getAttribute('data-engine'));
			const all = ['claude', 'codex', 'gemini'];
			expect(columns).toEqual(all.filter((e) => (installed as readonly string[]).includes(e)));
			await waitFor(() => {
				if (!container.querySelector('[data-list="unsigned"], [data-engine]')) throw new Error();
				expect(missing()).toEqual(all.filter((e) => !columns.includes(e)));
			});
		});
	}
});

describe('a package on disk that didn’t load', () => {
	const MEETINGS: cmd.PkgHealthIssue = {
		id: 'com.ikenga.meetings',
		install_path: 'C:/pkgs/com.ikenga.meetings',
		enabled: false,
		issue: { kind: 'pkgs_dir_unloadable' },
		detail:
			'on disk but failed to load: `ui.nav` was removed in manifest v5 (G-MANIFEST-V5 §4 / DEC-37) — declare `ui.views[]` instead',
	};

	const HELLO: cmd.PkgHealthIssue = {
		id: 'com.ikenga.hello',
		install_path: '/pkgs/zz-dup',
		enabled: false,
		issue: { kind: 'pkgs_dir_duplicate', served_path: '/pkgs/hello' },
		detail:
			'duplicate, not served: com.ikenga.hello is served from /pkgs/hello; the copy at /pkgs/zz-dup is ignored',
	};

	/** `inStore`: the Store lists it, so it can be installed again. */
	function mount(inStore: boolean, issues = [MEETINGS]) {
		registry.names = inStore ? issues.map((i) => i.id) : [];
		vi.mocked(cmd.pkgHealthScan).mockResolvedValue(issues);
		return mountRoutes([{ route: HealthRoute, path: '/ngwa/health' }], '/ngwa/health');
	}

	const row = async (container: HTMLElement) =>
		waitFor(() => {
			const el = container.querySelector('[data-install="com.ikenga.meetings"]');
			if (!el) throw new Error('row not rendered yet');
			return el as HTMLElement;
		});

	it('offers Reinstall, Remove… and Hand to Chi right there when the Store has it', async () => {
		const { container, router } = mount(true);
		const r = await row(container);
		expect(r.textContent).toContain('It is on this computer but didn’t load');
		expect(r.textContent).toContain('ui.nav');
		expect(within(r).getByRole('button', { name: 'Remove…' })).toBeTruthy();
		fireEvent.click(within(r).getByRole('button', { name: 'Hand to Chi' }));
		expect(vi.mocked(handToChi)).toHaveBeenCalledWith(
			expect.stringContaining('com.ikenga.meetings')
		);
		fireEvent.click(within(r).getByRole('button', { name: 'Reinstall' }));
		// The Store opens on it; its own sheet still asks before anything installs.
		await waitFor(() => expect(router.state.location.pathname).toBe('/ngwa/store'));
		expect(router.state.location.search).toEqual({ pkg: 'com.ikenga.meetings' });
	});

	it('no Reinstall when the Store doesn’t have it', async () => {
		const { container } = mount(false);
		const r = await row(container);
		expect(r.querySelector('[data-reinstall]')).toBeNull();
		expect(r.querySelector('[data-remove="com.ikenga.meetings"]')).not.toBeNull();
	});

	it('Remove confirms first, then calls the retire path and says where the folder went', async () => {
		vi.mocked(cmd.pkgHealthRemove).mockResolvedValue({
			removed_rows: 0,
			retired: [
				{
					id: 'com.ikenga.meetings',
					path: MEETINGS.install_path,
					backup: 'C:/pkgs/.uninstalled-com.ikenga.meetings-1727700000000',
				},
			],
		});
		const { container } = mount(true);
		const r = await row(container);
		fireEvent.click(r.querySelector('[data-remove="com.ikenga.meetings"]') as HTMLElement);
		const dlg = await screen.findByRole('dialog');
		// Recoverable backup, not a delete; and it points at Reinstall.
		expect(dlg.querySelector('[data-remove-recoverable]')?.textContent).toContain('7 days');
		expect(dlg.querySelector('[data-remove-reinstall-hint]')).not.toBeNull();
		expect(dlg.textContent).not.toMatch(/can’t undo/);
		// Cancel calls nothing.
		fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(cmd.pkgHealthRemove).not.toHaveBeenCalled();

		fireEvent.click(r.querySelector('[data-remove="com.ikenga.meetings"]') as HTMLElement);
		await act(async () => {
			fireEvent.click(
				within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' })
			);
		});
		await waitFor(() => expect(cmd.pkgHealthRemove).toHaveBeenCalledWith('com.ikenga.meetings'));
		await waitFor(() =>
			expect(container.querySelector('[data-hnotice]')?.textContent).toContain(
				'folder set aside at C:/pkgs/.uninstalled-com.ikenga.meetings-1727700000000'
			)
		);
	});

	it('Remove all: the result line says exactly what happened, and never "done" while an issue remains', async () => {
		vi.mocked(cmd.pkgHealthRemoveAll).mockResolvedValue({
			removed_records: 0,
			removed_orphans: 0,
			retired_folders: [],
			failed: [{ id: 'com.ikenga.meetings', error: 'could not retire the folder: access denied' }],
			remaining: [MEETINGS, HELLO],
			rescan_error: null,
		});
		const { container } = mount(false, [MEETINGS, HELLO]);
		await row(container);
		fireEvent.click(container.querySelector('[data-act="remove-all"]') as HTMLElement);
		const dlg = await screen.findByRole('dialog');
		// Folder issues are covered, and the dialog says how.
		expect(dlg.querySelector('[data-removeall-folders]')?.textContent).toContain(
			'com.ikenga.meetings'
		);
		await act(async () => {
			fireEvent.click(within(dlg).getByRole('button', { name: 'Remove all' }));
		});
		await waitFor(() => expect(cmd.pkgHealthRemoveAll).toHaveBeenCalledTimes(1));
		const notice = await waitFor(() => {
			const n = container.querySelector('[data-hnotice]');
			if (!n) throw new Error('no notice');
			return n as HTMLElement;
		});
		expect(notice.textContent).toBe(
			'Nothing was removed. Still there: com.ikenga.meetings: could not retire the folder: access denied; com.ikenga.hello (duplicate)'
		);
		expect(notice.className).toContain('danger');
		expect(notice.textContent).not.toContain('done');
		// The list reflects the kernel's rescan: the item is still shown.
		expect(container.querySelector('[data-install="com.ikenga.meetings"]')).not.toBeNull();
	});

	describe('in a remote web session (the headless daemon)', () => {
		afterEach(() => {
			vi.mocked(cmd.isRemoteWebSession).mockReturnValue(false);
		});

		it('Reinstall is off with the reason, like Remove', async () => {
			vi.mocked(cmd.isRemoteWebSession).mockReturnValue(true);
			const { container, router } = mount(true);
			const r = await row(container);
			const re = r.querySelector<HTMLButtonElement>('[data-reinstall="com.ikenga.meetings"]');
			expect(re).not.toBeNull();
			expect(re?.disabled).toBe(true);
			expect(re?.title).toBe('Desktop app only');
			fireEvent.click(re as HTMLElement);
			expect(router.state.location.pathname).toBe('/ngwa/health');
			const rm = r.querySelector<HTMLButtonElement>('[data-remove="com.ikenga.meetings"]');
			expect(rm?.disabled).toBe(true);
			expect(rm?.title).toBe('Desktop app only');
		});
	});

	it('a second folder of the same package is left over, not broken, and can’t be reinstalled', async () => {
		const { container } = mount(true, [HELLO]);
		const r = await waitFor(() => {
			const el = container.querySelector('[data-install="com.ikenga.hello"]');
			if (!el) throw new Error('row not rendered yet');
			return el as HTMLElement;
		});
		expect(screen.getByRole('region', { name: 'Left over' }).contains(r)).toBe(true);
		expect(screen.queryByRole('region', { name: 'Broken' })).toBeNull();
		expect(r.textContent).toContain('it isn’t used');
		expect(r.textContent).toContain('/pkgs/zz-dup');
		expect(r.querySelector('[data-reinstall]')).toBeNull();
	});
});

describe('many problems at once', () => {
	it('every one is there, with its button', async () => {
		vi.mocked(cmd.pkgHealthScan).mockResolvedValue(
			Array.from({ length: 40 }, (_, i) => ({
				id: `com.test.broken${i}`,
				install_path: `/pkgs/b${i}`,
				enabled: true,
				issue: { kind: 'manifest_missing' as const },
				detail: 'no manifest',
			}))
		);
		const { container } = mountRoutes(
			[{ route: HealthRoute, path: '/ngwa/health' }],
			'/ngwa/health'
		);
		await waitFor(() => expect(container.querySelectorAll('[data-install]').length).toBe(40));
		for (const r of container.querySelectorAll('[data-install]')) {
			expect(within(r as HTMLElement).getByRole('button', { name: 'Remove…' })).toBeTruthy();
		}
	});
});

describe('engine probe when WSL could not be asked', () => {
	it('says WSL couldn’t be asked and why, not “not on this computer”', async () => {
		const caps = {
			streaming: true,
			tool_use: true,
			thinking: false,
			artifacts: false,
			mcp: false,
			session_resume: false,
		};
		vi.mocked(cmd.detectAgent).mockImplementation(async (id: string) =>
			id === 'claude-code'
				? {
						id,
						display: 'Claude Code',
						executable_path: 'claude (WSL)',
						version: null,
						authed: null,
						auth_hint: null,
						capabilities: caps,
						unavailable: { kind: 'wsl', reason: 'Wsl/Service/CreateInstance/E_FAIL' },
					}
				: null
		);
		vi.mocked(cmd.ngwaSnapshot).mockResolvedValue(mkSnapshot(engineItems(['claude'])));
		const { container } = mountRoutes(
			[{ route: HealthRoute, path: '/ngwa/health' }],
			'/ngwa/health?section=engines'
		);
		await waitFor(() =>
			expect(
				container.querySelector('[data-engine="claude"] [data-engine-probe]')?.textContent
			).toMatch(/^Couldn’t check: .*WSL.*Wsl\/Service\/CreateInstance\/E_FAIL/)
		);
		await waitFor(() =>
			expect(
				container.querySelector('[data-engine="codex"] [data-engine-probe]')?.textContent
			).toBe('Not on this computer')
		);
	});
});
