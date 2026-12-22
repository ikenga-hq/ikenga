// /ngwa/store in a browser session. The daemon serves the Ọba git / npx
// installers (WP-18b part c), so a catalog primitive's Install is live; what it
// cannot install it names before the click — a local path in Add from URL
// reads "Local installs are desktop-only", and registry packages read
// "Packages are installed by the server operator" (covered where a package
// row exists: ngwa-store-primitives.test / use-ngwa-actions.remote.test).
//
// A registry SKILL / BUNDLE that the signed catalog also lists ("also: npx") is
// the exception: it installs through the Ọba path into the account's vault, at
// the catalog's pin. An APP, or a skill pkg with no catalog twin, stays blocked
// in the row and the sheet alike.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import * as cmd from '@/lib/tauri-cmd';
import { useShellStore } from '@/lib/shell/shell-store';
import { Route as StoreRoute } from './store';
import { PROJECTS, mkSnapshot, mountRoutes } from './-ngwa-test-fixtures';

const SHA = '9c41e07a1b2c3d4e5f60718293a4b5c6d7e8f901';
const HASH = `sha256-${'ab'.repeat(32)}`;

const catalog = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
}));

vi.mock('@/lib/registry/primitives', async (orig) => ({
	...(await orig<typeof import('@/lib/registry/primitives')>()),
	usePrimitiveCatalogResult: () => catalog.state,
}));

const PKGS = [
	{ name: '@ikenga/skill-groundwork', latest: '1.0.0', kind: 'skill', description: 'Groundwork' },
	{ name: '@ikenga/skill-thunderbird', latest: '1.0.0', kind: 'skill', description: 'Mail' },
	{ name: '@ikenga/pkg-tasks', latest: '0.8.3', kind: 'app', description: 'Tasks' },
	// A "skill" pkg that ships an MCP server: the catalog lists a twin, but it is
	// really a tool, so it is not skill-only.
	{ name: '@ikenga/skill-mcpish', latest: '1.0.0', kind: 'skill', description: 'Has a server' },
];

vi.mock('@/lib/registry/use-registry', async (orig) => ({
	...(await orig<typeof import('@/lib/registry/use-registry')>()),
	useRegistryIndex: () => ({
		data: { index: { pkgs: PKGS }, indexUrl: 'https://registry.test/index.json' },
		isLoading: false,
		error: null,
	}),
}));

const detail = vi.hoisted(() => ({
	manifest: {} as Record<string, unknown>,
}));

vi.mock('@/lib/registry/client', async (orig) => ({
	...(await orig<typeof import('@/lib/registry/client')>()),
	fetchPkgVersionForStore: async (_u: string, entry: { name: string }) => ({
		version: '1.0.0',
		publishedAt: '2026-09-01T00:00:00Z',
		tarball: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz',
		integrity: 'sha512-abc',
		size: 1000,
		deps: [],
		screenshots: [],
		manifest: {
			id: entry.name,
			name: entry.name,
			version: '1.0.0',
			ikenga_api: '1',
			mcp: [],
			sidecars: [],
			requires: [],
			permissions: {},
			ui: {},
			...(entry.name === '@ikenga/skill-mcpish' ? { mcp: [{ name: 'srv' }] } : {}),
			...detail.manifest,
		},
	}),
}));

const remote = vi.hoisted(() => ({ on: true }));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => remote.on,
	ngwaSnapshot: vi.fn(),
	claudeStoreList: vi.fn(),
	obaAutoUpdateAll: vi.fn(),
	obaInstallWithDeps: vi.fn(),
	claudePrimitiveEnable: vi.fn(),
}));

const m = vi.mocked(cmd);
vi.setConfig({ testTimeout: 20_000 });

const ENTRIES = [
	{
		kind: 'skill',
		name: 'scrollytelling',
		version: '0.1.0',
		description: 'Scroll-driven storytelling',
		source: 'npx',
		url: 'royalti-io/scrollytelling',
		ref: SHA,
		hash: HASH,
	},
	{
		kind: 'skill',
		name: 'groundwork',
		version: '0.3.0',
		description: 'Plan folders',
		source: 'npx',
		url: 'royalti-io/groundwork',
		ref: SHA,
		hash: HASH,
	},
	{
		kind: 'skill',
		name: 'mcpish',
		version: '0.1.0',
		description: null,
		source: 'npx',
		url: 'royalti-io/mcpish',
		ref: SHA,
		hash: HASH,
	},
	{
		kind: 'hook',
		name: 'subagent-model-floor',
		version: '0.1.0',
		description: null,
		source: 'git',
		url: 'https://github.com/royalti-io/claude-hooks',
	},
];

beforeEach(() => {
	catalog.state = {
		data: { entries: ENTRIES, verified: true },
		isLoading: false,
		isSuccess: true,
		error: null,
		refetch: vi.fn(),
	};
	m.ngwaSnapshot.mockResolvedValue(mkSnapshot([]));
	m.claudeStoreList.mockResolvedValue([]);
	m.obaAutoUpdateAll.mockResolvedValue({ updated: [], current: [], errored: [] });
	m.obaInstallWithDeps.mockResolvedValue({
		target: { kind: 'skill', name: 'groundwork' },
		installed: [],
		alreadySatisfied: [],
	} as never);
	m.claudePrimitiveEnable.mockResolvedValue({} as never);
	detail.manifest = {};
	useShellStore.setState({ projects: PROJECTS, activeProjectId: 'p1' } as never);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const openInstall = () =>
	waitFor(() => {
		const b = document.querySelector<HTMLButtonElement>('[data-storesheet] [data-open-install]');
		if (!b) throw new Error('no Install yet');
		return b;
	});

const selectCatalogRow = async () => {
	mountRoutes([{ route: StoreRoute, path: '/ngwa/store' }], '/ngwa/store');
	const sel = 'li[data-id="cat:skill:scrollytelling"]';
	await waitFor(() => expect(document.querySelector(sel)).not.toBeNull());
	fireEvent.click(document.querySelector(`${sel} [data-row]`) as Element);
	return openInstall();
};

describe('/ngwa/store: what can be installed', () => {
	it('leaves a catalog primitive installable in a browser session', async () => {
		remote.on = true;
		const install = await selectCatalogRow();
		expect(install.disabled).toBe(false);
		expect(install.title).not.toMatch(/not available/i);
	});

	it('stops a local path in Add from URL with the desktop-only reason', async () => {
		remote.on = true;
		mountRoutes([{ route: StoreRoute, path: '/ngwa/store' }], '/ngwa/store');
		await waitFor(() => expect(document.querySelector('[data-id^="cat:"]')).not.toBeNull());
		fireEvent.click(screen.getAllByRole('button', { name: 'Add from URL' })[0] as HTMLElement);
		const input = (await screen.findByLabelText(/^Git address or npx name/)) as HTMLInputElement;
		fireEvent.change(input, { target: { value: '/home/me/skills/pdf' } });
		const resolve = screen.getByRole('button', { name: 'Look it up' }) as HTMLButtonElement;
		expect(resolve.disabled).toBe(true);
		expect(resolve.title).toBe('Local installs are desktop-only');
		fireEvent.change(input, { target: { value: 'https://github.com/o/pdf' } });
		expect(resolve.disabled).toBe(false);
	});

	it('leaves Install enabled on the desktop', async () => {
		remote.on = false;
		const install = await selectCatalogRow();
		expect(install.disabled).toBe(false);
	});

	it('does not block a local path on the desktop', async () => {
		remote.on = false;
		mountRoutes([{ route: StoreRoute, path: '/ngwa/store' }], '/ngwa/store');
		await waitFor(() => expect(document.querySelector('[data-id^="cat:"]')).not.toBeNull());
		fireEvent.click(screen.getAllByRole('button', { name: 'Add from URL' })[0] as HTMLElement);
		const input = (await screen.findByLabelText(/^Git address or npx name/)) as HTMLInputElement;
		fireEvent.change(input, { target: { value: '/home/me/skills/pdf' } });
		expect((screen.getByRole('button', { name: 'Look it up' }) as HTMLButtonElement).disabled).toBe(
			false
		);
	});
});

describe('/ngwa/store: packages in a browser session', () => {
	const REASON = 'Packages are installed by the server operator';
	/** Pick a package and wait for what it asks for to be read. */
	const selectPackage = async (id: string) => {
		mountRoutes([{ route: StoreRoute, path: '/ngwa/store' }], '/ngwa/store');
		const sel = `li[data-id="${id}"] [data-row]`;
		await waitFor(() => expect(document.querySelector(sel)).not.toBeNull());
		fireEvent.click(document.querySelector(sel) as Element);
		const install = await openInstall();
		await waitFor(() =>
			expect(document.querySelector('[data-storesheet]')?.textContent).toContain(
				'It will be able to'
			)
		);
		return install;
	};
	const blocked = () =>
		document.querySelector('[data-storesheet] [data-install-blocked]')?.textContent;

	it('a skill that npx also has installs from there, at exactly the version the list names', async () => {
		remote.on = true;
		const install = await selectPackage('@ikenga/skill-groundwork');
		expect(install.disabled).toBe(false);
		expect(document.querySelector('[data-oba-note]')?.textContent).toBe(
			'From a browser this installs the copy on npx, not the package.'
		);
		// What vouches for it is about that copy, not the package.
		expect(document.querySelector('[data-oba-trust]')).not.toBeNull();
		expect(document.querySelector('[data-pinned-version]')?.textContent).toContain(SHA.slice(0, 7));

		fireEvent.click(install);
		const sheet = screen.getByRole('dialog');
		expect(sheet.textContent).toContain('unsigned');
		fireEvent.click(sheet.querySelector('[data-install]') as Element);
		await waitFor(() => expect(m.obaInstallWithDeps).toHaveBeenCalledTimes(1));
		const args = m.obaInstallWithDeps.mock.calls[0];
		expect(args.slice(0, 4)).toEqual(['skill', 'groundwork', 'npx', 'royalti-io/groundwork']);
		// gitRef (a SHA is the pin, not a ref), fromCatalog, and the pin passed through.
		expect(args[5]).toBeNull();
		expect(args[6]).toBe(true);
		expect(args[7]).toEqual({ sha: SHA, hash: HASH });
		await waitFor(() =>
			expect(m.claudePrimitiveEnable).toHaveBeenCalledWith('skill', 'groundwork', 'project:p1')
		);
	});

	it.each([
		['an app', '@ikenga/pkg-tasks'],
		['a skill with nowhere else to get it', '@ikenga/skill-thunderbird'],
		['a “skill” that turns out to hold a tool', '@ikenga/skill-mcpish'],
	])('%s can’t be installed here, and says why', async (_what, id) => {
		remote.on = true;
		const install = await selectPackage(id);
		await waitFor(() => expect(blocked()).toBe(REASON));
		expect(install.disabled).toBe(true);
		expect(install.title).toBe(REASON);
		expect(document.querySelector('[data-oba-note]')).toBeNull();
		fireEvent.click(install);
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(m.obaInstallWithDeps).not.toHaveBeenCalled();
	});

	it.each(['@ikenga/skill-groundwork', '@ikenga/pkg-tasks'])(
		'on the desktop %s installs as the package it is',
		async (id) => {
			remote.on = false;
			const install = await selectPackage(id);
			expect(install.disabled).toBe(false);
			expect(document.querySelector('[data-oba-note]')).toBeNull();
			expect(m.obaInstallWithDeps).not.toHaveBeenCalled();
		}
	);
});
