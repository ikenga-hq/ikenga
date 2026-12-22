// The Store: its list, the panel beside it, the install sheet and updates.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NgwaStoreSurface, type NgwaStoreSurfaceProps } from './ngwa-store-surface';
import { NeedsApprovalError, type StoreUpdateOptions } from '@/lib/ngwa/use-store-install';
import { useUpdateApprovals } from '@/lib/ngwa/use-update-approvals';
import type { NgwaStoreEntry } from '@/lib/ngwa/enrichment';
import type { StorePkgVersion } from '@/lib/registry/client';

afterEach(() => {
	cleanup();
});

function renderWithClient(ui: React.ReactElement) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const mockCatalog: NgwaStoreEntry[] = [
	{
		id: '@ikenga/pkg-tasks',
		name: '@ikenga/pkg-tasks',
		displayName: 'pkg-tasks',
		description: 'Task management package',
		version: '0.8.2',
		latestVersion: '0.8.3',
		kind: 'app',
		trustFacet: 'signed',
		installedItem: {
			id: '@ikenga/pkg-tasks',
			name: '@ikenga/pkg-tasks',
			display_name: 'pkg-tasks',
			description: 'Task management package',
			version: '0.8.2',
			latest_version: '0.8.3',
			kind: 'app',
			scope: { kind: 'personal' },
			origin: {
				source: 'registry',
				url: 'https://registry.ikenga.dev/index.json',
				ref: null,
				resolved_version: '0.8.2',
				publisher: 'ikenga-hq',
				managed: true,
				auto_update: false,
				installed_at_ms: 1_726_000_000_000,
				updated_at_ms: 1_726_900_000_000,
			},
			state: 'update',
			runtime: null,
			trust: {
				state: 'granted',
				signed: true,
				auto_trusted: false,
				review_pending: false,
				perms: null,
				last_granted_at_ms: 1_726_900_000_000,
			},
			placements: [],
			usage: {
				source: 'transcript',
				last_used_ms: 1_726_950_000_000,
				count_7d: 5,
				count_30d: 20,
				tokens_30d: 150,
				window_start_ms: 1_724_000_000_000,
			},
			requires: [],
			required_by: [],
			owner_pkg_id: null,
			install_path: '/Users/x/.ikenga/pkgs/pkg-tasks',
			engines: ['claude'],
		},
		isUpdate: true,
		registryEntry: {
			name: '@ikenga/pkg-tasks',
			latest: '0.8.3',
			detail: 'https://example.com/tasks.json',
		},
	},
	{
		id: 'skill-groundwork',
		name: 'skill-groundwork',
		displayName: 'skill-groundwork',
		description: 'Foundational prompt skill',
		version: '1.0.0',
		latestVersion: '1.0.0',
		kind: 'skill',
		trustFacet: 'signed',
		installedItem: null,
		isUpdate: false,
		registryEntry: {
			name: 'skill-groundwork',
			latest: '1.0.0',
			detail: 'https://example.com/gw.json',
		},
	},
];

/** A registry detail-file version, as `fetchPkgVersionForStore` returns it. */
function detailVersion(
	manifest: Record<string, unknown>,
	extra: Record<string, unknown> = {}
): StorePkgVersion {
	return {
		version: '1.0.0',
		publishedAt: '2026-09-01T00:00:00Z',
		tarball: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz',
		integrity: 'sha512-abc',
		size: 2_500_000,
		deps: [],
		screenshots: [],
		...extra,
		manifest: {
			id: 'com.ikenga.groundwork',
			name: 'groundwork',
			version: '1.0.0',
			ikenga_api: '1',
			author: { name: 'Royalti', key: 'royalti' },
			mcp: [],
			sidecars: [],
			requires: [],
			permissions: {},
			ui: {},
			...manifest,
		},
	} as unknown as StorePkgVersion;
}

const studioLike = detailVersion({
	requires: [
		{ kind: 'bundle', name: 'studio-archetypes', source: 'npx' },
		{ kind: 'skill', name: 'studio-doctor' },
	],
	mcp: [{ name: 'studio', command: 'bun', args: [], env: {} }],
	permissions: {
		'shell.execute': ['bun', 'ffmpeg'],
		net: ['https://esm.sh', 'http://127.0.0.1:*'],
	},
});


// ── finding things on the page ──
const row = (id: string) => document.querySelector(`li[data-id="${id}"]`) as HTMLElement;
const pick = (id: string) => fireEvent.click(row(id).querySelector('[data-row]') as HTMLElement);
const panel = () => document.querySelector('[data-storesheet]') as HTMLElement;
/** The panel's button that opens the install sheet, once it can be pressed. */
const openButton = () => panel().querySelector('[data-open-install]') as HTMLButtonElement;
/** Press Install in the panel and return the sheet that asks. */
async function askInstall() {
	await waitFor(() => expect(openButton()?.disabled).toBe(false));
	fireEvent.click(openButton());
	return screen.getByRole('dialog');
}
const allow = (sheet: HTMLElement) => sheet.querySelector('[data-install]') as HTMLButtonElement;

const TASKS = '@ikenga/pkg-tasks';
const GW = 'skill-groundwork';

describe('the Store', () => {
	it('lists updates first, then the rest by kind, each once', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} onUpdateAll={vi.fn()} />);
		const groups = [...document.querySelectorAll('[data-group]')].map((g) => [
			g.getAttribute('data-group'),
			[...g.querySelectorAll('li')].map((l) => l.getAttribute('data-id')),
		]);
		expect(groups).toEqual([
			['updates', [TASKS]],
			['skills', [GW]],
		]);
	});

	it('an update says from and to, and Update all says how many', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} onUpdateAll={vi.fn()} />);
		expect(row(TASKS).textContent).toContain('0.8.2 to 0.8.3');
		expect(screen.getByRole('button', { name: 'Update all 1' })).toBeDefined();
	});

	it('the sidebar’s search narrows the list, and the count says so', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} filter={{ search: 'groundwork' }} />);
		expect(row(GW)).not.toBeNull();
		expect(row(TASKS)).toBeNull();
		expect(document.querySelector('[data-store-count]')?.textContent).toContain('1 of 2');
	});

	it('the sidebar’s kind narrows the list', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} filter={{ group: 'skills' }} />);
		expect(row(GW)).not.toBeNull();
		expect(row(TASKS)).toBeNull();
	});

	it('nothing is beside the list until a row is picked, and Close goes back to that', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} />);
		expect(panel()).toBeNull();
		pick(GW);
		expect(within(panel()).getByRole('heading', { level: 2 })).toBeDefined();
		fireEvent.click(within(panel()).getByRole('button', { name: 'Close' }));
		expect(panel()).toBeNull();
	});

	it('a row’s Update updates; Install only ever opens the sheet that asks', async () => {
		const onUpdate = vi.fn();
		const onInstall = vi.fn();
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				onUpdate={onUpdate}
				onInstall={onInstall}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
			/>
		);
		fireEvent.click(within(row(TASKS)).getByRole('button', { name: 'Update' }));
		expect(onUpdate).toHaveBeenCalledWith(mockCatalog[0]);

		pick(GW);
		const sheet = await askInstall();
		expect(sheet.textContent).toContain('groundwork');
		fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(onInstall).not.toHaveBeenCalled();
	});

	it('reads what a package asks for only when it is picked', async () => {
		const loadDetail = vi.fn().mockResolvedValue(studioLike);
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} loadDetail={loadDetail} />);
		expect(loadDetail).not.toHaveBeenCalled();
		pick(GW);
		await waitFor(() => expect(panel().querySelector('[data-requires]')).not.toBeNull());
		expect(loadDetail).toHaveBeenCalledTimes(1);
		expect(loadDetail.mock.calls[0][0]).toBe(mockCatalog[1]);
	});

	it('the panel says what it can do, what it brings, who made it and how we know', async () => {
		const loadDetail = vi.fn().mockResolvedValue(studioLike);
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} loadDetail={loadDetail} />);
		pick(GW);
		await waitFor(() => expect(panel().querySelector('[data-requires]')).not.toBeNull());
		const brings = panel().querySelector('[data-requires]') as HTMLElement;
		expect(within(brings).getByText('studio-archetypes')).toBeDefined();
		expect(within(brings).getByText('studio-doctor')).toBeDefined();
		expect(within(brings).getByText('Tools')).toBeDefined();
		const text = panel().textContent ?? '';
		for (const t of ['by Royalti', '2.4 MB', 'Run a program', 'ffmpeg', 'esm.sh', '127.0.0.1:*']) {
			expect(text).toContain(t);
		}
		// Only of what it really doesn't ask for.
		expect(panel().querySelector('[data-not-asked]')?.textContent).toBe(
			'It does not ask to write files outside its own folder or to read your saved keys.'
		);
		// Signed by us as a list, and not by whoever made it: both are said.
		expect(panel().querySelector('[data-trust-how]')?.textContent).toMatch(
			/Ikenga signed the list.*Whoever made it hasn’t signed it themselves/
		);
	});

	it('lists all of it in full, and one press allows it and installs where you chose', async () => {
		const onInstall = vi.fn();
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(studioLike)}
				onInstall={onInstall}
				activeProjectName="royalti-co"
			/>
		);
		pick(GW);
		const sheet = await askInstall();
		expect(within(sheet).queryAllByRole('checkbox')).toHaveLength(0);
		// Every program and every site, none folded away.
		for (const exact of ['bun', 'ffmpeg', 'esm.sh', '127.0.0.1:*']) {
			expect(within(sheet).getByText(exact).closest('details, [hidden]')).toBeNull();
		}
		const install = within(sheet).getByRole('button', {
			name: 'Allow and install',
		}) as HTMLButtonElement;
		expect(install.disabled).toBe(false);
		// Enter on opening answers nothing: no control has the focus.
		expect(document.activeElement).toBe(sheet);
		fireEvent.keyDown(sheet, { key: 'Enter' });
		expect(onInstall).not.toHaveBeenCalled();

		fireEvent.click(install);
		expect(onInstall).toHaveBeenCalledWith(mockCatalog[1], 'project');
	});

	it('a package that may reach any site says so, with the * it declared', async () => {
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(
					detailVersion({ permissions: { net: ['*'] } })
				)}
				onInstall={vi.fn()}
			/>
		);
		pick(GW);
		const sheet = await askInstall();
		expect(within(sheet).getByText('Reach any website')).toBeDefined();
		expect(within(sheet).getByText('*')).toBeDefined();
	});

	it('one that asks for nothing says Install, not Allow', async () => {
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				onInstall={vi.fn()}
			/>
		);
		pick(GW);
		const sheet = await askInstall();
		expect(within(sheet).getByRole('radio', { name: /Only this project/ })).toBeDefined();
		expect(allow(sheet).disabled).toBe(false);
		expect(allow(sheet).textContent).toBe('Install');
	});

	it.each([
		['one entry of another shape', { net: ['a.com'], 'fs.write': [{ path: '/etc' }] }],
		['a kind that isn’t a list', { 'shell.execute': 'rm' }],
		['no list at all', null],
	])('Install stays off when the list can’t be shown in full: %s', async (_what, permissions) => {
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({ permissions }))}
				onInstall={vi.fn()}
			/>
		);
		pick(GW);
		await waitFor(() =>
			expect(panel().querySelector('[data-install-blocked]')?.textContent).toMatch(
				/couldn’t be read, so it can’t be installed/
			)
		);
		expect(openButton().disabled).toBe(true);
	});

	it('Install stays off while what it asks for isn’t known', () => {
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} onInstall={vi.fn()} />);
		pick(GW);
		expect(openButton().disabled).toBe(true);
		expect(panel().querySelector('[data-detail-missing]')).not.toBeNull();
		expect(panel().querySelector('[data-install-blocked]')?.textContent).toMatch(/isn’t known/);
	});

	it('when that couldn’t be read it says so, and Try again reads it', async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new Error('HTTP 404'))
			.mockResolvedValueOnce(studioLike);
		renderWithClient(
			<NgwaStoreSurface catalog={mockCatalog} loadDetail={loadDetail} onInstall={vi.fn()} />
		);
		pick(GW);
		expect((await screen.findByText(/HTTP 404/)).closest('[data-detail-error]')).not.toBeNull();
		expect(openButton().disabled).toBe(true);
		fireEvent.click(within(panel()).getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(openButton().disabled).toBe(false));
	});

	it('Every project is chosen on the same sheet; Escape closes it and installs nothing', async () => {
		const onInstall = vi.fn();
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				onInstall={onInstall}
			/>
		);
		pick(GW);
		let sheet = await askInstall();
		expect(within(sheet).getAllByRole('radio')).toHaveLength(2);
		fireEvent.keyDown(sheet, { key: 'Escape' });
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(onInstall).not.toHaveBeenCalled();

		sheet = await askInstall();
		fireEvent.click(within(sheet).getByRole('radio', { name: /Every project/ }));
		fireEvent.click(allow(sheet));
		expect(onInstall).toHaveBeenCalledWith(mockCatalog[1], 'personal');
	});

	it('DEC-71: with the Default project open there is no project to choose', async () => {
		const onInstall = vi.fn();
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				onInstall={onInstall}
				activeProjectName="Default"
				activeProjectId="default"
			/>
		);
		pick(GW);
		const sheet = await askInstall();
		const radios = within(sheet).getAllByRole('radio') as HTMLInputElement[];
		expect(radios).toHaveLength(1);
		expect(radios[0]?.checked).toBe(true);
		expect(sheet.textContent).not.toContain('Default');
		fireEvent.click(allow(sheet));
		expect(onInstall).toHaveBeenLastCalledWith(mockCatalog[1], 'personal');
	});

	it('a real project is there to choose, and chosen first', async () => {
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				onInstall={vi.fn()}
				activeProjectName="Kinnect"
				activeProjectId="kinnect"
			/>
		);
		pick(GW);
		const sheet = await askInstall();
		expect(
			(within(sheet).getByRole('radio', { name: /Only Kinnect/ }) as HTMLInputElement).checked
		).toBe(true);
		expect(within(sheet).getAllByRole('radio')).toHaveLength(2);
	});

	it('Update all opens a review of each update and applies only on confirm', () => {
		const onUpdateAll = vi.fn();
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} onUpdateAll={onUpdateAll} />);

		fireEvent.click(screen.getByRole('button', { name: 'Update all 1' }));
		const dialog = screen.getByRole('dialog');
		expect(within(dialog).getByText('Update 1 thing?')).toBeDefined();
		expect(within(dialog).getByText('0.8.2 to 0.8.3')).toBeDefined();
		expect(onUpdateAll).not.toHaveBeenCalled();

		fireEvent.click(within(dialog).getByRole('button', { name: 'Update all 1' }));
		expect(onUpdateAll).toHaveBeenCalledWith([mockCatalog[0]]);
	});

	it('turns Install into a progress row for the real promise, then a readable failure with Try again', async () => {
		let reject: (e: Error) => void = () => {};
		const onInstall = vi.fn(
			() =>
				new Promise<void>((_, rej) => {
					reject = rej;
				})
		);
		const loadDetail = vi.fn().mockResolvedValue(detailVersion({}));
		renderWithClient(
			<NgwaStoreSurface catalog={mockCatalog} loadDetail={loadDetail} onInstall={onInstall} />
		);
		pick(GW);
		fireEvent.click(allow(await askInstall()));
		expect(onInstall).toHaveBeenCalledWith(mockCatalog[1], 'project');
		const foot = panel().querySelector('[data-sheetfoot]') as HTMLElement;
		// The button is replaced by a step label over an indeterminate bar.
		expect(within(foot).getByRole('status').textContent).toContain('Installing');
		expect(within(foot).getByRole('progressbar')).toBeDefined();
		expect(openButton()).toBeNull();
		expect(
			row(GW).getAttribute('aria-busy')
		).toBe('true');

		reject(new Error('npm warn tar TAR_ENTRY_ERROR ENOSPC: no space left on device, write'));
		const alert = await within(foot).findByRole('alert');
		expect(alert.textContent).toMatch(
			/^Not enough disk space to install .+\. Free some space and try again\.$/
		);
		expect(within(foot).queryByRole('progressbar')).toBeNull();

		// The raw log sits behind Show details.
		expect(within(foot).queryByText(/TAR_ENTRY_ERROR/)).toBeNull();
		fireEvent.click(within(foot).getByRole('button', { name: 'Show details' }));
		expect(within(foot).getByText(/TAR_ENTRY_ERROR/)).toBeDefined();

		// Try again repeats the same install.
		fireEvent.click(within(foot).getByRole('button', { name: 'Try again' }));
		expect(onInstall).toHaveBeenCalledTimes(2);
		expect(onInstall).toHaveBeenLastCalledWith(mockCatalog[1], 'project');
	});

	it('a row’s Update opens it beside the list, shows Updating while in flight, and surfaces a failure', async () => {
		let reject: (e: Error) => void = () => {};
		const onUpdate = vi.fn(
			() =>
				new Promise<void>((_, rej) => {
					reject = rej;
				})
		);
		renderWithClient(
			<NgwaStoreSurface catalog={mockCatalog} onUpdate={onUpdate} />
		);

		fireEvent.click(within(row(TASKS)).getByRole('button', { name: 'Update' }));
		expect(onUpdate).toHaveBeenCalledWith(mockCatalog[0]);
		const foot = panel().querySelector('[data-sheetfoot]') as HTMLElement;
		expect(within(foot).getByRole('status').textContent).toContain('Updating');
		expect(foot.querySelector('[data-panel-update]')).toBeNull();

		reject(new Error('npm error code ECONNRESET'));
		expect((await within(foot).findByRole('alert')).textContent).toMatch(
			/Couldn't reach the package registry/
		);
		expect(within(foot).getByRole('button', { name: 'Try again' })).toBeDefined();
	});

	it('Update all shows its failure above the list', async () => {
		const onUpdateAll = vi
			.fn()
			.mockRejectedValue(new Error('1 of 1 update failed — pkg-tasks: 404'));
		renderWithClient(<NgwaStoreSurface catalog={mockCatalog} onUpdateAll={onUpdateAll} />);

		fireEvent.click(screen.getByRole('button', { name: 'Update all 1' }));
		fireEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Update all 1' })
		);
		expect(await screen.findByText('1 of 1 update failed — pkg-tasks: 404')).toBeDefined();
		expect(document.querySelector('[data-update-failures]')?.textContent).toContain('404');
	});
});

describe('an installed package that didn’t load', () => {
	const MEETINGS = '@ikenga/pkg-meetings';
	const meetings: NgwaStoreEntry = {
		id: '@ikenga/pkg-meetings',
		name: '@ikenga/pkg-meetings',
		displayName: 'pkg-meetings',
		description: 'Meetings',
		version: '0.2.1',
		latestVersion: '0.2.1',
		kind: 'app',
		trustFacet: 'unsigned',
		installedItem: null,
		isUpdate: false,
		registryEntry: {
			name: '@ikenga/pkg-meetings',
			latest: '0.2.1',
			detail: 'https://example.com/meetings.json',
		},
		broken: 'on disk but failed to load: `ui.nav` was removed in manifest v5',
	};

	it('the row says it didn’t load, and the button is Reinstall, not Install', () => {
		renderWithClient(<NgwaStoreSurface catalog={[meetings]} onInstall={vi.fn()} />);
		expect(row(MEETINGS).textContent).toContain('Didn’t load');
		expect(row(MEETINGS).textContent).not.toContain('Installed');
		pick(MEETINGS);
		expect(openButton().textContent).toMatch(/^Reinstall /);
	});

	it('Reinstall opens the sheet and runs the normal consent-gated install', async () => {
		const onInstall = vi.fn();
		const loadDetail = vi.fn().mockResolvedValue(studioLike);
		renderWithClient(
			<NgwaStoreSurface
				catalog={[meetings]}
				loadDetail={loadDetail}
				onInstall={onInstall}
				activeProjectName="royalti-co"
			/>
		);
		pick(MEETINGS);
		const sheet = await askInstall();
		// Opening the sheet never installs by itself.
		expect(onInstall).not.toHaveBeenCalled();

		expect(document.querySelector('[data-broken-note]')?.textContent).toMatch(/didn’t load/);
		const reinstall = within(sheet).getByRole('button', {
			name: 'Allow and reinstall',
		}) as HTMLButtonElement;
		expect(reinstall.disabled).toBe(false);
		fireEvent.click(reinstall);
		expect(onInstall).toHaveBeenCalledWith(meetings, 'project');
	});

	it('?pkg= opens it, which is where Reinstall elsewhere leads', async () => {
		const loadDetail = vi.fn().mockResolvedValue(detailVersion({}));
		renderWithClient(
			<NgwaStoreSurface
				catalog={[meetings]}
				loadDetail={loadDetail}
				onInstall={vi.fn()}
				initialSelectedId="@ikenga/pkg-meetings"
			/>
		);
		await waitFor(() => expect(openButton()?.textContent).toMatch(/^Reinstall /));
	});
});

// ─── Updates held for approval (WP-41-F1 in the Store) ───────────────────────

const TASKS_REVIEW = {
	pkg_id: '@ikenga/pkg-tasks',
	manifest_version: '0.8.3',
	old_capabilities: '{}',
	new_capabilities: '{"net":["https://api.example.com"]}',
	prior_approved_at_ms: 0,
};

/** The Store route's wiring: the surface plus the shared approvals hook,
 *  whose modal is mounted once beside it. */
function StoreWithApprovals({
	update,
	...props
}: Omit<NgwaStoreSurfaceProps, 'updateApprovals' | 'onUpdate'> & {
	update: (entry: NgwaStoreEntry, opts?: StoreUpdateOptions) => Promise<void>;
}) {
	const approvals = useUpdateApprovals({ update });
	return (
		<>
			<NgwaStoreSurface {...props} onUpdate={update} updateApprovals={approvals} />
			{approvals.element}
		</>
	);
}

/** Held unless re-run approved. */
function heldUpdate() {
	return vi.fn((entry: NgwaStoreEntry, opts?: StoreUpdateOptions) =>
		opts?.approved
			? Promise.resolve()
			: Promise.reject(new NeedsApprovalError([{ entry, review: TASKS_REVIEW }]))
	);
}

describe('updates that ask for something new', () => {
	it('a held row Update opens the trust review instead of failing; Approve runs it approved', async () => {
		const update = heldUpdate();
		renderWithClient(<StoreWithApprovals catalog={mockCatalog} update={update} />);

		fireEvent.click(within(row(TASKS)).getByRole('button', { name: 'Update' }));
		const held = await screen.findByTestId('trust-review-row-@ikenga/pkg-tasks');
		expect(screen.getByText('This update asks for something new')).toBeDefined();
		expect(screen.queryByText(/Couldn’t|failed/)).toBeNull();

		fireEvent.click(within(held).getByTestId('trust-review-approve-@ikenga/pkg-tasks'));
		await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
		expect(update.mock.calls[1]).toEqual([mockCatalog[0], { approved: true }]);
		await waitFor(() => expect(screen.queryByText('This update asks for something new')).toBeNull());
		expect(document.querySelector('[data-update-approvals]')).toBeNull();
	});

	it('Reject drops it: nothing is re-run and the strip clears', async () => {
		const update = heldUpdate();
		renderWithClient(<StoreWithApprovals catalog={mockCatalog} update={update} />);

		fireEvent.click(within(row(TASKS)).getByRole('button', { name: 'Update' }));
		await screen.findByTestId('trust-review-row-@ikenga/pkg-tasks');
		fireEvent.click(screen.getByTestId('trust-review-reject-@ikenga/pkg-tasks'));
		await waitFor(() => expect(screen.queryByText('This update asks for something new')).toBeNull());
		expect(update).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[data-update-approvals]')).toBeNull();
	});

	it('Update all puts approvals beside the updates ("asks for something new", Review) apart from real failures', async () => {
		const update = heldUpdate();
		const other: NgwaStoreEntry = {
			...mockCatalog[0],
			id: '@ikenga/pkg-notes',
			name: '@ikenga/pkg-notes',
			displayName: 'pkg-notes',
		};
		const catalog = [mockCatalog[0], other, mockCatalog[1]];
		const onUpdateAll = vi
			.fn()
			.mockRejectedValue(
				new NeedsApprovalError(
					[{ entry: mockCatalog[0], review: TASKS_REVIEW }],
					['pkg-notes: 404']
				)
			);
		renderWithClient(
			<StoreWithApprovals catalog={catalog} update={update} onUpdateAll={onUpdateAll} />
		);

		fireEvent.click(screen.getByRole('button', { name: 'Update all 2' }));
		fireEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Update all 2' })
		);

		// The review opens for the held row…
		await screen.findByTestId('trust-review-row-@ikenga/pkg-tasks');
		// …the list says it is waiting, and shows the real failure apart.
		const strip = document.querySelector('[data-updates]') as HTMLElement;
		const failed = document.querySelector('[data-update-failures]');
		expect(strip.querySelector('[data-update-approvals]')?.textContent).toContain(
			'1 asks for something new'
		);
		expect(failed?.textContent).toContain(
			'1 of 2 failed — pkg-notes: 404'
		);
		expect(failed?.textContent).not.toMatch(/tasks/);

		// Closing the modal keeps the hold; Review reopens it.
		fireEvent.click(
			screen.getAllByRole('button', { name: 'Close' }).find((b) => b.textContent === 'Close')!
		);
		await waitFor(() => expect(screen.queryByText('This update asks for something new')).toBeNull());
		fireEvent.click(within(strip).getByRole('button', { name: 'Review' }));
		expect(await screen.findByText('This update asks for something new')).toBeDefined();
	});
});

describe('the Store: snapshot failure is not a registry outage', () => {
	it('what is installed couldn’t be read: says that, with why and Try again', () => {
		const onRetry = vi.fn();
		const { container } = renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				error={new Error("Command 'ngwa_snapshot' failed: boom")}
				onRetry={onRetry}
			/>
		);
		const state = container.querySelector(
			'[data-state="ngwa-store-snapshot-error"]'
		) as HTMLElement;
		expect(state).not.toBeNull();
		expect(state.textContent).toContain("Can’t tell what is installed");
		expect(state.textContent).toContain("Command 'ngwa_snapshot' failed: boom");
		expect(screen.queryByText(/Can’t reach the Store/)).toBeNull();
		fireEvent.click(within(state).getByRole('button', { name: 'Try again' }));
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	it('“Can’t reach the Store” is for the list itself; what is on screen stays readable', () => {
		const onRecheckIndex = vi.fn();
		const { container } = renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				indexError={new Error('Failed to fetch')}
				indexCheckedAt={Date.now() - 3 * 3_600_000}
				onRecheckIndex={onRecheckIndex}
			/>
		);
		const note = container.querySelector('[data-index-error="offline"]') as HTMLElement;
		expect(note.textContent).toContain('Can’t reach the Store');
		expect(note.textContent).toContain('This is the list from');
		expect(row(GW)).not.toBeNull();
		fireEvent.click(within(note).getByRole('button', { name: 'Try again' }));
		expect(onRecheckIndex).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-state="ngwa-store-snapshot-error"]')).toBeNull();
	});

	it('a list that fails its signature shows no rows, not even older ones', () => {
		const { container } = renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				indexError={new Error('index.json signature did not verify')}
			/>
		);
		expect(container.querySelector('[data-index-error="signature"]')).not.toBeNull();
		expect(container.querySelectorAll('[data-row]')).toHaveLength(0);
	});

	it('a git and npx list that failed is named, and is not the Store being down', () => {
		const { container } = renderWithClient(
			<NgwaStoreSurface catalog={mockCatalog} catalogStatus="error" catalogError="fetch failed" />
		);
		const notice = container.querySelector('[data-catalog-unavailable]') as HTMLElement;
		expect(notice.textContent).toContain('git and npx');
		expect(notice.textContent).toContain('fetch failed');
		expect(container.querySelector('[data-index-error]')).toBeNull();
		expect(row(GW)).not.toBeNull();
	});
});

describe('the Store: disabledReason (WP-S)', () => {
	it('uses disabledReason for update button title when onUpdate is undefined', () => {
		renderWithClient(
			<NgwaStoreSurface catalog={mockCatalog} disabledReason="Not available on this server yet" />
		);
		const updateBtn = within(row(TASKS)).getByRole<HTMLButtonElement>('button', { name: 'Update' });
		expect(updateBtn).not.toBeNull();
		expect(updateBtn?.disabled).toBe(true);
		expect(updateBtn?.title).toBe('Not available on this server yet');
	});

	it('uses disabledReason for install button in sheet when onInstall is undefined', async () => {
		const loadDetail = vi
			.fn()
			.mockResolvedValue(detailVersion({ id: 'skill-groundwork', name: 'skill-groundwork' }));
		renderWithClient(
			<NgwaStoreSurface
				catalog={mockCatalog}
				initialSelectedId="skill-groundwork"
				loadDetail={loadDetail}
				disabledReason="Not available on this server yet"
			/>
		);
		const sheet = document.querySelector('[data-storesheet]');
		expect(sheet).not.toBeNull();
		await waitFor(() => {
			const blocked = sheet?.querySelector('[data-install-blocked]');
			expect(blocked?.textContent).toBe('Not available on this server yet');
		});
	});
});

describe('the Store: skill pkgs installed through the Ọba path', () => {
	const SHA = '9c41e07a1b2c3d4e5f60718293a4b5c6d7e8f901';
	const twin = (over: Record<string, unknown> = {}) => ({
		kind: 'skill' as const,
		name: 'groundwork',
		version: '0.3.0',
		description: null,
		source: 'npx' as const,
		url: 'royalti-io/groundwork',
		ref: SHA,
		...over,
	});
	const skillPkg = (alsoEntry: ReturnType<typeof twin> | null): NgwaStoreEntry => ({
		...mockCatalog[1],
		id: '@ikenga/skill-groundwork',
		name: '@ikenga/skill-groundwork',
		displayName: 'skill-groundwork',
		alsoFrom: alsoEntry ? { source: alsoEntry.source, url: alsoEntry.url } : null,
		alsoEntry,
	});
	const REASON = 'Packages are installed by the server operator';
	const outcome = {
		scope: 'workspace' as const,
		placed: [],
		alsoEnabled: [],
		leftInPlace: [],
	};

	it('an unpinned twin says the version isn’t named, then installs unpinned', async () => {
		const entry = skillPkg(twin({ ref: undefined }));
		const onInstallPrimitive = vi.fn().mockResolvedValue(outcome);
		renderWithClient(
			<NgwaStoreSurface
				catalog={[entry]}
				initialSelectedId={entry.id}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				disabledReason={REASON}
				onInstallPrimitive={onInstallPrimitive}
			/>
		);
		const sheet = await askInstall();
		const install = allow(sheet);
		expect(sheet.querySelector('[data-consent="unpinned"]')).not.toBeNull();
		expect(document.querySelector('[data-pinned-version]')?.textContent).toMatch(
			/doesn’t name an exact version/
		);
		expect(install.disabled).toBe(false);
		fireEvent.click(install);
		await waitFor(() => expect(onInstallPrimitive).toHaveBeenCalledTimes(1));
		const [got, scope] = onInstallPrimitive.mock.calls[0];
		expect(got.entry.ref).toBeUndefined();
		expect(got.entry.hash).toBeUndefined();
		expect(scope).toBe('project');
	});

	it('a pinned twin passes the catalog entry (its ref) to the Ọba handler', async () => {
		const entry = skillPkg(twin());
		const onInstallPrimitive = vi.fn().mockResolvedValue(outcome);
		renderWithClient(
			<NgwaStoreSurface
				catalog={[entry]}
				initialSelectedId={entry.id}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				disabledReason={REASON}
				onInstallPrimitive={onInstallPrimitive}
			/>
		);
		const install = allow(await askInstall());
		fireEvent.click(install);
		await waitFor(() => expect(onInstallPrimitive).toHaveBeenCalledTimes(1));
		expect(onInstallPrimitive.mock.calls[0][0].entry.ref).toBe(SHA);
	});

	it('without an Ọba handler the same row is off, with the reason', async () => {
		const entry = skillPkg(twin());
		renderWithClient(
			<NgwaStoreSurface
				catalog={[entry]}
				initialSelectedId={entry.id}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				disabledReason={REASON}
			/>
		);
		expect(openButton().disabled).toBe(true);
		await waitFor(() =>
			expect(document.querySelector('[data-storesheet] [data-install-blocked]')?.textContent).toBe(
				REASON
			)
		);
	});

	it('a desktop surface (onInstall given) installs the package, not the twin', async () => {
		const entry = skillPkg(twin());
		const onInstall = vi.fn().mockResolvedValue(undefined);
		const onInstallPrimitive = vi.fn();
		renderWithClient(
			<NgwaStoreSurface
				catalog={[entry]}
				initialSelectedId={entry.id}
				loadDetail={vi.fn().mockResolvedValue(detailVersion({}))}
				onInstall={onInstall}
				onInstallPrimitive={onInstallPrimitive}
			/>
		);
		const install = allow(await askInstall());
		expect(document.querySelector('[data-oba-note]')).toBeNull();
		fireEvent.click(install);
		await waitFor(() => expect(onInstall).toHaveBeenCalledTimes(1));
		expect(onInstallPrimitive).not.toHaveBeenCalled();
	});
});
