// Every address Settings has ever had opens the page that has its settings
// now. The routes are the app's own files, joined the way `routeTree.gen.ts`
// joins them (the whole tree can't be imported here: the root pulls in CSS).
// Nothing is rendered: a redirect is decided while the route loads.

import {
	type AnyRoute,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from '@tanstack/react-router';
import { describe, expect, it, vi } from 'vitest';

// The brand logos can't be loaded outside a bundler, and no address needs them.
vi.mock('@/shell/onboarding/engine-logo', () => ({ EngineLogo: () => null }));

import { SETTINGS_SECTIONS, settingsRoute } from '@/shell/settings/nav';

type RouteFile = { Route: AnyRoute };
const pages = import.meta.glob<RouteFile>(['./*.tsx', '!./-*', '!./route.tsx'], { eager: true });
const { Route: SettingsRoute } = Object.values(
	import.meta.glob<RouteFile>('./route.tsx', { eager: true })
)[0]!;
const join = (route: AnyRoute, id: string, parent: AnyRoute): any =>
	(route as any).update({ id, path: id, getParentRoute: () => parent });

const root = createRootRoute();
const settings = join(SettingsRoute, '/settings', root);
const file = (name: string) => pages[`./${name}.tsx`]!.Route;
const actions = join(file('actions'), '/actions', settings);
const routeTree = root.addChildren([
	settings.addChildren([
		actions.addChildren([join(file('actions.$tab'), '/$tab', actions)]),
		...Object.keys(pages)
			.map((path) => path.slice(2, -4))
			.filter((name) => !name.startsWith('actions'))
			.map((name) => join(file(name), name === 'index' ? '/' : `/${name}`, settings)),
	]),
	// Ngwa's own pages are its tests' business; here they only have to be reached.
	...['/ngwa/health', '/ngwa/store'].map((path) =>
		createRoute({ getParentRoute: () => root, path })
	),
]);

async function open(address: string) {
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [address] }),
	});
	await router.load();
	const { pathname, search } = router.state.location;
	return { pathname, search };
}

/** Old address → page, and the setting it was about. */
const MOVED: Array<[from: string, to: string, show?: string]> = [
	['/settings', '/settings/appearance'],
	['/settings/', '/settings/appearance'],
	['/settings/activity-bar', '/settings/layout', 'pins'],
	['/settings/agent', '/settings/engines'],
	['/settings/artifact-grid', '/settings/layout', 'workspace.artifact.defaultSink'],
	['/settings/backup', '/settings/storage', 'backups'],
	['/settings/data-health', '/settings/storage', 'data-health'],
	['/settings/integrations', '/settings/services'],
	['/settings/onboarding', '/settings/about', 'first-run'],
	['/settings/people', '/settings/members'],
	['/settings/workspace', '/settings/layout'],
	['/settings/actions', '/settings/actions/actions'],
	['/settings/actions/nonsense', '/settings/actions/actions'],
];

/** Addresses that still are what they were. */
const KEPT = [
	'/settings/about',
	'/settings/access',
	'/settings/actions/actions',
	'/settings/actions/editor',
	'/settings/actions/import',
	'/settings/actions/keys',
	'/settings/actions/menus',
	'/settings/ai-accounts',
	'/settings/appearance',
	'/settings/audit',
	'/settings/devices',
	'/settings/engines',
	'/settings/links',
	'/settings/members',
	'/settings/notifications',
	'/settings/policies',
	'/settings/profile',
	'/settings/projects',
	'/settings/secrets',
	'/settings/spending',
	'/settings/storage',
	'/settings/terminal',
];

const PACKAGES = ['/settings/packages', '/settings/pkg-audit', '/settings/pkg-health'];

describe('old settings addresses', () => {
	it('cover every file in the folder', () => {
		const known = [
			...MOVED.map(([from]) => from),
			...KEPT,
			...PACKAGES,
			'/settings/services',
			'/settings/permissions',
			'/settings/layout',
		];
		for (const path of Object.keys(pages)) {
			const name = path.slice(2, -4);
			if (name === 'index' || name === 'actions.$tab') continue;
			expect(known).toContain(`/settings/${name}`);
		}
	});

	it.each(MOVED)('%s → %s', async (from, to, show) => {
		expect(await open(from)).toEqual({ pathname: to, search: show ? { show } : {} });
	});

	it.each(KEPT)('%s stays', async (address) => {
		expect((await open(address)).pathname).toBe(address);
	});

	it('package pages go to Ngwa', async () => {
		expect((await open('/settings/packages')).pathname).toBe('/ngwa/store');
		for (const from of ['/settings/pkg-audit', '/settings/pkg-health']) {
			expect(await open(from)).toEqual({
				pathname: '/ngwa/health',
				search: { section: 'violations' },
			});
		}
	});

	it('every page in the sidebar has an address that stays', async () => {
		for (const section of SETTINGS_SECTIONS) {
			const route = settingsRoute(section.id);
			expect((await open(route)).pathname, section.label).toBe(route);
		}
	});

	it('`?show=` survives beside a page’s own query', async () => {
		expect((await open('/settings/audit?show=audit&kind=permission')).search).toEqual({
			show: 'audit',
			kind: 'permission',
		});
	});
});
