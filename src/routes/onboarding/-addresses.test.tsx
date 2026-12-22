// Every address first run ever had opens the page, or Home once set up.

import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/shell/onboarding/first-run', () => ({ FirstRun: () => <p>first run</p> }));

import { createDefaultOnboardingState, useShellStore } from '@/lib/shell/shell-store';
import { Route as OldStep } from './$';
import { Route as Page } from './index';
import { Route as Layout } from './route';

const OLD =
	'welcome engine project equipment look shortcuts done agent roots packages connectors scaffolding appearance summary';

async function open(url: string) {
	// The generated tree does this wiring in the app; its types don't fit here.
	// biome-ignore lint/suspicious/noExplicitAny: test-only route tree
	const at = (route: any, path: string, parent: () => unknown) =>
		route.update({ path, getParentRoute: parent });
	const root = createRootRoute({ component: Outlet });
	const layout = at(Layout, '/onboarding', () => root);
	const tree = root.addChildren([
		layout.addChildren([at(Page, '/', () => layout), at(OldStep, '/$', () => layout)]),
	]);
	const router = createRouter({
		routeTree: tree,
		history: createMemoryHistory({ initialEntries: [url] }),
	});
	render(<RouterProvider router={router as never} />);
	await waitFor(() => expect(router.state.status).toBe('idle'));
	return router.state.location.pathname;
}

beforeEach(() => useShellStore.setState({ onboarding: createDefaultOnboardingState() }));
afterEach(cleanup);

it.each(OLD.split(' '))('/onboarding/%s opens the page', async (step) => {
	expect(await open(`/onboarding/${step}`)).toBe('/onboarding');
	expect(await screen.findByText('first run')).toBeTruthy();
});

it('goes Home for someone who is set up, unless Settings opened it', async () => {
	useShellStore.getState().finishOnboarding();
	expect(await open('/onboarding/look')).toBe('/');
	cleanup();
	useShellStore.getState().enterOnboardingEdit();
	expect(await open('/onboarding/engine')).toBe('/onboarding');
});
